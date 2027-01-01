/**
 * PEOPLE ON A PHONE, ON A REAL GPU: on a deck, at the tables of a town, adrift beside a craft and on foot on another body, each of them in
 * the picture where they are, inside what a frame may cost. The pictures go to out/screens/lite.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/litePeople.spec.ts --project=functional
 */
import { execFileSync } from 'node:child_process';
import { devices } from '@playwright/test';
import { PNG } from 'pngjs';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import type { DrawnPeople, open } from './liteScenesPage';

/** Half of what is looked at of somebody, m: their chest. */
const [WIDE, HIGH] = [0.12, 0.15];

/** The share of a part of two pictures in which they are not alike. */
function unlike(a: PNG, b: PNG, [x0, y0]: readonly [number, number], [x1, y1]: readonly [number, number]): number {
  let other = 0, all = 0;
  for (let y = Math.max(0, Math.floor(y0 * a.height)); y < Math.min(a.height, y1 * a.height); y++) {
    for (let x = Math.max(0, Math.floor(x0 * a.width)); x < Math.min(a.width, x1 * a.width); x++, all++) {
      const i = (y * a.width + x) * 4;
      if ([0, 1, 2].some((k) => Math.abs(a.data[i + k]! - b.data[i + k]!) > 6)) other++;
    }
  }
  return all === 0 ? NaN : other / all;
}

test('people stand, walk, sit and float where they are, inside a frame\'s cost', async ({ browser }) => {
  test.setTimeout(540_000);
  const packs = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'tests/browser/app/townPacks.ts'], { encoding: 'utf8', maxBuffer: 1e7 }).trim().split('\n').at(-1)!) as Record<string, string>;
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  await page.goto(appUrl('/probe.html'));
  await page.evaluate(async (from) => {
    const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/app/liteScenesPage.ts`)) as { open: typeof open };
    Object.assign(window, { stage: await module.open(from) });
  }, packs);
  for (const name of ['deck', 'deck-far', 'deck-eyes', 'mess', 'mess-night', 'adrift', 'on-foot'] as const) {
    const drawn = await page.evaluate((scene) => (window as unknown as { stage: { people(name: string): Promise<DrawnPeople> } }).stage.people(scene), name);
    console.log(`${name}: ${JSON.stringify(drawn)}`);
    const there = PNG.sync.read((await saveScreenshot(page, 'lite', `people-${name}`)).buffer);
    expect.soft(drawn.draws, name).toBeLessThan(150);
    expect.soft(drawn.triangles, name).toBeLessThan(400_000);
    await page.evaluate(() => (window as unknown as { stage: { empty(): Promise<void> } }).stage.empty());
    const gone = PNG.sync.read((await saveScreenshot(page, 'lite', `people-${name}-gone`)).buffer);
    const { width, height } = there;
    const inside = (s: { x: number; y: number } | null): boolean => s !== null && s.x > 0.02 && s.x < 0.98 && s.y > 0 && s.y < 0.97;
    if (name === 'on-foot') expect(drawn.at.filter((a) => inside(a.shade)).length, 'somebody\'s shadow is in the picture').toBeGreaterThan(0);
    for (const { id, x, y, metre, shade } of drawn.at) {
      const [w, h] = [(WIDE * metre * height) / width, HIGH * metre];
      expect.soft(unlike(there, gone, [x - w, y - h], [x + w, y + h]), `${name}: ${id}`).toBeGreaterThan(0.5);
      // (The ground lies flat before the eye.)
      if (shade && inside(shade)) expect.soft(unlike(there, gone, [shade.x - w, shade.y - h / 8], [shade.x + w, shade.y + h / 8]), `${name}: the shadow of ${id}`).toBeGreaterThan(0.5);
    }
    // One's own boots and hands.
    if (name === 'deck-eyes') expect.soft(unlike(there, gone, [0.3, 0.2], [0.7, 1]), name).toBeGreaterThan(0.1);
  }
  expect(await page.evaluate(() => (window as unknown as { stage: { said: string[] } }).stage.said)).toEqual([]);
  await context.close();
});
