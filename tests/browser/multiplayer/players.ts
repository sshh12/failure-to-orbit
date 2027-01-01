/** What the specs of the shared universe share: a player's page from its first visit to the flight, and what it sees of the others. */
import fs from 'node:fs';
import type { Browser, BrowserContextOptions, Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test as base } from '../harness';
import { heroSettled, hooks, key, settle, waitMain, waitState } from '../app/menuDriver';

export const BOOT_MS = 300_000;
export const SHOTS = 'multiplayer';

/** What a page holds of the universe it flies in. */
export const flight = (page: Page) =>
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
export async function press(page: Page, focus: string): Promise<void> {
  const control = page.locator(`[data-focus="${focus}"]:not([aria-disabled="true"])`).first();
  await control.click({ timeout: 60_000 });
  await settle(page, 6);
}

export interface Player {
  page: Page;
  callsign: string;
  errors: string[];
  vesselId: string;
}

const open: [string, Page][] = [];
/**
 * `test` for players: a test that fails leaves a picture of every player's page, and each page is closed with its test. (The specs
 * share a browser, and a page left open draws the whole game beside the next players' until there is no memory for theirs.)
 */
export const test = base.extend<{ players: void }>({
  players: [
    async ({}, use, info) => {
      await use();
      if (info.status !== info.expectedStatus) for (const [callsign, page] of open) await saveScreenshot(page, SHOTS, `failed-${callsign}`).catch(() => undefined);
      await Promise.all(open.splice(0).map(([, page]) => page.context().close()));
    },
    { auto: true },
  ],
});

/** A browser of its own: the title, and the menu behind it. */
export async function arrive(browser: Browser, callsign: string, options: { query?: string; viewport?: { width: number; height: number }; device?: BrowserContextOptions } = {}): Promise<Player> {
  const context = await browser.newContext({ viewport: options.viewport ?? { width: 1024, height: 640 }, ...options.device });
  const page = await context.newPage();
  open.push([callsign, page]);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPage(page, `/?mute=1${options.query ?? ''}`, { timeoutMs: BOOT_MS });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__test!.stores!()!.link.state === 'online', undefined, { timeout: 60_000 });
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  return { page, callsign, errors, vesselId: '' };
}

/** The first visit: a callsign of the player's own, after one the server refuses. */
export async function choosesCallsign(p: Player): Promise<void> {
  const { page } = p;
  // The field starts with a callsign that would do; this player types another.
  expect(await page.locator('[data-focus="callsign"]').inputValue()).toMatch(/^[A-Z]+-\d{3}$/);
  await saveScreenshot(page, SHOTS, `${p.callsign}-callsign`);
  // The server has the last word, and the player reads it.
  await page.locator('[data-focus="callsign"]').fill('ADMIN');
  await press(page, 'callsign-confirm');
  await expect(page.locator('[data-testid="callsign-verdict"]')).toContainText(/reserved/i);
  await saveScreenshot(page, SHOTS, `${p.callsign}-callsign-refused`);
  await page.locator('[data-focus="callsign"]').fill(p.callsign);
  await press(page, 'callsign-confirm');
}

/** The first Play with its callsign, a craft (`vehicleId`: not the one that is offered), the pad that is offered (a free one, also where `others` pads are taken), and the launch. */
export async function launch(p: Player, others: number, vehicleId?: string): Promise<void> {
  const { page } = p;
  await press(page, 'launch');
  if (await page.locator('[data-focus="callsign"]').isVisible()) await choosesCallsign(p);
  await waitState(page, 'deploy/vehicle');
  if (vehicleId) await press(page, `vehicle-${vehicleId}`);
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, `${p.callsign}-hangar`);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await heroSettled(page);
  await expect.poll(() => page.locator('[data-focus^="pad-"]').filter({ hasText: /in use|taken/i }).count()).toBeGreaterThanOrEqual(others);
  const offered = page.locator('.sh-list .is-selected');
  await expect(offered).toContainText(/free/i);
  const pad = await offered.getAttribute('data-focus');
  await settle(page, 30);
  await saveScreenshot(page, SHOTS, `${p.callsign}-pads`);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await saveScreenshot(page, SHOTS, `${p.callsign}-briefing`);
  await press(page, 'launch-commit');
  await inFlight(p);
  const { site, pad: flownTo } = (await hooks(page)).lastTransit!;
  expect(`pad-${site}-${flownTo}`).toBe(pad);
}

