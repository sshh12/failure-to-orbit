/**
 * THE PICTURE'S STABILITY IN HERO VIEWS (round picture-stability; requests core-12, vfx-13, sky-lighting-13;
 * docs/qa/v2/trailer-platform-feedback.md 2.2 and 2.3): K consecutive frames of the real game, its own frame
 * loop (not `deterministic=1`), at 2560 x 1440 as the trailer's takes were filmed (`scale=1&governor=off`),
 * judged for SINGLE-FRAME BLINKS (blinkMeter.ts: a pixel brighter in frame i than in both frames i - 1 and
 * i + 1 by more than T levels; T = 16 and 32) and with the exposure over the frames. A measure, not a gate: it
 * asserts only that the capture ran (consecutive frames, no duplicate, no page error).
 *
 * Scenes (each a test; the URL is in the scene):
 *   a-moon-crescent   the thin crescent Moon from low Earth orbit in the Earth's shadow (B10)
 *   b-pad-floodlit    the pad and the floodlit stack at dawn, the floodlights on (B13, B12)
 *   c-cockpit-cw      the cockpit at the entry's peak heating, caution and warning lamps lit (B12)  } one flight:
 *   g-entry-chase     the entry at peak heating from the chase camera (B09)                      } 'entry'
 *   d-lunar-surface   the lander on the Moon, footpads and antenna in the sun (B12)
 *   e-plume-far       a lift-off seen from a ground camera 8.5 km away, its first 20 s (B11)
 *   f-sunrise-leo     an orbital sunrise over the Earth, from before the limb to the full disc (B08)
 *   f-sunrise-moon    an orbital sunrise over the Moon, the same (B07: the terrain's limb against the sphere)
 *
 * Environment:
 *   STABILITY_SCENES  comma list of scene ids or prefixes to run (default: all), e.g. "a,d" or "entry"
 *   STABILITY_FRAMES  K for every scene (default: the scene's own)
 *   STABILITY_TAG     output directory under out/screens/picture-stability/ (default 'head')
 *   STABILITY_SWITCH  the stages switched off for the experiments (item 1): configurations separated by ';', each
 *                     a comma list of switches or 'none', captured one after the other on the same page, e.g.
 *                     "none;bloom;jitter;temporal,jitter;probe;impostors" (see SWITCHES below; default: none)
 * Run (class gpu-shared: it asserts no time and writes only its own directory):
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/render-core/pictureStability.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, type PageLog } from '../harness';
import { repoRoot } from '../integration/helpers';
import { captureBlinks, describeSummary, writeCapture, type BlinkCaptureOptions, type BlinkSummary } from './blinkMeter';

test.use({ viewport: { width: 2560, height: 1440 } });
// (STABILITY_TIMEOUT_MIN, round picture-stability 3: each test's own bound, so that a job of several scenes stays under
// the machine's twenty minutes for a GPU job even when one page hangs.)
test.describe.configure({ timeout: Number(process.env['STABILITY_TIMEOUT_MIN'] ?? 19) * 60_000 });

const TAG = process.env['STABILITY_TAG'] ?? 'head';
// (STABILITY_ROUND, round picture-stability 4: the directory of the round under out/screens; default the first round's.)
const OUT = path.join(repoRoot, 'out', 'screens', process.env['STABILITY_ROUND'] ?? 'picture-stability', TAG);
/** STABILITY_LOOK (round picture-stability 4): the whole flight under another display curve (`corelook`; 4 to 6 only with the measurement handle, which BASE has). */
const LOOK_PARAM = process.env['STABILITY_LOOK'] ? `&corelook=${process.env['STABILITY_LOOK']}` : '';
const FRAMES = process.env['STABILITY_FRAMES'] ? Number(process.env['STABILITY_FRAMES']) : null;
const WANTED = (process.env['STABILITY_SCENES'] ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
const SWITCH = process.env['STABILITY_SWITCH'] ?? '';
const wanted = (...ids: string[]): boolean => WANTED.length === 0 || ids.some((id) => WANTED.some((w) => id.startsWith(w)));

/** The trailer's rendering settings (trailer-platform-feedback.md 1.1) and the measurement handle (and the BRDF without its specular terms for that switch). */
const BASE = `scale=1&governor=off&hud=0&mute=1&pilotlabel=0&capturepill=0&coredebug=1${/(^|[,;])specular([,;]|$)/.test(SWITCH) ? '&corespec=0' : ''}${LOOK_PARAM}`;
const url = (q: string): string => `/?${q}&${BASE}`;

/** The pad of LC-1 (data/defs/sites/ka-lae.location.json). */
const PAD = { latDeg: 18.987556, lonDeg: -155.603239 };

interface AppHooks {
  loading(): { active: boolean };
  frames(): number;
  brief(): { ut: number; met: number; altitudeAsl: number; thrust: number; viewMode: string; cameraKind: string; warpFactor: number; situation: string };
  exposure(): { ev100: number; targetEv100: number; sunVisibility: number; litFraction: number };
  bodiesInFrame(): { id: string; star: boolean; angularRadius: number; x: number | null; y: number | null; heightShare: number }[];
  frameLights(): { kind: string; intensity: number; distance: number; range: number }[];
  setPictureStops(stops: { id: string; trigger: Record<string, unknown>; seconds?: number; after?: string }[]): void;
  pictureStop(): { id: string } | null;
  chaseFraming(): { distance: number };
}

async function revealed(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const a = (window as unknown as { __app?: AppHooks }).__app;
    return a !== undefined && !a.loading().active;
  }, undefined, { timeout: 300_000, polling: 250 });
}

async function frames(page: Page, n: number): Promise<void> {
  await page.evaluate((k) => window.__test!.waitFrames(k), n);
}

/** Until the exposure stands within 0.05 EV of its target (at most `timeoutMs`; a scene whose target moves goes on regardless). */
async function settled(page: Page, timeoutMs = 60_000): Promise<void> {
  await page
    .waitForFunction(() => {
      const e = (window as unknown as { __app: AppHooks }).__app.exposure();
      return Math.abs(e.ev100 - e.targetEv100) < 0.05;
    }, undefined, { timeout: timeoutMs, polling: 250 })
    .catch(() => undefined);
}

/**
 * The meter AT REST (round picture-stability 8, item 4): the exposure on its target AND the target still - within 0.02 EV
 * over the last 2 s of the live loop. `settled` asks the first alone, and a target that is still moving meets an exposure
 * that follows it: round 7's j3 took the 2.8 km before arm while rule 3's held time (forgotten at the frame-exact capture
 * of the arm before) was still lifting the small emitter's bound, five stops under where it rests. Returns whether it came
 * to rest within `timeoutMs` and after how long.
 */
async function atRest(page: Page, timeoutMs = 30_000): Promise<{ atRest: boolean; seconds: number }> {
  const from = Date.now();
  await page.evaluate(() => void ((window as unknown as { __restHist?: unknown }).__restHist = []));
  const ok = await page
    .waitForFunction(() => {
      const w = window as unknown as { __app: AppHooks; __restHist: [number, number][] };
      const e = w.__app.exposure();
      const now = performance.now();
      const h = w.__restHist;
      h.push([now, e.targetEv100]);
      while (h.length > 1 && now - h[1]![0] >= 2000) h.shift();
      if (now - h[0]![0] < 1900) return false;
      let lo = Infinity;
      let hi = -Infinity;
      for (const [, t] of h) {
        lo = Math.min(lo, t);
        hi = Math.max(hi, t);
      }
      return hi - lo < 0.02 && Math.abs(e.ev100 - e.targetEv100) < 0.05;
    }, undefined, { timeout: timeoutMs, polling: 250 })
    .then(() => true)
    .catch(() => false);
  return { atRest: ok, seconds: +((Date.now() - from) / 1000).toFixed(1) };
}

/** tools/footage/trailerCam.js: the trailer's own camera paths (look keys, ground keys) and its geometry read-outs. */
async function trailerCam(page: Page): Promise<void> {
  const has = await page.evaluate(() => (window as unknown as { __trailer?: unknown }).__trailer !== undefined);
  if (!has) await page.addScriptTag({ path: path.join(repoRoot, 'tools', 'footage', 'trailerCam.js') });
}

/** A held chase path of one key (trailerCam keys: { look, dazDeg, delDeg, dist } or { rel, az, el, dist }). */
async function holdChase(page: Page, key: Record<string, unknown>): Promise<void> {
  await trailerCam(page);
  await page.evaluate((k) => {
    const T = (window as unknown as { __trailer: { cam: { load(s: unknown): unknown; play(): void } } }).__trailer;
    T.cam.load({ keys: [{ t: 0, ...k }] });
    T.cam.play();
  }, key);
}

/** A chase path turning about the vessel at `degPerS` from where the camera stands, `dist` m away and `el` deg up, for a minute. */
async function orbitChase(page: Page, dist: number, el: number, degPerS: number): Promise<void> {
  await trailerCam(page);
  await page.evaluate(
    ({ dist, el, degPerS }) => {
      const T = (window as unknown as { __trailer: { cam: { load(s: unknown): unknown; play(): void } } }).__trailer;
      T.cam.load({ ease: 'linear', keys: [{ t: 0, rel: true, az: 0, el, dist }, { t: 60, rel: true, az: 60 * degPerS, el, dist }] });
      T.cam.play();
    },
    { dist, el, degPerS },
  );
}

/** Rails warp at the WARP_LEVELS index `level` until the page expression `until` holds, then 1x. */
async function warpUntil(page: Page, level: number, until: string, timeoutMs = 120_000): Promise<void> {
  await page.evaluate(
    async ({ level, until, timeoutMs }) => {
      const test = window.__test!;
      const done = new Function(`return (${until});`) as () => boolean;
      if (done()) return;
      const r = test.commands!.setWarpLevel(level);
      if (!r.ok) throw new Error(`warp ${level} refused: ${r.reason ?? '?'}`);
      const t0 = performance.now();
      await new Promise<void>((resolve, reject) => {
        const tick = (): void => {
          try {
            if (done()) return resolve();
            if (performance.now() - t0 > timeoutMs) return reject(new Error(`warp: "${until}" not reached in ${timeoutMs} ms`));
            requestAnimationFrame(tick);
          } catch (e) {
            reject(e);
          }
        };
        requestAnimationFrame(tick);
      });
      test.commands!.setWarpLevel(0);
    },
    { level, until, timeoutMs },
  );
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.brief().warpFactor === 1, undefined, { timeout: 30_000 });
}

