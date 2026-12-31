/**
 * What goes wrong under a player who flies, on the whole local stack: the ground cannot be read for a while, the browser
 * loses the graphics card, a frame of the game throws. She is back in her ship each time, or reads what to do.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import type { Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { key, settle, waitState } from '../app/menuDriver';
import { arrive, BOOT_MS, choosesCallsign, fliesShip, inFlight, leave, openShips, ops, press, SHOTS, test, type Player } from './players';

const last = (page: Page) => page.locator('#fatal.visible');
const ground = (page: Page) => page.evaluate(() => window.__app!.terrainResidency()!);

/** The browser's graphics process ends: every page's device is lost, as after a reset of the driver. */
async function loseTheCard(page: Page): Promise<void> {
  const cdp = await page.context().browser()!.newBrowserCDPSession();
  await cdp.send('Browser.crashGpuProcess' as never).catch(() => undefined);
  await cdp.detach().catch(() => undefined);
}

async function booted(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: BOOT_MS });
  expect(await page.evaluate(() => window.__test!.ready), 'the page starts without an error').toBe(true);
}

/** The page has been loaded anew and flies `vesselId` again, without a key pressed. */
async function backInShip(p: Player, vesselId: string): Promise<void> {
  await booted(p.page);
  await inFlight(p);
  expect(p.vesselId).toBe(vesselId);
}

test('a player gets over ground that does not load, a lost graphics card and a fault of the game', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const viewport = { width: 1600, height: 900 };
  const p = await arrive(browser, 'NELL', { viewport });
  const { page } = p;
  await press(page, 'launch');
  await choosesCallsign(p);
  await waitState(page, 'deploy/vehicle');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');

  // THE GROUND: not one byte of it can be read from here to half a minute into the flight.
  let refused = 0;
  const packs = /\/p\/[0-9a-f]{32}/;
  await page.route(packs, (route) => {
    refused++;
    return route.abort('connectionfailed');
  });
  await press(page, 'launch-commit');
  await inFlight(p);
  await page.waitForTimeout(30_000);
  await saveScreenshot(page, SHOTS, 'ground-away');
  const away = await ground(page);
  expect(refused).toBeGreaterThan(0);
  expect(away.resident, JSON.stringify(away)).toBeLessThan(away.wanted);
  await page.unroute(packs);
  // (As fine as beside a pad: the levels come in one under the other.)
  await expect.poll(async () => { const g = await ground(page); return g.resident === g.wanted ? g.residentLevel : -1; }, { timeout: 90_000 }).toBeGreaterThan(14);
  await settle(page, 60);
  await saveScreenshot(page, SHOTS, 'ground-back');
  await expect(last(page)).toHaveCount(0);

  // A ship of hers in orbit.
  const ownerId = await page.evaluate(() => {
    const s = window.__test!.state()!;
    return s.vessels.find((v) => v.id === s.activeVesselId)!.helm.accountId;
  });
  await key(page, 'Escape', 'flightMenu');
  await leave(p);
  const orbit = { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 40 };
  const { made } = await ops<{ made: { vesselId: string }[] }>('/ops/seed', { seeds: [{ form: 'vehicles', orbit, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId, name: 'Curlew' }] }] });
  const ship = made[0]!.vesselId;
  await openShips(p);
  await fliesShip(p, ship);

  // THE GRAPHICS CARD IS LOST: she stays in her ship, and the picture comes back on the page she is on.
  let loads = 0;
  page.on('load', () => loads++);
  const lostAndBack = async (): Promise<void> => {
    await page.evaluate(() => (document.documentElement.dataset['graphics'] = 'lost'));
    await loseTheCard(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset['graphics']), { timeout: 15_000 }).toBe('lite');
    await settle(page, 30);
  };
  await lostAndBack();
  expect(loads).toBe(0);
  expect(await page.evaluate(() => window.__test!.state()!.activeVesselId)).toBe(ship);
  await saveScreenshot(page, SHOTS, 'card-lost-back-in-ship');

  // A FAULT IN A FRAME, an hour after that: she reads that the ship flies on, and one key takes her back.
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 3_600_000;
  });
  const fault = (): Promise<void> => page.evaluate(() => { GPUQueue.prototype.submit = () => { throw new Error('a fault of the test'); }; });
  await fault();
  await expect(last(page)).toContainText(/Curlew.* is not lost/);
  await expect(last(page).getByRole('button')).toHaveText(/^Go back to Curlew/);
  await expect(last(page)).not.toContainText('a fault of the test');
  await saveScreenshot(page, SHOTS, 'fault-in-a-frame');
  await page.keyboard.press('Enter');
  await expect.poll(() => loads, { timeout: BOOT_MS }).toBe(1);
  await backInShip(p, ship);

  // THE CARD IS LOST FOR GOOD: no reload by itself, a word and a button instead. (Whether a page is given the card once more is
  // the browser's to say: it may keep it from every page until it is started again. Given and lost again within the minute, it
  // ends in the same words.)
  await page.evaluate(() => (document.documentElement.dataset['graphics'] = 'lost'));
  await loseTheCard(page);
  const picture = (): Promise<string | undefined> => page.evaluate(() => document.documentElement.dataset['graphics']);
  await expect.poll(async () => (await last(page).count()) > 0 || (await picture()) === 'lite', { timeout: 30_000 }).toBe(true);
  if ((await last(page).count()) === 0) await loseTheCard(page);
  await expect(last(page)).toContainText('The graphics card stopped answering');
  await saveScreenshot(page, SHOTS, 'card-lost-again');
  await page.waitForTimeout(3000);
  expect(loads).toBe(1);
  await last(page).getByRole('button').click();
  await expect.poll(() => loads, { timeout: BOOT_MS }).toBe(2);
  expect(p.errors).toEqual([]);
});
