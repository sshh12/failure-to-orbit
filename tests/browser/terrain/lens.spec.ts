/**
 * ANY LENS, FLOWN (request terrain-render-15): the two pages of the request at 2560 x 1440, the game's own page and
 * frame loop as the picture-stability round flew them (scale 1, governor off), with the terrain's counters and
 * pictures.
 *   - i-fov8: the lift-off page with the chase camera at fov 8; then a ground camera 6.6 km from LC-1, 20 m up, at
 *     fov 8 and at fov 4; then fov 55 (the game's own) on the same camera.
 *   - e-plume-night: the pad at night (warped until the sun is 20 degrees under the horizon), a ground camera 10 km
 *     from the pad, 20 m up, at fov 16, then the lift-off.
 * Asserted: no error of the page (window.__test.errors), no GPU validation error and no terrain error in the
 * console, frames made throughout. Printed: per view the fit's factor on K, the live demand, the free layers, what
 * waited and what was given up, the deepest level. Pictures: out/screens/second-site/lens/.
 * Run (it asserts no time and writes only its own directory):
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/terrain/lens.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, test, type PageLog } from '../harness';
import { repoRoot } from '../integration/helpers';

test.use({ viewport: { width: 2560, height: 1440 } });
test.describe.configure({ timeout: 9 * 60_000 });

const OUT = path.join(repoRoot, 'out', 'screens', 'second-site', 'lens');
const BASE = 'scale=1&governor=off&hud=0&mute=1&pilotlabel=0&capturepill=0&coredebug=1';
/** The pad of LC-1 (data/defs/sites/ka-lae.location.json). */
const PAD = { latDeg: 18.987556, lonDeg: -155.603239 };
const BAD = /GPU uncaptured error|Invalid CommandBuffer|write-write conflict|terrain:|pools too small/;

interface App {
  loading(): { active: boolean };
  frames(): number;
  brief(): { warpFactor: number; thrust: number; altitudeAsl: number };
  terrainStats(): { stream: Record<string, number>; bodies: Record<string, { deepestLevel: number; nodes: number }> };
}

async function revealed(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const a = (window as unknown as { __app?: App }).__app;
    return a !== undefined && !a.loading().active;
  }, undefined, { timeout: 300_000, polling: 250 });
}

/** `n` frames of the page's own loop; fails when the loop stops making frames. */
async function frames(page: Page, n: number): Promise<void> {
  const before = await page.evaluate(() => (window as unknown as { __app: App }).__app.frames());
  await page.evaluate((k) => window.__test!.waitFrames(k), n);
  const after = await page.evaluate(() => (window as unknown as { __app: App }).__app.frames());
  expect(after - before, 'frames made').toBeGreaterThanOrEqual(n);
}

async function look(page: Page, pageLog: PageLog, name: string): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  const t = await page.evaluate(() => (window as unknown as { __app: App }).__app.terrainStats());
  const s = t.stream;
  const errors = await page.evaluate(() => window.__test!.errors);
  const bad = pageLog.messages.filter((m) => BAD.test(m));
  console.log(
    `[lens] ${name}: factor on K ${s['lodScale']?.toFixed(3)}, demand ${s['demandTiles']} tiles / ${s['demandImages']} images, free ${s['freeTileLayers']} tile / ${s['freeImageLayers']} image layers, ready ${s['ready']}, waiting for a layer ${s['stalled']} (in all ${s['stalledTotal']}), given up ${s['droppedTotal']} + held ahead let go ${s['aheadDroppedTotal']}, uploaded ${s['uploadedTotal']}, evicted ${s['evictedTotal']}; earth deepest level ${t.bodies['earth']?.deepestLevel}, nodes ${t.bodies['earth']?.nodes}; page errors ${JSON.stringify(errors)}; bad console lines ${bad.length} -> ${path.relative(repoRoot, file)}`,
  );
  expect(errors, 'window.__test.errors').toEqual([]);
  expect(bad, 'GPU validation or terrain errors in the console').toEqual([]);
}

