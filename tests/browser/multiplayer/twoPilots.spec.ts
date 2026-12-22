/**
 * Two players in the shared universe, on the whole local stack: the server process, Postgres and the built page.
 * Two browser contexts of one Chrome, each with its own account, launch from two pads and see each other; one reloads
 * in flight and gets its ship back; the server restarts and both fly on; one leaves its ship and takes it up again from
 * My Ships.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import fs from 'node:fs';
import type { Browser, Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test } from '../harness';
import { heroSettled, hooks, key, settle, waitMain, waitState } from '../app/menuDriver';

const BOOT_MS = 300_000;
const SHOTS = 'multiplayer';

/** What a page holds of the universe it flies in. */
const flight = (page: Page) =>
  page.evaluate(() => {
    const s = window.__test!.state()!;
    return {
      kind: window.__test!.sessionKind!(),
      mine: s.activeVesselId,
      simUt: s.simUt,
      vessels: s.vessels.map((v) => ({ id: v.id, name: v.name, owner: v.crafts[0]?.ownerCallsign ?? null, height: Math.hypot(v.r.x, v.r.y, v.r.z) })),
      link: window.__test!.stores!()!.link,
    };
  });

/** Click the control `focus` of the menu once it is there and can be used. */
async function press(page: Page, focus: string): Promise<void> {
  const control = page.locator(`[data-focus="${focus}"]:not([aria-disabled="true"])`).first();
  await control.click({ timeout: 60_000 });
  await settle(page, 6);
}

interface Player {
  page: Page;
  callsign: string;
  errors: string[];
  vesselId: string;
}

/** Every player's page, for the pictures of a run that fails. */
const open: [string, Page][] = [];
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) for (const [callsign, page] of open) await saveScreenshot(page, SHOTS, `failed-${callsign}`).catch(() => undefined);
  open.length = 0;
});

/** A browser of its own: the title, and the menu behind it. */
async function arrive(browser: Browser, callsign: string): Promise<Player> {
  const context = await browser.newContext({ viewport: { width: 1024, height: 640 } });
  const page = await context.newPage();
  open.push([callsign, page]);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPage(page, '/?mute=1', { timeoutMs: BOOT_MS });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__test!.stores!()!.link.state === 'online', undefined, { timeout: 60_000 });
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  return { page, callsign, errors, vesselId: '' };
}

/** The first Play with its callsign, a craft, the site's `nth` pad (the ones before it are other pilots'), and the launch. */
async function launch(p: Player, nth: number): Promise<void> {
  const { page } = p;
  await press(page, 'launch');
  if (await page.locator('[data-focus="callsign"]').isVisible()) {
    // The field starts with a callsign that would do; this player types another.
    expect(await page.locator('[data-focus="callsign"]').inputValue()).toMatch(/^[A-Z]+-\d{3}$/);
    await saveScreenshot(page, SHOTS, `${p.callsign}-callsign`);
    await page.locator('[data-focus="callsign"]').fill(p.callsign);
    await press(page, 'callsign-confirm');
  }
  await waitState(page, 'deploy/vehicle');
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, `${p.callsign}-hangar`);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await heroSettled(page);
  for (let i = 0; i < nth; i++) await expect(page.locator('[data-focus^="pad-"]').nth(i)).toContainText(/in use|taken/i);
  await expect(page.locator('[data-focus^="pad-"]').nth(nth)).toContainText(/free/i);
  await page.locator('[data-focus^="pad-"]').nth(nth).focus();
  await settle(page, 30);
  await saveScreenshot(page, SHOTS, `${p.callsign}-pads`);
  await page.locator('[data-focus^="pad-"]').nth(nth).click();
  await waitState(page, 'deploy/briefing');
  await saveScreenshot(page, SHOTS, `${p.callsign}-briefing`);
  await press(page, 'launch-commit');
  await inFlight(p);
}

async function inFlight(p: Player): Promise<void> {
  await waitMain(p.page, 'flight', 180_000);
  await settle(p.page, 30);
  const f = await flight(p.page);
  expect(f.kind, 'the shared universe flies').toBe('net');
  expect(f.mine).not.toBeNull();
  p.vesselId = f.mine!;
}

const sees = (a: Player, b: Player): Promise<void> =>
  expect
    .poll(async () => (await flight(a.page)).vessels.find((v) => v.id === b.vesselId)?.owner ?? null, { timeout: 60_000, message: `${a.callsign} sees the ship of ${b.callsign}` })
    .toBe(b.callsign);

/** `b`'s ship as `a` sees it: its distance from the body's centre, m. */
const heightOf = async (a: Player, b: Player): Promise<number> => (await flight(a.page)).vessels.find((v) => v.id === b.vesselId)?.height ?? NaN;

/** Attitude hold, full throttle, ignition; then `a` sees `b` climb. */
async function climbs(a: Player, b: Player): Promise<void> {
  const ground = await heightOf(a, b);
  await b.page.bringToFront();
  for (const key of ['t', 'z', ' ']) {
    await b.page.keyboard.press(key);
    await settle(b.page, 10);
  }
  await expect.poll(async () => (await heightOf(a, b)) - ground, { timeout: 60_000, message: `${a.callsign} sees ${b.callsign} climb` }).toBeGreaterThan(300);
}

/** The page's flight goes on: the link is up, the same ship is under the pilot, and time passes. */
async function fliesOn(p: Player): Promise<void> {
  await expect.poll(async () => (await flight(p.page)).link.state, { timeout: 120_000 }).toBe('online');
  await expect.poll(async () => (await flight(p.page)).mine, { timeout: 60_000 }).toBe(p.vesselId);
  const t = (await flight(p.page)).simUt;
  await expect.poll(async () => (await flight(p.page)).simUt, { timeout: 120_000, message: `${p.callsign}: time passes` }).toBeGreaterThan(t + 2);
}

async function control(action: 'stop' | 'start'): Promise<void> {
  const state = JSON.parse(fs.readFileSync(process.env['STACK_STATE']!, 'utf8')) as { control: { url: string; token: string } };
  const r = await fetch(`${state.control.url}/${action}?name=game`, { method: 'POST', headers: { 'x-stack-token': state.control.token } });
  if (!r.ok) throw new Error(`${action}: ${await r.text()}`);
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
  await expect(b.page.locator('[data-shell]')).toContainText('It is saved in My Ships.');
  await press(b.page, 'fm-leave');
  await waitMain(b.page, 'hub');
  for (let i = 0; i < 6 && (await hooks(b.page)).state !== 'hub/ships'; i++) await key(b.page, 'KeyE');
  await expect(b.page.locator(`[data-focus="ship-${b.vesselId}"]`)).toBeVisible({ timeout: 30_000 });
  await saveScreenshot(b.page, SHOTS, 'b-my-ships');
  const left = b.vesselId;
  await press(b.page, `ship-${left}`);
  await inFlight(b);
  expect(b.vesselId, 'the ship that was left').toBe(left);
  await saveScreenshot(b.page, SHOTS, 'b-resumed');
  await sees(a, b);
  expect([...a.errors, ...b.errors]).toEqual([]);
});
