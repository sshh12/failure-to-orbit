/**
 * Two friends who want to fly together, on the whole local stack: one opens the other's link and launches beside them;
 * in orbit one aims at the other, warps away, invites them, and both are at one time again; they talk in phrases; a
 * third follows a link into the future, and the one who went ahead steps home to the live clock.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import type { Browser, Page } from '@playwright/test';
import { expect, saveScreenshot, test } from '../harness';
import { heroSettled, key, settle, waitMain, waitState } from '../app/menuDriver';
import { arrive, choosesCallsign, flight, inFlight, launch, ops, press, sees, SHOTS, takesShip, type Player } from './players';

const viewport = { width: 1600, height: 900 };

const time = (p: Player): Promise<{ clockId: string | null; offset: number; relation: string }> => p.page.evaluate(() => window.__test!.state()!.time);
const targetOf = (p: Player): Promise<string | null> =>
  p.page.evaluate(() => {
    const ref = window.__test!.state()!.readouts.target?.ref;
    return ref && ref.kind !== 'body' ? (ref.kind === 'vessel' ? ref.id : ref.vesselId) : null;
  });
const hud = (page: Page, id: string) => page.locator(`.hud:not(.hud-warm) [data-testid="${id}"]`);
const picture = async (p: Player, name: string): Promise<void> => {
  await p.page.bringToFront();
  await settle(p.page, 40);
  await saveScreenshot(p.page, SHOTS, name);
};
/** A key of the flight, on the page in front. */
async function tap(p: Player, code: string): Promise<void> {
  await p.page.bringToFront();
  await p.page.keyboard.press(code);
  await settle(p.page, 12);
}

/** The link a pilot copies from the list of pilots, as a friend would paste it. */
async function copiesLink(p: Player): Promise<string> {
  await p.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await tap(p, 'o');
  await hud(p.page, 'invite-friends').click();
  await expect(p.page.locator('.hud .toasts')).toContainText(/copied/i);
  const link = await p.page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).origin).toBe(new URL(p.page.url()).origin);
  return new URL(link).search.slice(1);
}

/** From a friend's link to the flight: the card of the friend, a craft, and no choice of a pad. */
async function followsLink(browser: Browser, callsign: string, friend: Player, link: string): Promise<Player> {
  const p = await arrive(browser, callsign, { query: `&${link}`, viewport });
  const { page } = p;
  await expect(page.locator('[data-focus="join-friend"]')).toContainText(`Fly with ${friend.callsign}`);
  await settle(page, 60);
  await saveScreenshot(page, SHOTS, `${callsign}-link`);
  await press(page, 'join-friend');
  await choosesCallsign(p);
  await waitState(page, 'deploy/vehicle');
  await page.keyboard.press('Enter');
  await waitState(page, 'deploy/briefing');
  await expect(page.locator('[data-shell]')).toContainText(`ith ${friend.callsign}`);
  await heroSettled(page);
  await saveScreenshot(page, SHOTS, `${callsign}-link-briefing`);
  await press(page, 'launch-commit');
  await inFlight(p);
  return p;
}

