/**
 * THE MISSION'S MOMENTS OF THE EFFECTS, IN THE GAME ITSELF (vfx round 3 of 2026-12-15): what the critic of the mission's
 * pictures saw (docs/qa/v2/mission-pictures.review-1.md, faults 2, 3 and 8), taken the way the mission takes them - the
 * game's own page, the real simulation, the mission's scripted pilot, the game's chase camera in its default framing, and
 * the PICTURE STOPS (src/app/pictureStops.ts: the game holds the simulation at a stop as its pause key does, the pictures
 * are taken, the flight runs on). A pair of runs on the pages of two commits (out/scratch/vfx/at.mjs; the pages' commit in
 * AT_COMMIT) gives the before | after.
 *
 * Parts (VFX_MOMENTS, a comma list; the spec is skipped without it):
 *  - `moon`: the scenario qa-powered-descent (the mission's lander and its descent orbit) flown by the mission's pilot
 *    to the landing target, stopped as the mission stops: 30, 10 and 3 m on the radar, the contact and a second after it.
 *    At each stop the chase picture, the effects' own counts and the frame's exposure. The flight's sun is the
 *    scenario's (the mission's landing hour).
 *  - `liftoff`: the scenario qa-lunar-surface (the same lander on the target, the same hour), the lift-off staged as the
 *    pilot stages it (full throttle, the next stage): 0.3 s and 1 s after the separation, and the milestone
 *    LUNAR_LIFTOFF (the mission's 11- picture). (The pilot itself stays 900 s on the surface first.)
 *  - `strip`: the integration lab's lunar surface (FakeSim, the same lander), hovering at 10 m on the descent engine at
 *    the throttle the mission's pilot had at 10 m (15 %), the sun pinned as in the image gate's lunar-touchdown or by
 *    VFX_STRIP_SUN ("az,el"): run 3 s, then twelve consecutive frames of 1/60 s, a picture after each.
 *  - `entry`: the scenario qa-entry-day (the sunlit entry) flown by the pilot; at the peak of the heating the core's three
 *    chase cameras (16, 60, 120 m, the chase rig's own azimuth 0); at the peak of the load (the mission's peak-g stop) the
 *    default framing, the same three, and the eye IN THE WAKE - straight behind the capsule along its flight path at
 *    20, 40 and 80 m (tools/footage/trailerCam.js `look: 'prograde'`, which puts the eye on the far side of the vessel).
 *    Each with the exposure the meter settled on and the hints the effects told it.
 *
 * Pictures: out/screens/vfx/r3/<AT_COMMIT or 'tree'>/<part>-<moment>.png; the numbers in the log, one line a picture,
 * beginning `[moments]`. Run (class gpu-shared: pictures, no time asserted):
 *   VFX_MOMENTS=moon,strip node out/scratch/vfx/at.mjs <sha>[,<sha>] -- tests/browser/vfx/moments.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';
import { captureBlinks, describeSummary, writeCapture } from '../render-core/blinkMeter';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TAG = process.env['AT_COMMIT'] ?? 'tree';
const OUT = path.join(ROOT, 'out', 'screens', 'vfx', 'r3', TAG);
const PARTS = (process.env['VFX_MOMENTS'] ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
const wanted = (part: string): boolean => PARTS.includes(part);

/** The game's settings for pictures: full scale, no governor, no calibration, no HUD (the ground under the lander is what is judged), the measurement handles. */
const GAME = 'scale=1&governor=off&hud=0&mute=1&pilotlabel=0&capturepill=0&coredebug=1';

test.use({ viewport: { width: 2560, height: 1440 } });
test.describe.configure({ timeout: 19 * 60_000 });

interface Brief {
  ut: number;
  met: number;
  altitudeAsl: number;
  altitudeRadar: number;
  verticalSpeed: number;
  throttle: number;
  warpFactor: number;
  situation: string;
}
interface AppHooks {
  loading(): { active: boolean };
  brief(): Brief;
  exposure(): { ev100: number; targetEv100: number };
  setPictureStops(stops: { id: string; trigger: Record<string, unknown>; seconds?: number; after?: string }[]): void;
  pictureStop(): { id: string; ut: number } | null;
  resumeFromPictureStop(): void;
  pictureStopsFired(): { id: string }[];
}
const app = (): AppHooks => (window as unknown as { __app: AppHooks }).__app;

