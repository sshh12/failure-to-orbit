/**
 * A ship is its owner's alone until they let anyone fly it: DIGBY, with a phone in his hands, boards the lander that WANDA stands
 * ready for anyone, is refused the one that is hers alone, and flies it as soon as she says so, over a reload of his page too.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import { devices, type Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { heroSettled, hooks, key, settle, waitState } from '../app/menuDriver';
import { arrive, BOOT_MS, choosesCallsign, flight, inFlight, leave, openShips, ops, press, SHOTS, test, type Player } from './players';

const SCREEN = { width: 390, height: 844 };
const PHONE = { userAgent: devices['iPhone 14 Pro'].userAgent, viewport: SCREEN, screen: SCREEN, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const CRAFT = 'solstice-kestrel';
/** The other site keeps a lander of its own ready, and has no second pad of its size to spare. */
const SITE = 'site-madrakah';
const NOT_HIS = { ok: false, reason: expect.stringContaining('is not yours to') };

const picture = async ({ page }: Player, name: string): Promise<void> => {
  await page.bringToFront();
  await settle(page, 30);
  await saveScreenshot(page, SHOTS, name);
};
/** A finger on the control `focus` of the menu. */
const tap = (p: Player, focus: string): Promise<void> => p.page.locator(`[data-focus="${focus}"]`).first().tap();
const chosen = (page: Page) => page.locator('[data-testid="ship-lends"] [aria-pressed="true"]');

/** On a phone the callsign is made with the first launch: he has flown, and is back in the menu. */
async function flown(p: Player): Promise<void> {
  await picture(p, 'lend-bob-first-visit');
  await tap(p, 'callsign-change');
  await p.page.locator('[data-focus="callsign"]').fill(p.callsign);
  await tap(p, 'launch-commit');
  await inFlight(p);
  await leaves(p);
}
async function leaves(p: Player): Promise<void> {
  await p.page.bringToFront();
  await key(p.page, 'Escape', 'flightMenu');
  await leave(p);
  await waitState(p.page, 'hub/play');
}

/** A lander on a pad with nobody aboard, for anyone; the pad's place in the menu. */
async function standsReady(p: Player): Promise<string> {
  const { page } = p;
  await press(page, 'launch');
  await choosesCallsign(p);
  await waitState(page, 'deploy/vehicle');
  await press(page, `vehicle-${CRAFT}`);
  await heroSettled(page);
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/pad');
  await press(page, SITE);
  await expect(page.locator(`[data-focus="${SITE}"]`)).toHaveClass(/is-selected/);
  const pad = (await page.locator('.sh-list .is-selected').getAttribute('data-focus'))!;
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await press(page, 'lend-anyone');
  await picture(p, 'lend-briefing');
  await press(page, 'stand-ready');
  await picture(p, 'lend-stand-ready');
  await press(page, 'modal-primary');
  await expect(page.locator('[data-shell]')).toContainText('stands ready on');
  for (let i = 0; i < 4 && (await hooks(page)).state !== 'hub/play'; i++) await key(page, 'Escape');
  return pad;
}

/** The buttons of the card in front that a finger would miss, by what is on them; sizes on the glass itself. */
const small = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-focus^="modal-"], [data-focus^="lend-"]')].flatMap((e) => {
      const r = e.getBoundingClientRect();
      const scale = visualViewport!.scale;
      return r.width > 0 && Math.min(r.width, r.height) * scale < 44 ? [`${e.textContent}: ${(r.width * scale).toFixed(1)} x ${(r.height * scale).toFixed(1)}`] : [];
    }),
  );

