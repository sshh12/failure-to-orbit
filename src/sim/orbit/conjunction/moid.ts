/**
 * The minimum distance between two conics about one body (the "orbit path" filter of a conjunction
 * screening; docs/ARCHITECTURE.md U10): every local minimum of the distance between the two CURVES, whatever
 * the vessels' phases. Two vessels can only come closer than a threshold where their conics do.
 *
 * Method. The distance from a point of A to the conic B is taken at the foot found by projecting the point
 * into B's plane and two Gauss-Newton steps along B. That function of A's true anomaly is scanned, and every
 * local minimum of the scan is refined by a golden-section search. The scan resolves basins wider than its
 * step; the basin of a crossing is as wide as the orbit (the function is V-shaped across a node line), so a
 * step of a few degrees finds every crossing of two orbits whose planes differ, and the single broad minimum
 * of two nearly equal orbits.
 */
import type { ConicElements } from '../../../core/math/conic';

export interface ConicMinimum {
  /** True anomalies of the two closest points, rad. */
  nuA: number;
  nuB: number;
  /** Their distance, m. */
  distance: number;
}

const GOLD = 0.6180339887498949;

/** Largest true anomaly used on an open conic: a little inside the asymptote. */
function anomalyLimit(c: ConicElements): number {
  if (c.period !== null) return Math.PI;
  return Math.acos(Math.max(-1, -1 / Math.max(c.e, 1))) * 0.999;
}

/** Scratch of `footDistance`: the anomaly on B of the last call. */
let footNu = 0;

/** Distance from the point of A at `nuA` to the conic B (see the module comment); `footNu` holds the foot's anomaly. */
function footDistance(a: ConicElements, b: ConicElements, bLimit: number, nuA: number): number {
  const ra = a.p / (1 + a.e * Math.cos(nuA));
  const ca = Math.cos(nuA) * ra;
  const sa = Math.sin(nuA) * ra;
  const x = ca * a.P.x + sa * a.Q.x;
  const y = ca * a.P.y + sa * a.Q.y;
  const z = ca * a.P.z + sa * a.Q.z;
  // Anomaly of the projection into B's plane.
  let nu = Math.atan2(x * b.Q.x + y * b.Q.y + z * b.Q.z, x * b.P.x + y * b.P.y + z * b.P.z);
  let d2 = 0;
  for (let i = 0; i < 3; i++) {
    if (nu > bLimit) nu = bLimit;
    else if (nu < -bLimit) nu = -bLimit;
    const cn = Math.cos(nu);
    const sn = Math.sin(nu);
    const den = 1 + b.e * cn;
    const rb = b.p / den;
    const drb = (b.p * b.e * sn) / (den * den);
    // Position on B and its derivative by the anomaly.
    const px = rb * (cn * b.P.x + sn * b.Q.x);
    const py = rb * (cn * b.P.y + sn * b.Q.y);
    const pz = rb * (cn * b.P.z + sn * b.Q.z);
    const tx = drb * (cn * b.P.x + sn * b.Q.x) + rb * (-sn * b.P.x + cn * b.Q.x);
    const ty = drb * (cn * b.P.y + sn * b.Q.y) + rb * (-sn * b.P.y + cn * b.Q.y);
    const tz = drb * (cn * b.P.z + sn * b.Q.z) + rb * (-sn * b.P.z + cn * b.Q.z);
    const ex = px - x;
    const ey = py - y;
    const ez = pz - z;
    d2 = ex * ex + ey * ey + ez * ez;
    if (i === 2) break;
    const tt = tx * tx + ty * ty + tz * tz;
    if (tt === 0) break;
    const step = -(ex * tx + ey * ty + ez * tz) / tt;
    if (Math.abs(step) < 1e-13) break;
    nu += step;
  }
  footNu = nu;
  return Math.sqrt(d2);
}

/**
 * Every local minimum of the distance between conic `a` and conic `b` (both about one body, in one frame),
 * nearest first. `samples` is the number of scan steps over A's anomaly (default 72: 5 degrees on a closed
 * orbit). A radial conic (p = 0) has no anomaly to scan and gives no minimum: the caller samples in time.
 */
