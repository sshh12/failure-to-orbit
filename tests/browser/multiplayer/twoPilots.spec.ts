/**
 * Two players in the shared universe, on the whole local stack: the server process, Postgres and the built page.
 * Two browser contexts of one Chrome, each with its own account, launch from two pads and see each other; one reloads
 * in flight and gets its ship back; the server restarts and both fly on; one leaves its ship and takes it up again from
 * My Ships; the other loses its ship and flies again.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import { expect, openPage, saveScreenshot } from '../harness';
import { heroSettled, hooks, key, settle, waitState } from '../app/menuDriver';
import { arrive, BOOT_MS, control, fliesShip, flight, inFlight, launch, leave, openShips, press, sees, SHOTS, test, type Player } from './players';

/** `b`'s ship as `a` sees it: its distance from the body's centre, m. */
const heightOf = async (a: Player, b: Player): Promise<number> => (await flight(a.page)).vessels.find((v) => v.id === b.vesselId)?.height ?? NaN;

/** Full throttle and ignition (attitude hold is on already); then `a` sees `b` climb. */
async function climbs(a: Player, b: Player): Promise<void> {
  const ground = await heightOf(a, b);
  await b.page.bringToFront();
  await expect.poll(() => b.page.evaluate(() => window.__test!.state()!.readouts.sasEnabled), { timeout: 15_000, message: 'attitude hold at hand-over' }).toBe(true);
  for (const key of ['c', ' ']) {
    await b.page.keyboard.press(key);
    await settle(b.page, 10);
  }
  await expect.poll(async () => (await heightOf(a, b)) - ground, { timeout: 60_000, message: `${a.callsign} sees ${b.callsign} climb` }).toBeGreaterThan(300);
}

/** `p` cuts the engines just off the pad, loses the ship, and flies the next one from the card that says so. */
async function losesAndFliesAgain(p: Player, watcher: Player): Promise<void> {
  const { page } = p;
  const lost = p.vesselId;
  await climbs(watcher, p);
  // The key that would end the flight is asked about once; the engines burn on until it is pressed again.
  await page.keyboard.press('x');
  await expect(page.locator('.hud:not(.hud-warm) .toasts')).toContainText(/fall back to the ground\. Press X once more/);
  expect(await page.evaluate(() => window.__test!.state()!.readouts.throttle)).toBe(1);
  await saveScreenshot(page, SHOTS, `${p.callsign}-asked-before-the-cut`);
  await page.keyboard.press('x');
  const card = page.locator('.hud .failed');
  await expect(card).toBeVisible({ timeout: 120_000 });
  await expect(card).toContainText('SHIP LOST');
  await settle(page, 30);
  await saveScreenshot(page, SHOTS, `${p.callsign}-lost`);
  await card.getByText('Fly again').click();
  await expect.poll(async () => ((await flight(page)).mine ?? lost) !== lost, { timeout: 180_000, message: 'another ship' }).toBe(true);
  await inFlight(p);
  expect(p.vesselId).not.toBe(lost);
  await expect(card).toBeHidden();
  await expect(page.locator('.hud [data-testid="guide"]')).toBeVisible();
  // Nothing that was said of the lost ship is read over the new one.
  await expect(page.locator('.hud:not(.hud-warm) .toasts')).not.toContainText('destroyed');
  await saveScreenshot(page, SHOTS, `${p.callsign}-flies-again`);
  // Auto asks where to, and flies it off the pad over the network.
  const panel = page.getByTestId('goal-panel');
  await page.keyboard.press('F4');
  await expect(panel).toContainText('Where to?');
  await page.locator('[data-row="body earth orbit"] .pick').click();
  await expect(panel).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await page.locator('[data-focus="goal-auto"]').click();
  await expect.poll(() => page.evaluate(() => window.__test!.state()!.readouts.altitudeAsl), { timeout: 120_000, message: 'the autopilot climbs' }).toBeGreaterThan(2000);
  // Nothing of the suborbital path runs out of its panel.
  expect(await page.locator('.hud .orbit .apsis > *').evaluateAll((all) => all.filter((e) => e.getBoundingClientRect().right > e.closest('.panel')!.getBoundingClientRect().right - 2).map((e) => e.textContent))).toEqual([]);
  await saveScreenshot(page, SHOTS, `${p.callsign}-autopilot`);
}

