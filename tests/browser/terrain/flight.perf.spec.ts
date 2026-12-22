/**
 * THE TERRAIN'S MAIN-THREAD TIME IN THE APP'S FLIGHT (request app-integration-27). The app's timer books the
 * terrain's `prepare` hook whole (`terrain.prepare`, src/app/featureTiming.ts); in the browser mission it was the
 * largest main-thread item in 72 phases of 78. This spec opens the app's own page where a figure is wanted (the
 * QA scenarios are captures of the nominal flight), at 2560 x 1440, render scale 1, governor off, and reads the
 * hook's OWN breakdown frame by frame (`TerrainDebug.stats().cpu`, through `window.__app.terrainStats()`):
 *
 *   prepare = select + prefetch + stream (upload of it) + records + lists + rocksPrepare + coverPrepare
 *
 * The request's two lines, asserted softly so that every phase is measured and printed whatever one of them says:
 *   REST     a phase whose camera crosses no tile boundary (parked, a coast): `terrain.prepare` <= 2 ms at p99;
 *   DESCENT  the way down to a surface: NO frame of `terrain.prepare` over 6 ms.
 * A phase marked RECORD is printed and judged against nothing (a low orbit crosses tile boundaries all the time).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/terrain/flight.perf.spec.ts --project=perf
 *
 * `FLIGHT_PHASES=<name part>,...` runs only the phases whose name contains one of the parts. The numbers of a
 * run go to out/terrain/flight-perf-<commit>.json with the machine's load at its start.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { AppBrief } from '../../../src/app/testHooks';
import { assertDiscreteGpu, expect, openPage, test, waitIdle, withGpuLock } from '../harness';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });
test.setTimeout(45 * 60_000);

const ROOT = process.cwd();
const PARTS = ['prepare', 'select', 'prefetch', 'stream', 'upload', 'records', 'lists', 'rocksPrepare', 'coverPrepare', 'shadow', 'gbuffer', 'hooks', 'upFind', 'upWrite', 'upImage', 'upTile', 'upMips', 'upSubmit', 'upLooked', 'pending'] as const;
type Part = (typeof PARTS)[number];
/** An upload pass by part (`TerrainDebug.stats().cpu.up*`): where its time went. */
const uploadParts = (w: Record<Part, number>): string =>
  `finding layers among ${w.upLooked} arrivals ${ms(w.upFind)}, writes ${ms(w.upWrite)}, image copies ${ms(w.upImage)}, tile and record ${ms(w.upTile)}, mips ${ms(w.upMips)}, submit ${ms(w.upSubmit ?? 0)}`;

interface Stat {
  p50: number;
  p99: number;
  max: number;
}

interface Group {
  /** The pilot's phase and the clock rate (`<phase> x<warp>`), or the phase's own name. */
  name: string;
  frames: number;
  parts: Record<Part, Stat>;
  /** Frames whose `prepare` was over 2 ms and over 6 ms. */
  over2: number;
  over6: number;
  /** Tiles uploaded in the group's frames, and the frames that uploaded any. */
  uploads: number;
  uploadFrames: number;
  /** The frame with the largest `prepare`: every part of it, the tiles it uploaded, and where the craft was. */
  worst: Record<Part, number> & { uploads: number; altitudeRadar: number };
  /** The frame with the slowest upload pass (null: no frame of the group uploaded or looked at anything). */
  slowUpload: (Record<Part, number> & { uploads: number }) | null;
  /**
   * The selection kept at rest: frames in which the camera selection of the body nearest to the camera was NOT
   * walked (`kept`), and for the others why it was (`WALK_WHY` of src/render/terrain/feature.ts, by name).
   */
  kept: number;
  walkedWhy: Record<string, number>;
}

