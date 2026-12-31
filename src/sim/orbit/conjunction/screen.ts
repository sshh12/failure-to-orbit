/**
 * Conjunction screening of coasting trajectories (docs/ARCHITECTURE.md U8, U10): every approach of one
 * forecast chain to others below a threshold, over an interval of ticks, without stepping anything.
 *
 * Four filters, cheapest first, made to lose no approach:
 *   1. SHELL       two patches whose radial bands [rp, ra] are further apart than the threshold never meet.
 *   2. PATH        the minimum distance between the two conics (`conicMinima`): vessels come close only
 *                  where their curves do.
 *   3. TIME        at a crossing of the curves both vessels must be there at once. The passage times of
 *                  each are an arithmetic progression, so the revolutions on which they coincide are
 *                  found by modular arithmetic, a revolution at a time only where they do: a year of
 *                  low orbit against 10,000 objects is not 58 million propagations. Of a row of revolutions
 *                  on which they meet, the first and the closest are reported.
 *   4. REFINE      the closest approach in time around each coincidence, on the exact propagation.
 * An interval shorter than two revolutions, an open or near-radial conic, and two patches about different
 * bodies are sampled in time directly, an open path only while the other can reach it (the distance of two coasting vessels is convex between samples a
 * small fraction of a revolution apart, so the sampled minimum brackets the true one).
 */
import { conicPosition, conicRadius, conicVelocity, type ConicElements } from '../../../core/math/conic';
import { v3, type Vec3 } from '../../../core/math/vec3';
import type { BodySystem } from '../../bodies/bodySystem';
import { TICKS_PER_SECOND } from '../../../core/contracts/net';
import { nextRadiusCrossing, timeOfTrueAnomaly } from '../events';
import { propagateInto, type Orbit } from '../kepler';
import { chainStateAt, patchBand, rootPosition, rootVelocity, type ChainPatch, type ForecastChain } from './chain';
import { conicMinima } from './moid';

/** A closest approach below the screening threshold. */
export interface Approach {
  /** The tick nearest the closest approach, the distance (m) and the relative speed (m/s) there. */
  tick: number;
  distance: number;
  relSpeed: number;
}

/** One object a trajectory is screened against: its chain and the ticks between which it is solid (U2). */
export interface ScreenObject {
  id: string;
  radius: number;
  chain: ForecastChain;
  fromTick: number;
  toTick: number;
}

export interface ScreenHit extends Approach {
  id: string;
  /** The threshold the pair was screened with: `Ra + Rb + margin`, m. */
  threshold: number;
}

export interface ScreenCounters {
  objects: number;
  shellPassed: number;
  pathPassed: number;
  coincidences: number;
  refinements: number;
}

/** How much wider than the threshold the path filter lets a pair through (the foot is not the exact nearest point of an eccentric conic). */
const PATH_SAFETY = 2.5;
const GOLD = 0.6180339887498949;
const TWO_PI = 2 * Math.PI;

const ra = v3.zero();
const va = v3.zero();
const rb = v3.zero();
const vb = v3.zero();

function distanceAt(a: Orbit, b: Orbit, t: number): number {
  propagateInto(a, t, ra, va);
  propagateInto(b, t, rb, vb);
  return Math.hypot(ra.x - rb.x, ra.y - rb.y, ra.z - rb.z);
}

function relSpeedAt(a: Orbit, b: Orbit, t: number): number {
  propagateInto(a, t, ra, va);
  propagateInto(b, t, rb, vb);
  return Math.hypot(va.x - vb.x, va.y - vb.y, va.z - vb.z);
}

