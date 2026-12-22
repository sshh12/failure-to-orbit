/**
 * Closest approaches between two conic chains (PlanningService.closestApproaches,
 * `Marker` kind 'targetApproach'): the own planned (or current) chain against a target's committed-then-
 * forecast chain, across sphere-of-influence changes of either.
 *
 * Both chains are sequences of patches (each an exact conic over [tStart, tEnd] about its body). Over the span
 * they share, the separation D(t) = |r_target(t) - r_own(t)| is continuous (patched conics hand a state over
 * unchanged at an SOI change), and so is the function the search works on. The span is cut at every patch
 * boundary of either chain; each piece is sampled in time order and searched as it is sampled, and the search
 * ends with the `count`-th approach: the results are the first `count` minima of D, in time order.
 *
 * THE SAMPLES. A piece on which either conic is closed has a grid of the shorter period / samplesPerPeriod. A
 * piece on which both are open is sampled by its dynamics: from each sample the next lies a samplesPerPeriod-th
 * of the LOCAL PERIOD of the faster conic further on (`localPeriod`: about ten samples for every halving of the
 * radius on the way in, samplesPerPeriod per revolution-equivalent at the periapsis, long steps far out), never
 * coarser than the piece / samplesPerPeriod. And an interval of the grid of a closed piece is walked through by
 * that same local step wherever it is under half the grid's (review 2 of solar-system-sim, N7): a long,
 * eccentric conic passes its periapsis in a small part of one grid interval (two ellipses of ten days: a grid
 * of 3.75 h, a passage of minutes), and what the two do there was sampled once. Where the local step is no
 * shorter than half the grid's, the grid is what it always was, to the bit.
 *
 * THE APPROACHES. A minimum of D lies in the interval between two samples when the two close at its first
 * sample and open at its second (the range rate turns), or when a sample is lower than the one before it and
 * no higher than the one after (then in the interval after it while the two still close at it, else in the one
 * before it). EVERY INTERVAL IS SEARCHED AT MOST ONCE, by golden section to `tolerance` seconds. (It used to be
 * searched from the sampled minimum over both its intervals and again from the turning of the range rate, and
 * the two answers were taken for one approach when they lay within ten tolerances of each other. Two golden
 * sections of one shallow minimum, a far pass of thousands of kilometres, differ by more than that: the
 * approach was listed twice, and the duplicate took the place of a later approach in "the next three".)
 * An approach narrower than a sample interval that neither test sees is passed over: a pair of a maximum and a
 * minimum inside one interval whose ends show neither.
 *
 * Precision: the separation is taken in the own body's frame; when the two are about different bodies the
 * offset between the bodies goes through their lowest common ancestor (BodySystem.stateRelative), never
 * through the system root.
 */
import type { Marker, Patch } from '../../core/contracts/sim';
import { v3, type Vec3 } from '../../core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import { propagate, type Orbit } from './kepler';
import { patchOrbit, type PatchWithOrbit } from './patches';
import { goldenMin } from './roots';

/** One closest approach of two chains (the contract's `ClosestApproach`, session.ts). */
export interface ChainApproach {
  ut: number;
  /** Separation, m, and relative speed, m/s, at `ut`. */
  distance: number;
  relSpeed: number;
  /** Where each is: SOI body and BCI position. */
  self: { bodyId: string; r: Vec3 };
  target: { bodyId: string; r: Vec3 };
  /** True when the target's part of the pair lies on its forecast (after `targetHeadUt`). */
  onForecast: boolean;
}

export interface ChainApproachOptions {
  /** Approaches returned, in time order (default 3). */
  count?: number;
  /** Search span start and length, s (default: the chains' common span). */
  fromUt?: number;
  horizon?: number;
  /** Distance samples per period of the faster conic (default 64). */
  samplesPerPeriod?: number;
  /** Time tolerance of the golden-section refinement, s (default 1e-3). */
  tolerance?: number;
  /** Universe time of the target's head: approaches after it are on its forecast (default: none, all committed). */
  targetHeadUt?: number;
  /** Largest number of samples one search takes (default 200,000). */
  maxSamples?: number;
}

