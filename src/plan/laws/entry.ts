/**
 * THROUGH THE AIR ON A SHIELD. A blunt craft rides at the angle the air turns it to, and its lift points to one side of it: rolled about
 * the airflow it falls longer or shorter, and to the left or the right. The law flies the way that is left ahead of time with one bank all
 * the way down and picks the bank that ends over the place; the side is changed whenever the place has come to lie on the other one.
 * It knows nothing but where the craft is: whoever takes over half way down goes on with the same answer.
 */
import type { BodyDef } from '@/core/contracts/defs';
import type { Capabilities } from '@/core/contracts/plan';
import { clamp, DEG, G0, interpTable } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { atmosphereFunction } from '@/sim/bodies/atmosphere';

export type Glide = NonNullable<NonNullable<Capabilities['space']>['glide']>;

/** The air of a body and what else pulls and turns there. */
export interface Air {
  mu: number;
  radius: number;
  spin: Vec3;
  /** Over it there is none, m over the reference radius. */
  top: number;
  at: ReturnType<typeof atmosphereFunction>;
}

/** The same as a leg writes it down. */
export interface AirOn {
  atmosphere: NonNullable<BodyDef['atmosphere']>;
  mu: number;
  radius: number;
  spin: Vec3Tuple;
}

export const airIn = ({ atmosphere, mu, radius, spin }: AirOn): Air => ({ mu, radius, spin: v3.fromTuple(spin), top: atmosphere.simTop, at: atmosphereFunction({ atmosphere } as BodyDef) });

/** What the air is to a craft that moves through it so. */
export interface Flow {
  height: number;
  /** Its way through the air. */
  wind: Vec3;
  speed: number;
  mach: number;
  q: number;
}

export function flowAt(air: Air, r: Vec3, v: Vec3): Flow {
  const height = v3.len(r) - air.radius;
  const wind = v3.sub(v, v3.cross(air.spin, r));
  const speed = v3.len(wind);
  const { density, speedOfSound } = air.at(height);
  return { height, wind, speed, mach: density > 0 ? speed / speedOfSound : 0, q: 0.5 * density * speed * speed };
}

/** How a fall is steered: cos of the bank (1: the lift straight up), the side it leans to (1: left), and the place it leans toward, a unit vector now; without one it leans to neither. */
export interface Steering {
  up: number;
  side: 1 | -1;
  to: Vec3 | null;
}

export interface Fall {
  /** down: it has come to the height asked for; up: it has left the air again; late: it is still up there. */
  end: 'down' | 'up' | 'late';
  r: Vec3;
  v: Vec3;
  /** s it took, and the most the crew bore on the way, g. */
  t: number;
  g: number;
}

/** Steps, s: while it falls fast, and once it hangs in the air. */
const STEP = 2;
const SLOW_STEP = 1;
const SLOW = 1500;
const LONGEST = 5400;

/** The place may lie so far on the other side before it leans to that one, rad, at the speed of a low orbit: less the slower it is. */
const LANE = 0.35 * DEG;
const LANE_LEAST = 0.01 * DEG;

/** The side to lean to for a place that lies `off` rad to the left. */
const leans = (off: number, side: 1 | -1, share: number): 1 | -1 => (off * side < -Math.max(LANE_LEAST, LANE * share * share) ? (side === 1 ? -1 : 1) : side);

/** The side a craft at `r` that goes with `wind` leans to for a place at `to`. */
export function sideFor(air: Air, r: Vec3, wind: Vec3, to: Vec3, side: 1 | -1): 1 | -1 {
  const left = v3.cross(r, wind);
  const n = v3.len(left);
  return n > 0 ? leans(Math.asin(clamp(v3.dot(to, left) / n, -1, 1)), side, v3.len(wind) / Math.sqrt(air.mu / air.radius)) : side;
}

