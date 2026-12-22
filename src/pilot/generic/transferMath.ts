/**
 * The arithmetic of the generic transfer pilot (src/pilot/generic/transfer.ts), from what a player sees: the
 * bodies' states and orbits in the snapshot. Patched conics between two bodies about one parent; Hohmann
 * transfers between the mean orbits; Lambert arcs between the bodies' positions propagated on their osculating
 * conics; the hyperbolic ejection from a parking orbit toward an asymptote in space. The pilot imports src/core
 * only, so this is its own copy of these formulas, not the planner of src/sim/nav (the
 * universal-variable Lambert below is the same method as src/sim/orbit/lambert.ts, with a bisection in place of
 * Brent's method; tests/unit/solar-system/transferMath.test.ts holds the two together).
 */
import type { BodySnapshot } from '@/core/contracts/sim';
import { conicFromState, conicPosition, conicRadiusCrossing, conicVelocity, timeSincePeriapsis, type ConicElements } from '@/core/math/conic';
import { v3, type Vec3 } from '@/core/math/vec3';

const TWO_PI = 2 * Math.PI;
export const wrap2pi = (x: number): number => ((x % TWO_PI) + TWO_PI) % TWO_PI;

/** Position and velocity of `body` relative to `parent` (both from the snapshot, ROOT axes). */
export function relativeTo(body: BodySnapshot, parent: BodySnapshot): { r: Vec3; v: Vec3 } {
  return { r: v3.sub(body.rRoot, parent.rRoot), v: v3.sub(body.vRoot, parent.vRoot) };
}

/** Mean motion (rad/s) and mean orbit radius of a body about its parent, from its orbit in the snapshot (or its state). */
export function meanOrbit(body: BodySnapshot, parent: BodySnapshot, muParent: number): { n: number; a: number } {
  const c = body.orbit;
  if (c && c.e < 1 && c.a > 0) return { n: Math.sqrt(muParent / (c.a * c.a * c.a)), a: c.a };
  const s = relativeTo(body, parent);
  const r = v3.len(s.r);
  return { n: Math.sqrt(muParent / (r * r * r)), a: r };
}

/** Phase angle of `to` ahead of `from` about their common parent, in `from`'s orbit plane, rad (-pi, pi]. */
export function phaseAngle(from: BodySnapshot, to: BodySnapshot, parent: BodySnapshot): number {
  const a = relativeTo(from, parent);
  const b = relativeTo(to, parent).r;
  const n = v3.normalize(v3.cross(a.r, a.v));
  const bp = v3.reject(b, n);
  return Math.atan2(v3.dot(v3.cross(a.r, bp), n), v3.dot(a.r, bp));
}

/** Hohmann transfer between circular orbits r1 -> r2 about mu: time of flight, the phase the target must lead by, the excess speeds. */
export function hohmann(mu: number, r1: number, r2: number): { tof: number; phase: number; vInfDepart: number; vInfArrive: number } {
  const a = (r1 + r2) / 2;
  const tof = Math.PI * Math.sqrt((a * a * a) / mu);
  const n2 = Math.sqrt(mu / (r2 * r2 * r2));
  return {
    tof,
    phase: Math.PI - n2 * tof,
    // signed: positive = faster than the departure body (an outward transfer)
    vInfDepart: Math.sqrt(mu / r1) * (Math.sqrt(r2 / a) - 1),
    vInfArrive: Math.sqrt(mu / r2) * (1 - Math.sqrt(r1 / a)),
  };
}

/** Synodic period of two circular orbits about mu of radius r1 and r2, s (Infinity for equal radii). */
export function synodic(mu: number, r1: number, r2: number): number {
  const d = Math.abs(Math.sqrt(mu / (r1 * r1 * r1)) - Math.sqrt(mu / (r2 * r2 * r2)));
  return d > 0 ? TWO_PI / d : Infinity;
}

/** Speed change at radius r (circular orbit) to leave on a hyperbola of excess speed vinf. */
export const ejectionDeltaV = (mu: number, r: number, vinf: number): number => Math.sqrt(vinf * vinf + (2 * mu) / r) - Math.sqrt(mu / r);

/**
 * Direction of the ejection burn in a circular parking orbit of normal `h` (unit) for an outgoing asymptote
 * along `asymptote` (projected into the orbit plane): the periapsis of the hyperbola lies the true anomaly of
 * the asymptote, acos(-1/e), behind it, against the direction of motion.
 */
export function ejectionPoint(mu: number, r: number, vinf: number, asymptote: Vec3, h: Vec3): Vec3 {
  const e = 1 + (r * vinf * vinf) / mu;
  const nuInf = Math.acos(-1 / e);
  const a = v3.normalize(v3.reject(asymptote, h));
  // rotate a about h by -nuInf
  const b = v3.cross(h, a);
  return v3.add(v3.scale(a, Math.cos(nuInf)), v3.scale(b, -Math.sin(nuInf)));
}

/** Seconds until a circular orbit (position r, velocity v about mu) reaches the direction `dir` (in its plane). */
export function timeToDirection(mu: number, r: Vec3, v: Vec3, dir: Vec3): number {
  const h = v3.normalize(v3.cross(r, v));
  const rm = v3.len(r);
  const n = Math.sqrt(mu / (rm * rm * rm));
  const d = v3.normalize(v3.reject(dir, h));
  const ang = Math.atan2(v3.dot(v3.cross(r, d), h), v3.dot(r, d));
  return wrap2pi(ang) / n;
}

/**
 * Speed change at periapsis rp of a hyperbola of semi-major axis aHyp (< 0) about mu to stay in the bound ellipse
 * of periapsis rp and apoapsis ra (the capture burn, retrograde).
 */
export function captureDeltaV(mu: number, aHyp: number, rp: number, ra: number): number {
  const vHyp = Math.sqrt(mu * (2 / rp - 1 / aHyp));
  const vEll = Math.sqrt(mu * (2 / rp - 2 / (rp + ra)));
  return vHyp - vEll;
}

/** The same capture from the excess speed vinf of the arrival hyperbola. */
export const captureDeltaVFromExcess = (mu: number, vinf: number, rp: number, ra: number): number =>
  Math.sqrt(vinf * vinf + (2 * mu) / rp) - Math.sqrt(mu * (2 / rp - 2 / (rp + ra)));

// ------------------------------------------------------------------------------------- propagation

/**
 * State on a closed conic at time t (the conic's own frame: its parent's inertial axes): Kepler's equation by
 * Newton's method from the mean anomaly. For a body's orbit in the snapshot this is where the body will be
 * on its osculating orbit, which is what a player's map shows.
 */
export function stateOnConic(c: ConicElements, t: number): { r: Vec3; v: Vec3 } {
  if (c.period === null || !(c.e < 1)) throw new Error('stateOnConic: the conic is not closed');
  const M = wrap2pi((TWO_PI * (t - c.tPeriapsis)) / c.period);
  let E = c.e < 0.8 ? M : Math.PI;
  for (let i = 0; i < 50; i++) {
    const f = E - c.e * Math.sin(E) - M;
    const d = f / (1 - c.e * Math.cos(E));
    E -= d;
    if (Math.abs(d) < 1e-14) break;
  }
  const nu = 2 * Math.atan2(Math.sqrt(1 + c.e) * Math.sin(E / 2), Math.sqrt(1 - c.e) * Math.cos(E / 2));
  return { r: conicPosition(c, nu), v: conicVelocity(c, nu) };
}

/** Position on a conic of either kind at time t: Kepler's equation for an ellipse, the hyperbolic one (e sinh H - H = M) for a hyperbola. */
export function positionOnConic(c: ConicElements, t: number): Vec3 {
  if (c.e < 1 && c.period !== null) return stateOnConic(c, t).r;
  const a = -c.a;
  if (!(c.e > 1) || !(a > 0) || !Number.isFinite(a)) throw new Error('positionOnConic: neither a closed conic nor a hyperbola');
  const M = Math.sqrt(c.mu / (a * a * a)) * (t - c.tPeriapsis);
  let H = Math.asinh(M / c.e);
  for (let i = 0; i < 60; i++) {
    const d = (c.e * Math.sinh(H) - H - M) / (c.e * Math.cosh(H) - 1);
    H -= d;
    if (Math.abs(d) < 1e-13 * Math.max(1, Math.abs(H))) break;
  }
  return conicPosition(c, 2 * Math.atan(Math.sqrt((c.e + 1) / (c.e - 1)) * Math.tanh(H / 2)));
}

/**
 * Closest approach between a conic (a patch about a planet, from t0 to t1) and a moon of that planet on its
 * osculating orbit: the least distance over 256 samples, refined by golden-section search in the samples on
 * either side. What a player reads off the map when the moon is not the target yet.
 */
