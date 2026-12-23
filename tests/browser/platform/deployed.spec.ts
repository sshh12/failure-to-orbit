/**
 * The deployed site as a player meets it when the bucket with the ground is there, and when it refuses every request: the
 * mirror on the page's own host takes over, and the ship stands on its pad all the same. From the live page itself, for
 * the bucket answers no other origin. It leaves an account and a ship on the pad, which the game takes back.
 *
 *   DEPLOYED_GAME=https://failure-to-orbit-game.up.railway.app E2E_BASE_URL=https://failure-to-orbit.up.railway.app \
 *     node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/platform/deployed.spec.ts --project=functional
 */
import type { Browser } from '@playwright/test';
import { expect, saveScreenshot, test } from '../harness';
import { settle } from '../app/menuDriver';
import { arrive, launch } from '../multiplayer/players';

const GAME = process.env.DEPLOYED_GAME;
test.skip(!GAME, 'flies on the deployed game: set DEPLOYED_GAME and E2E_BASE_URL');
test.setTimeout(10 * 60_000);

interface PackList {
  mirrors: { objects?: Record<string, string>; base?: string }[];
}

for (const refused of [false, true]) {
  test(`the ship stands on real ground ${refused ? 'when the bucket refuses every request' : 'from the bucket'}`, async ({ browser }) => {
    const list = (await (await fetch(`${GAME}/packs.json`)).json()) as PackList;
    const bucket = new URL(Object.values(list.mirrors.find((m) => m.objects)!.objects!)[0]!).host;
    const mirror = new URL(list.mirrors.find((m) => m.base)!.base!, process.env.E2E_BASE_URL).href;
    const seen = { bucket: 0, bucketServed: 0, mirrorServed: 0 };
    const own = {
      newContext: async (options: Parameters<Browser['newContext']>[0]) => {
        const context = await browser.newContext(options);
        context.on('response', (r) => {
          if (new URL(r.url()).host === bucket) seen.bucketServed += r.ok() ? 1 : 0;
          else if (r.url().startsWith(mirror) && r.ok()) seen.mirrorServed++;
        });
        await context.route((url) => url.host === bucket, (route) => {
          seen.bucket++;
          return refused ? route.fulfill({ status: 403, headers: { 'access-control-allow-origin': '*' }, body: '' }) : route.continue();
        });
        return context;
      },
    } as unknown as Browser;
    const player = await arrive(own, `GROUND-${String(Date.now() % 1_000_000)}`);
    await launch(player, 0);
    await settle(player.page, 120);
    await saveScreenshot(player.page, 'platform', `deployed-${refused ? 'refused' : 'bucket'}`);
    console.log(refused ? 'refused' : 'bucket', JSON.stringify(seen));
    expect(seen.bucket).toBeGreaterThan(0);
    if (refused) {
      expect(seen.bucketServed).toBe(0);
      expect(seen.mirrorServed).toBeGreaterThan(0);
    } else expect(seen.bucketServed).toBeGreaterThan(0);
    expect(player.errors).toEqual([]);
    await player.page.context().close();
  });
}
