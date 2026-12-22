/**
 * RULE 10 INSIDE A PLANET's SHADOW (request core-21; round picture-stability 8, item 2): the giants' lab, Saturn, the three
 * views of the giants' case F5 (tests/browser/giants/acceptance.spec.ts) from inside the planet's shadow - 37 radii (fov
 * 12), 15 (30), 6 (60), the camera on the anti-sun meridian on the far side of the ring plane from the sun, so that it sees
 * the rings' unlit face (with the sun 17 degrees off the ring plane no camera farther than 3.4 radii sees the lit face
 * from inside the shadow; the unit case exposureLitHint.test.ts holds that one). Each view is settled as review 1 settled it (the meter at rest: the EV within 0.004 over 24 frames, at most
 * 14 rounds), then the screenshot. Per view: the settled EV and its target, what the meter took (its sun at the camera and
 * the sun of a told surface, `sunUnoccluded`; the rings' hint), its incident-light bound, and the pixels at 255 in all
 * three channels (the request's line: none). The review's line for the EV: 4 to 8.5. Pictures and measures.json under
 * out/screens/<RINGS_SHADOW_ROUND>/rings-shadow/.
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/render-core/ringsShadowMeter.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';
import { repoRoot } from '../integration/helpers';
import type { GiantView } from '../../../labs/giants/main';

const OUT = path.join(repoRoot, 'out', 'screens', process.env['RINGS_SHADOW_ROUND'] ?? 'picture-stability-8', 'rings-shadow');

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
test.describe.configure({ timeout: 10 * 60_000 });
test.beforeAll(() => fs.mkdirSync(OUT, { recursive: true }));

interface Lab {
  view(v: GiantView): void;
  placeCraft(ringRadiusKm: number | null, viewM?: number): number;
  app: { renderer: { exposureInfo(): { ev100: number; targetEv100: number; incident: number; incidentEv: number } } };
  giants: { status(): { bodyId: string; hint?: { luminance: number; coverage: number } | null }[] };
}
interface Core {
  renderer: { meterInput(): { sunIlluminance: number; sunVisibility: number; sunUnoccluded?: number; lit?: { luminance: number; coverage: number }[]; sunLitFraction?: number } | null };
}
const lab = (): Lab => (window as unknown as { __giants: Lab }).__giants;

/** Review 1's settle (the giants' acceptance spec): the meter at rest, then idle. */
async function settle(page: Page, max = 14): Promise<{ ev100: number; targetEv100: number; rounds: number }> {
  await page.waitForFunction(() => window.__test !== undefined && window.__test.isIdle(), undefined, { timeout: 180_000 });
  let prev = NaN;
  let rounds = 0;
  for (; rounds < max; rounds++) {
    await page.evaluate(() => window.__test!.waitFrames(24));
    const ev = await page.evaluate(() => (window as unknown as { __giants: Lab }).__giants.app.renderer.exposureInfo().ev100);
    if (Math.abs(ev - prev) < 0.004) break;
    prev = ev;
  }
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
  await page.evaluate(() => window.__test!.waitFrames(4));
  const e = await page.evaluate(() => (window as unknown as { __giants: Lab }).__giants.app.renderer.exposureInfo());
  return { ev100: e.ev100, targetEv100: e.targetEv100, rounds };
}

test("rule 10 inside Saturn's shadow: the rings settle within EV 4 to 8.5 and nothing burns (request core-21)", async ({ page, pageLog }) => {
  await openPage(page, '/labs/giants/?giant=saturn&paused=1&hud=0&coredebug=1', { timeoutMs: 180_000 });
  await assertDiscreteGpu(page);
  await page.evaluate(() => window.__test!.setDeterministic(true));
  const el = await page.evaluate(() => (window as unknown as { __giants: Lab }).__giants.placeCraft(null));
  const views: [string, GiantView][] = [
    // (F5's three: the camera at -el over the ring plane on the anti-sun meridian - in the planet's shadow, the unlit face.)
    ['shadow-r37', { radii: 37, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 12 }],
    ['shadow-r15', { radii: 15, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 30 }],
    ['shadow-r6', { radii: 6, phaseDeg: 0, ring: { elevationDeg: -el, azimuthDeg: 180 }, fovDeg: 60 }],
  ];
  const out: Record<string, unknown> = { sunElevationDeg: el, commit: process.env['FTO_HARNESS_COMMIT'] ?? null };
  for (const [name, view] of views) {
    await page.evaluate((v) => (window as unknown as { __giants: Lab }).__giants.view(v), view);
    const s = await settle(page);
    const file = path.join(OUT, `${name}.png`);
    const png = await page.screenshot();
    fs.writeFileSync(file, png);
    const pic = PNG.sync.read(png);
    let white = 0;
    let anyChannel = 0;
    let lumaSum = 0;
    for (let i = 0; i < pic.width * pic.height; i++) {
      const r = pic.data[i * 4]!;
      const g = pic.data[i * 4 + 1]!;
      const b = pic.data[i * 4 + 2]!;
      if (r === 255 && g === 255 && b === 255) white++;
      if (r === 255 || g === 255 || b === 255) anyChannel++;
      lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const meter = await page.evaluate(() => {
      const m = (globalThis as unknown as { __core: Core }).__core.renderer.meterInput();
      return m ? { sunIlluminance: m.sunIlluminance, sunVisibility: m.sunVisibility, sunUnoccluded: m.sunUnoccluded ?? null, lit: m.lit ?? null, sunLitFraction: m.sunLitFraction ?? null } : null;
    });
    const info = await page.evaluate(() => (window as unknown as { __giants: Lab }).__giants.app.renderer.exposureInfo());
    const hint = await page.evaluate(() => (window as unknown as { __giants: Lab }).__giants.giants.status().find((g) => g.bodyId === 'saturn')?.hint ?? null);
    const row = { view, ev: +s.ev100.toFixed(3), target: +s.targetEv100.toFixed(3), settleRounds: s.rounds, incident: +info.incident.toFixed(3), incidentEv: +info.incidentEv.toFixed(3), whitePixels: white, anyChannel255: anyChannel, meanLuma: +(lumaSum / (pic.width * pic.height)).toFixed(2), hint, meter };
    out[name] = row;
    console.log(`[rings-shadow] ${name}: EV ${row.ev} (target ${row.target}, ${s.rounds} rounds), incident ${row.incident} (${row.incidentEv} EV); pixels at 255 in all three channels ${white}, in any ${anyChannel}; mean luma ${row.meanLuma}; hint ${JSON.stringify(hint)}; the meter's sun at the camera ${meter?.sunIlluminance.toFixed(1)} lux x ${meter?.sunVisibility.toFixed(3)}, the told surface's ${meter?.sunUnoccluded?.toFixed(1) ?? '-'} lux`);
    expect.soft(s.ev100, `${name}: the settled EV`).toBeGreaterThanOrEqual(4);
    expect.soft(s.ev100, `${name}: the settled EV`).toBeLessThanOrEqual(8.5);
    expect.soft(white, `${name}: pixels at 255 in all three channels`).toBe(0);
  }
  fs.writeFileSync(path.join(OUT, 'measures.json'), JSON.stringify(out, null, 1));
  await expectNoErrors(page, pageLog);
});
