/**
 * LIFETIMES AND FATES ON REAL ISLANDS (lead instruction of 2026-12-01; the two faults builder 3A's gate found
 * in the host):
 *  - a FRAGMENT lives `contact.fragmentLifetime` of simulation FROM ITS OWN SEPARATION, whenever its craft was
 *    launched: a piece shed 150 s into a flight is there for its 60 s and is not removed the moment it parts
 *    from its ship; a piece that is no fragment (a spent stage) is kept `debrisRetention` from the moment it
 *    LEFT every island (15.5), not from its beginning;
 *  - THE FATE of a vessel the directory removes carries the vessel BY VALUE, in its last state about ITS body,
 *    for every kind of removal: a member of an island (a recovery, an expired fragment), a vessel on its conic,
 *    a wreck at rest. Tested about the Moon, where the root body's frame would give another sub-point.
 */
import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { makeOrbit, propagate } from '@/sim/orbit';
import { comStateOf, IslandEnv } from '@/sim/island';
import { holdOnGround, type Vessel } from '@/sim/vessel';
import { controls, orbiter } from '../unit/sim-island/helpers';
import { pick, rulesWith, TPS } from './fixtures';
import { CAPSULE, hostRig } from './hostRig';

describe('a fragment lives its lifetime from its own separation (15.5; decision D15)', () => {
  it('a staging 150 s into a flight: the pieces that part from the ship are there for their 60 s of simulation, then go; a spent stage is kept two hours from the moment it left the island', async () => {
    // (The fairing panels of this stack are 1.5 t: the mass limit is raised so that they are fragments; the interstage, 678 t, is not.)
    const rg = await hostRig(rulesWith({ contact: { fragmentMassLimit: 2000 } }), { padDuties: false });
    const life = rg.u.rules.contact.fragmentLifetime;
    rg.ship('s', 'ann', v3.zero(), v3.zero(), 2);
    rg.seat('ann', 's');
    // The craft was launched (its craft joined it) 150 s before anything is shed: more than a fragment's lifetime.
    rg.run(150);
    expect(150).toBeGreaterThan(life);
    rg.host.input('ann', { kind: 'controls', vesselId: 's', controls: controls({ throttle: 1 }), sasHold: null });
    rg.run(2);
    rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'stage' } });
    rg.run(1);
    rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'stage' } });
    rg.run(1);
    const shed = rg.events.find((e) => e.type === 'fairingJettisoned')!;
    expect(shed).toBeDefined();
    const born = Math.round(shed.ut * TPS);
    const panels = [...rg.u.vessels.values()].filter((r) => r.id.includes('fairing')).map((r) => r.id);
    expect(panels.length).toBeGreaterThanOrEqual(2);
    // The rows of the pieces count from the separation, not from the launch of the craft they came off.
    for (const id of panels) expect(rg.u.vessel(id)!.crafts.every((c) => c.joinedTick >= born && c.joinedTick <= born + 4)).toBe(true);
    // The ship burns on and the pieces part from it (twice the join distance): passive, and still there.
    const at = (seconds: number): void => rg.run((born + seconds * TPS - rg.u.liveTick()) / TPS);
    at(45);
    for (const id of panels) expect(rg.u.vessel(id), `${id} 45 s after its separation`).toMatchObject({ status: 'passive' });
    expect(rg.seen.filter((e) => e.kind === 'removed')).toEqual([]);
    const leftAtWall = rg.time.wallMs();
    at(life - 2);
    for (const id of panels) expect(rg.u.vessels.has(id), `${id} ${life - 2} s after its separation`).toBe(true);
    // Their lifetime is over: removed by the host of their pacing clock, reason `expired`, told like every removal.
    at(life + 3);
    for (const id of panels) expect(rg.u.vessels.has(id), `${id} ${life + 3} s after its separation`).toBe(false);
    expect(pick(rg.seen, 'removed').map((e) => [e.vesselId, e.reason]).sort()).toEqual(panels.map((id) => [id, 'expired']).sort());
    expect(rg.fates.filter((f) => panels.includes(f.vesselId)).every((f) => f.vessel !== null && f.reason === 'expired' && f.bodyId === rg.earth)).toBe(true);
    // The spent stage is no fragment: it is there, passive, and its two hours count from when it left the island.
    const spent = [...rg.u.vessels.values()].find((r) => r.id.includes('interstage'))!;
    expect(spent.massKg).toBeGreaterThan(rg.u.rules.contact.fragmentMassLimit);
    expect(spent.status).toBe('passive');
    expect(spent.expiryBaseWallMs).toBeGreaterThan(leftAtWall - 45_000);
    expect(spent.expiryBaseWallMs).toBeLessThanOrEqual(leftAtWall);
    expect(spent.expiryBaseWallMs).toBeGreaterThan(rg.time.wallMs() - (life + 3) * 1000);
  }, 120_000);
});

