/**
 * THE SPLASHDOWN's WATER ON THE INTEGRATED SPLASH (round terrain-sea 5; the lead: the impact's foam is judged on the
 * integrated splash from now on, not on the ocean lab alone). The scene and camera of the effects' crown spec
 * (tests/browser/vfx/crown.spec.ts, its `sunset` and `noon` arms): the integration lab on the real session of
 * qa-drogues, the capsule flown down under its mains as the mission pilot flies it, held at 60 m, the camera 16 m from
 * the capsule and 4 m over the sea on the side away from the scenario's sun (noon: the sun pinned 58 degrees up), then
 * on at x1 to the splash; the clock held at each picture. Not an acceptance run: skipped unless SPLASHDOWN names its
 * arms (comma-separated):
 *
 *  - `sunset`, `noon`: pictures across the first second in twelfths (the strip) and at +0.2, +0.8, +3, +6, +10 s; the
 *    impact the water answers logged at each (its age, the hull radius that scales it, its strength, the entry speed)
 *    with the capsule's height over the sea; at +0.2, +0.5, +0.8, +1, +3, +6 s the impact's water MEASURED against the
 *    lit white card of the same frame (impactMeasure, below).
 *  - `lab`: the ocean lab's splash (tests/browser/ocean/splash.spec.ts: the float of the `splash` preset, a 'splash'
 *    event at 7.8 m/s) at the same moments, the impact logged: what the lab's water is answering, beside the
 *    integrated splash.
 *  - `chase-low`, `chase-day` (round terrain-sea 6; the lead: THE JUDGE IS THE GAME's CHASE CAMERA AT ITS DEFAULT
 *    FRAMING - the crown spec's view from 16 m is the far view beside it): THE GAME ITSELF (`/`, the test pilot, the
 *    chase view, no HUD) on qa-drogues (the capsule under its drogues 7 km over the recovery zone, the sun low at dawn)
 *    and on qa-entry-day (the capsule before its entry, by day; the game has no sun switch: this is its splash under a
 *    high sun), down to the water; the game's own picture stops hold the flight at +0.2, +0.5, +0.83, +1, +3 and +10 s
 *    after the active vessel's 'splash' (simulation time), the chase rig's framing checked to be the default, the
 *    picture taken, the impact logged with the sun's height, and the white-card measure at each (the effects stay
 *    drawn in the game: a pixel of water behind the crown's spray reads the spray too - the far view's measure, with
 *    the effects off, is the clean one).
 *
 * SPLASHDOWN_TERMS=1 (round terrain-sea 6): at +0.83 and +1 s (and in the game also at +3 s) the held frame is drawn
 * again with each term of the foam's coverage ALONE and each term OFF (foamTerms.ts: the ocean's profile switches), the
 * effects switched off where the page can (the integration lab), into <dir>/terms/<arm>-<moment>-<config>.png: which
 * term draws what, on one commit's pages.
 *
 * Pictures: out/screens/ocean/splashdown/<SPLASHDOWN_TAG, else AT_COMMIT, else 'head'>/; measures as `[splashdown]`
 * lines and measure-<arm>.json there.
 *   SPLASHDOWN=lab,sunset,noon node tools/dev/heavy.mjs --class=gpu -- \
 *     npx playwright test tests/browser/ocean/splashdown.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test, waitIdle } from '../harness';
import { IMPACT_TERMS, termConfigs, type FoamTerm } from './foamTerms';

const arms = (process.env.SPLASHDOWN ?? '').split(',').filter(Boolean);
const TAG = process.env.SPLASHDOWN_TAG ?? process.env.AT_COMMIT ?? 'head';
const DIR = `ocean/splashdown/${TAG}`;
const SCENARIO = 'qa-drogues';
/** The noon sun at the capsule: azimuth, elevation (deg) - the crown spec's. */
const NOON: [number, number] = [170, 58];
const STRIP = Array.from({ length: 12 }, (_, i) => (i + 1) / 12);
const MEASURED = [0.2, 0.5, 0.8, 1, 3, 6];
const TIMES = [...new Set([...STRIP, ...MEASURED, 10].map((t) => Number(t.toFixed(4))))].sort((a, b) => a - b);
/** The game's chase camera: the moments after the splash its picture stops hold (simulation seconds). */
const CHASE_TIMES = [0.2, 0.5, 0.8333, 1, 3, 10];
const CHASE: Record<string, string> = { 'chase-low': 'qa-drogues', 'chase-day': 'qa-entry-day' };
/** SPLASHDOWN_TERMS=1: the moments whose held frame is drawn again term by term (the far view; the game adds +3 s). */
const TERMS = process.env.SPLASHDOWN_TERMS === '1';
const TERM_TIMES = [0.8333, 1];

