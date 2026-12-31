/**
 * Patched-conic trajectory prediction (Patch contract in
 * src/core/contracts/sim.ts).
 *
 * predictPatches returns two lists:
 *  - current: the node-free trajectory from (state, ut). Nodes do not change it; the FIRST future node
 *    is marked on the patch that contains it ('maneuverNode' marker). Multi-revolution rule: a closed
 *    patch with no event ends after one period ('closed', nuEnd = nuStart + 2 pi) - but when the first
 *    node lies further ahead than that (and no event comes first), the same conic is followed to the node
 *    (tEnd = node.ut, endReason 'maneuver', nuEnd unwrapped), however many revolutions that is, and the
 *    list ends there (the node-free continuation is the same conic). The same applies to an open patch
 *    whose node lies beyond the horizon.
 *  - planned: from the first node on: the state on the current trajectory at node.ut plus the node's
 *    delta-v, then every later node applied in time order (each one ends its patch with 'maneuver'); every
 *    planned patch carries `afterNodeId` = the latest node applied. Nodes in the past (ut < start) are
 *    ignored; a node the current trajectory cannot reach (it ends with impact/atmosphere before the node)
 *    leaves `planned` empty.
 *
 * Per patch the earliest of: SOI exit (analytic), atmosphere entry (analytic; ends the list), child SOI
 * entry (sampled, see events.ts), terrain impact (march; ends the list), maneuver node (planned), natural
 * end (one period / horizon). After an SOI transition the crossed boundary is ignored for 1 s (hysteresis).
 */
import type { ManeuverNode, Marker, Patch, PatchEndReason } from '../../core/contracts/sim';
import type { StateVector } from '../../core/contracts/simInternal';
import { apsisDatum } from '../../core/defs/heights';
import { conicPosition, type ConicElements } from '../../core/math/conic';
import { quat } from '../../core/math/quat';
import { TWO_PI } from '../../core/math/scalar';
import { v3, type Vec3 } from '../../core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import { meanAnomalyFromTrue } from './anomaly';
import {
  atmosphereEntryTime,
  closestApproaches,
  findImpact,
  findSoiEntry,
  nextApsisTime,
  nextRadiusCrossing,
  soiExitTime,
  surfaceRadiusInertial,
  timeOfTrueAnomaly,
  type CoarseHeightFn,
} from './events';
import { conicStateAtTime, makeOrbit, NEAR_RADIAL_P, propagate, type Orbit } from './kepler';
import { nodeDeltaVInertial } from './maneuver';
import { nodesVersusPlane } from './relative';

/** Patches per list (a Mars return alone is six to eight; a moon tour more). */
export const DEFAULT_MAX_PATCHES = 16;
/**
 * The horizon v1 gave an open trajectory about a body without a sphere of influence (the root), s (60 days). It is
 * no default any more (review 1, finding 7: a path out of the root's system was cut after 60 days, 140 days short
 * of the sphere it was built to enter): such a patch runs to `PredictOptions.lostDistance` or MAX_PATCH_SPAN
 * unless a caller passes a `horizon`; a caller that wants v1's passes this.
 */
export const DEFAULT_HORIZON = 60 * 86400;
/** No patch is predicted further than this from its start, s (40 years). */
export const MAX_PATCH_SPAN = 40 * 365.25 * 86400;
/**
 * Revolutions of a closed patch searched for an encounter by default: 1, v1's window. ARCHITECTURE 8.4's three
 * periods (THREE_PERIOD_ENCOUNTER_SEARCH) are passed by the planners that want them (the planning service, the
 * transfer pilot); as the default they change the World's `patches` block at recorded states (island-core's
 * snapshot reference: qa-translunar's start) and not the flight (the mission flew 36 of 36 at the golden with
 * them on), so the switch of the default is island-core's to take with a re-record.
 */
export const DEFAULT_ENCOUNTER_REVOLUTIONS = 1;
/** The encounter window of ARCHITECTURE 8.4: three revolutions of a closed patch. */
export const THREE_PERIOD_ENCOUNTER_SEARCH = 3;
/** SOI boundary hysteresis after a transition, s. */
export const SOI_HYSTERESIS = 1;