export function conicMinima(a: ConicElements, b: ConicElements, samples = 72): ConicMinimum[] {
  if (!(a.p > 0) || !(b.p > 0)) return [];
  const aLimit = anomalyLimit(a);
  const bLimit = anomalyLimit(b);
  const closed = a.period !== null;
  const lo = -aLimit;
  const span = 2 * aLimit;
  const n = Math.max(8, samples | 0);
  const step = span / (closed ? n : n - 1);
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) d[i] = footDistance(a, b, bLimit, lo + i * step);
  const out: ConicMinimum[] = [];
  // Two equal curves give a flat scan with no strict minimum: the lowest sample stands for it.
  let lowest = 0;
  let strict = false;
  for (let i = 0; i < n; i++) {
    if (d[i]! < d[lowest]!) lowest = i;
    const prev = closed ? d[(i + n - 1) % n]! : i > 0 ? d[i - 1]! : Infinity;
    if (d[i]! < prev) strict = true;
  }
  for (let i = 0; i < n; i++) {
    const prev = closed ? d[(i + n - 1) % n]! : i > 0 ? d[i - 1]! : Infinity;
    const next = closed ? d[(i + 1) % n]! : i < n - 1 ? d[i + 1]! : Infinity;
    const here = d[i]!;
    // A plateau counts once: strictly below the previous sample, not above the next.
    if (strict ? !(here < prev && here <= next) : i !== lowest) continue;
    let x0 = lo + (i - 1) * step;
    let x3 = lo + (i + 1) * step;
    if (!closed) {
      if (x0 < lo) x0 = lo;
      if (x3 > lo + span) x3 = lo + span;
    }
    let x1 = x3 - GOLD * (x3 - x0);
    let x2 = x0 + GOLD * (x3 - x0);
    let f1 = footDistance(a, b, bLimit, x1);
    let f2 = footDistance(a, b, bLimit, x2);
    for (let it = 0; it < 48 && x3 - x0 > 1e-10; it++) {
      if (f1 < f2) {
        x3 = x2;
        x2 = x1;
        f2 = f1;
        x1 = x3 - GOLD * (x3 - x0);
        f1 = footDistance(a, b, bLimit, x1);
      } else {
        x0 = x1;
        x1 = x2;
        f1 = f2;
        x2 = x0 + GOLD * (x3 - x0);
        f2 = footDistance(a, b, bLimit, x2);
      }
    }
    const nuA = 0.5 * (x0 + x3);
    const distance = footDistance(a, b, bLimit, nuA);
    out.push({ nuA, nuB: footNu, distance });
  }
  out.sort((p, q) => p.distance - q.distance);
  return out;
}

/** The radii a conic takes over the true anomalies [nu - half, nu + half], m (`half` under a quarter turn). An open conic has no point beyond its asymptotes: infinitely far there. */
function radialRange(c: ConicElements, nu: number, half: number): { lo: number; hi: number } {
  const at = (x: number): number => {
    const k = 1 + c.e * Math.cos(x);
    return k > 0 ? c.p / k : Infinity;
  };
  let lo = Math.min(at(nu - half), at(nu), at(nu + half));
  let hi = Math.max(at(nu - half), at(nu), at(nu + half));
  // The periapsis (nu = 0) or the apoapsis (nu = pi) inside the arc is the extreme.
  const turn = 2 * Math.PI;
  const fromPeri = Math.abs(nu - turn * Math.round(nu / turn));
  if (fromPeri <= half) lo = c.p / (1 + c.e);
  if (Math.PI - fromPeri <= half) hi = c.e < 1 ? c.p / (1 - c.e) : Infinity;
  return { lo, hi };
}

/** The widest arc about a node, as a sine, for which `conicsApart` decides: beyond it the planes are too near each other and the minima are searched. */
const APART_MAX_SINE = 0.5;

/**
 * A CERTAIN "NO" for the path filter, without a search (review 1, finding 11): true when two conics
 * about one body are nowhere within `d` of each other, whatever the phases. Never true for a pair that does
 * come that close; false means "not decided here" (search the minima).
 *
 * Two points within `d` of each other are each within `d` of the OTHER orbit's plane. A point of A at the
 * in-plane angle theta from the line of nodes is `r sin(theta) sin(I)` from B's plane (I: the angle between
 * the planes), so it lies within `asin(d / (rp sin I))` of a node, and so does the point of B, about the same
 * node. Their radii then differ by `d` at most. When the radii A takes over its arc about a node and the
 * radii B takes over its arc there are further apart than `d`, at both nodes, the conics are apart.
 */
export function conicsApart(a: ConicElements, b: ConicElements, d: number): boolean {
  if (!(d >= 0)) return false;
  // The line of nodes: W_a x W_b, whose length is sin(I).
  const nx = a.W.y * b.W.z - a.W.z * b.W.y;
  const ny = a.W.z * b.W.x - a.W.x * b.W.z;
  const nz = a.W.x * b.W.y - a.W.y * b.W.x;
  const sinI = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(sinI > 0)) return false;
  const sa = d / ((a.p / (1 + a.e)) * sinI);
  const sb = d / ((b.p / (1 + b.e)) * sinI);
  if (!(sa <= APART_MAX_SINE) || !(sb <= APART_MAX_SINE)) return false;
  const ha = Math.asin(sa);
  const hb = Math.asin(sb);
  const ux = nx / sinI;
  const uy = ny / sinI;
  const uz = nz / sinI;
  // The anomaly of the ascending node direction on each conic; the other node is half a turn on.
  const nuA = Math.atan2(ux * a.Q.x + uy * a.Q.y + uz * a.Q.z, ux * a.P.x + uy * a.P.y + uz * a.P.z);
  const nuB = Math.atan2(ux * b.Q.x + uy * b.Q.y + uz * b.Q.z, ux * b.P.x + uy * b.P.y + uz * b.P.z);
  for (const turn of [0, Math.PI]) {
    const ra = radialRange(a, nuA + turn, ha);
    const rb = radialRange(b, nuB + turn, hb);
    if (!(ra.lo > rb.hi + d || rb.lo > ra.hi + d)) return false;
  }
  return true;
}
