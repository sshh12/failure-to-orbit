/**
 * Two friends dock, on the whole local stack: each presses one key; one flies in by the docking card (the pilot below reads
 * its dot and its numbers, and moves the thrusters); they share a ship, the helm passes when its pilot leaves, the server
 * restarts under the docked pair, and the guest undocks.
 *
 *   npm run e2e:multiplayer     (pictures: out/screens/multiplayer)
 */
import type { Locator, Page } from '@playwright/test';
import { expect, saveScreenshot, test } from '../harness';
import { hooks, key, settle, waitMain } from '../app/menuDriver';
import { arrive, control, flight, inFlight, launch, ops, press, SHOTS, type Player } from './players';

const viewport = { width: 1600, height: 900 };

const card = (p: Player): Locator => p.page.locator('.hud:not(.hud-warm) [data-testid="docking"]');
const picture = async (p: Player, name: string): Promise<void> => {
  await p.page.bringToFront();
  await settle(p.page, 40);
  await saveScreenshot(p.page, SHOTS, name);
};
async function tap(p: Player, code: string): Promise<void> {
  await p.page.bringToFront();
  await p.page.keyboard.press(code);
  await settle(p.page, 12);
}
const phase = (p: Player): Promise<string | null> => p.page.evaluate(() => window.__test!.state()!.readouts.docking?.phase ?? null);
const aboard = (p: Player): Promise<{ id: string; owners: (string | null)[]; helm: string | null }> =>
  p.page.evaluate(() => {
    const s = window.__test!.state()!;
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    return { id: v.id, owners: v.crafts.map((c) => c.ownerCallsign).sort(), helm: v.helm.callsign };
  });

/** Out of the ship they fly and into another of theirs. */
async function takesShip(p: Player, vesselId: string): Promise<void> {
  const { page } = p;
  await leaves(p);
  for (let i = 0; i < 6 && (await hooks(page)).state !== 'hub/ships'; i++) await key(page, 'KeyE');
  await press(page, `ship-${vesselId}`);
  await inFlight(p);
}
async function leaves(p: Player): Promise<void> {
  await p.page.bringToFront();
  await key(p.page, 'Escape', 'flightMenu');
  await press(p.page, 'fm-leave');
  await waitMain(p.page, 'hub');
}

/** Hands on the thrusters, eyes on the card: toward the dot, the roll to zero, and in once the dot is in the ring. */
const fliesByTheCard = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const limit = (x: number, by: number): number => Math.max(-by, Math.min(by, x));
    const timer = setInterval(() => {
      const s = window.__test!.state();
      const root = document.querySelector('.hud:not(.hud-warm) [data-testid="docking"]');
      const d = s?.readouts.docking;
      const at = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(root?.querySelector('.dk-dot')?.getAttribute('transform') ?? '');
      if (!s || !d || d.phase === 'hard') {
        window.__test!.setControls({ roll: 0, translate: { x: 0, y: 0, z: 0 } });
        if (d?.phase === 'hard') clearInterval(timer);
        return;
      }
      if (!at || d.phase === 'soft' || !d.targetArmed || !d.within.angle) return window.__test!.setControls({ roll: 0, translate: { x: 0, y: 0, z: 0 } });
      // (The ring is what the latches take, 12 units of the dial: 0.2 m.)
      const off = { x: (Number(at[1]) / 12) * 0.2, up: (-Number(at[2]) / 12) * 0.2 };
      const v = s.readouts.target!.relVelocity!;
      const turn = s.vessels.find((x) => x.id === s.activeVesselId)!.w.y;
      const lined = Math.hypot(off.x, off.up) < 0.1 + d.axial * 0.05 && d.within.roll;
      window.__test!.setControls({
        roll: limit((limit(0.4 * d.rollDeg, 4) * (Math.PI / 180) - turn) / 0.035, 1),
        translate: { x: limit(20 * (limit(0.12 * off.x, 0.1) - v.x), 1), y: limit(20 * ((lined ? Math.max(0.1, Math.min(0.5, d.axial * 0.04)) : 0) - d.closing), 1), z: limit(20 * (limit(0.12 * off.up, 0.1) - v.z), 1) },
      });
    }, 100);
  });