const SUN_FROM_LIMB = '(window.__trailer.geo() || {}).sunFromLimbDeg';
/**
 * STABILITY_METER=1 (round picture-stability 2): the sunrises keep, with every frame, what the meter metered
 * (`__core.renderer.meterInput()`: the three histograms, the sun, the emitters; replayable through the rules of
 * post/exposure.ts outside the page) and the meter's read-outs, beside the sun's height over the limb.
 */
const METER = process.env['STABILITY_METER'] === '1';
const LIMB_EXTRA = METER
  ? `(() => { const e = window.__app.exposure(); return { limb: ${SUN_FROM_LIMB}, lit: e.litFraction, w: e.histogramWeight, prior: e.evPrior, hist: e.evHistogram, m: globalThis.__core.renderer.meterInput() }; })()`
  : SUN_FROM_LIMB;
const LIMB_EVERY = METER ? 1 : 6;

/**
 * A saved picture's clipped share: pixels with every channel at 250 and over (white), of the frame and of its bright
 * part (luma over 100); and (round picture-stability 3) THE AREA A VIEWER CALLS WHITE: luma (Rec. 709 of the display
 * values) 235 and over with the channels within 20 levels of each other - as bright as the display's white within
 * eight per cent and without a hue left, where no structure of the subject reads any more.
 */
function clippedShare(file: string): { white: number; viewerWhite: number; bright: number; whiteOfBright: number } {
  const png = PNG.sync.read(fs.readFileSync(file));
  let white = 0;
  let viewerWhite = 0;
  let bright = 0;
  const n = png.width * png.height;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i]!;
    const g = png.data[i + 1]!;
    const b = png.data[i + 2]!;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (luma > 100) bright++;
    if (r >= 250 && g >= 250 && b >= 250) white++;
    if (luma >= 235 && Math.max(r, g, b) - Math.min(r, g, b) <= 20) viewerWhite++;
  }
  return { white: +(white / n).toFixed(5), viewerWhite: +(viewerWhite / n).toFixed(5), bright: +(bright / n).toFixed(5), whiteOfBright: bright > 0 ? +(white / bright).toFixed(4) : 0 };
}

/** The white areas of a saved picture (every channel at 250 and over, 4-connected), the largest first: area, box and the diameter of a disc of that area, px. */
function whiteBlobs(file: string, keep = 10): { area: number; box: [number, number, number, number]; diameter: number }[] {
  const png = PNG.sync.read(fs.readFileSync(file));
  const W = png.width;
  const H = png.height;
  const seen = new Uint8Array(W * H);
  const isWhite = (p: number): boolean => png.data[4 * p]! >= 250 && png.data[4 * p + 1]! >= 250 && png.data[4 * p + 2]! >= 250;
  const blobs: { area: number; box: [number, number, number, number]; diameter: number }[] = [];
  const stack: number[] = [];
  for (let p0 = 0; p0 < W * H; p0++) {
    if (seen[p0] || !isWhite(p0)) continue;
    seen[p0] = 1;
    stack.push(p0);
    let area = 0;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    while (stack.length > 0) {
      const p = stack.pop()!;
      const x = p % W;
      const y = (p - x) / W;
      area++;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q >= 0 && !seen[q] && isWhite(q)) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    if (area >= 12) blobs.push({ area, box: [x0, y0, x1 - x0 + 1, y1 - y0 + 1], diameter: +(2 * Math.sqrt(area / Math.PI)).toFixed(1) });
  }
  return blobs.sort((a, b) => b.area - a.area).slice(0, keep);
}

/** Ignition of the stack on its pad without the scripted pilot (full throttle and the first stage; the clamps let go by the stage's own delay). */
async function ignite(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__test!.setControls({ throttle: 1 });
    window.__test!.commands!.stage();
  });
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.brief().thrust > 0, undefined, { timeout: 60_000, polling: 'raf' });
}
/** The sun's elevation over the horizon at the active vessel, degrees (the vessel's body-centred position against the direction to the star). */
const SUN_ELEVATION =
  '(() => { const s = window.__test.state(); const v = s.vessels.find((x) => x.id === s.activeVesselId); const star = s.bodies.find((b) => b.id === s.starId); ' +
  'const n = (a) => { const l = Math.hypot(a.x, a.y, a.z); return { x: a.x / l, y: a.y / l, z: a.z / l }; }; const u = n(v.r); ' +
  'const d = n({ x: star.rRoot.x - v.rRoot.x, y: star.rRoot.y - v.rRoot.y, z: star.rRoot.z - v.rRoot.z }); return Math.asin(u.x * d.x + u.y * d.y + u.z * d.z) * 180 / Math.PI; })()';

interface CoreHandle {
  renderer: { setJitter(on: boolean): void; setExposureOverride(ev: number | null): void; exposureInfo(): { ev100: number }; readHdrStats(target?: 'hdr' | 'resolved'): Promise<{ maxLuminance: number; meanLuminance: number; nanPixels: number }> };
  setStages(s: { bloom?: boolean; temporal?: boolean; bloomHistory?: boolean; bloomClip?: boolean }): unknown;
}

/**
 * The stage switches of item 1 (the experiments), applied after the setup and before the capture
 * (STABILITY_SWITCH). Each is a switch the page already has or the core's measurement handle
 * (`__core`, coredebug=1) offers:
 *   bloom      the bloom's share in the display at 0 (`__core.setStages({ bloom: false })`)
 *   temporal   no history in the resolve: each frame resolves from itself (`setStages({ temporal: false })`)
 *   bloomhist  the bloom of each frame alone, without its history (`setStages({ bloomHistory: false })`: the
 *              bloom as it was before the round's cure)
 *   bloomclip  what enters the bloom clipped at HDR_MAX only (`setStages({ bloomClip: false })`: as before round 2)
 *   jitter     the sub-pixel jitter frozen (`renderer.setJitter(false)`); the resolve as it is
 *   exposure   the exposure held where it stands (`renderer.setExposureOverride`)
 *   flare      no lens flare (`__test.setCinema({ flare: false })`)
 *   specular   the standard BRDF without its specular terms (`corespec=0` in the page's address)
 *   probe      the sky's environment probe (`__features['sky'].parts.probe = false`; request app-integration-39)
 *   impostors  the far bodies' images (`__features['sky'].parts.impostors = false`)
 */
const SWITCHES: Record<string, (page: Page, off: boolean) => Promise<void>> = {
  bloom: (page, off) => page.evaluate((o) => void (globalThis as unknown as { __core: CoreHandle }).__core.setStages({ bloom: !o }), off),
  temporal: (page, off) => page.evaluate((o) => void (globalThis as unknown as { __core: CoreHandle }).__core.setStages({ temporal: !o }), off),
  bloomhist: (page, off) => page.evaluate((o) => void (globalThis as unknown as { __core: CoreHandle }).__core.setStages({ bloomHistory: !o }), off),
  bloomclip: (page, off) => page.evaluate((o) => void (globalThis as unknown as { __core: CoreHandle }).__core.setStages({ bloomClip: !o }), off),
  jitter: (page, off) => page.evaluate((o) => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setJitter(!o), off),
  exposure: (page, off) =>
    page.evaluate((o) => {
      const r = (globalThis as unknown as { __core: CoreHandle }).__core.renderer;
      r.setExposureOverride(o ? r.exposureInfo().ev100 : null);
    }, off),
  flare: (page, off) => page.evaluate((o) => void window.__test!.setCinema!({ flare: o ? false : null }), off),
  // The sky's own parts (request app-integration-39: the app publishes its registered features, unwrapped, at `__features` with coredebug=1).
  probe: (page, off) => page.evaluate((o) => void ((window as unknown as { __features: Record<string, { parts: Record<string, boolean> }> }).__features['sky']!.parts['probe'] = !o), off),
  impostors: (page, off) => page.evaluate((o) => void ((window as unknown as { __features: Record<string, { parts: Record<string, boolean> }> }).__features['sky']!.parts['impostors'] = !o), off),
  specular: async () => {},
  // (Round picture-stability 4, item 5: the depth-aware filter over the effects' half-resolution volume image.)
  denoise: (page, off) => page.evaluate((o) => (window as unknown as { __features: Record<string, { debug: { setVolumeDenoise(on: boolean): void } }> }).__features['vfx']!.debug.setVolumeDenoise(!o), off),
};
/**
 * The configurations to capture, one after the other on the same page: STABILITY_SWITCH is a list separated by
 * ';' of configurations, each a comma list of switches ('none' = the frame as it is). `specular` is the page's
 * own (its address), so it holds for every configuration of the run.
 */
const CONFIGS = (process.env['STABILITY_SWITCH'] ?? '').split(';').map((c) => c.split(',').map((s) => s.trim()).filter((s) => s.length > 0 && s !== 'none'));
for (const c of CONFIGS) for (const s of c) if (!SWITCHES[s]) throw new Error(`STABILITY_SWITCH: no switch "${s}" (${Object.keys(SWITCHES).join(', ')})`);

/** What the page says about the scene, for the record. */
async function sceneState(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const a = (window as unknown as { __app: AppHooks }).__app;
    const cam = window.__test!.camera();
    return {
      brief: a.brief(),
      exposure: a.exposure(),
      bodiesInFrame: a.bodiesInFrame().map((b) => ({ ...b, diameterPx: +(b.heightShare * 1440).toFixed(1) })),
      lights: a.frameLights().length,
      camera: cam ? { kind: cam.kind, fovY: cam.fovY } : null,
    };
  });
}

interface Shot {
  id: string;
  title: string;
  url: string;
  opts?: Partial<BlinkCaptureOptions>;
}

/**
 * Capture, write, print and check one shot of a scene that is set up and running: once per configuration of
 * STABILITY_SWITCH (each switched on before its capture and off after it; the outputs of a configuration other
 * than the frame as it is are named `<shot>~<switches>`). A scene that passes (a sunrise, a lift-off) is
 * captured in the first configuration only: name one per run.
 */
