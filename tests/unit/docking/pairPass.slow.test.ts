/**
 * The pair pass in an island (work package contact-docking): the integrator rule,
 * contact without tunnelling, the three damage regimes as operations and events, explosions that reach a
 * neighbour, a checkpoint in the middle of a contact, and a replica that follows the server through one.
 */
import { holdHere } from '@/sim/support/hold';
import { said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { vesselDistance } from '@/sim/vessel/collide/vessels';
import { utOfTick } from '@/sim/clock';
import { decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { partMass } from '@/sim/vessel/massProps';
import { islandAt, loadLibrary, loadLibraryOver, replicaAgrees, setup, stepBoth, TICK0, type Setup } from '../sim-island/helpers';
import { approach, closingOf, craft, FERRY, lowOrbit, NOSE_TO_MINUS_Z, STATION, totals } from './scenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

type Collision = Extract<SimEvent, { type: 'collision' }>;
const collisions = (events: readonly SimEvent[]): Collision[] => events.filter((e): e is Collision => e.type === 'collision');

describe('the integrator rule', () => {
  it('a pair that stays outside the margin is stepped exactly as without the pass', () => {
    const make = (): Island => {
      const sc = approach(s, 0.05, 6);
      return sc.island;
    };
    const withPass = make();
    const without = make();
    without.setPairHook({ regime: () => 'free', solve: () => undefined });
    for (let i = 0; i < 480; i++) {
      withPass.step();
      without.step();
      if (i % 40 === 0) expect(withPass.hash()).toBe(without.hash());
    }
    expect(withPass.hash()).toBe(without.hash());
    expect(withPass.counters.pairSubsteps).toBe(0);
    // And it enters the sub-stepped path only when the colliders come within a centimetre: 6 m at 5 cm/s is 120 s away.
    expect(vesselDistance(withPass.member('station')!.vessel, withPass.member('ferry')!.vessel)!.distance).toBeGreaterThan(4.5);
  });

  it('both vessels of a pair enter and leave the sub-stepped path at the same tick', () => {
    const { island } = approach(s, 0.1, 0.05);
    let first = -1;
    let last = -1;
    for (let i = 0; i < 900; i++) {
      const before = island.counters.pairSubsteps;
      island.step();
      const n = island.counters.pairSubsteps - before;
      // Never one vessel alone.
      expect(n === 0 || n === 2).toBe(true);
      if (n === 2) {
        if (first < 0) first = i;
        last = i;
      }
    }
    // 5 cm at 10 cm/s: the margin of a centimetre is reached after about 0.4 s, and the pair rests in contact from there.
    expect(first).toBeGreaterThan(40);
    expect(first).toBeLessThan(60);
    expect(last).toBe(899);
  });

  it('crossing the margin in both directions disturbs the relative velocity by far less than 0.1 mm/s (low orbit and 30 AU)', async () => {
    const cases: { setup: Setup; body: string; orbit: { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } }[] = [{ setup: s, body: 'earth', orbit: lowOrbit(defs, 'earth', 400e3) }];
    const staged = await loadLibraryOver();
    const star = Object.values(staged.bodies).find((b) => b.parent === null)!;
    const AU = 149_597_870_700;
    cases.push({ setup: setup(staged), body: star.id, orbit: { r: { x: 30 * AU, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(star.mu / (30 * AU)), z: 0 } } });
    for (const c of cases) {
      const run = (forced: boolean): { r: number; v: { x: number; y: number; z: number } } => {
        const island = islandAt(c.setup, c.body);
        // 20 m apart, drifting at 2 cm/s past each other.
        island.add(craft(c.setup.defs, STATION, 'station', c.orbit, v3.zero()));
        island.add(craft(c.setup.defs, FERRY, 'ferry', c.orbit, { x: 0, y: 4, z: 20 }, { x: 0.02, y: 0, z: 0 }, NOSE_TO_MINUS_Z));
        // The boundary crossed ten times: 30 ticks on the sub-stepped path, 30 off it.
        if (forced) island.setPairHook({ regime: (_a, _b, tick) => (Math.floor((tick - TICK0) / 30) % 2 === 1 ? 'contact' : 'free'), solve: () => undefined });
        else island.setPairHook({ regime: () => 'free', solve: () => undefined });
        for (let i = 0; i < 600; i++) island.step();
        if (forced) expect(island.counters.pairSubsteps).toBe(600);
        const a = island.member('station')!.vessel;
        const b = island.member('ferry')!.vessel;
        return { r: v3.dist(a.r, b.r), v: v3.sub(b.v, a.v) };
      };
      const free = run(false);
      const crossed = run(true);
      const gained = v3.len(v3.sub(crossed.v, free.v));
      // (The number of the hand-off.)
      console.log(`integrator boundary about ${c.body}: ten crossings in 5 s change the relative velocity by ${gained.toExponential(2)} m/s, the separation by ${Math.abs(crossed.r - free.r).toExponential(2)} m`);
      expect(gained, `${c.body}: ${gained} m/s`).toBeLessThan(1e-4);
      expect(gained).toBeLessThan(1e-6);
      expect(Math.abs(crossed.r - free.r)).toBeLessThan(1e-5);
    }
  });
});

describe('contact', () => {
  it('a ferry that drifts into the station at 0.1 m/s stops against it: no overlap, nothing destroyed, momentum kept', () => {
    const { island, station, ferry } = approach(s, 0.1, 0.25);
    // The same two craft with nothing solved between them (they drift through each other), on the sub-stepped path in
    // exactly the ticks in which the first pair is: what differs between the two pairs is the contact alone.
    const free = approach(s, 0.1, 0.25);
    let together = false;
    free.island.setPairHook({ regime: () => (together ? 'contact' : 'free'), solve: () => undefined });
    const before = totals([station, ferry]);
    let min = Infinity;
    let driftAtTouch = Infinity;
    const events: SimEvent[] = [];
    for (let i = 0; i < 1200; i++) {
      const sub = island.counters.pairSubsteps;
      for (const e of island.step().events) events.push(e);
      together = island.counters.pairSubsteps > sub;
      free.island.step();
      min = Math.min(min, vesselDistance(station, ferry)!.distance);
      // Equal and opposite in every sub-step: half a second after the touch (tick 300) the common centre of mass moves as
      // the untouched pair's does (later the two pairs are in different places, and gravity differs with them).
      if (i === 360) driftAtTouch = v3.len(v3.sub(totals([station, ferry]).momentum.comVelocity, totals([free.station, free.ferry]).momentum.comVelocity));
    }
    expect(driftAtTouch).toBeLessThan(1e-8);
    expect(min).toBeGreaterThan(-0.001);
    expect(min).toBeLessThan(0.001);
    expect(events.filter((e) => e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'collision')).toEqual([]);
    const after = totals([station, ferry]);
    // The pair moves on as one: the centres of mass no longer close, and what is left is the little the single contact point turned them.
    expect(Math.abs(closingOf(station, ferry).z)).toBeLessThan(0.005);
    expect(after.energy).toBeLessThan(0.1 * before.energy);
    expect(island.counters.pairSubsteps).toBeGreaterThan(1000);
  });

  it('at 0.6 m/s it bounces with the rules\' restitution and both parties get the same collision event', () => {
    const { island, station, ferry } = approach(s, 0.6, 0.25);
    const events: SimEvent[] = [];
    let min = Infinity;
    for (let i = 0; i < 240; i++) {
      for (const e of island.step().events) events.push(e);
      min = Math.min(min, vesselDistance(station, ferry)!.distance);
    }
    expect(min).toBeGreaterThan(-0.001);
    const hits = collisions(events);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.vesselId).toBe('ferry');
    expect(hits[1]!.vesselId).toBe('station');
    expect(hits[0]!.otherVesselId).toBe('station');
    expect(hits[1]!.otherVesselId).toBe('ferry');
    expect(hits[0]!.relSpeed).toBe(hits[1]!.relSpeed);
    expect(hits[0]!.relSpeed).toBeCloseTo(0.6, 3);
    expect(hits[0]!.partsDestroyed).toEqual([]);
    expect(hits[1]!.partsDestroyed).toEqual([]);
    expect(events.some((e) => e.type === 'partDestroyed')).toBe(false);
    // The port's face meets the wall a little off the station's centre of mass: the contact points part at 0.2 of 0.6 m/s.
    const away = closingOf(station, ferry).z;
    expect(away).toBeGreaterThan(0.05);
    expect(away).toBeLessThan(0.2 * 0.6 + 0.01);
    expect(ferry.parts.length).toBe(10);
  });

  it('a push against the station is carried by the contact (thrust through a resting contact does not sink in)', () => {
    const { island, station, ferry } = approach(s, 0.05, 0.02);
    for (let i = 0; i < 240; i++) island.step();
    // The ferry's thrusters push it into the wall for ten seconds.
    island.applyInput(said({ kind: 'seat', tick: island.tick, accountId: 'pilot', seq: 1, vesselId: 'ferry', aboard: true }));
    island.applyInput({ kind: 'helm', tick: island.tick, accountId: 'pilot', seq: 2, vesselId: 'ferry', pilot: 'pilot', craftId: null, controlPartKey: null });
    expect(island.applyInput(said({ kind: 'command', tick: island.tick, accountId: 'pilot', seq: 3, vesselId: 'ferry', command: { kind: 'rcs', on: true } })).outcome?.ok).toBe(true);
    island.applyInput(said({ kind: 'controls', tick: island.tick, accountId: 'pilot', seq: 4, vesselId: 'ferry', controls: { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 1, z: 0 }, throttle: 0 }, sasHold: null }));
    let min = Infinity;
    let thrust = 0;
    for (let i = 0; i < 1200; i++) {
      island.step();
      min = Math.min(min, vesselDistance(station, ferry)!.distance);
      thrust = Math.max(thrust, ferry.thrust);
    }
    expect(thrust).toBeGreaterThan(100);
    expect(min).toBeGreaterThan(-0.006);
  });
});

