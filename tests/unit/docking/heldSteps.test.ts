/**
 * THE HELD MEMBERS' STEPS ARE COUNTED (the lead's addition to request contact-docking-23, 2026-12-15; request lead-26, the
 * lead's second answer of 09:20Z): `Island.counters.heldSteps` (`HeldStepCounters`), beside `freeSteps`. The universe bounds an
 * island's work a tick by the counts the island reports (src/universe/host.ts `workBetween`); a member the step visits and does
 * NOT integrate - held on the body: asleep, in its launch clamps - was counted by nothing, and a base of sleeping craft cost the
 * bound nothing. ONE PER HELD MEMBER PER ISLAND STEP (the integrator's 'held' path); a member on rails is never held, and is not
 * one of them.
 *
 * WHAT IS HELD HERE (pairWork.test.ts's form): a craft on its pad counts 120 held steps a second and no free step; a lander
 * asleep beside an awake one counts each in its own counter (the sleeper's held steps, the other's free and sub-stepped ones); a
 * coasting craft on rails counts none; NOT STATE - a replica counts what its server counts, an island decoded from its bytes
 * begins at nought and counts on what the island that was not decoded counts, and the bytes and the hash hold no count.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import { applyPose, applyStartResources, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, encodeVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { input, islandAt, loadLibrary, orbiter, PILOT, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { padScene } from './roundTrip';

const TPS = 120;

let s: Setup;
let tick0: number;
beforeAll(async () => {
  s = setup(await loadLibrary());
  tick0 = tickOfInstant(s.defs.scenarios['qa-powered-descent']!.startUt, 'qa-powered-descent');
});

/** The step counters of the paths: held, free, and the two sub-stepped ones. */
const paths = (i: Island): { held: number; free: number; substeps: number } => ({ held: i.counters.heldSteps, free: i.counters.freeSteps, substeps: i.counters.probeSubsteps + i.counters.pairSubsteps });
const minus = (a: ReturnType<typeof paths>, b: ReturnType<typeof paths>): ReturnType<typeof paths> => ({ held: a.held - b.held, free: a.free - b.free, substeps: a.substeps - b.substeps });

/** The lander of qa-powered-descent at touchdown mass (restTold.test.ts's), its pads 5 cm over the Moon at `lonDeg`, coming down at `speed`. */
function lander(id: string, lonDeg: number, speed: number, tick: number): Vessel {
  const sc = s.defs.scenarios['qa-powered-descent']!;
  const v = assembleVessel(s.defs, sc.vehicle, { stagesAlreadyFired: 6, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  if (sc.resources) applyStartResources(v, sc.resources);
  for (const p of v.parts) if (p.def.id === 'heron-descent-stage') p.resources = p.resources.map((x, i) => (i < 2 ? x * 0.07 : x));
  computeMassProps(v);
  v.hold = null;
  v.surface = 'none';
  applyPose(v, landedPose(s.system, 'moon', 0.67, lonDeg, v, utOfTick(tick), 0, 0.05));
  const g = s.defs.bodies['moon']!.mu / s.defs.bodies['moon']!.radius ** 2;
  v.v = v3.sub(v.v, v3.scale(v3.normalize(v.r), Math.sqrt(Math.max(0, speed * speed - 2 * g * 0.05))));
  return v;
}

describe('the held members\' steps are counted (`heldSteps`): one per held member per island step, not state', () => {
  it('A CRAFT ON ITS PAD, IN ITS CLAMPS: 120 held steps a second and no free step; its replica counts the same; a decoded island begins at nought and counts on alike; the bytes hold no count', () => {
    const server = padScene(s).flight().island;
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    expect(server.members[0]!.vessel.hold?.kind).toBe('clamps');
    const pending: AppliedOp[] = [];
    const at0 = paths(server);
    for (let k = 0; k < TPS; k++) stepBoth(server, replica, pending);
    expect(minus(paths(server), at0)).toEqual({ held: TPS, free: 0, substeps: 0 });
    expect(paths(replica)).toEqual(paths(server));
    // Not state: an island decoded here begins at nought, and counts what the live one counts from here.
    const bytes = server.encode();
    const decoded = decodeIsland(s.deps, bytes);
    expect(paths(decoded)).toEqual({ held: 0, free: 0, substeps: 0 });
    const live = paths(server);
    for (let k = 0; k < TPS; k++) {
      server.step();
      decoded.step();
    }
    expect(paths(decoded)).toEqual(minus(paths(server), live));
    expect(decoded.encode()).toEqual(server.encode());
  });

  it('A LANDER ASLEEP BESIDE AN AWAKE ONE: each in its own counter - the sleeper\'s held steps, the other\'s integrated ones; the replica counts the same', () => {
    const server = createIsland(s.deps, { id: 'two', tick: tick0, bodyId: 'moon', mode: 'authoritative' });
    server.add(lander('first', 23.47, 1, tick0), { pilot: PILOT, attended: true });
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    for (let k = 0; k < 6 * TPS; k++) stepBoth(server, replica, pending);
    expect(server.member('first')!.vessel.hold?.kind).toBe('asleep');
    const radius = s.defs.bodies['moon']!.radius;
    const dLon = ((12 / (radius * Math.cos((0.67 * Math.PI) / 180))) * 180) / Math.PI;
    const add = input(server.tick, { kind: 'add', vessel: encodeVessel(lander('second', 23.47 + dLon, 2, server.tick), { defsHash: hashLibrary(s.defs) }), bornTick: server.tick, admittedFromHead: null }, 'host');
    server.applyInput(add);
    replica.applyInput(add);
    const at = paths(server);
    for (let k = 0; k < TPS; k++) {
      stepBoth(server, replica, pending);
      expect(['first', 'second'].map((id) => server.member(id)!.vessel.hold?.kind ?? null)).toEqual(['asleep', null]);
    }
    // The sleeper's step a tick in the held count, the other's in the free or the sub-stepped one (it comes down to the ground).
    const d = minus(paths(server), at);
    expect(d.held).toBe(TPS);
    expect(d.free + d.substeps).toBe(TPS);
    expect(paths(replica)).toEqual(paths(server));
  });

  it('A CRAFT COASTING ON RAILS is never held: it counts no held step', () => {
    const island = islandAt(s, 'earth');
    const earth = s.defs.bodies['earth']!;
    island.add(orbiter(s.defs, 'alpha', 7, earth.mu, earth.radius + 400e3));
    island.settle('alpha');
    expect(island.member('alpha')!.mode).toBe('rails');
    for (let k = 0; k < TPS; k++) island.step();
    expect(island.counters.heldSteps).toBe(0);
  });
});
