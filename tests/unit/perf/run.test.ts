/** The run of the performance test over a device that is made up: what it plays, when it stops, and what it leaves behind. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyScene, readReport, spread, type PerfReport } from '@/core/perf/report';
import { runPerformance, type PerfHost, type Setting } from '@/perf/run';
import type { SceneRow, SceneTable } from '@/perf/scenes';
import { perfReport } from '../../support/perfReport';

const PACE = { loadS: 10, settleS: 1, measureS: 5, totalS: 120 };
const TABLE: SceneTable = {
  v: 1,
  whole: PACE,
  short: { ...PACE, loadS: 5, measureS: 2, totalS: 60 },
  slowFrameMs: 50,
  scenes: [
    { id: 'menu', name: 'The menu', short: true },
    { id: 'pad', name: 'A pad', scenario: 'x', short: true, others: true },
    { id: 'sea', name: 'The sea', scenario: 'x' },
    { id: 'town', name: 'A town', scenario: 'x', others: true },
  ],
};
/** The scenes the game comes with. */
const SHIPPED = JSON.parse(readFileSync('data/defs/perf/scenes.json', 'utf8')) as SceneTable;
const OWN: Setting = { renderer: 'full', setting: 'high' };

/** A device whose frames take `ms`, on a clock of its own. */
function device(o: { ms?: (row: SceneRow) => number; loadS?: (row: SceneRow) => number; settledS?: number; others?: Setting[] } = {}) {
  let now = 0;
  let away = 0;
  let lost = false;
  let blind = false;
  let at = now;
  let row: SceneRow = TABLE.scenes[0]!;
  let setting = OWN;
  const seen = { placed: [] as (string | null)[], set: [] as (Setting | null)[], kept: [] as PerfReport[], told: [] as string[] };
  let onFrame: () => void = () => undefined;
  const frameMs = (): number => o.ms?.(row) ?? 16;
  const host: PerfHost = {
    now: () => now,
    away: () => away,
    async frame() {
      now += frameMs();
      onFrame();
    },
    settled: () => now > (o.settledS ?? 0.5) * 1000,
    device: () => perfReport(1).device,
    load: () => ({ picture: 400 }),
    line: () => 20,
    current: () => setting,
    others: () => o.others ?? [{ renderer: 'full', setting: 'low' }, { renderer: 'lite', setting: 'automatic' }],
    async use(s) {
      seen.set.push(s);
      setting = s ?? OWN;
    },
    async place(r) {
      seen.placed.push(r?.id ?? null);
      if (r) row = r;
      at = now;
    },
    missing: () => (now - at >= (o.loadS?.(row) ?? 0.5) * 1000 ? [] : ['terrain']),
    go: () => undefined,
    pipelines: () => [3, 40, 20],
    measure() {
      const from = now;
      const ms = frameMs();
      const { id: _id, cut: _cut, loaded: _loaded, missing: _missing, seconds: _seconds, pipelines: _pipelines, ...nothing } = emptyScene('x');
      return { stop: async () => ({ ...nothing, frames: Math.round((now - from) / ms), frame: spread([ms]) }) };
    },
    lost: () => lost,
    blind: () => blind,
    keep: (r) => void seen.kept.push(structuredClone(r)),
    tell: (p) => void seen.told.push(p.text),
  };
  return { host, seen, when: (f: () => void) => void (onFrame = f), now: () => now, away: (ms: number) => void ((away += ms), (now += ms)), lose: () => void (lost = blind = true), regain: () => void (blind = false), row: () => row.id };
}

const fresh = (more: Partial<PerfReport> = {}): PerfReport => ({ ...perfReport(1), rounds: [], ended: null, ...more });
const play = (d: ReturnType<typeof device>, o: { others?: boolean; stop?: AbortSignal; report?: PerfReport } = {}): Promise<PerfReport> => runPerformance(d.host, TABLE, o.report ?? fresh(), { others: o.others ?? false, stop: o.stop ?? new AbortController().signal });
const ids = (r: PerfReport, round = 0): string[] => r.rounds[round]!.scenes.map((s) => s.id);