export interface PredictOptions {
  /** Patches per list (default 16). */
  maxPatches?: number;
  /**
   * An explicit horizon for open trajectories about a body without a sphere of influence (the root), s from the
   * start of each list, from every applied node and from every SOI change. Absent (the default): such a patch
   * runs until it leaves the root's system at `lostDistance`, and no further than MAX_PATCH_SPAN.
   * An open patch inside a sphere of influence runs to its exit (the SOI crossing time; at most
   * MAX_PATCH_SPAN) either way.
   */
  horizon?: number;
  /**
   * The distance from the root at which a vessel is lost, m (the rules' `expiry.lostDistance`; the predictor
   * names no rule value, its caller passes it): an open patch about the root ends ('horizon') where it crosses it
   * outbound. Absent: MAX_PATCH_SPAN alone ends it. Ignored when `horizon` is given.
   */
  lostDistance?: number;
  /**
   * Revolutions of a closed patch searched for a child-SOI encounter (default DEFAULT_ENCOUNTER_REVOLUTIONS = 1;
   * ARCHITECTURE 8.4 asks THREE_PERIOD_ENCOUNTER_SEARCH = 3 of the planners). A closed patch with no event
   * in its first revolution still ends after one revolution ('closed'); an encounter on a later revolution
   * ends it there (endReason 'soiEnter', nuEnd unwrapped by the whole revolutions before it).
   */
  encounterRevolutions?: number;
  /** Target body: AN/DN and closest-approach markers on patches about the target's parent. */
  targetBodyId?: string | null;
  /** Coarse terrain height for impact prediction; omitted = reference sphere (and sea surface). */
  terrainHeight?: CoarseHeightFn | null;
  /** Distance samples per patch for closest approach (default 64). */
  closestApproachSamples?: number;
}

export interface TrajectoryState {
  bodyId: string;
  /** BCI(bodyId) state. */
  r: Vec3;
  v: Vec3;
}

export interface PredictedPatches {
  current: Patch[];
  planned: Patch[];
}

/** A predicted patch together with the Orbit it was built from (exact propagation along the patch). */
export interface PatchWithOrbit {
  patch: Patch;
  orbit: Orbit;
}