async function shoot(page: Page, log: PageLog, shot: Shot, extra: Record<string, unknown> = {}): Promise<BlinkSummary> {
  let first: BlinkSummary | null = null;
  for (const config of CONFIGS) {
      for (const s of config) await SWITCHES[s]!(page, true);
      if (config.length > 0) await frames(page, 30);
      const id = config.length > 0 ? `${shot.id}~${config.join('+')}` : shot.id;
      const state = await sceneState(page);
      const opts: Partial<BlinkCaptureOptions> = { ...shot.opts, ...(FRAMES !== null ? { frames: FRAMES } : {}) };
      const result = await captureBlinks(page, opts);
      const { summary, summaries, heat, files } = writeCapture(OUT, id, result, { title: shot.title, url: shot.url, switches: config, state, ...extra });
      for (const s of summaries) console.log(describeSummary(id, s));
      console.log(`[stability] ${id}: pixels that blinked (heat map): ${JSON.stringify(heat)}; capture cost ${JSON.stringify(result.capture.cost)}`);
      console.log(`[stability] ${id}: state ${JSON.stringify(state)}`);
      console.log(`[stability] ${id}: files ${files.map((f) => path.relative(repoRoot, f)).join(', ')}`);
      expect(result.capture.frames.length, 'every judged frame was read back').toBe(opts.until ? result.capture.frames.length : (opts.frames ?? 360));
      expect(result.capture.counterGaps, 'consecutive frames of the game').toBe(0);
      // (With the jitter frozen a still scene may draw the same frame twice: that is the switch, not a lost frame.)
      if (!config.includes('jitter')) expect(result.capture.duplicates, 'no frame repeated').toBe(0);
      await expectNoErrors(page, log);
      for (const s of config) await SWITCHES[s]!(page, false);
      first ??= summary;
      if (opts.until) break;
    }
    return first!;
  }
  
  test.beforeAll(() => {
    fs.mkdirSync(OUT, { recursive: true });
  });
  
  // ------------------------------------------------------------------------------------------ (a) the Moon
  
  test('a-moon-crescent: the thin crescent Moon from LEO in the Earth\'s shadow (B10)', async ({ page, pageLog }) => {
    test.skip(!wanted('a-moon-crescent'), 'not in STABILITY_SCENES');
    const shot: Shot = { id: 'a-moon-crescent', title: 'the crescent Moon from LEO in the Earth\'s shadow, start + 500 s, fov 62, eye 22 km behind the craft', url: url('scenario=bench-leo-terminator&view=chase&fov=62&chasemax=22000'), opts: { frames: 360 } };
    await openPage(page, shot.url, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await revealed(page);
    const ut0 = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.brief().ut);
    await warpUntil(page, 8, `window.__app.brief().ut >= ${ut0 + 490}`);
    await holdChase(page, { look: 'moon', dist: 22_000, dazDeg: 3 });
    await frames(page, 240);
    // The trailer's exposure was flat: the dark adaptation (0.12 EV/s below EV -3) runs to its end first.
    await settled(page);
    await shoot(page, pageLog, shot);
  });
  
  // ------------------------------------------------------------------------------------------ (b) the pad
  
  test('b-pad-floodlit: the floodlit stack on the pad at dawn (B13, B12)', async ({ page, pageLog }) => {
    test.skip(!wanted('b-pad-floodlit'), 'not in STABILITY_SCENES');
    const shot: Shot = { id: 'b-pad-floodlit', title: 'the stack on the pad before dawn (the sun 6 deg under the horizon, the next morning), floodlights on, the chase camera\'s own framing', url: url('scenario=bench-pad-dawn&view=chase'), opts: { frames: 360 } };
    await openPage(page, shot.url, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await revealed(page);
    // The scenario starts with the sun up: on to the night, then to the blue hour before the next sunrise.
    await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
    await warpUntil(page, 9, `${SUN_ELEVATION} > -9`);
    await warpUntil(page, 8, `${SUN_ELEVATION} > -6`);
    await frames(page, 240);
    await settled(page);
    const elevation = await page.evaluate((e) => new Function(`return ${e};`)() as number, SUN_ELEVATION);
    await shoot(page, pageLog, shot, { sunElevationDeg: elevation });
    await orbitChase(page, await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.chaseFraming().distance), 8, 3);
    await frames(page, 60);
    await shoot(page, pageLog, { ...shot, id: 'b-pad-floodlit-orbit', title: 'the same, the camera turning about the stack at 3 deg/s, 8 deg up' }, { sunElevationDeg: elevation });
  });
  
  /**
   * B13 (round picture-stability 2): the pad at night (the sun 20 deg and more under the horizon, the floodlights
   * on), the trailer's framing of c00x3 (the chase camera 105 m from the stack, 30 deg round, 11 deg up), at the
   * trailer's four exposure compensations (`setCinema({ ev })`: 0, -1, -2, -3). Per step: the picture, the EV and
   * the white areas (the lamp heads' orbs among them) with the diameter of each.
   */
  test('h-pad-night-orbs: the floodlit pad at night at compensation 0, -1, -2, -3 (B13)', async ({ page, pageLog }) => {
    test.skip(!wanted('h-pad-night-orbs'), 'not in STABILITY_SCENES');
    await openPage(page, url('scenario=bench-pad-dawn&view=chase'), { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await revealed(page);
    await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
    await holdChase(page, { rel: true, az: 30, el: 11, dist: 105 });
    await frames(page, 240);
    const sun = await page.evaluate((e) => new Function(`return ${e};`)() as number, SUN_ELEVATION);
    const lamps = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.frameLights().filter((l) => l.kind === 'spot').length);
    // Once per configuration of STABILITY_SWITCH (e.g. 'bloomclip;none': what enters the bloom clipped at HDR_MAX only, then as the game has it), on the same page.
    for (const config of CONFIGS) {
    const tag = config.length > 0 ? `~${config.join('+')}` : '';
    for (const sw of config) await SWITCHES[sw]!(page, true);
    for (const ev of [0, -1, -2, -3]) {
      await page.evaluate((e) => window.__test!.setCinema!({ ev: e }), ev);
      await frames(page, 30);
      await settled(page, 30_000);
      await frames(page, 30);
      const file = path.join(OUT, `h-pad-night-orbs${tag}-ev${ev}.png`);
      await page.screenshot({ path: file });
      const e = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.exposure());
      const hdr = await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.readHdrStats('resolved'));
      console.log(`[stability] h-pad-night-orbs${tag} compensation ${ev}: EV100 ${e.ev100.toFixed(2)} (target ${e.targetEv100.toFixed(2)}), sun ${sun.toFixed(1)} deg, ${lamps} spot lights; the resolved image's brightest pixel ${hdr.maxLuminance.toFixed(0)} pre-exposed (HDR_MAX 60000); white areas ${JSON.stringify(whiteBlobs(file))} -> ${path.relative(repoRoot, file)}`);
    }
    await page.evaluate(() => window.__test!.setCinema!({ ev: null }));
    // The same four as absolute exposures (EV100 0, -1, -2, -3: the exposure held there by the core's handle), where
    // the lamp heads stand over the HDR target's range (6.0e5 cd/m^2 at EV 0 is 5.0e5 pre-exposed, HDR_MAX 6.0e4).
    for (const ev of [0, -1, -2, -3]) {
      await page.evaluate((e) => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(e), ev);
      await frames(page, 60);
      const file = path.join(OUT, `h-pad-night-orbs${tag}-ev100_${ev}.png`);
      await page.screenshot({ path: file });
      const hdr = await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.readHdrStats('resolved'));
      console.log(`[stability] h-pad-night-orbs${tag} EV100 held at ${ev}: the resolved image's brightest pixel ${hdr.maxLuminance.toFixed(0)} pre-exposed; white areas ${JSON.stringify(whiteBlobs(file))} -> ${path.relative(repoRoot, file)}`);
    }
    await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
    for (const sw of config) await SWITCHES[sw]!(page, false);
  }
  await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
  await expectNoErrors(page, pageLog);
});

/**
 * B11 at night (round picture-stability 2; vfx-13): the stack's lift-off from LC-1 after a warp to the night on
 * the pad (the sun 20 deg and more under the horizon), seen from a ground camera 7 km north and 7 km east of the
 * pad (10 km), 20 m up, fov 16, from the ignition (full throttle and the first stage, no pilot: the climb is
 * straight up for the 20 s).
 */
for (const oldLights of [true, false]) {
  /**
   * (Round picture-stability 3, item 3: `e-plume-night-oldlights` flies the same lift-off with the effects' choice of
   * lights as it was before the round - the strongest by power afresh every frame, VfxDebug.setLightMemory(false),
   * set before the ignition - and `e-plume-night` as the game has it: the A/B in one job, a page each.)
   */
  const id = oldLights ? 'e-plume-night-oldlights' : 'e-plume-night';
test(`${id}: a night lift-off from a ground camera 10 km away, its first 20 s (B11)`, async ({ page, pageLog }) => {
  test.skip(oldLights ? WANTED.length > 0 && !WANTED.includes(id) : !wanted('e-plume-night'), 'not in STABILITY_SCENES');
  const shot: Shot = {
    id,
    title: 'the stack\'s lift-off from LC-1 at night (the sun under -20 deg), seen from 7 km north and 7 km east of the pad (10 km), 20 m up, fov 16, from the ignition',
    url: url('scenario=bench-pad-dawn&view=chase&fov=16'),
    // (Every frame: the height and the frame's local lights in the order the frame holds them - each its kind, its
    // intensity to four figures and its distance from the eye to the decimetre, which tells one light from another;
    // round picture-stability 3 - and with STABILITY_METER=1 what the meter metered, for the replay of its rules.)
    opts: {
      frames: 1200,
      // (And the simulation's clock and the effects' particle counters: what the effects advance by in each frame.)
      extra: `(() => { const l = window.__app.frameLights(); const s = window.__features.vfx.debug.stats(); return { alt: window.__app.brief().altitudeAsl, ut: window.__app.brief().ut, spawned: s.spawned, alive: s.particles, n: l.length, lights: l.map((x) => x.kind[0] + x.intensity.toPrecision(4) + "@" + x.distance.toFixed(1)).join(",")${METER ? ', m: globalThis.__core.renderer.meterInput()' : ''} }; })()`,
      extraEvery: 1,
    },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.063, lonDeg: pad.lonDeg + 0.0666, height: 20 }, fov: 16 }), PAD);
  if (oldLights) await page.evaluate(() => (window as unknown as { __features: Record<string, { debug: { setLightMemory(on: boolean): void } }> }).__features['vfx']!.debug.setLightMemory(false));
  await frames(page, 300);
  await settled(page, 30_000);
  await ignite(page);
  await shoot(page, pageLog, shot);
});
}

/**
 * The long lens at 2560 x 1440 (round picture-stability 2, item 3b: the terrain's request): the lift-off page at
 * fov 8, as e-plume-far's at fov 16. Round 1's run of this page failed at its start with the terrain's pools too
 * small; this records what the page does now: whether it opens and the page's errors, word for word.
 */
test('i-fov8: the lift-off page at fov 8 at 2560 x 1440 (the terrain\'s pools; a request)', async ({ page, pageLog }) => {
  test.skip(!wanted('i-fov8'), 'not in STABILITY_SCENES');
  const u = url('scenario=lunar-direct&pilot=1&pilotwarp=0&view=chase&fov=8');
  let opened = 'opened';
  try {
    await openPage(page, u, { timeoutMs: 300_000 });
    await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.045, lonDeg: pad.lonDeg + 0.0475, height: 20 }, fov: 8 }), PAD);
    await revealed(page);
    await frames(page, 1800);
  } catch (e) {
    opened = `FAILED: ${(e as Error).message.split('\n')[0]}`;
  }
  console.log(`[stability] i-fov8: ${u} at 2560 x 1440: ${opened}; the page's errors and warnings ${JSON.stringify(pageLog.messages)}`);
});

