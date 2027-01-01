/**
 * THE MENU BEFORE THE SCENE: the title's key and every screen behind it work before the page has a renderer; a launch
 * chosen then can be called off, and one that stands is flown when the scene is there. The renderer's program reaches the page
 * when the test says so, as over a slow line, so that "before" does not hang on how fast the machine is.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/earlyKey.spec.ts --project=functional
 */
import type { Page } from '@playwright/test';
import { appUrl, assertDiscreteGpu, expect, expectNoErrors, saveScreenshot, test } from '../harness';
import { waitMain, waitState } from './menuDriver';

test.setTimeout(12 * 60_000);

/** A card builds the picture of a page for some seconds after that is closed, and the next page waits only so long for its answer before it opens without one. */
test.beforeEach(async ({ browser }) => {
  const before = await browser.newPage();
  await before.goto(appUrl('/defs/'));
  await before.evaluate(async () => void (await navigator.gpu.requestAdapter()));
  await before.close();
});

const seat = (page: Page): Promise<{ seat: string | null; vessels: number }> =>
  page.evaluate(() => {
    const s = window.__test!.state()!;
    return { seat: s.activeVesselId, vessels: s.vessels.length };
  });

async function toBriefing(page: Page): Promise<void> {
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/vehicle');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
}

async function launch(page: Page): Promise<void> {
  await page.locator('[data-focus="launch-commit"]:not([aria-disabled="true"])').first().click({ timeout: 60_000 });
  await waitMain(page, 'transit');
}

test('a launch chosen before the page has a renderer is called off, chosen again, and flown when the scene is there', async ({ page, pageLog }) => {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => (give = resolve));
  await page.route(/\/src\/app\/litePicture\.ts/, async (route) => {
    await given;
    await route.continue();
  });
  await page.goto(appUrl('/?mute=1'));
  await page.locator('[data-testid="begin"]').waitFor({ state: 'visible', timeout: 120_000 });
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  await toBriefing(page);
  await launch(page);
  await saveScreenshot(page, 'start', 'early-launch');
  // The way back is offered after 20 s; the request has gone nowhere yet and is withdrawn at once.
  await page.locator('text=Back to the menu').first().waitFor({ state: 'visible', timeout: 60_000 });
  await page.keyboard.press('Escape');
  await waitMain(page, 'deploy', 5000);
  await saveScreenshot(page, 'start', 'early-launch-called-off');
  await waitState(page, 'deploy/pad');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await launch(page);
  give();
  await waitMain(page, 'flight', 300_000);
  await assertDiscreteGpu(page);
  const times = await page.evaluate(() => window.__app!.bootTimeline());
  expect(times.play, "the title's key came before the first frame of the scene").toBeLessThan(times.firstFrame!);
  const flown = await seat(page);
  expect(flown.seat).not.toBeNull();
  expect(flown.vessels, 'one launch was flown, not the one called off as well').toBe(1);
  await saveScreenshot(page, 'start', 'early-launch-flight');
  await expectNoErrors(page, pageLog);
});

test('a practice launch whose ground does not come is called off from the way down, and nobody is seated when it does', async ({ page }) => {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => (give = resolve));
  // The finest level of the heights a craft is flown over: what a page asks for behind the coarse ones.
  let held = 0;
  await page.context().route(/\/tiles\/[^/]+\/height\/\d\/3\//, async (route) => {
    held++;
    await given;
    await route.continue();
  });
  await page.goto(appUrl('/?mute=1'));
  await page.locator('[data-testid="begin"]').waitFor({ state: 'visible', timeout: 120_000 });
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  await toBriefing(page);
  await launch(page);
  await page.waitForFunction(() => (window.__app?.frames() ?? 0) > 60, undefined, { timeout: 200_000 });
  await page.locator('text=Back to the menu').first().waitFor({ state: 'visible', timeout: 120_000 });
  expect(held, 'heights of the whole body are kept from the page').toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await waitMain(page, 'deploy', 5000);
  give();
  await page.waitForFunction(() => window.__app!.arrivals().some((r) => r.what.startsWith('the rest of') && r.inAt !== null), undefined, { timeout: 120_000 });
  await page.evaluate(() => window.__test!.waitFrames(120));
  expect(await seat(page)).toEqual({ seat: null, vessels: 0 });
  await saveScreenshot(page, 'start', 'practice-called-off');
});
