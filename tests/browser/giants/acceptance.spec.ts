/**
 * planet-render round 3: THE ACCEPTANCE SPEC (the lead's request planet-render-1, "how a line is held"). Review 1's
 * capture cases (out/scratch/planet-render-review-1/spec/review.spec.ts) and measures (its tools/, ported in
 * acceptance/measure.ts) as one case per acceptance line, with the lines of the review as the lead's rulings restate
 * them; the photographs' numbers in acceptance/references.ts. Every line is a soft expectation: a run measures them
 * all and is red where any is not met. Flown first on the pages of round 2's end (each line red with the review's own
 * figure), then on round 3's.
 *
 *   R4_TAG=<name> node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/giants/acceptance.spec.ts --project=functional [-g <case>]
 *
 * Pictures and measures: out/screens/planet-render/r4/<R4_TAG>/ (measures.json, one key a case; round 3's runs are
 * under r3/). The pictures are the page's screenshots at 1280 x 720 (sRGB, as the reviewer measured them); the HDR
 * reads are I/F (pi L / E).
 *
 * ROUND 4 (the lead's request planet-render-2): every line of its two rulings is a case here or restates one - ruling 1
 * (the ceiling, the light, the contrast ordered red / green / blue, the zones' and the belts' hues, the crescent; the
 * same for Saturn's globe, Uranus and Neptune) in "R1 jupiter", F12, F9, F4, F7; ruling 2 (the deck close up is
 * weather) in "R2 ..." and the F1 cases it keeps. The lines that are a function's, not a picture's (the flow is
 * divergence-free; its strength by the wind's shear), are unit tests (tests/unit/giants/weather.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';
import type { GiantView } from '../../../labs/giants/main';
import * as M from './acceptance/measure';
import { PIA02873_EQUATOR, PIA04866_BELT_ZONE_OKLAB, PIA04866_MERIDIAN, SALO_FRENCH_2010 } from './acceptance/references';

// (Round 5: the runs under out/screens/planet-render/r5/<R_TAG>/; R_ROUND=r4 with R4_TAG reaches round 4's.)
const TAG = process.env['R_TAG'] ?? process.env['R4_TAG'] ?? 'run';
const DIR = path.resolve('out/screens/planet-render', process.env['R_ROUND'] ?? 'r5', TAG);
const MEASURES = path.join(DIR, 'measures.json');

function record(key: string, value: unknown): void {
  fs.mkdirSync(DIR, { recursive: true });
  const all = fs.existsSync(MEASURES) ? (JSON.parse(fs.readFileSync(MEASURES, 'utf8')) as Record<string, unknown>) : {};
  all[key] = value;
  fs.writeFileSync(MEASURES, JSON.stringify(all, null, 1));
}

async function open(page: Page, giant: string, extra = ''): Promise<void> {
  await openPage(page, `/labs/giants/?giant=${giant}&paused=1&hud=0${extra}`);
  await assertDiscreteGpu(page);
  await page.evaluate(() => window.__test!.setDeterministic(true));
}

/** Review 1's settle: the meter at rest (EV within 0.004 over 24 frames, at most `max` rounds), then idle. */
async function settle(page: Page, max = 14): Promise<{ ev100: number; targetEv100: number }> {
  await page.waitForFunction(() => window.__test !== undefined && window.__test.isIdle(), undefined, { timeout: 180_000 });
  let prev = NaN;
  for (let i = 0; i < max; i++) {
    await page.evaluate(() => window.__test!.waitFrames(24));
    const ev = await page.evaluate(() => window.__giants!.app.renderer.exposureInfo().ev100);
    if (Math.abs(ev - prev) < 0.004) break;
    prev = ev;
  }
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
  await page.evaluate(() => window.__test!.waitFrames(4));
  return page.evaluate(() => {
    const e = window.__giants!.app.renderer.exposureInfo();
    return { ev100: e.ev100, targetEv100: e.targetEv100 };
  });
}

async function save(page: Page, name: string): Promise<M.Picture> {
  fs.mkdirSync(DIR, { recursive: true });
  const png = await page.screenshot();
  fs.writeFileSync(path.join(DIR, `${name}.png`), png);
  return M.decodePng(png);
}

async function shot(page: Page, name: string, view: GiantView): Promise<{ pic: M.Picture; ev: number }> {
  await page.evaluate((v) => window.__giants!.view(v), view);
  const e = await settle(page);
  return { pic: await save(page, name), ev: e.ev100 };
}

/** The deck's disc in the screenshot's pixels from the lab's outline of the ellipsoid (exact; the rings are not in it). */
function discOf(page: Page): Promise<M.Disc> {
  return page.evaluate(() => {
    const lab = window.__giants!;
    const [w] = lab.app.renderer.frameContext!.renderSize;
    const k = window.innerWidth / w;
    const pts = lab.outline(256);
    const xs = pts.map((p) => p.x * k);
    const ys = pts.map((p) => p.y * k);
    return { cx: (Math.min(...xs) + Math.max(...xs)) / 2, cy: (Math.min(...ys) + Math.max(...ys)) / 2, rx: (Math.max(...xs) - Math.min(...xs)) / 2, ry: (Math.max(...ys) - Math.min(...ys)) / 2 };
  });
}

