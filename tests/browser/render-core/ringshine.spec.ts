/**
 * RINGSHINE ON SATURN'S NIGHT SIDE (round picture-stability 7, item 2): the giants' lab, Saturn from 15
 * equatorial radii on the anti-sun side and from 150 degrees round from the sun's meridian, above the rings' lit face (the
 * lab's `ring` view: the camera's elevation over the ring plane and its azimuth from the sun's meridian). Each view held
 * and rendered frame-exactly twice at one exposure (the one the meter settles at with the rings' light on): the core's stage
 * `ringshine` off, then on - the frames differ by the rings' light alone. From the resolved HDR image (pre-exposed) the
 * difference as the deck's I/F = pi L / E_sun (E_sun the meter's unoccluded sun at the camera): its share of the frame and
 * its percentiles. Pictures `<tag>-off.png`, `-on.png` and `-diff.png` (the difference x RINGSHINE_DIFF_GAIN, as display
 * levels) under out/screens/<RINGSHINE_ROUND>/ringshine/.
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/render-core/ringshine.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';
import { repoRoot } from '../integration/helpers';
import { exposureFromEv100 } from '../../../src/render/core/post/exposure';

const OUT = path.join(repoRoot, 'out', 'screens', process.env['RINGSHINE_ROUND'] ?? 'picture-stability-7', 'ringshine');
const RINGSHINE_DIFF_GAIN = 64;
const VIEWS: [string, { radii: number; phaseDeg: number; ring: { elevationDeg: number; azimuthDeg: number }; fovDeg: number }][] = [
  // (150 first: from there the camera is in the sun and the meter's sun at the camera is Saturn's sun; at 180 it stands in
  // the planet's shadow, where that is 0, and the I/F takes the sun of the view before.)
  ['saturn-night-15r-az150-el20', { radii: 15, phaseDeg: 0, ring: { elevationDeg: 20, azimuthDeg: 150 }, fovDeg: 9 }],
  ['saturn-night-15r-az180-el20', { radii: 15, phaseDeg: 0, ring: { elevationDeg: 20, azimuthDeg: 180 }, fovDeg: 9 }],
];

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
test.describe.configure({ timeout: 6 * 60_000 });
test.beforeAll(() => fs.mkdirSync(OUT, { recursive: true }));

interface Core {
  renderer: { exposureInfo(): { ev100: number }; meterInput(): { sunIlluminance: number } | null; setExposureOverride(ev: number | null): void; readHdrPixels(t: 'hdr' | 'resolved'): Promise<{ width: number; height: number; data: Float32Array }> };
  setStages(s: Record<string, boolean>): unknown;
}

/** A module that includes the chunk 'far_atmosphere', which no pipeline of the game includes yet: compiled on the page. */
const FAR_CHECK = `#include "far_atmosphere"
@group(1) @binding(0) var transmittanceLutCheck: texture_2d_array<f32>;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return vec4f(farShellTransmittance(transmittanceLutCheck, p.xyz, 0u), 1.0); }
`;

test('ringshine: Saturn\'s night side from 15 radii, the rings\' light off | on (request core-18)', async ({ page, pageLog }) => {
  await openPage(page, '/labs/giants/?giant=saturn&paused=1&hud=0&coredebug=1', { timeoutMs: 180_000 });
  await assertDiscreteGpu(page);
  const farErrors = await page.evaluate((code) => (globalThis as unknown as { __core: { compileErrors(w: string): Promise<string[]> } }).__core.compileErrors(code), FAR_CHECK);
  console.log(`[ringshine] the chunk far_atmosphere (request core-19) compiled on the page: ${farErrors.length === 0 ? 'no error' : JSON.stringify(farErrors)}`);
  expect(farErrors).toEqual([]);
  let eSun = 0;
  for (const [tag, view] of VIEWS) {
    await page.evaluate((v) => (window as unknown as { __giants: { view(v: unknown): void } }).__giants.view(v), view);
    await page.evaluate(() => void (globalThis as unknown as { __core: Core }).__core.setStages({ ringshine: true }));
    await page.evaluate(() => (globalThis as unknown as { __core: Core }).__core.renderer.setExposureOverride(null));
    await page.evaluate(() => window.__test!.setDeterministic(true));
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    await page.evaluate(() => window.__test!.renderExact!(16));
    const ev = await page.evaluate(() => (globalThis as unknown as { __core: Core }).__core.renderer.exposureInfo().ev100);
    eSun = Math.max(eSun, await page.evaluate(() => (globalThis as unknown as { __core: Core }).__core.renderer.meterInput()?.sunIlluminance ?? 0));
    await page.evaluate((v) => (globalThis as unknown as { __core: Core }).__core.renderer.setExposureOverride(v), ev);
    const lum: Record<string, Float32Array> = {};
    let width = 0;
    let height = 0;
    for (const arm of ['off', 'on'] as const) {
      await page.evaluate((on) => void (globalThis as unknown as { __core: Core }).__core.setStages({ ringshine: on }), arm === 'on');
      let held = { idle: false };
      for (let k = 0; k < 4 && !held.idle; k++) {
        await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 }).catch(() => undefined);
        held = await page.evaluate(() => window.__test!.renderExact!(16));
      }
      await page.screenshot({ path: path.join(OUT, `${tag}-${arm}.png`) });
      const px = await page.evaluate(async () => {
        const r = await (globalThis as unknown as { __core: Core }).__core.renderer.readHdrPixels('resolved');
        const y = new Float32Array(r.width * r.height);
        for (let i = 0; i < y.length; i++) y[i] = 0.2126 * r.data[i * 4]! + 0.7152 * r.data[i * 4 + 1]! + 0.0722 * r.data[i * 4 + 2]!;
        return { width: r.width, height: r.height, y: Array.from(y) };
      });
      width = px.width;
      height = px.height;
      lum[arm] = Float32Array.from(px.y);
    }
    // The difference as the deck's I/F: pi x (L_on - L_off) / E_sun, L = pre-exposed / exposure.
    const exposure = exposureFromEv100(ev);
    const iF: number[] = [];
    const diff = new PNG({ width, height });
    for (let i = 0; i < width * height; i++) {
      const d = (lum['on']![i]! - lum['off']![i]!) / exposure;
      const f = (Math.PI * d) / Math.max(eSun, 1e-9);
      if (f > 1e-4) iF.push(f);
      const level = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, (lum['on']![i]! - lum['off']![i]!) * RINGSHINE_DIFF_GAIN))));
      diff.data.set([level, level, level, 255], i * 4);
    }
    fs.writeFileSync(path.join(OUT, `${tag}-diff.png`), PNG.sync.write(diff));
    iF.sort((a, b) => a - b);
    const at = (q: number): string => (iF.length ? iF[Math.floor(q * (iF.length - 1))]!.toExponential(2) : '-');
    console.log(`[ringshine] ${tag}: EV ${ev.toFixed(3)}, E_sun ${eSun.toFixed(1)} lux; the rings' light on the deck over ${((100 * iF.length) / (width * height)).toFixed(2)} % of the frame (I/F > 1e-4): I/F p50 ${at(0.5)}, p90 ${at(0.9)}, p99 ${at(0.99)}, max ${at(1)} -> ${path.relative(repoRoot, path.join(OUT, tag))}-{off,on,diff}.png`);
    await page.evaluate(() => window.__test!.setDeterministic(false));
  }
  await page.evaluate(() => void (globalThis as unknown as { __core: Core }).__core.setStages({ ringshine: true }));
  await page.evaluate(() => (globalThis as unknown as { __core: Core }).__core.renderer.setExposureOverride(null));
  await expectNoErrors(page, pageLog);
});