test('WANDA lets anyone fly her landers, and on his phone DIGBY does', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const ann = await arrive(browser, 'WANDA');
  const pad = await standsReady(ann);
  const bob = await arrive(browser, 'DIGBY', { device: PHONE });
  await flown(bob);
  await picture(bob, 'lend-bob-comes-back');

  // A lander of hers in orbit, and hers alone: he gets no seat in it.
  const idOfAnn = (): Promise<string | null> => bob.page.evaluate(() => window.__test!.stores!()!.roster.find((e) => e.callsign === 'WANDA')?.accountId ?? null);
  await expect.poll(idOfAnn, { timeout: 30_000 }).not.toBeNull();
  const orbit = { bodyId: 'earth', periapsisAltitude: 420_000, apoapsisAltitude: 440_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 };
  const { made } = await ops<{ made: { vesselId: string; craftIds: string[] }[] }>('/ops/seed', { seeds: [{ form: 'vehicles', orbit, crafts: [{ vehicleId: CRAFT, stagesAlreadyFired: 4, ownerId: await idOfAnn(), name: 'Curlew' }] }] });
  const { vesselId, craftIds } = made[0]!;
  const sits = () => bob.page.evaluate((craft) => window.__test!.enter!({ kind: 'station', craft }), craftIds[0]!);
  expect(await sits()).toMatchObject(NOT_HIS);

  // The one on the pad can be boarded for as long as she lets anyone, and whoever boards it has it.
  const says = async (word: 'Only me' | 'Anyone'): Promise<void> => {
    await ann.page.bringToFront();
    await press(ann.page, word === 'Anyone' ? 'lend-anyone' : 'lend-owner');
    await expect(chosen(ann.page)).toHaveText(word);
    await bob.page.bringToFront();
  };
  await ann.page.bringToFront();
  await openShips(ann);
  await expect(chosen(ann.page)).toHaveText('Anyone');
  await says('Only me');
  await tap(bob, 'pad-change');
  await tap(bob, SITE);
  await expect(bob.page.locator(`[data-focus="${pad}"]`)).toContainText('Taken');
  await says('Anyone');
  await expect(bob.page.locator(`[data-focus="${pad}"]`)).toContainText('Board', { timeout: 30_000 });
  await picture(bob, 'lend-bob-pads');
  await tap(bob, pad);
  await expect(bob.page.locator('[data-focus="modal-primary"]')).toContainText('Board it');
  expect(await small(bob.page)).toEqual([]);
  await picture(bob, 'lend-bob-boards');
  await tap(bob, 'modal-primary');
  await inFlight(bob);
  expect((await flight(bob.page)).vessels.find((v) => v.id === bob.vesselId)?.owner).toBe('DIGBY');

  // She lets anyone fly the other one too.
  await ann.page.bringToFront();
  await openShips(ann);
  const row = ann.page.locator(`[data-focus="ship-${vesselId}"]`);
  await row.waitFor({ timeout: 60_000 });
  // (A click on the one that is chosen already flies it.)
  if (!(await row.evaluate((e) => e.classList.contains('is-selected')))) await press(ann.page, `ship-${vesselId}`);
  await expect(chosen(ann.page)).toHaveText('Only me');
  await picture(ann, 'lend-ann-only-me');
  await press(ann.page, 'lend-anyone');
  await expect(ann.page.locator('[data-shell]')).toContainText('Anyone may fly');
  await expect(chosen(ann.page)).toHaveText('Anyone');
  await picture(ann, 'lend-ann-anyone');

  // He flies it, and it stays hers.
  await bob.page.bringToFront();
  expect(await sits()).toMatchObject({ ok: true });
  await expect.poll(async () => (await flight(bob.page)).mine, { timeout: 60_000 }).toBe(vesselId);
  expect((await flight(bob.page)).vessels.find((v) => v.id === vesselId)?.owner).toBe('WANDA');
  await settle(bob.page, 90);
  await picture(bob, 'lend-bob-flies');
  await bob.page.reload();
  await bob.page.waitForFunction(() => window.__test?.stores?.()?.link.state === 'online', undefined, { timeout: BOOT_MS });
  await bob.page.keyboard.press('Enter');
  await waitState(bob.page, 'hub/play');
  await expect(bob.page.locator('[data-shell]')).toContainText('You are still aboard', { timeout: 30_000 });
  await picture(bob, 'lend-bob-still-aboard');
  await tap(bob, 'return');
  await inFlight(bob);
  expect(bob.vesselId).toBe(vesselId);
  await picture(bob, 'lend-bob-flies-on');

  // She reads that somebody is in it, and takes it back: he keeps the seat until he leaves it, and has none after.
  await ann.page.bringToFront();
  await expect(ann.page.locator('[data-testid="ship-detail"]')).toContainText('flies it now', { timeout: 30_000 });
  await picture(ann, 'lend-ann-reads');
  await press(ann.page, 'lend-owner');
  await expect(chosen(ann.page)).toHaveText('Only me');
  await leaves(bob);
  expect(await sits()).toMatchObject(NOT_HIS);
  expect([...ann.errors, ...bob.errors]).toEqual([]);
});