/** Minimum of `f` over [lo, hi] from a scan of `n` samples and a golden-section search about the lowest. */
function sampledMinimum(f: (t: number) => number, lo: number, hi: number, n: number): { t: number; value: number } {
  if (!(hi > lo)) return { t: lo, value: f(lo) };
  const step = (hi - lo) / n;
  let best = 0;
  let bestValue = Infinity;
  for (let i = 0; i <= n; i++) {
    const value = f(lo + i * step);
    if (value < bestValue) {
      bestValue = value;
      best = i;
    }
  }
  let x0 = lo + Math.max(0, best - 1) * step;
  let x3 = lo + Math.min(n, best + 1) * step;
  let x1 = x3 - GOLD * (x3 - x0);
  let x2 = x0 + GOLD * (x3 - x0);
  let f1 = f(x1);
  let f2 = f(x2);
  for (let it = 0; it < 60 && x3 - x0 > 1e-4; it++) {
    if (f1 < f2) {
      x3 = x2;
      x2 = x1;
      f2 = f1;
      x1 = x3 - GOLD * (x3 - x0);
      f1 = f(x1);
    } else {
      x0 = x1;
      x1 = x2;
      f1 = f2;
      x2 = x0 + GOLD * (x3 - x0);
      f2 = f(x2);
    }
  }
  const t = 0.5 * (x0 + x3);
  const value = f(t);
  return value < bestValue ? { t, value } : { t: lo + best * step, value: bestValue };
}

/** Every local minimum below `threshold` of `f` over [lo, hi], scanned with `step`. */
function sampledApproaches(f: (t: number) => number, lo: number, hi: number, step: number, threshold: number, push: (t: number, d: number) => void): void {
  const n = Math.max(2, Math.ceil((hi - lo) / step));
  const h = (hi - lo) / n;
  const d = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) d[i] = f(lo + i * h);
  for (let i = 0; i <= n; i++) {
    // A sample not above its neighbours brackets a minimum; at an end of the interval the missing
    // neighbour counts as higher, so a minimum inside the first or the last step is found too.
    const prev = i > 0 ? d[i - 1]! : Infinity;
    const next = i < n ? d[i + 1]! : Infinity;
    if (!(d[i]! < prev && d[i]! <= next)) continue;
    const m = sampledMinimum(f, lo + Math.max(0, i - 1) * h, lo + Math.min(n, i + 1) * h, 4);
    if (m.value < threshold) push(m.t, m.value);
  }
}

/** x reduced to (-m/2, m/2]. */
function centred(x: number, m: number): number {
  const y = x - m * Math.floor(x / m + 0.5);
  return y;
}

/** The step of a search in time, s, where a vessel is `r` from the body at `v`: a fortieth of r / v, a 250th of a revolution on a circle. */
const stepAt = (r: number, v: number): number => {
  const step = (0.025 * r) / v;
  return step > 0.25 ? step : 0.25;
};

/**
 * From `t` on (`way` 1) or back (-1), a step of the search beyond the first moment at which an open path is outside `radius`.
 * The time of the crossing itself comes from the elements, which have few digits left for a path that falls straight.
 */
function beyond(o: Orbit, radius: number, t: number, way: 1 | -1): number {
  for (;;) {
    propagateInto(o, t, ra, va);
    const r = v3.len(ra);
    t += way * stepAt(r, v3.len(va));
    if (!(r < radius)) return t;
  }
}

/**
 * The part of [t0, t1] an open path spends within `radius` of the body, null when there is none: it falls in
 * once and climbs out once, and the days before and after need no search.
 */
function timeWithin(o: Orbit, radius: number, t0: number, t1: number): { from: number; to: number } | null {
  if (o.conic.p / (1 + o.conic.e) > radius) return null;
  propagateInto(o, t0, ra, va);
  let from = t0;
  if (v3.len(ra) > radius) {
    if (v3.dot(ra, va) >= 0) return null;
    from = Math.max(t0, beyond(o, radius, nextRadiusCrossing(o, radius, -1, t0) ?? t0, -1));
  }
  if (from > t1) return null;
  const out = nextRadiusCrossing(o, radius, 1, from) ?? t1;
  return { from, to: out < t1 ? Math.min(t1, beyond(o, radius, out, 1)) : t1 };
}

/** How a path bends at true anomaly `nu`, where its velocity is `u` of size `speed`: toward the inside, 1/m. */
function bendAt(c: ConicElements, nu: number, u: Vec3, speed: number): Vec3 {
  const r = conicPosition(c, nu);
  const down = v3.scale(r, -c.mu / v3.len(r) ** 3);
  return v3.scale(v3.reject(down, v3.scale(u, 1 / speed)), 1 / (speed * speed));
}

