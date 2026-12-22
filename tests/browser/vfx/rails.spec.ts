/**
 * A PLUME IS DRAWN ONLY WHILE THE SIMULATION APPLIES ITS FORCE (the lead's point 5): the proof. Not an
 * acceptance run: skipped unless VFX_RAILS names its parts (`flight`, `moment`, or both, comma-separated).
 *
 * FLIGHT - the fleet-pads builder's rails flight again (tests/browser/vehicle/nozzle-cool.spec.ts, its flight): the
 * integration lab on the real session, scenario qa-trans-earth (the lunar stack's ascent stage and capsule coasting
 * home). The Lyra-A burns 10 s at full throttle with SAS on and is cut; rails are asked at once AS THE MISSION PILOT ASKS
 * THEM (again every second of the clock while the session refuses: the craft is still turning after its burn, and the
 * RCS damps it - the level it fires at when rails are granted is what rails freeze). At 0 s, 5 s, 60 s, an hour and a
 * day on rails the clock is held, a picture is taken from behind the stage, and a line says the RCS levels and the
 * engine's state as the session states them, the warp, the vessel's translation mode and the effects' plume instances
 * - ASSERTED 0 ON RAILS (soft: the run takes every picture). Then x1 after a cut: the residual flame is drawn at the
 * cut and gone 5 s later (the law off rails as it was). VFX_RAILS_WITHOUT=1 flies the rails arm again without the
 * effects package (`-novfx`): the pair with | without a day on rails, written beside each other with the count of
 * pixels that differ in the stage's box.
 *
 * MOMENT - the mission's picture out/screens/mission-menu/12-moon-soi-exit-chase.png in the game's own page: the app on
 * qa-trans-earth (the same ascent stage and capsule coasting home), the chase view in its default framing with the
 * HUD, the same burn, cut and rails asked at once, the picture a day on rails. It is the mission's STATE (rails begun
 * while the RCS fired), not the mission's flight: the browser mission reaches the Moon's sphere exit after 38 minutes,
 * over a job of the gate.
 *
 * Pictures: out/screens/vfx/rails/<VFX_RAILS_TAG, else AT_COMMIT, else 'head'>/.
 *   VFX_RAILS=flight,moment VFX_RAILS_WITHOUT=1 node tools/dev/heavy.mjs --class=gpu -- \
 *     npx playwright test tests/browser/vfx/rails.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test, waitIdle } from '../harness';

const parts = (process.env.VFX_RAILS ?? '').split(',').filter(Boolean);
const TAG = process.env.VFX_RAILS_TAG ?? process.env.AT_COMMIT ?? 'head';
const DIR = `vfx/rails/${TAG}`;

test.skip(parts.length === 0, 'set VFX_RAILS=flight,moment');

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface RailsState {
  ut: number;
  warp: { index: number; factor: number; onRails: boolean };
  mode: string;
  throttleActual: number;
  shutdownAge: number;
  /** The RCS levels over 0, as the session states them. */
  rcs: number[];
  plumes: number | null;
  clusters: string;
  railsHeld: number | null;
  lights: number | null;
  errors: string[];
}

/** The session's state of the active craft and what the effects make of it (null where the page has no effects or no handle). */
const railsState = (page: Page): Promise<RailsState> =>
  page.evaluate(() => {
    const w = window as Loose;
    const snap = w.__test.state();
    const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
    const engine = v.parts.find((q: Loose) => q.def === 'lyra-a').modules.find((x: Loose) => x.type === 'engine');
    const rcs: number[] = [];
    for (const p of v.parts) for (const m of p.modules) if (m.type === 'rcs') for (const l of m.levels) if (l > 0) rcs.push(l);
    const vfx = w.__integration?.handles?.['vfx.createVfxFeature'];
    const stats = vfx ? vfx.debug.stats() : null;
    const clusters = vfx ? (vfx.debug.clusters() as Loose[]).map((c) => `${c.kind}:${c.lookId}:${c.nozzles.map((z: Loose) => z.throttle.toFixed(3)).join('/')}`).join(' ') : '';
    const lights = w.__app ? (w.__app.frameLights() as unknown[]).length : null;
    return {
      ut: snap.ut,
      warp: { index: snap.warp.index, factor: snap.warp.factor, onRails: snap.warp.onRails },
      mode: v.translationMode,
      throttleActual: engine.throttleActual,
      shutdownAge: engine.shutdownAge,
      rcs,
      plumes: stats ? stats.plumeInstances : null,
      clusters,
      railsHeld: stats ? stats.railsHeld : null,
      lights,
      errors: w.__test.errors,
    };
  });

const label = (s: number): string => (s >= 86400 ? `${s / 86400}d` : s >= 3600 ? `${s / 3600}h` : `${s}s`);

/** Run until the clock has passed `ut` (a frame at a time), then hold it. */
async function runTo(page: Page, ut: number, timeoutMs: number): Promise<void> {
  await page.evaluate(() => (window as Loose).__test.setPaused(false));
  await page.waitForFunction((t) => (window as Loose).__test.state().ut >= t, ut, { timeout: timeoutMs, polling: 'raf' });
  await page.evaluate(() => (window as Loose).__test.setPaused(true));
}