test('i-fov8: the lift-off page at fov 8, a ground camera at fov 8 and 4, then 55 (2560 x 1440)', async ({ page, pageLog }) => {
  await openPage(page, `/?scenario=lunar-direct&pilot=1&pilotwarp=0&view=chase&fov=8&${BASE}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  await frames(page, 600);
  await look(page, pageLog, 'i-fov8-chase-fov8');
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.045, lonDeg: pad.lonDeg + 0.0475, height: 20 }, fov: 8 }), PAD);
  await frames(page, 900);
  await look(page, pageLog, 'i-fov8-ground-fov8');
  await page.evaluate(() => window.__test!.setCinema!({ fov: 4 }));
  await frames(page, 900);
  await look(page, pageLog, 'i-fov8-ground-fov4');
  await page.evaluate(() => window.__test!.setCinema!({ fov: 55 }));
  await frames(page, 600);
  await look(page, pageLog, 'i-fov8-ground-fov55');
  console.log(`[lens] i-fov8: every console line ${JSON.stringify(pageLog.messages)}`);
});

/** The sun's elevation over the horizon at the active vessel, degrees. */
const SUN_ELEVATION =
  '(() => { const s = window.__test.state(); const v = s.vessels.find((x) => x.id === s.activeVesselId); const star = s.bodies.find((b) => b.id === s.starId); ' +
  'const n = (a) => { const l = Math.hypot(a.x, a.y, a.z); return { x: a.x / l, y: a.y / l, z: a.z / l }; }; const u = n(v.r); ' +
  'const d = n({ x: star.rRoot.x - v.rRoot.x, y: star.rRoot.y - v.rRoot.y, z: star.rRoot.z - v.rRoot.z }); return Math.asin(u.x * d.x + u.y * d.y + u.z * d.z) * 180 / Math.PI; })()';

test('e-plume-night: the pad at night from a ground camera 10 km away at fov 16, and the lift-off (2560 x 1440)', async ({ page, pageLog }) => {
  await openPage(page, `/?scenario=bench-pad-dawn&view=chase&fov=16&${BASE}`, { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await revealed(page);
  // Rails warp (WARP_LEVELS index 9) until the sun is 20 degrees under the horizon at the pad, then 1x.
  await page.evaluate(async (until) => {
    const t = window.__test!;
    const done = new Function(`return (${until});`) as () => boolean;
    if (done()) return;
    const r = t.commands!.setWarpLevel(9);
    if (!r.ok) throw new Error(`warp refused: ${r.reason ?? '?'}`);
    const t0 = performance.now();
    await new Promise<void>((resolve, reject) => {
      const tick = (): void => {
        if (done()) return resolve();
        if (performance.now() - t0 > 120_000) return reject(new Error('the night did not come in 120 s'));
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    t.commands!.setWarpLevel(0);
  }, `${SUN_ELEVATION} < -20`);
  await page.waitForFunction(() => (window as unknown as { __app: App }).__app.brief().warpFactor === 1, undefined, { timeout: 30_000 });
  await page.evaluate((pad) => window.__test!.setCinema!({ anchor: { bodyId: 'earth', latDeg: pad.latDeg + 0.063, lonDeg: pad.lonDeg + 0.0666, height: 20 }, fov: 16 }), PAD);
  await frames(page, 900);
  await look(page, pageLog, 'e-plume-night-ground-fov16');
  await page.evaluate(() => {
    window.__test!.setControls({ throttle: 1 });
    window.__test!.commands!.stage();
  });
  await page.waitForFunction(() => (window as unknown as { __app: App }).__app.brief().thrust > 0, undefined, { timeout: 60_000, polling: 'raf' });
  await frames(page, 900);
  await look(page, pageLog, 'e-plume-night-liftoff-fov16');
  console.log(`[lens] e-plume-night: every console line ${JSON.stringify(pageLog.messages)}`);
});