/** The page's flight goes on: the link is up, the same ship is under the pilot, and time passes. */
async function fliesOn(p: Player): Promise<void> {
  await expect.poll(async () => (await flight(p.page)).link.state, { timeout: 120_000 }).toBe('online');
  await expect.poll(async () => (await flight(p.page)).mine, { timeout: 60_000 }).toBe(p.vesselId);
  const t = (await flight(p.page)).simUt;
  await expect.poll(async () => (await flight(p.page)).simUt, { timeout: 120_000, message: `${p.callsign}: time passes` }).toBeGreaterThan(t + 2);
}

test('two players launch side by side, see each other, survive a reload and a restart of the server', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const a = await arrive(browser, 'HERON-1');
  await saveScreenshot(a.page, SHOTS, 'hub');
  await launch(a, 0);
  await saveScreenshot(a.page, SHOTS, 'a-on-the-pad');

  const b = await arrive(browser, 'KESTREL-2');
  await launch(b, 1);
  await saveScreenshot(b.page, SHOTS, 'b-on-the-pad');
  expect(b.vesselId).not.toBe(a.vesselId);
  await sees(a, b);
  await sees(b, a);

  // A reloads in flight: the ship is offered first, and is the same one.
  await a.page.evaluate(() => (window.onbeforeunload = null));
  a.page.on('dialog', (d) => void d.accept());
  await openPage(a.page, '/?mute=1', { timeoutMs: BOOT_MS });
  await a.page.waitForFunction(() => window.__test!.stores!()!.ships.some((s) => s.sessionState === 'flownHere'), undefined, { timeout: 60_000 });
  await a.page.keyboard.press('Enter');
  await waitState(a.page, 'hub/play');
  await expect(a.page.locator('[data-focus="return"]')).toContainText('Return to');
  await heroSettled(a.page);
  await saveScreenshot(a.page, SHOTS, 'a-return-offered');
  const before = a.vesselId;
  await press(a.page, 'return');
  await saveScreenshot(a.page, SHOTS, 'a-joining');
  await inFlight(a);
  expect(a.vesselId, 'the same ship').toBe(before);
  await saveScreenshot(a.page, SHOTS, 'a-returned');
  await sees(a, b);

  await climbs(a, b);
  await saveScreenshot(b.page, SHOTS, 'b-climbing');
  await a.page.bringToFront();
  await settle(a.page, 30);
  await saveScreenshot(a.page, SHOTS, 'a-watches');

  // The server restarts under both, one of them in the air.
  await control('stop');
  await expect(a.page.locator('[data-testid="link-notice"]')).toBeVisible({ timeout: 30_000 });
  await settle(a.page, 60);
  await saveScreenshot(a.page, SHOTS, 'a-server-restarting');
  await control('start');
  await Promise.all([fliesOn(a), fliesOn(b)]);
  await expect(a.page.locator('[data-testid="link-notice"]')).toBeHidden();
  await sees(a, b);
  await sees(b, a);
  const height = await heightOf(a, b);
  await expect.poll(async () => heightOf(a, b), { timeout: 30_000, message: 'the climb goes on' }).toBeGreaterThan(height + 100);
  await settle(b.page, 60);
  await saveScreenshot(a.page, SHOTS, 'a-after-restart');
  await saveScreenshot(b.page, SHOTS, 'b-after-restart');
  expect((await hooks(a.page)).main).toBe('flight');
  expect((await hooks(b.page)).main).toBe('flight');

  // B leaves the ship high enough that it coasts for a minute, finds it in My Ships and flies it again.
  await b.page.bringToFront();
  await expect.poll(() => b.page.evaluate(() => window.__test!.state()!.readouts.altitudeAsl), { timeout: 120_000, message: 'KESTREL-2 climbs' }).toBeGreaterThan(5000);
  await key(b.page, 'Escape', 'flightMenu');
  await expect(b.page.locator('[data-shell]')).toContainText('If it survives, it is saved in My Ships.');
  await leave(b);
  await openShips(b);
  await expect(b.page.locator(`[data-focus="ship-${b.vesselId}"]`)).toBeVisible({ timeout: 30_000 });
  await saveScreenshot(b.page, SHOTS, 'b-my-ships');
  const left = b.vesselId;
  await fliesShip(b, left);
  await saveScreenshot(b.page, SHOTS, 'b-resumed');
  await sees(a, b);

  await losesAndFliesAgain(a, b);
  expect([...a.errors, ...b.errors]).toEqual([]);
});
