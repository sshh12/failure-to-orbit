/**
 * THE PLANNING COMPUTATION: one `PlanRequest` in, one `PlanResult` out, by the pure
 * functions of src/sim/orbit and src/sim/nav and nothing else. The in-process provider, the planning worker
 * and the API's handler all call `computePlan`; `createPlanningService` of src/session (the in-process service
 * of a `LocalSession`) calls the same functions with the same options, and
 * tests/unit/client/planning.test.ts holds the two equal call by call.
 *
 * No DOM, no timer, no clock: it runs in a worker and on a server as it runs here.
 */
import type { ClosestApproach, LaunchWindow, ProximityPlot } from '@/core/contracts/session';
import type { Patch } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { launchWindowsForPad } from '@/sim/nav/launchWindow';
import { chainClosestApproaches, ownChain } from '@/sim/orbit/chainApproach';
import { conicStateAtTime, makeOrbit, propagate } from '@/sim/orbit/kepler';
import { predictPatches, predictPatchesWithOrbits, stateOnPatches, type PatchWithOrbit } from '@/sim/orbit/patches';
import type { PlanRequest, PlanResult, PlanTarget, PlanVessel } from './planRequest';

/** Largest number of launch opportunities one call lists (the in-process service's number). */
const MAX_WINDOWS = 64;

const fail = (what: string): never => {
  throw new Error(`planning: ${what}`);
};

function ownPatches(system: BodySystem, v: PlanVessel, ut: number, lostDistance: number): { current: PatchWithOrbit[]; planned: PatchWithOrbit[] } {
  return predictPatchesWithOrbits(system, { bodyId: v.bodyId, r: v.r, v: v.v }, ut, v.nodes, { lostDistance });
}

/** The chain of a vessel target: forecast here from its state, or the server's own. `headUt`: where its forecast begins (null: all of it is this planner's forecast of a state). */
function targetChain(system: BodySystem, target: PlanTarget, ut: number, lostDistance: number): { chain: PatchWithOrbit[]; headUt: number | null } {
  if (target.kind === 'state') return { chain: predictPatchesWithOrbits(system, { bodyId: target.bodyId, r: target.r, v: target.v }, ut, [], { lostDistance }).current, headUt: null };
  if (target.kind === 'chain') {
    const chain = target.patches.map((p): PatchWithOrbit => {
      const s = conicStateAtTime(p.conic, p.tStart);
      const patch: Patch = { bodyId: p.bodyId, conic: p.conic, tStart: p.tStart, tEnd: p.tEnd, nuStart: 0, nuEnd: 0, endReason: 'horizon', bodyPosAtEnd: v3.zero(), markers: [] };
      return { patch, orbit: makeOrbit(p.bodyId, p.conic.mu, s.r, s.v, p.tStart) };
    });
    return { chain, headUt: target.headUt };
  }
  return fail('a body has no trajectory of patches to approach; its closest-approach markers are on the predicted patches (predictPatches with the body as the target)');
}

/** The state on a chain at `t`; past the end of a chain whose last patch is a closed orbit, on that orbit (it repeats). Null where the chain says nothing. */
function stateOnChain(patches: readonly PatchWithOrbit[], t: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
  const on = stateOnPatches(patches, t);
  if (on) return on;
  const last = patches[patches.length - 1];
  if (!last || last.patch.endReason !== 'closed' || t < last.patch.tStart) return null;
  const s = propagate(last.orbit, t);
  return { bodyId: last.orbit.bodyId, r: s.r, v: s.v };
}

/**
 * Launch opportunities from a pad into the orbit plane of a vessel that circles the pad's body: every instant
 * between the two times at which the pad passes through that plane, with the azimuth of the plane there and
 * the angle the target is ahead of the pad in its plane. A target about another body has none.
 */
function planeCrossings(system: BodySystem, pad: { bodyId: string; latitude: number; longitude: number; elevation: number }, chain: readonly PatchWithOrbit[], now: number, fromUt: number, toUt: number): LaunchWindow[] {
  const at = stateOnChain(chain, Math.max(now, chain[0]?.patch.tStart ?? now));
  if (!at || at.bodyId !== pad.bodyId) return [];
  const normal = v3.normalize(v3.cross(at.r, at.v));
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
      const up = v3.normalize(padAt(t));
      // The direction of flight in the target's plane at the pad, and its compass azimuth there.
      const along = v3.normalize(v3.cross(normal, up));
      const east = v3.normalize(v3.cross(v3.normalize(system.spin(pad.bodyId)), up));
      const north = v3.cross(up, east);
      const azimuth = Math.atan2(v3.dot(along, east), v3.dot(along, north));
      const where = stateOnChain(chain, t);
      const phase = where ? Math.atan2(v3.dot(v3.cross(up, v3.normalize(where.r)), normal), v3.dot(up, v3.normalize(where.r))) : 0;
      out.push({ ut: t, azimuthDeg: ((((azimuth * 180) / Math.PI) % 360) + 360) % 360, relativeInclination: 0, phaseAngle: phase });
    }
    t0 = t1;
    h0 = h1;
  }
  return out;
}

