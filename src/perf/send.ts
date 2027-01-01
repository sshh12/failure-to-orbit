/** Where the page keeps a report until it is sent, the one way it is sent, and the link that starts a test by itself. */
import { BATCH, readReport, REPORT_BYTES, type PerfReport } from '@/core/perf/report';

const KEPT = 'fto.perf';
/** How often the report of a page that died was brought to the server in vain. */
const MISSED = 'fto.perf.missed';

/** The last report of this browser. One that is not at its end was cut off with its page. A browser that keeps nothing tests all the same. */
export function shelf(storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  const attempt = <T>(what: (s: ReturnType<typeof storage>) => T): T | null => {
    try {
      return what(storage());
    } catch {
      return null;
    }
  };
  return {
    keep: (r: PerfReport): void => void attempt((s) => s.setItem(KEPT, JSON.stringify(r))),
    last: (): PerfReport | null =>
      attempt((s) => {
        const read = readReport(JSON.parse(s.getItem(KEPT) ?? 'null'));
        return read.ok ? read.report : null;
      }),
    /** Once more in vain: how often that makes. A browser that cannot count gives up at once. */
    missed: (): number =>
      attempt((s) => {
        const n = (Number(s.getItem(MISSED)) || 0) + 1;
        s.setItem(MISSED, String(n));
        return n;
      }) ?? Infinity,
    clear: (): void => {
      attempt((s) => s.removeItem(KEPT));
      attempt((s) => s.removeItem(MISSED));
    },
  };
}
export type Shelf = ReturnType<typeof shelf>;

/** `?perftest=<batch>&key=<run key>&all`: a page that tests by itself. Without a key it waits for a press before it sends. */
export interface TestLink {
  batch: string;
  run: string | null;
  /** The other settings too. */
  others: boolean;
}

export function readLink(search: string): TestLink | null {
  const q = new URLSearchParams(search);
  const batch = q.get('perftest');
  if (batch === null || !BATCH.test(batch)) return null;
  const run = q.get('key');
  return { batch, run: run !== null && /^[\w.-]{1,120}$/.test(run) ? run : null, others: q.has('all') };
}

export type Sent = { ok: true; id: string } | { ok: false; why: string; again: boolean };

const HTTP_WAIT_MS = 30_000;
/** A refusal that says nothing of what was sent: the same may be taken later. */
const passes = (status: number): boolean => status === 429 || status >= 500;

const post = (api: string, path: string, body: string): Promise<Response> =>
  fetch(new URL(path, api), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(HTTP_WAIT_MS) });

/** Send `text`, the report as it stands on the page. */
export async function sendReport(api: string | null, id: string, text: string): Promise<Sent> {
  if (api === null) return { ok: false, why: 'This page has no game server to send to. Copy the text instead.', again: false };
  if (new TextEncoder().encode(text).length > REPORT_BYTES) return { ok: false, why: 'The report is too long to send. Copy the text instead.', again: false };
  try {
    const res = await post(api, '/api/perf', text);
    // (It is there already: an answer that was lost on the way.)
    if (res.ok || res.status === 409) return { ok: true, id };
    const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
    return { ok: false, why: typeof said === 'string' ? said : `The server answered ${res.status}.`, again: passes(res.status) };
  } catch {
    return { ok: false, why: 'The server was not reached.', again: true };
  }
}

/** Whether the server lets the pages of this link send without a press; null: it could not say just now. */
export async function keyHolds(api: string | null, link: TestLink): Promise<boolean | null> {
  if (link.run === null) return false;
  if (api === null) return null;
  return post(api, '/api/perf/run', JSON.stringify({ batch: link.batch, run: link.run })).then(
    (r) => (r.ok ? true : passes(r.status) ? null : false),
    () => null,
  );
}
