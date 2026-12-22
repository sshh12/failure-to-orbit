/**
 * A SEAT TAKEN IN A SHIP THAT CRUISES (the island fuzzer's seeds 2124 and 2818, found by the gate's third
 * thousand at builder F6's stop: "bob is seated in s2 and is not at a seat of it in island i10").
 *
 * An owner attaches to her parked ship ON A CLOCK THAT RUNS ABOVE THE PHYSICS WARP (U8b (ii): the clock she asked
 * for, to which the ship is solid). The ship cruises with that clock: the directory holds it, and no island is
 * opened. When the clock comes down, the ship materialises in an island (U7: in an island, its pilot at the helm,
 * before a control input is accepted). THE FAULT WAS THE HOST'S: the seats of a ship that goes cruising WITH its
 * pilots wait with it (`carried`), but a seat TAKEN while the directory held the ship was kept nowhere: the
 * vessel entered its island without its pilot.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { controls } from '../unit/sim-island/helpers';
import { hostRig } from './hostRig';

describe('a seat taken in a ship that cruises (the island fuzzer\'s seeds 2124 and 2818)', () => {
  it('an owner attaches to her parked ship on a clock above the physics warp: the ship cruises, no island; when the clock comes down the ship enters its island WITH HER AT THE HELM, and her control input is accepted', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    // Cat flies on a clock of her own, far above the physics warp.
    rg.parked('c', 'cat', 0);
    rg.seat('cat', 'c');
    rg.run(1);
    expect(rg.u.timeRequest('cat', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(100) }).ok).toBe(true);
    rg.host.settle();
    rg.run(1);
    const clock = rg.u.clocks.get(rg.u.pilots.get('cat')!.clockId!)!;
    expect(clock.kind).toBe('private');
    expect(clock.rate).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
    // Bob's ship is parked five kilometres away; he attaches to it ON HER CLOCK.
    rg.parked('b', 'bob', 5000);
    rg.u.connect('bob', 'BOB');
    expect(rg.u.attach('bob', 'b', clock.id)).toMatchObject({ ok: true, clockId: clock.id });
    rg.host.settle();
    // It cruises: the directory holds it, no island; the host holds his seat with the vessel.
    expect(rg.u.vessel('b')).toMatchObject({ status: 'cruising', islandId: null });
    expect(rg.host.islandOfMember('b')).toBeNull();
    rg.run(2);
    expect(rg.u.vessel('b')).toMatchObject({ status: 'cruising', islandId: null });
    // THE CLOCK COMES DOWN (his socket is declared lost: U16 holds the clock): the ship materialises in an island.
    rg.u.socketLost('bob');
    rg.host.settle();
    rg.run(0.1);
    const row = rg.u.vessel('b')!;
    expect(row).toMatchObject({ status: 'attended' });
    expect(row.islandId).not.toBeNull();
    const island = rg.host.islands.get(row.islandId!)!.island;
    // HE IS AT THE HELM OF A MEMBER (U7).
    expect(island.member('b')).toMatchObject({ attended: true, pilot: 'bob' });
    expect(island.seatOf('bob')?.vesselId).toBe('b');
    // Back on his socket, his input is accepted and applied.
    rg.u.socketBack('bob');
    rg.host.settle();
    rg.run(0.5);
    const hosted = rg.host.islandOfMember('b')!;
    expect(hosted.island.seatOf('bob')?.vesselId).toBe('b');
    const a = rg.host.input('bob', { kind: 'controls', vesselId: 'b', controls: controls({ throttle: 0.1 }), sasHold: null });
    expect(a.acceptance.accepted).toBe(true);
    rg.host.dispose();
  }, 120_000);
});
