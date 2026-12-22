/**
 * planet-render round 2, item 4: THE RINGS' SHADOW ON THE PLANET AND ON A CRAFT, in the frame's sun
 * visibility. Saturn's globe with the shadow at three elevations of the Sun over the ring plane (three dates), and a
 * test hull (the giants lab's placeCraft) moved through the shadow of the B ring, the Cassini division, the A ring and
 * beyond the rings at a fixed exposure: its brightness against the CPU twin's transmittance. Pictures and measures in
 * out/screens/planet-render/r2/ (shadow.json).
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, captureSettled, expect, expectNoErrors, openPage, test } from '../harness';

const DIR = path.resolve('out/screens/planet-render/r2');
const MEASURES = path.join(DIR, 'shadow.json');
const COMMIT = execSync('git rev-parse --short=8 HEAD').toString().trim();

function record(key: string, value: unknown): void {
  fs.mkdirSync(DIR, { recursive: true });
  const all = fs.existsSync(MEASURES) ? (JSON.parse(fs.readFileSync(MEASURES, 'utf8')) as Record<string, unknown>) : {};
  all[key] = value;
  fs.writeFileSync(MEASURES, JSON.stringify(all, null, 1));
}

async function save(page: Page, name: string, frames = 48): Promise<void> {
  const png = await captureSettled(page, frames);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${name}.png`), png);
}

// Three dates: the frozen session's own, and two with the Sun higher over the ring plane's northern face
// (seconds since J2000: 2017-05-01 near the northern solstice, 2012-01-01 between).
const DATES: { tag: string; ut: string }[] = [
  { tag: 'default', ut: '' },
  { tag: '2012', ut: '&ut=378648000' },
  { tag: '2017', ut: '&ut=546868800' },
];

for (const d of DATES) {
  test(`saturn: the rings' shadow on the globe (${d.tag})`, async ({ page, pageLog }) => {
    test.setTimeout(240_000);
    await openPage(page, `/labs/giants/?giant=saturn&paused=1&hud=0${d.ut}`);
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__test!.setDeterministic(true));
    const elevation = await page.evaluate(() => window.__giants!.placeCraft(null));
    const lit = Math.sign(elevation) || 1;
    // From the Sun's side of the ring plane, 40 degrees from the Sun: the shadow lies on the globe beyond the rings.
    await page.evaluate((lit) => window.__giants!.view({ radii: 9, phaseDeg: 0, ring: { elevationDeg: 22 * lit, azimuthDeg: 40 }, fovDeg: 22 }), lit);
    await save(page, `saturn-ring-shadow-globe-${d.tag}`);
    record(`globe-${d.tag}-${COMMIT}`, { sunElevationDeg: elevation, ev: await page.evaluate(() => window.__giants!.app.renderer.exposureInfo().ev100) });
    await expectNoErrors(page, pageLog);
  });
}

test("saturn: a craft's hull through the rings' shadow (B ring, Cassini division, A ring, beyond), at one exposure", async ({ page, pageLog }) => {
  test.setTimeout(240_000);
  await openPage(page, '/labs/giants/?giant=saturn&paused=1&hud=0&stars=0');
  await assertDiscreteGpu(page);
  await page.evaluate(() => window.__test!.setDeterministic(true));
  await page.evaluate(() => window.__giants!.app.renderer.setExposureOverride(8.5));
  const rows: unknown[] = [];
  for (const [tag, km] of [['b-ring', 105000], ['cassini-division', 119500], ['a-ring', 128000], ['beyond', 142000]] as const) {
    const elevation = await page.evaluate((km) => window.__giants!.placeCraft(km), km);
    await save(page, `saturn-ring-shadow-craft-${tag}`, 32);
    const m = await page.evaluate(async () => {
      const lab = window.__giants!;
      const f = lab.app.renderer.frameContext!;
      const [w, h] = f.renderSize;
      const lum = await lab.readLuminance({ x: Math.floor(w / 2) - 40, y: Math.floor(h / 2) - 40, width: 80, height: 80 });
      let y = 0;
      let n = 0;
      for (let k = 0; k < lum.width * lum.height; k++) {
        const v = 0.2126 * lum.data[k * 4]! + 0.7152 * lum.data[k * 4 + 1]! + 0.0722 * lum.data[k * 4 + 2]!;
        if (v > 0) {
          y += v;
          n++;
        }
      }
      return { meanLuminance: y / Math.max(n, 1), pixels: n };
    });
    rows.push({ tag, ringRadiusKm: km, sunElevationDeg: elevation, ...m });
  }
  const beyond = (rows[3] as { meanLuminance: number }).meanLuminance;
  const out = rows.map((r) => ({ ...(r as object), shareOfBeyond: (r as { meanLuminance: number }).meanLuminance / beyond }));
  record(`craft-${COMMIT}`, out);
  // The B ring is opaque (optical depth 1-5): its shadow is deep; the division passes most of the light.
  expect((out[0] as { shareOfBeyond: number }).shareOfBeyond).toBeLessThan(0.2);
  expect((out[1] as { shareOfBeyond: number }).shareOfBeyond).toBeGreaterThan(0.5);
  await expectNoErrors(page, pageLog);
});