test.skip(arms.length === 0, 'set SPLASHDOWN=lab,sunset,noon');

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const label = (t: number): string => `${t.toFixed(3)}s`;

/**
 * The held frame drawn again with each foam term alone and each term off (foamTerms.ts), the effects off where the page
 * can switch them (the integration lab); the mask back to 0 and the effects on after.
 */
async function flyTerms(page: Page, name: string, terms: readonly FoamTerm[]): Promise<void> {
  // (The exposure held at the picture's, every configuration drawn frame-exact: a frame-exact capture needs the
  // deterministic mode. Without the held exposure the meter re-exposes a frame whose white went with a term.)
  const vfxOff = await page.evaluate(() => {
    const w = window as Loose;
    const r = w.__lab?.renderer ?? w.__core.renderer;
    r.setExposureOverride(r.exposureInfo().ev100);
    w.__test.setDeterministic(true);
    // (The ocean's histories KEPT through the frame-exact captures: its reset drops the impacts it has seen - the
    // first terms run, job t2, drew every configuration after the first capture with no impact at all.)
    (w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features.ocean).debug.setTemporalReset(false);
    if (!w.__integration) return false;
    w.__integration.setEnabled('vfx', false);
    return true;
  });
  for (const c of termConfigs(terms)) {
    await page.evaluate((m) => {
      const w = window as Loose;
      (w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features?.ocean).debug.setProfileSkip(m);
    }, c.mask);
    await renderHeld(page, `terms ${c.tag}`);
    await saveScreenshot(page, `${DIR}/terms`, `${name}-${c.tag}`);
  }
  await page.evaluate(() => {
    const w = window as Loose;
    const o = w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features?.ocean;
    o.debug.setProfileSkip(0);
    o.debug.setTemporalReset(true);
    w.__integration?.setEnabled('vfx', true);
    w.__test.setDeterministic(false);
    (w.__lab?.renderer ?? w.__core.renderer).setExposureOverride(null);
  });
  console.log(`[splashdown] ${TAG} terms ${name}: ${termConfigs(terms).length} configurations${vfxOff ? ', the effects off' : ', the effects drawn (the game)'}: ${DIR}/terms/${name}-*.png`);
}

/** A frame-exact capture of the held frame (the temporal sequences restarted: no history of the switch before). */
async function renderHeld(page: Page, what: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    const held = await page.evaluate(() => window.__test!.renderExact!(16));
    if (held.idle) return;
    if (attempt >= 4) throw new Error(`renderHeld: streaming did not stay idle (${what})`);
  }
}