export function closestToMoon(c: ConicElements, t0: number, t1: number, moon: BodySnapshot, planet: BodySnapshot): { ut: number; distance: number } {
  const dist = (t: number): number => v3.len(v3.sub(positionOnConic(c, t), bodyStateAt(moon, planet, t).r));
  const n = 256;
  let bi = 0;
  let bd = Infinity;
  for (let i = 0; i <= n; i++) {
    const d = dist(t0 + ((t1 - t0) * i) / n);
    if (d < bd) {
      bd = d;
      bi = i;
    }
  }
  let a = t0 + ((t1 - t0) * Math.max(0, bi - 1)) / n;
  let b = t0 + ((t1 - t0) * Math.min(n, bi + 1)) / n;
  const g = (Math.sqrt(5) - 1) / 2;
  let x1 = b - g * (b - a);
  let x2 = a + g * (b - a);
  let f1 = dist(x1);
  let f2 = dist(x2);
  for (let i = 0; i < 60 && b - a > 0.5; i++) {
    if (f1 < f2) {
      b = x2;
      x2 = x1;
      f2 = f1;
      x1 = b - g * (b - a);
      f1 = dist(x1);
    } else {
      a = x1;
      x1 = x2;
      f1 = f2;
      x2 = a + g * (b - a);
      f2 = dist(x2);
    }
  }
  const t = f1 < f2 ? x1 : x2;
  const d = Math.min(f1, f2);
  return d < bd ? { ut: t, distance: d } : { ut: t0 + ((t1 - t0) * bi) / n, distance: bd };
}

/** Where a body will be relative to its parent at time t: on its osculating conic, else (no closed conic) where it is now. */
export function bodyStateAt(body: BodySnapshot, parent: BodySnapshot, t: number): { r: Vec3; v: Vec3 } {
  const c = body.orbit;
  if (c && c.period !== null && c.e < 1) return stateOnConic(c, t);
  return relativeTo(body, parent);
}

// ----------------------------------------------------------------------------------------- Lambert

function stumpff(z: number): { c2: number; c3: number } {
  // 1 - cos s = 2 sin^2(s/2) and cosh s - 1 = 2 sinh^2(s/2): no cancellation near s = 2 pi (the upper bracket)
  if (z > 1e-6) {
    const s = Math.sqrt(z);
    const h = Math.sin(s / 2);
    return { c2: (2 * h * h) / z, c3: (s - Math.sin(s)) / (s * s * s) };
  }
  if (z < -1e-6) {
    const s = Math.sqrt(-z);
    const h = Math.sinh(s / 2);
    return { c2: (2 * h * h) / -z, c3: (Math.sinh(s) - s) / (s * s * s) };
  }
  return { c2: 0.5 - z / 24 + (z * z) / 720, c3: 1 / 6 - z / 120 + (z * z) / 5040 };
}

/**
 * Lambert's problem by universal variables (Bate, Mueller and White 5.3): the conic about mu from r1 to r2 in
 * time tof, zero revolutions, prograde about `refNormal`. Null where the plane is undefined (transfer angle
 * within 1e-8 rad of 0 or pi) or no solution exists.
 */
export function lambert(mu: number, r1: Vec3, r2: Vec3, tof: number, refNormal: Vec3): { v1: Vec3; v2: Vec3 } | null {
  const r1n = v3.len(r1);
  const r2n = v3.len(r2);
  if (!(mu > 0) || !(tof > 0) || !(r1n > 0) || !(r2n > 0)) return null;
  const cosd = Math.max(-1, Math.min(1, v3.dot(r1, r2) / (r1n * r2n)));
  let dnu = Math.acos(cosd);
  if (v3.dot(v3.cross(r1, r2), refNormal) < 0) dnu = TWO_PI - dnu;
  if (Math.abs(Math.sin(dnu)) < 1e-8) return null;
  const A = Math.sin(dnu) * Math.sqrt((r1n * r2n) / (1 - Math.cos(dnu)));
  const sqrtMu = Math.sqrt(mu);
  const yOf = (z: number): number => {
    const { c2, c3 } = stumpff(z);
    return r1n + r2n + (A * (z * c3 - 1)) / Math.sqrt(c2);
  };
  const F = (z: number): number => {
    const { c2, c3 } = stumpff(z);
    const y = r1n + r2n + (A * (z * c3 - 1)) / Math.sqrt(c2);
    if (y < 0) return -sqrtMu * tof - 1;
    const x = Math.sqrt(y / c2);
    return x * x * x * c3 + A * Math.sqrt(y) - sqrtMu * tof;
  };
  let hi = TWO_PI * TWO_PI * (1 - 1e-9);
  let lo = -4 * Math.PI * Math.PI;
  if (A > 0 && yOf(lo) < 0) {
    let a = lo;
    let b = hi;
    for (let i = 0; i < 200 && b - a > 1e-12; i++) {
      const m = 0.5 * (a + b);
      if (yOf(m) < 0) a = m;
      else b = m;
    }
    lo = b;
  }
  for (let k = 0; F(lo) > 0 && k < 60; k++) lo -= 4 * Math.PI * Math.PI * 2 ** k;
  if (!(F(lo) <= 0) || !(F(hi) >= 0)) return null;
  for (let i = 0; i < 200; i++) {
    const m = 0.5 * (lo + hi);
    if (F(m) < 0) lo = m;
    else hi = m;
    if (hi - lo <= 1e-13 * Math.max(1, Math.abs(m))) break;
  }
  const z = 0.5 * (lo + hi);
  const y = yOf(z);
  if (!(y > 0)) return null;
  const f = 1 - y / r1n;
  const g = A * Math.sqrt(y / mu);
  const gdot = 1 - y / r2n;
  const v1 = v3.scale(v3.sub(r2, v3.scale(r1, f)), 1 / g);
  const v2 = v3.scale(v3.sub(v3.scale(r2, gdot), r1), 1 / g);
  return v3.isFinite(v1) && v3.isFinite(v2) ? { v1, v2 } : null;
}

// ------------------------------------------------------------------------------------------ ejection

/** A burn on a circular parking orbit: seconds from the orbit's present state, and the delta-v in the node frame. */
export interface EjectionBurn {
  dt: number;
  prograde: number;
  normal: number;
  radial: number;
  /** The burn's size, m/s. */
  deltaV: number;
  /** Plane change from the parking orbit to the departure hyperbola, rad. */
  planeChange: number;
}

/**
 * The impulsive burn on a closed parking orbit (state r, v about mu, now; circular or elliptical) that leaves on a
 * hyperbola whose outgoing asymptote is the excess velocity `vinf` (a vector): the burn point is a periapsis of the
 * hyperbola, so it lies at the asymptote's true anomaly acos(-1/e) before the asymptote; on the orbit that is
 * where u . s = -1/e(r(u)), found by scanning the orbit's true anomaly (two points per revolution when the asymptote
 * is within reach of the plane). Of those, the one with the smaller delta-v (on an ellipse the burn wants the
 * perigee), at the revolution whose burn falls nearest `nearDt` seconds from now. Null when no point of the orbit
 * reaches the asymptote, or the orbit is not closed.
 */
export function ejectionBurn(mu: number, r: Vec3, v: Vec3, vinf: Vec3, nearDt: number): EjectionBurn | null {
  const vinfM = v3.len(vinf);
  if (!(vinfM > 0)) return null;
  const s = v3.scale(vinf, 1 / vinfM);
  const c = conicFromState(mu, r, v, 0);
  if (c.period === null) return null;
  const period = c.period;
  const pointAt = (nu: number): { u: Vec3; rr: number } => ({ u: v3.add(v3.scale(c.P, Math.cos(nu)), v3.scale(c.Q, Math.sin(nu))), rr: c.p / (1 + c.e * Math.cos(nu)) });
  const f = (nu: number): number => {
    const { u, rr } = pointAt(nu);
    return v3.dot(u, s) + 1 / (1 + (rr * vinfM * vinfM) / mu);
  };
  const N = 720;
  let best: EjectionBurn | null = null;
  for (let i = 0; i < N; i++) {
    let a = (2 * Math.PI * i) / N;
    let b = (2 * Math.PI * (i + 1)) / N;
    let fa = f(a);
    if (Math.sign(fa) === Math.sign(f(b))) continue;
    for (let k = 0; k < 60; k++) {
      const m = 0.5 * (a + b);
      const fm = f(m);
      if (Math.sign(fm) === Math.sign(fa)) {
        a = m;
        fa = fm;
      } else b = m;
    }
    const nu = 0.5 * (a + b);
    const { u, rr } = pointAt(nu);
    const h = v3.normalize(v3.cross(u, s));
    const vp = Math.sqrt(vinfM * vinfM + (2 * mu) / rr);
    const vOrb = conicVelocity(c, nu);
    const dvVec = v3.sub(v3.scale(v3.cross(h, u), vp), vOrb);
    const dv = v3.len(dvVec);
    if (best && dv >= best.deltaV) continue;
    const pro = v3.normalize(vOrb);
    const nrm = v3.normalize(v3.cross(u, vOrb));
    const rad = v3.cross(pro, nrm);
    const tNu = c.tPeriapsis + timeSincePeriapsis(c, nu > Math.PI ? nu - 2 * Math.PI : nu);
    const base = ((tNu % period) + period) % period;
    const k = Math.round((nearDt - base) / period);
    best = { dt: base + Math.max(0, k) * period, prograde: v3.dot(dvVec, pro), normal: v3.dot(dvVec, nrm), radial: v3.dot(dvVec, rad), deltaV: dv, planeChange: Math.acos(Math.max(-1, Math.min(1, v3.dot(h, c.W)))) };
  }
  return best;
}

