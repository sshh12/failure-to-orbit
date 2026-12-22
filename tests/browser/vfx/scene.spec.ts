/**
 * vfx: THE EFFECTS BELONG TO THE SCENE THAT MADE THEM (a lift-off's exhaust cloud
 * stood on the pad of the next scene - the calibration's next shot, the menu's turntable, the player's first
 * craft - for the four minutes it lingers, and nothing aged while no vessel was in focus).
 *
 *  1. ANOTHER SCENE THROUGH THE SAME RENDERER: the pad scene is captured frame-exactly before its ignition; the
 *     lift-off is flown (the pad's cloud, the ice off the tanks, the plume and its trail); then the lab's
 *     session starts again on the same pad (`restartScene`: its clock back at the first instant, as a new
 *     flight's or the next scripted shot's is). Nothing of the old scene is left - no cloud, no particle, no
 *     trail, no light - and the picture is the picture of before the ignition, to the pixel.
 *  2. NOBODY IN FOCUS: after the lift-off every vessel is taken out of the scene. The ice that was shed goes on
 *     ageing by the scene's clock and is gone when its life is over (it stood frozen for as long as no vessel
 *     was in focus); the pad's cloud lingers by its own rule (a vessel that leaves does not take it away).
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/vfx/scene.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRealImage, captureReference, expect, expectNoErrors, imageDifference, pngStats, test } from '../harness';
import { openLab } from './helpers';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'out', 'screens', 'vfx');
test.setTimeout(10 * 60_000);

const stats = (page: import('@playwright/test').Page): Promise<Record<string, number>> => page.evaluate(() => window.__vfx!.feature.debug.stats());
/** Living particles, counted in the pool (PARTICLE_FLOATS = 24 floats each; index 7 is the life left). */
const alive = (page: import('@playwright/test').Page): Promise<number> =>
  page.evaluate(async () => {
    const pool = await window.__vfx!.feature.debug.readParticles();
    let n = 0;
    for (let i = 7; i < pool.length; i += 24) if (pool[i]! > 0) n++;
    return n;
  });

test('another scene through the same renderer holds nothing of the scene before: a new flight on the pad of a lift-off', async ({ page, pageLog }) => {
  await openLab(page, 'scene=pad');
  fs.mkdirSync(OUT, { recursive: true });
  const before = await captureReference(page, 64, 'the pad before its ignition');
  fs.writeFileSync(path.join(OUT, 'scene-pad-before-ignition.png'), before.image);
  assertRealImage(pngStats(before.image), 'the pad before its ignition', { minNonBlack: 0.3, minStd: 4, minBuckets: 20 });

  // The lift-off: ignition at 1 s, release at 4 s; at 9 s the stack is some 40 m up over its cloud.
  await page.evaluate(() => window.__vfx!.runTo(9));
  const flown = await stats(page);
  const flownAlive = await alive(page);
  const liftOff = await captureReference(page, 64, 'the lift-off');
  fs.writeFileSync(path.join(OUT, 'scene-pad-lift-off.png'), liftOff.image);
  expect(flown.smoke, "the pad's cloud stands").toBe(1);
  expect(flown.plumeInstances, 'the engines burn').toBeGreaterThan(0);
  expect(flownAlive, 'ice was shed at the release').toBeGreaterThan(100);
  expect(flown.lights, 'the plume lights the pad').toBeGreaterThan(0);
  const cloud = imageDifference(before.image, liftOff.image);
  expect(cloud.differingFraction, 'the lift-off is in the picture').toBeGreaterThan(0.05);

  // ANOTHER SCENE: the session starts again on the same pad.
  await page.evaluate(() => window.__vfx!.restartScene());
  await page.evaluate(() => window.__test!.waitFrames(4));
  const after = await stats(page);
  expect(after.sceneChanges! - flown.sceneChanges!, 'the feature took the new session for another scene, once').toBe(1);
  expect({ smoke: after.smoke, plumeInstances: after.plumeInstances, particles: after.particles, trailSegments: after.trailSegments, lights: after.lights, fireballs: after.fireballs, foam: after.foam, dustSheets: after.dustSheets }, 'nothing of the old scene is left').toEqual({
    smoke: 0,
    plumeInstances: 0,
    particles: 0,
    trailSegments: 0,
    lights: 0,
    fireballs: 0,
    foam: 0,
    dustSheets: 0,
  });
  expect(await alive(page), 'no particle of the old scene lives in the pool').toBe(0);
  const next = await captureReference(page, 64, 'the pad of the next scene');
  fs.writeFileSync(path.join(OUT, 'scene-pad-next-scene.png'), next.image);
  const d = imageDifference(before.image, next.image);
  fs.writeFileSync(path.join(OUT, 'scene-pad-next-scene.diff.png'), d.diff);
  console.log(`[vfx] the next scene against the pad before its ignition: ${Math.round(d.differingFraction * d.width * d.height)} of ${d.width * d.height} pixels differ (by up to ${d.maxAbs}); the lift-off against it: ${Math.round(cloud.differingFraction * cloud.width * cloud.height)} pixels`);
  expect(d.differingFraction, 'the next scene is the pad as it stood before the ignition, to the pixel').toBe(0);
  await expectNoErrors(page, pageLog);
});

test('with nobody in focus what was emitted goes on ageing by the scene\'s clock, and the cloud lingers by its own rule', async ({ page, pageLog }) => {
  await openLab(page, 'scene=pad');
  // Release at 4 s: the ice comes off the tanks (it lives 3 to 9 s).
  await page.evaluate(() => window.__vfx!.runTo(5.5));
  const at = await stats(page);
  const aliveAt = await alive(page);
  expect(aliveAt, 'ice was shed at the release').toBeGreaterThan(100);
  expect(at.smoke).toBe(1);

  await page.evaluate(() => window.__vfx!.removeVessels());
  // One second on: the ice still falls (nothing was dropped when the vessel left), and some of it has died.
  await page.evaluate(() => window.__vfx!.step(60));
  const soon = await stats(page);
  const aliveSoon = await alive(page);
  expect(soon.sceneChanges! - at.sceneChanges!, 'a vessel that leaves is not another scene').toBe(0);
  expect(soon.plumeInstances, 'nothing burns: the vessels are gone').toBe(0);
  expect(aliveSoon, 'the ice is still in the air a second after the vessel left').toBeGreaterThan(0);
  expect(aliveSoon, 'and has gone on ageing: fewer live than a second before').toBeLessThan(aliveAt);
  expect(soon.smoke, "the pad's cloud lingers").toBe(1);

  // Fifteen seconds on, past the longest life of the ice: none is left, in the pool or in the window the pass simulates.
  await page.evaluate(() => window.__vfx!.step(900));
  const late = await stats(page);
  expect(await alive(page), 'every particle has lived out its life with nobody in focus').toBe(0);
  expect(late.particles, 'the live window is empty').toBe(0);
  expect(late.smoke, "the pad's cloud still lingers (four minutes by its own rule)").toBe(1);
  console.log(`[vfx] nobody in focus: ${aliveAt} particles alive when the vessel left, ${aliveSoon} a second later, 0 after fifteen; the cloud lingers`);
  await expectNoErrors(page, pageLog);
});
