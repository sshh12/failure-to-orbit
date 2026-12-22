/**
 * THE SPLASH CROWN IS TRANSLUCENT WATER: spray lit by the sky and the sun - thin sheets and droplets,
 * grey-blue where the sky lights them, warm only where a low sun shines through from behind, NEVER BRIGHTER THAN A WHITE
 * CARD IN THE SAME LIGHT (src/render/vfx/sprayLight.ts). Not an acceptance run: skipped unless VFX_CROWN names its arms
 * (comma-separated):
 *
 *  - `app`: THE MISSION'S VIEW - the game's own page on qa-drogues (the capsule under drogues 7 km over the recovery
 *    zone, eight minutes before the mission's own splashdown: the same sunset), the mains staged as the mission pilot
 *    stages them (below 3,200 m, under 90 m/s, the envelope safe), RCS and SAS off under canopy, physics warp x4; the
 *    game holds at its picture stops (the splash's event + 0.2, 1, 3 s) in the chase view with the HUD, as the mission
 *    spec takes 17-splashdown-splash-plus-*.
 *  - `sunset`, `noon`: THE MEASURE - the integration lab on the same real session; `sunset` in the scenario's own light,
 *    `noon` with the sun pinned 58 degrees up at the capsule; the camera 16 m from the capsule and 4 m over the sea, on
 *    the side away from the scenario's sun (the crown seen against it, as the mission's chase view saw it). At +1/12 s
 *    steps across the first second and at +3 s the clock is held and a picture taken (the strip: motion); at +0.2, +1
 *    and +3 s the crown is MEASURED against the lit white card of the same frame, the ocean's foamMeasure done for the
 *    spray: the feature's measuring views (VfxDebug.setSprayView: the white card, the crown's own radiance with its
 *    opacity divided out, its coverage), read from the HDR target at one exposure; over the pixels the crown covers by
 *    more than 5 %: the largest, the 99.9th percentile and the mean of radiance / card, and the share over 1. Pages
 *    without the views (before the round) are pictured, not measured.
 *
 * Pictures: out/screens/vfx/crown/<VFX_CROWN_TAG, else AT_COMMIT, else 'head'>/; measures as `[crown] ... measure` lines
 * and measure-<arm>.json there.
 *   VFX_CROWN=app,sunset,noon node tools/dev/heavy.mjs --class=gpu -- \
 *     npx playwright test tests/browser/vfx/crown.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test, waitIdle } from '../harness';

const arms = (process.env.VFX_CROWN ?? '').split(',').filter(Boolean);
const TAG = process.env.VFX_CROWN_TAG ?? process.env.AT_COMMIT ?? 'head';
const DIR = `vfx/crown/${TAG}`;
const SCENARIO = 'qa-drogues';
/** The noon sun at the capsule: azimuth, elevation (deg). */
const NOON: [number, number] = [170, 58];
/** The strip: the first second in twelfths, the measured moments, and +3 s. */
const STRIP = Array.from({ length: 12 }, (_, i) => (i + 1) / 12);
const MEASURED = [0.2, 1, 3];
const TIMES = [...new Set([...STRIP, ...MEASURED].map((t) => Number(t.toFixed(4))))].sort((a, b) => a - b);

test.skip(arms.length === 0, 'set VFX_CROWN=app,sunset,noon');

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const label = (t: number): string => `${t.toFixed(3)}s`;

/** Fly the capsule down as the mission pilot does until the predicate holds (polled by animation frame). */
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
      const chutes = v.parts.flatMap((p: Loose) => p.modules.filter((m: Loose) => m.type === 'parachute').map((m: Loose) => m.state)).join(',');
      // The mains as the pilot stages them (once: the scenario's drogues are out, the next stage is the mains); under
      // canopy the capsule hangs as it will.
      if (!w.__crownMains && r.altitudeAsl < 3200 && r.speedSurface < 90 && r.chuteEnvelope === 'safe' && !snap.staging.lockout) {
        w.__crownMains = true;
        w.__test.commands.stage();
      }
      if (w.__crownMains) {
        if (r.rcsEnabled) w.__test.commands.setRcsEnabled(false);
        if (r.sasEnabled) w.__test.commands.setSasEnabled(false);
      }
      if (snap.warp.index < 3 && !snap.warp.limitedBy) w.__test.commands.setWarpLevel(3);
      // eslint-disable-next-line no-new-func
      const done = new Function('snap', 'r', 'v', `return (${cond});`)(snap, r, v) as boolean;
      return { done, alt: r.altitudeAsl as number, radar: r.altitudeRadar as number, speed: r.speedSurface as number, chutes, situation: v.situation as string, warp: snap.warp.factor as number };
    }, until);
    if (s.done) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`descend: "${until}" not reached in ${timeoutMs / 1000} s (${JSON.stringify(s)})`);
    await page.waitForTimeout(100);
  }
}