/** Flies the way down ahead of time, from `r` and `v` to `height` m over the reference radius. */
export function fall(air: Air, glide: Glide, kg: number, r: Vec3, v: Vec3, steering: Steering, height: number): Fall {
  const { mu, radius, spin } = air;
  const round = Math.sqrt(mu / radius);
  const end = radius + height;
  let { x, y, z } = r;
  let { x: vx, y: vy, z: vz } = v;
  let to = steering.to;
  let side = steering.side;
  let t = 0;
  let g = 0;
  const across = to === null ? 0 : Math.sqrt(Math.max(0, 1 - steering.up * steering.up));
  const a = { x: 0, y: 0, z: 0 };
  /** What pulls and pushes it at a place, into `a`; the push of the air alone, m/s^2. */
  const pull = (px: number, py: number, pz: number, ux: number, uy: number, uz: number): number => {
    const d = Math.sqrt(px * px + py * py + pz * pz);
    const k = -mu / (d * d * d);
    a.x = k * px;
    a.y = k * py;
    a.z = k * pz;
    const { density, speedOfSound } = air.at(d - radius);
    if (!(density > 0)) return 0;
    const wx = ux - (spin.y * pz - spin.z * py);
    const wy = uy - (spin.z * px - spin.x * pz);
    const wz = uz - (spin.x * py - spin.y * px);
    const w = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (!(w > 0)) return 0;
    const mach = w / speedOfSound;
    const press = (0.5 * density * w) / kg;
    const brakes = press * interpTable(glide.mach, glide.drag, mach);
    a.x -= brakes * wx;
    a.y -= brakes * wy;
    a.z -= brakes * wz;
    // To the left of its way, and from there up: both square to it.
    let lx = py * wz - pz * wy;
    let ly = pz * wx - px * wz;
    let lz = px * wy - py * wx;
    const l = Math.sqrt(lx * lx + ly * ly + lz * lz);
    const lifts = press * w * interpTable(glide.mach, glide.lift, mach);
    if (l > 0) {
      lx /= l;
      ly /= l;
      lz /= l;
      const [up, left] = [lifts * steering.up, lifts * across * side];
      a.x += left * lx + (up * (wy * lz - wz * ly)) / w;
      a.y += left * ly + (up * (wz * lx - wx * lz)) / w;
      a.z += left * lz + (up * (wx * ly - wy * lx)) / w;
    }
    return Math.hypot(brakes * w, lifts);
  };
  for (;;) {
    const d = Math.sqrt(x * x + y * y + z * z);
    const climbs = x * vx + y * vy + z * vz > 0;
    if (d <= end) return { end: 'down', r: { x, y, z }, v: { x: vx, y: vy, z: vz }, t, g };
    if ((d > radius + air.top && climbs) || t > LONGEST) return { end: climbs ? 'up' : 'late', r: { x, y, z }, v: { x: vx, y: vy, z: vz }, t, g };
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const dt = speed < SLOW ? SLOW_STEP : STEP;
    g = Math.max(g, pull(x, y, z, vx, vy, vz) / G0);
    if (to !== null) {
      const here = { x, y, z };
      side = sideFor(air, here, v3.sub({ x: vx, y: vy, z: vz }, v3.cross(spin, here)), to, side);
      to = v3.addScaled(to, v3.cross(spin, to), dt);
    }
    const h = dt / 2;
    const [mx, my, mz] = [vx + h * a.x, vy + h * a.y, vz + h * a.z];
    pull(x + h * vx, y + h * vy, z + h * vz, mx, my, mz);
    x += dt * mx;
    y += dt * my;
    z += dt * mz;
    vx += dt * a.x;
    vy += dt * a.y;
    vz += dt * a.z;
    t += dt;
  }
}

// ------------------------------------------------------------------------------------------------ to the place

/** cos of the bank: never quite straight up, or nothing is left to go sideways with; nor further down than this. */
const UPMOST = 0.96;
const DOWNMOST = -0.5;
/** Most the crew is to bear, g; and what it bears rather than come down so far beyond the place, m, or be thrown out of the air again. */
const BEARS = [7, 8.2, 9.4];
const FAR_BEYOND = 15e3;
/** The bank is looked for in so many halvings: the last is worth about a kilometre from an orbit. */
const HALVINGS = 11;
/** So near is near enough, m: less than what the air is off by. */
const EXACT = 500;
/** An arc shorter than this has no direction worth reading, rad. */
const SHORT = 1 * DEG;

export interface Aimed {
  steering: Steering & { to: Vec3 };
  fall: Fall;
  /** m between where it comes down and the place, and how much further on the place lies; behind: less than nothing. */
  miss: number;
  far: number;
  /** The most the crew is let bear on it, g. */
  bears: number;
}