/** Review 1's D-key scan: the central meridian's rows of I/F from the HDR target (|x| < 0.25 R, the whole height). */
function meridianIF(page: Page): Promise<[number, number, number][]> {
  return page.evaluate(async () => {
    const lab = window.__giants!;
    const f = lab.app.renderer.frameContext!;
    const [w, h] = f.renderSize;
    const pts = lab.outline(128);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const rx = (Math.max(...xs) - Math.min(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const ry = (Math.max(...ys) - Math.min(...ys)) / 2;
    const x0 = Math.max(0, Math.round(cx - 0.25 * rx));
    const x1 = Math.min(w, Math.round(cx + 0.25 * rx));
    const y0 = Math.max(0, Math.round(cy - 0.6 * ry));
    const y1 = Math.min(h, Math.round(cy + 0.6 * ry));
    const lum = await lab.readLuminance({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    const e = f.sun.color.map((c: number) => c * f.sun.illuminance);
    const rows: [number, number, number][] = [];
    for (let y = 0; y < lum.height; y++) {
      const s = [0, 0, 0];
      for (let x = 0; x < lum.width; x++) for (let c = 0; c < 3; c++) s[c]! += lum.data[(y * lum.width + x) * 4 + c]!;
      rows.push([(Math.PI * s[0]!) / lum.width / e[0]!, (Math.PI * s[1]!) / lum.width / e[1]!, (Math.PI * s[2]!) / lum.width / e[2]!]);
    }
    return rows;
  });
}

/** The Sun's elevation over the lab giant's equatorial plane (deg; placeCraft(null) takes no hull away that is not there and says it). */
const sunElevation = (page: Page): Promise<number> => page.evaluate(() => window.__giants!.placeCraft(null));

const NEAR: [string, GiantView][] = [
  ['r125', { radii: 1.25, phaseDeg: 30, fovDeg: 50 }],
  ['r110', { radii: 1.1, phaseDeg: 30, fovDeg: 50 }],
  ['nadir-3000km', { altitude: 3.0e6, phaseDeg: 30, fovDeg: 50 }],
  ['nadir-1000km', { altitude: 1.0e6, phaseDeg: 30, fovDeg: 50 }],
  ['nadir-0300km', { altitude: 3.0e5, phaseDeg: 30, fovDeg: 50 }],
];

// ---------------------------------------------------------------------------------------------------------------
// FINDING 1 (item 1): close to a giant the frame is empty.
// ---------------------------------------------------------------------------------------------------------------
for (const [giant, line] of [['jupiter', 3], ['saturn', 1.2]] as const) {
  test(`F1 ${giant}: fine contrast at least ${line} % at 1.25 and 1.1 radii and 3,000 / 1,000 / 300 km over the deck`, async ({ page, pageLog }) => {
    test.setTimeout(600_000);
    await open(page, giant, '&stars=0');
    const out: Record<string, unknown> = {};
    for (const [name, view] of NEAR) {
      const s = await shot(page, `F1-${giant}-${name}`, view);
      const fc = M.fineContrast(s.pic);
      out[name] = { fineContrast: fc, ev: s.ev };
      // (Round 4: the lead's word restates the lines below 17,900 km by the sun's height - below.)
      if (name === 'r125' || giant === 'saturn') expect.soft(fc?.percent ?? 0, `${giant} ${name}: fine contrast (per cent)`).toBeGreaterThanOrEqual(line);
    }
    // THE LEAD's WORD ON ROUND 4 (the deck has relief): at 7,150 / 3,000 / 1,000 / 300 km the fine contrast with the
    // sun 30 degrees up (phase 60 at the nadir) at least 3 % (Saturn 1.2 %), and with the sun overhead (phase 0) at least
    // 1.5 % (Jupiter).
    for (const [sun, phaseDeg, lineAt] of [['sun30', 60, line], ['sun90', 0, giant === 'jupiter' ? 1.5 : 0]] as const) {
      for (const [name, view] of NEAR.slice(1)) {
        const s = await shot(page, `F1-${giant}-${name}-${sun}`, { ...view, phaseDeg });
        const fc = M.fineContrast(s.pic);
        out[`${name}-${sun}`] = { fineContrast: fc, ev: s.ev };
        if (lineAt > 0) expect.soft(fc?.percent ?? 0, `${giant} ${name}, ${sun === 'sun30' ? 'the sun 30 deg up' : 'the sun overhead'}: fine contrast (per cent)`).toBeGreaterThanOrEqual(lineAt);
      }
    }
    record(`F1-${giant}`, out);
    await expectNoErrors(page, pageLog);
  });
}

for (const giant of ['uranus', 'neptune']) {
  test(`F1 ${giant}: no streak and no texel at 1.25 and 1.1 radii and 3,000 / 1,000 / 300 km over the deck`, async ({ page, pageLog }) => {
    test.setTimeout(600_000);
    await open(page, giant, '&stars=0');
    const out: Record<string, unknown> = {};
    for (const [name, view] of NEAR) {
      const s = await shot(page, `F1-${giant}-${name}`, view);
      const st = M.streaks(s.pic);
      out[name] = { streaks: st, fineContrast: M.fineContrast(s.pic), ev: s.ev };
      expect.soft(st?.anisotropy ?? 99, `${giant} ${name}: streaks, anisotropy of the line means`).toBeLessThanOrEqual(1.4);
      expect.soft(st?.percent ?? 99, `${giant} ${name}: streaks and texel edges, RMS of the line means (per cent)`).toBeLessThanOrEqual(0.1);
    }
    record(`F1-${giant}`, out);
    await expectNoErrors(page, pageLog);
  });
}

/** Altitudes of the approach: 60 frames from 30,000 km to 300 km, geometric. */
const APPROACH_KM = Array.from({ length: 60 }, (_, k) => 30000 * (300 / 30000) ** (k / 59));

test('F1 jupiter: the approach, 60 frames from 30,000 km to 300 km over the deck - no pop, no boil, detail all the way', async ({ page, pageLog }) => {
  test.setTimeout(900_000);
  await open(page, 'jupiter', '&stars=0');
  await page.evaluate(() => window.__giants!.view({ altitude: 3.0e7, phaseDeg: 30, fovDeg: 50 }));
  await settle(page);
  const pics: M.Picture[] = [];
  const rows: { km: number; fineContrast: number; ev: number }[] = [];
  for (let k = 0; k < APPROACH_KM.length; k++) {
    const km = APPROACH_KM[k]!;
    await page.evaluate((m) => window.__giants!.view({ altitude: m, phaseDeg: 30, fovDeg: 50 }), km * 1000);
    await page.evaluate(() => window.__test!.waitFrames(20));
    const pic = await save(page, `F1-approach-${String(k).padStart(2, '0')}`);
    pics.push(pic);
    rows.push({ km, fineContrast: M.fineContrast(pic)?.percent ?? 0, ev: await page.evaluate(() => window.__giants!.app.renderer.exposureInfo().ev100) });
  }
  const steps: { from: number; to: number; logStep: number; residual: number }[] = [];
  for (let k = 0; k + 1 < pics.length; k++) {
    const r = M.registeredResidual(pics[k]!, pics[k + 1]!, { scale: APPROACH_KM[k]! / APPROACH_KM[k + 1]!, box: [0.375, 0.28, 0.625, 0.72] });
    steps.push({ from: APPROACH_KM[k]!, to: APPROACH_KM[k + 1]!, logStep: Math.log(rows[k + 1]!.fineContrast / rows[k]!.fineContrast), residual: r.residual });
  }
  record('F1-approach', { rows, steps });
  for (const r of rows) if (r.km <= 17900) expect.soft(r.fineContrast, `approach at ${r.km.toFixed(0)} km: fine contrast (per cent)`).toBeGreaterThanOrEqual(3);
  for (const s of steps) {
    expect.soft(Math.abs(s.logStep), `approach ${s.from.toFixed(0)} -> ${s.to.toFixed(0)} km: |ln| of the fine contrast's step (a pop)`).toBeLessThanOrEqual(0.15);
    expect.soft(s.residual, `approach ${s.from.toFixed(0)} -> ${s.to.toFixed(0)} km: the detail registered by the zoom (residual; boil or swim)`).toBeLessThanOrEqual(0.5);
  }
  await expectNoErrors(page, pageLog);
});

test('F1 jupiter: a pass at 1,000 km over ten seconds at x1 - no pop, no boil, the flow moving as weather does', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'jupiter', '&stars=0');
  await page.evaluate(() => window.__giants!.view({ altitude: 1.0e6, phaseDeg: 30, fovDeg: 50 }));
  await settle(page);
  // The camera on a circular orbit 1,000 km over the equator's deck, eastward at the orbital speed, looking at the
  // nadir; the universe's time runs at x1, 1/60 s a frame (deterministic), the frames rendered one by one.
  const geo = await page.evaluate(() => {
    const lab = window.__giants!;
    const app = lab.app;
    const def = app.defs.bodies['jupiter']!;
    const a = def.shape!.equatorialRadius;
    const r = a + 1.0e6;
    const speed = Math.sqrt(def.mu / r);
    const snap0 = app.snapshot();
    const b0 = snap0.bodies.find((x) => x.id === 'jupiter')!;
    const rot = (q: { x: number; y: number; z: number; w: number }, v: { x: number; y: number; z: number }) => {
      const t = { x: 2 * (q.y * v.z - q.z * v.y), y: 2 * (q.z * v.x - q.x * v.z), z: 2 * (q.x * v.y - q.y * v.x) };
      return { x: v.x + q.w * t.x + (q.y * t.z - q.z * t.y), y: v.y + q.w * t.y + (q.z * t.x - q.x * t.z), z: v.z + q.w * t.z + (q.x * t.y - q.y * t.x) };
    };
    const axis = rot(b0.qFixedToRoot, { x: 0, y: 0, z: 1 });
    const cam0 = app.cameraState().positionRoot;
    const out0 = { x: cam0.x - b0.rRoot.x, y: cam0.y - b0.rRoot.y, z: cam0.z - b0.rRoot.z };
    const n = Math.hypot(out0.x, out0.y, out0.z);
    const u = { x: out0.x / n, y: out0.y / n, z: out0.z / n };
    const ut0 = snap0.ut;
    const w = speed / r;
    app.setLoop(false);
    app.setPaused(false);
    app.onFrame((snap) => {
      const b = snap.bodies.find((x) => x.id === 'jupiter')!;
      const th = w * (snap.ut - ut0);
      // Rodrigues: u turned by th about the axis.
      const c = Math.cos(th);
      const s = Math.sin(th);
      const kd = axis.x * u.x + axis.y * u.y + axis.z * u.z;
      const kx = { x: axis.y * u.z - axis.z * u.y, y: axis.z * u.x - axis.x * u.z, z: axis.x * u.y - axis.y * u.x };
      const d = { x: u.x * c + kx.x * s + axis.x * kd * (1 - c), y: u.y * c + kx.y * s + axis.y * kd * (1 - c), z: u.z * c + kx.z * s + axis.z * kd * (1 - c) };
      const pos = { x: b.rRoot.x + d.x * r, y: b.rRoot.y + d.y * r, z: b.rRoot.z + d.z * r };
      const f = { x: -d.x, y: -d.y, z: -d.z };
      // Look down with the spin axis up the picture.
      const rx = { x: f.y * axis.z - f.z * axis.y, y: f.z * axis.x - f.x * axis.z, z: f.x * axis.y - f.y * axis.x };
      const rn = Math.hypot(rx.x, rx.y, rx.z);
      const R = { x: rx.x / rn, y: rx.y / rn, z: rx.z / rn };
      const U = { x: R.y * f.z - R.z * f.y, y: R.z * f.x - R.x * f.z, z: R.x * f.y - R.y * f.x };
      // Columns of the view-to-ROOT rotation: right, up, back (= -forward).
      const m00 = R.x, m01 = U.x, m02 = -f.x, m10 = R.y, m11 = U.y, m12 = -f.y, m20 = R.z, m21 = U.z, m22 = -f.z;
      const tr = m00 + m11 + m22;
      let q: { x: number; y: number; z: number; w: number };
      if (tr > 0) {
        const S = Math.sqrt(tr + 1) * 2;
        q = { w: S / 4, x: (m21 - m12) / S, y: (m02 - m20) / S, z: (m10 - m01) / S };
      } else if (m00 > m11 && m00 > m22) {
        const S = Math.sqrt(1 + m00 - m11 - m22) * 2;
        q = { w: (m21 - m12) / S, x: S / 4, y: (m01 + m10) / S, z: (m02 + m20) / S };
      } else if (m11 > m22) {
        const S = Math.sqrt(1 + m11 - m00 - m22) * 2;
        q = { w: (m02 - m20) / S, x: (m01 + m10) / S, y: S / 4, z: (m12 + m21) / S };
      } else {
        const S = Math.sqrt(1 + m22 - m00 - m11) * 2;
        q = { w: (m10 - m01) / S, x: (m02 + m20) / S, y: (m12 + m21) / S, z: S / 4 };
      }
      app.camera.spec = { type: 'free', positionRoot: pos, qViewToRoot: q };
    });
    for (let i = 0; i < 60; i++) app.renderFrame(1 / 60);
    return { speedKmS: speed / 1000, ut0 };
  });
  const pics: M.Picture[] = [];
  const times: number[] = [];
  for (let k = 0; k <= 20; k++) {
    if (k > 0) await page.evaluate(() => {
      for (let i = 0; i < 30; i++) window.__giants!.app.renderFrame(1 / 60);
    });
    // (A frame for the canvas to present, then the picture.)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    pics.push(await save(page, `F1-pass-${String(k).padStart(2, '0')}`));
    times.push(await page.evaluate(() => window.__giants!.app.snapshot().ut));
  }
  const steps = pics.slice(1).map((p, k) => ({ t: times[k + 1]! - geo.ut0, fineContrast: M.fineContrast(p)?.percent ?? 0, ...M.registeredResidual(pics[k]!, p, { search: 28, box: [0.2, 0.2, 0.8, 0.8] }) }));
  record('F1-pass', { geo, steps });
  for (const s of steps) {
    expect.soft(s.fineContrast, `pass at t ${s.t.toFixed(1)} s: fine contrast (per cent)`).toBeGreaterThanOrEqual(3);
    expect.soft(s.residual, `pass at t ${s.t.toFixed(1)} s: the detail registered by the shift (residual; boil or swim)`).toBeLessThanOrEqual(0.5);
  }
  await expectNoErrors(page, pageLog);
});

/** The deck's largest albedo as the feature states it (its fit's brightest texel, every channel): the ceiling's line. */
async function deckCeiling(page: Page): Promise<{ maxAlbedo: number | null; status: unknown }> {
  return page.evaluate(() => {
    // (Round 4's status says `unprint`; round 3's pages said `normalisation`.)
    const st = window.__giants!.giants.status().find((g) => g.bodyId === window.__giants!.bodyId) as unknown as { unprint?: { maxAlbedo?: number }; normalisation?: { maxAlbedo?: number } } | undefined;
    const n = st?.unprint ?? st?.normalisation ?? null;
    return { maxAlbedo: n && typeof n.maxAlbedo === 'number' ? n.maxAlbedo : null, status: n };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// RULING 1 (findings 3 and 12): Jupiter's disc and crescent. The ceiling is 0.97, the light
// is kept, the contrast the ceiling allows ordered red / green / blue, the zones cream, the belts tan to brown.
// ---------------------------------------------------------------------------------------------------------------
test('R1 jupiter: the ceiling, the light, belt to zone, the zones\' and the belts\' hues, no cyan; the limb', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'jupiter', '&stars=0');
  const s = await shot(page, 'R1-jupiter-disc0', { radii: 20, phaseDeg: 0, fovDeg: 7 });
  const disc = await discOf(page);
  const scan = M.meridian(s.pic);
  const rowsIF = await meridianIF(page);
  const lum = rowsIF.map((v) => M.LUMA[0] * v[0] + M.LUMA[1] * v[1] + M.LUMA[2] * v[2]);
  const hi = rowsIF[lum.indexOf(Math.max(...lum))]!;
  const lo = rowsIF[lum.indexOf(Math.min(...lum))]!;
  const limb = M.equatorProfile(s.pic, disc);
  const light = await page.evaluate(() => window.__giants!.measureDisc(20));
  const table = await page.evaluate(() => window.__giants!.app.defs.bodies['jupiter']!.render.deck!.photometry.discCentreIF);
  const ceiling = await deckCeiling(page);
  // No cyan anywhere: the disc, and where the zones fill the frame (review 1's approach at 2 and 1.5 radii).
  const stripes: Record<string, ReturnType<typeof M.blockBlueOverRed>> = { disc0: M.blockBlueOverRed(s.pic) };
  for (const radii of [2, 1.5]) stripes[`r${radii * 100}`] = M.blockBlueOverRed((await shot(page, `R1-jupiter-r${radii * 100}`, { radii, phaseDeg: 30, fovDeg: 50 })).pic);
  const zone = scan.brightest;
  const belt = scan.darkest;
  const beltLab = M.oklab(belt);
  const zoneLab = M.oklab(zone);
  const beltHueOff = M.hueDifference(beltLab.hueDeg, PIA04866_BELT_ZONE_OKLAB.beltHueDeg);
  const nearPia = scan.ratio.map((r, c) => r / PIA04866_MERIDIAN.ratio[c]!);
  record('R1-jupiter', {
    ev: s.ev,
    ceiling,
    light: { centreIF: light.centreIF, table, centreOverTable: light.centreIF.map((v, c) => v / table[c]!), geometricAlbedo: light.geometricAlbedo },
    meridian: { ...scan, rows: undefined },
    beltZoneOverPIA04866: nearPia,
    zone: { linear: zone, rOverG: zone[0] / zone[1], gOverR: zone[1] / zone[0], bOverG: zone[2] / zone[1], bOverR: zone[2] / zone[0], oklab: zoneLab },
    belt: { linear: belt, oklab: beltLab, hueOffPIA04866Deg: beltHueOff },
    hdr: { brightest: hi, darkest: lo },
    limb,
    stripes,
  });
  // THE CEILING: no texel of the deck over 0.97 (the feature's own statement of its brightest albedo).
  expect.soft(ceiling.maxAlbedo ?? 99, 'the deck\'s largest albedo (the ceiling, 0.97)').toBeLessThanOrEqual(0.97);
  // THE LIGHT: the disc-centre I/F of the table within 10 % in each band; the geometric albedo at 550 nm within 10 % of 0.538.
  for (let c = 0; c < 3; c++) {
    expect.soft(light.centreIF[c]! / table[c]!, `the disc's centre I/F in ${'RGB'[c]} over the table's ${table[c]} (game ${light.centreIF[c]!.toFixed(3)})`).toBeGreaterThanOrEqual(0.9);
    expect.soft(light.centreIF[c]! / table[c]!, `the disc's centre I/F in ${'RGB'[c]} over the table's ${table[c]} (game ${light.centreIF[c]!.toFixed(3)})`).toBeLessThanOrEqual(1.1);
  }
  expect.soft(light.geometricAlbedo[1] / 0.538, `geometric albedo at 550 nm against 0.538 (game ${light.geometricAlbedo[1].toFixed(3)})`).toBeGreaterThanOrEqual(0.9);
  expect.soft(light.geometricAlbedo[1] / 0.538, `geometric albedo at 550 nm against 0.538 (game ${light.geometricAlbedo[1].toFixed(3)})`).toBeLessThanOrEqual(1.1);
  // THE CONTRAST: belt to zone at most 0.85 / 0.75 / 0.60, flattest in red, steepest in blue (PIA04866's own: reported).
  ([0.85, 0.75, 0.6] as const).forEach((line, c) => expect.soft(scan.ratio[c]!, `belt / zone in ${'RGB'[c]} at most ${line} (PIA04866 ${PIA04866_MERIDIAN.ratio[c]})`).toBeLessThanOrEqual(line));
  expect.soft(scan.ratio[0] > scan.ratio[1] && scan.ratio[1] > scan.ratio[2], `belt / zone ordered red > green > blue (${scan.ratio.map((v) => v.toFixed(3)).join(' / ')})`).toBe(true);
  // THE ZONES' HUE: cream-white - red not under green, green not under 0.93 of red, blue under both.
  expect.soft(zone[0] / zone[1], `the zone's red over its green (${zone.map((v) => v.toFixed(3)).join(' / ')})`).toBeGreaterThanOrEqual(1);
  expect.soft(zone[1] / zone[0], 'the zone\'s green over its red').toBeGreaterThanOrEqual(0.93);
  expect.soft(zone[2] / Math.min(zone[0], zone[1]), 'the zone\'s blue under its red and its green').toBeLessThan(1);
  expect.soft(hi[0] / hi[1], `the brightest row's red over its green in the HDR target (${hi.map((v) => v.toFixed(3)).join(' / ')})`).toBeGreaterThanOrEqual(1);
  // NO CYAN ANYWHERE ON THE DISC: no 16-px block with blue 5 % over red.
  for (const [k, st] of Object.entries(stripes)) expect.soft(st.worst, `${k}: the bluest 16-px block's B/R (no cyan: at most 1.05)`).toBeLessThanOrEqual(1.05);
  // THE BELTS' HUE: tan to brown - the OKLab hue of the darkest row within 8 degrees of PIA04866's belt.
  expect.soft(beltHueOff, `the belt's OKLab hue ${beltLab.hueDeg.toFixed(1)} deg against PIA04866's ${PIA04866_BELT_ZONE_OKLAB.beltHueDeg} (chroma ${beltLab.chroma.toFixed(4)} against ${PIA04866_BELT_ZONE_OKLAB.beltChroma})`).toBeLessThanOrEqual(8);
  // (The request planet-render-1's limb line, not restated by planet-render-2: kept and measured.)
  for (let i = 0; i < limb.length; i++) {
    const ref = PIA02873_EQUATOR.luminance[i]!;
    expect.soft(limb[i]!.luminance / ref, `limb at mu ${limb[i]!.mu} against PIA02873's ${ref} (game ${limb[i]!.luminance.toFixed(3)})`).toBeGreaterThanOrEqual(0.88);
    expect.soft(limb[i]!.luminance / ref, `limb at mu ${limb[i]!.mu} against PIA02873's ${ref} (game ${limb[i]!.luminance.toFixed(3)})`).toBeLessThanOrEqual(1.12);
  }
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// RULING 2: the deck close up is weather, not grain.
// ---------------------------------------------------------------------------------------------------------------
const NADIR: [string, number][] = [
  ['3000km', 3.0e6],
  ['1000km', 1.0e6],
  ['0300km', 3.0e5],
];

test('R2 jupiter: the detail adds no colour of its own (the map\'s colours, displaced) at 3,000 / 1,000 / 300 km', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  const out: Record<string, unknown> = {};
  // The map alone (detail=0) from three times each altitude: the colours the displacement may draw from.
  await open(page, 'jupiter', '&stars=0&detail=0');
  const plain: Record<string, M.Picture> = {};
  for (const [name, alt] of NADIR) plain[name] = (await shot(page, `R2-jupiter-plain-x3-${name}`, { altitude: 3 * alt, phaseDeg: 30, fovDeg: 50 })).pic;
  await open(page, 'jupiter', '&stars=0');
  for (const [name, alt] of NADIR) {
    const s = await shot(page, `R2-jupiter-detail-${name}`, { altitude: alt, phaseDeg: 30, fovDeg: 50 });
    const own = M.ownColour(s.pic, plain[name]!);
    out[name] = { ...own, ev: s.ev };
    expect.soft(own.share, `${name}: the share of 8-px blocks whose colour the map does not hold nearby (OKLab distance over 0.02)`).toBeLessThanOrEqual(0.01);
  }
  record('R2-jupiter-own-colour', out);
  await expectNoErrors(page, pageLog);
});

test('R2 jupiter: vortices are things - the Great Red Spot and a white oval close up, in daylight', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  // The universe's time at which a body-fixed longitude stands 25 degrees west of the noon meridian (morning light):
  // the sub-solar longitude at two times gives the rate.
  await open(page, 'jupiter', '&stars=0');
  const at0 = await page.evaluate(() => ({ ut: window.__giants!.app.snapshot().ut, lon: window.__giants!.subSolarLonDeg() }));
  await open(page, 'jupiter', `&stars=0&ut=${at0.ut + 600}`);
  const lon1 = await page.evaluate(() => window.__giants!.subSolarLonDeg());
  const wrap = (x: number): number => ((((x + 180) % 360) + 360) % 360) - 180;
  const rate = wrap(lon1 - at0.lon) / 600;
  const period = 360 / Math.abs(rate);
  const utFor = (lonDeg: number): number => at0.ut + ((((wrap(lonDeg + 25 - at0.lon) / rate) % period) + period) % period);
  const status = async (): Promise<{ vortices: { latDeg: number; lonDeg: number }[] }> => page.evaluate(() => window.__giants!.giants.status().find((g) => g.bodyId === 'jupiter')! as unknown as { vortices: { latDeg: number; lonDeg: number }[] });
  const out: Record<string, unknown> = { subSolarRateDegPerS: rate };
  for (const [name, lat, lon, km] of [['grs', -20.8, -48.6, 25000], ['grs-close', -20.8, -48.6, 8000], ['oval', -37.1, 7.6, 4000]] as const) {
    await open(page, 'jupiter', `&stars=0&ut=${utFor(lon)}`);
    const s = await shot(page, `R2-jupiter-${name}`, { altitude: km * 1000, phaseDeg: 0, nadirDeg: [lat, lon], fovDeg: 50 });
    out[name] = { ev: s.ev, fineContrast: M.fineContrast(s.pic) };
  }
  const st = await status();
  out['vortices'] = st.vortices;
  record('R2-jupiter-vortices', out);
  expect.soft(st.vortices.length, 'vortices drawn (the named ones and the seeded set)').toBeGreaterThanOrEqual(7);
  expect.soft(Math.abs((st.vortices[0]?.latDeg ?? 0) + 20.8), 'the Great Red Spot at its place on the map').toBeLessThan(0.01);
  await expectNoErrors(page, pageLog);
});

test('R2 jupiter: the detail is strongest where the planet shears (the 23.7 N jet\'s flank against the equatorial zone\'s middle)', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'jupiter', '&stars=0');
  // Nadir at planetocentric 21.5 N (the flank of the 23.7 N planetographic jet: 150 m/s against 30 m/s at 21 N) and at
  // the equator (80 to 95 m/s within 3 degrees), 3,000 km over the deck, 20 degrees east of the Sun's meridian.
  const at = async (name: string, latDeg: number): Promise<{ fineContrast: number; ev: number }> => {
    const s = await shot(page, `R2-jupiter-shear-${name}`, { altitude: 3.0e6, phaseDeg: 0, ring: { elevationDeg: latDeg, azimuthDeg: 20 }, fovDeg: 50 });
    return { fineContrast: M.fineContrast(s.pic)?.percent ?? 0, ev: s.ev };
  };
  const jet = await at('jet-21n', 21.5);
  const calm = await at('equator', 0);
  record('R2-jupiter-shear', { jet, calm, ratio: jet.fineContrast / Math.max(calm.fineContrast, 1e-6) });
  expect.soft(jet.fineContrast / Math.max(calm.fineContrast, 1e-6), `fine contrast at the jet's flank over the zone's middle (${jet.fineContrast.toFixed(2)} / ${calm.fineContrast.toFixed(2)} %)`).toBeGreaterThanOrEqual(1.5);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// RULING A: THE WEATHER BEGINS WHERE THE MAP ENDS. Jupiter's disc at phase 0 from 20, 8 and 4
// radii through one lens (fov 7: 242, 85 and 36 km a pixel; the map's texel 110 km), with the map alone (detail=0) and
// with the weather; the line: a belt's edge deviates from its parallel by no more than the map's own deviation there
// plus one pixel (acceptance/measure.ts edgeDeviation, the four strongest edges of the central columns).
// ---------------------------------------------------------------------------------------------------------------
test('A jupiter: a belt\'s edge against its parallel at 20 / 8 / 4 radii - the map\'s own deviation plus one pixel at most', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  const views: [string, GiantView][] = [
    ['r20', { radii: 20, phaseDeg: 0, fovDeg: 7 }],
    ['r08', { radii: 8, phaseDeg: 0, fovDeg: 7 }],
    ['r04', { radii: 4, phaseDeg: 0, fovDeg: 7 }],
  ];
  const map: Record<string, M.Picture> = {};
  await open(page, 'jupiter', '&stars=0&detail=0');
  for (const [name, view] of views) map[name] = (await shot(page, `A-jupiter-map-${name}`, view)).pic;
  await open(page, 'jupiter', '&stars=0');
  const out: Record<string, unknown> = {};
  for (const [name, view] of views) {
    const s = await shot(page, `A-jupiter-${name}`, view);
    // The central columns (|x| < 0.4 of the disc's half-width at 20 radii; the frame's middle 60 % when the disc overfills it), the rows between.
    const box: [number, number, number, number] = name === 'r20' ? [0.5 - (0.4 * 295) / 1280, 0.15, 0.5 + (0.4 * 295) / 1280, 0.85] : [0.2, 0.1, 0.8, 0.9];
    const edges = M.edgeDeviation(s.pic, map[name]!, box);
    out[name] = { ev: s.ev, edges };
    for (const e of edges) expect.soft(e.picture, `${name}: the edge at row ${e.row} deviates from its parallel ${e.picture.toFixed(2)} px (the map's own ${e.map.toFixed(2)} px + 1)`).toBeLessThanOrEqual(e.map + 1);
  }
  record('A-jupiter-edges', out);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// RULING B: THE DISC's EXPOSURE IS CHOSEN FROM A SHEET. Jupiter's disc at phase 0 and 60,
// Saturn with its rings at phase 30 (2017-05-01, the rings open), each at the meter's own settled EV and at one third,
// two thirds and one stop less light (the renderer's exposure override); under each picture the EV and the
// PRE-EXPOSED values (the HDR target before the display curve: luminance x exposure) of the brightest zone and of the
// lit limb at mu 0.4. Nothing of the giants changes for it. And THE LIMB IN LIGHT (the line that replaces PIA02873's):
// the disc's profile at mu 0.8 / 0.6 / 0.4 at phase 0 within 10 % of Minnaert's law with a k between 0.95 and 1.05.
// ---------------------------------------------------------------------------------------------------------------
interface PreExposedRow {
  rgb: [number, number, number];
  /** The largest channel (the display curve's knee, 0.7, is on the largest channel) and the luminance (Rec. 709). */
  max: number;
  y: number;
  n: number;
}
interface PreExposed {
  ev100: number;
  exposure: number;
  /** The brightest row of the meridian under the Sun (|x| < 0.25 of the disc's half-width about its column, rows in the given window of its half-height). */
  zone: PreExposedRow & { rowOverRy: number; column: number };
  /** The disc's middle five rows, deck pixels with mu (to the eye) in 0.375-0.425: each side, and the lit one (larger mu0). */
  limb: { left: PreExposedRow & { mu0: number }; right: PreExposedRow & { mu0: number }; lit: 'left' | 'right' };
  /** The disc's profile in light: mean I/F (pi L / E) per channel of every deck pixel in mu bins, with the bins' mean mu and mu0. */
  profile: { from: number; to: number; mu: number; mu0: number; iF: [number, number, number]; n: number }[];
}

function preExposed(page: Page, zoneRows: [number, number]): Promise<PreExposed> {
  return page.evaluate(async (win) => {
    type V = { x: number; y: number; z: number };
    type Q = V & { w: number };
    const rot = (q: Q, v: V): V => {
      const t = { x: 2 * (q.y * v.z - q.z * v.y), y: 2 * (q.z * v.x - q.x * v.z), z: 2 * (q.x * v.y - q.y * v.x) };
      return { x: v.x + q.w * t.x + (q.y * t.z - q.z * t.y), y: v.y + q.w * t.y + (q.z * t.x - q.x * t.z), z: v.z + q.w * t.z + (q.x * t.y - q.y * t.x) };
    };
    const dot = (a: V, b: V): number => a.x * b.x + a.y * b.y + a.z * b.z;
    const lab = window.__giants!;
    const app = lab.app;
    const f = app.renderer.frameContext!;
    const [w, h] = f.renderSize;
    const ex = app.renderer.exposureInfo();
    const def = app.defs.bodies[lab.bodyId]!;
    const A = def.shape?.equatorialRadius ?? def.radius;
    const C = def.shape?.polarRadius ?? def.radius;
    const R = def.radius;
    const pose = f.bodyPose(lab.bodyId);
    const sun = app.snapshot().bodies.find((x) => x.id === lab.bodyId)!.sunDir;
    const axis = rot(pose.qFixedToRoot, { x: 0, y: 0, z: 1 });
    const toS = (v: V): V => {
      const al = dot(v, axis);
      const p = { x: v.x - axis.x * al, y: v.y - axis.y * al, z: v.z - axis.z * al };
      return { x: (p.x * R) / A + (axis.x * al * R) / C, y: (p.y * R) / A + (axis.y * al * R) / C, z: (p.z * R) / A + (axis.z * al * R) / C };
    };
    const cq = (app.camera.spec as { qViewToRoot: Q }).qViewToRoot;
    const right = rot(cq, { x: 1, y: 0, z: 0 });
    const up = rot(cq, { x: 0, y: 1, z: 0 });
    const fwd = rot(cq, { x: 0, y: 0, z: -1 });
    const tanY = Math.tan(f.camera.fovY / 2);
    const tanX = (tanY * w) / h;
    const cRel = pose.centerRelCam;
    const oS = toS({ x: -cRel.x, y: -cRel.y, z: -cRel.z });
    const oo = dot(oS, oS) - R * R;
    const geo = (x: number, y: number): { mu: number; mu0: number } | null => {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const ny = 1 - ((y + 0.5) / h) * 2;
      const d0 = { x: fwd.x + right.x * nx * tanX + up.x * ny * tanY, y: fwd.y + right.y * nx * tanX + up.y * ny * tanY, z: fwd.z + right.z * nx * tanX + up.z * ny * tanY };
      const dn = Math.hypot(d0.x, d0.y, d0.z);
      const d = { x: d0.x / dn, y: d0.y / dn, z: d0.z / dn };
      const dS = toS(d);
      const a = dot(dS, dS);
      const b = dot(oS, dS);
      const disc = b * b - a * oo;
      if (disc <= 0) return null;
      const t = (-b - Math.sqrt(disc)) / a;
      if (t <= 0) return null;
      const q = { x: d.x * t - cRel.x, y: d.y * t - cRel.y, z: d.z * t - cRel.z };
      const al = dot(q, axis);
      const nr = { x: (q.x - axis.x * al) / (A * A) + (axis.x * al) / (C * C), y: (q.y - axis.y * al) / (A * A) + (axis.y * al) / (C * C), z: (q.z - axis.z * al) / (A * A) + (axis.z * al) / (C * C) };
      const nn = Math.hypot(nr.x, nr.y, nr.z);
      const n = { x: nr.x / nn, y: nr.y / nn, z: nr.z / nn };
      return { mu: -dot(n, d), mu0: dot(n, sun) };
    };
    const pts = lab.outline(256);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const rx = (Math.max(...xs) - Math.min(...xs)) / 2;
    const ry = (Math.max(...ys) - Math.min(...ys)) / 2;
    const px = await app.renderer.readHdrPixels('hdr', { x: 0, y: 0, width: w, height: h });
    const at = (x: number, y: number): [number, number, number] => {
      const o = (y * w + x) * 4;
      return [px.data[o]!, px.data[o + 1]!, px.data[o + 2]!];
    };
    const row = (s: number[], n: number): { rgb: [number, number, number]; max: number; y: number; n: number } => {
      const rgb: [number, number, number] = [s[0]! / Math.max(n, 1), s[1]! / Math.max(n, 1), s[2]! / Math.max(n, 1)];
      return { rgb, max: Math.max(...rgb), y: 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2], n };
    };
    // The brightest zone: the rows of the meridian under the Sun (the column of the largest mu0 on the disc's middle
    // row; at phase 0 the central meridian), |x| < 0.25 of the disc's half-width about it.
    let xSun = cx;
    let best = -2;
    for (let x = Math.max(0, Math.round(cx - rx)); x <= Math.min(w - 1, Math.round(cx + rx)); x++) {
      const g = geo(x, Math.round(cy));
      if (g && g.mu0 > best) {
        best = g.mu0;
        xSun = x;
      }
    }
    let zone = { ...row([0, 0, 0], 0), rowOverRy: 0, column: xSun };
    for (let y = Math.max(0, Math.round(cy + win[0] * ry)); y <= Math.min(h - 1, Math.round(cy + win[1] * ry)); y++) {
      const s = [0, 0, 0];
      let n = 0;
      for (let x = Math.max(0, Math.round(xSun - 0.25 * rx)); x <= Math.min(w - 1, Math.round(xSun + 0.25 * rx)); x++) {
        if (!geo(x, y)) continue;
        const v = at(x, y);
        for (let c = 0; c < 3; c++) s[c]! += v[c]!;
        n++;
      }
      const r = row(s, n);
      if (n > 0 && r.y > zone.y) zone = { ...r, rowOverRy: (y + 0.5 - cy) / ry, column: xSun };
    }
    // The limb at mu 0.4 on the disc's middle rows, each side.
    const side = (sign: number): { rgb: [number, number, number]; max: number; y: number; n: number; mu0: number } => {
      const s = [0, 0, 0];
      let n = 0;
      let m0 = 0;
      for (let y = Math.round(cy) - 2; y <= Math.round(cy) + 2; y++) {
        for (let x = Math.round(cx); x >= 0 && x < w && Math.abs(x - cx) <= rx + 2; x += sign) {
          const g = geo(x, y);
          if (!g || g.mu < 0.375 || g.mu > 0.425) continue;
          const v = at(x, y);
          for (let c = 0; c < 3; c++) s[c]! += v[c]!;
          m0 += g.mu0;
          n++;
        }
      }
      return { ...row(s, n), mu0: m0 / Math.max(n, 1) };
    };
    const left = side(-1);
    const right2 = side(1);
    // The profile in light over the whole disc.
    const e = f.sun.color.map((c: number) => c * f.sun.illuminance);
    const bins = [[0.97, 1.0], [0.78, 0.82], [0.58, 0.62], [0.38, 0.42]].map(([from, to]) => ({ from: from!, to: to!, s: [0, 0, 0], mu: 0, mu0: 0, n: 0 }));
    const x0 = Math.max(0, Math.floor(cx - rx) - 1);
    const x1 = Math.min(w - 1, Math.ceil(cx + rx) + 1);
    const y0 = Math.max(0, Math.floor(cy - ry) - 1);
    const y1 = Math.min(h - 1, Math.ceil(cy + ry) + 1);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const g = geo(x, y);
        if (!g) continue;
        const bin = bins.find((b) => g.mu >= b.from && g.mu <= b.to);
        if (!bin) continue;
        const v = at(x, y);
        for (let c = 0; c < 3; c++) bin.s[c]! += (Math.PI * v[c]!) / ex.exposure / e[c]!;
        bin.mu += g.mu;
        bin.mu0 += g.mu0;
        bin.n++;
      }
    }
    return {
      ev100: ex.ev100,
      exposure: ex.exposure,
      zone,
      limb: { left, right: right2, lit: left.mu0 >= right2.mu0 ? 'left' : 'right' },
      profile: bins.map((b) => ({ from: b.from, to: b.to, mu: b.mu / Math.max(b.n, 1), mu0: b.mu0 / Math.max(b.n, 1), iF: [b.s[0]! / Math.max(b.n, 1), b.s[1]! / Math.max(b.n, 1), b.s[2]! / Math.max(b.n, 1)] as [number, number, number], n: b.n })),
    };
  }, zoneRows);
}

/** Minnaert at phase 0 (mu0 = mu): I/F(mu) / I/F(centre) = (mu / mu_c)^(2k - 1). The k in [kLo, kHi] that keeps the three bins nearest, and how near. */
function minnaertFit(profile: PreExposed['profile'], c: number, kLo = 0.95, kHi = 1.05): { kPerBin: number[]; k: number; worst: number; ratios: number[] } {
  const centre = profile[0]!;
  const pts = profile.slice(1);
  const ratios = pts.map((p) => p.iF[c]! / centre.iF[c]!);
  const law = (k: number, p: (typeof pts)[number]): number => ((p.mu * p.mu0) / (centre.mu * centre.mu0)) ** k * (centre.mu / p.mu);
  const kPerBin = pts.map((p, i) => (Math.log(ratios[i]!) + Math.log(p.mu / centre.mu)) / Math.log((p.mu * p.mu0) / (centre.mu * centre.mu0)));
  let best = { k: kLo, worst: Infinity };
  for (let k = kLo; k <= kHi + 1e-9; k += 0.001) {
    const worst = Math.max(...pts.map((p, i) => Math.abs(ratios[i]! / law(k, p) - 1)));
    if (worst < best.worst) best = { k, worst };
  }
  return { kPerBin, k: best.k, worst: best.worst, ratios };
}

test('B jupiter and saturn: the disc\'s exposure from a sheet - the settled EV and a third, two thirds and one stop less light; the limb in light', async ({ page, pageLog }) => {
  test.setTimeout(900_000);
  const rows: [string, string, string, GiantView, [number, number]][] = [
    ['jupiter-p0', 'jupiter', '', { radii: 20, phaseDeg: 0, fovDeg: 7 }, [-0.6, 0.6]],
    ['jupiter-p60', 'jupiter', '', { radii: 20, phaseDeg: 60, fovDeg: 7 }, [-0.6, 0.6]],
    // (The northern rows: neither the rings in front of the globe nor their shadow cross them in 2017.)
    ['saturn-p30', 'saturn', '&ut=546868800', { radii: 20, phaseDeg: 30, fovDeg: 9 }, [-0.9, -0.05]],
  ];
  const out: Record<string, unknown> = {};
  for (const [name, giant, extra, view, win] of rows) {
    await open(page, giant, `&stars=0${extra}`);
    await page.evaluate((v) => window.__giants!.view(v), view);
    const settled = await settle(page);
    const cols: (PreExposed & { stops: number; file: string })[] = [];
    for (const [k, stops] of [0, 1 / 3, 2 / 3, 1].entries()) {
      if (stops > 0) {
        await page.evaluate((ev) => window.__giants!.app.renderer.setExposureOverride(ev), settled.ev100 + stops);
        await page.evaluate(() => window.__test!.waitFrames(24));
        await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
        await page.evaluate(() => window.__test!.waitFrames(4));
      }
      const file = `B-${name}-${k}`;
      await save(page, file);
      cols.push({ stops, file, ...(await preExposed(page, win)) });
    }
    await page.evaluate(() => window.__giants!.app.renderer.setExposureOverride(null));
    const entry: Record<string, unknown> = { settled, cols };
    if (giant === 'saturn') entry['sunElevationDeg'] = await sunElevation(page);
    if (name === 'jupiter-p0') {
      const fit = [0, 1, 2].map((c) => minnaertFit(cols[0]!.profile, c));
      entry['minnaert'] = fit;
      for (let c = 0; c < 3; c++) {
        expect.soft(fit[c]!.worst, `the limb in light, ${'RGB'[c]}: mu 0.8 / 0.6 / 0.4 against Minnaert with k ${fit[c]!.k.toFixed(3)} in 0.95-1.05 (the bins' own k ${fit[c]!.kPerBin.map((v) => v.toFixed(3)).join(' / ')})`).toBeLessThanOrEqual(0.1);
      }
    }
    out[name] = entry;
  }
  record('B-exposure', out);
  await expectNoErrors(page, pageLog);
});

test('F12 jupiter: the crescent keeps its belts (phase 130)', async ({ page, pageLog }) => {
  test.setTimeout(300_000);
  await open(page, 'jupiter', '&stars=0');
  const s = await shot(page, 'F12-jupiter-crescent-130', { radii: 4, phaseDeg: 130, fovDeg: 34 });
  const r = M.crescentRidge(s.pic, await discOf(page));
  record('F12-jupiter', { ev: s.ev, ridge: r });
  expect.soft(r.minOverMax, 'the crescent\'s ridge, min / max against its trend').toBeLessThanOrEqual(0.85);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// FINDING 2 (item 3): the rings' sunlit face, against Salo & French 2010.
// ---------------------------------------------------------------------------------------------------------------
test('F2 saturn: the rings\' sunlit face - B, A and C ring I/F, A over B, the B ring\'s structure; the view along the B ring', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'saturn', '&stars=0');
  const el = await sunElevation(page);
  const lit = Math.sign(el) || 1;
  const view: GiantView = { radii: 20, phaseDeg: 0, ring: { elevationDeg: Math.abs(el) * lit, azimuthDeg: 6 }, fovDeg: 4, aimDeg: [5.0, 0] };
  const s = await shot(page, 'F2-saturn-scan-lit', view);
  const scan = await page.evaluate(async () => {
    const lab = window.__giants!;
    const f = lab.app.renderer.frameContext!;
    const [w, h] = f.renderSize;
    const b = lab.app.snapshot().bodies.find((x) => x.id === 'saturn')!;
    type V = { x: number; y: number; z: number };
    const q = b.qFixedToRoot;
    const rot = (qq: { x: number; y: number; z: number; w: number }, v: V): V => {
      const t = { x: 2 * (qq.y * v.z - qq.z * v.y), y: 2 * (qq.z * v.x - qq.x * v.z), z: 2 * (qq.x * v.y - qq.y * v.x) };
      return { x: v.x + qq.w * t.x + (qq.y * t.z - qq.z * t.y), y: v.y + qq.w * t.y + (qq.z * t.x - qq.x * t.z), z: v.z + qq.w * t.z + (qq.x * t.y - qq.y * t.x) };
    };
    const dot = (a: V, c: V): number => a.x * c.x + a.y * c.y + a.z * c.z;
    const axis = rot(q, { x: 0, y: 0, z: 1 });
    const cq = (lab.app.camera.spec as { qViewToRoot: { x: number; y: number; z: number; w: number } }).qViewToRoot;
    const right = rot(cq, { x: 1, y: 0, z: 0 });
    const up = rot(cq, { x: 0, y: 1, z: 0 });
    const fwd = rot(cq, { x: 0, y: 0, z: -1 });
    const tanY = Math.tan(f.camera.fovY / 2);
    const tanX = (tanY * w) / h;
    const c = f.bodyPose('saturn').centerRelCam;
    const rows = 5;
    const y0 = Math.floor(h / 2) - 2;
    const lum = await lab.readLuminance({ x: 0, y: y0, width: w, height: rows });
    const e = f.sun.color.map((k: number) => k * f.sun.illuminance);
    const rKm: number[] = [];
    const iF: number[][] = [];
    for (let x = 0; x < w; x++) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const ny = 1 - ((y0 + 2 + 0.5) / h) * 2;
      const d0 = { x: fwd.x + right.x * nx * tanX + up.x * ny * tanY, y: fwd.y + right.y * nx * tanX + up.y * ny * tanY, z: fwd.z + right.z * nx * tanX + up.z * ny * tanY };
      const dn = Math.hypot(d0.x, d0.y, d0.z);
      const d = { x: d0.x / dn, y: d0.y / dn, z: d0.z / dn };
      const t = dot(c, axis) / dot(d, axis);
      const hit = { x: d.x * t - c.x, y: d.y * t - c.y, z: d.z * t - c.z };
      rKm.push(t > 0 ? Math.hypot(hit.x, hit.y, hit.z) / 1000 : -1);
      const s2 = [0, 0, 0];
      for (let r = 0; r < rows; r++) for (let k = 0; k < 3; k++) s2[k]! += lum.data[(r * w + x) * 4 + k]!;
      iF.push(s2.map((v, k) => (Math.PI * v) / rows / e[k]!));
    }
    const len = Math.hypot(c.x, c.y, c.z);
    const toEye = { x: -c.x / len, y: -c.y / len, z: -c.z / len };
    return { rKm, iF, muEye: Math.abs(dot(toEye, axis)), muSun: Math.abs(dot(b.sunDir, axis)) };
  });
  const corr = (scan.muEye + scan.muSun) / (2 * scan.muSun);
  const region = (a: number, b: number): { mean: [number, number, number]; stdOverMeanG: number; n: number } => {
    const v = scan.iF.filter((_, i) => scan.rKm[i]! >= a && scan.rKm[i]! <= b);
    const mean = [0, 1, 2].map((k) => (v.reduce((s2, x) => s2 + x[k]!, 0) / v.length) * corr) as [number, number, number];
    const g = v.map((x) => x[1]! * corr);
    const sd = Math.sqrt(g.reduce((s2, x) => s2 + (x - mean[1]) ** 2, 0) / g.length);
    return { mean, stdOverMeanG: sd / mean[1], n: v.length };
  };
  const out: Record<string, unknown> = { sunElevationDeg: el, ev: s.ev, muEye: scan.muEye, muSun: scan.muSun };
  for (const [name, r] of Object.entries(SALO_FRENCH_2010.regions)) {
    const m = region(r.fromKm, r.toKm);
    out[name] = m;
    for (let c = 0; c < 3; c++) {
      expect.soft(m.mean[c]! / r.line[c]!, `${name} ring ${r.fromKm}-${r.toKm} km, ${'RGB'[c]}: I/F ${m.mean[c]!.toFixed(4)} against ${r.line[c]}`).toBeGreaterThanOrEqual(0.88);
      expect.soft(m.mean[c]! / r.line[c]!, `${name} ring ${r.fromKm}-${r.toKm} km, ${'RGB'[c]}: I/F ${m.mean[c]!.toFixed(4)} against ${r.line[c]}`).toBeLessThanOrEqual(1.12);
    }
  }
  const aOverB = (out['A'] as { mean: number[] }).mean[1]! / (out['B'] as { mean: number[] }).mean[1]!;
  const bAll = region(SALO_FRENCH_2010.bStructure.fromKm, SALO_FRENCH_2010.bStructure.toKm);
  out['aOverB'] = aOverB;
  out['bStructure'] = bAll;
  expect.soft(aOverB, 'A over B at 550 nm').toBeGreaterThanOrEqual(SALO_FRENCH_2010.aOverB[0]);
  expect.soft(aOverB, 'A over B at 550 nm').toBeLessThanOrEqual(SALO_FRENCH_2010.aOverB[1]);
  expect.soft(bAll.stdOverMeanG, 'the B ring\'s structure: std / mean of its 550-nm I/F over 92,000-117,500 km').toBeGreaterThanOrEqual(SALO_FRENCH_2010.bStructure.atLeast);
  // From 200 km over the B ring looking along it (review 1's close pass): ringlets converging to the horizon.
  const a = 60268;
  const e = (Math.asin(200 / 105000) * 180) / Math.PI;
  const along = await shot(page, 'F2-saturn-over-b-0200km-along', { radii: 105000 / a, phaseDeg: 0, ring: { elevationDeg: e * lit, azimuthDeg: 60 }, fovDeg: 60, aimDeg: [75, 0] });
  out['alongFineContrast'] = M.fineContrast(along.pic);
  await shot(page, 'F2-saturn-under-b-0200km-along', { radii: 105000 / a, phaseDeg: 0, ring: { elevationDeg: -e * lit, azimuthDeg: 60 }, fovDeg: 60, aimDeg: [75, 0] });
  await shot(page, 'F2-saturn-ansa-lit', { radii: 20, phaseDeg: 0, ring: { elevationDeg: Math.abs(el) * lit, azimuthDeg: 6 }, fovDeg: 12, aimDeg: [5.0, 0] });
  record('F2-saturn', out);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// FINDING 5 (the rings' hint to the meter, request core-17's call): the rings alone in the frame.
// ---------------------------------------------------------------------------------------------------------------
test('F5 saturn: the rings alone in the frame are exposed, not burned out (inside the shadow, along the A ring)', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'saturn');
  const el = await sunElevation(page);
  const lit = Math.sign(el) || 1;
  const a = 60268;
  const views: [string, GiantView][] = [
    ['shadow-r37', { radii: 37, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 12 }],
    ['shadow-r15', { radii: 15, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 30 }],
    ['shadow-r6', { radii: 6, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 60 }],
  ];
  for (const h of [2000, 200, 20]) views.push([`along-a-${h}km`, { radii: 128000 / a, phaseDeg: 0, ring: { elevationDeg: ((Math.asin(h / 128000) * 180) / Math.PI) * lit, azimuthDeg: 60 }, fovDeg: 60, aimDeg: [75, 0] }]);
  const out: Record<string, unknown> = { sunElevationDeg: el };
  for (const [name, view] of views) {
    const s = await shot(page, `F5-saturn-${name}`, view);
    let white = 0;
    for (let i = 0; i < s.pic.width * s.pic.height; i++) if (s.pic.data[i * 4] === 255 && s.pic.data[i * 4 + 1] === 255 && s.pic.data[i * 4 + 2] === 255) white++;
    // (Round 4: what the rings told the meter in this view - the feature's status, request core-17's call.)
    const hint = await page.evaluate(() => (window.__giants!.giants.status().find((g) => g.bodyId === 'saturn') as unknown as { hint?: unknown } | undefined)?.hint ?? null);
    out[name] = { ev: s.ev, whitePixels: white, hint };
    expect.soft(s.ev, `${name}: the settled EV`).toBeGreaterThanOrEqual(4);
    expect.soft(s.ev, `${name}: the settled EV`).toBeLessThanOrEqual(8.5);
    expect.soft(white, `${name}: pixels at 255 in all three channels`).toBe(0);
  }
  record('F5-saturn', out);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// FINDINGS 4, 7, 9 (item 4): Uranus, Neptune, Saturn's globe.
// ---------------------------------------------------------------------------------------------------------------
test('F4 uranus: one hue from the centre to the limb; the deck under foot and toward the horizon', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'uranus', '&stars=0');
  const out: Record<string, unknown> = {};
  for (const phase of [0, 30]) {
    const s = await shot(page, `F4-uranus-disc-${phase}`, { radii: 20, phaseDeg: phase, fovDeg: 7 });
    const p = M.discProfile(s.pic, phase === 0 ? M.discOfProfile(s.pic) : await discOf(page));
    const rim = p.rings[3]!.rOverG;
    // (Round 4, ruling 1: nothing on an ice giant redder than its surroundings - finding 7's stains line, on Uranus too.)
    const stains = M.blockRedOverGreen(s.pic, await discOf(page));
    out[`disc-${phase}`] = { ev: s.ev, centreRG: p.rOverG, rimRG: rim, centreSrgb: p.centreSrgb, stains };
    expect.soft(stains.worst, `phase ${phase}: the reddest 16-px block's R/G over the disc's`).toBeLessThanOrEqual(1.25);
    expect.soft(rim / p.rOverG, `phase ${phase}: R/G at mu 0.3-0.4 over R/G at the centre (${rim.toFixed(2)} / ${p.rOverG.toFixed(2)})`).toBeGreaterThanOrEqual(0.85);
    expect.soft(rim / p.rOverG, `phase ${phase}: R/G at mu 0.3-0.4 over R/G at the centre`).toBeLessThanOrEqual(1.15);
    expect.soft(p.rOverG, `phase ${phase}: the centre's R/G`).toBeGreaterThanOrEqual(0.65);
    expect.soft(p.rOverG, `phase ${phase}: the centre's R/G`).toBeLessThanOrEqual(0.8);
  }
  const nadir = await shot(page, 'F4-uranus-nadir-1000km', { altitude: 1.0e6, phaseDeg: 30, fovDeg: 50 });
  const under = M.boxColour(nadir.pic, [0.4, 0.4, 0.6, 0.6]);
  const limb = await shot(page, 'F4-uranus-limb-1000km', { altitude: 1.0e6, phaseDeg: 45, look: 'limb', fovDeg: 50 });
  // The horizon: the first rows under the limb at the middle column (the deck's edge: the largest rise in luminance down the column).
  const L = M.luminance(limb.pic);
  const w = limb.pic.width;
  let edge = 0;
  let best = 0;
  for (let y = 1; y < limb.pic.height - 1; y++) {
    const d = L[(y + 1) * w + w / 2]! - L[(y - 1) * w + w / 2]!;
    if (d > best) {
      best = d;
      edge = y;
    }
  }
  const horizon = M.boxColour(limb.pic, [0.3, (edge + 8) / limb.pic.height, 0.7, (edge + 40) / limb.pic.height]);
  out['deck-1000km'] = { underFoot: under, horizon, edgeRow: edge };
  expect.soft(horizon.rOverG / under.rOverG, `from 1,000 km: R/G toward the horizon over R/G under foot (${horizon.rOverG.toFixed(2)} / ${under.rOverG.toFixed(2)})`).toBeGreaterThanOrEqual(0.85);
  expect.soft(horizon.rOverG / under.rOverG, 'from 1,000 km: R/G toward the horizon over R/G under foot').toBeLessThanOrEqual(1.15);
  out['ceiling'] = await deckCeiling(page);
  expect.soft((out['ceiling'] as { maxAlbedo: number | null }).maxAlbedo ?? 99, 'the deck\'s largest albedo (the ceiling, 0.97)').toBeLessThanOrEqual(0.97);
  record('F4-uranus', out);
  await expectNoErrors(page, pageLog);
});