interface Sampled {
  groups: Group[];
  /** At the end of the window: what the selection and the placements held. */
  end: { warp: number; altitudeRadar: number; situation: string; vessels: number; bodies: Record<string, { deepestLevel: number; nodes: number }>; rocks: Record<string, number>; cover: Record<string, number>; ready: number; queued: number; lodScale: number; demandTiles: number; freeTileLayers: number; dropped: number; stalled: number; stalledTotal: number; uploading: number; loading: number; evicted: number; cancelled: number };
  /** The app's own timer over the same frames: the main thread's frame and the terrain's hooks (p50 / p99 / max). */
  app: { frame: Stat; terrain: Stat };
}

interface Phase {
  name: string;
  page: string;
  warp: number;
  /**
   * Frames sampled. A descent: at most this many, ending three seconds after the craft has landed. A flight
   * under the pilot ('flight'): at most this many, ending 1500 frames into the phase named by `until`.
   */
  frames: number;
  /**
   * 'rest' and 'descent': the request's two lines. 'flight': a stretch of the mission under the pilot, grouped
   * by its phases; the coasts and the stay on the surface among them are judged by the rest line, the others
   * are recorded. 'record': printed only.
   */
  line: 'rest' | 'descent' | 'flight' | 'record';
  /** 'flight': the pilot's phase (the beginning of its name) in which the window ends. */
  until?: string;
  /** Group the frames by the pilot's phase and the clock rate. */
  byPilotPhase?: boolean;
}

const APP = 'scale=1&governor=off&mute=1';
const PHASES: Phase[] = [
  { name: 'surface (parked on the Moon), warp 1', page: `/?scenario=qa-lunar-surface&${APP}`, warp: 1, frames: 900, line: 'rest' },
  { name: 'surface (parked on the Moon), warp 100', page: `/?scenario=qa-lunar-surface&${APP}`, warp: 100, frames: 900, line: 'rest' },
  { name: 'translunar coast, warp 1', page: `/?scenario=qa-translunar&${APP}`, warp: 1, frames: 900, line: 'rest' },
  { name: 'translunar coast, warp 10000', page: `/?scenario=qa-translunar&${APP}`, warp: 10000, frames: 900, line: 'rest' },
  { name: 'trans-Earth coast, warp 10000', page: `/?scenario=qa-trans-earth&${APP}`, warp: 10000, frames: 900, line: 'rest' },
  { name: 'lunar orbit 100 km, warp 1', page: `/?scenario=qa-lunar-orbit&${APP}`, warp: 1, frames: 900, line: 'record' },
  { name: 'lunar orbit 100 km coast, warp 1000', page: `/?scenario=qa-lunar-orbit&${APP}`, warp: 1000, frames: 900, line: 'rest' },
  { name: 'parking orbit, warp 1', page: `/?scenario=qa-leo&${APP}`, warp: 1, frames: 900, line: 'record' },
  { name: 'parking orbit coast, warp 100', page: `/?scenario=qa-leo&${APP}`, warp: 100, frames: 900, line: 'rest' },
  { name: 'powered descent to the lunar surface (the pilot)', page: `/?scenario=qa-powered-descent&pilot=1&view=chase&${APP}`, warp: 1, frames: 60_000, line: 'descent', byPilotPhase: true },
  // After the lift-off the descent stage stays on the Moon: a second vessel within two kilometres of a surface,
  // which the camera leaves behind. In the mission it is an observer of the terrain for the rest of the flight.
  { name: 'lunar lift-off, ascent and the coasts after it (the pilot; the descent stage stays behind)', page: `/?scenario=qa-lunar-surface&pilot=1&view=chase&${APP}`, warp: 1, frames: 26_000, line: 'flight', byPilotPhase: true, until: 'tei:coast' },
  // The mission's worst phases for the terrain's `prepare` (request terrain-render-13: vertical at 4x, 0.2 km over
  // the home pad, then the pitch programme): the ascent from the pad under the pilot at its own clock rates.
  { name: 'the ascent from the home pad (the pilot, its own clock rates)', page: `/?scenario=lunar-direct&pilot=1&view=chase&${APP}`, warp: 1, frames: 9000, line: 'flight', byPilotPhase: true, until: 'pitchProgramme' },
];