// ------------------------------------------------------------------------------------------ (g) + (c) the entry

/**
 * The chase camera at 16, 60 and 120 m at the peak heating (round picture-stability 2: the lead's three; METER2 rule 7
 * flown), each held until the exposure stands on its target (at most 30 s): the picture, the exposure and the
 * clipped share (the sheath has structure where its white is a part of its bright area, not all of it).
 */
/** STABILITY_DRAWN_AB=1 (round picture-stability 3, item 2): each distance captured with the meter's measure of what is drawn off (the emitters as their hints say; `-told`) and then on, on the same page. */
const DRAWN_AB = process.env['STABILITY_DRAWN_AB'] === '1';
async function entryDistances(page: Page, prefix: string): Promise<void> {
  for (const dist of [16, 60, 120]) {
    await holdChase(page, { rel: true, az: 0, dist });
    for (const drawnOn of DRAWN_AB ? [false, true] : [true]) {
      await page.evaluate((v) => void (globalThis as unknown as { __core: { setStages(s: Record<string, boolean>): unknown } }).__core.setStages({ meterDrawn: v }), drawnOn);
      await frames(page, 60);
      await settled(page, 30_000);
      await frames(page, 30);
      const tag = `${prefix}-${dist}m${drawnOn ? '' : '-told'}`;
      const shotFile = path.join(OUT, `${tag}.png`);
      await page.screenshot({ path: shotFile });
      const st = await sceneState(page);
      const sun = await page.evaluate((e) => new Function(`return ${e};`)() as number, SUN_ELEVATION);
      console.log(`[stability] ${tag}: sun ${sun.toFixed(1)} deg over the horizon; clipped ${JSON.stringify(clippedShare(shotFile))}; white area ${JSON.stringify(whiteBlobs(shotFile))}; EV ${JSON.stringify(st['exposure'])} -> ${path.relative(repoRoot, shotFile)}`);
      console.log(`[stability] ${tag}: WHAT IS DRAWN ${JSON.stringify(await drawnEmitters(page))}`);
    }
  }
}

/**
 * WHAT THE FRAME DRAWS OVER ANYTHING THE SUN LIGHTS (round picture-stability 3, item 2): the HDR target as the frame
 * left it (the effects composited, before the resolve, the bloom and the display curve), in absolute luminance. The
 * pixels over DRAWN_OVER_SUNLIT cd/m^2 (twice a white card square to the sun at 1 AU: nothing the sun lights
 * diffusely is that bright, so they are emitters as drawn): their share of the frame, their luminance-weighted level,
 * the share drawn within 4 stops of that level, the 99th percentile and the brightest, and the share of the frame in
 * each octave from 2^16 cd/m^2 up; beside them what the meter was told (`emissive` of its input: each hint's luminance
 * and coverage) and its sunlit share.
 */
const DRAWN_OVER_SUNLIT = 8e4;
async function drawnEmitters(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async (over) => {
    const core = (globalThis as unknown as { __core: { renderer: { exposureInfo(): { exposure: number; ev100: number }; readHdrPixels(t: 'hdr'): Promise<{ width: number; height: number; data: Float32Array }>; meterInput(): { emissive?: { luminance: number; coverage: number; inside?: boolean }[]; sunLitFraction?: number } | null } } }).__core;
    const e = core.renderer.exposureInfo();
    const px = await core.renderer.readHdrPixels('hdr');
    const d = px.data;
    const n = px.width * px.height;
    const k = 1 / e.exposure;
    const lums: number[] = [];
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!) * k;
      if (!(l >= over)) continue;
      lums.push(l);
      s1 += l;
      s2 += l * l;
    }
    lums.sort((a, b) => a - b);
    const level = s1 > 0 ? s2 / s1 : 0;
    const within = lums.filter((l) => l >= level / 16).length;
    const m = core.renderer.meterInput();
    const octaves: Record<string, number> = {};
    for (const l of lums) {
      const o = Math.floor(Math.log2(l));
      octaves[`2^${o}`] = (octaves[`2^${o}`] ?? 0) + 1;
    }
    for (const o of Object.keys(octaves)) octaves[o] = +(octaves[o]! / n).toFixed(5);
    const displayLevel = (globalThis as unknown as { __core: { displayLevel(x: number): number } }).__core.displayLevel;
    return {
      // (The display level the curve in use gives a grey of 1, 2, 4, 8 and 16 pre-exposed: where white begins.)
      curve: [1, 2, 4, 8, 16].map((x) => Math.round(displayLevel(x))),
      octaves,
      ev100: +e.ev100.toFixed(3),
      share: +(lums.length / n).toFixed(5),
      level: +level.toExponential(3),
      shareWithin4Stops: +(within / n).toFixed(5),
      p99: lums.length > 0 ? +lums[Math.floor(0.99 * (lums.length - 1))]!.toExponential(3) : 0,
      peak: lums.length > 0 ? +lums[lums.length - 1]!.toExponential(3) : 0,
      told: (m?.emissive ?? []).map((h) => ({ luminance: +h.luminance.toExponential(3), coverage: +h.coverage.toFixed(5), inside: h.inside === true })),
      sunLit: m?.sunLitFraction ?? null,
    };
  }, DRAWN_OVER_SUNLIT);
}

test('entry-day: the sunlit entry (qa-entry-day) at the peak heating from the chase camera at 16, 60 and 120 m (B09, round 2)', async ({ page, pageLog }) => {
  test.skip(WANTED.length > 0 && !WANTED.includes('entry-day'), 'not in STABILITY_SCENES (named whole: entry-day)');
  // (Six captures with STABILITY_DRAWN_AB, each waiting up to 30 s for the exposure to stand: a bound of its own.)
  if (DRAWN_AB) test.setTimeout(8 * 60_000);
  await openPage(page, url('scenario=qa-entry-day&pilot=1&view=chase&chasemax=3000'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } }]));
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: Math.min(14 * 60_000, Number(process.env['STABILITY_TIMEOUT_MIN'] ?? 19) * 60_000 - 60_000), polling: 500 });
  const peak = await page.evaluate(() => ({ heatFlux: window.__test!.state()!.readouts.heatFlux, alt: (window as unknown as { __app: AppHooks }).__app.brief().altitudeAsl }));
  console.log(`[stability] entry-day: held at the peak heating ${JSON.stringify(peak)}`);
  await entryDistances(page, 'g-entry-day');
  await expectNoErrors(page, pageLog);
});

test('entry: g-entry-chase (B09) and c-cockpit-entry at the peak heating, the simulation held there', async ({ page, pageLog }) => {
  test.skip(!wanted('g-entry-chase', 'c-cockpit-entry', 'entry'), 'not in STABILITY_SCENES');
  const q = url('scenario=qa-entry&pilot=1&view=chase&chasemax=3000');
  await openPage(page, q, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } }]));
  // The approach to the peak: the exposure and its target against the heating, sampled four times a second.
  const approach: { t: number; alt: number; heatFlux: number; plasma: number; ev: number; target: number }[] = [];
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 14 * 60_000) throw new Error('no peak heating in 14 minutes');
    const s = await page.evaluate(() => {
      const a = (window as unknown as { __app: AppHooks }).__app;
      const st = window.__test!.state()!;
      const v = st.vessels.find((x) => x.id === st.activeVesselId);
      const e = a.exposure();
      return { stop: a.pictureStop()?.id ?? null, alt: a.brief().altitudeAsl, heatFlux: st.readouts.heatFlux, plasma: v?.aero?.plasmaIntensity ?? 0, ev: e.ev100, target: e.targetEv100 };
    });
    if (s.alt < 140_000) approach.push({ t: (Date.now() - t0) / 1000, alt: s.alt, heatFlux: s.heatFlux, plasma: s.plasma, ev: s.ev, target: s.target });
    if (s.stop) break;
    await page.waitForTimeout(250);
  }
  fs.writeFileSync(path.join(OUT, 'g-entry-approach.json'), JSON.stringify(approach));
  console.log(`[stability] entry approach: ${approach.length} samples; ${approach.filter((_, k) => k % 8 === 0).map((s) => `${(s.alt / 1000).toFixed(0)} km q ${(s.heatFlux / 1e6).toFixed(2)} MW plasma ${s.plasma.toFixed(2)} EV ${s.ev.toFixed(2)}/${s.target.toFixed(2)}`).join('; ')}`);
  if (wanted('g-entry-chase', 'entry')) {
    // The chase camera at 16, 60 and 120 m (the feedback's range; round 2), the blinks at 60 m.
    await entryDistances(page, 'g-entry-chase');
    await holdChase(page, { rel: true, az: 0, dist: 60 });
    await frames(page, 60);
    await settled(page, 30_000);
    await shoot(page, pageLog, { id: 'g-entry-chase', title: 'the entry at peak heating, the chase camera at 60 m, the simulation held at the peak', url: q, opts: { frames: 360 } }, { approachSamples: approach.length });
  }
  if (wanted('c-cockpit-entry', 'entry')) {
    // (The cabin shakes here: the vibration of the cockpit's definition, 7 to 18 Hz at the peak's dynamic
    // pressure, moves every edge from frame to frame. Its numbers are the shake's; the lamps' are c-cockpit-cw.)
    await page.evaluate(() => window.__test!.setView('cockpit'));
    await frames(page, 240);
    await shoot(page, pageLog, { id: 'c-cockpit-entry', title: 'the cockpit at peak heating (comm blackout and the other lamps lit; the cabin shaking), the simulation held at the peak', url: q, opts: { frames: 360 } });
  }
});

// ------------------------------------------------------------------------------------------ (c) the cockpit's lamps

test('c-cockpit-cw: the cockpit in low orbit, caution and warning lamps lit, no shake (B12)', async ({ page, pageLog }) => {
  test.skip(!wanted('c-cockpit-cw'), 'not in STABILITY_SCENES');
  const shot: Shot = { id: 'c-cockpit-cw', title: 'the cockpit in the parking orbit, SAS on (its lamps lit with RCS ARMED), the seat\'s view', url: url('scenario=qa-leo&view=cockpit'), opts: { frames: 360 } };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.keyboard.press('KeyT');
  await frames(page, 240);
  await settled(page);
  await shoot(page, pageLog, shot);
});

// ------------------------------------------------------------------------------------------ (d) the lunar surface

