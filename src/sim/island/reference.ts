/**
 * WHERE A MEMBER IS: its state about the island's body whatever frame it is kept in, the environment it is stepped in, and the
 * reference orbit an island about the root star integrates offsets from.
 */
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '../clock';
import { REFERENCE_SETTLE_DISTANCE, REFERENCE_SETTLE_SPEED, type ReferenceOrbit } from './api';
import { IslandEnv } from './environment';
import { comStateOf, setFromCom } from './frames';
import { memberHasGround } from './ground';
import type { IslandImpl } from './island';
import { fresh, type Rec } from './members';
import { checksumOfVessel } from './ops';
import { orbitOf, railsStateAt } from './rails';
import { pushOp } from './report';

/** The anchor: the lowest vessel id among the attended members, else the lowest id. */
export function anchor(island: IslandImpl): Rec | null {
  // (An attended member is never Armed.)
  for (const r of island.active) if (r.attended) return r;
  return island.recs[0] ?? null;
}

/** The reference point in BCI of the island's body at `ut` (only while there is a reference orbit). */
export function refAt(island: IslandImpl, ut: number): { r: Vec3; v: Vec3 } {
  if (ut !== island.refCacheUt) {
    island.refCache = railsStateAt(island.refOrbit!, ut);
    island.refCacheUt = ut;
  }
  return island.refCache;
}

/** True when an island about `bodyId` integrates offsets from a reference orbit: the sphere of influence of the root star. */
export function usesReference(island: IslandImpl, bodyId: string): boolean {
  return island.deps.system.rootId === bodyId && island.deps.system.starId === bodyId;
}

/** BCI position of a member's origin about the island's body at `ut` (its own `r` without a reference orbit: no copy, no arithmetic). */
export function posOf(island: IslandImpl, rec: Rec, ut: number): Vec3 {
  if (rec.armedAt >= 0) fresh(island, rec);
  return island.reference === null ? rec.vessel.r : v3.add(refAt(island, ut).r, rec.vessel.r);
}

export function velOf(island: IslandImpl, rec: Rec, ut: number): Vec3 {
  if (rec.armedAt >= 0) fresh(island, rec);
  return island.reference === null ? rec.vessel.v : v3.add(refAt(island, ut).v, rec.vessel.v);
}

export function stateOf(island: IslandImpl, vesselId: string): { r: Vec3; v: Vec3 } | null {
  const rec = island.rec(vesselId);
  return rec ? { r: posOf(island, rec, island.ut), v: velOf(island, rec, island.ut) } : null;
}

/** Centre-of-mass state of a member in BCI at `ut`. */
export function comBci(island: IslandImpl, rec: Rec, ut: number): { r: Vec3; v: Vec3 } {
  if (rec.armedAt >= 0) fresh(island, rec);
  const s = comStateOf(rec.vessel);
  if (island.reference === null) return s;
  const o = refAt(island, ut);
  return { r: v3.add(o.r, s.r), v: v3.add(o.v, s.v) };
}

/** Set a member's state from the BCI state of its centre of mass at `ut`. */
export function placeCom(island: IslandImpl, rec: Rec, s: { r: Vec3; v: Vec3 }, ut: number): void {
  if (island.reference === null) setFromCom(rec.vessel, s.r, s.v);
  else {
    const o = refAt(island, ut);
    setFromCom(rec.vessel, v3.sub(s.r, o.r), v3.sub(s.v, o.v));
  }
}

/**
 * Run `fn` with the member's vessel expressed in BCI (the vessel package's read-only helpers take `r`, `v`
 * as BCI). Without a reference orbit the vessel is in BCI already and nothing is touched.
 */
export function inBci<T>(island: IslandImpl, rec: Rec, ut: number, fn: () => T): T {
  if (island.reference === null) return fn();
  const v = rec.vessel;
  const o = refAt(island, ut);
  const r0 = v.r;
  const v0 = v.v;
  v.r = v3.add(o.r, r0);
  v.v = v3.add(o.v, v0);
  try {
    return fn();
  } finally {
    v.r = r0;
    v.v = v0;
  }
}