/** The phases of a flight under the pilot that the rest line judges: its coasts and the stay on the surface. */
const atRest = (group: string): boolean => /coast|^surface /i.test(group);

/** The names of `WALK_WHY` (src/render/terrain/feature.ts), by its numbers. */
const WHY = ['kept', 'wanted', 'eager', 'fading', 'cut', 'resume', 'gap', 'tiles', 'deferred', 'K', 'cap', 'observers', 'observerKind', 'cameraMoved', 'observerMoved', 'frustum'];

const ms = (x: number): string => x.toFixed(2);

/** Who holds the machine's slots now (the gate's own words): what ran beside the measurement. */
const machineLoad = (): string => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'dev', 'heavy.mjs'), '--status'], { encoding: 'utf8', timeout: 30_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().replace(/\s+/g, ' ');
};

/** The commit whose pages the run is served (the harness's own word; HEAD may have moved on since the run began). */
const headCommit = (): string => process.env.FTO_HARNESS_COMMIT?.slice(0, 8) ?? spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();

/** Raise the clock rate with the app's own key until it runs at `factor` (the session may refuse a rate where the craft is). */
async function warpTo(page: Page, factor: number): Promise<number> {
  for (let presses = 0; presses < 14; presses++) {
    const now = await page.evaluate(() => window.__app!.brief().warpFactor);
    if (now >= factor) break;
    await page.keyboard.press('Period');
    await page.evaluate(() => window.__test!.waitFrames(6));
  }
  return page.evaluate(() => window.__app!.brief().warpFactor);
}

