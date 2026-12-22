/**
 * How the view reads the vessels a host holds (ARCHITECTURE 7.1 "View"): a member of an island, and an object
 * of the clock outside it (src/sim/island/far.ts). Pure over the state they are given; the host says which
 * vessels there are and in which order.
 */
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '../clock';
import type { Departure, FarObject, FarSet, Island, IslandEnv, IslandMember } from '../island';
import type { BodyFrames } from '../island/frames';
import type { PlanSubject } from './planning';
import { comOf, type ViewVessel } from './snapshot';

/**
 * A member of an island at the island's tick. An Armed member is on its conic: the snapshot calls its
 * translation 'rails'. In an island with a reference orbit the member's own `r`, `v` are offsets: the view is
 * given the state about the body (`Island.stateOf`) and the reference point, and reads no other.
 *
 * `clockTick`: the tick of the viewer's clock, when the island is not the viewer's own (a session sees every
 * island of its clock: a ship of the pilot's that flies unattended in an island of its own). An island that
 * stands BEHIND that tick (it waits for the ground of its body) shows its members where they stand, said to be
 * behind with the contract's words (`heldOffset`: 'projectedEcho' and the ticks); at the clock's tick they are
 * solid, like the viewer's own.
 */
export function viewOfMember(island: Island, m: IslandMember, clockTick: number = island.tick): ViewVessel {
  const v = m.vessel;
  const reference = island.reference;
  let r = v.r;
  let vel = v.v;
  let frame: ViewVessel['frame'] = null;
  if (reference !== null) {
    const s = island.stateOf(v.id)!;
    r = s.r;
    vel = s.v;
    frame = { reference, r: v3.sub(s.r, v.r), v: v3.sub(s.v, v.v) };
  }
  return { vessel: v, pilot: m.pilot, bodyId: island.bodyId, r, v: vel, frame, tier: 'full', mode: m.mode === 'armed' ? 'rails' : m.mode, orbit: m.orbit, revision: m.revision, env: island.environmentOf(v.id)!, previous: m.previous, reducedTick: island.tick, heldOffset: island.tick < clockTick ? island.tick - clockTick : null };
}

/**
 * An object outside the island, brought to `tick` first; null when that showed it is gone. Its state is BCI of
 * its body. A ship that waits for its run is HELD: its state is that of the tick it began to wait at
 * (`heldOffset`), where it stands until an island about its body takes it.
 */
export function viewOfFar(far: FarSet, o: FarObject, tick: number): ViewVessel | null {
  far.sync(o, tick);
  if (o.removed) return null;
  const v = o.vessel;
  return { vessel: v, pilot: null, bodyId: o.bodyId, r: v.r, v: v.v, frame: null, tier: o.tier, mode: v.hold !== null ? 'landed' : o.tier === 'reduced' || o.waiting ? 'integrated' : 'rails', orbit: o.orbit, revision: o.revision, env: far.envOf(o, utOfTick(tick)), previous: null, reducedTick: o.reducedTick, heldOffset: o.waiting ? Math.min(0, o.reducedTick - tick) : null };
}

/** The planned vessel at the tick, as the planner and the read-outs take it. */
export function planSubject(a: ViewVessel, present: boolean, tick: number, stepCount: number, env: PlanSubject['env'], ground: string | null = null): PlanSubject {
  return { present, vessel: a.vessel, bodyId: a.bodyId, onRails: a.mode === 'rails', r: a.r, com: comOf(a), ut: utOfTick(tick), stepCount, env, ground };
}

/** A vessel that left the island for good (destroyed), as it last was (the island hands it out in BCI): what stays in view of the pilot's vessel once it is gone. `env` is an environment of the caller's to aim at it. */
export function viewOfDeparted(frames: BodyFrames, env: IslandEnv, d: Departure, tick: number): ViewVessel {
  env.sunDir = d.vessel.sun.dir;
  env.sunVisibility = d.vessel.sun.visibility;
  return { vessel: d.vessel, pilot: null, bodyId: d.bodyId, r: d.vessel.r, v: d.vessel.v, frame: null, tier: 'full', mode: 'integrated', orbit: null, revision: d.revision, env: frames.aim(env, d.bodyId, d.vessel.r, utOfTick(tick)), previous: null, reducedTick: tick, heldOffset: null };
}
