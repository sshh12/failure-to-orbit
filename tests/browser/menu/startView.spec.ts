/**
 * Request shell-menu-11 (the trailer's B29), FLOWN (menu-round, item 5; built in 929f03d8, unit-proven by
 * tests/unit/shell/startView.test.ts): EVERY TRANSIT INTENT CARRIES THE VIEW ITS FLIGHT BEGINS IN. A craft with a
 * cabin is offered OUTSIDE | CABIN in the briefing and the launch carries the choice; a craft without one (the
 * Azimuth Pathfinder, the craft the list opens on) is offered no choice, the briefing says "Outside: this craft has no
 * cabin.", and its launch carries 'chase' whatever the stored preference is. On the shell's lab (its transit keeps
 * the intent: `lastTransit().startView`); the APP's hand-over into the cabin is the app's spec.
 *
 * No time is asserted (class gpu-shared):
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/menu/startView.spec.ts --project=functional
 * Pictures: out/screens/shell-menu/startview-*.png (looked at).
 */
import type { Page } from '@playwright/test';
import { expect, expectNoErrors, test } from '../harness';
import { click, heroSettled, openLab, press, shot, waitMain, waitState } from './menuPage';

test.setTimeout(12 * 60_000);

const transitOf = (page: Page) => page.evaluate(() => window.__shell!.lastTransit());
const storedView = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('fto.menu.v1') ?? '{}') as { startView?: string }).startView ?? null);

/**
 * From "Choose a craft", the craft `vehicleId` - the next row by `key` when the focus is not on it - by the keyboard
 * only (runs g2 and g3: a click leaves the pointer over the rail, where the pad screen's site cards then take the
 * focus), the pad offered first, its briefing.
 */
async function toBriefing(page: Page, vehicleId: string, key: 'ArrowDown' | 'ArrowUp'): Promise<void> {
  const row = `vehicle-${vehicleId}`;
  if ((await page.evaluate(() => window.__shell!.hooks().focus)) !== row) await press(page, key, undefined, row);
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await heroSettled(page, 20);
  await heroSettled(page, 20);
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await heroSettled(page, 20);
}

test('the transit intent carries the start view: the CABIN chosen for a craft with one; OUTSIDE, with no choice offered, for the Pathfinder', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  // A craft with a cabin (the Kestrel LF).
  await toBriefing(page, 'solstice-kestrel', 'ArrowDown');
  expect(await page.locator('[data-focus="view-chase"]').count(), 'OUTSIDE is offered').toBe(1);
  expect(await page.locator('[data-focus="view-cockpit"]').count(), 'CABIN is offered').toBe(1);
  await click(page, 'view-cockpit');
  await expect(page.locator('[data-focus="view-cockpit"]')).toHaveAttribute('aria-pressed', 'true');
  await shot(page, 'startview-1-cabin-briefing');
  await click(page, 'launch-commit', 'transit');
  await waitMain(page, 'flight', 240_000);
  const cabin = (await transitOf(page))!;
  console.log(`startview: ${cabin.vehicleId} to ${cabin.site}/${cabin.pad}, the intent's startView ${cabin.startView}; stored ${await storedView(page)}`);
  expect([cabin.vehicleId, cabin.startView]).toEqual(['solstice-kestrel', 'cockpit']);
  expect(await storedView(page)).toBe('cockpit');

  // Back to the menu, and the Pathfinder: no choice, and outside whatever is stored.
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  for (const id of ['fm-settings', 'fm-controls', 'fm-rules', 'fm-leave']) await press(page, 'ArrowDown', undefined, id);
  await press(page, 'Enter', 'leaving');
  await waitState(page, 'hub/play');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await toBriefing(page, 'azimuth-pathfinder', 'ArrowUp');
  expect(await page.locator('[data-focus="view-chase"], [data-focus="view-cockpit"]').count(), 'no OUTSIDE | CABIN for a craft without a cabin').toBe(0);
  await expect(page.locator('.sh-rail')).toContainText('Outside: this craft has no cabin.');
  await shot(page, 'startview-2-no-cabin-briefing');
  await press(page, 'Enter', 'transit');
  await waitMain(page, 'flight', 240_000);
  const outside = (await transitOf(page))!;
  console.log(`startview: ${outside.vehicleId} to ${outside.site}/${outside.pad}, the intent's startView ${outside.startView}; stored ${await storedView(page)}`);
  expect([outside.vehicleId, outside.startView]).toEqual(['azimuth-pathfinder', 'chase']);
  expect(await storedView(page), 'the preference is kept').toBe('cockpit');
  await expectNoErrors(page, pageLog);
});