const sortNodes = (nodes: readonly ManeuverNode[]): ManeuverNode[] =>
  nodes.slice().sort((a, b) => a.ut - b.ut || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Unwrapped true anomaly at tEnd for a patch that started at (tStart, nuStart) on orbit `o`. */
function unwrappedNuEnd(o: Orbit, tStart: number, nuStart: number, tEnd: number, rEnd: Vec3): number {
  const c = o.conic;
  const nuE = Math.atan2(v3.dot(rEnd, c.Q), v3.dot(rEnd, c.P));
  if (o.period === null) return nuE;
  const dM = (TWO_PI / o.period) * (tEnd - tStart);
  const Ms = meanAnomalyFromTrue(c.e, nuStart);
  const Me = meanAnomalyFromTrue(c.e, nuE);
  const k = Math.round((Ms + dM - Me) / TWO_PI);
  return nuE + TWO_PI * k;
}

function latLonOf(system: BodySystem, bodyId: string, r: Vec3, ut: number): { latitude: number; longitude: number } {
  const d = quat.rotateInv(system.orientation(bodyId, ut), r);
  return { latitude: Math.atan2(d.z, Math.hypot(d.x, d.y)), longitude: Math.atan2(d.y, d.x) };
}

type Mode = 'current' | 'planned';

interface Hysteresis {
  bodyId: string;
  until: number;
}

interface ChainResult {
  items: PatchWithOrbit[];
}

function runChain(
  system: BodySystem,
  start: TrajectoryState,
  t0: number,
  nodes: readonly ManeuverNode[],
  mode: Mode,
  opts: PredictOptions,
  firstAfterNodeId: string | undefined,
): ChainResult {
  const maxPatches = opts.maxPatches ?? DEFAULT_MAX_PATCHES;
  // no explicit horizon: an open root patch is bounded by the lost distance and the span cap alone
  const horizon = opts.horizon ?? Infinity;
  const heightFn = opts.terrainHeight ?? null;
  const targetId = opts.targetBodyId ?? null;
  const items: PatchWithOrbit[] = [];
  let bodyId = start.bodyId;
  let r = v3.clone(start.r);
  let v = v3.clone(start.v);
  let t = t0;
  let after = firstAfterNodeId;
  let nodeIdx = 0;
  let horizonEnd = t0 + horizon;
  let hyst: Hysteresis | null = null;

  while (items.length < maxPatches) {
    if (mode === 'planned') {
      while (nodeIdx < nodes.length && nodes[nodeIdx]!.ut <= t) {
        const n = nodes[nodeIdx]!;
        v = v3.add(v, nodeDeltaVInertial(n.dv, r, v));
        after = n.id;
        horizonEnd = Math.max(horizonEnd, n.ut + horizon);
        nodeIdx++;
      }
    }
    const body = system.body(bodyId);
    const o = makeOrbit(bodyId, body.mu, r, v, t);
    const nextNode = mode === 'planned' ? nodes[nodeIdx] : nodes[0] !== undefined && nodes[0].ut >= t ? nodes[0] : undefined;
    const closed = o.period !== null;

    // Per-patch horizon: an open patch inside a sphere of influence runs to its exit (found below); about a
    // body without one, to the horizon counted from the latest list start, node or SOI change.
    let openEnd = body.soiRadius !== null ? t + MAX_PATCH_SPAN : Math.min(Math.max(horizonEnd, t), t + MAX_PATCH_SPAN);
    if (!closed && body.soiRadius === null && opts.horizon === undefined && opts.lostDistance !== undefined) {
      const lost = nextRadiusCrossing(o, opts.lostDistance, 1, t);
      if (lost !== null && lost < openEnd) openEnd = lost;
    }
    let tEnd = closed ? t + o.period! : openEnd;
    let reason: PatchEndReason = closed ? 'closed' : 'horizon';
    if (nextNode && nextNode.ut > tEnd) {
      tEnd = nextNode.ut;
      reason = 'maneuver';
    }
    let nextBodyId: string | undefined;

    // SOI exit (analytic)
    if (body.soiRadius !== null) {
      const from = hyst && hyst.bodyId === bodyId ? Math.max(t, hyst.until) : t;
      const tx = soiExitTime(o, body.soiRadius, from);
      if (tx !== null && tx < tEnd) {
        tEnd = tx;
        reason = 'soiExit';
        nextBodyId = body.parentId ?? undefined;
      }
    }
    // atmosphere entry (analytic)
    const ta = atmosphereEntryTime(system, o, t);
    if (ta !== null && ta < tEnd) {
      tEnd = ta;
      reason = 'atmosphere';
      nextBodyId = undefined;
    }
    // node inside the window (planned list only: nodes change the trajectory)
    if (mode === 'planned' && nextNode && nextNode.ut < tEnd) {
      tEnd = nextNode.ut;
      reason = 'maneuver';
      nextBodyId = undefined;
    }
    // child SOI entries
    for (const cid of body.childIds) {
      const from = hyst && hyst.bodyId === cid ? Math.max(t, hyst.until) : t;
      const tc = findSoiEntry(system, o, cid, from, tEnd);
      if (tc !== null && tc < tEnd) {
        tEnd = tc;
        reason = 'soiEnter';
        nextBodyId = cid;
      }
    }
    // A closed patch with no event in its first revolution: an encounter on a later one (the conic repeats,
    // so nothing else can happen there). The patch then runs to it, its true anomaly unwrapped.
    const revolutions = Math.max(1, Math.floor(opts.encounterRevolutions ?? DEFAULT_ENCOUNTER_REVOLUTIONS));
    if (reason === 'closed' && revolutions > 1 && body.childIds.length > 0) {
      const searchEnd = Math.min(t + revolutions * o.period!, t + MAX_PATCH_SPAN);
      let later = searchEnd;
      for (const cid of body.childIds) {
        const tc = findSoiEntry(system, o, cid, tEnd, later);
        if (tc !== null && tc < later) {
          later = tc;
          nextBodyId = cid;
        }
      }
      if (nextBodyId !== undefined && later < searchEnd) {
        tEnd = later;
        reason = 'soiEnter';
      }
    }
    // terrain impact
    const imp = findImpact(system, o, t, tEnd, heightFn);
    if (imp && imp.t <= tEnd) {
      tEnd = imp.t;
      reason = 'impact';
      nextBodyId = undefined;
    }

    const end = propagate(o, tEnd);
    // A radial trajectory stays on the ray -P: true anomaly pi throughout (see Orbit.conic).
    const nuStart = o.radial ? Math.PI : Math.atan2(v3.dot(r, o.conic.Q), v3.dot(r, o.conic.P));
    const nuEnd = o.radial ? Math.PI : reason === 'closed' ? nuStart + TWO_PI : unwrappedNuEnd(o, t, nuStart, tEnd, end.r);
    const markers = buildMarkers(system, o, t, tEnd, reason, nextBodyId, end, imp?.height ?? null, mode, nextNode, targetId, opts);
    const patch: Patch = {
      bodyId,
      conic: o.conic,
      tStart: t,
      tEnd,
      nuStart,
      nuEnd,
      endReason: reason,
      bodyPosAtEnd: system.stateRoot(bodyId, tEnd).r,
      markers,
    };
    if (nextBodyId !== undefined) patch.nextBodyId = nextBodyId;
    if (after !== undefined) patch.afterNodeId = after;
    items.push({ patch, orbit: o });

    if (reason === 'soiExit') {
      const bs = system.stateRelParent(bodyId, tEnd);
      hyst = { bodyId, until: tEnd + SOI_HYSTERESIS };
      r = v3.add(end.r, bs.r);
      v = v3.add(end.v, bs.v);
      bodyId = nextBodyId!;
      horizonEnd = Math.max(horizonEnd, tEnd + horizon);
    } else if (reason === 'soiEnter') {
      const cs = system.stateRelParent(nextBodyId!, tEnd);
      hyst = { bodyId: nextBodyId!, until: tEnd + SOI_HYSTERESIS };
      r = v3.sub(end.r, cs.r);
      v = v3.sub(end.v, cs.v);
      bodyId = nextBodyId!;
      horizonEnd = Math.max(horizonEnd, tEnd + horizon);
    } else if (reason === 'maneuver' && mode === 'planned') {
      const n = nextNode!;
      r = end.r;
      v = v3.add(end.v, nodeDeltaVInertial(n.dv, end.r, end.v));
      after = n.id;
      horizonEnd = Math.max(horizonEnd, n.ut + horizon);
      nodeIdx++;
    } else break;
    t = tEnd;
  }
  return { items };
}

/** Where the conic `o` passes through the plane with the unit normal `normal` between two instants: AN and DN towards what moves in that plane. */
export function planeMarkers(o: Orbit, tStart: number, tEnd: number, normal: Vec3): Marker[] {
  const nodes = o.nearRadial ? null : nodesVersusPlane(o.conic, normal);
  const out: Marker[] = [];
  if (!nodes) return out;
  for (const [kind, nu] of [
    ['ascendingNode', nodes.nuAscending],
    ['descendingNode', nodes.nuDescending],
  ] as const) {
    const ut = timeOfTrueAnomaly(o, nu, tStart - 1e-6);
    if (ut !== null && ut <= tEnd) out.push({ kind, ut, bodyId: o.bodyId, r: conicPosition(o.conic, nu), value: nodes.relativeInclination });
  }
  return out;
}

function buildMarkers(
  system: BodySystem,
  o: Orbit,
  tStart: number,
  tEnd: number,
  reason: PatchEndReason,
  nextBodyId: string | undefined,
  end: StateVector,
  impactHeight: number | null,
  mode: Mode,
  nextNode: ManeuverNode | undefined,
  targetId: string | null,
  opts: PredictOptions,
): Marker[] {
  const bodyId = o.bodyId;
  const body = system.body(bodyId);
  const c = o.conic;
  const R = body.radius;
  const markers: Marker[] = [];
  const eps = 1e-6;

  // apsides
  for (const kind of ['periapsis', 'apoapsis'] as const) {
    const ta = nextApsisTime(o, kind, tStart - eps);
    if (ta !== null && ta <= tEnd) {
      const r = propagate(o, ta).r;
      markers.push({ kind, ut: ta, bodyId, r, altitude: v3.len(r) - R, ...latLonOf(system, bodyId, r, ta) });
    }
  }

  // target plane nodes and closest approach (target orbiting this patch's body)
  if (targetId !== null && targetId !== bodyId) {
    const target = system.body(targetId);
    if (target.parentId === bodyId && target.ephemeris) {
      markers.push(...planeMarkers(o, tStart, tEnd, target.ephemeris.normalAt(tStart)));
      if (!(reason === 'soiEnter' && nextBodyId === targetId)) {
        for (const ca of closestApproaches(system, o, targetId, tStart, tEnd, opts.closestApproachSamples ?? 64, 2)) {
          markers.push({ kind: 'closestApproach', ut: ca.t, bodyId, r: ca.r, value: ca.distance });
        }
      }
    }
  }

  // maneuver node
  if (mode === 'current') {
    if (nextNode && nextNode.ut >= tStart && nextNode.ut <= tEnd) {
      markers.push({ kind: 'maneuverNode', ut: nextNode.ut, bodyId, r: propagate(o, nextNode.ut).r, nodeId: nextNode.id });
    }
  } else if (reason === 'maneuver' && nextNode) {
    markers.push({ kind: 'maneuverNode', ut: tEnd, bodyId, r: end.r, nodeId: nextNode.id });
  }

  // end events
  if (reason === 'soiExit') markers.push({ kind: 'soiExit', ut: tEnd, bodyId, r: end.r, altitude: v3.len(end.r) - R });
  else if (reason === 'soiEnter') markers.push({ kind: 'soiEnter', ut: tEnd, bodyId, r: end.r });
  else if (reason === 'impact') {
    markers.push({ kind: 'impact', ut: tEnd, bodyId, r: end.r, altitude: impactHeight ?? v3.len(end.r) - R, value: v3.len(end.v), ...latLonOf(system, bodyId, end.r, tEnd) });
  } else if (reason === 'atmosphere') {
    const rm = v3.len(end.r);
    const vm = v3.len(end.v);
    markers.push({
      kind: 'atmosphereEntry',
      ut: tEnd,
      bodyId,
      r: end.r,
      altitude: rm - R,
      value: vm,
      flightPathAngle: Math.asin(Math.max(-1, Math.min(1, v3.dot(end.r, end.v) / (rm * vm)))),
      vacuumPeriapsisAltitude: c.p / (1 + c.e) - R,
      ...latLonOf(system, bodyId, end.r, tEnd),
    });
  }
  // The same points as a pilot is shown them: beside every `altitude` what `markerAltitudeAsl` says of it; beside the vacuum
  // periapsis of an entry, the height above the surface under the periapsis.
  for (const m of markers) {
    const asl = markerAltitudeAsl(system, m, c);
    if (asl !== undefined) m.altitudeAsl = asl;
    if (m.vacuumPeriapsisAltitude !== undefined) m.vacuumPeriapsisAltitudeAsl = c.p / (1 + c.e) - surfaceRadiusInertial(system, bodyId, c.P) - (body.def.ocean ? body.def.ocean.seaLevel : 0);
  }
  markers.sort((a, b) => a.ut - b.ut);
  return markers;
}

/** The level that the heights of both apsides of the orbit `c` count from, above the body's radius (src/core/defs/heights.ts). */
export function orbitDatum(system: BodySystem, bodyId: string, c: ConicElements): number {
  const { def, rotation } = system.body(bodyId);
  return apsisDatum(def, c, rotation.kind === 'uniform' ? rotation.pole : { x: 0, y: 0, z: 1 });
}

/**
 * The altitude of a marker of a path on the conic `c` as a pilot is shown it: of an apsis the height of an orbit (`orbitDatum`), of any
 * other point what the altimeter will read there, above the body's surface of reference under it (the spheroid of its shape; less the
 * sea level where the body has an ocean), where `Marker.altitude` is above the reference radius. Undefined for a marker that states no
 * altitude. An impact marker's `altitude` is the height of the ground it meets above the reference radius: its altitude here is that
 * ground's height above the surface of reference.
 */
export function markerAltitudeAsl(system: BodySystem, m: Marker, c: ConicElements): number | undefined {
  if (m.altitude === undefined) return undefined;
  if (m.kind === 'apoapsis' || m.kind === 'periapsis') return m.altitude - orbitDatum(system, m.bodyId, c);
  const body = system.body(m.bodyId);
  const sea = body.def.ocean ? body.def.ocean.seaLevel : 0;
  // altitude - (surface - radius): the same bits as `altitude` on a body without a shape
  return m.altitude - (surfaceRadiusInertial(system, m.bodyId, m.r) - body.radius) - sea;
}

/**
 * The vacuum periapsis of a patch above the surface of reference under the periapsis point (the companion of
 * `Marker.vacuumPeriapsisAltitude`, which is above the reference radius), m.
 */
export function vacuumPeriapsisAltitudeAsl(system: BodySystem, patch: Patch): number {
  const c = patch.conic;
  const body = system.body(patch.bodyId);
  const sea = body.def.ocean ? body.def.ocean.seaLevel : 0;
  return c.p / (1 + c.e) - surfaceRadiusInertial(system, patch.bodyId, c.P) - sea;
}

/** One coast alone, for whoever puts a path together out of coasts and burns that take their time (src/sim/nav/flightPath.ts); it reaches `node`, and marks it. */
export function predictChain(system: BodySystem, state: TrajectoryState, ut: number, node: { id: string; ut: number } | null, opts: PredictOptions = {}): PatchWithOrbit[] {
  return runChain(system, state, ut, node ? [{ ...node, dv: { prograde: 0, normal: 0, radial: 0 } }] : [], 'current', opts, undefined).items;
}

/**
 * `items` up to `ut`, where an engine is lit: the last patch ends there with 'maneuver' and keeps the mark of the node it is lit for,
 * which may lie beyond its end. A node inside a sphere that the craft enters only after the light keeps its place, and its directions,
 * on a leg of its own without length.
 */
export function chainUpTo(system: BodySystem, items: readonly PatchWithOrbit[], ut: number): PatchWithOrbit[] {
  const out: PatchWithOrbit[] = [];
  const isNode = (m: Marker): boolean => m.kind === 'maneuverNode';
  const until = ({ patch, orbit }: PatchWithOrbit, tStart: number, tEnd: number, markers: Marker[]): PatchWithOrbit => {
    const nuAt = (t: number): number => (orbit.radial ? Math.PI : unwrappedNuEnd(orbit, patch.tStart, patch.nuStart, t, propagate(orbit, t).r));
    const cut: Patch = { ...patch, tStart, tEnd, nuStart: tStart === patch.tStart ? patch.nuStart : nuAt(tStart), nuEnd: nuAt(tEnd), endReason: 'maneuver', bodyPosAtEnd: system.stateRoot(patch.bodyId, tEnd).r, markers };
    delete cut.nextBodyId;
    return { patch: cut, orbit };
  };
  for (const [i, x] of items.entries()) {
    const { patch } = x;
    if (patch.tStart >= ut) break;
    if (patch.tEnd < ut) {
      out.push(x);
      continue;
    }
    out.push(until(x, patch.tStart, ut, patch.markers.filter((m) => isNode(m) || (m.ut <= ut && m.ut !== patch.tEnd))));
    for (const later of items.slice(i + 1)) {
      const mark = later.patch.markers.find(isNode);
      if (mark) out.push(until(later, mark.ut, mark.ut, [mark]));
    }
    break;
  }
  return out;
}

/** The end of a path at the very place: an engine that still ran has brought the craft into the air, or to the ground. */
export function pathEnd(system: BodySystem, at: TrajectoryState, ut: number, endReason: 'atmosphere' | 'impact'): PatchWithOrbit {
  const { bodyId, r, v } = at;
  const orbit = makeOrbit(bodyId, system.body(bodyId).mu, r, v, ut);
  const nu = orbit.radial ? Math.PI : Math.atan2(v3.dot(r, orbit.conic.Q), v3.dot(r, orbit.conic.P));
  const markers = buildMarkers(system, orbit, ut, ut, endReason, undefined, { r, v }, null, 'current', undefined, null, {});
  return { patch: { bodyId, conic: orbit.conic, tStart: ut, tEnd: ut, nuStart: nu, nuEnd: nu, endReason, bodyPosAtEnd: system.stateRoot(bodyId, ut).r, markers }, orbit };
}

/**
 * Like predictPatches, but each patch comes with the Orbit it was propagated on (for consumers that need
 * exact states along the prediction, e.g. the node pre-burn state or the pilot's searches).
 */
export function predictPatchesWithOrbits(
  system: BodySystem,
  state: TrajectoryState,
  ut: number,
  nodes: readonly ManeuverNode[],
  opts: PredictOptions = {},
): { current: PatchWithOrbit[]; planned: PatchWithOrbit[] } {
  const future = sortNodes(nodes.filter((n) => n.ut >= ut));
  const cur = runChain(system, state, ut, future.slice(0, 1), 'current', opts, undefined).items;
  const first = future[0];
  if (!first) return { current: cur, planned: [] };
  const host = cur.find((p) => first.ut >= p.patch.tStart && first.ut <= p.patch.tEnd);
  if (!host) return { current: cur, planned: [] };
  const s = propagate(host.orbit, first.ut);
  const v = v3.add(s.v, nodeDeltaVInertial(first.dv, s.r, s.v));
  const planned = runChain(system, { bodyId: host.orbit.bodyId, r: s.r, v }, first.ut, future.slice(1), 'planned', opts, first.id).items;
  return { current: cur, planned };
}

/**
 * Predicted patches of a vessel at `state` (BCI of state.bodyId) at time `ut` with maneuver nodes
 * `nodes` (any order; past nodes ignored). See the module comment for the exact semantics.
 */
export function predictPatches(system: BodySystem, state: TrajectoryState, ut: number, nodes: readonly ManeuverNode[], opts: PredictOptions = {}): PredictedPatches {
  const p = predictPatchesWithOrbits(system, state, ut, nodes, opts);
  return { current: p.current.map((x) => x.patch), planned: p.planned.map((x) => x.patch) };
}

/**
 * Orbit of a patch re-built from the contract data alone (conic, nuStart, tStart), for patches received
 * without their Orbit. Ordinary conics: the state at nuStart (exact to rounding). Radial (p = 0) and
 * near-radial conics (p < NEAR_RADIAL_P r at the start, where 1 + e cos nu has lost its digits): the state
 * at tStart from the periapsis passage by conicStateAtTime (error ~ |v| x 1e-7 s). Never throws for a
 * patch produced by predictPatches. Prefer the Orbit from predictPatchesWithOrbits where available.
 */
export function patchOrbit(patch: Patch): Orbit {
  const c = patch.conic;
  const nu = patch.nuStart;
  const cs = Math.cos(nu);
  if (c.p > 0 && 1 + c.e * cs > NEAR_RADIAL_P) {
    const r = conicPosition(c, nu);
    const k = Math.sqrt(c.mu / c.p);
    const v = v3.add(v3.scale(c.P, -Math.sin(nu) * k), v3.scale(c.Q, (c.e + cs) * k));
    return makeOrbit(patch.bodyId, c.mu, r, v, patch.tStart);
  }
  const s = conicStateAtTime(c, patch.tStart);
  return makeOrbit(patch.bodyId, c.mu, s.r, s.v, patch.tStart);
}

/**
 * State at time t on a patch list: the first patch with tStart <= t <= tEnd, propagated there; null when t
 * is outside the predicted span. Pass the PatchWithOrbit items of predictPatchesWithOrbits for states
 * exact to rounding (propagated from each patch's own epoch state, e.g. the node pre-burn state); plain
 * Patch items are re-built by patchOrbit.
 */
export function stateOnPatches(patches: readonly (Patch | PatchWithOrbit)[], t: number): (TrajectoryState & { patchIndex: number }) | null {
  for (let i = 0; i < patches.length; i++) {
    const item = patches[i]!;
    const p = 'orbit' in item ? item.patch : item;
    if (t >= p.tStart && t <= p.tEnd) {
      const s = propagate('orbit' in item ? item.orbit : patchOrbit(p), t);
      return { bodyId: p.bodyId, r: s.r, v: s.v, patchIndex: i };
    }
  }
  return null;
}