/** The effects' own counts, the vessel's engines and the frame's exposure, as one line (read in the page). */
const STATE = `(() => {
  const v = window.__features && window.__features.vfx;
  const s = v ? v.debug.stats() : {};
  const st = window.__test.state();
  const av = st.vessels.find((x) => x.id === st.activeVesselId);
  const eng = [];
  if (av) for (const p of av.parts) for (const m of p.modules) if (m.type === 'engine' && (m.throttleActual > 0 || m.shutdownAge >= 0)) eng.push(p.def + ':' + m.throttleActual.toFixed(3) + '/' + Math.round(m.thrust) + 'N' + (m.shutdownAge >= 0 ? '/cut' + m.shutdownAge.toFixed(2) : ''));
  const e = window.__app.exposure();
  const star = st.bodies.find((b) => b.id === st.starId);
  let sunEl = null;
  if (av && star) {
    const n = (a) => { const l = Math.hypot(a.x, a.y, a.z); return { x: a.x / l, y: a.y / l, z: a.z / l }; };
    const u = n(av.r); const d = n({ x: star.rRoot.x - av.rRoot.x, y: star.rRoot.y - av.rRoot.y, z: star.rRoot.z - av.rRoot.z });
    sunEl = Math.asin(u.x * d.x + u.y * d.y + u.z * d.z) * 180 / Math.PI;
  }
  return JSON.stringify({ radar: +st.readouts.altitudeRadar.toFixed(2), alt: Math.round(st.readouts.altitudeAsl), mode: av ? av.translationMode : null, sit: av ? av.situation : null,
    mach: av ? +(av.aero.mach || 0).toFixed(1) : null, flux: av ? Math.round(av.aero.heatFlux) : null, plasma: av ? +av.aero.plasmaIntensity.toFixed(3) : null,
    plumes: s.plumeInstances, dust: s.dustSheets, ground: s.ground, particles: s.particles, spawned: s.spawned, plasmaN: s.plasma, trails: s.trailSegments, lights: s.lights,
    eng, ev: +e.ev100.toFixed(2), target: +e.targetEv100.toFixed(2), sunEl: sunEl === null ? null : +sunEl.toFixed(1) });
})()`;

async function shot(page: import('@playwright/test').Page, name: string): Promise<Buffer> {
  fs.mkdirSync(OUT, { recursive: true });
  const buf = await page.screenshot();
  fs.writeFileSync(path.join(OUT, `${name}.png`), buf);
  const state = (await page.evaluate(STATE)) as string;
  console.log(`[moments] ${TAG} ${name}: ${state}`);
  return buf;
}