export function computePlan(system: BodySystem, q: PlanRequest): PlanResult {
  const lostDistance = q.lostDistance;
  switch (q.kind) {
    case 'patches': {
      const v = q.vessel;
      const targetBodyId = q.target !== null && q.target.kind === 'body' ? q.target.id : null;
      const p = predictPatches(system, { bodyId: v.bodyId, r: v.r, v: v.v }, q.ut, q.includeNodes ? v.nodes : [], { lostDistance, targetBodyId, ...(q.maxPatches !== null ? { maxPatches: q.maxPatches } : {}) });
      return { kind: 'patches', current: p.current, planned: p.planned };
    }
    case 'approaches': {
      if (q.target === null) return { kind: 'approaches', approaches: [] };
      const own = ownPatches(system, q.vessel, q.ut, lostDistance);
      const other = targetChain(system, q.target, q.ut, lostDistance);
      const found = chainClosestApproaches(system, ownChain(own.current, own.planned), other.chain, { count: q.count, fromUt: q.ut, ...(q.horizon !== null ? { horizon: q.horizon } : {}), ...(other.headUt !== null ? { targetHeadUt: other.headUt } : {}) });
      const approaches = found.map((a): ClosestApproach => ({ ut: a.ut, distance: a.distance, relSpeed: a.relSpeed, self: { bodyId: a.self.bodyId, r: v3.clone(a.self.r) }, target: { bodyId: a.target.bodyId, r: v3.clone(a.target.r) }, onForecast: a.onForecast }));
      return { kind: 'approaches', approaches };
    }
    case 'proximity': {
      if (q.target === null) return fail('a proximity plot needs a target');
      if (!(q.samples >= 2) || !(q.duration > 0) || !Number.isFinite(q.fromUt)) return fail('a proximity plot needs a start, a positive duration and at least two samples');
      const own = ownPatches(system, q.vessel, q.ut, lostDistance);
      const mine = ownChain(own.current, own.planned) as PatchWithOrbit[];
      const theirs = targetChain(system, q.target, q.ut, lostDistance).chain;
      const n = Math.floor(q.samples);
      const step = q.duration / (n - 1);
      const plot: ProximityPlot = { ut0: q.fromUt, step, samples: [], closestIndex: 0 };
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        const t = q.fromUt + i * step;
        const a = stateOnChain(mine, t);
        const b = stateOnChain(theirs, t);
        if (!a || !b) break;
        // Both about the system's root at the instant, then in the target's local-vertical frame: radial out, along track, cross track.
        const ra = system.stateRoot(a.bodyId, t);
        const rb = system.stateRoot(b.bodyId, t);
        const rel = v3.sub(v3.add(ra.r, a.r), v3.add(rb.r, b.r));
        const radial = v3.normalize(b.r);
        const cross = v3.normalize(v3.cross(b.r, b.v));
        const along = v3.cross(cross, radial);
        plot.samples.push({ radial: v3.dot(rel, radial), along: v3.dot(rel, along), cross: v3.dot(rel, cross) });
        const d = v3.len(rel);
        if (d < best) {
          best = d;
          plot.closestIndex = i;
        }
      }
      return { kind: 'proximity', plot };
    }
    case 'windows': {
      if (q.target === null) return fail('a launch window needs a target');
      if (!(q.toUt > q.fromUt)) return { kind: 'windows', windows: [] };
      if (q.target.kind === 'body') return { kind: 'windows', windows: launchWindowsForPad(system, q.pad, q.target.id, q.fromUt, q.toUt).map((w) => ({ ut: w.ut, azimuthDeg: w.azimuthDeg, relativeInclination: w.relativeInclination, phaseAngle: w.phaseAngle })) };
      return { kind: 'windows', windows: planeCrossings(system, q.pad, targetChain(system, q.target, q.ut, lostDistance).chain, q.ut, q.fromUt, q.toUt) };
    }
    case 'conic': {
      if (!(q.toUt > q.fromUt)) return { kind: 'conic', current: [] };
      const start = conicStateAtTime(q.conic, q.fromUt);
      const p = predictPatches(system, { bodyId: q.bodyId, r: start.r, v: start.v }, q.fromUt, [], { lostDistance, targetBodyId: q.target !== null && q.target.kind === 'body' ? q.target.id : null });
      return { kind: 'conic', current: p.current };
    }
  }
}

