/**
 * The deploy flow by mouse only (shell-menu): the pointer moves the focus (hover) and a click activates, from the
 * title to control on the pad, with the focus asserted at every step; Back by the prompt bar from every deploy
 * screen; the hub's tabs by click; the flight menu's Leave by click. Pictures in out/screens/shell-menu/.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/mouse.spec.ts --project=functional
 */
import { expect, expectNoErrors, test } from '../harness';
import { click, clickPrompt, hooks, openLab, press, shot, waitFocus, waitMain, waitState } from './menuPage';

test.setTimeout(15 * 60_000);

test('the deploy flow by mouse only, Back by the prompt bar, the tabs by click, Leave by click', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  // A click on the scene begins from the title.
  await page.mouse.click(Math.round(page.viewportSize()!.width * 0.7), Math.round(page.viewportSize()!.height * 0.5));
  await waitState(page, 'hub/play');
  for (const tab of ['hangar', 'ships', 'universe', 'settings', 'credits', 'play']) await click(page, `tab-${tab}`, `hub/${tab}`);
  await click(page, 'launch', 'deploy/vehicle');
  const vehicle = await page.locator('.sh-rail-body [data-focus^="vehicle-"]:not([aria-disabled="true"])').first().getAttribute('data-focus');
  await click(page, vehicle!, 'deploy/pad');
  await clickPrompt(page, 'Back', 'deploy/vehicle');
  await click(page, vehicle!, 'deploy/pad');
  const pad = await page.locator('.sh-rail-body [data-focus^="pad-"]:not([aria-disabled="true"])').first().getAttribute('data-focus');
  await click(page, pad!, 'deploy/briefing');
  await shot(page, 'mouse-briefing-1280');
  await clickPrompt(page, 'Back', 'deploy/pad');
  await click(page, pad!, 'deploy/briefing');
  await click(page, 'launch-commit', 'transit');
  await waitMain(page, 'flight');
  expect(await page.evaluate(() => ({ hidden: (document.querySelector('.sh-root') as HTMLElement).hidden, scrim: window.__shell!.hooks().scrimRects }))).toEqual({ hidden: true, scrim: 0 });
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  await click(page, 'fm-leave', 'leaving');
  await waitState(page, 'hub/play');
  // Back from the hub by the prompt bar reaches the title.
  await clickPrompt(page, 'Back', 'title');
  expect((await hooks(page)).spawn).not.toBe('queued');
  await expectNoErrors(page, pageLog);
});

test('the pointer passing over the craft list chooses nothing: a click does, and a second click goes on with it', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  const craft = page.locator('.sh-rail-body [data-focus^="vehicle-"]');
  const [first, second, third] = await Promise.all([0, 1, 2].map((i) => craft.nth(i).getAttribute('data-focus')));
  const chosen = page.locator('.sh-list .is-selected');
  await expect(chosen).toHaveAttribute('data-focus', first!);
  for (const passed of [second!, third!]) {
    await page.locator(`[data-focus="${passed}"]`).hover();
    await waitFocus(page, passed);
    await expect(chosen).toHaveAttribute('data-focus', first!);
  }
  await page.locator(`[data-focus="${third!}"]`).click();
  await expect(chosen).toHaveAttribute('data-focus', third!);
  expect((await hooks(page)).state).toBe('deploy/vehicle');
  await page.locator(`[data-focus="${second!}"]`).hover();
  await page.keyboard.press('ArrowUp');
  await expect(chosen).toHaveAttribute('data-focus', first!);
  await click(page, first!, 'deploy/pad');
  await expectNoErrors(page, pageLog);
});