export async function inFlight(p: Player): Promise<void> {
  await waitMain(p.page, 'flight', 180_000);
  await settle(p.page, 30);
  const f = await flight(p.page);
  expect(f.kind, 'the shared universe flies').toBe('net');
  expect(f.mine).not.toBeNull();
  p.vesselId = f.mine!;
}

/** Leave the flight by its open menu. The recovery code that is offered after the first one is put off. */
export async function leave({ page }: Player): Promise<void> {
  await press(page, 'fm-leave');
  await waitMain(page, 'hub');
  await settle(page, 6);
  if ((await hooks(page)).modal !== 'offerCode') return;
  await saveScreenshot(page, SHOTS, 'recovery-code-offered');
  await page.waitForFunction(() => window.__menu!.hooks()['modalReady']);
  await press(page, 'modal-secondary');
}

/** From the menu's hub to My Ships. */
export async function openShips({ page }: Player): Promise<void> {
  for (let i = 0; i < 6 && (await hooks(page)).state !== 'hub/ships'; i++) await key(page, 'KeyE');
}

/** On My Ships: choose the ship and fly it. */
export async function fliesShip(p: Player, vesselId: string): Promise<void> {
  const row = p.page.locator(`[data-focus="ship-${vesselId}"]`);
  await row.waitFor({ timeout: 60_000 });
  // (A click on the one that is chosen already flies it.)
  if (!(await row.evaluate((e) => e.classList.contains('is-selected')))) await press(p.page, `ship-${vesselId}`);
  await expect(row).toHaveClass(/is-selected/);
  await press(p.page, 'ship-resume');
  await inFlight(p);
  expect(p.vesselId).toBe(vesselId);
}

/** Out of the ship they fly and into another of theirs. */
export async function takesShip(p: Player, vesselId: string): Promise<void> {
  await p.page.bringToFront();
  await key(p.page, 'Escape', 'flightMenu');
  await leave(p);
  await openShips(p);
  await fliesShip(p, vesselId);
}

export const sees = (a: Player, b: Player): Promise<void> =>
  expect
    .poll(async () => (await flight(a.page)).vessels.find((v) => v.id === b.vesselId)?.owner ?? null, { timeout: 60_000, message: `${a.callsign} sees the ship of ${b.callsign}` })
    .toBe(b.callsign);

/** Stop or start the game server of the stack. */
export async function control(action: 'stop' | 'start'): Promise<void> {
  const state = JSON.parse(fs.readFileSync(process.env['STACK_STATE']!, 'utf8')) as { control: { url: string; token: string } };
  const r = await fetch(`${state.control.url}/${action}?name=game`, { method: 'POST', headers: { 'x-stack-token': state.control.token } });
  if (!r.ok) throw new Error(`${action}: ${await r.text()}`);
}

/** An order to the game server's operator route (the stack's own token; never on production). */
export async function ops<T>(route: string, body: unknown): Promise<T> {
  const { control: c } = JSON.parse(fs.readFileSync(process.env['STACK_STATE']!, 'utf8')) as { control: { token: string } };
  const { api } = JSON.parse(fs.readFileSync(process.env['STACK_ENDPOINTS']!, 'utf8')) as { api: string[] };
  const r = await fetch(`${api[0]}${route}`, { method: 'POST', headers: { 'x-ops-token': c.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${route}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}
