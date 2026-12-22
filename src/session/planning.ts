/**
 * The in-process `PlanningService` of a `LocalSession` (src/core/contracts/session.ts): the
 * same pure functions of src/sim/orbit and src/sim/nav the planning worker and the API endpoint run, called
 * directly on the session's authoritative state. Every call is keyed by the revisions of what it depends on:
 * a key whose vessel or target revision is no longer the current one is rejected with an `Error` named
 * 'PlanningSuperseded' (the caller asks again with the new key).
 *
 * Frames. Patches and markers are returned as `SimSnapshot.patches` has them: in the session's render root
 * (`Patch.bodyPosAtEnd`). The positions of a closest approach are BCI of the body each names.
 */
import type { DefLibrary, SiteId } from '@/core/contracts/defs';
import type { TargetRef, UniverseRules } from '@/core/contracts/net';
import type { ClosestApproach, LaunchWindow, PlanningKey, PlanningService, ProximityPlot } from '@/core/contracts/session';
import type { ManeuverNode, Marker, Patch } from '@/core/contracts/sim';
import type { ConicElements } from '@/core/math/conic';
import { padLocationOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { launchWindowsForPad } from '@/sim/nav/launchWindow';
import { chainClosestApproaches, ownChain } from '@/sim/orbit/chainApproach';
import { conicStateAtTime, propagate } from '@/sim/orbit/kepler';
import { predictPatches, predictPatchesWithOrbits, stateOnPatches, type PatchWithOrbit } from '@/sim/orbit/patches';

const DEG = Math.PI / 180;

/** A vessel as the planner takes it: the centre-of-mass state about its body now, its revision, and the nodes planned for it. */
export interface PlannedVessel {
  bodyId: string;
  r: Vec3;
  v: Vec3;
  revision: number;
  nodes: readonly ManeuverNode[];
}

/** What the planning service reads of its session. */
export interface PlanningSource {
  readonly defs: DefLibrary;
  readonly system: BodySystem;
  readonly rules: UniverseRules;
  /** The session's time, s. */
  ut(): number;
  /** A vessel in view by id (the relevant set of a universe of one: every vessel of the session); null when it is gone or unknown. */
  vessel(vesselId: string): PlannedVessel | null;
  /** The revision of a target as the census has it (`CensusEntry.revision`); 0 for a body; null when the target is unknown. */
  targetRevision(target: TargetRef): number | null;
  /** Patches in the session's render root (`RenderRoot.patchesInFrame`). */
  inFrame(patches: { current: Patch[]; planned: Patch[] }): { current: Patch[]; planned: Patch[] };
}

function superseded(what: string): Error {
  const e = new Error(`planning: ${what}`);
  e.name = 'PlanningSuperseded';
  return e;
}

export function createPlanningService(s: PlanningSource): PlanningService {
  const lostDistance = s.rules.expiry.lostDistance;

  /** The vessel of a key at the key's revision. */
  const keyed = (key: PlanningKey): PlannedVessel => {
    const v = s.vessel(key.vesselId);
    if (!v) throw new Error(`planning: no vessel "${key.vesselId}" in view`);
    if (v.revision !== key.vesselRevision) throw superseded(`the vessel ${key.vesselId} is at revision ${v.revision}, the key at ${key.vesselRevision}`);
    if (key.target !== null) {
      const revision = s.targetRevision(key.target);
      if (revision === null) throw new Error('planning: the target is not in view');
      if (revision !== key.targetRevision) throw superseded(`the target is at revision ${revision}, the key at ${key.targetRevision}`);
    }
    return v;
  };

  /** The predicted chain of a vessel with the orbit of every patch; `withNodes`: its planned patches after its first node too. */
  const chainOfVessel = (v: PlannedVessel, withNodes: boolean, maxPatches?: number): { current: PatchWithOrbit[]; planned: PatchWithOrbit[] } =>
    predictPatchesWithOrbits(s.system, { bodyId: v.bodyId, r: v.r, v: v.v }, s.ut(), withNodes ? v.nodes : [], { lostDistance, ...(maxPatches !== undefined ? { maxPatches } : {}) });

  /** The vessel a vessel or port target names. */
  const targetVessel = (target: TargetRef): PlannedVessel => {
    if (target.kind === 'body') throw new Error('planning: a body has no trajectory of patches to approach; its closest-approach markers are on the predicted patches (predictPatches with the body as the target)');
    const v = s.vessel(target.kind === 'vessel' ? target.id : target.vesselId);
    if (!v) throw new Error('planning: the target is not in view');
    return v;
  };

  const wrap = <T>(work: () => T): Promise<T> => {
    try {
      return Promise.resolve(work());
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };

  return {
    predictPatches: (key, opts) =>
      wrap(() => {
        const v = keyed(key);
        const target = key.target !== null && key.target.kind === 'body' ? key.target.id : null;
        const p = predictPatches(s.system, { bodyId: v.bodyId, r: v.r, v: v.v }, s.ut(), opts?.includeNodes === false ? [] : v.nodes, { lostDistance, targetBodyId: target, ...(opts?.maxPatches !== undefined ? { maxPatches: opts.maxPatches } : {}) });
        return s.inFrame(p);
      }),

    closestApproaches: (key, opts) =>
      wrap((): ClosestApproach[] => {
        const v = keyed(key);
        if (key.target === null) return [];
        const own = chainOfVessel(v, true);
        const other = chainOfVessel(targetVessel(key.target), false);
        return chainClosestApproaches(s.system, ownChain(own.current, own.planned), other.current, { count: opts?.count ?? 3, fromUt: s.ut(), ...(opts?.horizon !== undefined ? { horizon: opts.horizon } : {}) }).map((a) => ({
          ut: a.ut,
          distance: a.distance,
          relSpeed: a.relSpeed,
          self: { bodyId: a.self.bodyId, r: v3.clone(a.self.r) },
          target: { bodyId: a.target.bodyId, r: v3.clone(a.target.r) },
          onForecast: a.onForecast,
        }));
      }),

    proximityPlot: (key, fromUt, duration, samples) =>
      wrap((): ProximityPlot => {
        const v = keyed(key);
        if (key.target === null) throw new Error('planning: a proximity plot needs a target');
        if (!(samples >= 2) || !(duration > 0) || !Number.isFinite(fromUt)) throw new Error('planning: a proximity plot needs a start, a positive duration and at least two samples');
        const own = chainOfVessel(v, true);
        const mine = ownChain(own.current, own.planned);
        const theirs = chainOfVessel(targetVessel(key.target), false).current;
        const n = Math.floor(samples);
        const step = duration / (n - 1);
        const out: ProximityPlot = { ut0: fromUt, step, samples: [], closestIndex: 0 };
        let best = Infinity;
        for (let i = 0; i < n; i++) {
          const t = fromUt + i * step;
          const a = stateOnChain(mine, t);
          const b = stateOnChain(theirs, t);
          if (!a || !b) break;
          // Both about the system's root at the instant, then in the target's local-vertical frame: radial out, along track, cross track.
          const ra = s.system.stateRoot(a.bodyId, t);
          const rb = s.system.stateRoot(b.bodyId, t);
          const rel = v3.sub(v3.add(ra.r, a.r), v3.add(rb.r, b.r));
          const radial = v3.normalize(b.r);
          const cross = v3.normalize(v3.cross(b.r, b.v));
          const along = v3.cross(cross, radial);
          out.samples.push({ radial: v3.dot(rel, radial), along: v3.dot(rel, along), cross: v3.dot(rel, cross) });
          const d = v3.len(rel);
          if (d < best) {
            best = d;
            out.closestIndex = i;
          }
        }
        return out;
      }),

    launchWindows: (site: SiteId, pad: string, target: TargetRef, targetRevision: number, fromUt: number, toUt: number) =>
      wrap((): LaunchWindow[] => {
        const def = s.defs.sites[site];
        if (!def || !def.pads.some((p) => p.id === pad)) throw new Error(`planning: no pad "${pad}" at the site "${site}"`);
        const revision = s.targetRevision(target);
        if (revision === null) throw new Error('planning: the target is not in view');
        if (revision !== targetRevision) throw superseded(`the target is at revision ${revision}, the call at ${targetRevision}`);
        if (!(toUt > fromUt)) return [];
        const where = padLocationOf(def, pad);
        const at = { bodyId: def.bodyId, latitude: where.latDeg * DEG, longitude: where.lonDeg * DEG, elevation: typeof where.padElevation === 'number' ? where.padElevation : 0 };
        if (target.kind === 'body') return launchWindowsForPad(s.system, at, target.id, fromUt, toUt).map((w) => ({ ut: w.ut, azimuthDeg: w.azimuthDeg, relativeInclination: w.relativeInclination, phaseAngle: w.phaseAngle }));
        return planeCrossings(s.system, at, targetVessel(target), s.ut(), fromUt, toUt);
      }),

    describeConic: (bodyId: string, conic: ConicElements, fromUt: number, toUt: number, target: TargetRef | null, targetRevision: number) =>
      wrap((): Marker[] => {
        if (!s.defs.bodies[bodyId]) throw new Error(`planning: unknown body "${bodyId}"`);
        if (target !== null) {
          const revision = s.targetRevision(target);
          if (revision === null) throw new Error('planning: the target is not in view');
          if (revision !== targetRevision) throw superseded(`the target is at revision ${revision}, the call at ${targetRevision}`);
        }
        if (!(toUt > fromUt)) return [];
        const start = conicStateAtTime(conic, fromUt);
        const p = predictPatches(s.system, { bodyId, r: start.r, v: start.v }, fromUt, [], { lostDistance, targetBodyId: target !== null && target.kind === 'body' ? target.id : null });
        const out: Marker[] = [];
        for (const patch of s.inFrame(p).current) for (const m of patch.markers) if (m.ut >= fromUt && m.ut <= toUt) out.push(m);
        return out;
      }),
  };
}

/** The state on a predicted chain at `t`; past the end of a chain whose last patch is a closed orbit, on that orbit (it repeats). Null where the chain says nothing. */
function stateOnChain(patches: readonly (Patch | PatchWithOrbit)[], t: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
  const on = stateOnPatches(patches, t);
  if (on) return on;
  const last = patches[patches.length - 1];
  if (!last || !('orbit' in last) || last.patch.endReason !== 'closed' || t < last.patch.tStart) return null;
  const s = propagate(last.orbit, t);
  return { bodyId: last.orbit.bodyId, r: s.r, v: s.v };
}

/** Largest number of launch opportunities one call lists. */
const MAX_WINDOWS = 64;

/**
 * Launch opportunities from a pad into the orbit plane of a vessel that circles the pad's body: every instant
 * between the two times at which the pad passes through that plane, with the azimuth of the plane there (the
 * direction the target flies in it) and the angle the target is ahead of the pad in its plane. A target about
 * another body has no window from the pad (an empty list).
 */
function planeCrossings(system: BodySystem, pad: { bodyId: string; latitude: number; longitude: number; elevation: number }, target: PlannedVessel, now: number, fromUt: number, toUt: number): LaunchWindow[] {
  if (target.bodyId !== pad.bodyId) return [];
  const chain = predictPatchesWithOrbits(system, { bodyId: target.bodyId, r: target.r, v: target.v }, now, [], {}).current;
  const normal = v3.normalize(v3.cross(target.r, target.v));
  const body = system.body(pad.bodyId);
  const radius = body.radius + pad.elevation;
  const cl = Math.cos(pad.latitude);
  const fixed = { x: radius * cl * Math.cos(pad.longitude), y: radius * cl * Math.sin(pad.longitude), z: radius * Math.sin(pad.latitude) };
  const padAt = (t: number): Vec3 => quat.rotate(system.orientation(pad.bodyId, t), fixed);
  const height = (t: number): number => v3.dot(padAt(t), normal);
  const day = (2 * Math.PI) / Math.max(v3.len(system.spin(pad.bodyId)), 1e-12);
  const step = day / 96;
  const out: LaunchWindow[] = [];
  let t0 = fromUt;
  let h0 = height(t0);
  while (t0 < toUt && out.length < MAX_WINDOWS) {
    const t1 = Math.min(t0 + step, toUt);
    const h1 = height(t1);
    if (h0 === 0 || h0 * h1 < 0) {
      // The crossing inside the step, by bisection to a millisecond.
      let a = t0;
      let b = t1;
      let ha = h0;
      for (let k = 0; k < 60 && b - a > 1e-3 && ha !== 0; k++) {
        const m = 0.5 * (a + b);
        const hm = height(m);
        if (ha * hm <= 0) b = m;
        else {
          a = m;
          ha = hm;
        }
      }
      const t = ha === 0 ? a : 0.5 * (a + b);
      const r = padAt(t);
      const up = v3.normalize(r);
      // The direction of flight in the target's plane at the pad, and its compass azimuth there.
      const along = v3.normalize(v3.cross(normal, up));
      const spinAxis = v3.normalize(system.spin(pad.bodyId));
      const east = v3.normalize(v3.cross(spinAxis, up));
      const north = v3.cross(up, east);
      const azimuth = Math.atan2(v3.dot(along, east), v3.dot(along, north));
      const where = stateOnChain(chain, t);
      const phase = where ? Math.atan2(v3.dot(v3.cross(up, v3.normalize(where.r)), normal), v3.dot(up, v3.normalize(where.r))) : 0;
      out.push({ ut: t, azimuthDeg: ((azimuth / DEG) % 360 + 360) % 360, relativeInclination: 0, phaseAngle: phase });
    }
    t0 = t1;
    h0 = h1;
  }
  return out;
}