/** A chain of patches with their orbits, for repeated evaluation. */
export interface ChainEval {
  readonly items: readonly { patch: Patch; orbit: Orbit }[];
  readonly tStart: number;
  readonly tEnd: number;
  /** Index of the patch holding t (the last one whose tStart <= t), or -1 outside the chain. */
  indexAt(t: number): number;
}

/** Chain evaluator over a patch list (Patch items are rebuilt with patchOrbit; PatchWithOrbit items keep their orbit). */
export function chainOf(patches: readonly (Patch | PatchWithOrbit)[]): ChainEval {
  const items = patches.map((p) => ('orbit' in p ? { patch: p.patch, orbit: p.orbit } : { patch: p, orbit: patchOrbit(p) }));
  const tStart = items.length ? items[0]!.patch.tStart : Infinity;
  const tEnd = items.length ? items[items.length - 1]!.patch.tEnd : -Infinity;
  return {
    items,
    tStart,
    tEnd,
    indexAt(t: number): number {
      if (!(t >= tStart && t <= tEnd)) return -1;
      let lo = 0;
      let hi = items.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (items[mid]!.patch.tStart <= t) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },
  };
}

/**
 * The own chain a plan is judged on: the current patches up to the first planned patch, then the planned
 * ones (when there is a plan), so the chain starts now and follows the nodes.
 */
export function ownChain(current: readonly (Patch | PatchWithOrbit)[], planned: readonly (Patch | PatchWithOrbit)[]): (Patch | PatchWithOrbit)[] {
  const p0 = planned[0];
  if (!p0) return current.slice();
  const t0 = ('orbit' in p0 ? p0.patch : p0).tStart;
  const out: (Patch | PatchWithOrbit)[] = [];
  for (const c of current) {
    const cp = 'orbit' in c ? c.patch : c;
    if (cp.tStart >= t0) break;
    out.push(c);
  }
  return out.concat(planned);
}

interface Pair {
  t: number;
  d: number;
  rel: Vec3;
  relV: Vec3;
  ownBody: string;
  ownR: Vec3;
  ownV: Vec3;
  ownMu: number;
  tgtBody: string;
  tgtR: Vec3;
  tgtV: Vec3;
  tgtMu: number;
}

/**
 * The LOCAL PERIOD of the faster of the two conics at a sample, s: for each, 2 pi times the smaller of
 * sqrt(r^3 / mu) (the circular period at the radius it has now) and r / v (the turn of its radius vector at the
 * speed it has now, which is what shortens the step of a fast conic far out so that it cannot step over its
 * periapsis). A sample step of a 64th of it gives about ten samples for every halving of the radius on the way
 * in, 64 per revolution-equivalent at the periapsis, and long steps far from the body.
 */
function localPeriod(p: Pair): number {
  const ra = v3.len(p.ownR);
  const va = v3.len(p.ownV);
  const rb = v3.len(p.tgtR);
  const vb = v3.len(p.tgtV);
  const own = 2 * Math.PI * Math.min(Math.sqrt((ra * ra * ra) / p.ownMu), va > 0 ? ra / va : Infinity);
  const tgt = 2 * Math.PI * Math.min(Math.sqrt((rb * rb * rb) / p.tgtMu), vb > 0 ? rb / vb : Infinity);
  return Math.min(own, tgt);
}

/**
 * A grid interval of a piece with a closed conic is walked through by the local step where that is under this
 * share of the grid's step: the local period is then less than half the period the grid was made for (an
 * eccentricity above a third at the periapsis; a conic far faster than the closed one). Above it the grid has
 * at least half its samples per local period, and is left as it is.
 */
const WALK_BELOW = 0.5;