/** The state just after an impulsive burn on a closed parking orbit (state r, v about mu at nowUt), `burn.dt` later. */
export function stateAfterBurn(mu: number, r: Vec3, v: Vec3, nowUt: number, burn: EjectionBurn): { ut: number; r: Vec3; v: Vec3 } {
  const ut = nowUt + burn.dt;
  const at = stateOnConic(conicFromState(mu, r, v, nowUt), ut);
  const pro = v3.normalize(at.v);
  const nrm = v3.normalize(v3.cross(at.r, at.v));
  const rad = v3.cross(pro, nrm);
  return { ut, r: at.r, v: v3.add(at.v, v3.add(v3.scale(pro, burn.prograde), v3.add(v3.scale(nrm, burn.normal), v3.scale(rad, burn.radial)))) };
}

/** A departure aimed through the origin's sphere: the burn, the excess velocity it was built for, where and when it leaves the sphere. */
export interface DepartureAim {
  burn: EjectionBurn;
  vInf: Vec3;
  exitUt: number;
  /** Parent-frame state at the sphere's edge. */
  exit: { r: Vec3; v: Vec3 };
  /** Last correction of the excess velocity, m/s (how well the iteration closed). */
  residual: number;
}

/**
 * The departure burn whose trajectory, as patched conics hand it over at the origin's sphere of influence
 * (radius `soi`: the craft leaves it at the speed sqrt(vinf^2 + 2 mu / soi), from a point a sphere's radius
 * out), continues on the Lambert arc to `target` (parent frame) at `arriveUt`. The excess velocity is iterated
 * from `vInf0` (the arc between the bodies' centres): eject, follow the hyperbola to the sphere, solve Lambert
 * from there, and correct by the difference of the velocities; a few passes close it to millimetres per second.
 * Without that, a departure aimed by the arc between the centres leaves about 130 m/s fast for Mars and misses by
 * gigametres after 280 days. Null when an ejection or a Lambert arc fails on the way.
 */
export function aimDeparture(
  mu: number,
  r: Vec3,
  v: Vec3,
  nowUt: number,
  soi: number,
  origin: BodySnapshot,
  parent: BodySnapshot,
  muParent: number,
  target: Vec3,
  arriveUt: number,
  vInf0: Vec3,
  nearDt: number,
): DepartureAim | null {
  let vInf = vInf0;
  let out: DepartureAim | null = null;
  for (let k = 0; k < 12; k++) {
    const burn = ejectionBurn(mu, r, v, vInf, nearDt);
    if (!burn) return out;
    const s = stateAfterBurn(mu, r, v, nowUt, burn);
    const hyp = conicFromState(mu, s.r, s.v, s.ut);
    const nu = conicRadiusCrossing(hyp, soi);
    if (nu === null) return out;
    const exitUt = hyp.tPeriapsis + timeSincePeriapsis(hyp, nu);
    if (!Number.isFinite(exitUt) || !(arriveUt > exitUt)) return out;
    const o = bodyStateAt(origin, parent, exitUt);
    const R = v3.add(o.r, conicPosition(hyp, nu));
    const V = v3.add(o.v, conicVelocity(hyp, nu));
    const sol = lambert(muParent, R, target, arriveUt - exitUt, v3.normalize(v3.cross(o.r, o.v)));
    if (!sol) return out;
    const d = v3.sub(sol.v1, V);
    out = { burn, vInf, exitUt, exit: { r: R, v: V }, residual: v3.len(d) };
    if (out.residual < 1e-3) break;
    vInf = v3.add(vInf, d);
  }
  return out;
}

// ------------------------------------------------------------------------------------ finite burns

/** The engines of a planned finite burn: full thrust (N), exhaust speed (m/s), first-order spool times up and down (s). */
export interface BurnEngine {
  thrust: number;
  ve: number;
  spoolUp: number;
  spoolDown: number;
}

/** The orbital directions a burn can be held on (the SAS modes of the same names). */
export type HoldDirection = 'prograde' | 'retrograde' | 'normal' | 'antinormal';

/** Unit direction of a hold at the state (r, v): along the velocity, or along the orbit normal r x v. */
export function holdDirection(hold: HoldDirection, r: Vec3, v: Vec3): Vec3 {
  if (hold === 'prograde') return v3.normalize(v);
  if (hold === 'retrograde') return v3.scale(v3.normalize(v), -1);
  const n = v3.normalize(v3.cross(r, v));
  return hold === 'normal' ? n : v3.scale(n, -1);
}

/**
 * The velocity a throttle cut NOW leaves once the engines have spooled down: a first-order decay of time constant
 * `spoolDown` from the present acceleration delivers accel x spoolDown more along the held direction. The cut-off
 * rule of a held burn is judged on this velocity, in the plan (integrateHoldBurn) and in flight alike.
 */
export function velocityAfterTail(hold: HoldDirection, r: Vec3, v: Vec3, accel: number, spoolDown: number): Vec3 {
  return v3.add(v, v3.scale(holdDirection(hold, r, v), accel * spoolDown));
}

/** Specific orbital energy of the state (r, v) about mu, J/kg. */
export const orbitalEnergy = (mu: number, r: Vec3, v: Vec3): number => v3.dot(v, v) / 2 - mu / v3.len(r);

/** A finite burn as integrated: its times, the coasting state it leaves, what it cost and how low it went. */
export interface FiniteBurn {
  ignitionUt: number;
  /** When the throttle is cut, and when the engines have spooled down (the state below is at `endUt`). */
  cutoffUt: number;
  endUt: number;
  r: Vec3;
  v: Vec3;
  mass: number;
  /** Rocket-equation delta-v of the propellant burnt, m/s. */
  deltaV: number;
  /** Least distance from the centre during the thrust arc, m. */
  minRadius: number;
}

/** Thrust fraction below which a spooling-down engine counts as off in the plan. */
const TAIL_END = 1e-4;

/**
 * A burn about mu under an orbital hold, integrated with the steering law flown (the thrust along `hold` of the
 * instantaneous state), the engines' first-order spool-up from zero at `ignitionUt` to `lever` of full thrust, the
 * mass falling at thrust / ve, and the cut-off rule flown: the throttle is cut at the first instant `stop` holds of
 * the position and the velocity the cut would leave (velocityAfterTail); the spool-down tail is then integrated to
 * the coasting state. Fourth-order Runge-Kutta at `step` seconds (the cut-off instant refined to step / 64). Null
 * when `stop` does not hold within `maxDuration` or the mass runs out.
 */
export function integrateHoldBurn(
  mu: number,
  r0: Vec3,
  v0: Vec3,
  ignitionUt: number,
  mass0: number,
  eng: BurnEngine,
  hold: HoldDirection,
  stop: (r: Vec3, vAfterTail: Vec3) => boolean,
  maxDuration: number,
  lever = 1,
  step = 0.5,
): FiniteBurn | null {
  let r = r0;
  let v = v0;
  let m = mass0;
  let f = 0;
  let t = 0;
  let minRadius = v3.len(r0);
  const mdotFull = eng.thrust / eng.ve;
  const accel = (rr: Vec3, vv: Vec3, mm: number, ff: number): Vec3 => {
    const d = v3.len(rr);
    const g = v3.scale(rr, -mu / (d * d * d));
    return ff > 0 ? v3.add(g, v3.scale(holdDirection(hold, rr, vv), (ff * eng.thrust) / mm)) : g;
  };
  // one RK4 step of h seconds toward the throttle target `to` (the thrust fraction follows its lag exactly)
  const advance = (h: number, to: number): void => {
    const tau = to > f ? eng.spoolUp : eng.spoolDown;
    const at = (dt: number): number => (tau > 0 ? to + (f - to) * Math.exp(-dt / tau) : to);
    const fm = at(h / 2);
    const f1 = at(h);
    // propellant over the step: the exact integral of the lagged thrust fraction
    const burnt = mdotFull * (tau > 0 ? to * h + (f - to) * tau * (1 - Math.exp(-h / tau)) : to * h);
    const burntHalf = mdotFull * (tau > 0 ? (to * h) / 2 + (f - to) * tau * (1 - Math.exp(-h / (2 * tau))) : (to * h) / 2);
    const k1 = accel(r, v, m, f);
    const v2 = v3.add(v, v3.scale(k1, h / 2));
    const k2 = accel(v3.add(r, v3.scale(v, h / 2)), v2, m - burntHalf, fm);
    const v3_ = v3.add(v, v3.scale(k2, h / 2));
    const k3 = accel(v3.add(r, v3.scale(v2, h / 2)), v3_, m - burntHalf, fm);
    const v4 = v3.add(v, v3.scale(k3, h));
    const k4 = accel(v3.add(r, v3.scale(v3_, h)), v4, m - burnt, f1);
    r = v3.add(r, v3.scale(v3.add(v3.add(v, v4), v3.scale(v3.add(v2, v3_), 2)), h / 6));
    v = v3.add(v, v3.scale(v3.add(v3.add(k1, k4), v3.scale(v3.add(k2, k3), 2)), h / 6));
    m -= burnt;
    f = f1;
    t += h;
    minRadius = Math.min(minRadius, v3.len(r));
  };
  const stops = (): boolean => stop(r, velocityAfterTail(hold, r, v, (f * eng.thrust) / m, eng.spoolDown));
  if (stops()) return null;
  let h = step;
  while (true) {
    if (t >= maxDuration || !(m > mdotFull * h)) return null;
    const saved = { r, v, m, f, t, minRadius };
    advance(h, lever);
    if (!stops()) continue;
    if (h <= step / 64) break;
    ({ r, v, m, f, t, minRadius } = saved);
    h = step / 64;
  }
  const cutoffUt = ignitionUt + t;
  while (f > TAIL_END) advance(Math.min(step, eng.spoolDown / 4 || step), 0);
  return { ignitionUt, cutoffUt, endUt: ignitionUt + t, r, v, mass: m, deltaV: eng.ve * Math.log(mass0 / m), minRadius };
}