/** The greatest distance of a closed orbit from its body, m. */
const apoapsisRadius = (o: Orbit): number => (1 + o.conic.e) / o.alpha;

/**
 * Closest approaches below `threshold` (m) of two orbits about ONE body between the times `t0` and `t1` (s),
 * appended to `out` (time order is not guaranteed; the caller sorts). `counters`, when given, counts the
 * work of the filters.
 */
export function orbitApproaches(a: Orbit, b: Orbit, t0: number, t1: number, threshold: number, out: Approach[], counters?: ScreenCounters): void {
  if (!(t1 >= t0)) return;
  const found: { t: number; d: number }[] = [];
  const push = (t: number, d: number): void => {
    found.push({ t, d });
  };
  const f = (t: number): number => distanceAt(a, b, t);
  const pa = a.period;
  const pb = b.period;
  const shortest = Math.min(pa ?? Infinity, pb ?? Infinity);
  const direct = pa === null || pb === null || a.nearRadial || b.nearRadial || t1 - t0 < 2 * shortest;
  // Two crossings of one pair are never closer in time than a good part of a revolution: what two searches
  // find within a twentieth of one is one approach, reported once with its smaller distance.
  const flush = (): void => {
    found.sort((p, q) => p.t - q.t);
    const merge = Number.isFinite(shortest) ? Math.max(1, shortest / 20) : 1;
    let i = 0;
    while (i < found.length) {
      let best = found[i]!;
      let j = i + 1;
      while (j < found.length && found[j]!.t - found[j - 1]!.t <= merge) {
        if (found[j]!.d < best.d) best = found[j]!;
        j++;
      }
      out.push({ tick: Math.round(best.t * TICKS_PER_SECOND), distance: best.d, relSpeed: relSpeedAt(a, b, best.t) });
      i = j;
    }
  };
  if (direct) {
    // A closed orbit meets an open path only while the path is within reach of its apoapsis.
    let from = t0;
    let to = t1;
    if ((pa === null) !== (pb === null)) {
      const within = pa === null ? timeWithin(a, apoapsisRadius(b) + threshold, t0, t1) : timeWithin(b, apoapsisRadius(a) + threshold, t0, t1);
      if (within === null) return;
      ({ from, to } = within);
    }
    if (counters) counters.pathPassed++;
    // Sampled at a step that follows the dynamics of the faster, lower vessel, so a pass through a periapsis is sampled as finely as
    // it is fast and a coast far out costs few samples, whatever the kind of conic.
    const ts: number[] = [];
    const ds: number[] = [];
    const longest = Math.max((to - from) / 8, 0.25);
    let t = from;
    for (let guard = 0; guard < 4_000_000; guard++) {
      ts.push(t);
      ds.push(f(t));
      if (t >= to) break;
      const r = Math.min(Math.hypot(ra.x, ra.y, ra.z), Math.hypot(rb.x, rb.y, rb.z));
      const v = Math.max(Math.hypot(va.x, va.y, va.z), Math.hypot(vb.x, vb.y, vb.z), 1e-9);
      const step = Math.min(stepAt(r, v), longest);
      // (No sliver is left for a last step of its own: across one the rounding of the distance can pass for a minimum.)
      t = to - t < 1.01 * step ? to : t + step;
    }
    const n = ts.length - 1;
    for (let i = 0; i <= n; i++) {
      // At an end of the interval the missing neighbour counts as higher: a minimum inside the first or the last step is found too.
      const prev = i > 0 ? ds[i - 1]! : Infinity;
      const next = i < n ? ds[i + 1]! : Infinity;
      if (!(ds[i]! < prev && ds[i]! <= next)) continue;
      const m = sampledMinimum(f, ts[Math.max(0, i - 1)]!, ts[Math.min(n, i + 1)]!, 4);
      if (m.value < threshold) push(m.t, m.value);
    }
    flush();
    return;
  }
  const minima = conicMinima(a.conic, b.conic);
  const pass = threshold * PATH_SAFETY + 1;
  let passed = false;
  for (const m of minima) {
    if (m.distance > pass) break;
    passed = true;
    const tA = timeOfTrueAnomaly(a, m.nuA, t0);
    const tB = timeOfTrueAnomaly(b, m.nuB, t0);
    if (tA === null || tB === null) continue;
    // Of two that come within `pass` of each other the one passes the crossing at most this long after the other. Paths that make a
    // small angle are near each other for a long way, until the angle or their bends part them, and the two meet anywhere on it. Where
    // nothing parts them half round the body, every lag counts: at the top of a long orbit a small way behind is a long time.
    const ua = conicVelocity(a.conic, m.nuA);
    const ub = conicVelocity(b.conic, m.nuB);
    const sa = v3.len(ua);
    const sb = v3.len(ub);
    const angle = v3.len(v3.cross(ua, ub)) / (sa * sb);
    const bends = v3.dist(bendAt(a.conic, m.nuA, ua, sa), bendAt(b.conic, m.nuB, ub, sb));
    const round = Math.PI * conicRadius(a.conic, m.nuA);
    const way = Math.min(pass / angle, (4 * pass) / (Math.sqrt(angle * angle + 2 * bends * pass) - angle), round);
    const near = Math.min(Math.max(pass * (1 / sa + 1 / sb), (way * v3.dist(ua, ub)) / (sa * sb)) + 0.05, 0.5 * pb);
    const w = way < round ? near : 0.5 * pb;
    const drift = centred(pa, pb);
    // The passages in the interval, and the one before and the one after it: two craft that move along together pass the crossing one
    // right after the other, and may meet long before or long after that.
    const last = Math.floor((t1 - tA) / pa) + 1;
    const closestOn = (rev: number): { t: number; value: number } => {
      if (counters) counters.refinements++;
      const tc = tA + rev * pa;
      const lo = Math.min(t1, Math.max(t0, tc - 0.5 * pa));
      const hi = Math.max(t0, Math.min(t1, tc + 0.5 * pa));
      const close = sampledMinimum(f, Math.min(hi, Math.max(lo, tc - 8 * near)), Math.max(lo, Math.min(hi, tc + 8 * near)), 16);
      // Within half a revolution of this crossing there may be others, and meetings there: they count too, but not for this one. (Two
      // that go opposite ways round one path pass each other twice, and only one of the two may be near enough.)
      let wide = close;
      if (hi > lo)
        sampledApproaches(f, lo, hi, (hi - lo) / 64, threshold, (t, value) => {
          push(t, value);
          if (value < wide.value) wide = { t, value };
        });
      return close.value < threshold ? close : wide;
    };
    let k = -1;
    while (k <= last) {
      const lag = centred(tA + k * pa - tB, pb);
      if (Math.abs(lag) <= w) {
        if (counters) counters.coincidences++;
        // The revolution of this episode on which the lag is smallest.
        let best = k;
        if (drift !== 0) {
          best = k + Math.round(-lag / drift);
          if (best < k) best = k;
          if (best > last) best = last;
        }
        let closest = closestOn(best);
        // (Of a passage outside the interval only a part is seen: the next one inside may be closer.)
        const inside = best < 0 ? 0 : best === last ? last - 1 : best;
        if (inside !== best && inside >= k && inside <= last) {
          const there = closestOn(inside);
          if (there.value < closest.value) {
            if (closest.value < threshold) push(closest.t, closest.value);
            closest = there;
            best = inside;
          }
        }
        if (closest.value < threshold) {
          push(closest.t, closest.value);
          // The lag shrinks from one revolution to the next until then, and the distance with it: halving finds the first below.
          let first = closest;
          for (let above = k - 1, below = best; below - above > 1; ) {
            const mid = (above + below) >> 1;
            const there = closestOn(mid);
            if (there.value < threshold) {
              below = mid;
              first = there;
            } else above = mid;
          }
          if (first !== closest) push(first.t, first.value);
        }
        if (drift === 0) break;
        // Past the end of the episode: the first revolution on which the lag has left the window.
        const toExit = drift > 0 ? (w - lag) / drift : (lag + w) / -drift;
        k = Math.max(best, k + Math.floor(toExit)) + 1;
      } else {
        if (drift === 0) break;
        // Revolutions until the lag enters the window, going the way it drifts round the circle of `pb`.
        const gap = drift > 0 ? ((-w - lag) % pb + pb) % pb : ((lag - w) % pb + pb) % pb;
        k += Math.max(1, Math.ceil(gap / Math.abs(drift) - 1e-9));
      }
    }
  }
  if (passed && counters) counters.pathPassed++;
  flush();
}