/** The shape of a request, checked before a handler computes what a stranger sent: a sentence when it is not one, null when it is. */
export function requestProblem(system: BodySystem, q: unknown): string | null {
  if (q === null || typeof q !== 'object') return 'the request is not an object';
  const r = q as Partial<PlanRequest> & Record<string, unknown>;
  const num = (x: unknown): boolean => typeof x === 'number' && !Number.isNaN(x);
  const vec = (x: unknown): boolean => x !== null && typeof x === 'object' && num((x as Vec3).x) && num((x as Vec3).y) && num((x as Vec3).z);
  const known = (id: unknown): boolean => typeof id === 'string' && system.ids.includes(id);
  const conic = (c: unknown): boolean => c !== null && typeof c === 'object' && num((c as { mu: unknown }).mu) && vec((c as { P: unknown }).P) && vec((c as { Q: unknown }).Q) && vec((c as { W: unknown }).W);
  if (!num(r.ut) || !num(r.lostDistance) || !num(r.targetRevision)) return 'ut, lostDistance and targetRevision must be numbers';
  const t = r.target as PlanTarget | null | undefined;
  if (t === undefined) return 'the target is missing (null for none)';
  if (t !== null) {
    if (t.kind === 'body') {
      if (!known(t.id)) return `unknown body "${String(t.id)}"`;
    } else if (t.kind === 'state') {
      if (!known(t.bodyId) || !vec(t.r) || !vec(t.v)) return 'a target stated by its state needs a known body, r and v';
    } else if (t.kind === 'chain') {
      if (!Array.isArray(t.patches) || !num(t.headUt) || t.patches.length > 256) return 'a target stated by its chain needs at most 256 patches and its head';
      for (const p of t.patches) if (!known(p.bodyId) || !conic(p.conic) || !num(p.tStart) || !num(p.tEnd)) return 'a patch of the target chain is not a conic about a known body over a span';
    } else return 'unknown kind of target';
  }
  const vessel = (v: unknown): string | null => {
    const x = v as PlanVessel | undefined;
    if (!x || typeof x.id !== 'string' || !num(x.revision) || !known(x.bodyId) || !vec(x.r) || !vec(x.v) || !Array.isArray(x.nodes) || x.nodes.length > 64) return 'the vessel needs an id, a revision, a known body, r, v and at most 64 nodes';
    for (const n of x.nodes) if (!n || typeof n.id !== 'string' || !num(n.ut) || !n.dv || !num(n.dv.prograde) || !num(n.dv.normal) || !num(n.dv.radial)) return 'a node needs an id, a time and a delta-v (prograde, normal, radial)';
    return null;
  };
  switch (r.kind) {
    case 'patches':
      return vessel(r.vessel) ?? (r.maxPatches === null || (num(r.maxPatches) && (r.maxPatches as number) <= 64) ? null : 'maxPatches must be null or at most 64');
    case 'approaches':
      return vessel(r.vessel) ?? (num(r.count) && (r.count as number) <= 16 && (r.horizon === null || num(r.horizon)) ? null : 'count must be at most 16 and the horizon null or a number');
    case 'proximity':
      return vessel(r.vessel) ?? (num(r.fromUt) && num(r.duration) && num(r.samples) && (r.samples as number) <= 4096 ? null : 'a proximity plot needs a start, a duration and at most 4096 samples');
    case 'windows': {
      const p = r.pad as { bodyId?: unknown; latitude?: unknown; longitude?: unknown; elevation?: unknown } | undefined;
      return p && known(p.bodyId) && num(p.latitude) && num(p.longitude) && num(p.elevation) && num(r.fromUt) && num(r.toUt) ? null : 'launch windows need a pad on a known body and two times';
    }
    case 'conic':
      return known(r.bodyId) && conic(r.conic) && num(r.fromUt) && num(r.toUt) ? null : 'a conic needs a known body, its elements and two times';
    default:
      return 'unknown kind of request';
  }
}