/** The outgoing asymptote (unit vector) and the excess speed of the hyperbola through (r, v) about mu; null when the state is bound. */
export function asymptoteOf(mu: number, r: Vec3, v: Vec3): { dir: Vec3; vinf: number } | null {
  const energy = orbitalEnergy(mu, r, v);
  if (!(energy > 0)) return null;
  const h = v3.cross(r, v);
  const ev = v3.sub(v3.scale(v3.cross(v, h), 1 / mu), v3.normalize(r));
  const e = v3.len(ev);
  if (!(e > 1)) return null;
  const P = v3.scale(ev, 1 / e);
  const Q = v3.normalize(v3.cross(h, P));
  return { dir: v3.normalize(v3.add(v3.scale(P, -1 / e), v3.scale(Q, Math.sqrt(1 - 1 / (e * e))))), vinf: Math.sqrt(2 * energy) };
}

/** An escape planned as a finite burn under the prograde hold. */
export interface EscapePlan {
  burn: FiniteBurn;
  /** The excess velocity the burn leaves on (the asymptote of the coasting hyperbola), m/s. */
  vInf: Vec3;
  /** Angle left between that asymptote and the wanted one's projection into the orbit plane, rad (the solve's residual, signed along the motion). */
  inPlaneError: number;
  /** Angle of the wanted asymptote out of the orbit plane, rad (toward the orbit normal positive): a prograde burn cannot remove it. */
  outOfPlane: number;
  /** The burn is centred near this passage (the periapsis of an eccentric orbit; on a circular one the point of the impulsive ejection). */
  centreUt: number;
  /** The impulsive burn at the periapsis radius, tangential, that reaches the same excess speed (what the finite burn's loss is measured against), m/s. */
  impulsive: number;
}

/** The ignition time of a planned escape is solved until its asymptote is within this angle of the wanted one in the orbit plane, rad (0.001 deg). */
export const ESCAPE_ANGLE_TOLERANCE = 2e-5;
/** Below this eccentricity an orbit has no periapsis to centre a burn on: the burn point is free. */
export const CIRCULAR_ECCENTRICITY = 0.02;

/**
 * The escape from a closed orbit (state r, v about mu at nowUt, coasting) as a FINITE burn under the prograde
 * hold, on the engines `eng` from the mass `mass`: ignition at a time to be found, the throttle cut when the
 * energy the cut leaves reaches |vinf|^2 / 2 (integrateHoldBurn). The ignition time is solved (secant on the
 * integrated burn) so that the outgoing asymptote of the coasting hyperbola lies along the projection of `vinf`
 * into the orbit plane; a prograde burn stays in that plane, so the angle of `vinf` out of it is returned, not
 * removed. The burn is sought about the next periapsis passage whose ignition is not before `earliestUt` (on a
 * circular orbit: about the point of the impulsive ejection). Null when the orbit is not closed, the engines
 * cannot reach the energy, or no ignition time is found within a burn time and a half either side of the centre.
 */
export function planEscape(mu: number, r: Vec3, v: Vec3, nowUt: number, mass: number, eng: BurnEngine, vinf: Vec3, earliestUt: number): EscapePlan | null {
  const c = conicFromState(mu, r, v, nowUt);
  const vinfM = v3.len(vinf);
  if (c.period === null || !(vinfM > 0) || !(eng.thrust > 0)) return null;
  const period = c.period;
  const s = v3.scale(vinf, 1 / vinfM);
  const outOfPlane = Math.asin(Math.max(-1, Math.min(1, v3.dot(s, c.W))));
  const sIn = v3.reject(s, c.W);
  if (!(v3.len(sIn) > 1e-6)) return null;
  const want = Math.atan2(v3.dot(sIn, c.Q), v3.dot(sIn, c.P));
  const rp = c.p / (1 + c.e);
  const vp = Math.sqrt(mu * (2 / rp - 1 / c.a));
  const impulsive = Math.sqrt(vinfM * vinfM + (2 * mu) / rp) - vp;
  const tb = (mass * (1 - Math.exp(-impulsive / eng.ve))) / (eng.thrust / eng.ve);
  if (!(tb > 0) || !Number.isFinite(tb)) return null;
  // the centre: the periapsis, or on a circular orbit the point whose tangential impulse leaves on the asymptote
  const circular = c.e < CIRCULAR_ECCENTRICITY;
  const nuC = circular ? want - Math.acos(-1 / (1 + (rp * vinfM * vinfM) / mu)) : 0;
  const wrapped = Math.atan2(Math.sin(nuC), Math.cos(nuC));
  let centreUt = c.tPeriapsis + timeSincePeriapsis(c, wrapped);
  centreUt += Math.ceil((earliestUt + tb / 2 - centreUt) / period) * period;
  const target = (vinfM * vinfM) / 2;
  const angleErr = (ignitionUt: number): { err: number; burn: FiniteBurn; dir: Vec3; vinf: number } | null => {
    const at = stateOnConic(c, ignitionUt);
    const burn = integrateHoldBurn(mu, at.r, at.v, ignitionUt, mass, eng, 'prograde', (rr, vv) => orbitalEnergy(mu, rr, vv) >= target, 6 * tb + 600);
    if (!burn) return null;
    const asy = asymptoteOf(mu, burn.r, burn.v);
    if (!asy) return null;
    const got = Math.atan2(v3.dot(asy.dir, c.Q), v3.dot(asy.dir, c.P));
    const d = got - want;
    return { err: Math.atan2(Math.sin(d), Math.cos(d)), burn, dir: asy.dir, vinf: asy.vinf };
  };
  const lo = circular ? centreUt - tb / 2 - period / 2 : centreUt - 2 * tb;
  const hi = circular ? centreUt - tb / 2 + period / 2 : centreUt + tb;
  let x0 = centreUt - tb / 2;
  let e0 = angleErr(x0);
  if (!e0) return null;
  let x1 = x0 + Math.min(10, tb / 20);
  let e1 = angleErr(x1);
  if (!e1) return null;
  let best = Math.abs(e1.err) < Math.abs(e0.err) ? { x: x1, e: e1 } : { x: x0, e: e0 };
  for (let k = 0; k < 24 && Math.abs(best.e.err) > ESCAPE_ANGLE_TOLERANCE; k++) {
    const slope = (e1.err - e0.err) / (x1 - x0);
    if (!(Math.abs(slope) > 0) || !Number.isFinite(slope)) break;
    const x2 = Math.min(hi, Math.max(lo, x1 - Math.max(-tb, Math.min(tb, e1.err / slope))));
    if (x2 === x1) break;
    const e2 = angleErr(x2);
    if (!e2) break;
    x0 = x1;
    e0 = e1;
    x1 = x2;
    e1 = e2;
    if (Math.abs(e2.err) < Math.abs(best.e.err)) best = { x: x2, e: e2 };
  }
  return { burn: best.e.burn, vInf: v3.scale(best.e.dir, best.e.vinf), inPlaneError: best.e.err, outOfPlane, centreUt, impulsive };
}

