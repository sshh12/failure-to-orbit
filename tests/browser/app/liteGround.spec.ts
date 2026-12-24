/**
 * THE GROUND A PHONE DRAWS, ON A REAL GPU: driven and flown over in real time without a hole in it, and pictures of its shore from
 * the heights an arrival comes down through, of the ground at a craft's foot, and of a field of rocks. The pictures go to
 * out/screens/liteGround.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/liteGround.spec.ts --project=functional
 */
import { devices, type Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import type { Journey, open } from './liteGroundPage';

type Stage = Awaited<ReturnType<typeof open>>;
declare const window: Window & { stage: Stage };

async function stage(page: Page): Promise<void> {
  await page.goto(appUrl('/probe.html'));
  await page.evaluate(async () => {
    const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/app/liteGroundPage.ts`)) as { open: typeof open };
    Object.assign(window, { stage: await module.open() });
  });
}
const said = (page: Page): Promise<string[]> => page.evaluate(() => window.stage.said);

test('five kilometres of road and twenty of flight show no hole', async ({ browser }) => {
  test.setTimeout(900_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  await stage(page);
  for (const [speed, metres, high] of [[250, 20_000, 200], [15, 5_000, 2.2]] as const) {
    const j: Journey = await page.evaluate(([s, m, h]) => window.stage.travel(s, m, h), [speed, metres, high] as const);
    console.log(`${metres} m at ${speed} m/s: ${JSON.stringify(j)}`);
    await saveScreenshot(page, 'liteGround', `travel-${speed}`);
    expect.soft(j.looks).toBeGreaterThan(1_000_000);
    expect.soft(j.holes, `${speed} m/s`).toBe(0);
    expect.soft(j.most.triangles).toBeLessThan(400_000);
  }
  expect(await said(page)).toEqual([]);
  await context.close();
});

test('the shore, the ground at the foot of a craft and a field of rocks', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  await stage(page);
  const looks = [
    ['shore', 3, 60, 40],
    ['shore', 60, 400, 100],
    ['shore', 400, 2_000, 600],
    ['shore', 3_000, 8_000, 3_000],
    ['shore', 25_000, 60_000, 20_000],
    ['pad', 2, 12, 0],
    ['pad', 40, 100, 0],
    ['landing', 2, 25, 0],
    ['landing', 30, 80, 0],
  ] as const;
  for (const look of looks) {
    await page.evaluate(([where, high, ahead, from]) => window.stage.look(where, high, ahead, from), look);
    await saveScreenshot(page, 'liteGround', `${look[0]}-${look[1]}`);
  }
  expect(await said(page)).toEqual([]);
  await context.close();
});
