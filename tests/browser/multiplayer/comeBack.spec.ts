/**
 * What goes wrong under a player who flies, on the whole local stack: the ground cannot be read for a while, the browser
 * loses the graphics card, a frame of the game throws. She is back in her ship each time, or reads what to do.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import type { Page } from '@playwright/test';
import { expect, saveScreenshot, test } from '../harness';
import { hooks, key, settle, waitMain, waitState } from '../app/menuDriver';
import { arrive, BOOT_MS, choosesCallsign, flight, inFlight, leave, ops, press, SHOTS, type Player } from './players';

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
  for (let i = 0; i < 6 && (await hooks(page)).state !== 'hub/ships'; i++) await key(page, 'KeyE');
  await press(page, `ship-${ship}`);
  await inFlight(p);
  expect(p.vesselId).toBe(ship);

  // THE GRAPHICS CARD IS LOST: the page is loaded anew and she sits in her ship again.
  let loads = 0;
  page.on('load', () => loads++);
  await loseTheCard(page);
  await expect.poll(() => loads, { timeout: BOOT_MS }).toBe(1);
  await backInShip(p, ship);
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
  await expect.poll(() => loads, { timeout: BOOT_MS }).toBe(2);
  await backInShip(p, ship);

  // THE CARD IS LOST SOON AFTER: no reload by itself, a word instead, and the button leads to the menu, where the ship waits.
  await loseTheCard(page);
  await expect(last(page)).toContainText('The graphics card stopped answering');
  await saveScreenshot(page, SHOTS, 'card-lost-again');
  await last(page).getByRole('button').click();
  await expect.poll(() => loads, { timeout: BOOT_MS }).toBe(3);
  await booted(page);
  await settle(page, 60);
  expect((await hooks(page)).main).toBe('title');
  await page.keyboard.press('Enter');
  await waitMain(page, 'hub');
  await expect.poll(async () => (await flight(page)).link.state, { timeout: 60_000 }).toBe('online');
  await expect.poll(() => page.evaluate((id) => window.__test!.stores!()!.ships.some((s) => s.vesselId === id), ship), { timeout: 60_000 }).toBe(true);
  expect(p.errors).toEqual([]);
});
