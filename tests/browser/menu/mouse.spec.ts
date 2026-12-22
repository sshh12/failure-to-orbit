/**
 * The deploy flow by mouse only (shell-menu): the pointer moves the focus (hover) and a click activates, from the
 * title to control on the pad, with the focus asserted at every step; Back by the prompt bar from every deploy
 * screen; the hub's tabs by click; the flight menu's Leave by click. Pictures in out/screens/shell-menu/.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/mouse.spec.ts --project=functional
 */
import type { Page } from '@playwright/test';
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

/** What the button at the foot says it does, and whether it still shows the Enter cap. */
const foot = (page: Page): Promise<{ text: string; enter: boolean }> =>
  page.evaluate(() => {
    const b = document.querySelector<HTMLElement>('.sh-rail-foot .sh-primary')!;
    const cap = b.querySelector<HTMLElement>('.sh-key');
    return { text: b.textContent!.replace(/\s+/g, ' '), enter: cap !== null && getComputedStyle(cap).visibility !== 'hidden' && cap.getClientRects().length > 0 && !cap.classList.contains('sh-key-off') };
  });

test('Enter does what the button with its cap says, wherever the pointer rests', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await click(page, 'launch', 'deploy/vehicle');
  const chosen = page.locator('.sh-list .is-selected');
  const craft = await chosen.getAttribute('data-focus');
  // The pointer stops on a row that is not the chosen one.
  await page.locator('.sh-rail-body [data-focus^="vehicle-"]:not(.is-selected)').nth(1).hover();
  await expect(chosen).toHaveAttribute('data-focus', craft!);
  expect((await foot(page)).enter).toBe(true);
  await press(page, 'Enter', 'deploy/pad');
  // The pad: the first offer stands, though another row lies under the pointer.
  const pad = await chosen.getAttribute('data-focus');
  await page.locator('.sh-rail-body [data-focus^="pad-"]:not(.is-selected):not([aria-disabled="true"])').first().hover();
  await expect(chosen).toHaveAttribute('data-focus', pad!);
  expect((await foot(page)).enter).toBe(true);
  await press(page, 'Enter', 'deploy/briefing');
  await press(page, 'Enter', 'transit');
  const sent = await page.evaluate(() => ({ request: window.__shell!.fixture.requests.at(-1)!, transit: window.__shell!.transit()! }));
  expect(pad).toContain(sent.request.pad);
  expect(sent.transit).toMatchObject({ site: sent.request.site, pad: sent.request.pad });
  await waitMain(page, 'flight');
  expect(`vehicle-${await page.evaluate(() => window.__shell!.lastTransit()!.vehicleId)}`).toBe(craft);
  await expectNoErrors(page, pageLog);
});

test('a row the pointer only rested on is not the chosen one when the player comes back to its screen', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free&resume=1');
  await press(page, 'Enter', 'hub/play');
  await click(page, 'launch', 'deploy/vehicle');
  const chosen = page.locator('.sh-list .is-selected');
  const restOn = async (rows: string): Promise<string> => {
    const kept = (await chosen.getAttribute('data-focus'))!;
    await page.locator(`.sh-list [data-focus^="${rows}"]:not(.is-selected):not([aria-disabled="true"])`).first().hover();
    return kept;
  };
  const craft = await restOn('vehicle-');
  await press(page, 'Enter', 'deploy/pad');
  const pad = await restOn('pad-');
  await press(page, 'Enter', 'deploy/briefing');
  await press(page, 'Escape', 'deploy/pad');
  await expect(chosen).toHaveAttribute('data-focus', pad);
  await press(page, 'Escape', 'deploy/vehicle');
  await expect(chosen).toHaveAttribute('data-focus', craft);
  await press(page, 'Escape', 'hub/play');
  await click(page, 'tab-ships', 'hub/ships');
  const ship = await restOn('ship-');
  await press(page, 'KeyE');
  await press(page, 'KeyQ', 'hub/ships');
  await expect(chosen).toHaveAttribute('data-focus', ship);
  await expectNoErrors(page, pageLog);
});

test('a row the keys went to is the one that is chosen, and Enter goes on with it', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  const chosen = page.locator('.sh-list .is-selected');
  const first = await chosen.getAttribute('data-focus');
  // The offered pad is read whole: the cue that the list goes on does not lie over it.
  const cue = page.locator('.sh-scrollbox[data-more="true"] > .sh-more');
  if ((await cue.count()) > 0) expect((await chosen.boundingBox())!.y + (await chosen.boundingBox())!.height).toBeLessThanOrEqual((await cue.boundingBox())!.y + 1);
  await press(page, 'ArrowDown');
  await expect(chosen).not.toHaveAttribute('data-focus', first!);
  const second = await chosen.getAttribute('data-focus');
  await waitFocus(page, second!);
  await press(page, 'Enter', 'deploy/briefing');
  await press(page, 'Enter', 'transit');
  expect(second).toContain((await page.evaluate(() => window.__shell!.fixture.requests.at(-1)!)).pad);
  await expectNoErrors(page, pageLog);
});

test('My Ships by a click on its tab: Enter flies the ship it names', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free&resume=1');
  await press(page, 'Enter', 'hub/play', 'launch');
  await click(page, 'tab-ships', 'hub/ships');
  expect(await foot(page)).toMatchObject({ text: expect.stringContaining('Fly this ship'), enter: true });
  await press(page, 'Enter', 'transit');
  await waitMain(page, 'flight');
  await expectNoErrors(page, pageLog);
});

test('a callsign confirmed before its check has answered goes on by itself', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free&identity=new');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'hub/play/identity', 'callsign');
  await page.locator('[data-focus="callsign"]').fill('heron-9');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/vehicle');
  await expect(page.locator('.sh-who')).toContainText('HERON-9');
  await expectNoErrors(page, pageLog);
});

test('going back takes back a callsign that still waited for its check: the next launch asks again', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free&identity=new');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'hub/play/identity', 'callsign');
  await page.locator('[data-focus="callsign"]').fill('heron-9');
  await page.keyboard.press('Enter');
  await press(page, 'Escape', 'hub/play');
  // (Longer than the check takes to answer.)
  await page.waitForTimeout(3000);
  expect((await hooks(page)).state).toBe('hub/play');
  await press(page, 'Enter', 'hub/play/identity', 'callsign');
  await page.waitForTimeout(1500);
  expect((await hooks(page)).state).toBe('hub/play/identity');
  await press(page, 'Enter', 'deploy/vehicle');
  await expectNoErrors(page, pageLog);
});
