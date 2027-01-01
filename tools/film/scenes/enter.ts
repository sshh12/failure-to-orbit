/** How a camera's page gets into the shared universe, as a player does: title, callsign, craft, pad, launch. */
import type { Page } from '@playwright/test';
import { focusCraft, heroSettled, settle, waitMain, waitState } from '../../../tests/browser/app/menuDriver';

/** The full picture at its own size, and nothing on it that is there for tests. */
const QUERY = 'graphics=full&scale=1&governor=off&pilotlabel=0&capturepill=0';

export async function openTitle(page: Page, base: string, more = ''): Promise<void> {
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${base.replace(/\/$/, '')}/?${QUERY}${more}`);
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 120_000, polling: 200 });
  if (!(await page.evaluate(() => window.__test!.ready))) throw new Error(`the page did not start: ${JSON.stringify(await page.evaluate(() => window.__test!.errors)).slice(0, 400)}`);
  await page.waitForFunction(() => window.__test!.stores!()!.link.state === 'online', undefined, { timeout: 120_000, polling: 200 });
}

const press = async (page: Page, focus: string): Promise<void> => {
  await page.locator(`[data-focus="${focus}"]:not([aria-disabled="true"])`).first().click({ timeout: 60_000 });
  await settle(page, 6);
};

/** From the title onto the pad `<site>-<pad>`, in a craft of its own. `pause`: seconds each screen stands for somebody who watches. */
export async function toPad(page: Page, who: { callsign: string; vehicle: string; pad: string; pause?: number }): Promise<void> {
  const stand = (): Promise<void> => page.waitForTimeout((who.pause ?? 0) * 1000);
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  await stand();
  await press(page, 'launch');
  const callsign = page.locator('[data-focus="callsign"]');
  if (await callsign.isVisible()) {
    await callsign.fill(who.callsign);
    await stand();
    await press(page, 'callsign-confirm');
  }
  await waitState(page, 'deploy/vehicle');
  await heroSettled(page);
  await focusCraft(page, who.vehicle);
  await heroSettled(page);
  await stand();
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  const pad = page.locator(`[data-focus="pad-${who.pad}"]`);
  await pad.waitFor({ timeout: 60_000 });
  if (!(await pad.evaluate((e) => e.classList.contains('is-selected')))) await press(page, `pad-${who.pad}`);
  await heroSettled(page);
  await stand();
  if ((await page.evaluate(() => (window.__menu!.hooks() as { state: string }).state)) === 'deploy/pad') await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await stand();
  await press(page, 'launch-commit');
  await waitMain(page, 'flight', 240_000);
  await settle(page, 60);
}