/** Sample the terrain's own breakdown in every frame of a window, inside the page. */
async function sample(page: Page, phase: Phase): Promise<Sampled> {
  return page.evaluate(
    async ({ parts, frames, byPilotPhase, name, descent, until, why }) => {
      const app = window.__app!;
      const api = window.__test!;
      interface Acc {
        rows: number[][];
        uploads: number;
        uploadFrames: number;
        worst: number[] | null;
        worstUploads: number;
        worstAltitude: number;
        slowUp: number[] | null;
        slowUpUploads: number;
        why: number[];
      }
      const uploadAt = parts.indexOf('upload');
      const groups = new Map<string, Acc>();
      const stat = (v: number[]): { p50: number; p99: number; max: number } => {
        const s = [...v].sort((a, b) => a - b);
        const at = (q: number): number => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]!;
        return { p50: at(0.5), p99: at(0.99), max: s[s.length - 1]! };
      };
      app.resetCpu();
      let landedFor = 0;
      let inLast = 0;
      for (let i = 0; i < frames; i++) {
        await api.waitFrames(1);
        const cpu = app.terrainStats().cpu;
        const b: AppBrief | null = byPilotPhase || descent ? app.brief() : null;
        const pilotPhase = byPilotPhase ? (api.pilot?.phase() ?? 'no pilot') : '';
        const key = byPilotPhase ? `${pilotPhase} x${b!.warpFactor}` : name;
        // A flight ends 1500 frames into the phase it is flown to.
        if (until !== null && pilotPhase.startsWith(until) && ++inLast >= 1500) break;
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { rows: [], uploads: 0, uploadFrames: 0, worst: null, worstUploads: 0, worstAltitude: 0, slowUp: null, slowUpUploads: 0, why: new Array<number>(why.length).fill(0) }));
        g.why[Math.min(why.length - 1, cpu['walkWhy'] ?? 0)]!++;
        const row = parts.map((p) => cpu[p] ?? 0);
        g.rows.push(row);
        const uploads = cpu['uploads'] ?? 0;
        g.uploads += uploads;
        if (uploads > 0) g.uploadFrames++;
        if (!g.worst || row[0]! > g.worst[0]!) {
          g.worst = row;
          g.worstUploads = uploads;
          g.worstAltitude = b ? b.altitudeRadar : app.brief().altitudeRadar;
        }
        if (row[uploadAt]! > 0 && (!g.slowUp || row[uploadAt]! > g.slowUp[uploadAt]!)) {
          g.slowUp = row;
          g.slowUpUploads = uploads;
        }
        // A descent ends three seconds after the craft stands on the ground.
        if (descent && b!.situation === 'landed' && ++landedFor >= 180) break;
      }
      const cpuApp = app.cpu();
      const t = app.terrainStats();
      const b = app.brief();
      return {
        groups: [...groups].map(([key, g]) => ({
          name: key,
          frames: g.rows.length,
          parts: Object.fromEntries(parts.map((p, k) => [p, stat(g.rows.map((r) => r[k]!))])),
          over2: g.rows.filter((r) => r[0]! > 2).length,
          over6: g.rows.filter((r) => r[0]! > 6).length,
          uploads: g.uploads,
          uploadFrames: g.uploadFrames,
          worst: { ...Object.fromEntries(parts.map((p, k) => [p, g.worst![k]!])), uploads: g.worstUploads, altitudeRadar: g.worstAltitude },
          slowUpload: g.slowUp ? { ...Object.fromEntries(parts.map((p, k) => [p, g.slowUp![k]!])), uploads: g.slowUpUploads } : null,
          kept: g.why[0]!,
          walkedWhy: Object.fromEntries(why.map((w, k) => [w, g.why[k]!] as const).filter(([, n], k) => k > 0 && n > 0)),
        })),
        end: { warp: b.warpFactor, altitudeRadar: b.altitudeRadar, situation: b.situation, vessels: b.vessels, bodies: Object.fromEntries(Object.entries(t.bodies).map(([id, x]) => [id, { deepestLevel: x.deepestLevel, nodes: x.nodes }])), rocks: t.rocks, cover: t.cover, ready: t.stream['ready'] ?? 0, queued: t.stream['queued'] ?? 0, lodScale: t.stream['lodScale'] ?? 1, demandTiles: t.stream['demandTiles'] ?? 0, freeTileLayers: t.stream['freeTileLayers'] ?? 0, dropped: t.stream['droppedTotal'] ?? 0, stalled: t.stream['stalled'] ?? 0, stalledTotal: t.stream['stalledTotal'] ?? 0, uploading: t.stream['uploading'] ?? 0, loading: t.stream['loading'] ?? 0, evicted: t.stream['evictedTotal'] ?? 0, cancelled: t.stream['cancelledTotal'] ?? 0 },
        app: {
          frame: { p50: cpuApp.frame.p50, p99: cpuApp.frame.p99, max: cpuApp.frame.max },
          terrain: { p50: cpuApp.features['terrain']?.p50 ?? 0, p99: cpuApp.features['terrain']?.p99 ?? 0, max: cpuApp.features['terrain']?.max ?? 0 },
        },
      };
    },
    { parts: [...PARTS], frames: phase.frames, byPilotPhase: phase.byPilotPhase === true, name: phase.name, descent: phase.line === 'descent', until: phase.until ?? null, why: WHY },
  ) as Promise<Sampled>;
}