/**
 * Approaches below `threshold` between two chain patches over the ticks both are valid in, clipped to
 * [fromTick, toTick].
 */
function patchApproaches(system: BodySystem, a: ChainPatch, b: ChainPatch, fromTick: number, toTick: number, threshold: number, out: Approach[], counters?: ScreenCounters): void {
  const lo = Math.max(fromTick, a.fromTick, b.fromTick);
  const hi = Math.min(toTick, a.toTick, b.toTick);
  if (hi < lo) return;
  const t0 = lo / TICKS_PER_SECOND;
  const t1 = hi / TICKS_PER_SECOND;
  if (a.bodyId === b.bodyId) {
    const ba = patchBand(a);
    const bb = patchBand(b);
    if (ba.rp > bb.ra + threshold || bb.rp > ba.ra + threshold) return;
    if (counters) counters.shellPassed++;
    orbitApproaches(a.orbit, b.orbit, t0, t1, threshold, out, counters);
    return;
  }
  // Different spheres: the two are close only where one of them is at the edge of a sphere. Sample the
  // distance in the root frame over the overlap (it is short: the stretch near a crossing, or a whole
  // patch of the inner one), at a step that keeps the relative motion nearly straight.
  if (counters) counters.shellPassed++;
  const pos = (p: ChainPatch, t: number, into: Vec3, vel: Vec3): Vec3 => {
    propagateInto(p.orbit, t, into, vel);
    return rootPosition(system, p.bodyId, into, t * TICKS_PER_SECOND);
  };
  const g = (t: number): number => {
    const x = pos(a, t, ra, va);
    const y = pos(b, t, rb, vb);
    return Math.hypot(x.x - y.x, x.y - y.y, x.z - y.z);
  };
  const shortest = Math.min(a.orbit.period ?? Infinity, b.orbit.period ?? Infinity);
  const step = Math.max(Math.min(Number.isFinite(shortest) ? shortest / 240 : 60, (t1 - t0) / 64), 1);
  sampledApproaches(g, t0, t1, step, threshold, (t, d) => {
    const tick = Math.round(t * TICKS_PER_SECOND);
    propagateInto(a.orbit, t, ra, va);
    propagateInto(b.orbit, t, rb, vb);
    const wa = rootVelocity(system, a.bodyId, va, tick);
    const wb = rootVelocity(system, b.bodyId, vb, tick);
    out.push({ tick, distance: d, relSpeed: Math.hypot(wa.x - wb.x, wa.y - wb.y, wa.z - wb.z) });
  });
}

