/**
 * THE REPORTS OF THE PERFORMANCE TEST (`POST /api/perf`; their form: src/core/perf/report.ts). Anybody may send one, and no address
 * and no account is kept with it. What strangers send never grows: each address sends a few an hour, a document that is no report
 * is refused, and of the two heaps - reports with a run's key and reports without - the newest are kept and the rest let go, so
 * that nobody pushes out a round of tests.
 *
 * A RUN KEY is the operator's: it lets the pages of one link send without a press, a stated number of times and for a few hours.
 * Nothing is stored for it. It is signed with the operator's token, and the reports it brought are counted in the table.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { BATCH, readReport } from '@/core/perf/report';
import { AddressCount } from './budget';

/** Of each heap. */
const KEPT = 500;
/** Tries count, refused ones too: reading sixty kilobytes is the work. */
const PER_ADDRESS_HOUR = 12;
/** What comes with a key, questions about one among it: a hall of phones shares one address, and the key has a number of its own. */
const KEYED_PER_ADDRESS_HOUR = 600;
const HOUR_MS = 3_600_000;
/** What an operator may ask for. */
export const RUN_MOST_REPORTS = 200;
export const RUN_MOST_HOURS = 72;

export type PerfAnswer = { ok: true; id: string } | { ok: false; status: number; reason: string; retryAfterS?: number };
export type RunAnswer = { ok: true; batch: string; left: number } | { ok: false; status: number; reason: string; retryAfterS?: number };

/** One kept report. */
export interface KeptReport {
  at: string;
  /** It came with a run's key. */
  keyed: boolean;
  /** What the server was built from when it came: of a page without a commit of its own, the best guess. */
  commit: string | null;
  report: unknown;
}

interface Run {
  batch: string;
  name: string;
  reports: number;
}

const FULL = 'This run has all the reports it was made for';

export class PerfReports {
  private readonly senders = new AddressCount(PER_ADDRESS_HOUR, HOUR_MS);
  private readonly keyed = new AddressCount(KEYED_PER_ADDRESS_HOUR, HOUR_MS);

  constructor(
    private readonly deps: {
      /** A write transaction of the directory, and a read beside it. */
      write: (fn: (c: pg.Client) => Promise<void>) => Promise<void>;
      read: <T>(fn: (c: Pick<pg.Client, 'query'>) => Promise<T>) => Promise<T>;
      /** What run keys are signed with; null: this server makes and takes none. */
      secret: string | null;
      commit: string | null;
    },
  ) {}

  private sign(batch: string, head: string): Buffer {
    return createHmac('sha256', `perf run ${this.deps.secret}`).update(`${batch}\n${head}`).digest().subarray(0, 18);
  }

  /** A key for the pages of one batch. */
  makeRun(batch: unknown, reports: unknown, hours: unknown, now: number): { ok: true; run: string; until: number } | { ok: false; reason: string } {
    if (this.deps.secret === null) return { ok: false, reason: 'This server has no operator token to sign a run with' };
    if (typeof batch !== 'string' || !BATCH.test(batch)) return { ok: false, reason: 'A batch is named in small letters, digits and dashes, 32 at the most' };
    if (!Number.isInteger(reports) || (reports as number) < 1 || (reports as number) > RUN_MOST_REPORTS) return { ok: false, reason: `A run takes 1 to ${RUN_MOST_REPORTS} reports` };
    if (typeof hours !== 'number' || !(hours > 0) || hours > RUN_MOST_HOURS) return { ok: false, reason: `A run is good for at most ${RUN_MOST_HOURS} hours` };
    const until = Math.ceil((now + hours * HOUR_MS) / 1000);
    const head = `${reports as number}.${until.toString(36)}.${randomBytes(6).toString('hex')}`;
    return { ok: true, run: `${head}.${this.sign(batch, head).toString('base64url')}`, until: until * 1000 };
  }