/** Fly the capsule down as the mission pilot does until the predicate holds (the crown spec's). */
async function descend(page: Page, until: string, timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  await page.evaluate(() => {
    const w = window as Loose;
    w.__test.setPaused(false);
    w.__test.commands.setWarpLevel(3);
  });
  for (;;) {
    const s = await page.evaluate((cond) => {
      const w = window as Loose;
      const snap = w.__test.state();
      const r = snap.readouts;
      const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
      if (!w.__sdMains && r.altitudeAsl < 3200 && r.speedSurface < 90 && r.chuteEnvelope === 'safe' && !snap.staging.lockout) {
        w.__sdMains = true;
        w.__test.commands.stage();
      }
      if (w.__sdMains) {
        if (r.rcsEnabled) w.__test.commands.setRcsEnabled(false);
        if (r.sasEnabled) w.__test.commands.setSasEnabled(false);
      }
      if (snap.warp.index < 3 && !snap.warp.limitedBy) w.__test.commands.setWarpLevel(3);
      // eslint-disable-next-line no-new-func
      const done = new Function('snap', 'r', 'v', `return (${cond});`)(snap, r, v) as boolean;
      return { done, alt: r.altitudeAsl as number, radar: r.altitudeRadar as number, speed: r.speedSurface as number };
    }, until);
    if (s.done) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`descend: "${until}" not reached in ${timeoutMs / 1000} s (${JSON.stringify(s)})`);
    await page.waitForTimeout(100);
  }
}

/** The capsule's sub-point, the sea under it (`alt`, over the body's radius) and the scenario's sun there (deg). */
async function capsulePlace(page: Page): Promise<{ bodyId: string; latDeg: number; lonDeg: number; alt: number; sunAz: number; sunEl: number }> {
  return page.evaluate(() => {
    const w = window as Loose;
    const snap = w.__test.state();
    const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
    const b = snap.bodies.find((x: Loose) => x.id === v.bodyId);
    const sub = (a: Loose, c: Loose): number[] => [a.x - c.x, a.y - c.y, a.z - c.z];
    const len = (a: number[]): number => Math.hypot(a[0]!, a[1]!, a[2]!);
    const dot = (a: number[], c: number[]): number => a[0]! * c[0]! + a[1]! * c[1]! + a[2]! * c[2]!;
    const cross = (a: number[], c: number[]): number[] => [a[1]! * c[2]! - a[2]! * c[1]!, a[2]! * c[0]! - a[0]! * c[2]!, a[0]! * c[1]! - a[1]! * c[0]!];
    const norm = (a: number[]): number[] => {
      const l = len(a);
      return [a[0]! / l, a[1]! / l, a[2]! / l];
    };
    const q = b.qFixedToRoot;
    const rot = (p: number[]): number[] => {
      const u = [q.x, q.y, q.z];
      const t = cross(u, p).map((x) => 2 * x);
      const ut = cross(u, t);
      return [p[0]! + q.w * t[0]! + ut[0]!, p[1]! + q.w * t[1]! + ut[1]!, p[2]! + q.w * t[2]! + ut[2]!];
    };
    const rel = sub(v.rRoot, b.rRoot);
    const up = norm(rel);
    const pole = rot([0, 0, 1]);
    const east = norm(cross(pole, up));
    const north = cross(up, east);
    const sun = norm([b.sunDir.x, b.sunDir.y, b.sunDir.z]);
    const sunAz = (Math.atan2(dot(sun, east), dot(sun, north)) * 180) / Math.PI;
    const sunEl = (Math.asin(Math.max(-1, Math.min(1, dot(sun, up)))) * 180) / Math.PI;
    const radius = w.__integration?.app.defs?.bodies?.[v.bodyId]?.radius ?? 6371000;
    return { bodyId: v.bodyId, latDeg: (snap.readouts.latitude * 180) / Math.PI, lonDeg: (snap.readouts.longitude * 180) / Math.PI, alt: len(rel) - snap.readouts.altitudeRadar - radius, sunAz, sunEl };
  });
}

/** A point `d` m from (lat, lon) towards azimuth `az` (deg), `h` m over `alt`. */
function offset(p: { bodyId: string; latDeg: number; lonDeg: number; alt: number }, az: number, d: number, h: number, radius = 6371000): { bodyId: string; latDeg: number; lonDeg: number; alt: number } {
  const a = (az * Math.PI) / 180;
  const dLat = ((d * Math.cos(a)) / radius) * (180 / Math.PI);
  const dLon = ((d * Math.sin(a)) / (radius * Math.cos((p.latDeg * Math.PI) / 180))) * (180 / Math.PI);
  return { bodyId: p.bodyId, latDeg: p.latDeg + dLat, lonDeg: p.lonDeg + dLon, alt: p.alt + h };
}

