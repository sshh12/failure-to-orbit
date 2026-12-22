/**
 * The terrain policy against an authority with a byte budget (src/sim/island/terrainPolicy.ts; review 2 of
 * solar-system-sim, findings N1 and N3). No tiles: an authority of the test's own that holds whole bodies by
 * slot name, refuses what does not fit, and releases a body with its last slot, as the contract says.
 *  - N1: `pending()` is the requests IN FLIGHT. It settles when every one of them is answered, a refusal
 *    included, and is null while a refused request stands; when a refused request is asked again is a rule
 *    of the owner's looks (`retry`) and of the policy's own releases, stated in the module and held here.
 *  - N3: every policy takes its slots under a name of its own, so two policies over one authority that call
 *    their slots the same cannot release each other's.
 */
import { describe, expect, it } from 'vitest';
import type { TerrainHolding, TerrainLoadResult, TerrainProvider } from '@/core/contracts/terrain';
import { RETRY_EVERY, TerrainPolicy } from '@/sim/island/terrainPolicy';

const MIB = 1024 * 1024;
const BODY_BYTES = 16 * MIB;

interface Budgeted {
  terrain: TerrainProvider;
  /** The slots that hold each loaded body, as the authority names them. */
  holders(bodyId: string): string[];
  loaded(): string[];
  /** `loadBody` calls so far. */
  asked: string[];
  /** Hold a body under a slot of somebody else (no policy), and let it go. */
  take(bodyId: string, slot: string): void;
  release(slot: string): void;
  /** While true every read fails, as with the network away. */
  away: boolean;
}

/** An authority with room for `room` bodies: every body costs the same, a load that does not fit is refused with nothing changed. */
function budgeted(room: number): Budgeted {
  const bodies = new Map<string, Set<string>>();
  const slotBody = new Map<string, string>();
  const asked: string[] = [];
  const holdings = (): TerrainHolding[] => [...bodies].map(([bodyId, slots]) => ({ bodyId, bytes: BODY_BYTES, slots: [...slots].sort() }));
  const release = (slot: string): void => {
    const bodyId = slotBody.get(slot);
    if (bodyId === undefined) return;
    slotBody.delete(slot);
    const slots = bodies.get(bodyId)!;
    slots.delete(slot);
    if (slots.size === 0) bodies.delete(bodyId);
  };
  const hold = (bodyId: string, slot: string): TerrainLoadResult => {
    if (!bodies.has(bodyId) && bodies.size >= room) {
      return { ok: false, reason: 'overBudget', bodyId, slot, neededBytes: BODY_BYTES, budgetBytes: room * BODY_BYTES, usedBytes: bodies.size * BODY_BYTES, evictableBytes: 0, held: holdings() };
    }
    if (slotBody.get(slot) !== bodyId) release(slot);
    slotBody.set(slot, bodyId);
    if (!bodies.has(bodyId)) bodies.set(bodyId, new Set());
    bodies.get(bodyId)!.add(slot);
    return { ok: true };
  };
  const load = (bodyId: string, slot: string): Promise<TerrainLoadResult> => {
    asked.push(`${bodyId}<-${slot}`);
    // never in within the call that makes it
    return Promise.resolve().then(() => {
      if (out.away) throw new Error('failed on every mirror');
      return hold(bodyId, slot);
    });
  };
  const terrain = {
    bodyLoaded: (bodyId: string): boolean => bodies.has(bodyId),
    loadBody: load,
    loadDisc: (bodyId: string, _dir: unknown, _radius: number, slot: string): Promise<TerrainLoadResult> => load(bodyId, slot),
    release,
    residency: () => ({ residentLevel: 0, availableLevel: 0, effectiveLevel: 0, complete: true }),
  } as unknown as TerrainProvider;
  const out: Budgeted = { away: false, terrain, holders: (bodyId) => [...(bodies.get(bodyId) ?? [])].sort(), loaded: () => [...bodies.keys()].sort(), asked, take: (bodyId, slot) => void hold(bodyId, slot), release };
  return out;
}

/** Await everything in flight. */
async function settle(policy: TerrainPolicy): Promise<void> {
  for (let p = policy.pending(); p !== null; p = policy.pending()) await p;
}