test('d-lunar-surface: the lander on the Moon, footpads and antenna in the sun (B12)', async ({ page, pageLog }) => {
  test.skip(!wanted('d-lunar-surface'), 'not in STABILITY_SCENES');
  const shot: Shot = { id: 'd-lunar-surface', title: 'the lander at the Tranquillity target, the chase camera\'s own framing', url: url('scenario=qa-lunar-surface&view=chase'), opts: { frames: 360 } };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await frames(page, 240);
  await shoot(page, pageLog, shot);
  // Closer: the footpads, the legs and the antenna fill the frame (the trailer's E35 to E37 were close views).
  await holdChase(page, { rel: true, az: 0, el: 4, dist: 13 });
  await frames(page, 180);
  await shoot(page, pageLog, { ...shot, id: 'd-lunar-surface-close', title: 'the lander at the Tranquillity target, the eye 13 m from it, 4 deg up' });
  // The same, the camera turning about the lander at 3 deg/s (the trailer's views moved; the history then holds less).
  await orbitChase(page, 13, 4, 3);
  await frames(page, 60);
  await shoot(page, pageLog, { ...shot, id: 'd-lunar-surface-orbit', title: 'the lander at the Tranquillity target, the eye 13 m from it, 4 deg up, turning about it at 3 deg/s' });
});

// ------------------------------------------------------------------------------------------ (e) the far plume

test('e-plume-far: a lift-off from a ground camera 8.5 km away, its first 20 s (B11)', async ({ page, pageLog }) => {
  test.skip(!wanted('e-plume-far'), 'not in STABILITY_SCENES');
  const shot: Shot = {
    id: 'e-plume-far',
    title: 'the lunar stack\'s lift-off from LC-1 seen from 5 km north and 5 km east of the pad (7 km), 20 m up, fov 16, from the ignition',
    url: url('scenario=lunar-direct&pilot=1&pilotwarp=0&view=chase&fov=16'),
    opts: { frames: 1200, extra: 'window.__app.brief().altitudeAsl', extraEvery: 30 },
  };
  // (At fov 8 and 2560 x 1440 the terrain's pools overflow: "no free texture layer for an always-resident tile of
  // earth" after 20 s, a page error of the terrain's. Fov 16 is the telephoto that stays within them.)
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.045, lonDeg: pad.lonDeg + 0.0475, height: 20 }, fov: 16 }), PAD);
  await revealed(page);
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.brief().thrust > 0, undefined, { timeout: 300_000, polling: 'raf' });
  await shoot(page, pageLog, shot);
});

// ------------------------------------------------------------------------------------------ (f) the sunrises

test('f-sunrise-leo: an orbital sunrise over the Earth, from before the limb to the full disc (B08)', async ({ page, pageLog }) => {
  test.skip(!wanted('f-sunrise-leo'), 'not in STABILITY_SCENES');
  const shot: Shot = {
    id: 'f-sunrise-leo',
    title: 'sunrise from LEO (400 km): the Sun 10 deg beside the craft, the eye 80 m behind it, fov 50, from 1.3 deg under the limb to 1.5 deg over it',
    url: url('scenario=bench-leo-terminator&view=chase&fov=50'),
    opts: { frames: 3000, extra: LIMB_EXTRA, extraEvery: LIMB_EVERY, until: `${SUN_FROM_LIMB} > 1.5` },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  // Past the sunset first if the Sun is up, then towards the sunrise, slower as it nears.
  await warpUntil(page, 8, `${SUN_FROM_LIMB} < -10`);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} > -6`);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.2`);
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > -1.4`);
  await holdChase(page, { look: 'sun', dist: 80, dazDeg: 10 });
  await frames(page, 60);
  await shoot(page, pageLog, shot);
});

test('f-sunrise-moon-stills: the solar disc coming up behind the lunar terrain, the flare on, a picture every 0.02 deg from 0.26 deg over the sphere (B04)', async ({ page, pageLog }) => {
  test.skip(WANTED.length > 0 && !WANTED.includes('f-sunrise-moon-stills'), 'not in STABILITY_SCENES (named whole: f-sunrise-moon-stills)');
  await openPage(page, url('scenario=qa-lunar-orbit&view=chase&fov=50'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} < -10`);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} > -6`);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.5`);
  // (Over the scenario's terrain the disc comes out from behind the ridge 0.35 to 0.45 deg over the mean sphere.)
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > 0.15`);
  await holdChase(page, { look: 'sun', dist: 80, dazDeg: 10 });
  const dir = path.join(OUT, 'f-sunrise-moon-stills');
  fs.mkdirSync(dir, { recursive: true });
  const taken: string[] = [];
  for (let k = 0; k < 16; k++) {
    const at = 0.26 + 0.02 * k;
    await page.waitForFunction((e) => new Function(`return ${e};`)() as number, `${SUN_FROM_LIMB} >= ${at}`, { timeout: 60_000, polling: 'raf' });
    const e = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.exposure());
    const file = path.join(dir, `limb${at >= 0 ? '+' : ''}${at.toFixed(2)}-ev${e.ev100.toFixed(1)}.png`);
    await page.screenshot({ path: file });
    taken.push(path.relative(repoRoot, file));
  }
  console.log(`[stability] f-sunrise-moon-stills: ${taken.join(', ')}`);
  await expectNoErrors(page, pageLog);
});

/**
 * THE CASE THE TRAILER REPORTED (B07, round picture-stability 2): a sunrise where the terrain's limb is LOWER than
 * the mean sphere, so that the disc and its glare are in the picture while the sphere says night. Found by the
 * height authority (out/scratch/picture-stability-2/limbSearch.ts: the scenario's orbit as a conic, the body
 * system's sun, heightAt over data/tiles at a band limit of 400 m, every sphere sunrise of 16 days): the sunrise
 * 8.63 days after qa-lunar-orbit's start (UT 939270677.1), the grazing point at 2.24 S 87.22 E (Mare Smythii, at
 * the eastern limb), the terrain 3.8 km under the sphere there and nowhere along the ray over it by less than
 * 3.55 km: the disc's centre clears the terrain at sunFromLimb -0.34 deg, its upper edge at about -0.6.
 */
const LOW_LIMB_UT = 939270677.1;

test('f-sunrise-moon-low: an orbital sunrise over a mare\'s limb, the terrain under the sphere (B07)', async ({ page, pageLog }) => {
  test.skip(WANTED.length > 0 && !WANTED.includes('f-sunrise-moon-low'), 'not in STABILITY_SCENES (named whole: f-sunrise-moon-low, a job of its own: the warp takes 12 min)');
  const shot: Shot = {
    id: 'f-sunrise-moon-low',
    title: 'sunrise from low lunar orbit over Mare Smythii (the terrain 3.8 km under the sphere at the grazing point): the Sun 10 deg beside the craft, the eye 80 m behind it, fov 50, from 1.4 deg under the limb to 0.8 deg over it',
    url: url('scenario=qa-lunar-orbit&view=chase&fov=50'),
    opts: { frames: 3000, extra: LIMB_EXTRA, extraEvery: LIMB_EVERY, until: `${SUN_FROM_LIMB} > 0.8` },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  // (Rails warp at 100 km over the Moon goes to x1000 at most: the 8.6 days take 12 min of the page.)
  await warpUntil(page, 8, `window.__app.brief().ut >= ${LOW_LIMB_UT - 1500}`, 900_000);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.5`);
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > -1.5`);
  await holdChase(page, { look: 'sun', dist: 80, dazDeg: 10 });
  await frames(page, 30);
  const ut = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.brief().ut);
  await shoot(page, pageLog, shot, { utAtStart: ut, sphereSunriseUt: LOW_LIMB_UT });
});

test('f-sunrise-moon: an orbital sunrise over the Moon, from before the limb to the full disc (B07, B08)', async ({ page, pageLog }) => {
  test.skip(!wanted('f-sunrise-moon'), 'not in STABILITY_SCENES');
  const shot: Shot = {
    id: 'f-sunrise-moon',
    title: 'sunrise from low lunar orbit: the Sun 10 deg beside the craft, the eye 80 m behind it, fov 50, from 0.8 deg under the limb to 0.8 deg over it',
    url: url('scenario=qa-lunar-orbit&view=chase&fov=50'),
    opts: { frames: 3000, extra: LIMB_EXTRA, extraEvery: LIMB_EVERY, until: `${SUN_FROM_LIMB} > 0.8` },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} < -10`);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} > -6`);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.5`);
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > -0.9`);
  await holdChase(page, { look: 'sun', dist: 80, dazDeg: 10 });
  await frames(page, 30);
  await shoot(page, pageLog, shot);
});

// ------------------------------------------------------------------------------------------ round 4: the display curve

/**
 * THE CURVE'S PAIRS (round picture-stability 4, item 1): the problem scenes, each held and captured frame-exactly once
 * per look of CURVE_LOOKS (default 3 and 4: the game's curve and the proposal of the hue-true shoulder; `__core.setLook`)
 * on the same frame: the simulation paused, the presentation time frozen, `renderExact` (every temporal sequence and
 * the exposure from their origin, the effects' particles standing with the simulation's clock). The pictures
 * `<tag>-look<l>.png`, with the exposure, the clipped share (`clippedShare`) and the white areas of each.
 */
// (An entry `<look>+aim` captures that look with rule 7's aim by night on - item 3, the core's stage meterEmitterAim; an
// entry without it, with the aim off. Round 5: the aim is on in the game, so `4+aim` is the game's and `4` the A/B's arm.)
// (Round 6: looks 7, 8 and 9 - the shoulder's second form, the per-channel shoulder with the hue put back at hueKeep 1
// and 0.5 - on the measurement handle. Round 7: looks 10 to 13, the family's members 10a to 10d.)
const PAIR_LOOKS = (process.env['CURVE_LOOKS'] ?? '3,4').split(',').map((s) => s.trim()).filter((s) => /^([1-46-9]|1[0-3])(\+aim)?$/.test(s));
async function setLook(page: Page, look: number): Promise<void> {
  await page.evaluate((l) => (globalThis as unknown as { __core: { setLook(l: number): void } }).__core.setLook(l), look);
}
async function lookPairs(page: Page, tag: string): Promise<void> {
  // ON THE APP'S PAGES THE EXPOSURE IS THE LIVE LOOP'S (j3 of round 4: renderExact meters from nothing, and the effects
  // tell no emitter while the simulation stands still - the night entry came out at the dark floor at 60 m): the
  // meter adapts with the simulation held (at a picture stop, or paused), the exposure it settles at is held by an
  // override, and the frame is rendered exactly at it. The labs' stills (no live loop) are metered by renderExact as
  // the reference checkpoints are.
  const app = await page.evaluate(() => (window as unknown as { __app?: unknown }).__app !== undefined);
  // (The simulation stands still through all the looks: the same frame of the flight for each.)
  await page.evaluate(() => window.__test!.setPaused(true));
  for (const entry of PAIR_LOOKS) {
    const look = Number(entry.split('+')[0]);
    const aim = entry.endsWith('+aim');
    await setLook(page, look);
    await page.evaluate((v) => void (globalThis as unknown as { __core: { setStages(s: Record<string, boolean>): unknown } }).__core.setStages({ meterEmitterAim: v }), aim);
    if (app) {
      await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
      await frames(page, 90);
      await settled(page, 20_000);
      // (What the meter metered in the live loop and its read-outs, for the replay of its rules: item 3's drawn histogram;
      // round 5: one file for every entry, <tag>-meter-look<l>[-aim].json.)
      const meter = await page.evaluate(() => {
        const r = (globalThis as unknown as { __core: { renderer: { meterInput(): unknown; exposureInfo(): unknown } } }).__core.renderer;
        return { info: r.exposureInfo(), input: r.meterInput() };
      });
      fs.writeFileSync(path.join(OUT, `${tag}-meter-look${look}${aim ? '-aim' : ''}.json`), JSON.stringify(meter));
      await page.evaluate(() => {
        const r = (globalThis as unknown as { __core: CoreHandle }).__core.renderer;
        r.setExposureOverride(r.exposureInfo().ev100);
      });
    }
    await page.evaluate(() => window.__test!.setDeterministic(true));
    let held = { idle: false, frames: 0 };
    for (let k = 0; k < 4 && !held.idle; k++) {
      await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 }).catch(() => undefined);
      held = await page.evaluate(() => window.__test!.renderExact!(16));
    }
    const file = path.join(OUT, `${tag}-look${look}${aim ? '-aim' : ''}.png`);
    await page.screenshot({ path: file });
    const ev = await page.evaluate(() => (globalThis as unknown as { __core: { renderer: { exposureInfo(): { ev100: number } } } }).__core.renderer.exposureInfo().ev100);
    console.log(`[curve] ${tag} look ${entry}: ${held.idle ? 'held' : 'NOT HELD (work under way)'}; EV ${ev.toFixed(3)}${app ? ' (the live loop\'s, held)' : ''}; clipped ${JSON.stringify(clippedShare(file))}; white areas ${JSON.stringify(whiteBlobs(file, 3))} -> ${path.relative(repoRoot, file)}`);
    await page.evaluate(() => window.__test!.setDeterministic(false));
  }
  // (Back to the game's: look 4 since e19f04d5, the aim on since round 5.)
  await page.evaluate(() => void (globalThis as unknown as { __core: { setStages(s: Record<string, boolean>): unknown } }).__core.setStages({ meterEmitterAim: true }));
  await setLook(page, 11);
  await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
  await page.evaluate(() => window.__test!.setPaused(false));
}
const curveWanted = (id: string): boolean => WANTED.length > 0 && WANTED.includes(id);

test('c4-entry: the night entry (qa-entry) and the sunlit one (qa-entry-day) at the peak heating, the chase camera at 16, 60 (and by day 120) m', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c4-entry'), 'not in STABILITY_SCENES (named whole: c4-entry)');
  // (STABILITY_ENTRY_DISTS, round 6: the chase distances to hold, e.g. "16"; default each flight's own.)
  const only = (process.env['STABILITY_ENTRY_DISTS'] ?? '').split(',').map(Number).filter((d) => d > 0);
  const pick = (ds: readonly number[]): readonly number[] => (only.length > 0 ? ds.filter((d) => only.includes(d)) : ds);
  // (STABILITY_ENTRY_KINDS, round 7: "day" or "night" for that entry alone; default both.)
  const kinds = (process.env['STABILITY_ENTRY_KINDS'] ?? 'night,day').split(',').map((s) => s.trim());
  const entries = ([['qa-entry', 'c4-entry-night', pick([16, 60])], ['qa-entry-day', 'c4-entry-day', pick([16, 60, 120])]] as const).filter(([, tag]) => kinds.some((k) => tag.endsWith(`-${k}`)));
  for (const [scenario, tag, dists] of entries) {
    await openPage(page, url(`scenario=${scenario}&pilot=1&view=chase&chasemax=3000`), { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await revealed(page);
    await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 } }]));
    await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: 5 * 60_000, polling: 500 });
    const sun = await page.evaluate((e) => new Function(`return ${e};`)() as number, SUN_ELEVATION);
    console.log(`[curve] ${tag}: held at the peak heating, the sun ${sun.toFixed(1)} deg over the horizon`);
    for (const dist of dists) {
      await holdChase(page, { rel: true, az: 0, dist });
      await frames(page, 60);
      await settled(page, 30_000);
      await lookPairs(page, `${tag}-${dist}m`);
    }
  }
  await expectNoErrors(page, pageLog);
});

test('c4-plume: the lift-off by day (lunar-direct, 5 s after the clamps) and by night (bench-pad-dawn after a warp to the night, 5 s after the ignition): the chase camera and a ground camera', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c4-plume'), 'not in STABILITY_SCENES (named whole: c4-plume)');
  await openPage(page, url('scenario=lunar-direct&pilot=1&pilotwarp=0&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'liftoff+5s', trigger: { milestone: 'LIFTOFF' }, seconds: 5 }]));
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: 4 * 60_000, polling: 500 });
  await frames(page, 30);
  await lookPairs(page, 'c4-plume-day-chase');
  // (STABILITY_PLUME_DAY_CHASE_ONLY=1, round 7: the day chase pair alone.)
  if (process.env['STABILITY_PLUME_DAY_CHASE_ONLY'] === '1') {
    await expectNoErrors(page, pageLog);
    return;
  }
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.018, lonDeg: pad.lonDeg + 0.019, height: 20 }, fov: 16 }), PAD);
  await frames(page, 60);
  await lookPairs(page, 'c4-plume-day-ground');
  await openPage(page, url('scenario=bench-pad-dawn&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
  await frames(page, 120);
  await ignite(page);
  await frames(page, 300);
  await lookPairs(page, 'c4-plume-night-chase');
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.018, lonDeg: pad.lonDeg + 0.019, height: 20 }, fov: 16 }), PAD);
  await page.evaluate(() => window.__test!.setPaused(true));
  await frames(page, 60);
  await lookPairs(page, 'c4-plume-night-ground');
  await expectNoErrors(page, pageLog);
});

test('c4-sun: the solar disc and its glow from LEO, at a sunrise limb (0.15 deg over it) and in full (sunny 16, 4 deg over it)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c4-sun'), 'not in STABILITY_SCENES (named whole: c4-sun)');
  await openPage(page, url('scenario=bench-leo-terminator&view=chase&fov=50'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} < -10`);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} > -6`);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.2`);
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > -0.6`);
  await holdChase(page, { look: 'sun', dist: 80, dazDeg: 10 });
  await warpUntil(page, 3, `${SUN_FROM_LIMB} > 0.15`);
  await frames(page, 60);
  await settled(page, 20_000);
  await lookPairs(page, 'c4-sun-limb');
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > 4`);
  await frames(page, 60);
  await settled(page, 20_000);
  await lookPairs(page, 'c4-sun-disc');
  await expectNoErrors(page, pageLog);
});

