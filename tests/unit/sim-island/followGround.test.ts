/**
 * THE GROUND UNDER A FLYER, ASKED FOR EARLY AND KEPT LATE (src/sim/island/terrainPolicy.ts, `follow` and `book`), against an
 * authority of the test's own that answers when it is told to.
 */
import { describe, expect, it } from 'vitest';
import type { TerrainLoadResult, TerrainProvider } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math/vec3';
import { GROUND_LEAD, TerrainPolicy } from '@/sim/island/terrainPolicy';

const R = 1.7e6;
/** The direction `metres` along the track. */
const at = (metres: number): Vec3 => ({ x: Math.cos(metres / R), y: Math.sin(metres / R), z: 0 });

function authority() {
  const asked: { slot: string; along: number; radius: number; coarse: boolean; answer: (r?: TerrainLoadResult) => Promise<void> }[] = [];
  const held = new Set<string>();
  const booked = new Map<string, readonly string[]>();
  const out = {
    asked,
    held,
    booked,
    room: true,
    /** Metres of ground the last booking was asked for. */
    promised: 0,
    fine: () => asked.filter((a) => !a.coarse),
    terrain: {
      bodyLoaded: () => true,
      loadBody: (_body: string, slot: string) => (held.add(slot), Promise.resolve({ ok: true })),
      loadDisc: (_body: string, dir: Vec3, radius: number, slot: string, spacing?: number) =>
        new Promise<TerrainLoadResult>((resolve) => {
          held.add(slot);
          asked.push({ slot, along: Math.atan2(dir.y, dir.x) * R, radius, coarse: spacing !== undefined, answer: async (r = { ok: true }) => (resolve(r), void (await Promise.resolve())) });
        }),
      release: (slot: string) => void held.delete(slot),
      residency: () => ({ residentLevel: 7, availableLevel: 12, effectiveLevel: 7, complete: false }),
      book: (owner: string, bodyId: string, radius: number, slots: readonly string[]) => ((out.promised = radius), out.room ? (booked.set(owner, slots), { ok: true as const }) : refusal(owner, bodyId)),
      unbook: (owner: string) => void booked.delete(owner),
    } as unknown as TerrainProvider,
  };
  return out;
}
const refusal = (slot: string, bodyId = 'moon'): TerrainLoadResult => ({ ok: false, reason: 'overBudget', bodyId, slot, neededBytes: 2, budgetBytes: 1, usedBytes: 1, evictableBytes: 0, held: [] });

/** Fly along the track at `speed` from `from` to `to` metres, looking every 33 ms. */
function fly(policy: TerrainPolicy, speed: number, from: number, to: number): void {
  for (let x = from; x <= to; x += speed / 30) policy.follow('vessel:v', 'moon', R, at(x), at(x + speed * GROUND_LEAD));
}
const over = (policy: TerrainPolicy, metres: number): boolean => policy.isFinalAround('moon', R, at(metres), 30);