async function openGame(page: import('@playwright/test').Page, query: string): Promise<void> {
  await openPage(page, `/?${query}&${GAME}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => {
    const a = (window as unknown as { __app?: AppHooks }).__app;
    return a !== undefined && !a.loading().active;
  }, undefined, { timeout: 300_000, polling: 250 });
}

/** Wait until the game holds at a stop (or `deadlineMs` passes, or the pilot gave up); returns its id or null. */
async function nextStop(page: import('@playwright/test').Page, deadlineMs: number): Promise<string | null> {
  const h = await page
    .waitForFunction(
      () => {
        const a = (window as unknown as { __app: AppHooks }).__app;
        const stop = a.pictureStop();
        if (stop) return stop.id;
        const p = window.__test!.pilot;
        if (p && p.failure()) return `FAILED: ${p.failure()}`;
        return false;
      },
      undefined,
      { timeout: deadlineMs, polling: 100 },
    )
    .catch(() => null);
  return h ? ((await h.jsonValue()) as string) : null;
}

/** Until the exposure stands within 0.05 EV of its target (at most `ms`). */
async function settled(page: import('@playwright/test').Page, ms = 20_000): Promise<void> {
  await page
    .waitForFunction(() => {
      const e = (window as unknown as { __app: AppHooks }).__app.exposure();
      return Math.abs(e.ev100 - e.targetEv100) < 0.05;
    }, undefined, { timeout: ms, polling: 200 })
    .catch(() => undefined);
}

test('moon: the descent at 30, 10 and 3 m, the contact, a second after it, the lift-off - the mission pilot, the picture stops, the chase camera', async ({ page, pageLog }) => {
  test.skip(!wanted('moon'), 'VFX_MOMENTS does not name moon');
  await openGame(page, 'scenario=qa-powered-descent&pilot=1&view=chase');
  const stops = [
    ...[30, 10, 3].map((h) => ({ id: `descent-${h}m`, trigger: { radarBelow: h, bodyId: 'moon' } })),
    { id: 'contact', trigger: { event: 'touchdown', active: true, match: { surface: 'land' } } },
    { id: 'contact-plus-1s', trigger: { event: 'touchdown', active: true, match: { surface: 'land' } }, seconds: 1 },
  ];
  await page.evaluate((list) => (window as unknown as { __app: AppHooks }).__app.setPictureStops(list), stops);
  const seen: string[] = [];
  const t0 = Date.now();
  while (seen.length < stops.length && Date.now() - t0 < 16 * 60_000) {
    const id = await nextStop(page, 16 * 60_000 - (Date.now() - t0));
    if (id === null || id.startsWith('FAILED')) {
      console.log(`[moments] ${TAG} moon: ${id ?? 'no stop before the deadline'} after ${seen.join(', ')}`);
      break;
    }
    // A held frame is what the picture stop shows: the exposure is let settle on it, as the mission's pictures wait for it.
    await settled(page);
    await page.evaluate((n) => window.__test!.waitFrames(n), 10);
    await shot(page, `moon-${id}`);
    seen.push(id);
    await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.resumeFromPictureStop());
  }
  console.log(`[moments] ${TAG} moon: ${seen.length} of ${stops.length} stops in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${seen.join(', ')}`);
  expect(seen.length, 'stops taken').toBe(stops.length);
  await expectNoErrors(page, pageLog);
});

test('liftoff: the ascent stage fires off the descent stage on the ground - 0.3 s and 1 s after the separation, and the milestone LUNAR_LIFTOFF', async ({ page, pageLog }) => {
  test.skip(!wanted('liftoff'), 'VFX_MOMENTS does not name liftoff');
  // (The mission's pilot stays 900 s on the surface at its own pace; the lift-off is staged here as it stages it: full
  // throttle, then the next stage - the ascent stage's engine and the separation from the descent stage.)
  await openGame(page, 'scenario=qa-lunar-surface&view=chase');
  const stops = [
    { id: 'liftoff-plus-0.3s', trigger: { event: 'decoupled' }, seconds: 0.3 },
    { id: 'liftoff-plus-1s', trigger: { event: 'decoupled' }, seconds: 1 },
    // (The milestone LUNAR_LIFTOFF is not recorded when the test stages the ascent without the mission's pilot: 4 min of
    // waiting in both arms of 2026-12-15. Three seconds after the separation instead.)
    { id: 'liftoff-plus-3s', trigger: { event: 'decoupled' }, seconds: 3 },
  ];
  await page.evaluate((list) => (window as unknown as { __app: AppHooks }).__app.setPictureStops(list), stops);
  await page.evaluate((n) => window.__test!.waitFrames(n), 30);
  await page.evaluate(() => {
    window.__test!.setControls({ throttle: 1 });
    window.__test!.commands!.stage();
  });
  const seen: string[] = [];
  const t0 = Date.now();
  while (seen.length < stops.length && Date.now() - t0 < 4 * 60_000) {
    const id = await nextStop(page, 4 * 60_000 - (Date.now() - t0));
    if (id === null || id.startsWith('FAILED')) break;
    await settled(page);
    await page.evaluate((n) => window.__test!.waitFrames(n), 10);
    await shot(page, `moon-${id}`);
    seen.push(id);
    await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.resumeFromPictureStop());
  }
  console.log(`[moments] ${TAG} liftoff: ${seen.length} of ${stops.length} stops: ${seen.join(', ')}`);
  expect(seen.length, 'stops taken').toBe(stops.length);
  await expectNoErrors(page, pageLog);
});

test('blinks: the lunar sheet streaming and the entry at its peak, 360 consecutive frames of the game each (tests/browser/render-core/blinkMeter.ts)', async ({ page, pageLog }) => {
  test.skip(!wanted('blinks'), 'VFX_MOMENTS does not name blinks');
  const dir = path.join(OUT, 'blinks');
  const run = async (id: string): Promise<void> => {
    const result = await captureBlinks(page, { frames: 360 });
    const s = writeCapture(dir, id, result);
    console.log(`[moments] ${TAG} blinks ${describeSummary(id, s.summary)}`);
  };
  // The lander on the target, its descent engine at the lever's 12 % (20.7 % of thrust, as in the mission's last metres):
  // the sheet streams about the feet; the chase camera at its default.
  await openGame(page, 'scenario=qa-lunar-surface&view=chase');
  await page.evaluate(() => window.__test!.setControls({ throttle: 0.12 }));
  await page.evaluate((n) => window.__test!.waitFrames(n), 120);
  await settled(page);
  await run('moon-sheet');
  // The sunlit entry: held at the peak of the heating, the chase camera 16 m off in its default direction, then flown on.
  await openGame(page, 'scenario=qa-entry-day&pilot=1&view=chase&chasemax=3000');
  await page.addScriptTag({ path: path.join(ROOT, 'tools', 'footage', 'trailerCam.js') });
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } }]));
  const id = await nextStop(page, 8 * 60_000);
  expect(id).toBe('peak-heating');
  await page.evaluate(() => {
    const T = (window as unknown as { __trailer: { cam: { load(s: unknown): unknown; play(): void } } }).__trailer;
    T.cam.load({ keys: [{ t: 0, rel: true, az: 0, dist: 16 }] });
    T.cam.play();
  });
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.resumeFromPictureStop());
  await page.evaluate((n) => window.__test!.waitFrames(n), 60);
  await settled(page);
  await run('entry-16m');
  await expectNoErrors(page, pageLog);
});

test('strip: the lander at 10 m on its descent engine (FakeSim, 15 %), twelve consecutive frames', async ({ page, pageLog }) => {
  test.skip(!wanted('strip'), 'VFX_MOMENTS does not name strip');
  const sun = process.env['VFX_STRIP_SUN'] ?? '100,15';
  // (The camera 60 m off, 25 degrees down: the lander and the foot of its jet on the ground both in the frame.)
  await openPage(page, `/labs/integration/?scene=lunarSurface&throttle=0.15&hover=10&sun=${sun}&sunsite=moon,0.661471,23.435999&orbit=40,25,60&hud=0&governor=off&scale=1`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => {
    const lab = (window as unknown as { __lab: { setLoop(on: boolean): void; setPaused(p: boolean): void } }).__lab;
    lab.setLoop(false);
    lab.setPaused(false);
  });
  const step = (n: number): Promise<void> =>
    page.evaluate(async (k) => {
      const lab = (window as unknown as { __lab: { renderFrame(dt: number): Promise<void> | void } }).__lab;
      for (let i = 0; i < k; i++) await lab.renderFrame(1 / 60);
    }, n);
  await step(180);
  const frames: PNG[] = [];
  for (let k = 0; k < 12; k++) {
    await step(1);
    const buf = await page.screenshot();
    frames.push(PNG.sync.read(buf));
    if (k === 0) fs.writeFileSync(path.join((fs.mkdirSync(OUT, { recursive: true }), OUT), 'strip-10m-still.png'), buf);
  }
  // Four a row at half size, and the ground under the lander at full size.
  const sheet = (images: PNG[], crop: [number, number, number, number] | null, half: boolean): PNG => {
    const s = half ? 2 : 1;
    const [cx, cy, cw, ch] = crop ?? [0, 0, images[0]!.width, images[0]!.height];
    const w = Math.floor(cw / s);
    const h = Math.floor(ch / s);
    const out = new PNG({ width: w * 4 + 12, height: h * 3 + 8 });
    out.data.fill(255);
    images.forEach((img, i) => {
      const ox = (i % 4) * (w + 4);
      const oy = Math.floor(i / 4) * (h + 4);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          for (let c = 0; c < 4; c++) {
            let v = 0;
            for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) v += img.data[((cy + y * s + dy) * img.width + cx + x * s + dx) * 4 + c]!;
            out.data[((oy + y) * out.width + ox + x) * 4 + c] = Math.round(v / (s * s));
          }
    });
    return out;
  };
  const W = frames[0]!.width;
  const H = frames[0]!.height;
  fs.writeFileSync(path.join(OUT, 'strip-10m.png'), PNG.sync.write(sheet(frames, null, true)));
  // (The crop: the lower middle of the frame, where the jet meets the ground, at full size.)
  fs.writeFileSync(path.join(OUT, 'strip-10m-crop.png'), PNG.sync.write(sheet(frames, [Math.round(0.3 * W), Math.round(0.5 * H), Math.round(0.4 * W), Math.round(0.45 * H)], false)));
  console.log(`[moments] ${TAG} strip: out/screens/vfx/r3/${TAG}/strip-10m{,-crop,-still}.png (sun ${sun})`);
  await expectNoErrors(page, pageLog);
});

test('entry: the peak of the heating from the three chase cameras; the peak of the load from them and from inside the wake', async ({ page, pageLog }) => {
  test.skip(!wanted('entry'), 'VFX_MOMENTS does not name entry');
  // (VFX_ENTRY_SCENARIO: qa-entry for the entry by night; the pictures are then named by it.)
  const scenario = process.env['VFX_ENTRY_SCENARIO'] ?? 'qa-entry-day';
  const prefix = scenario === 'qa-entry-day' ? 'entry' : scenario;
  await openGame(page, `scenario=${scenario}&pilot=1&view=chase&chasemax=3000`);
  await page.addScriptTag({ path: path.join(ROOT, 'tools', 'footage', 'trailerCam.js') });
  type Start = { az: number; el: number; dist: number } | null;
  const hold = async (key: Record<string, unknown>): Promise<Start> => {
    const start = await page.evaluate((k) => {
      const T = (window as unknown as { __trailer: { cam: { load(s: unknown): { start: { az: number; el: number; dist: number } | null }; play(): void } } }).__trailer;
      const r = T.cam.load({ keys: [{ t: 0, ...k }] });
      T.cam.play();
      return r.start;
    }, key);
    await page.evaluate((n) => window.__test!.waitFrames(n), 60);
    await settled(page);
    return start;
  };
  const stopCam = (): Promise<void> => page.evaluate(() => (window as unknown as { __trailer: { cam: { stop(): void } } }).__trailer.cam.stop());
  await page.evaluate(() =>
    (window as unknown as { __app: AppHooks }).__app.setPictureStops([
      { id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } },
      { id: 'peak-g', trigger: { peak: 'gLoad', floor: 3, drop: 0.05 } },
    ]),
  );
  // The core's three chase cameras (c4-entry): the game's default framing's direction at 16, 60 and 120 m - taken from
  // the camera as it stands at the first stop, and held at that direction in the rig's frame at the second.
  let core: { az: number; el: number } | null = null;
  for (const want of ['peak-heating', 'peak-g']) {
    const id = await nextStop(page, 8 * 60_000);
    console.log(`[moments] ${TAG} entry: held at ${id}`);
    if (id !== want) break;
    await settled(page);
    if (!core) {
      await shot(page, `${prefix}-${id}-default`);
      const s = await hold({ rel: true, az: 0, dist: 16 });
      core = s ? { az: s.az, el: s.el } : { az: 0, el: 10 };
      console.log(`[moments] ${TAG} entry: the default framing az ${core.az.toFixed(1)} el ${core.el.toFixed(1)} deg, ${s ? s.dist.toFixed(1) : '?'} m`);
    }
    for (const dist of [16, 60, 120]) {
      await hold({ az: core.az, el: core.el, dist });
      await shot(page, `${prefix}-${id}-core-${dist}m`);
    }
    if (id === 'peak-g') {
      // (Behind the capsule along its path - 'prograde', the inertial velocity - and ON the wake's axis - 'surfacePrograde',
      // the velocity through the air, which the wake streams along: the eye inside the wake.)
      for (const [look, tag, dist] of [['prograde', 'wake', 20], ['prograde', 'wake', 40], ['prograde', 'wake', 80], ['surfacePrograde', 'inwake', 20], ['surfacePrograde', 'inwake', 40], ['surfacePrograde', 'inwake', 80]] as const) {
        await hold({ look, dazDeg: 0, delDeg: 0, dist });
        await shot(page, `${prefix}-${id}-${tag}-${dist}m`);
        const hints = await page.evaluate(() => {
          const c = (globalThis as unknown as { __core?: { renderer: { meterInput?(): unknown } } }).__core;
          const m = c && c.renderer.meterInput ? (c.renderer.meterInput() as { emissive?: unknown[] }) : null;
          return m && m.emissive ? JSON.stringify(m.emissive).slice(0, 600) : 'no meter input';
        });
        console.log(`[moments] ${TAG} ${prefix}-${id}-${tag}-${dist}m hints: ${hints}`);
      }
    }
    await stopCam();
    await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.resumeFromPictureStop());
  }
  await expectNoErrors(page, pageLog);
});