/**
 * Screen one chain against a set of objects over [fromTick, toTick] (ARCHITECTURE U10). A pair is reported
 * when it comes within `mover.radius + object.radius + margin`. Each object is screened only inside its own
 * solid interval and only as far as both chains are computed: `computedTo` is the last tick the answer
 * covers (the caller extends the chains first; where a chain could not reach `toTick` the screening says so
 * instead of guessing). Hits are in tick order.
 */
export function screenChain(
  system: BodySystem,
  mover: { chain: ForecastChain; radius: number },
  objects: Iterable<ScreenObject>,
  fromTick: number,
  toTick: number,
  margin: number,
  counters?: ScreenCounters,
): { hits: ScreenHit[]; computedTo: number } {
  const hits: ScreenHit[] = [];
  const scratch: Approach[] = [];
  let computedTo = Math.min(toTick, mover.chain.endTick);
  const from = Math.max(fromTick, mover.chain.headTick);
  for (const object of objects) {
    if (counters) counters.objects++;
    const lo = Math.max(from, object.fromTick, object.chain.headTick);
    const solidTo = Math.min(toTick, object.toTick);
    if (solidTo < lo) continue;
    // The object's chain ends before its solid interval does: the answer stops there.
    if (object.chain.endTick < solidTo) computedTo = Math.min(computedTo, object.chain.endTick);
    const hi = Math.min(solidTo, object.chain.endTick, mover.chain.endTick);
    if (hi < lo) continue;
    const threshold = mover.radius + object.radius + margin;
    scratch.length = 0;
    for (const pa of mover.chain.patches) {
      if (pa.toTick < lo || pa.fromTick > hi) continue;
      for (const pb of object.chain.patches) {
        if (pb.toTick < lo || pb.fromTick > hi) continue;
        patchApproaches(system, pa, pb, lo, hi, threshold, scratch, counters);
      }
    }
    for (const s of scratch) hits.push({ id: object.id, tick: Math.min(hi, Math.max(lo, s.tick)), distance: s.distance, relSpeed: s.relSpeed, threshold });
  }
  hits.sort((p, q) => p.tick - q.tick || (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
  return { hits, computedTo };
}

/** Distance between two chains at one tick in the root frame, m; null when either is not computed there. */
export function chainDistanceAt(system: BodySystem, a: ForecastChain, b: ForecastChain, tick: number): { distance: number; closingSpeed: number } | null {
  const sa = chainStateAt(a, tick);
  const sb = chainStateAt(b, tick);
  if (!sa || !sb) return null;
  const pa = rootPosition(system, sa.bodyId, sa.r, tick);
  const pb = rootPosition(system, sb.bodyId, sb.r, tick);
  const wa = rootVelocity(system, sa.bodyId, sa.v, tick);
  const wb = rootVelocity(system, sb.bodyId, sb.v, tick);
  const dx = pb.x - pa.x;
  const dy = pb.y - pa.y;
  const dz = pb.z - pa.z;
  const distance = Math.hypot(dx, dy, dz);
  // Closing speed: the rate at which the distance shrinks (negative = opening).
  const closingSpeed = distance > 0 ? -((wb.x - wa.x) * dx + (wb.y - wa.y) * dy + (wb.z - wa.z) * dz) / distance : 0;
  return { distance, closingSpeed };
}

/**
 * The in-phase tick of ARCHITECTURE U8: the first tick at or after `fromTick` at which the chaser's coast
 * puts the target `phase` radians AHEAD of it (measured in the chaser's orbital plane, in its direction of
 * motion), searched up to `toTick`. Both chains must be about one body over the search; null when no such
 * tick is found.
 */
export function inPhaseTick(chaser: ForecastChain, target: ForecastChain, phase: number, fromTick: number, toTick: number): number | null {
  const angle = (tick: number): number | null => {
    const c = chainStateAt(chaser, tick);
    const t = chainStateAt(target, tick);
    if (!c || !t || c.bodyId !== t.bodyId) return null;
    const h = v3.cross(c.r, c.v);
    const hn = v3.len(h);
    if (hn === 0) return null;
    const w = v3.scale(h, 1 / hn);
    const u = v3.normalize(c.r);
    const q = v3.cross(w, u);
    const along = Math.atan2(v3.dot(t.r, q), v3.dot(t.r, u));
    return centred(along - phase, TWO_PI);
  };
  const first = chainStateAt(chaser, fromTick);
  if (!first || !first.patch) return null;
  const period = Math.min(first.patch.orbit.period ?? Infinity, chainStateAt(target, fromTick)?.patch?.orbit.period ?? Infinity);
  if (!Number.isFinite(period)) return null;
  const stepTicks = Math.max(1, Math.round((period / 90) * TICKS_PER_SECOND));
  let prevTick = fromTick;
  let prev = angle(prevTick);
  if (prev === null) return null;
  if (Math.abs(prev) < 1e-9) return fromTick;
  for (let tick = fromTick + stepTicks; tick <= toTick; tick += stepTicks) {
    const here = angle(tick);
    if (here === null) return null;
    // A crossing of zero (not the wrap at pi): the two samples differ in sign and lie close together.
    if (prev !== null && Math.sign(here) !== Math.sign(prev) && Math.abs(here - prev) < Math.PI) {
      let lo = prevTick;
      let hi = tick;
      let flo = prev;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        const fm = angle(mid);
        if (fm === null) return null;
        if (Math.sign(fm) === Math.sign(flo)) {
          lo = mid;
          flo = fm;
        } else hi = mid;
      }
      return hi;
    }
    prevTick = tick;
    prev = here;
  }
  return null;
}
