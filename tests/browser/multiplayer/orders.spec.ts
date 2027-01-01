/**
 * Auto in the shared universe, on a phone held upright: a launch is given to the server, flies on under a page that is loaded anew, is
 * still listed there, and is called off.
 *
 *   npm run e2e:multiplayer -- orders.spec     (pictures: out/screens/multiplayer)
 */
import type { Locator, Page } from '@playwright/test';
import { waitState } from '../app/menuDriver';
import { expect, saveScreenshot } from '../harness';
import { arrive, BOOT_MS, flight, inFlight, SHOTS, test } from './players';

const PHONE = { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

/** A thumb where the control is seen. (The glass takes it for the controls that are drawn on it.) */
async function tap(page: Page, control: Locator): Promise<void> {
  await expect(control).toBeVisible();
  await control.scrollIntoViewIfNeeded();
  const at = (await control.boundingBox())!;
  await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
}

/** What is on the glass of the goals: all of it in reach, and as large as a fingertip. */
async function shown(page: Page, name: string): Promise<void> {
  await saveScreenshot(page, SHOTS, `orders-${name}`);
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('.goal button, .gstep button, .gstep-line')].flatMap((e) => {
      const r = e.getBoundingClientRect();
      const ok = r.width === 0 || getComputedStyle(e).visibility === 'hidden' || (Math.min(r.width, r.height) >= 43.5 && r.left >= 0 && r.right <= innerWidth);
      return ok ? [] : [`${e.textContent} is ${Math.round(r.width)} x ${Math.round(r.height)} at ${Math.round(r.left)}`];
    }),
  );
  expect(small).toEqual([]);
}

test('a launch is given to Auto, flies on while its page is loaded anew, and is called off from the list', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const p = await arrive(browser, 'WREN', { device: PHONE });
  const { page } = p;
  page.setDefaultTimeout(60_000);
  // (A phone's first launch is one card.)
  await page.locator('[data-focus="callsign-change"]').tap();
  await page.locator('[data-focus="callsign"]').fill(p.callsign);
  await page.locator('[data-focus="launch-commit"]').tap();
  await inFlight(p);
  const auto = page.locator('.glass [data-slot="auto"]');
  const panel = page.getByTestId('goal-panel');
  const step = page.getByTestId('goal-step');
  const height = async (): Promise<number> => {
    const f = await flight(page);
    return f.vessels.find((v) => v.id === f.mine)!.height;
  };

  await tap(page, auto);
  await expect(panel).toContainText('Where to?');
  await expect(panel).toContainText('Moon');
  await shown(page, 'sheet');
  await tap(page, page.locator('[data-row="body earth orbit"] .pick'));
  await expect(panel).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await expect(panel).toContainText(/to get there.*Riskiest part/);
  await expect(page.locator('[data-focus="goal-guide"]')).toHaveCount(0);
  await shown(page, 'plan');

  const ground = await height();
  await tap(page, page.locator('[data-focus="goal-auto"]'));
  await expect(step).toContainText('AUTO', { timeout: 60_000 });
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await height()) - ground, { timeout: 180_000 }).toBeGreaterThan(2000);
  await shown(page, 'flies');

  const ship = p.vesselId;
  await page.reload();
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: BOOT_MS });
  await page.locator('[data-focus="title-ships"]').tap();
  await waitState(page, 'hub/ships');
  // (Their only ship is chosen already.)
  await expect(page.locator(`[data-focus="ship-${ship}"]`)).toHaveClass(/is-selected/, { timeout: 60_000 });
  await page.locator('[data-focus="ship-resume"][aria-disabled="false"]').tap();
  await inFlight(p);
  expect(p.vesselId).toBe(ship);
  await expect(step).toContainText('AUTO', { timeout: 60_000 });
  await tap(page, page.locator('.gstep-line'));
  await expect(page.locator('.gstep .goal-legs')).toBeVisible();
  await shown(page, 'back');
  await tap(page, page.locator('.gstep [data-act="other"]'));
  const list = page.getByTestId('goal-list');
  await expect(list).toContainText(/Orbit Earth/);
  const callOff = list.getByRole('button');
  await callOff.scrollIntoViewIfNeeded();
  await shown(page, 'list');
  await tap(page, callOff);
  await expect(callOff).toHaveText('Sure?');
  // (It is read before it is answered: a second tap in a hurry is none.)
  await page.waitForTimeout(1000);
  await tap(page, callOff);
  await expect(list).toHaveCount(0, { timeout: 30_000 });
  await expect(step).toBeHidden();
  await shown(page, 'called-off');
  expect(p.errors).toEqual([]);
});