/** Burn the Lyra-A at full throttle for `seconds` at x1, cut, wait for its shutdown; the cut's time. */
async function burnAndCut(page: Page, seconds: number): Promise<number> {
  const t0 = await page.evaluate(() => {
    const w = window as Loose;
    w.__test.commands.setWarpLevel(0);
    w.__test.setPaused(false);
    w.__test.setControls({ throttle: 1 });
    return w.__test.state().ut as number;
  });
  await page.waitForFunction((t) => (window as Loose).__test.state().ut >= t, t0 + seconds, { timeout: 120_000, polling: 'raf' });
  await page.evaluate(() => (window as Loose).__test.setControls({ throttle: 0 }));
  await page.waitForFunction(
    () => {
      const w = window as Loose;
      const snap = w.__test.state();
      const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
      const m = v.parts.find((q: Loose) => q.def === 'lyra-a').modules.find((x: Loose) => x.type === 'engine');
      return m.throttleActual === 0 && m.thrust === 0 && m.shutdownAge >= 0;
    },
    undefined,
    { timeout: 30_000, polling: 'raf' },
  );
  return page.evaluate(() => {
    const w = window as Loose;
    const snap = w.__test.state();
    const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
    const m = v.parts.find((q: Loose) => q.def === 'lyra-a').modules.find((x: Loose) => x.type === 'engine');
    return (snap.ut as number) - (m.shutdownAge as number);
  });
}

/** Warp level `index` as the mission pilot asks it (src/pilot/core.ts `setWarp`): again every second of the clock while refused; then held. */
async function setWarp(page: Page, index: number, rails: boolean): Promise<void> {
  const t0 = await page.evaluate(() => (window as Loose).__test.state().ut as number);
  const reasons = new Set<string>();
  await page.evaluate(() => (window as Loose).__test.setPaused(false));
  for (;;) {
    const r = await page.evaluate((i) => {
      const w = window as Loose;
      const res = w.__test.commands.setWarpLevel(i);
      const s = w.__test.state();
      return { reason: (res.reason ?? s.warp.limitedBy ?? '') as string, index: s.warp.index as number, onRails: s.warp.onRails as boolean, ut: s.ut as number };
    }, index);
    if (r.reason) reasons.add(r.reason);
    if (r.onRails === rails && r.index === index) break;
    if (r.ut - t0 > 120) throw new Error(`warp ${index}: not granted in 120 s of the clock (${[...reasons].join('; ')})`);
    await page.waitForFunction((t) => (window as Loose).__test.state().ut >= t + 1 || (window as Loose).__test.state().warp.onRails, r.ut, { timeout: 60_000, polling: 'raf' });
  }
  await page.evaluate(() => (window as Loose).__test.setPaused(true));
  const t1 = await page.evaluate(() => (window as Loose).__test.state().ut as number);
  console.log(`[rails] warp ${index} after ${(t1 - t0).toFixed(2)} s of the clock${reasons.size ? ` (${[...reasons].join('; ')})` : ''}`);
}

async function shot(page: Page, name: string, cutUt: number): Promise<{ state: RailsState; buffer: Buffer }> {
  await waitIdle(page, 48);
  const s = await saveScreenshot(page, DIR, name);
  const st = await railsState(page);
  console.log(
    `[rails] ${TAG} ${name}: ${path.relative(process.cwd(), s.file)} mean ${s.stats.meanLuma.toFixed(1)}; after cut ${(st.ut - cutUt).toFixed(3)} s; ` +
      `warp x${st.warp.factor}${st.warp.onRails ? ' RAILS' : ''}; vessel ${st.mode}; throttleActual ${st.throttleActual} shutdownAge ${st.shutdownAge.toFixed(4)}; ` +
      `RCS levels [${st.rcs.map((l) => l.toFixed(3)).join(' ')}]; plume instances ${st.plumes ?? '-'} [${st.clusters}]; held on rails ${st.railsHeld ?? '-'}; frame lights ${st.lights ?? '-'}` +
      `${st.errors.length ? `; ERRORS ${st.errors.join(' | ')}` : ''}`,
  );
  return { state: st, buffer: s.buffer };
}

const RAILS_TIMES: [number, number][] = [
  // [seconds after the cut, warp index that gets there]
  [0, 5],
  [5, 5],
  [60, 5],
  [3600, 8],
  [86400, 9],
];