/** An escape aimed through the origin's sphere: the plan, the excess velocity wanted, where and when it leaves the sphere, and what is left open. */
export interface EscapeAim {
  plan: EscapePlan;
  /** The excess velocity the transfer wants (parent axes; its part out of the orbit plane is `plan.outOfPlane`). */
  vInf: Vec3;
  exitUt: number;
  exit: { r: Vec3; v: Vec3 };
  /** Last change of the wanted excess velocity, m/s (how well the iteration closed). */
  residual: number;
  /** The velocity error at the sphere's edge against the Lambert arc, m/s: what the plane the burn cannot leave costs a later correction. */
  miss: number;
}

/**
 * planEscape aimed as aimDeparture aims an impulse: the wanted excess velocity is iterated from `vInf0` until the
 * coasting hyperbola of the planned finite burn, followed to the origin's sphere (radius `soi`), continues on the
 * Lambert arc to `target` (parent frame) at `arriveUt`. The burn can match the wanted asymptote in the orbit plane
 * and its speed, not the part out of the plane: the iteration closes on the wanted vector and returns what the
 * sphere-edge velocity still misses. Null when no escape can be planned at all.
 */
export function aimEscape(
  mu: number,
  r: Vec3,
  v: Vec3,
  nowUt: number,
  mass: number,
  eng: BurnEngine,
  soi: number,
  origin: BodySnapshot,
  parent: BodySnapshot,
  muParent: number,
  target: Vec3,
  arriveUt: number,
  vInf0: Vec3,
  earliestUt: number,
): EscapeAim | null {
  let vInf = vInf0;
  let out: EscapeAim | null = null;
  for (let k = 0; k < 16; k++) {
    const plan = planEscape(mu, r, v, nowUt, mass, eng, vInf, earliestUt);
    if (!plan) return out;
    const hyp = conicFromState(mu, plan.burn.r, plan.burn.v, plan.burn.endUt);
    const nu = conicRadiusCrossing(hyp, soi);
    if (nu === null) return out;
    const exitUt = hyp.tPeriapsis + timeSincePeriapsis(hyp, nu);
    if (!Number.isFinite(exitUt) || !(arriveUt > exitUt)) return out;
    const o = bodyStateAt(origin, parent, exitUt);
    const R = v3.add(o.r, conicPosition(hyp, nu));
    const V = v3.add(o.v, conicVelocity(hyp, nu));
    const sol = lambert(muParent, R, target, arriveUt - exitUt, v3.normalize(v3.cross(o.r, o.v)));
    if (!sol) return out;
    const d = v3.sub(sol.v1, V);
    const next = v3.add(plan.vInf, d);
    out = { plan, vInf, exitUt, exit: { r: R, v: V }, residual: v3.len(v3.sub(next, vInf)), miss: v3.len(d) };
    if (out.residual < 1e-3) break;
    vInf = next;
  }
  return out;
}

/** State on a conic of either kind at time t (a closed one by stateOnConic; a hyperbola by its Kepler equation, as positionOnConic). */
export function stateOnAnyConic(c: ConicElements, t: number): { r: Vec3; v: Vec3 } {
  if (c.e < 1 && c.period !== null) return stateOnConic(c, t);
  const a = -c.a;
  if (!(c.e > 1) || !(a > 0) || !Number.isFinite(a)) throw new Error('stateOnAnyConic: neither a closed conic nor a hyperbola');
  const M = Math.sqrt(c.mu / (a * a * a)) * (t - c.tPeriapsis);
  let H = Math.asinh(M / c.e);
  for (let i = 0; i < 60; i++) {
    const d = (c.e * Math.sinh(H) - H - M) / (c.e * Math.cosh(H) - 1);
    H -= d;
    if (Math.abs(d) < 1e-13 * Math.max(1, Math.abs(H))) break;
  }
  const nu = 2 * Math.atan(Math.sqrt((c.e + 1) / (c.e - 1)) * Math.tanh(H / 2));
  return { r: conicPosition(c, nu), v: conicVelocity(c, nu) };
}

/** A capture planned as a finite burn under the retrograde hold. */
export interface CapturePlan {
  burn: FiniteBurn;
  /** Periapsis radius of the orbit the burn leaves, and the least of it and of the thrust arc's lowest radius, m. */
  periapsis: number;
  lowest: number;
  /** Whether `lowest` is at or above the floor asked for (false: the plan that comes nearest to it). */
  feasible: boolean;
  /** The periapsis passage of the approach hyperbola, and the retrograde impulse there into an orbit of the same energy (what the finite burn's loss is measured against), m/s. */
  periapsisUt: number;
  impulsive: number;
}

/**
 * The capture from an approach hyperbola (state r, v about mu at nowUt, coasting, its periapsis ahead) as a FINITE
 * burn under the retrograde hold: ignition at a time to be found, the throttle cut when the energy the cut leaves
 * (after the engines' tail) is down to `energy` (negative: the bound orbit wanted). A retrograde burn spread about
 * the periapsis flies lower than the hyperbola and leaves an orbit whose periapsis is lower still, so every
 * candidate is integrated (integrateHoldBurn) and judged by the lowest radius of its thrust arc and the periapsis
 * of the orbit it leaves: of the ignition times from 1.3 burn times before the periapsis to 0.1 (not before
 * `earliestUt`) the one of least delta-v that stays at or above `floor`, refined between its neighbours. When none
 * stays above it: the one that comes nearest, `feasible` false (the approach must be raised by what it lacks).
 * Null when the state is not a hyperbola with its periapsis ahead or no candidate reaches the energy.
 */
export function planCaptureBurn(mu: number, r: Vec3, v: Vec3, nowUt: number, mass: number, eng: BurnEngine, energy: number, floor: number, earliestUt: number): CapturePlan | null {
  const c = conicFromState(mu, r, v, nowUt);
  if (!(c.e > 1) || !(c.a < 0) || !(c.tPeriapsis > nowUt) || !(eng.thrust > 0) || !(energy < 0)) return null;
  const rp = c.p / (1 + c.e);
  const vp = Math.sqrt(mu * (2 / rp - 1 / c.a));
  const left = 2 * (energy + mu / rp);
  if (!(left > 0)) return null;
  const impulsive = vp - Math.sqrt(left);
  const tb = (mass * (1 - Math.exp(-impulsive / eng.ve))) / (eng.thrust / eng.ve);
  if (!(tb > 0) || !Number.isFinite(tb)) return null;
  const stop = (rr: Vec3, vv: Vec3): boolean => orbitalEnergy(mu, rr, vv) <= energy;
  const at = (share: number): CapturePlan | null => {
    const ignitionUt = c.tPeriapsis - share * tb;
    if (ignitionUt < earliestUt) return null;
    const s0 = stateOnAnyConic(c, ignitionUt);
    const burn = integrateHoldBurn(mu, s0.r, s0.v, ignitionUt, mass, eng, 'retrograde', stop, 6 * tb + 600);
    if (!burn) return null;
    const after = conicFromState(mu, burn.r, burn.v, burn.endUt);
    const periapsis = after.p / (1 + after.e);
    const lowest = Math.min(periapsis, burn.minRadius);
    return { burn, periapsis, lowest, feasible: lowest >= floor, periapsisUt: c.tPeriapsis, impulsive };
  };
  const better = (x: CapturePlan | null, y: CapturePlan | null): CapturePlan | null => {
    if (!x) return y;
    if (!y) return x;
    if (x.feasible !== y.feasible) return x.feasible ? x : y;
    return x.feasible ? (y.burn.deltaV < x.burn.deltaV ? y : x) : y.lowest > x.lowest ? y : x;
  };
  let best: CapturePlan | null = null;
  let bestShare = NaN;
  for (let i = 0; i <= 24; i++) {
    const share = 0.1 + 0.05 * i;
    const plan = at(share);
    const pick = better(best, plan);
    if (pick !== best && pick === plan) bestShare = share;
    best = pick;
  }
  if (!best) return null;
  // between the neighbours of the best share: a few halvings
  let span = 0.025;
  for (let k = 0; k < 4; k++, span /= 2) {
    for (const share of [bestShare - span, bestShare + span]) {
      const plan = at(share);
      const pick = better(best, plan);
      if (pick !== best && pick === plan) bestShare = share;
      best = pick;
    }
  }
  return best;
}

// ------------------------------------------------------------------------------------- the window

export interface WindowArc {
  /** Departure from the origin's centre and arrival at the planet's centre (UT, s), time of flight. */
  departUt: number;
  arriveUt: number;
  tof: number;
  /** Excess velocities at departure and at arrival (parent axes), m/s. */
  vInfDepart: Vec3;
  vInfArrive: Vec3;
  /** Departure burn from the parking orbit plus capture at the planet (the search's cost), m/s. */
  cost: number;
}

export interface WindowSearch {
  /** The origin, the planet and their common parent in the snapshot, and the parent's mu. */
  origin: BodySnapshot;
  planet: BodySnapshot;
  parent: BodySnapshot;
  muParent: number;
  /** Departure cost from a parking orbit about the origin (from the excess velocity), and arrival cost at the planet (from the excess speed). */
  departCost: (vinf: Vec3) => number;
  arriveCost: (vinf: number) => number;
  /** Departures searched in [fromUt, toUt]; times of flight as multiples of the Hohmann time. */
  fromUt: number;
  toUt: number;
  tofRange?: [number, number];
}