describe('a performance test', () => {
  it('plays every scene in the setting in use and the first once more, and gives the game its own scene back', async () => {
    const d = device();
    const r = await play(d);
    expect(ids(r)).toEqual(['menu', 'pad', 'sea', 'town']);
    expect(r.rounds).toHaveLength(1);
    expect(r.rounds[0]).toMatchObject({ ...OWN, own: true, again: { id: 'menu' } });
    expect(r.rounds[0]!.scenes.every((s) => s.cut === null && s.seconds >= 5 && s.loaded !== null)).toBe(true);
    expect(r).toMatchObject({ ended: 'whole', at: null, short: false, line: 20, load: { picture: 400 } });
    expect(d.seen.placed.at(-1)).toBeNull();
    expect(d.seen.set).toEqual([]);
    expect(readReport(JSON.parse(JSON.stringify(r)))).toMatchObject({ ok: true });
  });

  it('tries the other settings only when the player agrees, and puts their own back', async () => {
    const d = device();
    const r = await play(d, { others: true });
    expect(r.rounds.map((x) => [x.renderer, x.setting, x.own, x.scenes.length])).toEqual([['full', 'high', true, 4], ['full', 'low', false, 2], ['lite', 'automatic', false, 2]]);
    expect(d.seen.set.at(-1)).toBeNull();
    expect(d.seen.placed.at(-1)).toBeNull();
  });

  it('gives a slow device the short version, and ends in time whatever it draws', async () => {
    const d = device({ ms: () => 400 });
    const r = await play(d);
    expect(r.short).toBe(true);
    expect(ids(r)).toEqual(['menu', 'pad']);
    expect(r.rounds[0]!.again).not.toBeNull();
    expect(d.now()).toBeLessThan(60_000);
  });

  it('does not wait for ever for what does not arrive: it says what was missing, and leaves out what there is no time for', async () => {
    const d = device({ loadS: () => 1e6 });
    const r = await play(d, { report: fresh() });
    expect(r.rounds[0]!.scenes.every((s) => s.cut === 'loading' && s.loaded === null && s.missing.join() === 'terrain' && s.frames > 0)).toBe(true);
    const many: SceneTable = { ...TABLE, scenes: Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, name: 'x', scenario: 'x' })) };
    const e = device({ loadS: () => 1e6 });
    const long = await runPerformance(e.host, many, fresh(), { others: false, stop: new AbortController().signal });
    expect(long.ended).toBe('time');
    expect(long.rounds[0]!.again).not.toBeNull();
    expect(e.now()).toBeLessThan((PACE.totalS + 2 * 20) * 1000);
  });

  it('gives its scenes their whole time however long the page took to load, and a slow line every scene of the short version', async () => {
    const some = (r: PerfReport): unknown => [ids(r), r.rounds[0]!.again?.id];
    const shortOnes = SHIPPED.scenes.filter((x) => x.short).map((x) => x.id);
    for (const short of [true, false]) {
      const late = device({ settledS: 110, loadS: () => 8 });
      expect(some(await runPerformance(late.host, SHIPPED, fresh({ short }), { others: false, stop: new AbortController().signal }))).toEqual([short ? shortOnes : SHIPPED.scenes.map((x) => x.id), 'menu']);
    }
    const slow = device({ ms: () => 50, loadS: () => 1e6 });
    const r = await runPerformance(slow.host, { ...SHIPPED, whole: { ...SHIPPED.whole, totalS: 90 } }, fresh(), { others: false, stop: new AbortController().signal });
    expect(r).toMatchObject({ short: false, ended: 'time' });
    expect(ids(r)).toEqual(expect.arrayContaining(shortOnes));
    expect(ids(r).length).toBeGreaterThan(shortOnes.length);
    expect(r.rounds[0]!.again).not.toBeNull();
    expect(slow.now()).toBeLessThan((90 + 3 * 30) * 1000);
  });

  it('does not wait for a ground that does not come: not when the player cancels, and not for longer than a scene may load', async () => {
    for (const cancel of [true, false]) {
      const d = device();
      const { place } = d.host;
      let waitsFrom = 0;
      d.host.place = (row) => {
        if (row?.id !== 'sea') return place(row);
        waitsFrom = d.now();
        return new Promise(() => undefined);
      };
      const stop = new AbortController();
      if (cancel) d.when(() => void (waitsFrom > 0 && d.now() - waitsFrom > 2000 && stop.abort()));
      const r = await play(d, { stop: stop.signal });
      const sea = r.rounds[0]!.scenes.find((s) => s.id === 'sea')!;
      expect(sea).toMatchObject({ cut: cancel ? 'cancelled' : 'loading', frames: 0, loaded: null });
      expect(r.ended).toBe(cancel ? 'cancelled' : 'whole');
      expect(ids(r).at(-1)).toBe(cancel ? 'sea' : 'town');
      if (cancel) expect(d.now() - waitsFrom).toBeLessThan(2100);
      expect(d.seen.placed.at(-1)).toBeNull();
    }
  });

  it('comes to its end when the player\'s own renderer does not come back', async () => {
    const d = device();
    const { use } = d.host;
    d.host.use = (s) => (s === null ? new Promise(() => undefined) : use(s));
    const r = await play(d, { others: true });
    expect(r).toMatchObject({ ended: 'whole', at: null, said: ["back to the player's setting: it took too long to start"] });
  });

  it('stops within a frame when the player cancels, in a scene or while the graphics change, and everything is put back', async () => {
    for (const scene of ['sea', 'pad'] as const) {
      const d = device();
      const stop = new AbortController();
      let cancelledAt = 0;
      d.when(() => {
        const late = scene === 'pad' ? d.seen.set.length > 0 : true;
        if (d.row() === scene && late && !stop.signal.aborted) {
          stop.abort();
          cancelledAt = d.now();
        }
      });
      const r = await play(d, { others: true, stop: stop.signal });
      expect(r.ended).toBe('cancelled');
      expect(d.now() - cancelledAt).toBeLessThanOrEqual(16);
      expect(d.seen.placed.at(-1)).toBeNull();
      expect(d.seen.set.at(-1) ?? null).toBeNull();
      expect(r.rounds.at(-1)!.scenes.at(-1)).toMatchObject({ id: scene, cut: 'cancelled' });
    }
  });

  it('does not wait for a renderer that is still loading when the player cancels, and leaves one out that does not come', async () => {
    for (const cancel of [true, false]) {
      const d = device();
      const { use } = d.host;
      d.host.use = (s) => (s === null ? use(s) : new Promise(() => void d.seen.set.push(s)));
      const stop = new AbortController();
      if (cancel) d.when(() => void (d.seen.set.length > 0 && stop.abort()));
      const r = await play(d, { others: true, stop: stop.signal });
      expect(r.rounds).toHaveLength(1);
      expect(r.ended).toBe(cancel ? 'cancelled' : 'whole');
      expect(r.said).toEqual(cancel ? [] : ['full low: it took too long to start', 'lite automatic: it took too long to start']);
      expect(d.seen.set.at(-1)).toBeNull();
    }
  });

  it('lives through a lost graphics card and says so', async () => {
    const d = device();
    d.when(() => {
      if (d.row() === 'sea') d.lose();
      if (d.now() > 40_000) d.regain();
    });
    const r = await play(d, { others: true });
    expect(r.ended).toBe('broken');
    expect(r.rounds).toHaveLength(1);
    expect(r.rounds[0]!.scenes.at(-1)).toMatchObject({ id: 'sea', cut: 'lost' });
    expect(r.said).toContain('The browser lost the graphics card during the test.');
    expect(d.seen.placed.at(-1)).toBeNull();
  });

  it('goes on past a scene that cannot be shown', async () => {
    const d = device();
    const { place } = d.host;
    d.host.place = async (row) => (row?.id === 'sea' ? Promise.reject(new Error('no ground there')) : place(row));
    const r = await play(d);
    expect(r.rounds[0]!.scenes.map((s) => s.cut)).toEqual([null, null, 'failed', null]);
    expect(r.said).toEqual(['sea: no ground there']);
    expect(r.ended).toBe('whole');
  });

  it('leaves behind at every step how far it got, for the page that dies', async () => {
    const d = device();
    await play(d);
    const at = d.seen.kept.map((r) => r.at);
    expect(at).toContain('The sea');
    const dying = d.seen.kept.find((r) => r.at === 'The sea')!;
    expect(ids(dying)).toEqual(['menu', 'pad']);
    expect(readReport(dying)).toMatchObject({ ok: true });
    expect(at.at(-1)).toBeNull();
  });

  it('measures only while somebody looks', async () => {
    const d = device();
    let gone = false;
    d.when(() => {
      if (d.row() !== 'pad' || gone) return;
      gone = true;
      d.away(60_000);
    });
    const r = await play(d);
    expect(r.away).toBe(60);
    expect(r.ended).toBe('whole');
    expect(r.rounds[0]!.scenes.every((s) => s.seconds < 7)).toBe(true);
  });
});