test('F7 neptune: no stains, no ruled line, white clouds (restated by ruling E: the cloud blocks apart)', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'neptune', '&stars=0');
  const out: Record<string, unknown> = {};
  for (const phase of [0, 30]) {
    const s = await shot(page, `F7-neptune-disc-${phase}`, { radii: 20, phaseDeg: phase, fovDeg: 7 });
    const disc = await discOf(page);
    const ruled = M.ruledLines(s.pic, disc);
    // RULING E: a block is CLOUD where its luminance is at least 1.25 times the median of its
    // latitude's; cloud blocks are held to "clouds white" (their spread reported: the lead sets the number from the
    // picture), every other block to the stain line. Both masks over the disc in one picture.
    const masks = M.cloudAndStainMasks(s.pic, disc);
    fs.writeFileSync(path.join(DIR, `E-neptune-masks-${phase}.png`), M.encodePng(masks.overlay));
    // (Round 4's measures, kept beside: the stain line over every block, the clouds by their 64-px surroundings.)
    const stainsAll = M.blockRedOverGreen(s.pic, disc);
    const cloudsR4 = M.cloudWhiteness(s.pic, disc);
    out[`disc-${phase}`] = { ev: s.ev, stains: masks.stains, clouds: masks.clouds, discRG: masks.discRG, ruled, round4: { stainsAll, clouds: cloudsR4 } };
    expect.soft(masks.stains.worst, `phase ${phase}: the reddest 16-px block that is not cloud, its R/G over the disc's (${masks.stains.blocks} blocks)`).toBeLessThanOrEqual(1.25);
    expect.soft(ruled.longestRunPx, `phase ${phase}: the longest row-to-row step over 2 levels (px)`).toBeLessThanOrEqual(50);
  }
  out['ceiling'] = await deckCeiling(page);
  expect.soft((out['ceiling'] as { maxAlbedo: number | null }).maxAlbedo ?? 99, 'the deck\'s largest albedo (the ceiling, 0.97)').toBeLessThanOrEqual(0.97);
  record('F7-neptune', out);
  await expectNoErrors(page, pageLog);
});