describe('damage', () => {
  it('CRASH at 10 m/s: the struck parts are destroyed by the rule, as operations, with one event for both and the flush flag', () => {
    const { island, station, ferry } = approach(s, 10, 0.5);
    island.recordOps = true;
    const stationMass = station.mp.mass;
    const events: SimEvent[] = [];
    const ops: AppliedOp[] = [];
    let flush = 0;
    let min = Infinity;
    for (let i = 0; i < 120; i++) {
      const rep = island.step();
      for (const e of rep.events) events.push(e);
      for (const o of rep.ops) ops.push(o);
      if (rep.flushNow) flush++;
      // Nothing of the ferry's side is ever inside the station.
      for (const m of island.members) {
        if (m.vessel === station || m.vessel.id.startsWith('station')) continue;
        const d = vesselDistance(station, m.vessel);
        if (d) min = Math.min(min, d.distance);
      }
    }
    expect(min).toBeGreaterThan(-0.05);
    const hits = collisions(events);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    const first = hits[0]!;
    expect(first.relSpeed).toBeCloseTo(10, 2);
    expect(hits[1]!.relSpeed).toBe(first.relSpeed);
    expect(hits[1]!.partsDestroyed).toEqual(first.partsDestroyed);
    // The port (350 kg, 2.5 m/s) meets the core (18 t, 6 m/s) with an effective mass of tonnes: the port's half of
    // the lost energy is tens of kJ against its 1.1 kJ; the core's 329 kJ are not reached.
    expect(first.partsDestroyed).toContain('ferry/sc-port');
    expect(first.partsDestroyed).not.toContain('station/sc-core');
    const destroyed = events.filter((e) => e.type === 'partDestroyed');
    expect(destroyed.length).toBeGreaterThan(0);
    for (const e of destroyed) expect(e.type === 'partDestroyed' && e.cause).toBe('collision');
    expect(ops.some((o) => o.body.op === 'destroy' && o.body.cause === 'collision' && o.vesselId === 'ferry')).toBe(true);
    // Stamped with the tick the step ended at.
    const op = ops.find((o) => o.body.op === 'destroy')!;
    expect(op.tick).toBeGreaterThan(TICK0);
    expect(flush).toBeGreaterThan(0);
    expect(station.mp.mass).toBeCloseTo(stationMass, 6);
  });

  it('HYPERVELOCITY at 300 m/s: the ferry is gone, the station loses its mass times 0.09 around the impact and keeps its velocity', () => {
    const { island, station, ferry } = approach(s, 300, 20);
    const lost = ferry.mp.mass * 0.09;
    const before = station.parts.reduce((sum, p) => sum + partMass(p), 0);
    const v0 = v3.clone(station.v);
    const events: SimEvent[] = [];
    for (let i = 0; i < 24; i++) for (const e of island.step().events) events.push(e);
    const hits = collisions(events);
    expect(hits.length).toBe(2);
    expect(hits[0]!.relSpeed).toBeCloseTo(300, 0);
    expect(island.member('ferry')).toBeNull();
    // Every part of the ferry, and the station's parts nearest the impact until the mass is reached.
    const keys = hits[0]!.partsDestroyed;
    expect(keys.filter((k) => k.startsWith('ferry/')).length).toBe(10);
    const gone = before - island.members.filter((m) => m.vessel.crafts[0]!.craftId.startsWith('station')).reduce((sum, m) => sum + m.vessel.parts.reduce((x, p) => x + partMass(p), 0), 0);
    expect(gone).toBeGreaterThanOrEqual(lost);
    expect(keys).toContain('station/sc-core');
    // No rigid solve: what is left of the station moves as it did (but for what its own exploding tanks gave it).
    const left = island.members.find((m) => m.vessel.crafts[0]!.craftId === 'station');
    if (left) expect(v3.dist(left.vessel.v, v0)).toBeLessThan(70);
  });

  it('HYPERVELOCITY at 7.8 km/s: both are destroyed whole in the tick they meet', () => {
    const { island } = approach(s, 7800, 400);
    const events: SimEvent[] = [];
    let at = -1;
    for (let i = 0; i < 12 && island.members.length > 0; i++) {
      for (const e of island.step().events) events.push(e);
      if (at < 0 && collisions(events).length > 0) at = i;
    }
    // 400 m at 65 m a tick: the seventh tick.
    expect(at).toBe(6);
    expect(collisions(events)[0]!.partsDestroyed.length).toBe(23);
    expect(island.members.length).toBe(0);
  });
});