describe('the fate of a vessel the directory removes carries the vessel, about its own body (the Moon)', () => {
  /** A capsule on a circular orbit about the Moon, `altitude` metres up, entered as a passive row. */
  function lunar(rg: Awaited<ReturnType<typeof hostRig>>, id: string, owner: string | null, altitude: number, offset = v3.zero()): Vessel {
    const moon = rg.system.body(rg.moon);
    const vessel = orbiter(rg.defs, id, CAPSULE, moon.mu, moon.radius + altitude, offset);
    for (const c of vessel.crafts) c.ownerId = owner;
    if (owner !== null) rg.u.account(owner);
    rg.host.enter(vessel, rg.moon, rg.u.liveTick());
    return vessel;
  }

  /** The sub-point of a position about the Moon at `ut` (planetocentric). */
  function subPoint(rg: Awaited<ReturnType<typeof hostRig>>, r: { x: number; y: number; z: number }, ut: number): { latitude: number; longitude: number } {
    const f = quat.rotateInv(rg.system.orientation(rg.moon, ut), v3.normalize(r));
    return { latitude: Math.atan2(f.z, Math.hypot(f.x, f.y)), longitude: Math.atan2(f.y, f.x) };
  }

  it('a member of an island that the directory removes (a recovery): the vessel by value, the Moon, its sub-point there', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    lunar(rg, 'alpha', 'ann', 100_000);
    lunar(rg, 'beta', 'bob', 100_000, { x: 0, y: 400, z: 0 });
    const { island } = rg.seat('ann', 'alpha');
    rg.run(30);
    expect(island.bodyId).toBe(rg.moon);
    // Bob's parked capsule is beside ann's: admitted to her island as a copy; a directory removal that must act now takes it out through the island.
    expect(island.member('beta')).not.toBeNull();
    const before = island.stateOf('beta')!;
    const ut = island.ut;
    const expected = subPoint(rg, before.r, ut);
    expect(rg.u.remove('beta', 'recovered', true)).toBe('removed');
    rg.host.settle();
    const fate = rg.fates.find((f) => f.vesselId === 'beta')!;
    expect(fate).toMatchObject({ reason: 'recovered', bodyId: rg.moon, ut });
    expect(fate.vessel).not.toBeNull();
    expect(fate.vessel!.id).toBe('beta');
    expect(fate.latitude).toBeCloseTo(expected.latitude, 9);
    expect(fate.longitude).toBeCloseTo(expected.longitude, 9);
    // The vessel as it was: about the Moon, 100 km up (not a state about the root body).
    expect(v3.len(fate.vessel!.r) - rg.system.body(rg.moon).radius).toBeGreaterThan(90_000);
    expect(v3.len(fate.vessel!.r) - rg.system.body(rg.moon).radius).toBeLessThan(110_000);
    expect(island.member('beta')).toBeNull();
  });

  it('a member that IS the island\'s own (a piece that came off in it, expired by its rule): the fate has it, from the island, about the Moon', async () => {
    const rg = await hostRig(rulesWith({ contact: { fragmentMassLimit: 1e9, fragmentLifetime: 20 } }), { padDuties: false });
    const moon = rg.system.body(rg.moon);
    const vessel = orbiter(rg.defs, 's', 4, moon.mu, moon.radius + 100_000);
    for (const c of vessel.crafts) c.ownerId = 'ann';
    rg.u.account('ann');
    rg.host.enter(vessel, rg.moon, rg.u.liveTick());
    const { island } = rg.seat('ann', 's');
    rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'stage' } });
    rg.run(1);
    rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'stage' } });
    rg.run(2);
    const piece = island.members.find((m) => m.vessel.id !== 's');
    expect(piece, 'a piece came off').toBeDefined();
    const id = piece!.vessel.id;
    // It stays beside the ship (nothing burns): in the island when its lifetime ends.
    rg.run(rg.u.rules.contact.fragmentLifetime + 2);
    expect(rg.u.vessels.has(id)).toBe(false);
    const fate = rg.fates.find((f) => f.vesselId === id)!;
    expect(fate).toMatchObject({ reason: 'expired', bodyId: rg.moon, from: 'island' });
    expect(fate.vessel).not.toBeNull();
    expect(fate.vessel!.id).toBe(id);
    const expected = subPoint(rg, fate.vessel!.r, fate.ut);
    expect(fate.latitude).toBeCloseTo(expected.latitude, 12);
    expect(fate.longitude).toBeCloseTo(expected.longitude, 12);
    expect(v3.len(fate.vessel!.r) - moon.radius).toBeGreaterThan(90_000);
  });

  it.each([
    { near: 'somebody was near: each fate has the vessel, the Moon, and the sub-point of where it is', looked: true },
    { near: 'nobody was near: they are not built for it, and each fate has the same Moon and sub-point', looked: false },
  ])('a vessel on its conic and a wreck at rest, removed by the sweep, that $near', async ({ looked }) => {
    const rg = await hostRig(rulesWith({ expiry: { debrisRetention: 600, wreckRetention: 600, sweepInterval: 60 } }), { padDuties: false });
    const moon = rg.system.body(rg.moon);
    const drifting = lunar(rg, 'drifting', null, 150_000);
    const start = comStateOf(drifting);
    const head = rg.u.liveTick();
    // A wreck standing on the Moon at 20 N, 30 E.
    const lat = (20 * Math.PI) / 180;
    const lon = (30 * Math.PI) / 180;
    const wreck = orbiter(rg.defs, 'wreck', CAPSULE, moon.mu, moon.radius + 10);
    const fixed = { x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) };
    const ut0 = head / TPS;
    wreck.r = quat.rotate(rg.system.orientation(rg.moon, ut0), v3.scale(fixed, moon.radius + 2));
    wreck.v = v3.cross(moon.spin, wreck.r);
    holdOnGround(wreck, rg.host.frames.aim(new IslandEnv(rg.host.terrain, null), rg.moon, wreck.r, ut0));
    rg.host.enter(wreck, rg.moon, head);
    expect(rg.u.vessel('wreck')).toMatchObject({ landed: true, bodyId: rg.moon });
    // Neither has a command part or an owner that counts: both expire after their retention; a pilot elsewhere keeps the universe awake.
    for (const id of ['drifting', 'wreck']) for (const c of rg.u.vessel(id)!.crafts) c.command = false;
    // (Crafts changed in place, behind the directory's back: the rows are said to have changed.)
    for (const id of ['drifting', 'wreck']) rg.u.touchRow(rg.u.vessel(id)!);
    lunar(rg, 'watch', 'ann', 300_000);
    rg.seat('ann', 'watch');
    rg.run(590);
    if (looked) for (const id of ['drifting', 'wreck']) expect(rg.host.farObject(id)).not.toBeNull();
    rg.run(130);
    expect(rg.u.vessels.has('drifting')).toBe(false);
    expect(rg.u.vessels.has('wreck')).toBe(false);
    const a = rg.fates.find((f) => f.vesselId === 'drifting')!;
    expect(a).toMatchObject({ reason: 'expired', bodyId: rg.moon, from: 'outside' });
    expect(a.vessel !== null).toBe(looked);
    // On its conic at the instant the fate states: an independent propagation of the state it was entered with.
    const then = propagate(makeOrbit(rg.moon, moon.mu, start.r, start.v, head / TPS), a.ut);
    if (a.vessel) {
      expect(v3.dist(comStateOf(a.vessel).r, then.r)).toBeLessThan(1);
      const expected = subPoint(rg, a.vessel.r, a.ut);
      expect(a.latitude).toBeCloseTo(expected.latitude, 9);
      expect(a.longitude).toBeCloseTo(expected.longitude, 9);
    }
    // (The vessel's origin is up to metres from its centre of mass: a hundred thousandth of a radian here is 19 m.)
    const under = subPoint(rg, then.r, a.ut);
    expect(Math.abs(a.latitude - under.latitude)).toBeLessThan(1e-5);
    expect(Math.abs(a.longitude - under.longitude)).toBeLessThan(1e-5);
    // (At its retention, not before: the session that seated the pilot swept when it opened (review 1, finding 19),
    // so the sweeps fall on whole minutes from there and the one that removes it is the one of the 600th second.)
    expect(a.ut * TPS).toBeGreaterThanOrEqual(head + 600 * TPS);
    const w = rg.fates.find((f) => f.vesselId === 'wreck')!;
    expect(w).toMatchObject({ reason: 'expired', bodyId: rg.moon });
    expect(w.vessel !== null).toBe(looked);
    expect(w.latitude).toBeCloseTo(lat, 6);
    expect(w.longitude).toBeCloseTo(lon, 6);
  });
});