/** The arc departing at `departUt` with time of flight `tof` between the bodies' osculating conics; null when Lambert has none. */
export function windowArc(w: WindowSearch, departUt: number, tof: number): WindowArc | null {
  const o = bodyStateAt(w.origin, w.parent, departUt);
  const p = bodyStateAt(w.planet, w.parent, departUt + tof);
  const sol = lambert(w.muParent, o.r, p.r, tof, v3.normalize(v3.cross(o.r, o.v)));
  if (!sol) return null;
  const vInfDepart = v3.sub(sol.v1, o.v);
  const vInfArrive = v3.sub(sol.v2, p.v);
  return { departUt, arriveUt: departUt + tof, tof, vInfDepart, vInfArrive, cost: w.departCost(vInfDepart) + w.arriveCost(v3.len(vInfArrive)) };
}

/**
 * The cheapest arc of a porkchop over departures in [fromUt, toUt] and times of flight in tofRange (x the Hohmann
 * time between the mean orbits), refined by halving the grid about the best cell. Null when no arc of finite cost exists.
 */
export function bestWindow(w: WindowSearch): WindowArc | null {
  const r1 = meanOrbit(w.origin, w.parent, w.muParent).a;
  const r2 = meanOrbit(w.planet, w.parent, w.muParent).a;
  const th = hohmann(w.muParent, r1, r2).tof;
  const [k0, k1] = w.tofRange ?? [0.6, 1.5];
  const nd = 60;
  const nt = 30;
  let best: WindowArc | null = null;
  for (let i = 0; i <= nd; i++) {
    const td = w.fromUt + ((w.toUt - w.fromUt) * i) / nd;
    for (let j = 0; j <= nt; j++) {
      const arc = windowArc(w, td, th * (k0 + ((k1 - k0) * j) / nt));
      if (arc && Number.isFinite(arc.cost) && (!best || arc.cost < best.cost)) best = arc;
    }
  }
  if (!best) return null;
  let dd = (w.toUt - w.fromUt) / nd;
  let dt = (th * (k1 - k0)) / nt;
  for (let pass = 0; pass < 32; pass++) {
    const c: WindowArc = best;
    for (const [a, b] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
      [-1, -1],
      [1, 1],
      [-1, 1],
      [1, -1],
    ] as const) {
      const td = Math.min(w.toUt, Math.max(w.fromUt, c.departUt + a * dd));
      const tof = Math.min(th * k1, Math.max(th * k0, c.tof + b * dt));
      const arc = windowArc(w, td, tof);
      if (arc && arc.cost < best.cost) best = arc;
    }
    if (best === c) {
      dd /= 2;
      dt /= 2;
    }
  }
  return best;
}

// --------------------------------------------------------------------------- the arrival for a moon

/**
 * Radius of a spheroid (equatorial and polar radius) under a direction whose planetocentric latitude has the sine
 * `sinLat`, m. The floor of a capture at an oblate planet is measured from this, not from the mean sphere.
 */
export function spheroidRadius(equatorial: number, polar: number, sinLat: number): number {
  const s2 = Math.min(1, sinLat * sinLat);
  return (equatorial * polar) / Math.sqrt(polar * polar * (1 - s2) + equatorial * equatorial * s2);
}

/** Where a body is about its parent at any time (parent axes), as the pilot extrapolates it. */
export interface BodyTrack {
  at(t: number): { r: Vec3; v: Vec3 };
  /** Its mean period, s. */
  period: number;
  /** True when built from the definition's elements with their rates (the body's own ephemeris), false on the osculating conic. */
  secular: boolean;
}

/** The Kepler elements of an orbit definition as bodyTrack reads them (angles in degrees, rates per Julian century). */
export interface TrackElements {
  a: number;
  e: number;
  iDeg: number;
  lanDeg: number;
  argPeDeg: number;
  meanAnomalyDeg: number;
  epochUt: number;
  rates?: { a?: number; e?: number; iDeg?: number; lanDeg?: number; argPeDeg?: number };
  meanMotionDegPerDay?: number;
}

/** Seconds in a Julian century, the unit of the secular rates of an orbit definition. */
const CENTURY = 36525 * 86400;
const RAD = Math.PI / 180;

/**
 * The track of a body about its parent from its orbit DEFINITION (Kepler elements with secular rates and a fitted
 * mean motion: what the simulation's ephemeris evaluates) and one observation of it (its position `r0` and velocity
 * `v0` about the parent at `nowUt`, from the snapshot). The elements give the position in the plane frame of the
 * definition at any time; the observation fixes that frame's orientation in the parent's axes (the position now and
 * the orbit normal now, in both frames). The osculating conic of the snapshot is no substitute over a long lead:
 * its period is that of the instantaneous velocity, not the fitted mean motion (a moon of a giant: about 250 km in half
 * a day, tens of degrees over a capture orbit of months). The velocity is the central difference of the position over two
 * seconds. Without Kepler elements (`orbit` null): the osculating conic `osculating`, or the one of the observation.
 */
export function bodyTrack(orbit: TrackElements | null, muSum: number, osculating: ConicElements | null, r0: Vec3, v0: Vec3, nowUt: number): BodyTrack {
  if (!orbit) {
    const c = osculating && osculating.period !== null && osculating.e < 1 ? osculating : conicFromState(muSum, r0, v0, nowUt);
    const period = c.period;
    if (period === null) return { at: () => ({ r: r0, v: v0 }), period: Infinity, secular: false };
    return { at: (t) => stateOnConic(c, t), period, secular: false };
  }
  const rt = orbit.rates ?? {};
  const nFixed = orbit.meanMotionDegPerDay !== undefined ? (orbit.meanMotionDegPerDay * RAD) / 86400 : null;
  // position in the plane frame of the definition, and the unit normal of the orbit plane there
  const inPlaneFrame = (t: number): { r: Vec3; n: Vec3 } => {
    const cy = (t - orbit.epochUt) / CENTURY;
    const a = orbit.a + (rt.a ?? 0) * cy;
    const e = orbit.e + (rt.e ?? 0) * cy;
    const inc = (orbit.iDeg + (rt.iDeg ?? 0) * cy) * RAD;
    const node = (orbit.lanDeg + (rt.lanDeg ?? 0) * cy) * RAD;
    const argPe = (orbit.argPeDeg + (rt.argPeDeg ?? 0) * cy) * RAD;
    const n = nFixed ?? Math.sqrt(muSum / (a * a * a));
    const M = wrap2pi(orbit.meanAnomalyDeg * RAD + n * (t - orbit.epochUt));
    let E = e < 0.8 ? M : Math.PI;
    for (let i = 0; i < 50; i++) {
      const d = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
      E -= d;
      if (Math.abs(d) < 1e-14) break;
    }
    const x = a * (Math.cos(E) - e);
    const y = a * Math.sqrt(1 - e * e) * Math.sin(E);
    const cO = Math.cos(node);
    const sO = Math.sin(node);
    const cw = Math.cos(argPe);
    const sw = Math.sin(argPe);
    const ci = Math.cos(inc);
    const si = Math.sin(inc);
    const P: Vec3 = { x: cO * cw - sO * sw * ci, y: sO * cw + cO * sw * ci, z: sw * si };
    const Q: Vec3 = { x: -cO * sw - sO * cw * ci, y: -sO * sw + cO * cw * ci, z: cw * si };
    return { r: v3.add(v3.scale(P, x), v3.scale(Q, y)), n: { x: si * sO, y: -si * cO, z: ci } };
  };
  const now = inPlaneFrame(nowUt);
  const a1 = v3.normalize(now.r);
  const a3 = now.n;
  const a2 = v3.cross(a3, a1);
  const b1 = v3.normalize(r0);
  const b3 = v3.normalize(v3.cross(r0, v0));
  const b2 = v3.cross(b3, b1);
  const pos = (t: number): Vec3 => {
    const p = inPlaneFrame(t).r;
    return v3.add(v3.scale(b1, v3.dot(p, a1)), v3.add(v3.scale(b2, v3.dot(p, a2)), v3.scale(b3, v3.dot(p, a3))));
  };
  const period = TWO_PI / (nFixed ?? Math.sqrt(muSum / (orbit.a * orbit.a * orbit.a)));
  return { at: (t) => ({ r: pos(t), v: v3.scale(v3.sub(pos(t + 1), pos(t - 1)), 0.5) }), period, secular: true };
}

/**
 * Closest approach between a conic (a patch about a planet) and a body on its track over [t0, t1]: the least
 * distance over `samples` points, refined by golden-section search between its neighbours (to half a second); the
 * craft's and the body's states there.
 */