/**
 * THE IMPACT's WATER AGAINST THE LIT WHITE CARD OF THE SAME FRAME. The held frame is rendered again at the picture's
 * exposure, frame-exact, with the effects switched off (their crown stands in front of the water: it is the effects'
 * and measured by their spec) and the ocean's histories kept (its impacts with them), in four views read back from the
 * HDR target: the picture, the ocean's whiteCard (a white Lambertian card square to the sun under each water pixel's
 * air, cloud and sky), foamRadiance (the pixel wholly covered by its foam) and impact (the impact's foam density, the
 * rebound's height over the hull radius, the aerated water). Over the IMPACT's FOAM (density over 0.02): the foam
 * layer's own luminance over the card (layer) and the whole pixel's (pixel). Over the REBOUND (its height over 5 % of
 * the hull radius): the pixel over the card, and its mean against the open sea's (the water no impact reaches) - the
 * rebound is water: near the sea's own, never a white over the card. null on pages without the impact view.
 */
interface ImpactMeasure {
  t: number;
  waterPx: number;
  foamPx: number;
  foamDensityMean: number;
  layerMax: number;
  layerP999: number;
  layerMean: number;
  pixelMax: number;
  pixelP999: number;
  pixelMean: number;
  /** Share of the impact's foam pixels whose whole pixel is over the card. */
  pixelOverCard: number;
  domePx: number;
  domePixelP50: number;
  domePixelP99: number;
  domePixelMax: number;
  domePixelMean: number;
  domeOverCard: number;
  seaPx: number;
  seaPixelMean: number;
  seaPixelP99: number;
}