/** Everything a bank is looked for with. */
interface Quest {
  air: Air;
  glide: Glide;
  kg: number;
  r: Vec3;
  v: Vec3;
  to: Vec3;
  side: 1 | -1;
  down: number;
}

/** `short`: it has to go further, also when the crew bears too much. */
type Tried = Aimed & { short: boolean };

function fly({ air, glide, kg, r, v, to, side, down }: Quest, bears: number, up: number): Tried {
  const turn = v3.len(air.spin);
  const steering = { up, side, to };
  const way = fall(air, glide, kg, r, v, steering, down);
  // (The place has gone on turning with its body.)
  const place = turn > 0 ? quat.rotate(quat.fromAxisAngle(air.spin, turn * way.t), to) : to;
  const from = v3.angle(r, way.r) > SHORT ? v3.neg(r) : v3.sub(way.v, v3.cross(air.spin, way.r));
  const on = v3.reject(from, v3.normalize(way.r));
  const far = v3.len(on) > 0 ? (v3.dot(place, on) / v3.len(on)) * air.radius : 0;
  return { steering, fall: way, far, miss: v3.angle(way.r, place) * air.radius, bears, short: way.end === 'down' && (way.g > bears || far > 0) };
}

/** Whether it ends as good as over the place. */
export const reaches = ({ fall: { end }, far }: Aimed): boolean => end === 'down' && far > -FAR_BEYOND;

/** The bank that brings it down over `to`, a unit vector now, or as near as it can come. `down`: the height over the reference radius at which it is to be over it, m. */
export function aimAt(air: Air, glide: Glide, kg: number, r: Vec3, v: Vec3, to: Vec3, side: 1 | -1, down: number): Aimed {
  const quest: Quest = { air, glide, kg, r, v, to, side, down };
  const [least, between, most] = [BEARS[0]!, BEARS[1]!, BEARS[2]!];
  const easy = aimWithin(quest, least);
  if (reaches(easy)) return easy;
  const hard = aimWithin(quest, most);
  const better = hard.fall.end === 'down' && (easy.fall.end !== 'down' || hard.miss < easy.miss) ? hard : easy;
  // (What the most a crew bears does not bring there, less does not either.)
  if (!reaches(hard)) return better;
  const middle = aimWithin(quest, between);
  return reaches(middle) ? middle : better;
}

/** Two banks this near are one, as their cosine; the first step to each side of the last bank. */
const SAME = 0.002;
const NEARBY = 0.02;

/** The same while it is under way: the bank it had last is still nearly the right one. Null: it is not, and has to be looked for anew. */
export function aimOn(air: Air, glide: Glide, kg: number, r: Vec3, v: Vec3, was: Aimed, to: Vec3, side: 1 | -1, down: number): Aimed | null {
  const quest: Quest = { air, glide, kg, r, v, to, side, down };
  const { bears } = was;
  const from = clamp(was.steering.up, DOWNMOST, UPMOST);
  const good = (x: Tried): boolean => x.fall.end === 'down' && x.fall.g <= bears && Math.abs(x.far) < EXACT;
  const first = fly(quest, bears, from);
  if (good(first)) return first;
  let [low, high]: [Tried | null, Tried | null] = first.short ? [first, null] : [null, first];
  let step = NEARBY;
  while (low === null || high === null) {
    const edge = (low ?? high)!;
    if (edge.steering.up === (low === null ? DOWNMOST : UPMOST)) return edge.fall.end === 'down' && edge.fall.g <= bears ? edge : null;
    const next = fly(quest, bears, clamp(edge.steering.up + (low === null ? -step : step), DOWNMOST, UPMOST));
    if (good(next)) return next;
    if (next.short) low = next;
    else high = next;
    step *= 2;
  }
  while (high.steering.up - low.steering.up > SAME) {
    const half = fly(quest, bears, (low.steering.up + high.steering.up) / 2);
    if (good(half)) return half;
    if (half.short) low = half;
    else high = half;
  }
  const best = [low, high].filter((x) => x.fall.end === 'down' && x.fall.g <= bears).sort((a, b) => a.miss - b.miss)[0];
  return best ?? null;
}

