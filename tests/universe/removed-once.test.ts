/**
 * A REMOVAL IS TOLD TO A SESSION ONCE (ARCHITECTURE 13.5, 17.2: an event is an edge; request universe-directory-11).
 * A vessel that goes from an island is told of by two paths: the island's own event, to every pilot aboard the
 * island, and the fate, to every connected owner of a craft of the vessel. A session aboard the island that also
 * owned a craft of the vessel was sent `vesselRemoved` twice (netcode-client's reversal line, seed 2: the lander's
 * legs and descent stage, twice each). THE ISLAND'S EVENT TELLS WHOEVER IS ABOARD; THE FATE TELLS THE OWNERS WHO
 * ARE NOT. Both memberships, as the host says the two (the island's events of a report, then the fate).
 */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { cloneVessel } from '@/sim/vessel';
import type { HostFate } from '@/universe/host';
import { TPS } from './fixtures';
import { FERRY } from './hostRig';
import { rigWithMessages } from './replica';

const removals = (batch: readonly ServerMessage[], vesselId: string): { epoch: number; tick: number; reason: string }[] =>
  batch.flatMap((m) => (m.type === 'event' && m.event.type === 'vesselRemoved' && m.event.vesselId === vesselId ? [{ epoch: m.epoch, tick: m.tick, reason: m.event.reason }] : []));

describe('a removal is told to a session once (request universe-directory-11)', () => {
  it('a vessel that went from an island: a pilot aboard who owns a craft of it is told by the island\'s event alone; an owner who is not aboard, by the fate alone; a pilot aboard who owns nothing of it, by the island\'s event', async () => {
    const { rg, feed } = await rigWithMessages();
    const { vessel } = rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    // (cat has a session and no seat: she owns a piece that is in the others' island.)
    rg.u.connect('cat', 'CAT');
    await rg.fly(3);
    const h = rg.host.islandOfMember('alpha')!;
    expect(rg.host.islandOfMember('beta')!.id).toBe(h.id);
    for (const id of ['ann', 'bob', 'cat']) feed.take(id);
    const epoch = rg.u.islands.get(h.id)!.epoch;
    const ut = h.island.tick / TPS;
    /** A piece of `owner` goes from the island by `reason`: the island's event of the report, then the fate, as the host says them. */
    const goes = (vesselId: string, owner: string, from: HostFate['from']): void => {
      const piece = cloneVessel(vessel);
      piece.id = vesselId;
      for (const c of piece.crafts) c.ownerId = owner;
      const event: SimEvent = { type: 'vesselRemoved', ut, vesselId, reason: 'impact' };
      // (Said to the island's stream, which is what listens to the host: `HostMessages.stream`.)
      if (from === 'island') feed.stream.events({ islandId: h.id, clockId: h.clockId, bodyId: h.island.bodyId, tick: h.island.tick }, [event]);
      feed.stream.gone({ vesselId, name: vesselId, vessel: piece, bodyId: h.island.bodyId, ut, reason: 'impact', latitude: 0, longitude: 0, from });
    };
    goes('alpha~legs', 'ann', 'island');
    goes('gamma~stage', 'cat', 'island');
    goes('delta~stage', 'ann', 'outside');
    const ann = feed.take('ann');
    const bob = feed.take('bob');
    const cat = feed.take('cat');
    // ANN, aboard and the owner: once, the island's event (the island's epoch, the tick its advance ended at).
    expect(removals(ann, 'alpha~legs')).toEqual([{ epoch, tick: h.island.tick, reason: 'impact' }]);
    // BOB, aboard and no owner: the island's event. CAT, the owner, not aboard: the fate (no island: epoch 0).
    expect(removals(bob, 'alpha~legs')).toEqual([{ epoch, tick: h.island.tick, reason: 'impact' }]);
    expect(removals(cat, 'alpha~legs')).toEqual([]);
    expect(removals(ann, 'gamma~stage')).toEqual([{ epoch, tick: h.island.tick, reason: 'impact' }]);
    expect(removals(cat, 'gamma~stage')).toEqual([{ epoch: 0, tick: Math.round(ut * TPS), reason: 'impact' }]);
    // A vessel that went outside every island (no event of an island): its owner is told by the fate, once.
    expect(removals(ann, 'delta~stage')).toEqual([{ epoch: 0, tick: Math.round(ut * TPS), reason: 'impact' }]);
    expect(removals(bob, 'delta~stage')).toEqual([]);
    rg.host.dispose();
  }, 120_000);
});