describe('explosions reach other vessels', () => {
  it('a tank destroyed beside a neighbour pushes it away by its share of the impulse', () => {
    const orbit = lowOrbit(defs, 'earth', 400e3);
    const island = islandAt(s, 'earth');
    const station = craft(defs, STATION, 'station', orbit, v3.zero());
    const ferry = craft(defs, FERRY, 'ferry', orbit, { x: 0, y: 4, z: 12 }, v3.zero(), NOSE_TO_MINUS_Z);
    island.add(station);
    island.add(ferry);
    island.step();
    const v0 = v3.clone(ferry.v);
    const core = station.parts.findIndex((p) => p.instanceId === 'sc-core');
    const rep = island.applyOp({ op: 'destroy', slot: island.member('station')!.slot, parts: [core], cause: 'explosion' });
    void rep;
    const dv = v3.sub(ferry.v, v0);
    // Away from the station, along +z, by more than a millimetre a second and less than the cap.
    expect(dv.z).toBeGreaterThan(0.001);
    expect(dv.z).toBeLessThan(60);
    expect(Math.abs(dv.x)).toBeLessThan(0.2 * dv.z);
  });
});

describe('state', () => {
  it('a checkpoint in the middle of a contact continues bit for bit', () => {
    const { island } = approach(s, 0.2, 0.05);
    const copies: { at: number; island: Island }[] = [];
    for (let i = 0; i < 400; i++) {
      // Before the touch (5 cm at 20 cm/s: tick 30), around it, and resting in contact.
      if (i === 10 || (i >= 22 && i <= 32) || i === 60 || i === 200) copies.push({ at: i, island: decodeIsland(s.deps, island.encode()) });
      island.step();
      for (const c of copies) {
        c.island.step();
        if (i % 4 === 3) expect(c.island.hash(), `restored at ${c.at}, tick ${i}`).toBe(island.hash());
      }
    }
    expect(island.counters.pairSubsteps).toBeGreaterThan(700);
    for (const c of copies) expect(c.island.hash()).toBe(island.hash());
  });

  it('a replica that applies the server\'s operations holds the server\'s state at every control tick through a crash', () => {
    const server = approach(s, 10, 0.5).island;
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let compared = 0;
    let destroyedOnReplicaFirst = 0;
    for (let i = 0; i < 240; i++) {
      const both = stepBoth(server, replica, pending);
      // The replica destroys nothing by itself.
      if (both.own.events.some((e) => e.type === 'partDestroyed' || e.type === 'collision')) destroyedOnReplicaFirst++;
      if (server.tick % 4 === 0) {
        expect(replica.replicatedHash(), `control tick ${server.tick - TICK0}`).toBe(server.replicatedHash());
        compared++;
      }
    }
    expect(destroyedOnReplicaFirst).toBe(0);
    expect(compared).toBe(60);
    // Contact is the server's alone: the replica solved none, and was given every member that was in one.
    expect(replica.counters.pairSubsteps).toBe(0);
    expect(server.counters.pairSubsteps).toBeGreaterThan(0);
    expect(server.members.length).toBeGreaterThan(2);
    expect(replica.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
  });

  it('a replica follows a ferry that rests against the station, and one that hits it at 300 m/s, at every control tick', () => {
    for (const [closing, gap, ticks] of [
      [0.1, 0.05, 480],
      [300, 20, 120],
    ] as const) {
      const server = approach(s, closing, gap).island;
      server.recordOps = true;
      const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      let outcomes = 0;
      for (let i = 0; i < ticks; i++) {
        const both = stepBoth(server, replica, pending);
        outcomes += both.server.ops.filter((o) => o.body.op === 'outcome').length;
        // One hash, or the two craft in contact within the tolerances of the server's (the law of a contact's outcomes).
        if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `${closing} m/s, control tick ${server.tick - TICK0}`).toBeNull();
      }
      // The members in contact are sent whole when the touch has moved them beyond the tolerances (the ferry that
      // comes to rest: at the control ticks of the touch, not for as long as it lies there; restOutcomes.test.ts).
      expect(outcomes).toBeGreaterThanOrEqual(2);
      if (closing < 1) expect(outcomes).toBeLessThan(40);
    }
  });

  it('a piece that comes to rest on a vessel held on the ground is put to sleep and told once: no outcome after it, and a replica draws it where the server has it at any lead', () => {
    const stand = (vehicle: string, id: string, fired: number, clearance: number): Vessel => {
      const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: fired, craft: { craftId: id, ownerId: id, joinedTick: TICK0, ids: seededCraftIds() } });
      applyPose(v, landedPose(s.system, 'earth', 5, -52, v, utOfTick(TICK0), 0, clearance));
      computeMassProps(v);
      return v;
    };
    // The station's body stands on the ground and is held there; a capsule is let go 20 cm above its forward port.
    const base = stand(STATION, 'base', 4, 0);
    base.hold = holdHere('fixed');
    base.surface = 'landed';
    const piece = stand(FERRY, 'piece', 6, 12.1 + 0.2);
    piece.hold = null;
    piece.surface = 'none';
    const server = islandAt(s, 'earth');
    server.recordOps = true;
    server.add(base);
    server.add(piece);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const drawn = (ticks: number): number => {
      const ahead = decodeIsland(s.deps, replica.encode(), { mode: 'predict' });
      const later = decodeIsland(s.deps, server.encode());
      for (let i = 0; i < ticks; i++) {
        ahead.step();
        later.step();
      }
      return v3.dist(ahead.member('piece')!.vessel.r, later.member('piece')!.vessel.r);
    };
    let before = 0;
    let after = 0;
    let bytesBefore = 0;
    let asleepAt = -1;
    let sunk = 0;
    for (let i = 0; i < 20 * 120; i++) {
      const both = stepBoth(server, replica, pending);
      const written = both.server.ops.filter((o) => o.body.op === 'outcome');
      if (asleepAt < 0) {
        before += written.length;
        for (const o of written) if (o.body.op === 'outcome') bytesBefore += o.body.member.length;
        if (server.member('piece')!.vessel.hold?.kind === 'asleep') asleepAt = i;
        // Resting but still awake (1.5 s in): a replica 150 ms ahead has let it fall through its support.
        if (i === 180) sunk = drawn(18);
      } else if (i > asleepAt + 4) after += written.length;
      // (The control tick after it fell asleep carries its last outcome, the one that says 'asleep'.)
      if (server.tick % 4 === 0) expect(replica.replicatedHash(), `control tick ${server.tick - TICK0}`).toBe(server.replicatedHash());
    }
    // It lies still within seconds (the rolling resistance of its support takes its rocking) and sleeps a second and a half later.
    expect(asleepAt).toBeGreaterThan(180);
    expect(asleepAt).toBeLessThan(8 * 120);
    // While it settles: one outcome per control tick for the piece (the held base is never sent), 12 cm sunk at 150 ms.
    expect(before).toBeLessThanOrEqual(Math.ceil((asleepAt + 1) / 4) + 2);
    expect(bytesBefore).toBeGreaterThan(0);
    expect(sunk).toBeGreaterThan(0.08);
    expect(sunk).toBeLessThan(0.2);
    // Asleep: nothing more on the wire, nothing sub-stepped, and the replica holds it where the server put it.
    expect(after).toBe(0);
    expect(drawn(0)).toBe(0);
    expect(drawn(18)).toBe(0);
    expect(drawn(36)).toBe(0);
    const sub = server.counters.pairSubsteps;
    for (let i = 0; i < 240; i++) server.step();
    expect(server.counters.pairSubsteps).toBe(sub);
  });
});