export function closestOnTrack(c: ConicElements, t0: number, t1: number, track: BodyTrack, samples = 256): { ut: number; distance: number; craft: { r: Vec3; v: Vec3 }; body: { r: Vec3; v: Vec3 } } {
  const dist = (t: number): number => v3.len(v3.sub(positionOnConic(c, t), track.at(t).r));
  let bi = 0;
  let bd = Infinity;
  for (let i = 0; i <= samples; i++) {
    const d = dist(t0 + ((t1 - t0) * i) / samples);
    if (d < bd) {
      bd = d;
      bi = i;
    }
  }
  let a = t0 + ((t1 - t0) * Math.max(0, bi - 1)) / samples;
  let b = t0 + ((t1 - t0) * Math.min(samples, bi + 1)) / samples;
  const g = (Math.sqrt(5) - 1) / 2;
  let x1 = b - g * (b - a);
  let x2 = a + g * (b - a);
  let f1 = dist(x1);
  let f2 = dist(x2);
  for (let i = 0; i < 80 && b - a > 0.5; i++) {
    if (f1 < f2) {
      b = x2;
      x2 = x1;
      f2 = f1;
      x1 = b - g * (b - a);
      f1 = dist(x1);
    } else {
      a = x1;
      x1 = x2;
      f1 = f2;
      x2 = a + g * (b - a);
      f2 = dist(x2);
    }
  }
  const ut = Math.min(f1, f2) < bd ? (f1 < f2 ? x1 : x2) : t0 + ((t1 - t0) * bi) / samples;
  return { ut, distance: Math.min(f1, f2, bd), craft: stateOnAnyConic(c, ut), body: track.at(ut) };
}

/** The approach hyperbola an arrival aims for, as a point of its B-plane. */
export interface ArrivalAim {
  /** From the planet's centre to where the incoming asymptote pierces the plane normal to it, m. */
  B: Vec3;
  /** Unit vectors to the periapsis and along the angular momentum of the hyperbola. */
  P: Vec3;
  h: Vec3;
  /** Its inclination to the moon's plane, and the angle of the incoming asymptote out of that plane (toward its normal positive), rad. */
  inclination: number;
  declination: number;
}

/**
 * The B-plane aim of an arrival for a moon: of all hyperbolas about mu that come in along `sIn` (the unit direction
 * of motion far out) at the excess speed `vinf` with the periapsis radius `rp`, the one whose PERIAPSIS LIES IN THE
 * MOON'S PLANE (unit normal `W`) and which rounds the planet THE WAY THE MOON GOES. The capture orbit then has its
 * apse line in the moon's plane: its far apoapsis is a node, where the plane is turned into the moon's for the
 * least, and nothing has to be reversed. The asymptote is seldom in the moon's plane (its declination: a giant's
 * equator can be tilted tens of degrees to its orbit), so the capture orbit is inclined: sin i = sin(declination) / sin(turn),
 * with turn = acos(1 / e) the angle from the periapsis to the outgoing asymptote. Null when no periapsis at this
 * radius can lie in the plane (e cos(declination) < 1: the periapsis must be higher, or the asymptote flatter).
 */
export function arrivalAim(mu: number, sIn: Vec3, vinf: number, W: Vec3, rp: number): ArrivalAim | null {
  if (!(mu > 0) || !(vinf > 0) || !(rp > 0)) return null;
  const e = 1 + (rp * vinf * vinf) / mu;
  const sinDec = Math.max(-1, Math.min(1, v3.dot(sIn, W)));
  const cosDec = Math.sqrt(1 - sinDec * sinDec);
  if (!(cosDec > 1e-9)) return null;
  const cosPhi = 1 / (e * cosDec);
  if (!(cosPhi <= 1)) return null;
  // in the moon's plane: u along the asymptote's projection, w a quarter turn on the way the moon goes
  const u = v3.normalize(v3.reject(sIn, W));
  const w = v3.cross(W, u);
  // of the two periapsis points on the cone about the asymptote, the one a prograde pass rounds: behind u
  const P = v3.add(v3.scale(u, cosPhi), v3.scale(w, -Math.sqrt(1 - cosPhi * cosPhi)));
  const h = v3.normalize(v3.cross(v3.scale(sIn, -1), P));
  const b = rp * Math.sqrt(1 + (2 * mu) / (rp * vinf * vinf));
  return { B: v3.scale(v3.cross(sIn, h), b), P, h, inclination: Math.acos(Math.max(-1, Math.min(1, v3.dot(h, W)))), declination: Math.asin(sinDec) };
}

/** The incoming asymptote (unit direction of motion far out), the excess speed and the B vector of a hyperbola; null when the conic is not one. */
export function approachOf(c: ConicElements): { sIn: Vec3; vinf: number; B: Vec3 } | null {
  if (!(c.e > 1) || !(c.a < 0)) return null;
  const cosInf = -1 / c.e;
  const from = v3.add(v3.scale(c.P, cosInf), v3.scale(c.Q, -Math.sqrt(1 - cosInf * cosInf)));
  const sIn = v3.scale(from, -1);
  return { sIn, vinf: Math.sqrt(-c.mu / c.a), B: v3.scale(v3.cross(sIn, c.W), -c.a * Math.sqrt(c.e * c.e - 1)) };
}

/** What an arrival for a moon is planned from. Lengths m, speeds m/s. */
export interface MoonArrivalInput {
  /** The planet's mu; the approach: unit direction of motion far out and excess speed. */
  mu: number;
  sIn: Vec3;
  vinf: number;
  /** The moon: unit normal of its orbit, the radius of its orbit, its mu, and the orbit wanted about it (periapsis and apoapsis radius). */
  W: Vec3;
  moonOrbitRadius: number;
  moonMu: number;
  moonPeriapsis: number;
  moonApoapsis: number;
  /** The far apoapsis of the capture orbit about the planet, and the lowest periapsis a capture may have. */
  apoapsis: number;
  periapsisFloor: number;
  /** The planet's rings (radii in its equatorial plane) and the unit normal of that plane; the share of a ring's radii kept clear on either side. */
  rings: readonly { innerRadius: number; outerRadius: number }[];
  ringNormal: Vec3 | null;
  ringClearance: number;
}

/** The capture sequence: a capture at a deep periapsis, the turn into the moon's plane with the periapsis raised onto the moon's orbit at the far node, the moon met on the tangent pass. */
export interface CaptureSequence {
  /** Periapsis radius of the approach and the capture orbit, and their inclination to the moon's plane. */
  periapsis: number;
  inclination: number;
  /** The capture burn at the periapsis, the burn at the far node, the speed relative to the moon on the tangent pass, the burn at the moon. */
  captureDeltaV: number;
  nodeDeltaV: number;
  relativeSpeed: number;
  moonDeltaV: number;
  cost: number;
  /** From the capture to the tangent pass, s. */
  duration: number;
  aim: ArrivalAim;
}

/** The flyby: the approach hyperbola itself passes the moon, tangent to its orbit with its periapsis there, and the capture is at the moon. */
export interface FlybySequence {
  inclination: number;
  relativeSpeed: number;
  cost: number;
}

export interface MoonArrivalPlan {
  flyby: FlybySequence | null;
  capture: CaptureSequence | null;
  /** The cheaper of the two (null: neither exists for this approach). */
  choice: 'flyby' | 'capture' | null;
}

/** The burn at a moon's periapsis `rp` from the speed `vrel` relative to it far out into the orbit of apoapsis `ra` about it. */
export const moonCaptureDeltaV = (muMoon: number, vrel: number, rp: number, ra: number): number => Math.sqrt(vrel * vrel + (2 * muMoon) / rp) - Math.sqrt(muMoon * (2 / rp - 2 / (rp + ra)));

/**
 * The capture sequence at the periapsis radius `rp` (null when no hyperbola at that radius has its periapsis in the
 * moon's plane, or a crossing of the ring plane by the approach or the capture orbit lies within a ring): the
 * capture into the ellipse (rp, apoapsis); at its apoapsis, a node of the moon's plane, the turn through the
 * inclination into the ellipse (moon's orbit radius, apoapsis) in one burn; the tangent pass at the moon's orbit.
 */