/** The integration lab's stills of round 4: the Moon at local noon, the Earth's clouds from orbit at noon (oblique and nadir). */
const LAB_STILLS: [string, string][] = [
  ['c4-moon-noon', 'scene=lunarSurface&sun=180,80&sunsite=moon,0.661471,23.435999&orbit=40,12,45'],
  ['c4-clouds-noon', 'scene=lowOrbit&body=earth&lat=8&lon=-140&alt=400000&heading=120&pitch=-20&sun=120,80&sunsite=earth,8,-140'],
  ['c4-clouds-nadir', 'scene=lowOrbit&body=earth&lat=6&lon=-150&alt=300000&pitch=-90&sun=150,80&sunsite=earth,6,-150'],
];
test('c4-lab: the Moon\'s surface at local noon, the Earth\'s clouds from orbit at noon (integration lab stills)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c4-lab'), 'not in STABILITY_SCENES (named whole: c4-lab)');
  for (const [tag, q] of LAB_STILLS) {
    await openPage(page, `/labs/integration/?${q}&hud=0&governor=off&deterministic=1&paused=1&vehicle=meridian-lunar&coredebug=1`, { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await page.waitForFunction(() => window.__test !== undefined && window.__test.isIdle(), undefined, { timeout: 180_000 });
    await lookPairs(page, tag);
  }
  await expectNoErrors(page, pageLog);
});

/**
 * WHERE A WHITE FRAME IS MADE (round picture-stability 4, item 2): the simulation held and the exposure held where it
 * stands, the frame as it is and with one stage off at a time (the lens flare, the bloom; and the proposal's curve):
 * each picture's mean luma; the HDR target ('hdr': the frame as the passes left it, the transparent pass included,
 * before the resolve) and the resolved image in pre-exposed units (their mean, the share over sunlit white, 1.0, the
 * percentiles); what the meter read (`meterInput`, written whole for the replay of its rules) and its read-outs.
 */
