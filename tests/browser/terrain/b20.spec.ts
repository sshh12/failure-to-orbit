/**
 * B20 of the trailer's feedback: ragged black blotches along the lunar terminator at low sun.
 * The image gate's checkpoint `lunar-orbit-low-sun` (100 km lunar orbit, the sun 8 degrees up ahead of the vessel) shows
 * them in its own reference. This takes that view, frame-exact, on the pages of the run (with
 * out/scratch/second-site/b2/at.mjs: pages of named commits, e.g. variants of the Moon's surface data), into
 * out/screens/second-site/b3-b20-<commit>/. Pictures only. Skipped unless B20 is set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { captureDeterministic, expect, openCheckpoint, test } from '../harness';

test.skip(!process.env.B20, 'set B20');

test('B20: the low lunar orbit at low sun, the checkpoint view', async ({ page }) => {
  test.setTimeout(10 * 60_000);
  await openCheckpoint(page, 'lunar-orbit-low-sun');
  const image = await captureDeterministic(page, 64, 300_000);
  const file = path.join(process.cwd(), 'out', 'screens', 'second-site', `b3-b20-${process.env.AT_COMMIT ?? 'head'}`, 'lunar-orbit-low-sun.png');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image);
  console.log(`[b20] ${file}`);
  // The same view with the terrain's casting into the sun's cascades off, then with the core's screen-space contact
  // shadow off instead (the blotches are speckled shadows in the lee of ridges: whose shadow).
  type W = Window & { __integration?: { handles: Record<string, unknown> }; __lab?: { renderer: { setContactShadow(p: { enabled: boolean }): void } } };
  type TerrainHandle = { debug: { setShadowCasting(v: boolean): void } };
  const terrainKey = await page.evaluate(() => Object.keys((window as W).__integration!.handles).find((k) => k.startsWith('terrain.')) ?? null);
  console.log(`[b20] the terrain's handle: ${terrainKey}`);
  if (terrainKey !== null) {
    await page.evaluate((key) => ((window as W).__integration!.handles[key] as TerrainHandle).debug.setShadowCasting(false), terrainKey);
    fs.writeFileSync(file.replace('.png', '-nocasting.png'), await captureDeterministic(page, 64, 300_000));
    await page.evaluate((key) => ((window as W).__integration!.handles[key] as TerrainHandle).debug.setShadowCasting(true), terrainKey);
  }
  await page.evaluate(() => (window as W).__lab!.renderer.setContactShadow({ enabled: false }));
  fs.writeFileSync(file.replace('.png', '-nocontact.png'), await captureDeterministic(page, 64, 300_000));
  await page.evaluate(() => (window as W).__lab!.renderer.setContactShadow({ enabled: true }));
  expect(await page.evaluate(() => window.__test!.errors), 'page errors').toEqual([]);
});
