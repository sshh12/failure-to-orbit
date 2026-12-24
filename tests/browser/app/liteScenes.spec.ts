/**
 * WHAT A PHONE DRAWS, ON A REAL GPU: a craft on its pad, one in orbit, one on another body and forty in a field, with the game's own
 * ground and maps, inside what a frame may cost and without a word from the device. The pictures go to out/screens/lite.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/liteScenes.spec.ts --project=functional
 */
import fs from 'node:fs';
import { devices } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import type { Drawn, open } from './liteScenesPage';

const LIST = JSON.parse(fs.readFileSync('deploy/place-packs.json', 'utf8')) as { packs: Record<string, { hash: string }> };
const baked = Object.fromEntries(Object.entries(LIST.packs).flatMap(([of, { hash }]) => (fs.existsSync(`out/bake/packs/${hash}.pack`) ? [[of, `/out/bake/packs/${hash}.pack`]] : [])));

for (const from of ['the page', 'packs'] as const) {
  test(`a pad, an orbit, the Moon and forty craft are inside a frame's cost, looks from ${from}`, async ({ browser }) => {
    test.skip(from === 'packs' && !baked['far'], 'no packs are baked here');
    test.setTimeout(240_000);
    const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
    const page = await context.newPage();
    await page.goto(appUrl('/probe.html'));
    await page.evaluate(
      async (packs) => {
        const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/app/liteScenesPage.ts`)) as { open: typeof open };
        Object.assign(window, { stage: await module.open(packs) });
      },
      from === 'packs' ? baked : null,
    );
    for (const id of ['pad', 'orbit', 'moon', 'forty'] as const) {
      const drawn = await page.evaluate((scene) => (window as unknown as { stage: { draw(id: string): Promise<Drawn> } }).stage.draw(scene), id);
      console.log(`${id}, looks from ${from}: ${JSON.stringify(drawn)}`);
      await saveScreenshot(page, 'lite', `${id}-${from === 'packs' ? 'packs' : 'page'}`);
      expect.soft(drawn.draws, id).toBeLessThan(150);
      expect.soft(drawn.triangles, id).toBeLessThan(400_000);
      expect.soft(drawn.most.draws, `${id}, flown through`).toBeLessThan(150);
      expect.soft(drawn.most.triangles, `${id}, flown through`).toBeLessThan(400_000);
      expect.soft(drawn.pipelines).toBeLessThanOrEqual(15);
    }
    expect(await page.evaluate(() => (window as unknown as { stage: { said: string[] } }).stage.said)).toEqual([]);
    await context.close();
  });
}
