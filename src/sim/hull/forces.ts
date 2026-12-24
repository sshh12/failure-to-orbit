/**
 * THE FORCES OF THE WATER AND THE WIND ON A SHIP. Each function adds to a `HullForce` about the vessel's centre of mass, keeps
 * nothing between ticks and allocates nothing. The ship's weight is not among them, nor the water that moves with her: that is
 * how she is stepped (./kirchhoff.ts).
 *
 * Columns of water over the waterplane carry her along the local slope of the sea; stations give the damping of heave and pitch
 * and the drag of flow straight across, which alone works at rest (docking, turning on the spot); the side force and the turning
 * moment of a hull that makes way are coefficients.
 */
import type { RudderModuleDef, ScrewModuleDef } from '@/core/contracts/machines';
import { DEG, saturate } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { addForce, addForceAt, ahead, hullSpeeds, port, type HullForce, type HullSpeeds } from './axes';
import type { Hull, Water } from './build';
import type { Sea } from './sea';

/** How a ship lies and goes. Vectors in the vessel's axes. */
export interface HullMotion {
  /**
   * Against the pull felt at rest on the turning body, unit, and that pull, m/s^2. It is the plumb line, not the radius: the
   * water lies square to it, and a ship pushed along the radius would slide towards the equator at about a metre a second.
   */
  up: Vec3;
  gravity: number;
  /** Height of the centre of mass over the still sea, m. */
  height: number;
  /** Its velocity through the still water, and the turning relative to the body. */
  v: Vec3;
  w: Vec3;
  /** Midships on the centre plane at the still waterline, from the centre of mass. */
  waterline: Vec3;
}

/** m^2/s, sea water at 15 degrees. */
const VISCOSITY = 1.19e-6;
const ROUGHNESS = 0.0004;
/** Wave drag going astern over that ahead: a stern makes a poor bow. */
const ASTERN_WAVES = 1.4;

const sp: HullSpeeds = { u: 0, v: 0, w: 0, p: 0, q: 0, r: 0 };

/** sin x / x: what the mean of a wave over a length leaves of it. */
export const sinc = (x: number): number => (Math.abs(x) < 1e-4 ? 1 - (x * x) / 6 : Math.sin(x) / x);

// Per wave component, for the ship in hand. They grow with the longest sea ever asked.
let room = 0;
/** Wave vector in the hull's axes. */
let kx = new Float64Array(0);
let ky = new Float64Array(0);
let kz = new Float64Array(0);
/** Cosine and sine of the phase on the centre line of the station in hand, and of the step to the next station. */
let pc = new Float64Array(0);
let ps = new Float64Array(0);
let sc = new Float64Array(0);
let ss = new Float64Array(0);
/** Amplitude as a column feels it, and as a whole station does. */
let ec = new Float64Array(0);
let es = new Float64Array(0);
/** Cosine and sine of the phase from the centre line to the column in hand, and from it to the next one to port. */
let ac = new Float64Array(0);
let as = new Float64Array(0);
let bc = new Float64Array(0);
let bs = new Float64Array(0);
/** The same for half the distance between two columns: [station of the after half, wave]. */
let hc = new Float64Array(0);
let hs = new Float64Array(0);

function makeRoom(waves: number, half: number): void {
  if (waves * half > hc.length) {
    hc = new Float64Array(waves * half);
    hs = new Float64Array(waves * half);
  }
  if (waves <= room) return;
  room = waves;
  const f = (): Float64Array<ArrayBuffer> => new Float64Array(waves);
  [kx, ky, kz, pc, ps, sc, ss, ec, es, ac, as, bc, bs] = [f(), f(), f(), f(), f(), f(), f(), f(), f(), f(), f(), f(), f()];
}

/** Drag of a hull that goes straight on at `u`, N, against it. */
export function resistance(hull: Hull, u: number): number {
  const U = Math.abs(u);
  if (U < 1e-4) return 0;
  const L = hull.def.waterline.length;
  const friction = 0.075 / (Math.log10(Math.max(1e5, (U * L) / VISCOSITY)) - 2) ** 2 + ROUGHNESS;
  const waves = tableAt(hull.def.residuary, U / Math.sqrt(hull.water.gravity * L)) * (u < 0 ? ASTERN_WAVES : 1);
  return Math.sign(u) * 0.5 * hull.water.density * hull.def.wetted * U * U * (friction + waves);
}

function tableAt(table: readonly [number, number][], x: number): number {
  let a = table[0]!;
  if (x <= a[0]) return a[1];
  for (let i = 1; i < table.length; i++) {
    const b = table[i]!;
    if (x <= b[0]) return a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0]);
    a = b;
  }
  return a[1];
}

