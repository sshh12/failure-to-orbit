/** The door the reports of the performance test come in by (`POST /api/perf`): what it takes, what it refuses, and the operator's key. */
import { describe, expect, it } from 'vitest';
import { emptyScene, readReport, REPORT_BYTES, reportText, type PerfReport } from '@/core/perf/report';
import { Api, mostBytes, type ApiRequest } from '../../../server/api/api';
import { FieldReports } from '../../../server/api/fieldReports';
import { settingsFromEnv } from '../../../server/config';
import type { Accounts } from '../../../server/gate/identity';
import { PerfReports } from '../../../server/pub/perfReports';
import { perfReport } from '../../support/perfReport';

const SETTINGS = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' }).api;

/** The table as far as the door writes and reads it. */
function rig(secret: string | null = 'the operator alone knows this') {
  let rows: { code: string; run: string | null; body: string }[] = [];
  const c = {
    query: async (sql: string, v: unknown[] = []) => {
      if (sql.startsWith('insert')) {
        if (rows.some((r) => r.code === v[0])) return { rows: [] };
        rows.push({ code: v[0] as string, run: v[2] as string | null, body: v[4] as string });
        return { rows: [{ id: String(rows.length) }] };
      }
      if (sql.startsWith('select count')) return { rows: [{ n: String(rows.filter((r) => r.run === v[0]).length) }] };
      if (sql.startsWith('delete')) {
        const heap = rows.filter((r) => (r.run === null) === v[0]);
        const gone = heap.slice(0, Math.max(0, heap.length - (v[1] as number)));
        rows = rows.filter((r) => !gone.includes(r));
      }
      return { rows: [] };
    },
  };
  let now = Date.UTC(2026, 11, 3, 14);
  const perf = new PerfReports({ write: (fn) => fn(c as never), read: (fn) => fn(c as never), secret, commit: 'abc' });
  const api = new Api({ settings: SETTINGS, now: () => now, accounts: {} as Accounts, field: new FieldReports(() => Promise.resolve()), perf, open: () => true, lobbies: async () => null, liveSession: () => false, sent: () => undefined });
  const post = async (path: string, body: unknown, over: Partial<ApiRequest> = {}) => {
    const r = (await api.handle({ method: 'POST', path, body, authorization: null, address: '10.0.0.1', ...over }))!;
    return { status: r.status, ...(JSON.parse(Buffer.from(r.body).toString()) as { id?: string; error?: string; left?: number }) };
  };
  return { perf, rows: () => rows, now: () => now, later: (ms: number) => void (now += ms), send: (body: unknown, address = '10.0.0.1') => post('/api/perf', body, { address }), ask: (batch: unknown, run: unknown) => post('/api/perf/run', { batch, run }) };
}

