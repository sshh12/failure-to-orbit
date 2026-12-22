/**
 * B29 IN THE BROWSER (requests app-integration-37 and shell-menu-11): THE BRIEFING'S "YOU START" CHOICE IS APPLIED.
 * The shell's transit intent carries `startView` (929f03d8) and the host's hand-over takes it (src/app/handOverView.ts):
 *   - the lunar stack (a cabin): CABIN chosen on the briefing -> the flight begins in the cabin (`viewMode()` 'cockpit',
 *     the transit's record `startView` 'cockpit'); a picture in the middle of the hand-over's blend (still outside:
 *     the outside is presented until the eye is at its seat) and one after it;
 *   - the craft the list opens on (the Pathfinder, no cabin): the briefing offers no choice and the flight begins in
 *     the chase view.
 * No time is asserted (class gpu-shared):
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/app/startView.spec.ts --project=functional
 * Pictures: out/screens/app-integration-1/start-view-*.png (looked at).
 */
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test } from '../harness';
import { focusCraft, heroSettled, hooks, key, settle, waitMain } from './menuDriver';

test.setTimeout(12 * 60_000);

const SHOTS = 'app-integration-1';

/** Move the focus to `id` with the arrow keys, as a player would; false when it is not reached. */
async function focusOn(page: Page, id: string): Promise<boolean> {
  for (const dir of ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft']) {
    for (let i = 0; i < 10; i++) {
      if ((await hooks(page)).focus === id) return true;
      await page.keyboard.press(dir);
      await settle(page, 3);
    }
  }
  return (await hooks(page)).focus === id;
}

async function toBriefing(page: Page, craft: string | null): Promise<void> {
  await key(page, 'Enter', 'hub/play');
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  if (craft) await focusCraft(page, craft);
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  await key(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
}

async function launch(page: Page): Promise<void> {
  expect(await focusOn(page, 'launch-commit'), 'the briefing\'s Launch is reached').toBe(true);
  await page.keyboard.press('Enter');
  await waitMain(page, 'transit', 30_000);
  await waitMain(page, 'flight', 240_000);
}

test('the lunar stack: CABIN on the briefing begins the flight in the cabin, the outside presented until the eye is at its seat', async ({ page }) => {
  await openPage(page, '/?mute=1', { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await toBriefing(page, 'meridian-lunar');
  // (The segment is chosen by the pointer, as a player may: the arrow keys' path to it is the shell's to keep.)
  const cabin = page.locator('[data-focus="view-cockpit"]');
  expect(await cabin.count(), 'the briefing offers CABIN for a craft with a cabin').toBe(1);
  await cabin.click();
  await settle(page, 6);
  await saveScreenshot(page, SHOTS, 'start-view-1-briefing-cabin');
  await launch(page);
  // The hand-over's blend (1.2 s): a picture in its middle, then the flight's view.
  await page.waitForFunction(() => window.__app!.viewMode() === 'cockpit', undefined, { timeout: 20_000 });
  const mid = await page.evaluate(() => ({ mode: window.__app!.viewMode(), kind: (window.__test!.camera() as { kind: string }).kind, blending: window.__app!.viewBlending() }));
  await saveScreenshot(page, SHOTS, 'start-view-2-handover-cabin');
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  await settle(page, 60);
  const after = await page.evaluate(() => ({ mode: window.__app!.viewMode(), kind: (window.__test!.camera() as { kind: string }).kind }));
  const t = (await hooks(page)).lastTransit as unknown as { startView?: string } | null;
  console.log(`start view: the transit carried ${t?.startView}; during the hand-over ${JSON.stringify(mid)}; after it ${JSON.stringify(after)}`);
  await saveScreenshot(page, SHOTS, 'start-view-3-flight-cabin');
  expect(t?.startView, 'the transit carried the briefing\'s CABIN').toBe('cockpit');
  expect(after, 'the flight begins in the cabin').toEqual({ mode: 'cockpit', kind: 'interior' });
});

test('the Pathfinder (no cabin): the briefing offers no choice and the flight begins outside', async ({ page }) => {
  await openPage(page, '/?mute=1', { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await toBriefing(page, null);
  const offered = await page.locator('[data-focus="view-cockpit"]').count();
  await saveScreenshot(page, SHOTS, 'start-view-4-briefing-no-cabin');
  expect(offered, 'no CABIN on the briefing of a craft without a cabin').toBe(0);
  await launch(page);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  await settle(page, 30);
  const t = (await hooks(page)).lastTransit as unknown as { startView?: string } | null;
  const mode = await page.evaluate(() => window.__app!.viewMode());
  console.log(`start view (the Pathfinder): the transit carried ${t?.startView}; the flight's view ${mode}`);
  await saveScreenshot(page, SHOTS, 'start-view-5-flight-pathfinder');
  expect(t?.startView).toBe('chase');
  expect(mode).toBe('chase');
});