async function hdrDistribution(page: Page, target: 'hdr' | 'resolved'): Promise<Record<string, number>> {
  return page.evaluate(async (t) => {
    const core = (globalThis as unknown as { __core: { renderer: { readHdrPixels(t: 'hdr' | 'resolved'): Promise<{ width: number; height: number; data: Float32Array }> } } }).__core;
    const px = await core.renderer.readHdrPixels(t);
    const d = px.data;
    const ls: number[] = [];
    let sum = 0;
    let logSum = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
      if (!(l >= 0)) continue;
      ls.push(l);
      sum += l;
      logSum += Math.log(Math.max(l, 1e-4));
    }
    ls.sort((a, b) => a - b);
    const at = (q: number): number => +ls[Math.floor(q * (ls.length - 1))]!.toPrecision(4);
    return { mean: +(sum / ls.length).toPrecision(4), logMean: +Math.exp(logSum / ls.length).toPrecision(4), over1: +(ls.filter((l) => l > 1).length / ls.length).toFixed(4), over07: +(ls.filter((l) => l > 0.7).length / ls.length).toFixed(4), p10: at(0.1), p50: at(0.5), p90: at(0.9), p99: at(0.99), max: at(1) };
  }, target);
}
async function meanLumaOf(file: string): Promise<number> {
  const png = PNG.sync.read(fs.readFileSync(file));
  let s = 0;
  for (let i = 0; i < png.data.length; i += 4) s += 0.2126 * png.data[i]! + 0.7152 * png.data[i + 1]! + 0.0722 * png.data[i + 2]!;
  return +(s / (png.width * png.height)).toFixed(1);
}
async function whiteDiagnosis(page: Page, tag: string): Promise<void> {
  await page.evaluate(() => window.__test!.setPaused(true));
  const info = await page.evaluate(() => (globalThis as unknown as { __core: { renderer: { exposureInfo(): Record<string, number> } } }).__core.renderer.exposureInfo());
  const input = await page.evaluate(() => (globalThis as unknown as { __core: { renderer: { meterInput(): unknown } } }).__core.renderer.meterInput());
  fs.writeFileSync(path.join(OUT, `${tag}-meter.json`), JSON.stringify({ info, input }));
  await page.evaluate((ev) => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(ev), info['ev100']!);
  const configs: [string, (on: boolean) => Promise<unknown>][] = [
    ['as-is', async () => {}],
    ['no-flare', (off) => page.evaluate((o) => void window.__test!.setCinema!({ flare: o ? false : null }), off)],
    ['no-bloom', (off) => page.evaluate((o) => void (globalThis as unknown as { __core: CoreHandle }).__core.setStages({ bloom: !o }), off)],
    // (Round 5: look 4 is the game's since e19f04d5; the other arm is look 3, and the page is left on look 4.)
    ['look3', (on) => setLook(page, on ? 3 : 11)],
  ];
  for (const [name, set] of configs) {
    await set(true);
    await frames(page, 40);
    const file = path.join(OUT, `${tag}-${name}.png`);
    await page.screenshot({ path: file });
    const hdr = await hdrDistribution(page, 'hdr');
    const resolved = await hdrDistribution(page, 'resolved');
    console.log(`[white] ${tag} ${name}: mean luma ${await meanLumaOf(file)}; EV ${info['ev100']!.toFixed(3)} (target ${info['targetEv100']!.toFixed(3)}); hdr ${JSON.stringify(hdr)}; resolved ${JSON.stringify(resolved)} -> ${path.relative(repoRoot, file)}`);
    await set(false);
  }
  console.log(`[white] ${tag}: the meter's read-outs ${JSON.stringify(info)}`);
  await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
  await page.evaluate(() => window.__test!.setPaused(false));
}
/** The meter's read-outs kept with every sixth captured frame of the cabin's flights. */
const CABIN_EXTRA = '(() => { const e = globalThis.__core.renderer.exposureInfo(); return { met: window.__app.brief().met, ev: e.ev100, t: e.targetEv100, lit: e.litFraction, out: e.outsideFraction, evOut: e.evOutside, wOut: e.outsideWeight, far: e.farGain }; })()';

test('k-cabin-fairing: the cabin through the fairing jettison (lunar-direct at x1, MET 2:54 to 3:19): under the fairing, the jettison, the Sun in a window (item 2)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('k-cabin-fairing'), 'not in STABILITY_SCENES (named whole: k-cabin-fairing)');
  const shot: Shot = {
    id: 'k-cabin-fairing',
    title: 'the seat\'s view of the cabin from 12 s after the first stage\'s separation (under the fairing) through the tower and fairing jettison (MET 3:02) for 25 s at x1',
    url: url('scenario=lunar-direct&pilot=1&pilotwarp=0&view=cockpit'),
    opts: { frames: 1500, extra: CABIN_EXTRA, extraEvery: 6 },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'sep1+12s', trigger: { milestone: 'STAGE_SEP_1' }, seconds: 12 }]));
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: 5 * 60_000, polling: 500 });
  await whiteDiagnosis(page, 'k-cabin-under-fairing');
  await page.evaluate(() => (window as unknown as { __app: { resumeFromPictureStop(): void } }).__app.resumeFromPictureStop());
  await shoot(page, pageLog, shot);
  await whiteDiagnosis(page, 'k-cabin-after-jettison');
});

test('k-cabin-jettison: the cabin held 0.2 s and 2 s after the tower and fairing jettison (lunar-direct at x1): where its white is made (item 2)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('k-cabin-jettison'), 'not in STABILITY_SCENES (named whole: k-cabin-jettison)');
  await openPage(page, url('scenario=lunar-direct&pilot=1&pilotwarp=0&view=cockpit'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  const app = (): Promise<string | null> => page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.pictureStop()?.id ?? null);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'jettison+0.2s', trigger: { milestone: 'FAIRING_JETTISON' }, seconds: 0.2 }, { id: 'jettison+2s', trigger: { milestone: 'FAIRING_JETTISON' }, seconds: 2 }]));
  for (const id of ['jettison+0.2s', 'jettison+2s']) {
    await page.waitForFunction((want) => (window as unknown as { __app: AppHooks }).__app.pictureStop()?.id === want, id, { timeout: 5 * 60_000, polling: 250 });
    await frames(page, 60);
    const lights = await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.frameLights().map((l) => `${l.kind} ${l.intensity.toPrecision(3)} at ${l.distance.toFixed(1)} m`));
    const emitters = await page.evaluate(() => ((globalThis as unknown as { __core: { renderer: { meterInput(): { emissive?: unknown[] } | null } } }).__core.renderer.meterInput()?.emissive ?? []));
    console.log(`[white] k-cabin-${id}: the frame's lights ${JSON.stringify(lights)}; the emitters told to the meter ${JSON.stringify(emitters)}`);
    await whiteDiagnosis(page, `k-cabin-${id}`);
    if (id === 'jettison+0.2s') await lookPairs(page, `k-cabin-${id}`);
    console.log(`[white] k-cabin-${id}: resuming from ${await app()}`);
    await page.evaluate(() => (window as unknown as { __app: { resumeFromPictureStop(): void } }).__app.resumeFromPictureStop());
  }
  await expectNoErrors(page, pageLog);
});

test('k-cabin-later: the cabin at the second stage\'s separation (lunar-direct, MET 9:39) and at the lunar lift-off (qa-lunar-surface, the ascent stage fired) (item 2)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('k-cabin-later'), 'not in STABILITY_SCENES (named whole: k-cabin-later)');
  await openPage(page, url('scenario=lunar-direct&pilot=1&view=cockpit'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'sep2', trigger: { milestone: 'STAGE_SEP_2' } }]));
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: 6 * 60_000, polling: 500 });
  await frames(page, 120);
  await whiteDiagnosis(page, 'k-cabin-sep2');
  await lookPairs(page, 'k-cabin-sep2');
  await openPage(page, url('scenario=qa-lunar-surface&view=cockpit'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await ignite(page);
  await frames(page, 180);
  await whiteDiagnosis(page, 'k-cabin-lunar-liftoff');
  await lookPairs(page, 'k-cabin-lunar-liftoff');
  await expectNoErrors(page, pageLog);
});

/**
 * REQUEST core-16 (the planets' builder): the full disc of each giant from 20 radii at phase 0, fov 7, as the giants'
 * spec takes it (settled 48 frames in deterministic mode): the exposure, its read-outs and what the meter metered, for
 * the replay of its rules (why Uranus and Neptune settle 0.4 EV brighter than sunny 16 while Jupiter is at the bound).
 */
test('c16-giants: the meter beside each giant\'s full disc (request core-16)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c16-giants'), 'not in STABILITY_SCENES (named whole: c16-giants)');
  for (const giant of ['jupiter', 'saturn', 'uranus', 'neptune']) {
    await openPage(page, `/labs/giants/?giant=${giant}&paused=1&hud=0&coredebug=1`, { timeoutMs: 180_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.setDeterministic(true));
    await page.evaluate(() => (window as unknown as { __giants: { view(v: unknown): void } }).__giants.view({ radii: 20, phaseDeg: 0, fovDeg: 7 }));
    await page.waitForFunction(() => window.__test !== undefined && window.__test.isIdle(), undefined, { timeout: 120_000 });
    await frames(page, 48);
    const file = path.join(OUT, `c16-${giant}.png`);
    await page.screenshot({ path: file });
    const meter = await page.evaluate(() => {
      const r = (globalThis as unknown as { __core: { renderer: { meterInput(): unknown; exposureInfo(): unknown } } }).__core.renderer;
      return { info: r.exposureInfo(), input: r.meterInput() };
    });
    fs.writeFileSync(path.join(OUT, `c16-${giant}-meter.json`), JSON.stringify(meter));
    // (The frame as drawn against what the meter metered: the HDR target after the transparent pass, pre-exposed.)
    console.log(`[core-16] ${giant}: ${JSON.stringify(meter.info)}; hdr ${JSON.stringify(await hdrDistribution(page, 'hdr'))} -> ${path.relative(repoRoot, file)}`);
  }
  await expectNoErrors(page, pageLog);
});

// ------------------------------------------------------------------------------------------ round 5

/**
 * ITEM 2 OF ROUND 5 (the aim by night on in the game): the night lift-off's two pairs of round 4 (c4-plume's night half:
 * bench-pad-dawn after a warp to the night, 5 s after the ignition; the chase camera, then a ground camera 2.8 km from the
 * pad), each frame held and captured with the aim off and on (CURVE_LOOKS=4,4+aim: the same frame, look 4).
 */
test('c5-plume-night: the night lift-off, the chase camera and a ground camera, the aim off | on (round 5, item 2)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c5-plume-night'), 'not in STABILITY_SCENES (named whole: c5-plume-night)');
  await openPage(page, url('scenario=bench-pad-dawn&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
  await frames(page, 120);
  await ignite(page);
  await frames(page, 300);
  await lookPairs(page, 'c5-plume-night-chase');
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.018, lonDeg: pad.lonDeg + 0.019, height: 20 }, fov: 16 }), PAD);
  await page.evaluate(() => window.__test!.setPaused(true));
  await frames(page, 60);
  await lookPairs(page, 'c5-plume-night-ground');
  await expectNoErrors(page, pageLog);
});

/**
 * ITEM 3 OF ROUND 6 (a sheet for the lead's decision, not a change): THE NIGHT LIFT-OFF FROM THE GROUND AT THREE EXPOSURES.
 * c5-plume-night's flight (bench-pad-dawn after a warp to the night, 5 s after the ignition), the simulation held at one
 * instant; from the ground camera 2.8 km from the pad (fov 16) and from e-plume-night's 10 km (fov 16): the live loop's
 * exposure as the game settles it, then the same frame with the exposure opened by two stops and by four (the flame let
 * over by that much more than the meter's emitter rule allows), each frame-exact (`renderExact`, the exposure held by the
 * override). Pictures `c6-night-<2.8km|10km>-<as-is|plus2|plus4>.png`, the EV, the clipped share and the white areas.
 */
