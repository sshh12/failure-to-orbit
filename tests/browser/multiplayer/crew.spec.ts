/**
 * Two people share a ship, one of them with a phone in the hands: WANDA makes a crew and asks DIGBY in, DIGBY answers the card that
 * comes up, finds her lander among his ships and flies it.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import { devices, type Page } from '@playwright/test';
import { expect, saveScreenshot } from '../harness';
import { hooks, key, settle, waitMain, waitState } from '../app/menuDriver';
import { arrive, choosesCallsign, flight, inFlight, leave, ops, press, SHOTS, test, type Player } from './players';

const SCREEN = { width: 390, height: 844 };
const PHONE = { userAgent: devices['iPhone 14 Pro'].userAgent, viewport: SCREEN, screen: SCREEN, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function named(p: Player): Promise<void> {
  await press(p.page, 'launch');
  await choosesCallsign(p);
  await waitState(p.page, 'deploy/vehicle');
  await key(p.page, 'Escape');
  await waitState(p.page, 'hub/play');
}
/** On a phone the callsign is made with the first launch: he has flown, and is back in the menu. */
async function flown(p: Player): Promise<void> {
  const tap = (focus: string): Promise<void> => p.page.locator(`[data-focus="${focus}"]`).first().tap();
  await tap('callsign-change');
  await p.page.locator('[data-focus="callsign"]').fill(p.callsign);
  await tap('launch-commit');
  await inFlight(p);
  await key(p.page, 'Escape', 'flightMenu');
  await leave(p);
  await waitState(p.page, 'hub/play');
}
const picture = async ({ page }: Player, name: string): Promise<void> => {
  await page.bringToFront();
  await settle(page, 30);
  await saveScreenshot(page, SHOTS, name);
};
const crew = (page: Page, testid: string) => page.locator(`.crew [data-testid="${testid}"]`);

/** The buttons of the crews' panel or card that a finger would miss, by what is on them; sizes on the glass itself. */
const small = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('.crew button, .crew input')].flatMap((e) => {
      const r = e.getBoundingClientRect();
      const scale = visualViewport!.scale;
      return r.width > 0 && Math.min(r.width, r.height) * scale < 44 ? [`${e.textContent}: ${(r.width * scale).toFixed(1)} x ${(r.height * scale).toFixed(1)}`] : [];
    }),
  );
/** How far the panel or a button of it runs over the edge of the glass, CSS pixels. */
const over = (page: Page): Promise<number> => page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.crew-card, .crew-panel, .crew button')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => Math.max(-r.left, r.right - innerWidth))));

test('WANDA asks DIGBY into her crew, and on his phone he flies her lander', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const ann = await arrive(browser, 'WANDA');
  await named(ann);
  const bob = await arrive(browser, 'DIGBY', { device: PHONE });
  await flown(bob);

  const idOfAnn = (): Promise<string | null> => bob.page.evaluate(() => window.__test!.stores!()!.roster.find((e) => e.callsign === 'WANDA')?.accountId ?? null);
  await expect.poll(idOfAnn, { timeout: 30_000 }).not.toBeNull();
  const orbit = { bodyId: 'earth', periapsisAltitude: 420_000, apoapsisAltitude: 440_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 };
  const { made } = await ops<{ made: { vesselId: string }[] }>('/ops/seed', { seeds: [{ form: 'vehicles', orbit, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: await idOfAnn(), name: 'Curlew' }] }] });
  const lander = `ship-${made[0]!.vesselId}`;

  // Her crew, and one press on the pilot who is online.
  await ann.page.bringToFront();
  await press(ann.page, 'crews');
  await expect(crew(ann.page, 'crew-panel')).toContainText('fly each other\'s ships');
  await ann.page.locator('[data-focus="crew-name"]').fill('The Diggers');
  await press(ann.page, 'crew-new');
  await expect(crew(ann.page, 'crew-panel')).toContainText('WANDA');
  await crew(ann.page, 'crew-panel').getByRole('button', { name: 'Invite DIGBY' }).click();
  await expect(ann.page.locator('[data-asked="DIGBY"]')).toBeVisible();
  await picture(ann, 'crew-ann-asks');

  await bob.page.bringToFront();
  await expect(crew(bob.page, 'crew-card')).toContainText('WANDA asks you into the crew The Diggers');
  expect(await small(bob.page)).toEqual([]);
  expect(await over(bob.page)).toBeLessThan(1);
  await picture(bob, 'crew-bob-card');
  // Asked is not in: her lander is not among his ships.
  await bob.page.locator('[data-focus="tab-ships"]').tap();
  await waitState(bob.page, 'hub/ships');
  await expect(bob.page.locator(`[data-focus="${lander}"]`)).toHaveCount(0);

  await bob.page.locator('[data-focus="crew-card-yes"]').tap();
  await expect(crew(bob.page, 'crew-card')).toBeHidden();
  const row = bob.page.locator(`[data-focus="${lander}"]`);
  await expect(row).toContainText('Curlew');
  await expect(row).toContainText('WANDA\'s');
  await row.tap();
  const fly = bob.page.locator('[data-focus="ship-resume"]');
  await expect(fly).toContainText('Fly this ship');
  await expect(fly).toHaveAttribute('aria-disabled', 'false');
  await picture(bob, 'crew-bob-ships');

  // The panel on the phone, with the people in it.
  await bob.page.locator('[data-focus="tab-play"]').tap();
  await waitState(bob.page, 'hub/play');
  await bob.page.locator('[data-focus="crews"]').tap();
  await expect(crew(bob.page, 'crew-panel')).toContainText('WANDA says who is in it.');
  expect(await small(bob.page)).toEqual([]);
  expect(await over(bob.page)).toBeLessThan(1);
  await picture(bob, 'crew-bob-panel');
  await bob.page.locator('[data-focus="crew-close"]').tap();
  await expect(crew(bob.page, 'crew-panel')).toBeHidden();

  await bob.page.locator('[data-focus="tab-ships"]').tap();
  await waitState(bob.page, 'hub/ships');
  await fly.tap();
  await inFlight(bob);
  expect(`ship-${bob.vesselId}`).toBe(lander);
  expect((await flight(bob.page)).vessels.find((v) => v.id === bob.vesselId)?.owner).toBe('WANDA');
  await picture(bob, 'crew-bob-flies');

  // She reads that he is in it, and where he is.
  await ann.page.bringToFront();
  await expect(ann.page.locator('[data-person="DIGBY"]')).toContainText('in orbit around Earth', { timeout: 30_000 });
  await picture(ann, 'crew-ann-panel');
  expect((await hooks(ann.page)).main).toBe('hub');
  await ann.page.keyboard.press('Escape');
  await expect(crew(ann.page, 'crew-panel')).toBeHidden();
  await waitMain(ann.page, 'hub');
  expect([...ann.errors, ...bob.errors]).toEqual([]);
});