export function envAt(island: IslandImpl, rec: Rec, ut: number): IslandEnv {
  const env = island.frames.aim(rec.env, island.bodyId, posOf(island, rec, ut), ut);
  env.fixtures = island.fixtures;
  env.origin = island.reference === null ? undefined : refAt(island, ut);
  if (!env.ground) env.ground = memberHasGround(island, rec, ut);
  return env;
}

export function environmentOf(island: IslandImpl, vesselId: string): VesselEnvironment | null {
  const rec = island.rec(vesselId);
  if (!rec) return null;
  // A read-out's environment: an object of its own (the step's is aimed again by every step), under the same rule
  // of the surface as the step's (`IslandEnv.handOver`).
  const env = (rec.viewEnv ??= new IslandEnv(island.deps.terrain, island.deps.rules.terrain.requestRadarAltitude));
  const ut = island.ut;
  island.frames.aim(env, island.bodyId, posOf(island, rec, ut), ut);
  env.fixtures = island.fixtures;
  env.origin = island.reference === null ? undefined : refAt(island, ut);
  if (!env.ground) env.ground = memberHasGround(island, rec, ut);
  env.sunDir = rec.vessel.sun.dir;
  env.sunVisibility = rec.vessel.sun.visibility;
  return env;
}

export function refreshSun(island: IslandImpl, rec: Rec, ut: number): void {
  rec.vessel.sun = island.frames.sunSample(island.bodyId, posOf(island, rec, ut), ut);
  sunToEnv(island, rec);
}

export function sunToEnv(island: IslandImpl, rec: Rec): void {
  rec.env.sunDir = rec.vessel.sun.dir;
  rec.env.sunVisibility = rec.vessel.sun.visibility;
}

/**
 * Start a reference orbit at the anchor's centre of mass, or move the one there is. Its epoch is the island's
 * tick, and every state of the island is a state of that tick when it is made. It is reported as a `rebase`
 * operation stamped with that tick, but for the FIRST frame of a member set ('first': `frameUp`), which every
 * holder of the island's bytes makes by itself, from the same states, at its first advance.
 */
export function rebase(island: IslandImpl, ut: number, why: 'first' | 'frame' | 'offset' | 'burn' | 'anchor'): void {
  const a = anchor(island);
  if (!a) return;
  island.anchorLeft = false;
  fresh(island, a);
  const com = comStateOf(a.vessel);
  let state: { r: Vec3; v: Vec3 };
  let delta: { r: Vec3; v: Vec3 };
  if (island.reference === null) {
    // From BCI: the new origin is the anchor's centre of mass; every member's offset is its BCI state less that.
    state = { r: v3.clone(com.r), v: v3.clone(com.v) };
    delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
  } else {
    // From one reference to the next: the anchor's own offset is the shift, exactly (no state about the body is subtracted).
    const o = refAt(island, ut);
    state = { r: v3.add(o.r, com.r), v: v3.add(o.v, com.v) };
    delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
  }
  for (const rec of island.active) {
    const v = rec.vessel;
    v.r = v3.add(v.r, delta.r);
    v.v = v3.add(v.v, delta.v);
    rec.previous = null;
  }
  // (An Armed member's own state is evaluated from its conic in the new frame when it is read.)
  island.armedTier.staleStates();
  island.reference = { r0: state.r, v0: state.v, tick: island.tick };
  island.refOrbit = orbitOf(island.frames, island.bodyId, state, utOfTick(island.tick));
  island.refCacheUt = NaN;
  if (why === 'first') return;
  if (why !== 'frame') island.report.frameChange = { fromBodyId: island.bodyId, toBodyId: island.bodyId, ut };
  pushOp(island, { tick: island.tick, vesselId: a.vessel.id, body: { op: 'rebase', anchor: a.slot, bodyId: island.bodyId, r: v3.clone(state.r), v: v3.clone(state.v), tick: island.tick }, checksum: checksumOfVessel(a.vessel) });
}

