/**
 * A KEY STATES THE CRAFT WITH A PILOT AT ITS HELM, STEPPED OR NOT (netcode-client:
 * a predicting replica can integrate a craft the server holds at rest under its pilot, and then no key and no
 * delta stated the craft). `islandKeyOf` stated the members whose mode is `integrated` and no other; it now
 * states the helm's craft too, with the island's own pose of that tick and its control state, once a key. A
 * delta carries the stepped members only, as before, against the key that holds them all.
 */
import { describe, expect, it } from 'vitest';
import type { WireStation } from '@/core/contracts/wire';
import { readState } from '@/core/controls/pack';
import { v3 } from '@/core/math/vec3';
import { quantizePose } from '@/net/codec/quant';
import { FERRY } from './hostRig';
import { rigWithMessages, wireExact } from './replica';

describe('a key states the craft the server holds at rest under its pilot (request universe-directory-15)', () => {
  it('a pilot in a ferry that coasts alone: the key states her craft at its slot with the island\'s pose of the tick and her levers; a delta of the coast holds nothing; under thrust the same key serves, and the delta states her craft', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(3);
    const rocket = rg.host.islandDeps.defs.controls!['rocket']!;
    const values: number[] = [];
    const hosted = rg.host.islandOfMember('alpha')!;
    const member = hosted.island.member('alpha')!;
    // The server does not step her craft: it coasts on rails, a function of the tick.
    expect(member.mode).toBe('rails');
    expect(member.pilot).toBe('ann');
    const key = feed.key('ann')!;
    expect(key.vesselIds).toEqual(['alpha']);
    expect(key.ownVesselId).toBe('alpha');
    expect(key.ownSlot).toBe(member.slot);
    const stated = key.message.vessels[0]!;
    expect(stated.slot).toBe(member.slot);
    // The island's own pose of that tick, to the bit (float64 position and velocity).
    expect(key.message.tick).toBe(hosted.island.tick);
    expect(stated.pos).toEqual({ ...member.vessel.r });
    expect(stated.vel).toEqual({ ...member.vessel.v });
    const throttle = (s: WireStation): number => (readState(rocket, s.controls, values) ? values[0]! : NaN);
    expect(throttle(stated.stations[0]!)).toBe(0);
    // A delta of the coast against that key: the key still holds (the same members at the same slots) and no member is stepped.
    await rg.fly(0.2);
    const coasting = feed.delta('ann', key, quantizePose)!;
    expect(coasting).not.toBeNull();
    expect(coasting.keyTick).toBe(key.message.tick);
    expect(coasting.vessels).toEqual([]);
    // She opens the throttle: her craft is stepped, and the key that stated it at rest serves the delta.
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
    await rg.fly(0.3);
    expect(hosted.island.member('alpha')!.mode).toBe('integrated');
    const burning = feed.delta('ann', key, quantizePose)!;
    expect(burning).not.toBeNull();
    expect(burning.vessels.map((v) => v.slot)).toEqual([member.slot]);
    expect(throttle(burning.vessels[0]!.stations![0]!)).toBe(Math.round(0.2 * 255) * 257);
    // The next key states her craft as before.
    expect(feed.key('ann')!.vesselIds).toEqual(['alpha']);
    rg.host.dispose();
  }, 120_000);

  it('two ships in one island, one flown, one parked with nobody aboard: the key states the stepped members and the flown one, and no member that is neither', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('parked', 'pat', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    await rg.fly(3);
    const island = rg.host.islandOfMember('alpha')!.island;
    expect(island.member('parked')).not.toBeNull();
    const stepped = island.members.filter((m) => m.mode === 'integrated').map((m) => m.vessel.id);
    const key = feed.key('ann')!;
    // Every stepped member is stated, as before; her craft is stated whether it is stepped or not; a member that
    // is neither stepped nor flown is a function of the tick on both sides and is in no key.
    for (const id of stepped) expect(key.vesselIds).toContain(id);
    expect(key.vesselIds).toContain('alpha');
    expect(key.vesselIds.length).toBe(new Set([...stepped, 'alpha']).size);
    rg.host.dispose();
  }, 120_000);
});