describe('the ground a flyer is given', () => {
  it('is asked for by time to the edge: ahead of the craft, and again while it still flies over the last', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    await a.fine()[0]!.answer();
    expect(over(policy, 0) && over(policy, 250 * GROUND_LEAD), 'the first disc reaches from the craft to its lead').toBe(true);
    let x = 0;
    while (a.fine().length === 1) fly(policy, 250, (x += 250 / 30), x);
    expect(over(policy, x + 250 * (GROUND_LEAD - 0.5)), 'the next is asked for with nearly the whole lead still in hand').toBe(true);
    expect(a.fine()[1]!.along).toBeGreaterThan(a.fine()[0]!.along + 900);
    // Standing still asks for nothing more, and a slow craft for a disc around itself.
    const slow = new TerrainPolicy(a.terrain);
    slow.follow('vessel:s', 'moon', R, at(0), at(0));
    const n = a.fine().length;
    slow.follow('vessel:s', 'moon', R, at(3), at(3));
    expect(a.fine().length).toBe(n);
    expect(a.fine().at(-1)!.along).toBeCloseTo(0, 3);
  });

  it('stays until its successor is in, and is given back then', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    await a.fine()[0]!.answer();
    fly(policy, 250, 0, 2500);
    expect(a.fine().length).toBe(2);
    expect(policy.stateOf('vessel:v')).toBe('loading');
    expect(over(policy, 2500)).toBe(true);
    const first = a.fine()[0]!;
    const second = a.fine()[1]!;
    expect(second.slot).not.toBe(first.slot);
    expect(a.held.has(first.slot)).toBe(true);
    await second.answer();
    expect(a.held.has(first.slot)).toBe(false);
    expect(over(policy, 3900)).toBe(true);
    policy.drop('vessel:v');
    expect([...a.held], 'nothing is held for a craft that is gone').toEqual([]);
  });

  it('coarse ground a minute ahead is fetched, waited for by nobody, and never final', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    const track = () => a.asked.filter((x) => x.coarse);
    expect(track(), 'the ground she could come to stand for is read first').toEqual([]);
    await a.fine()[0]!.answer();
    fly(policy, 250, 9, 9);
    expect(track()[0]!.along + track()[0]!.radius).toBeGreaterThan(250 * 55);
    await track()[0]!.answer();
    expect(policy.pending()).toBeNull();
    expect(over(policy, 250 * 30)).toBe(false);
    // A craft that has slowed down needs no ground a minute ahead: its memory is there for others.
    expect(a.held.has(track()[0]!.slot)).toBe(true);
    policy.follow('vessel:v', 'moon', R, at(100), at(100 + 5 * GROUND_LEAD));
    expect(a.held.has(track()[0]!.slot)).toBe(false);
  });

  it('a refused successor leaves the craft the ground it has, and the old disc makes room once it is left', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    await a.fine()[0]!.answer();
    fly(policy, 250, 0, 1100);
    const first = a.fine()[0]!.slot;
    await a.fine()[1]!.answer(refusal('x'));
    // (A smaller one is tried at once, which may still fit.)
    fly(policy, 250, 1100, 1100);
    expect(a.fine()[2]!.radius).toBeLessThan(a.fine()[1]!.radius);
    await a.fine()[2]!.answer(refusal('x'));
    expect(policy.stateOf('vessel:v')).toBe('refused');
    fly(policy, 250, 1100, 1500);
    expect(a.fine().length).toBe(3);
    expect(over(policy, 2500)).toBe(true);
    expect(a.held.has(first)).toBe(true);
    fly(policy, 250, 3300, 3300);
    expect(a.held.has(first)).toBe(false);
    expect(a.fine().length, 'asked again at once').toBe(4);
    await a.fine().at(-1)!.answer();
    expect(over(policy, 3300)).toBe(true);
  });

  it('a smaller disc that fits where the large one did not carries the craft, and the next is asked for at full size', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    await a.fine()[0]!.answer(refusal('x'));
    fly(policy, 250, 1, 1);
    await a.fine()[1]!.answer();
    expect(over(policy, 300)).toBe(true);
    fly(policy, 250, 1, 100);
    expect(a.fine().length, 'it is not asked for again at every look').toBe(2);
    let x = 100;
    while (a.fine().length === 2) fly(policy, 250, (x += 250 / 30), x);
    expect(over(policy, x)).toBe(true);
    expect(a.fine()[2]!.radius).toBeCloseTo(a.fine()[0]!.radius, 3);
  });
});

describe('landing ground that is booked', () => {
  it('is promised before the descent for the largest disc it can ask for and the one before that, and given back with the vessel', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    expect(policy.book('vessel:v', 'moon', true).state).toBe('in');
    const [slots] = [...a.booked.values()];
    // Flown at every speed: two discs, one after the other, lie in what was promised.
    for (const speed of [60, 250, 1000]) {
      const from = a.fine().length;
      policy.follow('vessel:v', 'moon', R, at(0), at(speed * GROUND_LEAD));
      await a.fine()[from]!.answer();
      for (let x = 0; a.fine().length === from + 1; x += speed / 30) policy.follow('vessel:v', 'moon', R, at(x), at(x + speed * GROUND_LEAD));
      const [one, two] = a.fine().slice(from) as [(typeof a.asked)[0], (typeof a.asked)[0]];
      expect(slots).toContain(one.slot);
      expect(slots).toContain(two.slot);
      expect(Math.max(one.along + one.radius, two.along + two.radius) - Math.min(one.along - one.radius, two.along - two.radius), `${speed} m/s`).toBeLessThan(2 * a.promised + 50);
      policy.drop('vessel:v');
    }
    policy.unbook('vessel:v');
    expect(a.booked.size).toBe(0);
    expect([...a.held], 'the body it was held on is let go with it').toEqual([]);
  });

  it('one that was asked for by name stands until the landing it was for', () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    policy.book('vessel:v', 'moon', true);
    // Asked for on the ground before a hop; it climbs out of the low regime, coasts, and comes down.
    policy.seen('vessel:v', 'moon', true);
    policy.seen('vessel:v', 'moon', false);
    policy.drop('vessel:v');
    policy.unbook('vessel:v', true);
    policy.book('vessel:v', 'earth');
    policy.seen('vessel:v', 'earth', true);
    expect(a.booked.size).toBe(1);
    expect(policy.bookingOf('vessel:v')).toBe('in');
    policy.seen('vessel:v', 'moon', true);
    expect(a.booked.size).toBe(0);
  });

  it('a refusal says so to who asks before the burn, who may ask again at once', () => {
    const a = authority();
    a.room = false;
    const policy = new TerrainPolicy(a.terrain);
    expect(policy.book('vessel:v', 'moon', true)).toMatchObject({ state: 'refused', refusal: { bodyId: 'moon' } });
    a.room = true;
    expect(policy.book('vessel:v', 'moon', true).state).toBe('in');
  });
});