/**
 * The reference orbit follows the anchor, looked at on the control-tick cadence: it is
 * replaced when the anchor's centre of mass has moved `claim.referenceOffsetMax` from the reference point (a
 * long burn), and when the anchor has finished a burn. "Finished" is read off the state, not off a
 * history: the anchor coasts (on its conic, or integrated with no thrust and no thruster force) and is off
 * the reference orbit by more than the settle limits. A replay and a replica therefore rebase at the same
 * ticks, and an island restored from its codec does too.
 */
export function checkReference(island: IslandImpl): void {
  if (island.reference === null) return;
  const a = anchor(island);
  if (!a || a.vessel.hold !== null) return;
  fresh(island, a);
  const com = comStateOf(a.vessel);
  const offset = v3.len(com.r);
  if (offset > island.deps.rules.claim.referenceOffsetMax) {
    rebase(island, island.ut, 'offset');
    return;
  }
  const coasting = a.mode !== 'integrated' || v3.len(a.vessel.properAccel) === 0;
  if (coasting && (offset > REFERENCE_SETTLE_DISTANCE || v3.len(com.v) > REFERENCE_SETTLE_SPEED)) rebase(island, island.ut, 'burn');
}

/**
 * In the sphere of influence of the root star the island integrates offsets from a reference orbit. It is
 * made here, at the first step or rails advance after the island has its members: at the ANCHOR's centre
 * of mass, in slot order, whichever member was added first. The reference orbit and every offset are
 * therefore a function of the member set (a merge is independent of arrival order). Until then the members'
 * states are body-centred and the island has no reference: that IS its state, and what `encode` writes (a
 * read never makes the frame: an island restored from those bytes makes it at its own first advance, from
 * the same states, to the same bits). It is no operation: nobody is told.
 */
export function frameUp(island: IslandImpl): void {
  if (island.reference !== null || island.recs.length === 0 || !usesReference(island, island.bodyId)) return;
  for (const rec of island.recs) if (rec.vessel.hold !== null) return;
  rebase(island, island.ut, 'first');
}

/** Give the reference orbit up: every member's state becomes its BCI state. */
export function dropReference(island: IslandImpl, ut: number): void {
  if (island.reference === null) return;
  const o = refAt(island, ut);
  for (const rec of island.active) {
    rec.vessel.r = v3.add(o.r, rec.vessel.r);
    rec.vessel.v = v3.add(o.v, rec.vessel.v);
    rec.previous = null;
  }
  island.armedTier.staleStates();
  island.reference = null;
  island.refOrbit = null;
  island.refCacheUt = NaN;
}

/** Install a reference orbit as data (a replica's `rebase` operation, the decoder). */
export function setReference(island: IslandImpl, ref: ReferenceOrbit | null): void {
  island.armedTier.staleStates();
  island.reference = ref;
  island.refOrbit = ref ? orbitOf(island.frames, island.bodyId, { r: ref.r0, v: ref.v0 }, utOfTick(ref.tick)) : null;
  island.refCacheUt = NaN;
}

/** The island's reference orbit is the one through `r`, `v` at `tick`, to the bit (a replica that rebased by the same rule: nothing is to move). */
export function holdsReference(island: IslandImpl, r: Vec3, v: Vec3, tick: number): boolean {
  const have = island.reference;
  return have !== null && have.tick === tick && v3.dist(have.r0, r) === 0 && v3.dist(have.v0, v) === 0;
}

/** Take the stated reference orbit, whose epoch is the island's tick (the caller has seen to that). */
export function rebaseTo(island: IslandImpl, state: { r: Vec3; v: Vec3 }, anchor: Rec): void {
  // It does what the sender did at this tick: the new reference point is the anchor's centre of mass, so every
  // state moves by that anchor's own state (its offset from the old reference, or its BCI state), with the
  // same expression; the orbit is the stated one. Equal states give equal states, to the bit.
  fresh(island, anchor);
  const com = comStateOf(anchor.vessel);
  const delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
  for (const rec of island.active) {
    rec.vessel.r = v3.add(rec.vessel.r, delta.r);
    rec.vessel.v = v3.add(rec.vessel.v, delta.v);
    rec.previous = null;
  }
  setReference(island, { r0: v3.clone(state.r), v0: v3.clone(state.v), tick: island.tick });
}