/** The rails arm: burn, cut, rails at once, pictures at each time; returns the day's picture. */
async function railsArm(page: Page, tag: string, effects: boolean): Promise<Buffer> {
  const cut = await burnAndCut(page, 10);
  let day: Buffer | null = null;
  let index = -1;
  for (const [s, wi] of RAILS_TIMES) {
    if (wi !== index) {
      await setWarp(page, wi, true);
      index = wi;
    }
    if (s > 0) await runTo(page, cut + s, s >= 86400 ? 120_000 : 60_000);
    const { state, buffer } = await shot(page, `flight${tag}-rails-${label(s)}`, cut);
    expect.soft(state.mode, `the vessel on rails at ${label(s)}`).toBe('rails');
    if (effects) {
      expect.soft(state.plumes, `plume instances on rails at ${label(s)} [${state.clusters}]`).toBe(0);
      if (state.rcs.length > 0) console.log(`[rails] ${TAG} ${label(s)}: the session states ${state.rcs.length} RCS level(s) over 0 on rails (max ${Math.max(...state.rcs).toFixed(3)}): rule 1 holds them back (held on rails ${state.railsHeld})`);
    }
    if (s >= 86400) day = buffer;
  }
  await setWarp(page, 0, false);
  return day!;
}

async function openFlight(page: Page, without: string): Promise<void> {
  await openPage(page, `/labs/integration/?hud=0&governor=off&without=${without}&sim=real&scenario=qa-trans-earth`, { timeoutMs: 240_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => {
    const w = window as Loose;
    // From behind the stage a little off its axis (the mission's chase view of 12-moon-soi-exit), vessel frame: the
    // Lyra-A's exit is 4.2 m under the capsule's origin.
    w.__lab.camera.spec = { type: 'vessel', vesselId: 'active', offset: [0.5, -13.5, 0.8], lookAt: [0, -2.5, 0] };
    w.__lab.camera.settings.fovY = (32 * Math.PI) / 180;
    w.__test.commands.setSasEnabled(true);
  });
  await waitIdle(page, 30, 240_000);
}

/** Pixels of two pictures of one size that differ by more than `level` in a channel, inside the central box of `share` of each side; and the largest difference. */
function differ(a: Buffer, b: Buffer, level: number, share: number): { pixels: number; max: number; box: string } {
  const pa = PNG.sync.read(a);
  const pb = PNG.sync.read(b);
  const x0 = Math.round((pa.width * (1 - share)) / 2);
  const y0 = Math.round((pa.height * (1 - share)) / 2);
  const x1 = pa.width - x0;
  const y1 = pa.height - y0;
  let pixels = 0;
  let max = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * pa.width + x) * 4;
      const d = Math.max(Math.abs(pa.data[i]! - pb.data[i]!), Math.abs(pa.data[i + 1]! - pb.data[i + 1]!), Math.abs(pa.data[i + 2]! - pb.data[i + 2]!));
      if (d > level) pixels++;
      if (d > max) max = d;
    }
  }
  return { pixels, max, box: `${x0},${y0}-${x1},${y1}` };
}

test('rails: no plume while the simulation applies no force (flight)', async ({ page }) => {
  test.skip(!parts.includes('flight'), 'VFX_RAILS has no "flight"');
  test.setTimeout(14 * 60_000);
  await openFlight(page, 'cockpit');
  const withVfx = await railsArm(page, '', true);
  // x1 after a cut: the residual flame is drawn at the cut and gone 5 s later.
  const cut = await burnAndCut(page, 10);
  await page.evaluate(() => (window as Loose).__test.setPaused(true));
  const at0 = await shot(page, 'flight-x1-0s', cut);
  expect.soft(at0.state.clusters, 'x1 at the cut: the residual flame is drawn').toContain('engine:');
  await runTo(page, cut + 5, 60_000);
  const at5 = await shot(page, 'flight-x1-5s', cut);
  expect.soft(at5.state.clusters, 'x1 5 s after the cut: the flame is gone').not.toContain('engine:');
  if (process.env.VFX_RAILS_WITHOUT) {
    await openFlight(page, 'cockpit,vfx');
    const without = await railsArm(page, '-novfx', false);
    const d = differ(withVfx, without, 8, 0.6);
    console.log(`[rails] ${TAG} a day on rails, with | without the effects: ${d.pixels} pixels differ by more than 8 levels in the stage's box ${d.box} (largest difference ${d.max})`);
    const dir = path.join(process.cwd(), 'out', 'screens', DIR);
    fs.writeFileSync(path.join(dir, 'pair-rails-1d.txt'), `with | without the effects a day on rails: ${d.pixels} pixels over 8 levels in ${d.box}, max ${d.max}\n`);
  }
});

test("rails: the mission's moment in the game's own page (moment)", async ({ page }) => {
  test.skip(!parts.includes('moment'), 'VFX_RAILS has no "moment"');
  test.setTimeout(10 * 60_000);
  await openPage(page, '/?scenario=qa-trans-earth&governor=off&mute=1&capturepill=0', { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => (window as Loose).__test.commands.setSasEnabled(true));
  await waitIdle(page, 30, 240_000);
  const cut = await burnAndCut(page, 10);
  await setWarp(page, 5, true);
  await shot(page, 'moment-rails-0s', cut);
  await setWarp(page, 9, true);
  await runTo(page, cut + 86400, 120_000);
  // The HUD's time strip and banners have settled; the chase rig in its default framing.
  await shot(page, 'moment-rails-1d', cut);
});
