/**
 * THE WRITER LEASE: the directory is the single writer of every table, and proves
 * it. Two things together:
 *
 *   the advisory lock   held by the LEASE session for as long as that connection lives. A second directory
 *                       process (a deploy overlaps two `game` processes) asks for it without waiting, does not
 *                       get it, and stays in standby: it loads nothing and writes nothing but
 *                       what it flies (./handover.ts);
 *   the token           a row of `lease` whose `token` goes up by one with every holder. Every write transaction
 *                       reads it under a share lock and refuses to write when it is not the writer's own
 *                       (`./store.ts`): a holder whose lock was lost without its knowing (its session died, a
 *                       new process took the lease) cannot commit a batch from that moment.
 *
 * A Postgres restart ends the lease session, so the lock is gone with it: `onLost` is told, the directory
 * freezes its clocks, and `acquire` is asked again with the token it held (`expect`): it takes the lease only
 * when the row still holds that token, which is the check that no other holder wrote in between (15.4).
 */
import type pg from 'pg';
import type { Db } from './pool';

/** The first key of the advisory lock (the second is the hash of the schema and the lease's name). */
const LOCK_CLASS = 0x46544f; // "FTO"

export interface LeaseOptions {
  db: Db;
  /** The lease's name: one per lobby (`directory`). */
  name: string;
  /** Who holds it, for the operator's eyes (the role and an instance tag; no secret). */
  holder: string;
  onLost: (reason: 'connection' | 'token') => void;
}

export type AcquireResult = { held: true; token: bigint; previous: bigint | null } | { held: false; reason: 'standby' | 'superseded' };

export class Lease {
  token: bigint | null = null;
  private renewals = 0;
  /** The session that has the advisory lock. One opened in its place has nothing, whatever the token says. */
  private session: pg.Client | null = null;

  constructor(private readonly opts: LeaseOptions) {}

  get held(): boolean {
    return this.token !== null;
  }

  private get lockName(): string {
    return `${this.opts.db.schema}/${this.opts.name}`;
  }

  /** Ask for the advisory lock without waiting. True: this session is the one directory of the lobby (it holds no token yet). */
  async tryLock(): Promise<boolean> {
    return this.opts.db.use('lease', async (c) => {
      const r = await c.query<{ ok: boolean }>('select pg_try_advisory_lock($1, hashtext($2)) as ok', [LOCK_CLASS, this.lockName]);
      this.session = r.rows[0]!.ok ? c : null;
      return r.rows[0]!.ok;
    });
  }

  private withLock(c: pg.Client): void {
    if (c !== this.session) throw new Error('the lease session was lost and the advisory lock with it');
  }

  /**
   * With the lock held and the schema in place: move the token up by one and hold it. `expect`: the token this
   * process held before its lease session was lost; when the row holds another, somebody else was the writer
   * meanwhile and this process must not go on with what it kept ('superseded').
   */
  async takeToken(expect: bigint | null = null): Promise<AcquireResult> {
    return this.opts.db.use('lease', async (c) => {
      this.withLock(c);
      await c.query('begin');
      try {
        const cur = await c.query<{ token: string; holder: string }>('select token, holder from lease where name = $1 for update', [this.opts.name]);
        const previous = cur.rows[0] ? BigInt(cur.rows[0].token) : null;
        // (The row may name this very process under the next token: the answer to its last call was lost with the connection.)
        if (expect !== null && previous !== expect && cur.rows[0]?.holder !== this.opts.holder) {
          await c.query('rollback');
          return { held: false, reason: 'superseded' } as const;
        }
        const next = (previous ?? 0n) + 1n;
        await c.query(
          `insert into lease (name, holder, token, renewed_at) values ($1, $2, $3, now())
             on conflict (name) do update set holder = excluded.holder, token = excluded.token, renewed_at = excluded.renewed_at`,
          [this.opts.name, this.opts.holder, next.toString()],
        );
        await c.query('commit');
        this.token = next;
        return { held: true, token: next, previous } as const;
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      }
    });
  }

  /** The renewal (one UPDATE every 5 s, 6.2). False: the row no longer holds this process's token; the lease is lost. */
  async renew(): Promise<boolean> {
    const token = this.token;
    if (token === null) return false;
    const ok = await this.opts.db.use('lease', async (c) => {
      this.withLock(c);
      const r = await c.query('update lease set renewed_at = now() where name = $1 and token = $2', [this.opts.name, token.toString()]);
      return r.rowCount === 1;
    });
    this.renewals++;
    if (!ok && this.token === token) {
      this.token = null;
      this.opts.onLost('token');
    }
    return ok;
  }

  /** The lease session is gone (the pool says so): the lock went with it. The token is kept by the caller for `takeToken(expect)`. */
  sessionLost(): bigint | null {
    const t = this.token;
    this.token = null;
    return t;
  }

  /** Give the lease up in order (a drain): the lock is released; the token stays in the row for the next holder to move. */
  async release(): Promise<void> {
    this.token = null;
    if (!this.opts.db.has('lease')) return;
    await this.opts.db.use('lease', async (c) => {
      await c.query('select pg_advisory_unlock($1, hashtext($2))', [LOCK_CLASS, this.lockName]);
    });
    await this.opts.db.drop('lease');
  }

  get stats(): { renewals: number; token: string | null } {
    return { renewals: this.renewals, token: this.token === null ? null : this.token.toString() };
  }
}
