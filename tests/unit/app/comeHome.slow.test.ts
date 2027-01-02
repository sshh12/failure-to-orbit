/** "Come home", done by the words of the card alone, from any orbit and with any hand. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { HANDS, type Hand } from '../pilot/novice';
import { crewed, defs, expectDown, inOrbit, launched, over } from './flights';
import { Page } from './page';

describe('the way home', () => {
  for (const vehicle of crewed)
    for (const hand of ['slow', 'rough'] as const)
      it(`"Come home" brings ${vehicle} down from the orbit of its climb with a ${hand} hand`, async () => {
        const page = await launched(vehicle);
        comesHome(page, HANDS[hand]);
        expectDown(page);
      }, 240_000);

  /** The ship on an orbit from `low` to `high`, km, `angle` degrees after its lowest point, once so many of its stages have fired. */
  async function onOrbit(vehicle: string, fired: number, [low, high]: readonly [number, number], angle: number, resources = {}): Promise<Page> {
    const from = defs.scenarios['fleet-kestrel-entry']!;
    const start = { ...from.start, periapsisAltitude: low * 1000, apoapsisAltitude: high * 1000, trueAnomalyDeg: angle } as typeof from.start;
    const page = await Page.open(defs, { ...from, id: 'on-orbit', vehicle, start, stagesAlreadyFired: fired, resources, milestones: [] }, { frame: 1 / 30 });
    page.run(3);
    return page;
  }
  /** The steps of the way home, and what the card says where it leads itself, until the ship is down. How often the card came back to its start. */
  function comesHome(page: Page, hand: Hand): number {
    let offers = 0;
    let before = false;
    /** Whether the card offers the way home. Asked in every frame, so that each time it comes back is counted. */
    const offered = (p: Page): boolean => {
      const now = inOrbit(p);
      if (now && !before) offers++;
      return (before = now);
    };
    for (let i = 0; i < 3000 && !over(page); i++) {
      if (offered(page)) page.pursue('home', 1500, { hand, stop: (p) => !offered(p) || over(p) });
      else page.follow(9000, { hand, stop: (p) => offered(p) || over(p) });
      page.until((p) => offered(p) && false, 0.3);
    }
    // (A way home that is withdrawn and offered again and again leads round in a circle.)
    expect(offers, 'times the card came back to the way home').toBeLessThanOrEqual(6);
    // (Nor can anybody follow a card that takes back what it asked for and asks again within the second.)
    const asked = page.story.filter((x) => x.card.title === 'Roll the capsule over').map((x) => x.t);
    expect(Math.min(...asked.slice(1).map((t, i) => t - asked[i]!)), 's between two orders to roll').toBeGreaterThan(1);
    return offers;
  }
  /** The ship at the same place with this share of its speed. */
  function slowed(page: Page, share: number): void {
    const { id, bodyId, r, v } = page.ship!;
    page.session.debug.setVesselState(id, bodyId, r, v3.scale(v, share));
    page.run(0.5);
  }
  /** What the climb leaves in the stage that is still under the capsule. */
  const LEFT = { 'lv-m3': { LOX: 12_700, LH2: 2_100 } };

  for (const [what, vehicle, fired, orbit, angle, hand, resources] of [
    ['with the strong stage of the climb, from its top', 'solstice-kestrel', 3, [200, 5000], 180, 'late', LEFT],
    ['with the strong stage of the climb, halfway up', 'solstice-kestrel', 3, [200, 2000], 90, 'late', LEFT],
    ['with the strong stage of the climb, high above the air', 'solstice-kestrel', 3, [900, 1100], 270, 'late', LEFT],
    ['from its top', 'solstice-kestrel', 4, [200, 12_000], 180, 'slow', {}],
    ['from its top', 'meridian-lunar', 4, [200, 20_000], 180, 'late', {}],
  ] as const)
    it(`"Come home" brings ${vehicle} down alive from an orbit of ${orbit.join(' by ')} km, ${what}, with a ${hand} hand`, async () => {
      const page = await onOrbit(vehicle, fired, orbit, angle, resources);
      comesHome(page, HANDS[hand]);
      expectDown(page);
      expect(page.maxG).toBeLessThan(7);
    }, 240_000);

  it.each([
    ['meridian-lunar', 4, [200, 210], {}],
    ['solstice-kestrel', 3, [200, 210], LEFT],
    ['solstice-kestrel', 4, [200, 5000], {}],
  ] as const)('%s, %i stages gone, on an orbit of %j km: who cuts the engines the moment the card says so is on the way down', async (vehicle, fired, orbit, resources) => {
    const page = await onOrbit(vehicle, fired, orbit, 180, resources);
    const saysCut = ({ assist: { card } }: Page): boolean => card?.title === 'Cut the engines' || (card?.goals.find((g) => g.id === 'home')?.steps[0]?.text ?? '').startsWith('Cut the engines');
    for (let i = 0; i < 3000 && !page.until(saysCut, 0.3); i++) page.pursue('home', 1500, { hand: HANDS.tidy, stop: saysCut });
    expect(saysCut(page)).toBe(true);
    page.frame(['throttleCut']);
    page.run(20);
    expect(page.snapshot.readouts.throttle).toBe(0);
    // (Back to the menu of what could be done next would be back to the way home from its start.)
    page.follow(9000, { hand: HANDS.tidy, stop: (p) => over(p) || p.assist.card?.heading === 'Way down' || (p.assist.card?.goals[0]?.steps[0]?.keys.length ?? 0) > 0 });
    expect(page.assist.card?.heading).toBe('Way down');
  }, 120_000);

  it('while the engine above a dropped stage starts, nothing orders the key that would drop that one too', async () => {
    const page = await onOrbit('meridian-lunar', 3, [230, 235], 0);
    page.frame(['stage']);
    page.run(1);
    if (/once more/.test(page.notes.at(-1) ?? '')) page.frame(['stage']);
    const orders = new Set<string>();
    for (let i = 0; i < 6 * 60; i++) {
      page.frame();
      for (const { steps } of page.assist.card!.goals) for (const { text, keys } of steps) if (keys.includes('Space')) orders.add(text);
    }
    expect(page.ship!.parts.some((p) => p.modules.some((m) => m.type === 'engine' && m.active && !m.flameout))).toBe(true);
    expect([...orders]).toEqual([]);
  }, 240_000);

  it('a burn that went on for too long is put right, and the crew lives', async () => {
    const page = await onOrbit('solstice-kestrel', 4, [200, 5000], 180);
    slowed(page, 0.965);
    expect(page.snapshot.readouts.periapsisAltitude).toBeLessThan(-100_000);
    expect(page.assist.card!.goals[0]!.steps.map((x) => x.text).join(' ')).toMatch(/too steeply.*Point forward/);
    comesHome(page, HANDS.late);
    expectDown(page);
  }, 240_000);

  it('a way in that is far too steep is put right by one burn, though the hand is slow', async () => {
    const page = await onOrbit('solstice-kestrel', 4, [200, 5000], 180);
    slowed(page, 0.93);
    expect(comesHome(page, HANDS.slow)).toBe(1);
    expectDown(page);
  }, 240_000);

  it('a capsule that glides down on a steep way in is rolled over in time by the key the card shows', async () => {
    const page = await onOrbit('solstice-kestrel', 4, [-100, 2000], 280);
    page.frame(['sas:retrograde']);
    page.run(60);
    page.run(10, { roll: 1 });
    page.follow(3000, { hand: HANDS.late, stop: over });
    expect(page.story.map((x) => x.card.title)).toContain('Roll the capsule over');
    expectDown(page);
  }, 240_000);

  it('a crew that falls too steeply out of an orbit is told what to do sooner next time', async () => {
    const page = await onOrbit('solstice-kestrel', 4, [200, 2000], 180);
    slowed(page, 0.7);
    page.follow(3000, { stop: over });
    expect(page.loss.loss?.advice).toMatch(/from orbit too steeply/);
  }, 120_000);
});