describe('the door of the performance test', () => {
  it('keeps a report word for word and nothing of who sent it; the same one a second time is refused', async () => {
    const { send, rows } = rig();
    const report = perfReport(1);
    expect(await send(report)).toEqual({ status: 201, id: report.id });
    expect(JSON.parse(rows()[0]!.body)).toEqual(report);
    expect(JSON.stringify(rows())).not.toContain('10.0.0.1');
    expect((await send(report)).status).toBe(409);
    expect(rows()).toHaveLength(1);
  });

  it('refuses what is no report, with the place where it stops being one, and keeps nothing', async () => {
    const good = perfReport(1);
    const scene = good.rounds[0]!.scenes[0]!;
    const withScene = (more: object): unknown => ({ ...good, rounds: [{ ...good.rounds[0]!, scenes: [{ ...scene, ...more }] }] });
    const hostile: [unknown, string][] = [
      [[], 'an object'],
      [{}, 'v'],
      [{ ...good, v: 2 }, 'v'],
      [{ ...good, callsign: 'Ann' }, 'no report has'],
      [{ ...good, id: "x'; drop table account; --" }, 'id'],
      [{ ...good, said: ['\u001b[2J\u001b[31mowned'] }, 'said[0]'],
      [{ ...good, said: ['\u202Egnp.exe'] }, 'said[0]'],
      [{ ...good, said: ['\ud800'] }, 'said[0]'],
      [{ ...good, device: { ...good.device, browser: 'x'.repeat(5000) } }, 'device.browser'],
      [{ ...good, device: { ...good.device, cores: '8' } }, 'device.cores'],
      [{ ...good, rounds: Array(9).fill(good.rounds[0]) }, 'rounds'],
      [withScene({ frames: -1 }), 'frames'],
      [withScene({ frames: 1e300 }), 'frames'],
      [withScene({ frame: [1, 2, 3] }), 'frame'],
      [withScene({ steps: [1] }), 'steps'],
      [withScene({ memory: JSON.parse('{"__proto__": 5}') as object }), 'memory'],
      [withScene({ memory: { toString: 5 } }), 'memory'],
      [withScene({ cpu: { '<img src=x>': [1, 1] } }), 'cpu'],
      [withScene({ gpu: { by: 'timestamps', all: null, passes: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`p${i}`, 1])) } }), 'passes'],
    ];
    for (const [body, where] of hostile) {
      const { send, rows } = rig();
      const r = await send(body);
      expect([r.status, r.error], JSON.stringify(body).slice(0, 80)).toEqual([400, expect.stringContaining(where)]);
      expect(rows()).toEqual([]);
    }
  });

  it('takes 64 kB at the most, and the longest test a page can make fits into that', async () => {
    expect(mostBytes('/api/perf')).toBe(65_536);
    const { send } = rig();
    // (What the reader of the route finds too long arrives as no body at all.)
    expect((await send(undefined)).status).toBe(400);
    const full = emptyScene('scene');
    full.gpu = { by: 'timestamps', all: [1, 2], passes: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`feature.a-rather-long-pass-name-${i}`, 12.34])) };
    const long: PerfReport = { ...perfReport(1), rounds: Array.from({ length: 6 }, () => ({ renderer: 'full', setting: 'high', own: false, scenes: Array.from({ length: 12 }, () => full), again: full })) };
    expect(JSON.stringify(long).length).toBeGreaterThan(REPORT_BYTES);
    const text = reportText(long);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REPORT_BYTES);
    const sent = JSON.parse(text) as PerfReport;
    expect(readReport(sent).ok).toBe(true);
    expect(sent.rounds.map((r) => r.scenes.length)).toEqual([12, 12, 12, 12, 12, 12]);
    // The dearest passes are the last to go.
    expect((await send(sent)).status).toBe(201);
  });

  it('comes twelve times an hour from one address, refused ones counted; others are heard meanwhile', async () => {
    const { send, later } = rig();
    const answers: number[] = [];
    for (let k = 0; k < 14; k++) answers.push((await send(k % 2 ? perfReport(k) : { nonsense: k })).status);
    expect(answers).toEqual([...Array.from({ length: 12 }, (_, k) => (k % 2 ? 201 : 400)), 429, 429]);
    expect((await send(perfReport(50), '10.0.0.2')).status).toBe(201);
    later(3_600_000);
    expect((await send(perfReport(51))).status).toBe(201);
  });

  it('lets the oldest go when strangers send many, and never those of a round', async () => {
    const { send, rows, perf, now } = rig();
    const made = perf.makeRun('round-1', 2, 1, now());
    if (!made.ok) throw new Error(made.reason);
    await send(perfReport(0, { batch: 'round-1', run: made.run }));
    for (let k = 1; k <= 510; k++) await send(perfReport(k), `10.0.${k >> 6}.${k & 63}`);
    const left = rows().map((r) => r.code);
    expect(left).toHaveLength(501);
    expect(left).toContain(perfReport(0).id);
    expect(left).not.toContain(perfReport(10).id);
    expect(left).toContain(perfReport(11).id);
  }, 20_000);
});

describe("an operator's key", () => {
  const keyed = (r: ReturnType<typeof rig>, batch: string, reports: number, hours = 1): string => {
    const made = r.perf.makeRun(batch, reports, hours, r.now());
    if (!made.ok) throw new Error(made.reason);
    return made.run;
  };

  it('lets its link send as many reports as it was made for, and is not kept with them', async () => {
    const r = rig();
    const run = keyed(r, 'phones-1', 2);
    expect(await r.ask('phones-1', run)).toMatchObject({ status: 200, left: 2 });
    for (const k of [1, 2, 3]) expect((await r.send(perfReport(k, { batch: 'phones-1', run }))).status).toBe(k < 3 ? 201 : 403);
    expect((await r.ask('phones-1', run)).status).toBe(403);
    expect(JSON.stringify(r.rows().map((x) => x.body))).not.toContain(run);
  });

  it('is good for its batch and its hours alone, and cannot be made up', async () => {
    const r = rig();
    const run = keyed(r, 'phones-1', 2);
    const more = run.replace(/^2\./, '9.');
    const longer = run.replace(/^(\d+)\.\w+/, '$1.zzzzzz');
    const ofAnother = keyed(rig('another operator'), 'phones-1', 2);
    for (const [batch, key] of [['phones-2', run], ['phones-1', more], ['phones-1', longer], ['phones-1', ofAnother], ['phones-1', ''], ['phones-1', 7], ['phones-1', `${run}x`], [null, run]] as const) {
      expect((await r.ask(batch, key)).status, String(key)).toBe(403);
      expect((await r.send({ ...perfReport(1), batch, run: key })).status, String(key)).toBe(403);
    }
    r.later(3_600_001);
    expect((await r.ask('phones-1', run)).status).toBe(403);
    expect(r.rows()).toEqual([]);
  });

  it('is not made without an operator token, for a batch without a plain name, or for ever', () => {
    const { perf } = rig();
    expect(rig(null).perf.makeRun('a', 1, 1, 0).ok).toBe(false);
    for (const [batch, n, hours] of [['../x', 1, 1], ['a', 0, 1], ['a', 1e6, 1], ['a', 1, 1e6], ['a', 1, NaN], [undefined, 1, 1]] as const) expect(perf.makeRun(batch, n, hours, 0).ok).toBe(false);
  });
});