async function impactMeasure(page: Page, t: number): Promise<ImpactMeasure | null> {
  // (The integration lab's handles, or the game's under coredebug=1: its features by id and the core's renderer.)
  const has = await page.evaluate(() => {
    const w = window as Loose;
    const o = w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features?.ocean;
    return typeof o?.debug?.state === 'function' && Array.isArray(o.debug.state().impacts) && Boolean(w.__lab?.renderer ?? w.__core?.renderer);
  });
  if (!has) return null;
  const ev = await page.evaluate(() => {
    const w = window as Loose;
    const r = w.__lab?.renderer ?? w.__core.renderer;
    const e = r.exposureInfo().ev100;
    r.setExposureOverride(e);
    w.__integration?.setEnabled('vfx', false);
    (w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features.ocean).debug.setTemporalReset(false);
    w.__test.setDeterministic(true);
    return e as number;
  });
  for (const view of ['none', 'whiteCard', 'foamRadiance', 'impact']) {
    await page.evaluate((v) => {
      const w = window as Loose;
      (w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features.ocean).debug.setDebugView(v);
    }, view);
    for (let attempt = 1; ; attempt++) {
      await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
      const held = await page.evaluate(() => window.__test!.renderExact!(32));
      if (held.idle) break;
      if (attempt >= 4) throw new Error(`impactMeasure: streaming did not stay idle for the ${view} view`);
    }
    await page.evaluate(async (v) => {
      const w = window as Loose;
      (w.__sdGrab ??= {})[v] = (await (w.__lab?.renderer ?? w.__core.renderer).readHdrPixels('hdr')).data;
    }, view);
  }
  await page.evaluate(() => {
    const w = window as Loose;
    const o = w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features.ocean;
    o.debug.setDebugView('none');
    w.__test.setDeterministic(false);
    o.debug.setTemporalReset(true);
    w.__integration?.setEnabled('vfx', true);
    (w.__lab?.renderer ?? w.__core.renderer).setExposureOverride(null);
  });
  const m = await page.evaluate(() => {
    const w = window as Loose;
    const g = w.__sdGrab as Record<string, ArrayLike<number>>;
    delete w.__sdGrab;
    const P = g['none']!;
    const C = g['whiteCard']!;
    const F = g['foamRadiance']!;
    const I = g['impact']!;
    const Y = (d: ArrayLike<number>, i: number): number => 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
    let waterPx = 0;
    let densSum = 0;
    const layer: number[] = [];
    const pixel: number[] = [];
    const dome: number[] = [];
    const sea: number[] = [];
    for (let i = 0; i < P.length; i += 4) {
      if (P[i] === I[i] && P[i + 1] === I[i + 1] && P[i + 2] === I[i + 2]) continue;
      waterPx++;
      const card = Y(C, i);
      if (!(card > 0)) continue;
      const dens = I[i]! / 0.6;
      const h = I[i + 1]! / 0.6;
      const aer = I[i + 2]! / 0.6;
      const px = Y(P, i) / card;
      if (dens > 0.02) {
        densSum += dens;
        layer.push(Y(F, i) / card);
        pixel.push(px);
      }
      if (h > 0.05) dome.push(px);
      if (dens <= 0.001 && h <= 0.001 && aer <= 0.001) sea.push(px);
    }
    const sorted = (v: number[]): number[] => [...v].sort((a, b) => a - b);
    const q = (s: number[], p: number): number => (s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(p * s.length))]!);
    const mean = (v: number[]): number => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);
    const L = sorted(layer);
    const X = sorted(pixel);
    const D = sorted(dome);
    const S = sorted(sea);
    return {
      waterPx,
      foamPx: L.length,
      foamDensityMean: L.length ? densSum / L.length : 0,
      layerMax: q(L, 1),
      layerP999: q(L, 0.999),
      layerMean: mean(L),
      pixelMax: q(X, 1),
      pixelP999: q(X, 0.999),
      pixelMean: mean(X),
      pixelOverCard: X.length ? X.filter((x) => x > 1.001).length / X.length : 0,
      domePx: D.length,
      domePixelP50: q(D, 0.5),
      domePixelP99: q(D, 0.99),
      domePixelMax: q(D, 1),
      domePixelMean: mean(D),
      domeOverCard: D.length ? D.filter((x) => x > 1.001).length / D.length : 0,
      seaPx: S.length,
      seaPixelMean: mean(S),
      seaPixelP99: q(S, 0.99),
    };
  });
  if (m.waterPx === 0) throw new Error(`impactMeasure: no water pixel told apart by the impact view (ev100 ${ev})`);
  return { t, ...m };
}

/** What the water answers now, and where the capsule stands. */
async function logState(page: Page, arm: string, t: number, ut0: number, file: string): Promise<void> {
  const s = await page.evaluate((u) => {
    const w = window as Loose;
    const snap = w.__test.state();
    const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
    const o = w.__integration?.handles['ocean.createOceanFeature'] ?? w.__features.ocean;
    return {
      age: snap.ut - u,
      radar: snap.readouts.altitudeRadar as number,
      vs: snap.readouts.verticalSpeed ?? null,
      situation: v.situation as string,
      submersion: v.contact?.waterSubmersion ?? null,
      boundingRadius: v.boundingRadius as number,
      impacts: o.debug.state().impacts,
    };
  }, ut0);
  const imp = (s.impacts as Loose[]).map((i) => `age ${i.ageS.toFixed(3)} s, hull radius ${i.hullRadius} m, strength ${i.strength.toFixed(3)}, speed ${i.speed.toFixed(2)} m/s`).join('; ');
  console.log(`[splashdown] ${TAG} ${arm} +${label(t)}: ${path.relative(process.cwd(), file)} (${s.age.toFixed(3)} s after the splash); capsule radar ${s.radar.toFixed(2)} m, vertical ${s.vs === null ? '-' : Number(s.vs).toFixed(2)} m/s, ${s.situation}, submersion ${s.submersion === null ? '-' : Number(s.submersion).toFixed(3)}, bounding radius ${s.boundingRadius.toFixed(2)} m; impacts: ${imp || 'none'}`);
}