/** Closest approaches between the own chain and the target chain (see the module comment). */
export function chainClosestApproaches(
  system: BodySystem,
  own: readonly (Patch | PatchWithOrbit)[],
  target: readonly (Patch | PatchWithOrbit)[],
  opts: ChainApproachOptions = {},
): ChainApproach[] {
  const a = chainOf(own);
  const b = chainOf(target);
  const count = opts.count ?? 3;
  const perPeriod = opts.samplesPerPeriod ?? 64;
  const tol = opts.tolerance ?? 1e-3;
  const maxSamples = opts.maxSamples ?? 200000;
  const t0 = Math.max(a.tStart, b.tStart, opts.fromUt ?? -Infinity);
  let t1 = Math.min(a.tEnd, b.tEnd);
  if (opts.horizon !== undefined) t1 = Math.min(t1, t0 + opts.horizon);
  if (!(t1 > t0) || count <= 0) return [];

  let ia = a.indexAt(t0);
  let ib = b.indexAt(t0);
  const evalPair = (t: number): Pair => {
    // keep the cached indices when t stays in their patches (the search walks forward)
    if (!(ia >= 0 && t >= a.items[ia]!.patch.tStart && t <= a.items[ia]!.patch.tEnd)) ia = a.indexAt(t);
    if (!(ib >= 0 && t >= b.items[ib]!.patch.tStart && t <= b.items[ib]!.patch.tEnd)) ib = b.indexAt(t);
    const pa = a.items[ia]!;
    const pb = b.items[ib]!;
    const sa = propagate(pa.orbit, t);
    const sb = propagate(pb.orbit, t);
    let rel: Vec3;
    let relV: Vec3;
    if (pa.patch.bodyId === pb.patch.bodyId) {
      rel = v3.sub(sb.r, sa.r);
      relV = v3.sub(sb.v, sa.v);
    } else {
      const off = system.stateRelative(pb.patch.bodyId, pa.patch.bodyId, t);
      rel = v3.add(off.r, v3.sub(sb.r, sa.r));
      relV = v3.add(off.v, v3.sub(sb.v, sa.v));
    }
    return { t, d: v3.len(rel), rel, relV, ownBody: pa.patch.bodyId, ownR: sa.r, ownV: sa.v, ownMu: pa.orbit.mu, tgtBody: pb.patch.bodyId, tgtR: sb.r, tgtV: sb.v, tgtMu: pb.orbit.mu };
  };
  const D = (t: number): number => evalPair(t).d;
  // the range rate times the range: negative closing, positive opening
  const rangeRate = (p: Pair): number => v3.dot(p.rel, p.relV);

  // Piece boundaries: every patch boundary of either chain inside (t0, t1).
  const cuts = new Set<number>([t0, t1]);
  for (const it of a.items) for (const t of [it.patch.tStart, it.patch.tEnd]) if (t > t0 && t < t1) cuts.add(t);
  for (const it of b.items) for (const t of [it.patch.tStart, it.patch.tEnd]) if (t > t0 && t < t1) cuts.add(t);
  const bounds = [...cuts].sort((x, y) => x - y);

  // THE APPROACHES (the module comment): the samples are taken in time order and each is looked at when the one
  // after it is in, so every interval between two samples is searched at most once and the approaches come out in
  // time order; the search ends with the `count`-th.
  const out: ChainApproach[] = [];
  const push = (lo: number, hi: number): void => {
    const m = goldenMin(D, lo, hi, tol);
    const p = evalPair(m.x);
    out.push({
      ut: m.x,
      distance: p.d,
      relSpeed: v3.len(p.relV),
      self: { bodyId: p.ownBody, r: v3.clone(p.ownR) },
      target: { bodyId: p.tgtBody, r: v3.clone(p.tgtR) },
      onForecast: opts.targetHeadUt !== undefined && m.x > opts.targetHeadUt,
    });
  };
  /** The last two samples, and whether the interval between them has been searched. */
  let before = null as Pair | null;
  let last = null as Pair | null;
  let searched = false;
  let samples = 0;
  const sample = (t: number): Pair => {
    const p = evalPair(t);
    samples++;
    // (`last` with a sample on either side. The span's first instant has none before it: a minimum AT it is where
    // the chains begin, not an approach.)
    if (before !== null && last !== null) {
      let ahead = false;
      if (last.d < before.d && last.d <= p.d) {
        // a sampled minimum: the two still close at it, so they turn after it; else they turned before it
        if (rangeRate(last) < 0) {
          push(last.t, p.t);
          ahead = true;
        } else if (!searched) push(before.t, last.t);
      } else if (!searched && rangeRate(before) < 0 && rangeRate(last) >= 0) {
        // closing at the sample before, opening here: a minimum between the two
        push(before.t, last.t);
      }
      searched = ahead;
    }
    before = last;
    last = p;
    return p;
  };
  const found = (): boolean => out.length >= count;

  // THE SAMPLES (the module comment). A step is never shorter than the tolerance of the search, and a search that
  // has used half its sample budget finishes in equal steps of what is left (a conic that falls to the centre has
  // a local period that goes to nothing).
  const least = (t: number): number => (2 * samples < maxSamples ? tol : Math.max(tol, (t1 - t) / (maxSamples - samples)));
  for (let k = 0; k + 1 < bounds.length && !found() && samples <= maxSamples; k++) {
    const s0 = bounds[k]!;
    const s1 = bounds[k + 1]!;
    const mid = (s0 + s1) / 2;
    const pa = a.items[a.indexAt(mid)]!;
    const pb = b.items[b.indexAt(mid)]!;
    const span = s1 - s0;
    if (pa.orbit.period === null && pb.orbit.period === null) {
      // BOTH open: no period. By the dynamics, never coarser than perPeriod samples to the piece (what it had
      // before review 1, finding 9: two approaches of a pair of hyperbolas inside one sample of 8,100 s).
      const coarsest = span / perPeriod;
      for (let t = s0; t < s1 && !found() && samples <= maxSamples; ) {
        const h = localPeriod(sample(t)) / perPeriod;
        const finest = least(t);
        t += h > coarsest ? coarsest : h > finest ? h : finest;
      }
    } else {
      // A closed conic: the grid of the shorter period, each of its intervals walked through by the local step
      // where that is under half the grid's.
      const shortest = Math.min(pa.orbit.period ?? Infinity, pb.orbit.period ?? Infinity);
      const n = Math.max(2, Math.ceil((perPeriod * span) / shortest));
      const grid = span / n;
      for (let i = 0; i < n && !found(); i++) {
        let t = s0 + (span * i) / n;
        const end = i + 1 < n ? s0 + (span * (i + 1)) / n : s1;
        let h = localPeriod(sample(t)) / perPeriod;
        while (h < WALK_BELOW * grid && !found() && samples <= maxSamples) {
          const step = Math.max(h, least(t));
          // (No sample a sliver before the next one of the grid: the last stretch is at most one and a half steps.)
          if (t + 1.5 * step >= end) break;
          t += step;
          h = localPeriod(sample(t)) / perPeriod;
        }
      }
    }
  }
  if (!found()) {
    sample(t1);
    // The last sample interval has no sample after it, and needs none: the turning of the range rate inside it is
    // an approach (review 1, finding 9: two pairs whose third approach lay 20 and 37 s before the span's end). A
    // minimum AT the span's last instant is where the chains end, not an approach.
    if (!found() && before !== null && last !== null && !searched && rangeRate(before) < 0 && rangeRate(last) >= 0) push(before.t, last.t);
  }
  return out.slice(0, count);
}

/**
 * The 'targetApproach' markers of a set of approaches (the contract's pair marker: own position on the own
 * patch, the target's position and body, separation and relative speed).
 */
export function targetApproachMarkers(approaches: readonly ChainApproach[], otherVesselId: string): Marker[] {
  return approaches.map((c) => ({
    kind: 'targetApproach',
    ut: c.ut,
    bodyId: c.self.bodyId,
    r: v3.clone(c.self.r),
    value: c.distance,
    otherVesselId,
    otherBodyId: c.target.bodyId,
    otherR: v3.clone(c.target.r),
    relSpeed: c.relSpeed,
    onForecast: c.onForecast,
  }));
}