test('c6-night-stops: the night lift-off from the ground at 2.8 and 10 km, as the meter exposes it and two and four stops more open (round 6, item 3)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c6-night-stops'), 'not in STABILITY_SCENES (named whole: c6-night-stops)');
  await openPage(page, url('scenario=bench-pad-dawn&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
  await frames(page, 120);
  await ignite(page);
  await frames(page, 300);
  await page.evaluate(() => window.__test!.setPaused(true));
  for (const [cam, dLat, dLon] of [['2.8km', 0.018, 0.019], ['10km', 0.063, 0.0666]] as const) {
    await page.evaluate(([pad, a, b]) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + a, lonDeg: pad.lonDeg + b, height: 20 }, fov: 16 }), [PAD, dLat, dLon] as const);
    await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
    await frames(page, 90);
    await settled(page, 20_000);
    const ev = await page.evaluate(() => (globalThis as unknown as { __core: { renderer: { exposureInfo(): { ev100: number } } } }).__core.renderer.exposureInfo().ev100);
    for (const [tag, open] of [['as-is', 0], ['plus2', 2], ['plus4', 4]] as const) {
      await page.evaluate((v) => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(v), ev - open);
      await page.evaluate(() => window.__test!.setDeterministic(true));
      let held = { idle: false, frames: 0 };
      for (let k = 0; k < 4 && !held.idle; k++) {
        await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 }).catch(() => undefined);
        held = await page.evaluate(() => window.__test!.renderExact!(16));
      }
      const file = path.join(OUT, `c6-night-${cam}-${tag}.png`);
      await page.screenshot({ path: file });
      console.log(`[night] ${cam} ${tag}: ${held.idle ? 'held' : 'NOT HELD (work under way)'}; EV ${(ev - open).toFixed(3)} (the meter's ${ev.toFixed(3)} less ${open}); clipped ${JSON.stringify(clippedShare(file))}; white areas ${JSON.stringify(whiteBlobs(file, 3))}; mean luma ${await meanLumaOf(file)} -> ${path.relative(repoRoot, file)}`);
      await page.evaluate(() => window.__test!.setDeterministic(false));
    }
  }
  await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
  // (Round 6, item 1: with CURVE_LOOKS, the looks' pair of the 2.8 km ground view after the stops - c4-plume's night
  // ground pair, which j4 lost to its time bound; a few seconds of the flight later than the stops' instant.)
  if (process.env['CURVE_LOOKS']) {
    await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.018, lonDeg: pad.lonDeg + 0.019, height: 20 }, fov: 16 }), PAD);
    await frames(page, 60);
    await lookPairs(page, 'c6-plume-night-ground');
  }
  await expectNoErrors(page, pageLog);
});

/**
 * ITEM 3 OF ROUND 7 (the meter's rule 11: an emitter that lights a scene may clip by two stops): THE NIGHT LIFT-OFF BEFORE |
 * AFTER. c6-night-stops' flight (bench-pad-dawn after a warp to the night, 5 s after the ignition), the simulation held at
 * one instant; the chase camera, then the ground cameras at 2.8 and 10 km (fov 16). Per view and arm the live loop's
 * exposure as the game settles it (the meter adapting with the simulation held), then the frame rendered exactly at it:
 * BEFORE without the rule's stage (`meterEmitterLights` off), AFTER with it and with the frame's brightest exterior hint
 * taken for one that lights the scene (`meterLightsAssumed`: the plume's flame, as request vfx-17 asks the effects to say).
 * Pictures `c7-night-<chase|2.8km|10km>-<before|after>.png`, the EV and the meter's read-outs, the clipped share, the white
 * areas, the mean luma. With STABILITY_LIGHTS=told the AFTER arm takes the effects' own hints as they come (after vfx-17).
 */
test('c7-night-lights: the night lift-off, the chase camera and the ground at 2.8 and 10 km, before | after rule 11 (round 7, item 3)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c7-night-lights'), 'not in STABILITY_SCENES (named whole: c7-night-lights)');
  const told = process.env['STABILITY_LIGHTS'] === 'told';
  await openPage(page, url('scenario=bench-pad-dawn&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await warpUntil(page, 9, `${SUN_ELEVATION} < -20`);
  await frames(page, 120);
  await ignite(page);
  await frames(page, 300);
  await page.evaluate(() => window.__test!.setPaused(true));
  const stagesOf = (on: boolean): Record<string, boolean> => ({ meterEmitterLights: on, meterLightsAssumed: on && !told });
  for (const [cam, dLat, dLon] of [['chase', 0, 0], ['2.8km', 0.018, 0.019], ['10km', 0.063, 0.0666]] as const) {
    if (cam !== 'chase') await page.evaluate(([pad, a, b]) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + a, lonDeg: pad.lonDeg + b, height: 20 }, fov: 16 }), [PAD, dLat, dLon] as const);
    for (const [arm, on] of [['before', false], ['after', true]] as const) {
      await page.evaluate((s) => void (globalThis as unknown as { __core: { setStages(s: Record<string, boolean>): unknown } }).__core.setStages(s), stagesOf(on));
      await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
      await frames(page, 90);
      // (Round 8: at rest - on its target and the target still for 2 s - not only on its target; see atRest.)
      const rest = await atRest(page, 30_000);
      const meter = await page.evaluate(() => {
        const r = (globalThis as unknown as { __core: { renderer: { meterInput(): unknown; exposureInfo(): Record<string, number> } } }).__core.renderer;
        return { info: r.exposureInfo(), input: r.meterInput() };
      });
      fs.writeFileSync(path.join(OUT, `c7-night-${cam}-${arm}-meter.json`), JSON.stringify({ ...meter, rest }));
      const ev = meter.info['ev100']!;
      await page.evaluate((v) => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(v), ev);
      await page.evaluate(() => window.__test!.setDeterministic(true));
      let held = { idle: false, frames: 0 };
      for (let k = 0; k < 4 && !held.idle; k++) {
        await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 }).catch(() => undefined);
        held = await page.evaluate(() => window.__test!.renderExact!(16));
      }
      const file = path.join(OUT, `c7-night-${cam}-${arm}.png`);
      await page.screenshot({ path: file });
      const hints = ((meter.input as { emissive?: { luminance: number; coverage: number; lights?: boolean; region?: unknown }[] } | null)?.emissive ?? []).map((e) => `L ${e.luminance.toPrecision(3)} c ${e.coverage.toPrecision(2)}${e.lights ? ' lights' : ''}${e.region ? ' region' : ''}`);
      console.log(`[lights] ${cam} ${arm}: ${held.idle ? 'held' : 'NOT HELD (work under way)'}; ${rest.atRest ? `at rest after ${rest.seconds} s` : `NOT AT REST in ${rest.seconds} s`}; EV ${ev.toFixed(3)} (target ${meter.info['targetEv100']!.toFixed(3)}); hints ${JSON.stringify(hints)}; clipped ${JSON.stringify(clippedShare(file))}; white areas ${JSON.stringify(whiteBlobs(file, 3))}; mean luma ${await meanLumaOf(file)} -> ${path.relative(repoRoot, file)}`);
      await page.evaluate(() => window.__test!.setDeterministic(false));
    }
  }
  // (Back to the game's: the rule on, nothing assumed.)
  await page.evaluate((s) => void (globalThis as unknown as { __core: { setStages(s: Record<string, boolean>): unknown } }).__core.setStages(s), { meterEmitterLights: true, meterLightsAssumed: false });
  await page.evaluate(() => (globalThis as unknown as { __core: CoreHandle }).__core.renderer.setExposureOverride(null));
  await expectNoErrors(page, pageLog);
});

/**
 * ITEM 1 OF ROUND 5 (the meter's rule 9): THE CABIN THROUGH A SUNRISE IN ORBIT. The parking orbit (qa-leo, the seat's
 * view; the attitude as the scenario holds it, which at its start lets the sun onto the right panel face - the
 * checkpoint sweep-cockpit-leo), warped through the night to 0.8 deg before the sun clears the limb, then captured at x1
 * until it stands 1 deg over it: the window's light arriving. Every frame's exposure and target (blinkMeter), every
 * sixth the meter's read-outs and the sun's height over the limb; with STABILITY_METER=1 what the meter metered, every
 * frame (the replay of rule 9 off and on over the flight).
 */
const CABIN_SUNRISE_EXTRA = `(() => { const e = globalThis.__core.renderer.exposureInfo(); return { limb: ${SUN_FROM_LIMB}, ev: e.ev100, t: e.targetEv100, lit: e.litFraction, out: e.outsideFraction, farW: e.farWeight, far: e.farGain${METER ? ', m: globalThis.__core.renderer.meterInput()' : ''} }; })()`;
test('k5-cabin-sunrise: the cabin in the parking orbit through a sunrise, the seat\'s view at x1 (round 5, item 1)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('k5-cabin-sunrise'), 'not in STABILITY_SCENES (named whole: k5-cabin-sunrise)');
  const shot: Shot = {
    id: 'k5-cabin-sunrise',
    title: 'the seat\'s view of the cabin in the parking orbit (qa-leo) at x1 from 0.8 deg before the sun clears the limb to 1 deg after',
    url: url('scenario=qa-leo&view=cockpit'),
    opts: { frames: 2400, extra: CABIN_SUNRISE_EXTRA, extraEvery: METER ? 1 : 6, until: `${SUN_FROM_LIMB} > 1` },
  };
  await openPage(page, shot.url, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await trailerCam(page);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} < -10`);
  await warpUntil(page, 8, `${SUN_FROM_LIMB} > -6`);
  await warpUntil(page, 7, `${SUN_FROM_LIMB} > -2.2`);
  await warpUntil(page, 5, `${SUN_FROM_LIMB} > -0.8`);
  await frames(page, 60);
  await shoot(page, pageLog, shot);
});

test('c4-splash: the splashdown (qa-drogues flown down by the pilot) 0.2 s after the splash, the chase camera (item 1)', async ({ page, pageLog }) => {
  test.skip(!curveWanted('c4-splash'), 'not in STABILITY_SCENES (named whole: c4-splash)');
  await openPage(page, url('scenario=qa-drogues&pilot=1&view=chase'), { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await page.evaluate(() => (window as unknown as { __app: AppHooks }).__app.setPictureStops([{ id: 'splash+0.2s', trigger: { event: 'splash', active: true }, seconds: 0.2 }]));
  await page.waitForFunction(() => (window as unknown as { __app: AppHooks }).__app.pictureStop() !== null, undefined, { timeout: 9 * 60_000, polling: 500 });
  const sun = await page.evaluate((e) => new Function(`return ${e};`)() as number, SUN_ELEVATION);
  console.log(`[curve] c4-splash: held 0.2 s after the splash, the sun ${sun.toFixed(1)} deg over the horizon`);
  await frames(page, 30);
  await lookPairs(page, 'c4-splash');
  await expectNoErrors(page, pageLog);
});