function aimWithin(quest: Quest, bears: number): Aimed {
  // (Between too short and thrown out of the air there may be nothing: then the nearest it can come.)
  let nearest: Aimed | null = null;
  const tried = (up: number): Tried => {
    const way = fly(quest, bears, up);
    if (way.fall.end === 'down' && way.fall.g <= bears && way.miss < (nearest?.miss ?? Infinity)) nearest = way;
    return way;
  };
  let [low, high] = [DOWNMOST, UPMOST];
  let best = tried(high);
  if (best.short) return best;
  const least = tried(low);
  if (!least.short) return least;
  for (let i = 0; i < HALVINGS; i++) {
    const half = tried((low + high) / 2);
    if (half.short) low = half.steering.up;
    else {
      high = half.steering.up;
      best = half;
      if (half.fall.end === 'down' && half.far > -EXACT) break;
    }
  }
  return nearest ?? best;
}

// ------------------------------------------------------------------------------------------------ in hand

/** sin of the angle to straight down under which there is no up any more. */
const STEEP = 0.12;

/** Where the lift is to point, square to the wind, for that bank; null: it falls straight down, where every side is as good. */
export function liftFor(r: Vec3, wind: Vec3, { up, side }: Pick<Steering, 'up' | 'side'>): Vec3 | null {
  const [over, along] = [v3.normalize(r), v3.normalize(wind)];
  const left = v3.cross(over, along);
  const n = v3.len(left);
  if (n < STEEP) return null;
  const upward = v3.scale(v3.cross(along, left), 1 / n);
  return v3.addScaled(v3.scale(upward, up), left, (side * Math.sqrt(Math.max(0, 1 - up * up))) / n);
}

/** Fastest roll, rad/s; share of the turning force a stop is planned with; s to close the last of an angle and to come to a rate. */
const FASTEST = 15 * DEG;
const STOPPING = 0.4;
const CLOSING = 1.5;
const ANSWER = 0.5;
/** A bank this near, turning this slowly, is left alone, rad and rad/s: thrusters pay for every touch. */
const NEAR_BANK = 3 * DEG;
const SLOW_ROLL = 0.6 * DEG;

/**
 * The stick that turns a craft shield ahead with its lift where it is wanted. `thick`: the air holds it at its angle by itself, stronger
 * than thrusters could, and only the roll is flown.
 */
export function ride(q: Quat, w: Vec3, { into, up }: Glide, wind: Vec3, lift: Vec3 | null, turn: Vec3Tuple, thick: boolean): { pitch: number; yaw: number; roll: number } {
  const [ahead, side] = [v3.fromTuple(into), v3.fromTuple(up)];
  const along = v3.normalize(wind);
  const one = (theta: number, rate: number, a: number): number => {
    if (!(a > 0)) return 0;
    const angle = Math.abs(theta);
    const want = Math.sign(theta) * Math.min(FASTEST, Math.sqrt(2 * STOPPING * a * angle), angle / CLOSING);
    return clamp((want - rate) / (a * ANSWER), -1, 1);
  };
  if (thick) {
    if (lift === null) return { pitch: 0, yaw: 0, roll: 0 };
    const now = v3.reject(quat.rotate(q, side), along);
    const nose = quat.rotate(q, v3.unitY());
    const bank = Math.atan2(v3.dot(v3.cross(now, lift), nose), v3.dot(now, lift));
    return { pitch: 0, yaw: 0, roll: Math.abs(bank) < NEAR_BANK && Math.abs(w.y) < SLOW_ROLL ? 0 : one(bank, w.y, turn[1]) };
  }
  const to = lift ?? v3.normalize(v3.reject(quat.rotate(q, side), along));
  const wanted = quat.mul(quat.fromBasis(along, to, v3.cross(along, to)), quat.conj(quat.fromBasis(ahead, side, v3.cross(ahead, side))));
  const off = quat.toRotVec(quat.mul(quat.conj(q), wanted));
  const still = v3.len(off) < NEAR_BANK && v3.len(w) < SLOW_ROLL;
  return still ? { pitch: 0, yaw: 0, roll: 0 } : { pitch: one(off.x, w.x, turn[0]), roll: one(off.y, w.y, turn[1]), yaw: -one(off.z, w.z, turn[2]) };
}
