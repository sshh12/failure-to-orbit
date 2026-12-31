/**
 * The deployed site on a phone, by taps alone: from the title into a launch in the shared universe. Run it twice for a release:
 * once with the server awake, and once as the first visitor of a server that has gone to sleep (ten quiet minutes; `sleep` is
 * then the last of `sleep` and `wake` in its log). It leaves an account and a craft in flight.
 *
 *   DEPLOYED_GAME=https://failure-to-orbit-game.up.railway.app E2E_BASE_URL=https://failure-to-orbit.up.railway.app \
 *     node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/platform/deployedPhone.spec.ts --project=functional
 */
import { devices, type Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';

test.skip(!process.env.DEPLOYED_GAME, 'flies on the deployed game: set DEPLOYED_GAME and E2E_BASE_URL');

/** What the menu shows; a page that gave up says why. */
async function screen(page: Page): Promise<string> {
  const { gaveUp, state } = await page.evaluate(() => ({
    gaveUp: document.getElementById('fatal')?.classList.contains('visible') ? (window.__test?.errors ?? []).join('; ') : null,
    state: String((window.__menu?.hooks() as { state?: string } | undefined)?.state),
  }));
  expect(gaveUp, 'the page did not give up').toBeNull();
  return state;
}

test('a phone goes from the title to a climbing rocket by taps', async ({ browser }) => {
  test.setTimeout(3.5 * 60_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  const press = (focus: string): Promise<void> => page.locator(`[data-focus="${focus}"]`).first().tap({ timeout: 15_000 });
  await page.goto(appUrl('/'));
  // (The words let a tap through to the page behind them.)
  await page.getByTestId('begin').tap({ force: true, timeout: 60_000 });
  await expect.poll(() => screen(page), { timeout: 60_000 }).toBe('hub/play');
  await press('launch');
  const next = { 'hub/play/identity': 'callsign-confirm', 'deploy/vehicle': 'vehicle-go', 'deploy/pad': 'to-briefing', 'deploy/briefing': 'launch-commit' };
  for (const [state, button] of Object.entries(next)) {
    await expect.poll(() => screen(page), { timeout: 60_000 }).toBe(state);
    await press(button);
  }
  const thr = page.locator('.glass [data-slot]').filter({ hasText: 'Thr' }).first();
  await thr.waitFor({ state: 'visible', timeout: 90_000 });
  await screen(page);
  await saveScreenshot(page, 'platform', 'phone-pad');

  const box = (await thr.boundingBox())!;
  const fingers = await context.newCDPSession(page);
  const at = (up: number) => ({ touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height * (0.92 - 0.9 * up) }] });
  await fingers.send('Input.dispatchTouchEvent', { type: 'touchStart', ...at(0) });
  for (let i = 1; i <= 20; i++) await fingers.send('Input.dispatchTouchEvent', { type: 'touchMove', ...at(i / 20) });
  await fingers.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const height = (): Promise<number> => page.evaluate(() => window.__test!.state()!.readouts!.altitudeAsl);
  const start = await height();
  // (By its place: the glass takes the fingers of the whole screen, and its buttons are only drawn.)
  const stage = (await page.locator('.glass [data-slot]').filter({ hasText: 'Stage' }).first().boundingBox())!;
  await page.touchscreen.tap(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await expect.poll(async () => (await height()) - start, { timeout: 40_000 }).toBeGreaterThan(100);
  await saveScreenshot(page, 'platform', 'phone-climb');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});