test('F9 saturn: the globe\'s colour and its bands', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'saturn', '&stars=0');
  const s = await shot(page, 'F9-saturn-disc-0', { radii: 20, phaseDeg: 0, fovDeg: 7 });
  const p = M.discProfile(s.pic, await discOf(page));
  const gr = 1 / p.rOverG;
  // The bands on review 1's '2017 view' (the builder's ring-shadow globe view at 2017-05-01): the central meridian over
  // the northern rows, which neither the rings nor their shadow cross.
  await open(page, 'saturn', '&stars=0&ut=546868800');
  const v = await shot(page, 'F9-saturn-2017', { radii: 9, phaseDeg: 0, ring: { elevationDeg: 22, azimuthDeg: 40 }, fovDeg: 22 });
  const bands = M.meridian(v.pic, await discOf(page), [-0.6, -0.05]);
  const ceiling = await deckCeiling(page);
  record('F9-saturn', { ev: s.ev, centreGR: gr, centreSrgb: p.centreSrgb, bands: { ...bands, rows: undefined }, ceiling });
  expect.soft(ceiling.maxAlbedo ?? 99, 'the deck\'s largest albedo (the ceiling, 0.97)').toBeLessThanOrEqual(0.97);
  expect.soft(gr, 'globe centre G/R at phase 0').toBeGreaterThanOrEqual(0.72);
  expect.soft(gr, 'globe centre G/R at phase 0').toBeLessThanOrEqual(0.82);
  expect.soft(bands.luminanceRatio, 'the band scan, darkest / brightest row (northern rows of the 2017 view)').toBeLessThanOrEqual(0.78);
  await expectNoErrors(page, pageLog);
});