describe('a refused request and who waits for it (N1)', () => {
  it('pending() settles at the refusal and is null while the refusal stands', async () => {
    const a = budgeted(1);
    a.take('venus', 'other');
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:i', 'mars');
    const pending = policy.pending();
    expect(pending).not.toBeNull();
    expect(policy.stateOf('body:i')).toBe('loading');
    expect(policy.refusal()).toBeNull();
    // It settles at the answer, which is a refusal: whoever awaits it returns.
    await pending;
    expect(policy.stateOf('body:i')).toBe('refused');
    expect(policy.pending()).toBeNull();
    expect(policy.refusal()).toMatchObject({ reason: 'overBudget', bodyId: 'mars' });
    expect(policy.refusals()).toEqual([{ slot: 'body:i', refusal: policy.refusal(), blocking: true }]);
    expect(policy.holds('body:i', 'mars')).toBe(false);
    expect(policy.refused).toBe(1);
    // A caller that only awaits returns too, at once.
    await settle(policy);
    expect(a.asked).toHaveLength(1);
  });

  it('a hint that is refused holds nobody: it is listed, and it is not the refusal the simulation waits for', async () => {
    const a = budgeted(1);
    a.take('venus', 'other');
    const policy = new TerrainPolicy(a.terrain);
    policy.track('impact:v', 'mars', 3.39e6, { x: 1, y: 0, z: 0 }, 3000, 500, false);
    await settle(policy);
    expect(policy.stateOf('impact:v')).toBe('refused');
    expect(policy.refusal()).toBeNull();
    expect(policy.refusals().map((r) => [r.slot, r.blocking])).toEqual([['impact:v', false]]);
  });

  it('asked again at the look after a body its refusal named was released: the next call, not the 120th', async () => {
    const a = budgeted(1);
    a.take('venus', 'other');
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:i', 'mars');
    await settle(policy);
    expect(policy.refusal()!.held.map((h) => h.bodyId)).toEqual(['venus']);
    // Looks while nothing came free: nothing is asked (short of the count).
    for (let k = 0; k < RETRY_EVERY - 2; k++) policy.retry('body:i');
    expect(a.asked).toHaveLength(1);
    expect(policy.pending()).toBeNull();
    // The other holder lets go. Nobody tells the policy; its owner's next look finds the body gone and asks again.
    a.release('other');
    policy.retry('body:i');
    expect(a.asked).toHaveLength(2);
    expect(policy.stateOf('body:i')).toBe('loading');
    // While it is asked again it is in flight, not a refusal: an awaiter waits for the answer.
    expect(policy.refusal()).toBeNull();
    const pending = policy.pending();
    expect(pending).not.toBeNull();
    await pending;
    expect(policy.holds('body:i', 'mars')).toBe(true);
    expect(policy.pending()).toBeNull();
    expect(policy.refusal()).toBeNull();
    expect(a.loaded()).toEqual(['mars']);
  });

  it('asked again at every RETRY_EVERY-th look when no body was released (room may have come free otherwise), and refused again without a spin', async () => {
    const a = budgeted(1);
    a.take('venus', 'other');
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:i', 'mars');
    await settle(policy);
    for (let round = 1; round <= 3; round++) {
      for (let k = 0; k < RETRY_EVERY - 1; k++) policy.retry('body:i');
      expect(a.asked).toHaveLength(round);
      expect(policy.pending()).toBeNull();
      policy.retry('body:i');
      expect(a.asked).toHaveLength(round + 1);
      await settle(policy);
      expect(policy.stateOf('body:i')).toBe('refused');
      expect(policy.refusal()).toMatchObject({ bodyId: 'mars' });
    }
    // and at once when its owner says so
    policy.retry('body:i', true);
    expect(a.asked).toHaveLength(5);
    await settle(policy);
  });

  it('asked again when the policy itself lets go of a slot, and a refused slot that is dropped is nobody\'s wait', async () => {
    const a = budgeted(1);
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:first', 'venus');
    await settle(policy);
    policy.hold('body:second', 'mars');
    policy.hold('body:third', 'titan');
    await settle(policy);
    expect(policy.refusals().map((r) => r.slot)).toEqual(['body:second', 'body:third']);
    expect(policy.refusal()!.bodyId).toBe('mars');
    // The third is given up: it is forgotten, refused as it stood.
    policy.drop('body:third');
    await settle(policy);
    expect(policy.stateOf('body:third')).toBeNull();
    expect(policy.refusal()!.bodyId).toBe('mars');
    // The first is let go: memory came free here, the refused one is asked at once and comes in.
    policy.drop('body:first');
    expect(policy.stateOf('body:second')).toBe('loading');
    await settle(policy);
    expect(policy.holds('body:second', 'mars')).toBe(true);
    expect(policy.refusal()).toBeNull();
    expect(a.loaded()).toEqual(['mars']);
  });
});

