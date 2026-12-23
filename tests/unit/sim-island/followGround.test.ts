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
    fine: () => asked.filter((a) => !a.coarse),
    terrain: {
      bodyLoaded: () => true,
      loadDisc: (_body: string, dir: Vec3, radius: number, slot: string, spacing?: number) =>
        new Promise<TerrainLoadResult>((resolve) => {
          held.add(slot);
          asked.push({ slot, along: Math.atan2(dir.y, dir.x) * R, radius, coarse: spacing !== undefined, answer: async (r = { ok: true }) => (resolve(r), void (await Promise.resolve())) });
        }),
      release: (slot: string) => void held.delete(slot),
      residency: () => ({ residentLevel: 7, availableLevel: 12, effectiveLevel: 7, complete: false }),
      book: (owner: string, bodyId: string, _radius: number, slots: readonly string[]) => (out.room ? (booked.set(owner, slots), { ok: true as const }) : refusal(owner, bodyId)),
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
    const coarse = a.asked.find((x) => x.coarse)!;
    expect(coarse.along + coarse.radius).toBeGreaterThan(250 * 55);
    await coarse.answer();
    await a.fine()[0]!.answer();
    expect(policy.pending()).toBeNull();
    expect(over(policy, 250 * 30)).toBe(false);
  });

  it('a refused successor leaves the craft the ground it has, and the old disc makes room once it is left', async () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    fly(policy, 250, 0, 0);
    await a.fine()[0]!.answer();
    fly(policy, 250, 0, 1100);
    const first = a.fine()[0]!.slot;
    await a.fine()[1]!.answer(refusal('x'));
    expect(policy.stateOf('vessel:v')).toBe('refused');
    expect(over(policy, 2500)).toBe(true);
    expect(a.held.has(first)).toBe(true);
    const n = a.fine().length;
    fly(policy, 250, 3300, 3300);
    expect(a.held.has(first)).toBe(false);
    expect(a.fine().length, 'asked again at once').toBe(n + 1);
    await a.fine().at(-1)!.answer();
    expect(over(policy, 3300)).toBe(true);
  });
});

describe('landing ground that is booked', () => {
  it('is promised before the descent, for both names its discs are held by, and given back with the vessel', () => {
    const a = authority();
    const policy = new TerrainPolicy(a.terrain);
    expect(policy.book('vessel:v', 'moon', true).state).toBe('in');
    fly(policy, 250, 0, 0);
    const [slots] = [...a.booked.values()];
    expect(slots).toContain(a.fine()[0]!.slot);
    // A path that no longer comes down takes back only what nobody asked for by name.
    policy.unbook('vessel:v', true);
    expect(a.booked.size).toBe(1);
    policy.drop('vessel:v');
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