  private runOf(batch: unknown, key: unknown, now: number): Run | null {
    if (this.deps.secret === null || typeof batch !== 'string' || !BATCH.test(batch) || typeof key !== 'string') return null;
    const m = /^((\d{1,3})\.([0-9a-z]{1,9})\.([0-9a-f]{12}))\.([\w-]{24})$/.exec(key);
    if (!m) return null;
    const given = Buffer.from(m[5]!, 'base64url');
    const made = this.sign(batch, m[1]!);
    if (given.length !== made.length || !timingSafeEqual(given, made) || parseInt(m[3]!, 36) * 1000 <= now) return null;
    return { batch, name: m[4]!, reports: Number(m[2]) };
  }

  /** Whether a page may send without a press: asked before its test begins. */
  async mayRun(batch: unknown, key: unknown, address: string, now: number): Promise<RunAnswer> {
    const wait = this.keyed.take(address, now);
    if (wait !== null) return { ok: false, status: 429, reason: 'Too many questions came from this address in the last hour', retryAfterS: wait };
    const run = this.runOf(batch, key, now);
    if (!run) return { ok: false, status: 403, reason: 'This key is not valid, or no longer' };
    const sent = await this.deps.read(async (c) => Number((await c.query<{ n: string }>('select count(*) as n from perf_report where run = $1', [run.name])).rows[0]!.n));
    return sent < run.reports ? { ok: true, batch: run.batch, left: run.reports - sent } : { ok: false, status: 403, reason: FULL };
  }

  /** `document`: the body of a request, its length bounded by the route's reader. */
  async take(document: unknown, address: string, now: number): Promise<PerfAnswer> {
    const key = (document as { run?: unknown }).run ?? null;
    const run = key === null ? null : this.runOf((document as { batch?: unknown }).batch, key, now);
    const wait = (run ? this.keyed : this.senders).take(address, now);
    if (wait !== null) return { ok: false, status: 429, reason: 'Too many reports came from this address in the last hour', retryAfterS: wait };
    if (key !== null && run === null) return { ok: false, status: 403, reason: 'This key is not valid, or no longer' };
    const read = readReport(document);
    if (!read.ok) return { ok: false, status: 400, reason: `This is no report: ${read.why}` };
    const { report } = read;
    let kept = false;
    let full = false;
    await this.deps.write(async (c) => {
      if (run) {
        // (Two that come at once are counted one after the other.)
        await c.query('select pg_advisory_xact_lock(hashtext($1))', [`perf ${run.name}`]);
        full = Number((await c.query<{ n: string }>('select count(*) as n from perf_report where run = $1', [run.name])).rows[0]!.n) >= run.reports;
        if (full) return;
      }
      const put = await c.query('insert into perf_report (code, batch, run, commit, body) values ($1, $2, $3, $4, $5) on conflict (code) do nothing returning id', [report.id, report.batch, run?.name ?? null, this.deps.commit, JSON.stringify({ ...report, run: null })]);
      kept = put.rows.length > 0;
      if (kept) await c.query('delete from perf_report where (run is null) = $1 and id <= (select id from perf_report where (run is null) = $1 order by id desc offset $2 limit 1)', [run === null, KEPT]);
    });
    if (full) return { ok: false, status: 403, reason: FULL };
    return kept ? { ok: true, id: report.id } : { ok: false, status: 409, reason: 'This report is here already' };
  }

  /** What is kept, newest first, of one batch or of all: a page of them, and where the next one begins. */
  async list(batch: string | null, before: number | null, most = 50): Promise<{ reports: KeptReport[]; next: number | null }> {
    const rows = await this.deps.read(
      async (c) =>
        (
          await c.query<{ id: string; at: Date; run: string | null; commit: string | null; body: string }>('select id, at, run, commit, body from perf_report where ($1::text is null or batch = $1) and ($2::bigint is null or id < $2) order by id desc limit $3', [batch, before, most])
        ).rows,
    );
    return { reports: rows.map((r) => ({ at: r.at.toISOString(), keyed: r.run !== null, commit: r.commit, report: JSON.parse(r.body) as unknown })), next: rows.length < most ? null : Number(rows[rows.length - 1]!.id) };
  }
}