test('two friends dock, share a ship through a change of the helm and a restart, and part', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const ann = await arrive(browser, 'ANNA', { viewport });
  await launch(ann, 0);
  const bob = await arrive(browser, 'BORIS', { viewport });
  await launch(bob, 1);
  // Two ships 30 m apart in one orbit, that no flight of this test would reach in time.
  const account = (p: Player): Promise<string> =>
    p.page.evaluate(() => {
      const s = window.__test!.state()!;
      return s.vessels.find((v) => v.id === s.activeVesselId)!.crafts[0]!.ownerId!;
    });
  const ship = async (p: Player, vehicleId: string, trueAnomalyDeg: number) => ({ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg }, crafts: [{ vehicleId, stagesAlreadyFired: 4, ownerId: await account(p), name: `${p.callsign}'s ship` }] });
  const { made } = await ops<{ made: { vesselId: string }[] }>('/ops/seed', { seeds: [await ship(ann, 'solstice-kestrel', 40), await ship(bob, 'solstice-pelican', 40.000254)] });
  await takesShip(ann, made[0]!.vesselId);
  await takesShip(bob, made[1]!.vesselId);

  // The card offers it; one key opens her port, and she reads that his is closed.
  await expect(card(ann)).toContainText('BORIS is near', { timeout: 30_000 });
  await picture(ann, 'dock-offer');
  await tap(ann, '=');
  await expect(card(ann)).toContainText("BORIS's port is closed. Ask them to press =.");
  await picture(ann, 'dock-port-closed');
  await expect(card(bob)).toContainText("ANNA's port is open");
  await tap(bob, '=');
  await expect.poll(() => ann.page.evaluate(() => window.__test!.state()!.readouts.sasMode), { timeout: 60_000, message: 'they face each other' }).toBe('portAlign');
  await settle(ann.page, 120);
  await picture(ann, 'dock-facing');
  await picture(bob, 'dock-facing-friend');

  await ann.page.bringToFront();
  await fliesByTheCard(ann.page);
  await expect.poll(() => ann.page.evaluate(() => window.__test!.state()!.readouts.docking?.axial ?? 99), { timeout: 240_000, message: 'she closes in' }).toBeLessThan(4);
  await picture(ann, 'dock-close');
  await expect.poll(() => phase(ann), { timeout: 240_000, message: 'the hard dock' }).toBe('hard');
  await expect.poll(async () => (await aboard(bob)).owners, { timeout: 15_000 }).toEqual(['ANNA', 'BORIS']);
  const shared = await aboard(ann);
  expect(await aboard(bob)).toEqual(shared);
  expect(shared.helm).toBe('BORIS');
  await expect(card(ann)).toContainText('BORIS has the helm.');
  await expect(card(bob)).toContainText('You have the helm.');
  await settle(ann.page, 90);
  await picture(ann, 'dock-docked-guest');
  await picture(bob, 'dock-docked-helm');
  // The guest's hands steer nothing, and she reads why.
  await tap(ann, 't');
  await expect(ann.page.locator('.hud .toasts')).toContainText('BORIS has the helm');

  // The server restarts under the docked pair.
  await control('stop');
  await expect(ann.page.locator('[data-testid="link-notice"]')).toBeVisible({ timeout: 30_000 });
  await control('start');
  for (const p of [ann, bob]) await expect.poll(async () => (await flight(p.page)).link.state, { timeout: 120_000 }).toBe('online');
  for (const p of [ann, bob]) await expect.poll(() => aboard(p), { timeout: 60_000 }).toEqual(shared);

  // He leaves the ship: it is hers to fly at once. Back aboard, he is the guest, and undocks with two presses.
  await leaves(bob);
  await expect(card(ann)).toContainText('You have the helm.', { timeout: 15_000 });
  await picture(ann, 'dock-helm-passed');
  await bob.page.bringToFront();
  for (let i = 0; i < 6 && (await hooks(bob.page)).state !== 'hub/ships'; i++) await key(bob.page, 'KeyE');
  await saveScreenshot(bob.page, SHOTS, 'dock-my-ships-docked');
  await press(bob.page, `ship-${shared.id}`);
  await inFlight(bob);
  await expect(card(bob)).toContainText('ANNA has the helm.');
  await tap(bob, '=');
  await expect(card(bob)).toContainText('Press again to undock');
  await tap(bob, '=');
  await expect.poll(async () => [(await aboard(ann)).owners, (await aboard(bob)).owners], { timeout: 20_000 }).toEqual([['ANNA'], ['BORIS']]);
  expect([(await aboard(ann)).helm, (await aboard(bob)).helm]).toEqual(['ANNA', 'BORIS']);
  await settle(bob.page, 60);
  await picture(bob, 'dock-undocked');
  expect([...ann.errors, ...bob.errors]).toEqual([]);
});