// ------------------------------------------------------------------------------------------------- the app

test("crown: the mission's view in the game's own page (app)", async ({ page }) => {
  test.skip(!arms.includes('app'), 'VFX_CROWN has no "app"');
  test.setTimeout(12 * 60_000);
  await openPage(page, `/?scenario=${SCENARIO}&governor=off&mute=1&capturepill=0`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await waitIdle(page, 20, 240_000);
  await page.evaluate((times) => {
    (window as Loose).__app.setPictureStops(times.map((t) => ({ id: `splash+${t}s`, trigger: { event: 'splash', active: true }, seconds: t })));
  }, MEASURED);
  // Down to the last metres under the mains, then on until each stop holds the game.
  await descend(page, 'r.altitudeRadar < 40', 9 * 60_000);
  for (const t of MEASURED) {
    await page.waitForFunction(() => (window as Loose).__app.pictureStop() !== null, undefined, { timeout: 120_000, polling: 100 });
    const hit = await page.evaluate(() => (window as Loose).__app.pictureStop());
    await waitIdle(page, 8);
    const shot = await saveScreenshot(page, DIR, `app-splash-plus-${t}s-chase`);
    console.log(`[crown] ${TAG} app ${hit.id}: ${path.relative(process.cwd(), shot.file)} at ${(hit.ut - hit.triggerUt).toFixed(3)} s after the splash; mean ${shot.stats.meanLuma.toFixed(1)}`);
    await page.evaluate(() => (window as Loose).__app.resumeFromPictureStop());
  }
  const errors = await page.evaluate(() => (window as Loose).__test.errors as string[]);
  expect(errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------- the lab, measured

interface CrownMeasure {
  t: number;
  crownPx: number;
  covMean: number;
  /** Of the crown's luminance over the white card's: largest, 99.9th percentile, mean; the share of pixels over 1. */
  max: number;
  p999: number;
  mean: number;
  overCard: number;
  /** The white card's luminance, pre-exposed (the same at every pixel: one card square to the sun in this light). */
  card: number;
}

/** The ratio view's mark (src/render/vfx/sprayLight.ts SPRAY_RATIO_MARK). */
const RATIO_MARK = 1234;

/**
 * The crown against the white card, in ONE frame (the clock held): the feature's 'ratio' view - red = the crown's own
 * luminance over the card's, green = its coverage, blue = the mark that tells a crown pixel from the scene. (Views taken
 * in separate frames do not line up at the crown's edges: the resolve's jitter moves them by a fraction of a pixel and
 * puts the scene's glitter under the crown in one of them.) The card's own level from the 'whiteCard' view.
 */
async function crownMeasure(page: Page, t: number): Promise<CrownMeasure | null> {
  const has = await page.evaluate(() => typeof (window as Loose).__integration.handles['vfx.createVfxFeature']?.debug?.setSprayView === 'function');
  if (!has) return null;
  for (const view of ['ratio', 'whiteCard']) {
    await page.evaluate((v) => (window as Loose).__integration.handles['vfx.createVfxFeature'].debug.setSprayView(v), view);
    await waitIdle(page, 6);
    await page.evaluate(async (v) => {
      const w = window as Loose;
      (w.__crownGrab ??= {})[v] = (await w.__lab.renderer.readHdrPixels('hdr')).data;
    }, view);
  }
  await page.evaluate(() => (window as Loose).__integration.handles['vfx.createVfxFeature'].debug.setSprayView('none'));
  await waitIdle(page, 6);
  const m = await page.evaluate((mark) => {
    const w = window as Loose;
    const g = w.__crownGrab as Record<string, ArrayLike<number>>;
    delete w.__crownGrab;
    const A = g['ratio']!;
    const C = g['whiteCard']!;
    const ratios: number[] = [];
    let cov = 0;
    const cards = new Map<number, number>();
    for (let i = 0; i < A.length; i += 4) {
      if (Math.abs(A[i + 2]! - mark) > 0.5) continue;
      const c = A[i + 1]!;
      if (!(c > 0.05)) continue;
      ratios.push(A[i]!);
      cov += c;
      const k = 0.2126 * C[i]! + 0.7152 * C[i + 1]! + 0.0722 * C[i + 2]!;
      cards.set(k, (cards.get(k) ?? 0) + 1);
    }
    const n = ratios.length;
    const sorted = [...ratios].sort((a, b) => a - b);
    const q = (p: number): number => (n === 0 ? 0 : sorted[Math.min(n - 1, Math.floor(p * n))]!);
    const card = [...cards.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
    return { crownPx: n, covMean: n ? cov / n : 0, max: q(1), p999: q(0.999), mean: n ? ratios.reduce((s, r) => s + r, 0) / n : 0, overCard: n ? ratios.filter((r) => r > 1.001).length / n : 0, card };
  }, RATIO_MARK);
  return { t, ...m };
}

/** The capsule's place (its sub-point, `alt` = the sea under it over the body's radius) and the scenario's sun's azimuth and elevation there (deg). */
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
    // The body's pole in ROOT axes: its fixed +Z rotated by qFixedToRoot (x, y, z, w).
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
    const radius = w.__integration.app.defs?.bodies?.[v.bodyId]?.radius ?? 6371000;
    // (The sea under the capsule: its distance from the body's centre less its radar altitude, over the body's radius.)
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

async function labArm(page: Page, arm: 'sunset' | 'noon'): Promise<void> {
  await openPage(page, `/labs/integration/?hud=0&governor=off&without=cockpit&sim=real&scenario=${SCENARIO}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => {
    (window as Loose).__lab.camera.settings.fovY = (45 * Math.PI) / 180;
  });
  await waitIdle(page, 20, 240_000);
  await descend(page, 'r.altitudeRadar < 60 && /full/.test(v.parts.flatMap((p) => p.modules.filter((m) => m.type === "parachute").map((m) => m.state)).join(","))', 9 * 60_000);
  // Held at 60 m: the camera on the side away from the scenario's sun, the arm's light.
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
  console.log(`[crown] ${TAG} ${arm}: the scenario's sun at azimuth ${at.sunAz.toFixed(1)} deg, ${at.sunEl.toFixed(2)} deg up; camera 16 m towards ${camAz.toFixed(1)} deg${arm === 'noon' ? `; the sun pinned at ${NOON.join(', ')}` : ''}`);
  // On at x1 to the splash: the clock held in the frame the crown is first drawn.
  await page.evaluate(() => (window as Loose).__test.setPaused(false));
  await page.waitForFunction(() => ((window as Loose).__integration.handles['vfx.createVfxFeature'].debug.stats().crowns ?? 0) > 0, undefined, { timeout: 120_000, polling: 'raf' });
  await page.evaluate(() => (window as Loose).__test.setPaused(true));
  const ut0 = await page.evaluate(() => (window as Loose).__test.state().ut as number);
  const measures: CrownMeasure[] = [];
  for (const t of TIMES) {
    await page.evaluate(() => (window as Loose).__test.setPaused(false));
    await page.waitForFunction((u) => (window as Loose).__test.state().ut >= u, ut0 + t, { timeout: 60_000, polling: 'raf' });
    await page.evaluate(() => (window as Loose).__test.setPaused(true));
    await waitIdle(page, 8);
    const age = await page.evaluate((u) => (window as Loose).__test.state().ut - u, ut0);
    const shot = await saveScreenshot(page, DIR, `${arm}-${label(t)}`);
    const st = await page.evaluate(() => (window as Loose).__integration.handles['vfx.createVfxFeature'].debug.stats());
    console.log(`[crown] ${TAG} ${arm} +${label(t)}: ${path.relative(process.cwd(), shot.file)} (${age.toFixed(3)} s after the first frame of the crown); crowns ${st.crowns} particles ${st.particles}; mean ${shot.stats.meanLuma.toFixed(1)}`);
    if (MEASURED.some((m) => Math.abs(m - t) < 1e-6)) {
      const m = await crownMeasure(page, t);
      if (m) {
        measures.push(m);
        console.log(`[crown] ${TAG} ${arm} measure +${t} s: ${m.crownPx} px of crown (mean coverage ${m.covMean.toFixed(3)}); radiance / white card max ${m.max.toFixed(3)}, p99.9 ${m.p999.toFixed(3)}, mean ${m.mean.toFixed(3)}; over the card ${(100 * m.overCard).toFixed(3)} %; the card ${m.card.toFixed(3)} pre-exposed`);
        expect.soft(m.max, `${arm} +${t} s: the crown never brighter than the white card`).toBeLessThanOrEqual(1.0001);
      } else console.log(`[crown] ${TAG} ${arm} +${t} s: no measuring views on these pages (before the round): pictured only`);
    }
  }
  if (measures.length > 0) fs.writeFileSync(path.join(process.cwd(), 'out', 'screens', DIR, `measure-${arm}.json`), JSON.stringify(measures, null, 2));
  const errors = await page.evaluate(() => (window as Loose).__test.errors as string[]);
  expect(errors).toEqual([]);
}

test('crown: the sunset splash, pictured and measured (sunset)', async ({ page }) => {
  test.skip(!arms.includes('sunset'), 'VFX_CROWN has no "sunset"');
  test.setTimeout(12 * 60_000);
  await labArm(page, 'sunset');
});

test('crown: the noon splash, pictured and measured (noon)', async ({ page }) => {
  test.skip(!arms.includes('noon'), 'VFX_CROWN has no "noon"');
  test.setTimeout(12 * 60_000);
  await labArm(page, 'noon');
});