test('two friends find each other by link, in the list and in time, and talk', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const mira = await arrive(browser, 'MIRA', { viewport });
  await launch(mira, 0);

  // BOB opens her link: the pad beside hers, now.
  const link = await copiesLink(mira);
  await picture(mira, 'friends-invite-friends');
  await tap(mira, 'o');
  const bob = await followsLink(browser, 'BOB', mira, link);
  await sees(bob, mira);
  await sees(mira, bob);
  const near = await bob.page.evaluate(() => {
    const s = window.__test!.state()!;
    const [me, other] = [s.vessels.find((v) => v.id === s.activeVesselId)!, s.vessels.find((v) => v.crafts[0]?.ownerCallsign === 'MIRA')!];
    return Math.hypot(me.r.x - other.r.x, me.r.y - other.r.y, me.r.z - other.r.z);
  });
  expect(near, 'a pad of the same site, m').toBeLessThan(20_000);
  await picture(bob, 'friends-bob-on-the-pad');

  // Who is online, from the key the card names.
  await tap(bob, 'o');
  const row = (p: Player, callsign: string) => hud(p.page, 'pilot-list').locator(`[data-pilot="${callsign}"]`);
  await expect(row(bob, 'MIRA')).toContainText('now');
  await expect(row(bob, 'MIRA')).toContainText('On the pad'.toLowerCase());
  await picture(bob, 'friends-pilot-list');
  await tap(bob, 'o');
  await expect(hud(bob.page, 'pilot-list')).toBeHidden();

  // Whose hands are on each ship is known on both pages.
  await expect.poll(() => bob.page.evaluate(() => window.__test!.state()!.vessels.map((v) => v.helm.callsign))).toEqual(expect.arrayContaining(['MIRA', 'BOB']));

  // Two ships in one orbit, 4 km apart, that no flight of this test would reach in time.
  const accounts = await bob.page.evaluate(() => {
    const s = window.__test!.state()!;
    return s.vessels.map((v) => ({ callsign: v.helm.callsign, id: v.helm.accountId }));
  });
  const orbit = (trueAnomalyDeg: number) => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
  const ferry = (callsign: string, at: number) => ({ form: 'vehicles', orbit: orbit(at), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: accounts.find((x) => x.callsign === callsign)!.id, name: `${callsign} up there` }] });
  const { made } = await ops<{ made: { vesselId: string }[] }>('/ops/seed', { seeds: [ferry('MIRA', 40.034), ferry('BOB', 40)] });
  await takesShip(mira, made[0]!.vesselId);
  await takesShip(bob, made[1]!.vesselId);
  await sees(bob, mira);

  // B aims at the ship in view; its read-outs stand in the left column.
  await tap(bob, 'b');
  await expect.poll(() => targetOf(bob)).toBe(mira.vesselId);
  await expect(hud(bob.page, 'target-panel')).toContainText('MIRA');
  await picture(bob, 'friends-target');
  // She is off the screen: an arrow points to her. Looking around brings her into view, under her name and distance.
  const arrow = hud(bob.page, 'target-arrow').locator('.fr-plate');
  await expect(arrow).toContainText('MIRA');
  await expect(arrow).toBeVisible();
  const plate = bob.page.locator('.hud:not(.hud-warm) .fr-plates > .fr-plate[data-tone="target"]');
  for (let i = 0; i < 24 && !(await plate.isVisible()); i++) {
    await bob.page.mouse.move(700, 400);
    await bob.page.mouse.down({ button: 'right' });
    await bob.page.mouse.move(820, 400, { steps: 4 });
    await bob.page.mouse.up({ button: 'right' });
    await settle(bob.page, 20);
  }
  await expect(plate).toContainText('MIRA');
  await expect(plate).toContainText(/4\s018\sm/);
  await expect(arrow).toBeHidden();
  await picture(bob, 'friends-nameplate');
  await tap(bob, 'm');
  await settle(bob.page, 60);
  await picture(bob, 'friends-map');
  await tap(bob, 'm');

  // The first warp away from her is said before it is made. BOB is then alone in her future.
  await expect(hud(bob.page, 'time-chip')).toHaveText('LIVE');
  await tap(bob, '.');
  // (The server may still hold the ships of pilots who left a moment ago: they are named with her.)
  await expect(bob.page.locator('.hud .toasts')).toContainText(/Warping takes you ahead of [^.]*MIRA[^.]*\. They can join you later, and you can come back once you are landed or in a stable orbit\./);
  await picture(bob, 'friends-warp-warning');
  for (let i = 0; i < 4; i++) {
    await tap(bob, '.');
    await bob.page.waitForTimeout(700);
  }
  await expect.poll(async () => (await time(bob)).offset / 120, { timeout: 120_000, message: 'BOB is minutes ahead, s' }).toBeGreaterThan(150);
  await tap(bob, '/');
  await expect(hud(bob.page, 'time-chip')).toContainText('min ahead of live');
  // Back at normal speed he reads that he is ahead, and how the two meet again; the menu says it for as long as it is so.
  await expect(bob.page.locator('.hud .toasts')).toContainText(/ahead of the live clock\. To meet others, press .+ and invite them to your time/);
  await picture(bob, 'friends-told-apart');
  // (He left a flight from this menu before: it opens on the way back all the same.)
  expect((await key(bob.page, 'Escape', 'flightMenu')).focus).toBe('fm-resume');
  await expect(bob.page.locator('[data-testid="time-apart"]')).toContainText(/ahead of the live clock.*choose Invite/);
  await expect(bob.page.locator('[data-shell]')).not.toContainText('Live ·');
  await picture(bob, 'friends-menu-ahead');
  await key(bob.page, 'Escape');
  await waitMain(bob.page, 'flight');
  expect((await time(bob)).clockId).not.toBe((await time(mira)).clockId);
  await hud(bob.page, 'time-chip').hover();
  await picture(bob, 'friends-ahead');
  await bob.page.mouse.move(800, 300);

  // He invites her; she takes it with the key the card names, and they share one time again.
  await tap(bob, 'o');
  await expect(row(bob, 'MIRA')).toContainText('behind');
  await row(bob, 'MIRA').getByText('Invite').click();
  await expect(row(bob, 'MIRA')).toContainText('Invited');
  await picture(bob, 'friends-invited');
  await expect(hud(mira.page, 'prompt')).toContainText('BOB invites you to their time');
  await picture(mira, 'friends-invitation');
  await tap(mira, 'y');
  await expect.poll(async () => (await time(mira)).clockId, { timeout: 60_000, message: "MIRA is on BOB's clock" }).toBe((await time(bob)).clockId);
  await expect(hud(mira.page, 'prompt')).toBeHidden();
  await expect(hud(mira.page, 'time-chip')).toContainText('ahead of live');
  await sees(bob, mira);
  await bob.page.bringToFront();
  await expect(row(bob, 'MIRA')).toContainText('now');
  await expect.poll(() => targetOf(bob), { message: 'she is his target again' }).toBe(mira.vesselId);
  await picture(bob, 'friends-together-again');
  await tap(bob, 'o');

  // A word, from a key.
  await tap(mira, 'Enter');
  await picture(mira, 'friends-phrases');
  await tap(mira, '1');
  await expect(bob.page.locator('.hud .fr-lines')).toContainText('MIRA: Hello!');
  await picture(bob, 'friends-hello');
  await mira.page.context().close();

  // Somebody follows BOB's link while he is ahead: the launch starts at his time.
  const ivo = await followsLink(browser, 'IVO', bob, await copiesLink(bob));
  await expect.poll(async () => (await time(ivo)).clockId).toBe((await time(bob)).clockId);
  await expect(hud(ivo.page, 'time-chip')).toContainText('ahead of live');
  await picture(ivo, 'friends-ivo-at-his-time');

  // From a stable orbit BOB steps home: the same ship, at everyone's time, over the same orbit.
  await bob.page.bringToFront();
  const home = bob.page.locator('.hud:not(.hud-warm) .fr-home');
  await expect(home).toBeVisible();
  const before = await flight(bob.page);
  await picture(bob, 'friends-before-home');
  await home.click();
  await saveScreenshot(bob.page, SHOTS, 'friends-step-home');
  await expect(hud(bob.page, 'time-chip')).toHaveText('LIVE', { timeout: 60_000 });
  await expect(bob.page.locator('.hud .toasts')).toContainText('You are on the live clock again');
  await expect(home).toBeHidden();
  const after = await flight(bob.page);
  expect(after.mine).toBe(before.mine);
  expect(before.simUt - after.simUt, 'he left minutes of the future behind, s').toBeGreaterThan(60);
  const heightOf = (f: typeof before): number => f.vessels.find((v) => v.id === f.mine)!.height;
  expect(Math.abs(heightOf(after) - heightOf(before)), 'still on his orbit, m').toBeLessThan(20_000);
  await picture(bob, 'friends-home');
  expect([...mira.errors, ...bob.errors, ...ivo.errors]).toEqual([]);
});
