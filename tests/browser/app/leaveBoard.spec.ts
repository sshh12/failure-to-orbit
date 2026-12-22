/**
 * B33 (docs/qa/v2/trailer-platform-feedback.md; request app-integration-37), THE BOARD'S PICTURE AFTER A LEAVE: the
 * trailer's own repro on the menu path - the title, Launch with the craft the list opens on, the transit, the
 * hand-over, Esc, Leave, WITHOUT FLYING - then back to "Choose a pad": what the pad board says of the pad that was
 * flown to, and what the pads store says. THE LEAD'S LINE (2026-12-08): a craft that never flew and is left is rolled
 * back and its pad is free at once. Asserted soft (the pictures are taken either way): red until request
 * session-switch-12 (the LocalSession's `detach` leaves a never-flown craft on its pad; tests/unit/app/leaveUnflown).
 *
 * And, on the way, the lead's item 7 (the shell's specs that took "the first craft" and now meet the Pathfinder): the
 * turntable's hero and whether the craft the list opens on is taken apart by its key (X), with pictures.
 *
 * No time is asserted (class gpu-shared):
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/app/leaveBoard.spec.ts --project=functional
 * Pictures: out/screens/app-integration-1/leave-board-*.png (looked at).
 */
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test } from '../harness';
import { heroSettled, hooks, key, settle, waitMain } from './menuDriver';

test.setTimeout(12 * 60_000);

const SHOTS = 'app-integration-1';

const padRow = async (page: Page, padId: string): Promise<{ siteId: string; padId: string; state: string; vesselId: string | null } | null> =>
  page.evaluate((id) => (window.__test!.stores!()?.pads ?? []).find((p) => p.padId === id) ?? null, padId);

test('B33: the board after a craft that never flew is left from its pad (the trailer\'s repro), and the turntable of the craft the list opens on', async ({ page }) => {
  await openPage(page, '/?mute=1', { timeoutMs: 300_000 });
  await assertDiscreteGpu(page);
  await key(page, 'Enter', 'hub/play');
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);

  // ITEM 7: the turntable's hero for the craft the list opens on, and its stages taken apart by X.
  const onTurntable = await hooks(page);
  console.log(`leave-board: "Choose a craft" opens on ${onTurntable.focus}; the hero ${onTurntable.hero.subject}; the display craft ${onTurntable.display ? `${onTurntable.display.vehicleId} on ${onTurntable.display.padId}, explode ${onTurntable.display.explode}` : 'none'}`);
  await saveScreenshot(page, SHOTS, 'leave-board-1-turntable');
  await page.keyboard.press('KeyX');
  const apart = await page
    .waitForFunction(() => (window.__menu!.hooks() as { display: { explode: number } | null }).display?.explode === 1, undefined, { polling: 100, timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  const afterX = await hooks(page);
  console.log(`leave-board: X pressed: the display craft ${afterX.display ? `explode ${afterX.display.explode}, want ${afterX.display.want}` : 'none'}; taken apart: ${apart}`);
  await settle(page, 20);
  await saveScreenshot(page, SHOTS, 'leave-board-2-turntable-apart');
  expect.soft(apart, 'the craft the list opens on is taken apart by X').toBe(true);
  await page.keyboard.press('KeyX');
  await page.waitForFunction(() => ((window.__menu!.hooks() as { display: { explode: number } | null }).display?.explode ?? 0) === 0, undefined, { polling: 100, timeout: 15_000 }).catch(() => undefined);

  // The launch: the recommended pad, the briefing, the transit, the hand-over.
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, 'leave-board-3-board-before');
  await key(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
  await page.keyboard.press('Enter');
  await waitMain(page, 'transit', 30_000);
  await waitMain(page, 'flight', 240_000);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  const flight = await hooks(page);
  const pad = flight.lastTransit?.pad ?? '';
  const seated = await padRow(page, pad);
  console.log(`leave-board: flown to ${flight.lastTransit?.site}/${pad} in ${flight.flown}; the pads store before the leave: ${JSON.stringify(seated)}`);
  expect(seated?.state, 'a seat nobody has flown to: the pad is reserved').toBe('reserved');

  // Esc, "Leave the flight", without flying.
  let h = await key(page, 'Escape', 'flightMenu');
  for (let i = 0; i < 8 && h.focus !== 'fm-leave'; i++) h = await key(page, 'ArrowDown');
  expect(h.focus).toBe('fm-leave');
  // (The sentence the flight menu says of the leave, as it stands: src/shell/leaveOutcome.ts.)
  const said = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').match(/[^.]*(?:hangar|Practice keeps|stays on its pad|waits on its pad)[^.]*\.(?:[^.]*My Ships[^.]*\.)?/g) ?? []);
  console.log(`leave-board: the flight menu says of the leave: ${JSON.stringify(said)}`);
  await saveScreenshot(page, SHOTS, 'leave-board-4-flight-menu');
  await page.keyboard.press('Enter');
  await waitMain(page, 'hub', 60_000);
  await heroSettled(page);
  const atLeave = await padRow(page, pad);
  console.log(`leave-board: back at the hub; the pads store: ${JSON.stringify(atLeave)}`);

  // Back to the board.
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  const onBoard = await padRow(page, pad);
  const words = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').match(/Taken[^A-Z]{0,40}|Free now/g)?.slice(0, 6) ?? []);
  // The board's count of free pads as it says it, against the pads store's (builder 7, item 3: "the board's count right").
  const counted = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').match(/\d+\s*(?:of\s*\d+\s*)?(?:pads?\s*)?(?:free|taken)[^.·]{0,30}/gi)?.slice(0, 4) ?? []);
  const store = await page.evaluate(() => (window.__test!.stores!()?.pads ?? []).reduce((a, p) => ({ ...a, [p.state]: (a[p.state] ?? 0) + 1 }), {} as Record<string, number>));
  console.log(`leave-board: the board after the leave: the pads store ${JSON.stringify(onBoard)}; the board's words: ${JSON.stringify(words)}; its counts ${JSON.stringify(counted)}; the store's pads by state ${JSON.stringify(store)}`);
  await saveScreenshot(page, SHOTS, 'leave-board-5-board-after-leave');
  expect.soft(onBoard?.state, `the pad ${pad} is free at once after the leave (red until request session-switch-12)`).toBe('free');
});