async function integratedArm(page: Page, arm: 'sunset' | 'noon'): Promise<void> {
  await openPage(page, `/labs/integration/?hud=0&governor=off&without=cockpit&sim=real&scenario=${SCENARIO}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => {
    (window as Loose).__lab.camera.settings.fovY = (45 * Math.PI) / 180;
  });
  await waitIdle(page, 20, 240_000);
  await descend(page, 'r.altitudeRadar < 60 && /full/.test(v.parts.flatMap((p) => p.modules.filter((m) => m.type === "parachute").map((m) => m.state)).join(","))', 9 * 60_000);
  await page.evaluate(() => {
    const w = window as Loose;
    w.__test.commands.setWarpLevel(0);
    w.__test.setPaused(true);
  });
  const at = await capsulePlace(page);
  const camAz = at.sunAz + 180 - 25;
  const cam = offset(at, camAz, 16, 4);
  await page.evaluate(
    ([c, a, sun]) => {
      const w = window as Loose;
      if (sun) w.__integration.setSun({ bodyId: a.bodyId, latDeg: a.latDeg, lonDeg: a.lonDeg, alt: 0 }, sun[0], sun[1]);
      w.__integration.watchVesselFrom(c);
    },
    [cam, at, arm === 'noon' ? NOON : null] as const,
  );
  console.log(`[splashdown] ${TAG} ${arm}: the scenario's sun at azimuth ${at.sunAz.toFixed(1)} deg, ${at.sunEl.toFixed(2)} deg up; camera 16 m towards ${camAz.toFixed(1)} deg${arm === 'noon' ? `; the sun pinned at ${NOON.join(', ')}` : ''}`);
  // On at x1 to the splash: the clock held in the frame the water first answers it (the frame the crown is first drawn).
  await page.evaluate(() => (window as Loose).__test.setPaused(false));
  await page.waitForFunction(() => ((window as Loose).__integration.handles['ocean.createOceanFeature'].debug.state().ripples ?? 0) > 0, undefined, { timeout: 120_000, polling: 'raf' });
  await page.evaluate(() => (window as Loose).__test.setPaused(true));
  const ut0 = await page.evaluate(() => {
    const w = window as Loose;
    const imp = w.__integration.handles['ocean.createOceanFeature'].debug.state().impacts as Loose[];
    return (w.__test.state().ut as number) - (imp[0]?.ageS ?? 0);
  });
  const measures: ImpactMeasure[] = [];
  for (const t of TIMES) {
    await page.evaluate(() => (window as Loose).__test.setPaused(false));
    await page.waitForFunction((u) => (window as Loose).__test.state().ut >= u, ut0 + t, { timeout: 60_000, polling: 'raf' });
    await page.evaluate(() => (window as Loose).__test.setPaused(true));
    await waitIdle(page, 8);
    const shot = await saveScreenshot(page, DIR, `${arm}-${label(t)}`);
    await logState(page, arm, t, ut0, shot.file);
    if (TERMS && TERM_TIMES.some((m) => Math.abs(m - t) < 1e-3)) {
      await flyTerms(page, `${arm}-${label(t)}`, IMPACT_TERMS);
      await waitIdle(page, 8);
    }
    if (MEASURED.some((m) => Math.abs(m - t) < 1e-6)) {
      const m = await impactMeasure(page, t);
      if (m) {
        measures.push(m);
        console.log(`[splashdown] ${TAG} ${arm} measure +${t} s: ${JSON.stringify(m)}`);
        expect.soft(m.layerMax, `${arm} +${t} s: the impact's foam never brighter than the white card`).toBeLessThanOrEqual(1.0001);
      } else console.log(`[splashdown] ${TAG} ${arm} +${t} s: no impact view on these pages: pictured only`);
      await waitIdle(page, 8);
    }
  }
  if (measures.length > 0) fs.writeFileSync(path.join(process.cwd(), 'out', 'screens', DIR, `measure-${arm}.json`), JSON.stringify(measures, null, 2));
  const errors = await page.evaluate(() => (window as Loose).__test.errors as string[]);
  expect(errors).toEqual([]);
}

/**
 * THE GAME's CHASE CAMERA (round terrain-sea 6): the game on `scenario`, flown down by its test pilot in the chase view
 * at the rig's default framing, held by the game's picture stops at CHASE_TIMES after the active vessel's splash.
 */
async function chaseArm(page: Page, arm: string): Promise<void> {
  const scenario = CHASE[arm]!;
  await openPage(page, `/?scenario=${scenario}&pilot=1&view=chase&scale=1&governor=off&mute=1&capture=0&hud=0&pilotlabel=0&coredebug=1`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate((times) => window.__app!.setPictureStops(times.map((t) => ({ id: `splash+${t}s`, trigger: { event: 'splash' as const, active: true }, seconds: t }))), CHASE_TIMES);
  const t0 = Date.now();
  const measures: ImpactMeasure[] = [];
  for (const t of CHASE_TIMES) {
    const id = `splash+${t}s`;
    await page.waitForFunction((want) => window.__app!.pictureStop()?.id === want, id, { timeout: 16 * 60_000, polling: 250 });
    await waitIdle(page, 8);
    const held = await page.evaluate(() => {
      const w = window as Loose;
      const hit = w.__app.pictureStop();
      return { age: (hit.ut - hit.triggerUt) as number, framing: w.__app.chaseFraming() as { auto: boolean; pitch: number; zoom: number; distance: number }, camera: w.__test.camera(), situation: w.__app.brief().situation as string };
    });
    expect.soft(held.framing.auto && Math.abs(held.framing.pitch) < 1e-9 && Math.abs(held.framing.zoom - 1) < 1e-9, `${arm} +${t} s: the chase rig's default framing (${JSON.stringify(held.framing)})`).toBe(true);
    const shot = await saveScreenshot(page, DIR, `${arm}-${label(t)}`);
    const at = await capsulePlace(page);
    const ut = await page.evaluate(() => (window as Loose).__app.pictureStop().triggerUt as number);
    await logState(page, arm, t, ut, shot.file);
    console.log(`[splashdown] ${TAG} ${arm} +${label(t)}: held ${held.age.toFixed(3)} s after the splash (${((Date.now() - t0) / 1000).toFixed(0)} s of wall time into the flight); the sun at azimuth ${at.sunAz.toFixed(1)} deg, ${at.sunEl.toFixed(2)} deg up; the chase rig at ${held.framing.distance.toFixed(1)} m, default framing ${held.framing.auto}`);
    // (The game's chase rig frames the capsule AND its canopies from about 120 m until the craft is 'splashed'
    // (src/camera/chaseSubject.ts): the water about the hull is near only from then on - +10 s here.)
    if (TERMS && Math.abs(t - 10) < 1e-3) {
      await flyTerms(page, `${arm}-${label(t)}`, IMPACT_TERMS);
      await waitIdle(page, 8);
    }
    const m = await impactMeasure(page, t);
    // (Logged, not asserted: the game draws the crown's spray in front of the water, whose pixels it adds to.)
    if (m) {
      measures.push(m);
      console.log(`[splashdown] ${TAG} ${arm} measure +${t} s (the effects drawn): ${JSON.stringify(m)}`);
    } else console.log(`[splashdown] ${TAG} ${arm} +${t} s: no impact view on these pages: pictured only`);
    await waitIdle(page, 8);
    await page.evaluate(() => window.__app!.resumeFromPictureStop());
  }
  if (measures.length > 0) fs.writeFileSync(path.join(process.cwd(), 'out', 'screens', DIR, `measure-${arm}.json`), JSON.stringify(measures, null, 2));
  const errors = await page.evaluate(() => window.__test!.errors);
  expect(errors).toEqual([]);
}

for (const arm of Object.keys(CHASE)) {
  test(`splashdown: the game's chase camera at its default framing, ${CHASE[arm]} (${arm})`, async ({ page }) => {
    test.skip(!arms.includes(arm), `SPLASHDOWN has no "${arm}"`);
    test.setTimeout(19 * 60_000);
    await chaseArm(page, arm);
  });
}

test('splashdown: the integrated splash at sunset (sunset)', async ({ page }) => {
  test.skip(!arms.includes('sunset'), 'SPLASHDOWN has no "sunset"');
  test.setTimeout(14 * 60_000);
  await integratedArm(page, 'sunset');
});

test('splashdown: the integrated splash at noon (noon)', async ({ page }) => {
  test.skip(!arms.includes('noon'), 'SPLASHDOWN has no "noon"');
  test.setTimeout(14 * 60_000);
  await integratedArm(page, 'noon');
});

test('splashdown: the ocean draws, its measuring views compile (check)', async ({ page }) => {
  test.skip(!arms.includes('check'), 'SPLASHDOWN has no "check"');
  test.setTimeout(4 * 60_000);
  await openPage(page, '/labs/ocean/?preset=splash');
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__ocean!.ocean!.debug.state().active && window.__test!.isIdle(), undefined, { timeout: 180_000 });
  await page.evaluate(() => window.__ocean!.world.splash(7.8));
  for (const view of ['impact', 'wall', 'whiteCard', 'none'] as const) {
    await page.evaluate((v) => window.__ocean!.ocean!.debug.setDebugView(v), view);
    await waitIdle(page, 30);
  }
  const s = await page.evaluate(() => ({ errors: window.__test!.errors, impacts: (window as Loose).__ocean.ocean.debug.state().impacts }));
  console.log(`[splashdown] check: impacts ${JSON.stringify(s.impacts)}; errors ${JSON.stringify(s.errors)}`);
  expect(s.errors).toEqual([]);
});

test("splashdown: the ocean lab's splash, beside it (lab)", async ({ page }) => {
  test.skip(!arms.includes('lab'), 'SPLASHDOWN has no "lab"');
  test.setTimeout(6 * 60_000);
  await openPage(page, '/labs/ocean/?preset=splash');
  await assertDiscreteGpu(page);
  await page.evaluate(() => document.body.classList.add('shot'));
  await page.waitForFunction(() => window.__ocean!.ocean!.debug.state().active && window.__test!.isIdle(), undefined, { timeout: 180_000 });
  const t0 = await page.evaluate(() => {
    window.__ocean!.world.splash(7.8);
    return window.__ocean!.app.snapshot().ut;
  });
  for (const t of [0.2, 0.5, 0.8, 1, 3, 6]) {
    await page.waitForFunction((at) => window.__ocean!.app.snapshot().ut >= at, t0 + t, { timeout: 120_000 });
    const shot = await saveScreenshot(page, DIR, `lab-${label(t)}`);
    const s = await page.evaluate(() => {
      const w = window as Loose;
      const snap = w.__ocean.app.snapshot();
      const v = snap.vessels.find((x: Loose) => x.id === snap.activeVesselId);
      return { ut: snap.ut as number, boundingRadius: v.boundingRadius as number, parts: (v.parts as Loose[]).length, impacts: w.__ocean.ocean.debug.state().impacts as Loose[] };
    });
    const imp = s.impacts.map((i) => `age ${i.ageS.toFixed(3)} s, hull radius ${i.hullRadius} m, strength ${i.strength.toFixed(3)}, speed ${i.speed.toFixed(2)} m/s`).join('; ');
    console.log(`[splashdown] ${TAG} lab +${label(t)}: ${path.relative(process.cwd(), shot.file)} (${(s.ut - t0).toFixed(3)} s after the splash); the float's stated radius ${s.boundingRadius} m, ${s.parts} parts; impacts: ${imp || 'none'}`);
  }
});