// ---------------------------------------------------------------------------------------------------------------
// FINDING 11 (item 5): within a fifth of a degree of the ring plane the rings break up.
// ---------------------------------------------------------------------------------------------------------------
test('F11 saturn: the rings near their plane - an unbroken line on both ansae, both faces', async ({ page, pageLog }) => {
  test.setTimeout(600_000);
  await open(page, 'saturn', '&stars=0');
  const el = await sunElevation(page);
  const lit = Math.sign(el) || 1;
  const out: Record<string, unknown> = {};
  for (const face of [1, -1]) {
    for (const e of [0.5, 0.2, 0.1, 0.05]) {
      const name = `${face > 0 ? 'lit' : 'unlit'}-${e}`;
      const s = await shot(page, `F11-saturn-${name}`, { radii: 20, phaseDeg: 0, ring: { elevationDeg: e * face * lit, azimuthDeg: 50 }, fovDeg: 18 });
      const disc = await discOf(page);
      // The ansae: columns from 1.1 to 2.2 equatorial radii from the centre, on each side; a ring pixel is any channel
      // over 6 of 255 within 5 rows of the centre row (the ring plane is level in the lab's picture).
      const { width: w, data } = s.pic;
      const share = (sign: number): { share: number; flux: number } => {
        let hit = 0;
        let n = 0;
        let flux = 0;
        for (let k = 1.1 * disc.rx; k <= 2.2 * disc.rx; k++) {
          const x = Math.round(disc.cx + sign * k);
          let any = false;
          for (let y = Math.round(disc.cy) - 5; y <= Math.round(disc.cy) + 5; y++) {
            const o = (y * w + x) * 4;
            if (Math.max(data[o]!, data[o + 1]!, data[o + 2]!) > 6) any = true;
            flux += M.LUMA[0] * M.linOf8(data[o]!) + M.LUMA[1] * M.linOf8(data[o + 1]!) + M.LUMA[2] * M.linOf8(data[o + 2]!);
          }
          if (any) hit++;
          n++;
        }
        return { share: hit / n, flux: flux / n };
      };
      const left = share(-1);
      const right = share(1);
      out[name] = { ev: s.ev, left, right };
      if (e <= 0.2) {
        expect.soft(left.share, `${name} deg: columns of the left ansa with a ring pixel`).toBeGreaterThanOrEqual(0.6);
        expect.soft(right.share, `${name} deg: columns of the right ansa with a ring pixel`).toBeGreaterThanOrEqual(0.6);
      }
    }
  }
  // The lit line's light falls in proportion to its projected width (sin of the elevation): halving the elevation
  // halves it, within a third.
  type Ansa = { flux: number };
  const flux = (e: number): number => {
    const o = out[`lit-${e}`] as { left: Ansa; right: Ansa };
    return o.left.flux + o.right.flux;
  };
  for (const [hi, lo] of [[0.2, 0.1], [0.1, 0.05]] as const) {
    const ratio = flux(lo) / flux(hi);
    out[`flux-${lo}-over-${hi}`] = ratio;
    expect.soft(ratio, `the lit line's light at ${lo} over ${hi} deg (0.5 for a width in proportion)`).toBeGreaterThanOrEqual(0.33);
    expect.soft(ratio, `the lit line's light at ${lo} over ${hi} deg (0.5 for a width in proportion)`).toBeLessThanOrEqual(0.67);
  }
  record('F11-saturn', out);
  await expectNoErrors(page, pageLog);
});