describe('a read that fails', () => {
  /** Looks until the slot is asked again. */
  const looks = (a: Budgeted, policy: TerrainPolicy, slot: string): number => {
    const before = a.asked.length;
    for (let n = 1; n <= 5000; n++) {
      policy.retry(slot);
      if (a.asked.length > before) return n;
    }
    return Infinity;
  };

  it('is asked again by the looks of its owner, less and less often and for ever, and the ground is there when it comes in', async () => {
    const a = budgeted(2);
    a.away = true;
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:i', 'mars');
    await expect(policy.pending()).rejects.toThrow('failed on every mirror');
    const waits: number[] = [];
    for (let k = 0; k < 6; k++) {
      expect(policy.stateOf('body:i')).toBe('failed');
      expect(() => policy.throwIfBroken()).not.toThrow();
      waits.push(looks(a, policy, 'body:i'));
      await policy.pending()!.catch(() => undefined);
    }
    expect(waits[1]).toBeGreaterThan(waits[0]!);
    expect(waits[5]).toBeLessThan(Infinity);
    expect(waits[5]).toBe(waits[4]);
    a.away = false;
    looks(a, policy, 'body:i');
    await settle(policy);
    expect(policy.holds('body:i', 'mars')).toBe(true);
    expect(() => policy.throwIfBroken()).not.toThrow();
  });

  it('a hint that fails breaks nothing, and a disc is not asked for at every step while the network is away', async () => {
    const a = budgeted(2);
    a.away = true;
    const policy = new TerrainPolicy(a.terrain);
    const track = (slot: string, blocking: boolean): void => policy.track(slot, 'mars', 3.39e6, { x: 1, y: 0, z: 0 }, 3000, 500, blocking);
    track('impact:v', false);
    track('vessel:v', true);
    await policy.pending()!.catch(() => undefined);
    for (let k = 0; k < 100; k++) {
      track('impact:v', false);
      track('vessel:v', true);
      policy.throwIfBroken();
    }
    expect(a.asked).toHaveLength(2);
  });
});

describe('the slots of a policy are its own (N3)', () => {
  it('two policies over one authority with the same slot names hold under different names, and neither releases the other\'s', async () => {
    const a = budgeted(4);
    const one = new TerrainPolicy(a.terrain);
    const two = new TerrainPolicy(a.terrain);
    expect(one.name).not.toBe(two.name);
    for (const policy of [one, two]) {
      policy.hold('body:local', 'iapetus');
      policy.track('vessel:meridian-lunar', 'iapetus', 7.3e5, { x: 1, y: 0, z: 0 }, 1500, 500);
    }
    await settle(one);
    await settle(two);
    // Four holders under four names: each policy's name before the slot as its owner calls it.
    expect(a.holders('iapetus')).toEqual([one.providerSlot('body:local'), one.providerSlot('vessel:meridian-lunar'), two.providerSlot('body:local'), two.providerSlot('vessel:meridian-lunar')].sort());
    expect(one.providerSlot('body:local')).toBe(`${one.name}/body:local`);
    expect(new Set(a.holders('iapetus')).size).toBe(4);
    // and back: which of the authority's holders are a policy's, as their owner calls them
    expect(a.holders('iapetus').map((s) => one.ownSlot(s)).filter((s) => s !== null)).toEqual(['body:local', 'vessel:meridian-lunar']);
    expect(two.ownSlot(one.providerSlot('body:local'))).toBeNull();
    expect(two.ownSlot('body:local')).toBeNull();
    // One lets go of everything: the other's holds stand, at the authority and in its own books.
    one.drop('body:local');
    one.drop('vessel:meridian-lunar');
    expect(a.holders('iapetus')).toEqual([two.providerSlot('body:local'), two.providerSlot('vessel:meridian-lunar')].sort());
    expect(a.loaded()).toEqual(['iapetus']);
    expect(two.holds('body:local', 'iapetus')).toBe(true);
    // The owner's side of the names is unchanged: it asks, reads and drops by the slot as it calls it.
    expect(two.bodyOf('body:local')).toBe('iapetus');
    expect(two.stateOf('vessel:meridian-lunar')).toBe('in');
    expect(one.stateOf('body:local')).toBeNull();
    two.drop('vessel:meridian-lunar');
    two.drop('body:local');
    expect(a.loaded()).toEqual([]);
  });

  it('a refusal is told in the slot as its owner calls it', async () => {
    const a = budgeted(1);
    a.take('venus', 'other');
    const policy = new TerrainPolicy(a.terrain);
    policy.hold('body:i', 'mars');
    await settle(policy);
    expect(policy.refusals().map((r) => r.slot)).toEqual(['body:i']);
    // (the authority's own answer names its slot, which is the policy's name and the owner's)
    expect(policy.refusal()!.slot).toBe(policy.providerSlot('body:i'));
  });

  it('every policy of a process has another name', () => {
    const a = budgeted(1);
    const names = new Set<string>();
    for (let k = 0; k < 50; k++) names.add(new TerrainPolicy(k % 2 === 0 ? a.terrain : budgeted(1).terrain).name);
    expect(names.size).toBe(50);
  });
});
