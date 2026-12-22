/**
 * THE CONNECTIONS OF A DIRECTORY PROCESS, COUNTED: at most four, each with one
 * purpose: the LEASE session (it holds the advisory lock: when it is gone the lease is gone), the batch WRITER,
 * a READER (the restore, the public documents, /ops) and one SPARE (the API's account routes). `max_connections`
 * is 40 and a rollout overlaps two `game` processes with the dump job and an operator session, so nothing here
 * opens a fifth: a purpose has one connection, opened when it is first asked for, and its users take turns
 * (`use` queues them).
 */
import pg from 'pg';
import { checkedIdent } from './schema';

export type Purpose = 'lease' | 'writer' | 'reader' | 'spare';
export const PURPOSES: readonly Purpose[] = ['lease', 'writer', 'reader', 'spare'];

export interface DbOptions {
  url: string;
  schema: string;
  /** Shown in pg_stat_activity (`application_name`): the role and the instance, never a secret. */
  appName: string;
  /** A connection of `purpose` ended without being closed here (Postgres restarted, the network went). */
  onLost?: (purpose: Purpose, error: Error | null) => void;
  /**
   * A STATEMENT TIMEOUT PER PURPOSE, ms (review 2 of this package, finding 11: no statement had one, and one that waited on
   * `spare` - a lock on the lease's row - stopped every login). Set on the connection when it opens; a purpose not named
   * has none (the lease's session, and the writer, whose waits the durability watch bounds and turns into a freeze).
   */
  statementTimeoutMs?: Partial<Record<Purpose, number>>;
}

/** `Db.use` with a bound on the waiting users of a connection refused this one: the connection is that busy. */
export class DbBusy extends Error {
  constructor(
    readonly purpose: Purpose,
    readonly waiting: number,
  ) {
    super(`db: the ${purpose} connection has ${waiting} users waiting`);
    this.name = 'DbBusy';
  }
}

/**
 * Whether an error is the database's own trouble (it is away, going down, out of disk, memory or connections, or its disk
 * fails) and not a statement it will never carry out: waiting mends the one and nothing else mends the other.
 */
export function databaseTrouble(e: Error): boolean {
  const code = (e as { code?: string }).code ?? '';
  // (SQLSTATE classes: connection, resources, operator intervention, system; 25006 is a database turned read-only.)
  return /^(08|53|57|58)\w{3}$|^25006$/.test(code) || /^E[A-Z]+$/.test(code) || e.message.startsWith('Connection terminated');
}

interface Held {
  client: pg.Client;
  tail: Promise<unknown>;
  /** Users waiting for their turn or in it. */
  waiting: number;
}

export class Db {
  readonly schema: string;
  private readonly held = new Map<Purpose, Held>();
  private readonly opening = new Map<Purpose, Promise<Held>>();
  private closed = false;
  /** How long a connection attempt may take, ms. (Shortened while a lost database is asked again, 15.4: an attempt that hangs on a server that is not there yet must not outlast the server's start by seconds.) */
  connectTimeoutMs = 5000;

  constructor(private readonly opts: DbOptions) {
    this.schema = checkedIdent(opts.schema, 'the lobby schema');
  }

  /** How many connections this process holds now (the metric the rollout row asserts a peak on). */
  get open(): number {
    return this.held.size + this.opening.size;
  }

  private async connect(purpose: Purpose): Promise<Held> {
    // (TCP keep-alive: a peer that went without a FIN, a platform move of the database's container, is noticed by
    // the kernel instead of never; review 1, finding 1. Until it is, a statement on such a connection WAITS, and
    // the game role's bound on durability freezes the clocks: a wait, never a loss.)
    const client = new pg.Client({ connectionString: this.opts.url, connectionTimeoutMillis: this.connectTimeoutMs, application_name: `${this.opts.appName}:${purpose}`, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
    const lost = (error: Error | null): void => {
      if (this.held.get(purpose)?.client !== client) return;
      this.held.delete(purpose);
      if (!this.closed) this.opts.onLost?.(purpose, error);
    };
    client.on('error', (e) => lost(e));
    client.on('end', () => lost(null));
    await client.connect();
    // (The schema may not exist yet: the search path names it all the same, and the lease holder creates it.)
    await client.query(`set search_path to ${this.schema}, public`);
    const timeout = this.opts.statementTimeoutMs?.[purpose];
    if (timeout !== undefined && timeout > 0) await client.query(`set statement_timeout = ${Math.round(timeout)}`);
    const h: Held = { client, tail: Promise.resolve(), waiting: 0 };
    return h;
  }

  private async get(purpose: Purpose): Promise<Held> {
    if (this.closed) throw new Error('db: closed');
    const have = this.held.get(purpose);
    if (have) return have;
    let opening = this.opening.get(purpose);
    if (!opening) {
      opening = this.connect(purpose).then(
        (h) => {
          this.opening.delete(purpose);
          if (this.closed) {
            void h.client.end().catch(() => undefined);
            throw new Error('db: closed');
          }
          this.held.set(purpose, h);
          return h;
        },
        (e: unknown) => {
          this.opening.delete(purpose);
          throw e;
        },
      );
      this.opening.set(purpose, opening);
    }
    return opening;
  }

  /**
   * Run `fn` on the one connection of `purpose`, after whoever uses it now. With `queueMax`, A USER THAT WOULD FIND
   * `queueMax` OTHERS WAITING OR IN THEIR TURN IS REFUSED AT ONCE (`DbBusy`; review 2's finding 11: every handshake's query
   * queued on `spare` without a bound); without it, it waits its turn.
   */
  async use<T>(purpose: Purpose, fn: (c: pg.Client) => Promise<T>, o: { queueMax?: number } = {}): Promise<T> {
    const h = await this.get(purpose);
    if (o.queueMax !== undefined && h.waiting >= o.queueMax) throw new DbBusy(purpose, h.waiting);
    h.waiting++;
    const run = h.tail.then(
      () => fn(h.client),
      () => fn(h.client),
    );
    h.tail = run.catch(() => undefined);
    const done = (): void => {
      h.waiting--;
    };
    run.then(done, done);
    return run;
  }

  /** Users waiting for the connection of `purpose` or in their turn (0 when it is not open). */
  waiting(purpose: Purpose): number {
    return this.held.get(purpose)?.waiting ?? 0;
  }

  /** Whether the connection of `purpose` is open now. */
  has(purpose: Purpose): boolean {
    return this.held.has(purpose);
  }

  /** Close the connection of one purpose (it is opened again when next asked for). */
  async drop(purpose: Purpose): Promise<void> {
    const h = this.held.get(purpose);
    if (!h) return;
    this.held.delete(purpose);
    await h.client.end().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.held.values()];
    this.held.clear();
    await Promise.all(all.map((h) => h.client.end().catch(() => undefined)));
  }
}