function print(phase: Phase, s: Sampled): void {
  for (const g of s.groups) {
    const p = g.parts;
    console.log(
      `[flight] ${phase.name}${phase.byPilotPhase ? ` | ${g.name}` : ''}: terrain.prepare p50 ${ms(p.prepare.p50)} / p99 ${ms(p.prepare.p99)} / max ${ms(p.prepare.max)} ms over ${g.frames} frames (over 2 ms: ${g.over2}, over 6 ms: ${g.over6}); ` +
        `parts p50 | p99: select ${ms(p.select.p50)} | ${ms(p.select.p99)}, prefetch ${ms(p.prefetch.p50)} | ${ms(p.prefetch.p99)}, stream ${ms(p.stream.p50)} | ${ms(p.stream.p99)} (upload ${ms(p.upload.p50)} | ${ms(p.upload.p99)}), records ${ms(p.records.p50)} | ${ms(p.records.p99)}, lists ${ms(p.lists.p50)} | ${ms(p.lists.p99)}, rocks ${ms(p.rocksPrepare.p50)} | ${ms(p.rocksPrepare.p99)}, cover ${ms(p.coverPrepare.p50)} | ${ms(p.coverPrepare.p99)}; ` +
        `casters p99 ${ms(p.shadow.p99)}, g-buffer hook p99 ${ms(p.gbuffer.p99)}, all hooks p99 ${ms(p.hooks.p99)}; tiles uploaded ${g.uploads} in ${g.uploadFrames} frames; ` +
        `the camera selection's tiles wanted and not held p50 ${p.pending.p50.toFixed(0)} / p99 ${p.pending.p99.toFixed(0)}; upload's mips p99 ${ms(p.upMips.p99)}, submit p99 ${ms(p.upSubmit.p99)}; ` +
        `selection kept in ${g.kept} of ${g.frames} frames${g.kept < g.frames ? ` (walked because: ${Object.entries(g.walkedWhy).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${w} ${n}`).join(', ')})` : ''}; ` +
        `worst frame (radar ${g.worst.altitudeRadar.toFixed(0)} m): prepare ${ms(g.worst.prepare)} = select ${ms(g.worst.select)} + prefetch ${ms(g.worst.prefetch)} + stream ${ms(g.worst.stream)} (upload ${ms(g.worst.upload)}, ${g.worst.uploads} tiles: ${uploadParts(g.worst)}) + records ${ms(g.worst.records)} + lists ${ms(g.worst.lists)} + rocks ${ms(g.worst.rocksPrepare)} + cover ${ms(g.worst.coverPrepare)}` +
        (g.slowUpload ? `; slowest upload pass ${ms(g.slowUpload.upload)} ms for ${g.slowUpload.uploads} tiles (${uploadParts(g.slowUpload)}), in a frame of ${ms(g.slowUpload.prepare)}` : ''),
    );
  }
  console.log(
    `[flight] ${phase.name}: at the end warp ${s.end.warp}x, radar ${s.end.altitudeRadar.toFixed(0)} m, ${s.end.situation}, ${s.end.vessels} vessel(s); ${Object.entries(s.end.bodies).map(([id, b]) => `${id} level ${b.deepestLevel}, ${b.nodes} nodes`).join('; ')}; rocks ${s.end.rocks['instances']} in ${s.end.rocks['chunks']} chunks, cover ${s.end.cover['instances']}; ${s.end.ready} tiles ready, ${s.end.queued} queued, ${s.end.freeTileLayers} tile layers free, live demand ${s.end.demandTiles} tiles, factor on K ${s.end.lodScale.toFixed(3)}, ${s.end.dropped} given up; arrived and waiting ${s.end.uploading} (${s.end.stalled} of them for a layer; ${s.end.stalledTotal} such waits so far), ${s.end.loading} baking, ${s.end.evicted} evicted and ${s.end.cancelled} cancelled so far; ` +
      `the app's timer: frame p50 ${ms(s.app.frame.p50)} / p99 ${ms(s.app.frame.p99)}, terrain's hooks p50 ${ms(s.app.terrain.p50)} / p99 ${ms(s.app.terrain.p99)} (its last 300 frames)`,
  );
}

test('terrain.prepare in the phases of the flight: its own breakdown, at rest and on the way down', async ({ page }) => {
  const only = (process.env.FLIGHT_PHASES ?? '').split(',').map((x) => x.trim()).filter((x) => x.length > 0);
  const phases = PHASES.filter((p) => only.length === 0 || only.some((o) => p.name.includes(o)));
  expect(phases.length, 'phases to measure').toBeGreaterThan(0);
  const commit = headCommit();
  const load = machineLoad();
  console.log(`[flight] pages of commit ${commit}; the machine at the start: ${load}`);
  const record: { phase: Phase; warpReached: number; settled: boolean; sampled: Sampled }[] = [];
  await withGpuLock(async () => {
    let opened = '';
    for (const phase of phases) {
      // A phase at a higher clock rate goes on from the page of the phase before it when it is the same page.
      if (phase.page !== opened || phase.warp === 1) {
        await openPage(page, phase.page, { timeoutMs: 300_000 });
        await assertDiscreteGpu(page);
        // The loading screen has gone (it uploads with a raised budget while it covers the scene).
        await page.waitForFunction(() => !window.__app!.loading().active, undefined, { timeout: 300_000 });
        opened = phase.page;
      }
      // Under the pilot the flight goes on from the moment the page is up: nothing is waited for.
      const piloted = phase.line === 'descent' || phase.line === 'flight';
      let settled = true;
      if (!piloted) {
        try {
          await waitIdle(page, 30, 90_000);
        } catch {
          settled = false;
        }
      }
      const warpReached = phase.warp > 1 ? await warpTo(page, phase.warp) : await page.evaluate(() => window.__app!.brief().warpFactor);
      // Two seconds for the clock rate to take (the ground-speed caps follow it) before the window.
      if (!piloted) await page.evaluate(() => window.__test!.waitFrames(120));
      const sampled = await sample(page, phase);
      print(phase, sampled);
      if (!settled) console.log(`[flight] ${phase.name}: NOT idle within 90 s before the window (measured as it was)`);
      if (warpReached !== phase.warp && !piloted) console.log(`[flight] ${phase.name}: the clock ran at ${warpReached}x, not at the ${phase.warp}x asked for`);
      record.push({ phase, warpReached, settled, sampled });
    }
  }, 40 * 60_000);

  const dir = path.join(ROOT, 'out', 'terrain');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `flight-perf-${commit}${only.length > 0 ? `-${only.join('+').replace(/[^a-z0-9+]+/gi, '_')}` : ''}.json`), JSON.stringify({ when: new Date().toISOString(), commit, load, phases: record }, null, 2));

  for (const r of record) {
    const frames = r.sampled.groups.reduce((n, g) => n + g.frames, 0);
    if (r.phase.line === 'descent') {
      expect.soft(r.sampled.end.situation, `${r.phase.name}: the craft stands on the surface at the end of the window`).toBe('landed');
      for (const g of r.sampled.groups) expect.soft(g.over6, `${r.phase.name} | ${g.name}: frames of terrain.prepare over 6 ms (of ${g.frames}; the largest ${ms(g.parts.prepare.max)} ms)`).toBe(0);
    } else if (r.phase.line === 'flight') {
      expect(frames, `${r.phase.name}: frames sampled`).toBeGreaterThan(0);
      expect.soft(r.sampled.groups.some((g) => g.name.startsWith(r.phase.until ?? '')), `${r.phase.name}: the flight reached the phase ${r.phase.until}`).toBe(true);
      for (const g of r.sampled.groups) {
        if (atRest(g.name) && g.frames >= 120) expect.soft(g.parts.prepare.p99, `${r.phase.name} | ${g.name}: terrain.prepare p99, ms (line: 2)`).toBeLessThanOrEqual(2);
      }
    } else {
      expect(frames, `${r.phase.name}: frames sampled`).toBe(r.phase.frames);
      if (r.phase.line === 'rest') {
        expect.soft(r.warpReached, `${r.phase.name}: the clock rate of the phase`).toBe(r.phase.warp);
        for (const g of r.sampled.groups) expect.soft(g.parts.prepare.p99, `${r.phase.name}: terrain.prepare p99, ms (line: 2)`).toBeLessThanOrEqual(2);
      }
    }
  }
});
