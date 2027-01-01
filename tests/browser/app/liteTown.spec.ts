/**
 * A TOWN ON A PHONE, ON A REAL GPU: from outside, out of a window by day and along its doors, and ships with rooms, inside what a
 * frame may cost; and that no lamp is seen through a shut door. The looks are made here as a bake makes them. The pictures go to out/screens/lite.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/liteTown.spec.ts --project=functional
 */
import { execFileSync } from 'node:child_process';
import { devices, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { SceneId, SceneState } from '../../render/liteScenes';
import { appUrl, expect, pngDiff, saveScreenshot, test } from '../harness';
import type { Drawn, open } from './liteScenesPage';

/** The looks of the town and where the page finds them. */
const townPacks = (): Record<string, string> => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'tests/browser/app/townPacks.ts'], { encoding: 'utf8', maxBuffer: 1e7 }).trim().split('\n').at(-1)!) as Record<string, string>;

/** How bright a part of the picture is, 0..255; from, to: shares of its width and height. */
function brightness(picture: Buffer, [x0, y0]: readonly [number, number], [x1, y1]: readonly [number, number]): number {
  const { width, height, data } = PNG.sync.read(picture);
  let sum = 0;
  let n = 0;
  for (let y = Math.floor(y0 * height); y < y1 * height; y++) {
    for (let x = Math.floor(x0 * width); x < x1 * width; x++, n++) {
      const i = (y * width + x) * 4;
      sum += 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
    }
  }
  return sum / n;
}

test('a town and ships with rooms are inside a frame\'s cost inside and outside, a window shows the day, and no lamp shines through a shut door', async ({ browser }) => {
  test.setTimeout(540_000);
  const packs = townPacks();
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page: Page = await context.newPage();
  await page.goto(appUrl('/probe.html'));
  await page.evaluate(async (from) => {
    const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/app/liteScenesPage.ts`)) as { open: typeof open };
    Object.assign(window, { stage: await module.open(from) });
  }, packs);
  const picture = async (id: SceneId, name: string, state: SceneState = {}): Promise<Buffer> => {
    const drawn = await page.evaluate(([scene, how]) => (window as unknown as { stage: { draw(id: string, state: SceneState): Promise<Drawn> } }).stage.draw(scene, how), [id, state] as const);
    console.log(`${name}: ${JSON.stringify(drawn)}`);
    expect.soft(Math.max(drawn.draws, drawn.most.draws), name).toBeLessThan(150);
    expect.soft(Math.max(drawn.triangles, drawn.most.triangles), name).toBeLessThan(400_000);
    expect.soft(drawn.pipelines).toBeLessThanOrEqual(15);
    return (await saveScreenshot(page, 'lite', name)).buffer;
  };
  const pictures = new Map<string, Buffer>();
  for (const id of ['town', 'window', 'doors'] as const) pictures.set(id, await picture(id, id));

  const [shut, shutDark] = [await picture('doors', 'doors-shut', { shut: true }), await picture('doors', 'doors-shut-dark', { shut: true, dark: ['1-1', '1-2'] })];
  expect.soft(pngDiff(shut, shutDark).maxAbsDiff, 'the light of the next rooms through a shut door').toBeLessThanOrEqual(2);
  const openDark = await picture('doors', 'doors-dark', { dark: ['1-1', '1-2'] });
  expect.soft(pngDiff(pictures.get('doors')!, openDark).differingFraction, 'the next rooms through open doors').toBeGreaterThan(0.01);

  const window_ = pictures.get('window')!;
  const outdoors = brightness(window_, [0.46, 0.5], [0.54, 0.6]);
  const room = brightness(window_, [0.02, 0.1], [0.2, 0.9]);
  console.log(`by the window: outdoors ${outdoors.toFixed(0)}, the room ${room.toFixed(0)}`);
  for (const [what, x] of [['outdoors', outdoors], ['the room', room]] as const) {
    expect.soft(x, what).toBeGreaterThan(25);
    expect.soft(x, what).toBeLessThan(245);
  }

  // By night the room is as it was, and the ground outside is not seen but where light falls out.
  const night = await picture('window', 'window-night', { night: true });
  expect.soft(brightness(night, [0.46, 0.5], [0.54, 0.6]), 'outdoors by night').toBeLessThan(outdoors / 3);
  expect.soft(brightness(night, [0.02, 0.1], [0.2, 0.9]), 'the room by night').toBeGreaterThan(25);
  await picture('window', 'window-shutter', { shutters: true });
  await picture('town', 'town-night', { night: true });

  await picture('deck', 'deck');
  await picture('deck', 'deck-far', { far: 62 });
  await picture('deck', 'deck-night', { night: true });
  await picture('bridge', 'bridge');
  await picture('bridge', 'bridge-far', { far: 120 });
  // Overhead and underfoot there is the hangar, by the light of its own lamps, where outside there would be a black sky.
  for (const [name, state] of [['hangar', {}], ['hangar-night', { night: true }]] as const) {
    const hangar = await picture('hangar', name, state);
    expect.soft(brightness(hangar, [0.1, 0.02], [0.9, 0.25]), `${name}: overhead`).toBeGreaterThan(25);
    expect.soft(brightness(hangar, [0.1, 0.75], [0.9, 0.98]), `${name}: underfoot`).toBeGreaterThan(25);
  }
  const hangarDark = await picture('hangar', 'hangar-dark', { night: true, dark: ['fleet-carrier'] });
  expect.soft(brightness(hangarDark, [0.1, 0.02], [0.9, 0.25]), 'overhead without power').toBeLessThan(15);
  expect(await page.evaluate(() => (window as unknown as { stage: { said: string[] } }).stage.said)).toEqual([]);
  await context.close();
});