/**
 * Everything of the water on the hull itself. `wet`: per station from the stern, 0 where there is no water under it (land, a
 * slip); null = water all along. Returns the share of the hull that is in the water, 1 for a ship afloat: the water that moves
 * with her is to be taken by the same share.
 */
export function hullForces(hull: Hull, sea: Sea, at: HullMotion, wet: Uint8Array | null, out: HullForce): number {
  const { def, nx, ny, dx } = hull;
  const { length: L, beam: B, draught: T, cwp } = def.waterline;
  const rho = hull.water.density;
  const { u, v, w, p, q, r } = hullSpeeds(at.v, at.w, sp);
  const upX = ahead(at.up);
  const upY = port(at.up);
  const upZ = at.up.z;
  const ox = ahead(at.waterline);
  const oy = port(at.waterline);
  const oz = at.waterline.z;

  const n = sea.count;
  const half = Math.ceil(nx / 2);
  makeRoom(n, half);
  for (let i = 0; i < n; i++) {
    const x = (kx[i] = sea.ky[i]!);
    const y = (ky[i] = -sea.kx[i]!);
    kz[i] = sea.kz[i]!;
    const felt = sea.a[i]! * Math.exp(-sea.k[i]! * hull.column) * sinc(0.5 * x * dx);
    ec[i] = felt * sinc((0.5 * y * B * cwp) / ny);
    es[i] = felt * sinc(0.5 * y * B * cwp);
    const first = sea.phase[i]! + x * (ox + hull.x[0]!) + y * oy;
    pc[i] = Math.cos(first);
    ps[i] = Math.sin(first);
    sc[i] = Math.cos(x * dx);
    ss[i] = Math.sin(x * dx);
    for (let s = 0; s < half; s++) {
      const e = (0.5 * y * hull.breadth[s]!) / ny;
      hc[s * n + i] = Math.cos(e);
      hs[s * n + i] = Math.sin(e);
    }
  }

  let X = 0;
  let Y = 0;
  let Z = 0;
  let K = 0;
  let M = 0;
  let N = 0;
  let share = 0;
  const pushZ = oz + hull.pushHeight;
  const dampZ = hull.damping.heave / hull.waterplane;
  const massZ = hull.added.linear.z / hull.waterplane;
  const pairs = Math.ceil(ny / 2);
  const even = ny % 2 === 0;
  for (let s = 0; s < nx; s++) {
    const lx = ox + hull.x[s]!;
    const mirror = s < half ? s : nx - 1 - s;
    if (wet === null || wet[s] === 1) {
      const step = hull.breadth[s]! / ny;
      let rate = 0;
      let rise = 0;
      for (let i = 0; i < n; i++) {
        const f = sea.w[i]! * es[i]!;
        rate += f * ps[i]!;
        rise -= f * sea.w[i]! * pc[i]!;
      }
      for (let i = 0; i < n; i++) {
        const c = hc[mirror * n + i]!;
        const d = hs[mirror * n + i]!;
        ac[i] = even ? c : 1;
        as[i] = even ? d : 0;
        bc[i] = c * c - d * d;
        bs[i] = 2 * c * d;
      }
      // Columns in pairs, one to port and its image to starboard, from the middle out. (The middle one of an odd number is a pair
      // of halves.)
      let held = 0;
      let across = even ? 0.5 * step : 0;
      for (let c = 0; c < pairs; c++) {
        const weight = even || c > 0 ? 1 : 0.5;
        let etaEven = 0;
        let etaOdd = 0;
        let gxEven = 0;
        let gxOdd = 0;
        let gyEven = 0;
        let gyOdd = 0;
        let gzEven = 0;
        let gzOdd = 0;
        for (let i = 0; i < n; i++) {
          const c0 = ac[i]!;
          const s0 = as[i]!;
          const a = ec[i]!;
          const gE = a * ps[i]! * c0;
          const gO = a * pc[i]! * s0;
          etaEven += a * pc[i]! * c0;
          etaOdd -= a * ps[i]! * s0;
          gxEven += kx[i]! * gE;
          gxOdd += kx[i]! * gO;
          gyEven += ky[i]! * gE;
          gyOdd += ky[i]! * gO;
          gzEven += kz[i]! * gE;
          gzOdd += kz[i]! * gO;
          ac[i] = c0 * bc[i]! - s0 * bs[i]!;
          as[i] = s0 * bc[i]! + c0 * bs[i]!;
        }
        for (let side = 1; side >= -1; side -= 2) {
          const ly = oy + side * across;
          const mark = at.height + upX * lx + upY * ly + upZ * oz;
          const h = Math.min(Math.max(hull.column + etaEven + side * etaOdd - mark, 0), hull.columnMost);
          held += (weight * h) / ny;
          const F = (rho * at.gravity * weight * hull.area[s]! * h) / ny;
          // Square to the sea there: up less its slope.
          const fx = F * (upX + gxEven + side * gxOdd);
          const fy = F * (upY + gyEven + side * gyOdd);
          const fz = F * (upZ + gzEven + side * gzOdd);
          X += fx;
          Y += fy;
          Z += fz;
          K += ly * fz - pushZ * fy;
          M += pushZ * fx - lx * fz;
          N += lx * fy - ly * fx;
        }
        across += step;
      }
      // What damps and drags fades only where hardly any of the hull is left in the water.
      const soaked = saturate((4 * held) / hull.column);
      share += (soaked * hull.area[s]!) / hull.waterplane;
      const wRel = w - hull.damping.pitchByStation * q * lx - rate * upZ;
      const fz = soaked * hull.area[s]! * (massZ * rise - dampZ * wRel);
      Z += fz;
      K += oy * fz;
      M -= lx * fz;
      const cross = v + r * lx;
      const fy = -soaked * 0.5 * rho * T * dx * def.hullForce.crossFlowCd * cross * Math.abs(cross);
      Y += fy;
      N += lx * fy;
      K -= (oz - T / 2) * fy;
    }
    for (let i = 0; i < n; i++) {
      const c = pc[i]!;
      const d = ps[i]!;
      pc[i] = c * sc[i]! - d * ss[i]!;
      ps[i] = d * sc[i]! + c * ss[i]!;
    }
  }

  const way = Math.abs(u);
  const f = def.hullForce;
  const q0 = 0.5 * rho * L * T;
  const side = share * q0 * (f.Yr * u * L * r - f.Yb * way * v);
  Y += side;
  K -= (oz - T / 2) * side;
  // Nb is measured on a towed hull and holds the turning moment that the water moving with her gives by itself in the step:
  // that is taken out here, or she would turn twice.
  const { x: sway, y: surge } = hull.added.linear;
  N += share * (q0 * L * (f.Nr * way * L * r - f.Nb * u * v) + (sway - surge) * u * v);
  K -= share * hull.damping.roll * p * (1 + (def.damping.rollWithSpeed * way) / Math.sqrt(hull.water.gravity * L) + def.damping.rollQuadratic * Math.abs(p));
  X -= share * resistance(hull, u);
  addForce(out, X, Y, Z, K, M, N);
  return share;
}