export function captureSequence(a: MoonArrivalInput, rp: number): CaptureSequence | null {
  const aim = arrivalAim(a.mu, a.sIn, a.vinf, a.W, rp);
  if (!aim || !(a.apoapsis > rp) || !(a.apoapsis > a.moonOrbitRadius)) return null;
  if (a.ringNormal && a.rings.length > 0) {
    // the ring plane is crossed where the position has no part along its normal: two true anomalies half a turn apart
    const Q = v3.cross(aim.h, aim.P);
    const nu = Math.atan2(-v3.dot(aim.P, a.ringNormal), v3.dot(Q, a.ringNormal));
    const eEll = (a.apoapsis - rp) / (a.apoapsis + rp);
    const eHyp = 1 + (rp * a.vinf * a.vinf) / a.mu;
    const crossings: number[] = [];
    for (const x of [nu, nu + Math.PI]) {
      crossings.push((rp * (1 + eEll)) / (1 + eEll * Math.cos(x)));
      // the approach comes in on the side before the periapsis, inside its asymptote
      const xin = Math.atan2(Math.sin(x), Math.cos(x));
      if (xin <= 0 && 1 + eHyp * Math.cos(xin) > 0) crossings.push((rp * (1 + eHyp)) / (1 + eHyp * Math.cos(xin)));
    }
    for (const ring of a.rings) for (const r of crossings) if (r > ring.innerRadius * (1 - a.ringClearance) && r < ring.outerRadius * (1 + a.ringClearance)) return null;
  }
  const vM = Math.sqrt(a.mu / a.moonOrbitRadius);
  const vp1 = Math.sqrt(a.mu * (2 / rp - 2 / (rp + a.apoapsis)));
  const captureDeltaV = Math.sqrt(a.vinf * a.vinf + (2 * a.mu) / rp) - vp1;
  const va1 = (vp1 * rp) / a.apoapsis;
  const va2 = Math.sqrt(a.mu * (2 / a.apoapsis - 2 / (a.apoapsis + a.moonOrbitRadius)));
  const nodeDeltaV = Math.sqrt(Math.max(0, va1 * va1 + va2 * va2 - 2 * va1 * va2 * Math.cos(aim.inclination)));
  const relativeSpeed = Math.abs((va2 * a.apoapsis) / a.moonOrbitRadius - vM);
  const moonDeltaV = moonCaptureDeltaV(a.moonMu, relativeSpeed, a.moonPeriapsis, a.moonApoapsis);
  const half = (x: number, y: number): number => Math.PI * Math.sqrt(((x + y) / 2) ** 3 / a.mu);
  return { periapsis: rp, inclination: aim.inclination, captureDeltaV, nodeDeltaV, relativeSpeed, moonDeltaV, cost: captureDeltaV + nodeDeltaV + moonDeltaV, duration: half(rp, a.apoapsis) + half(a.moonOrbitRadius, a.apoapsis), aim };
}

/** Periapsis radii tried for the capture sequence (geometric steps), from the floor up to this share of the far apoapsis. */
export const ARRIVAL_PERIAPSIS_STEPS = 400;
export const ARRIVAL_PERIAPSIS_TOP_SHARE = 0.5;

/**
 * The arrival at a planet for one of its moons, decided by cost between the two ways there are:
 *   - the FLYBY: the approach hyperbola has its periapsis on the moon's orbit, in the moon's plane, the moon there;
 *     the one burn is the capture at the moon, from the speed relative to it (the hyperbola crosses the moon's
 *     plane at the inclination its asymptote's declination forces: sin i = sin(dec) / sin(turn));
 *   - the CAPTURE SEQUENCE (captureSequence) at the periapsis radius that makes its sum least, of the radii from
 *     `periapsisFloor` up that clear the rings: deep, where the capture burn gains most from the planet's well, but
 *     not so deep that the inclination it forces costs more at the far node than the depth saves, and as high as
 *     an asymptote far out of the moon's plane demands (above the moon's orbit, when it must: the far-node burn
 *     then lowers the periapsis onto the moon's orbit).
 * Each cost is the sum of its burns as impulses. `choice` is the cheaper; null when neither exists.
 */
export function planMoonArrival(a: MoonArrivalInput): MoonArrivalPlan {
  const vM = Math.sqrt(a.mu / a.moonOrbitRadius);
  let flyby: FlybySequence | null = null;
  const direct = arrivalAim(a.mu, a.sIn, a.vinf, a.W, a.moonOrbitRadius);
  if (direct) {
    const vc = Math.sqrt(a.vinf * a.vinf + (2 * a.mu) / a.moonOrbitRadius);
    const relativeSpeed = Math.sqrt(Math.max(0, vc * vc + vM * vM - 2 * vc * vM * Math.cos(direct.inclination)));
    flyby = { inclination: direct.inclination, relativeSpeed, cost: moonCaptureDeltaV(a.moonMu, relativeSpeed, a.moonPeriapsis, a.moonApoapsis) };
  }
  let capture: CaptureSequence | null = null;
  const top = Math.max(a.periapsisFloor, a.moonOrbitRadius, ARRIVAL_PERIAPSIS_TOP_SHARE * a.apoapsis);
  for (let i = 0; i <= ARRIVAL_PERIAPSIS_STEPS; i++) {
    const seq = captureSequence(a, a.periapsisFloor * (top / a.periapsisFloor) ** (i / ARRIVAL_PERIAPSIS_STEPS));
    if (seq && (!capture || seq.cost < capture.cost)) capture = seq;
  }
  const choice = capture && (!flyby || capture.cost < flyby.cost) ? 'capture' : flyby ? 'flyby' : null;
  return { flyby, capture, choice };
}

/**
 * The closing on a moon from a place beside it, outside its sphere (radius `soi`), to a periapsis `rp` about it:
 * the closing speed, `factor` times the least that reaches that periapsis from the sphere's edge at all
 * (sqrt(2 mu rp / (soi (soi + rp))): below it even a pass aimed at the very edge of the sphere falls lower), and
 * the miss distance to aim the pass at, from the moon's centre, for that periapsis (the energy and the angular
 * momentum of the pass from the sphere's edge in). A craft at rest beside a moon with a real well falls straight
 * onto it: the velocity match of a rendezvous leaves the craft this speed instead of stopping it. `atLeast`: a
 * closing speed the pass has anyway (a gap to close in a given time), taken when it is the larger.
 */
export function closingPass(muMoon: number, rp: number, soi: number, factor: number, atLeast = 0): { speed: number; offset: number } {
  const speed = Math.max(atLeast, factor * Math.sqrt((2 * muMoon * rp) / (soi * (soi + rp))));
  return { speed, offset: (rp * Math.sqrt(speed * speed + 2 * muMoon * (1 / rp - 1 / soi))) / speed };
}

/**
 * THE PHASING BY THE CAPTURE ORBIT'S PERIOD. A craft captured at the periapsis `rp` (time `tPeriapsis`, direction
 * `P` from the planet) into an ellipse of apoapsis ra, which at that apoapsis raises its periapsis to `tangent`
 * without turning its apse line, is back at the direction `P` half a period of each ellipse later. The apoapsis
 * nearest below `apoapsis` for which the body on `track` then stands in the direction `P` (seen along the plane
 * normal `W`): the meeting costs no phasing burn, only the choice of the energy the capture burn is cut at. The
 * search goes down by a little over one period of the body (what always holds a solution), at most `maxSpan` of
 * the apoapsis. `miss` is the body's arc from the tangent point at the meeting as solved, m. Null when the span
 * holds no solution (a body whose period is too long a share of the capture orbit's).
 */
export function phasedApoapsis(mu: number, rp: number, apoapsis: number, tangent: number, tPeriapsis: number, P: Vec3, W: Vec3, track: BodyTrack, maxSpan = 0.25): { apoapsis: number; meetUt: number; miss: number } | null {
  const half = (x: number, y: number): number => Math.PI * Math.sqrt(((x + y) / 2) ** 3 / mu);
  const meetAt = (ra: number): number => tPeriapsis + half(rp, ra) + half(tangent, ra);
  // the body's angle ahead of the tangent direction at the meeting, in (-pi, pi]
  const ahead = (ra: number): number => {
    const m = track.at(meetAt(ra)).r;
    return Math.atan2(v3.dot(v3.cross(P, m), W), v3.dot(P, m));
  };
  // a higher apoapsis is a later meeting: the body is further on; one of its periods is a step of about
  // (2/3) (period / duration) of the apoapsis, so the scan steps a fortieth of that
  const duration = meetAt(apoapsis) - tPeriapsis;
  const perPeriod = (2 / 3) * (track.period / duration);
  const step = (perPeriod * apoapsis) / 40;
  if (!(step > 0) || !Number.isFinite(step)) return null;
  const span = Math.min(maxSpan, 1.15 * perPeriod);
  let hi = apoapsis;
  let fHi = ahead(hi);
  for (let k = 1; apoapsis - k * step > apoapsis * (1 - span) && apoapsis - k * step > Math.max(rp, tangent); k++) {
    const lo = apoapsis - k * step;
    const fLo = ahead(lo);
    // a crossing of zero from behind to ahead as the apoapsis rises (not the jump at half a turn)
    if (fLo <= 0 && fHi > 0 && fHi - fLo < Math.PI) {
      let a = lo;
      let b = hi;
      for (let i = 0; i < 60; i++) {
        const m = 0.5 * (a + b);
        if (ahead(m) <= 0) a = m;
        else b = m;
      }
      const ra = 0.5 * (a + b);
      return { apoapsis: ra, meetUt: meetAt(ra), miss: ahead(ra) * v3.len(track.at(meetAt(ra)).r) };
    }
    hi = lo;
    fHi = fLo;
  }
  return null;
}