/** What a screw does to the water that goes through it, m/s: into the disc, and in the stream behind it, where a rudder stands. */
export interface ScrewRace {
  into: number;
  behind: number;
}

/** Shaft speed after `dt` under a lever of -1..1, rev/s. */
export function turnScrew(def: ScrewModuleDef, revs: number, lever: number, dt: number): number {
  const wanted = lever >= 0 ? lever * def.revsAhead : lever * def.revsAstern;
  const most = (def.revsAhead / def.spool) * dt;
  return revs + Math.min(Math.max(wanted - revs, -most), most);
}

/** The way from the water's power to the shaft's, and what a drive gives astern of its power ahead. */
const SCREW_EFFICIENCY = 0.72;
const ASTERN_POWER = 0.5;
/** A screw that turns against the stream loses less thrust to it than one that runs with it. */
const AGAINST_STREAM = 0.35;

/** Share of something `size` high about a point that lies under the still sea. */
const under = (at: HullMotion, point: Vec3, size: number): number => saturate(0.5 - (at.height + at.up.x * point.x + at.up.y * point.y + at.up.z * point.z) / size);

/**
 * A screw at `point` from the centre of mass, turning `revs` a second (negative = astern). `angle`: how far its push is swung from
 * ahead to port, rad (a turning thruster; 0 for a shaft). Returns its thrust, N, and fills the race of the rudder behind it.
 */
export function screwForces(def: ScrewModuleDef, water: Water, at: HullMotion, point: Vec3, revs: number, angle: number, out: HullForce, race: ScrewRace): number {
  const rho = water.density;
  const D = def.diameter;
  const { u, v, r } = hullSpeeds(at.v, at.w, sp);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const lx = ahead(point);
  const va = (u * c + (v + r * lx) * s) * (1 - def.wake);
  const turn = Math.abs(revs);
  let thrust = rho * D ** 4 * def.kt0 * revs * turn * (revs < 0 ? def.astern : 1) - rho * D ** 3 * def.kt1 * turn * va * (revs * va < 0 ? AGAINST_STREAM : 1);
  // The engine's power turns it down: what the disc asks for by momentum theory.
  const push = Math.abs(thrust);
  const stream = Math.abs(va);
  const disc = 0.25 * Math.PI * D * D;
  const drawn = 0.5 * (Math.sqrt(stream * stream + (2 * push) / (rho * disc)) - stream);
  const asked = (push * (stream + drawn)) / SCREW_EFFICIENCY;
  const power = def.power * (revs < 0 ? ASTERN_POWER : 1);
  if (asked > power) thrust *= (power / asked) ** (2 / 3);
  thrust *= under(at, point, D);
  // Signed, so that a ship going astern with stopped screws has her rudders in a stream from behind.
  const race2 = va * stream + (2 * Math.max(0, thrust)) / (rho * disc);
  race.into = va;
  race.behind = Math.sign(race2) * Math.sqrt(Math.abs(race2));
  const given = thrust * (thrust > 0 && revs > 0 ? 1 - def.deduction : 1);
  addForceAt(out, given * c, given * s, 0, lx, port(point), point.z);
  return thrust;
}

/** Rudder angle after `dt` on the way to `wanted`, rad. */
export function turnRudder(def: RudderModuleDef, angle: number, wanted: number, dt: number): number {
  const end = def.maxDeg * DEG;
  const most = def.rateDeg * DEG * dt;
  return angle + Math.min(Math.max(Math.min(Math.max(wanted, -end), end) - angle, -most), most);
}

// How the hull shapes a rudder's work (Yasukawa and Yoshimura's standard method for manoeuvring): how much of the drift reaches
// it and as if from where, in lengths; what the hull adds to its side force, and where that acts, in lengths.
const DRIFT_AT_RUDDER = 0.5;
const DRIFT_ARM = -0.8;
const HULL_ADDS = 0.25;
const HULL_ADDS_AT = -0.45;
/** How far the stream behind the screw has gathered speed by the rudder, and what of the rudder's force across the ship brakes her. */
const STREAM_GATHERED = 0.8;
const RUDDER_DRAG = 0.7;

const signedSquare = (x: number): number => x * Math.abs(x);

/** A rudder at `point` from the centre of mass, `angle` rad (positive turns her to port), in the race of its screw or, without one, in the stream. */
export function rudderForces(def: RudderModuleDef, hull: Hull, at: HullMotion, point: Vec3, angle: number, race: ScrewRace | null, out: HullForce): void {
  const L = hull.def.waterline.length;
  const { u, v, r } = hullSpeeds(at.v, at.w, sp);
  const into = race === null ? u : race.into;
  const behind = race === null ? u : race.behind;
  const along2 = def.inSlipstream * signedSquare(into + STREAM_GATHERED * (behind - into)) + (1 - def.inSlipstream) * signedSquare(into);
  const along = Math.sign(along2) * Math.sqrt(Math.abs(along2));
  const across = DRIFT_AT_RUDDER * (v + DRIFT_ARM * L * r);
  const lift = (6.13 * def.aspect) / (def.aspect + 2.25);
  const normal = 0.5 * hull.water.density * def.area * under(at, point, Math.sqrt(def.area * def.aspect)) * (along * along + across * across) * lift * Math.sin(angle + Math.atan2(across, along));
  const abeam = -normal * Math.cos(angle);
  const X = -Math.sign(along) * RUDDER_DRAG * Math.abs(normal * Math.sin(angle));
  const Y = (1 + HULL_ADDS) * abeam;
  addForce(out, X, Y, 0, -point.z * Y, 0, (ahead(point) + HULL_ADDS * HULL_ADDS_AT * L) * abeam);
}

/** Drag of what stands over the water, on its area from abeam and from ahead. */
const WIND_ABEAM = 0.95;
const WIND_AHEAD = 0.8;

/** Air of `density` that moves at `wind` over the still water (vessel's axes) against what the ship shows over it. */
export function windForces(hull: Hull, at: HullMotion, density: number, wind: Vec3, out: HullForce): void {
  const x = ahead(wind) - ahead(at.v);
  const y = port(wind) - port(at.v);
  const pressure = 0.5 * density * Math.hypot(x, y);
  const { front, side } = hull.def.windArea;
  const { length: L, beam: B } = hull.def.waterline;
  const X = pressure * x * WIND_AHEAD * front;
  const Y = pressure * y * WIND_ABEAM * side;
  // It acts at half the mean height each area has over its base.
  const lz = at.waterline.z;
  addForceAt(out, X, 0, 0, ahead(at.waterline), port(at.waterline), lz + front / (2 * B));
  addForceAt(out, 0, Y, 0, ahead(at.waterline), port(at.waterline), lz + side / (2 * L));
}
