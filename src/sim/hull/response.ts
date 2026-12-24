/**
 * A SHIP AFLOAT IN CLOSED FORM: how she heaves, rolls and pitches in a known swell while she keeps her course and speed, or lies
 * moored. Each wave component moves her in its own rhythm with an amplitude and a lag solved for once (`answerSwell`); where she
 * is at a tick is the sum of them (`swellPose`), the same on every machine. It is the linear answer of the very hull that
 * ./forces.ts steps, column by column, so taking the helm of such a ship moves nothing.
 */
import type { SwellComponent } from '@/core/geo/oceanSwell';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG, TWO_PI } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ahead, port } from './axes';
import type { Hull } from './build';
import { sinc } from './forces';
import { aimSea, newSea, type Sea } from './sea';

/** How far a ship is from lying still on a flat sea: up, m; starboard down and bow down, rad; and their rates. */
export interface Swayed {
  heave: number;
  roll: number;
  pitch: number;
  heaveRate: number;
  rollRate: number;
  pitchRate: number;
}

/** Per wave component and metre of its amplitude: heave, roll, pitch as real and imaginary parts, and the frequency she meets it at. */
export interface SwellAnswer {
  /** 6 a component. */
  readonly parts: Float64Array;
  readonly met: Float64Array;
}

export const newAnswer = (waves: number): SwellAnswer => ({ parts: new Float64Array(6 * waves), met: new Float64Array(waves) });
export const stillWater = (): Swayed => ({ heave: 0, roll: 0, pitch: 0, heaveRate: 0, rollRate: 0, pitchRate: 0 });

/** The quadratic part of the roll's damping as a linear one is a matter of how much she rolls: worked out again until it stands. */
const ROLL_ROUNDS = 8;

/**
 * The answer of a hull that lies level in `sea` (`aimSea` with her attitude in still water) and makes `speed` ahead, m/s.
 * The amplitudes of `sea` tell only how strongly she rolls, hence how strongly her roll is damped.
 */
export function answerSwell(hull: Hull, sea: Sea, speed: number, out: SwellAnswer): SwellAnswer {
  const { def, nx, ny, mass, stiffness, added, damping } = hull;
  const { beam: B, cwp } = def.waterline;
  const push = stiffness.heave / hull.waterplane;
  const dampZ = damping.heave / hull.waterplane;
  const massZ = added.linear.z / hull.waterplane;
  const lever = hull.pushHeight - hull.massHeight;
  // The whole inertia in pitch and roll, from the periods.
  const pitchInertia = stiffness.pitch * (def.period.pitch / TWO_PI) ** 2;
  const rollInertia = stiffness.roll * (def.period.roll / TWO_PI) ** 2;
  const rollMoment = new Float64Array(2 * sea.count);
  for (let i = 0; i < sea.count; i++) {
    const kx = ahead({ x: sea.kx[i]!, y: sea.ky[i]!, z: 0 });
    const ky = port({ x: sea.kx[i]!, y: sea.ky[i]!, z: 0 });
    const w = sea.w[i]!;
    const met = w - kx * speed;
    const felt = Math.exp(-sea.k[i]! * hull.column) * sinc(0.5 * kx * hull.dx);
    const ec = felt * sinc((0.5 * ky * B * cwp) / ny);
    const es = felt * sinc(0.5 * ky * B * cwp);
    // Push of a wave of 1 m, real and imaginary, relative to its phase under the centre of mass.
    let zr = 0;
    let zi = 0;
    let kr = 0;
    let ki = 0;
    let mr = 0;
    let mi = 0;
    for (let s = 0; s < nx; s++) {
      const x = hull.x[s]!;
      const f = (push * hull.area[s]! * ec) / ny;
      for (let c = 0; c < ny; c++) {
        const y = ((c + 0.5) / ny - 0.5) * hull.breadth[s]!;
        const cos = f * Math.cos(kx * x + ky * y);
        const sin = f * Math.sin(kx * x + ky * y);
        // Its slope pushes the column aside, under the centre of mass.
        const aside = hull.column * lever;
        zr += cos;
        zi += sin;
        kr += y * cos - aside * ky * sin;
        ki += y * sin + aside * ky * cos;
        mr += -x * cos + aside * kx * sin;
        mi += -x * sin - aside * kx * cos;
      }
      const cos = es * hull.area[s]! * Math.cos(kx * x);
      const sin = es * hull.area[s]! * Math.sin(kx * x);
      const fr = w * dampZ * sin - w * w * massZ * cos;
      const fi = -w * dampZ * cos - w * w * massZ * sin;
      zr += fr;
      zi += fi;
      mr -= x * fr;
      mi -= x * fi;
    }
    // Pitch stands alone; heave follows it by the speed; roll stands alone. All turn as exp(-i met t).
    const at = 6 * i;
    divide(mr, mi, stiffness.pitch - met * met * pitchInertia, -met * damping.pitch, out.parts, at + 4);
    const pr = out.parts[at + 4]!;
    const pi = out.parts[at + 5]!;
    const br = damping.heave * speed;
    const bi = -met * (added.linear.z - added.linear.y) * speed;
    divide(zr - (br * pr - bi * pi), zi - (br * pi + bi * pr), stiffness.heave - met * met * (mass + added.linear.z), -met * damping.heave, out.parts, at);
    out.met[i] = met;
    rollMoment[2 * i] = kr;
    rollMoment[2 * i + 1] = ki;
  }
  const steady = 1 + (def.damping.rollWithSpeed * Math.abs(speed)) / Math.sqrt(hull.water.gravity * def.waterline.length);
  let rate = 0;
  for (let round = 0; round < ROLL_ROUNDS; round++) {
    // The linear damping that takes as much out of an irregular roll of this strength.
    const b = damping.roll * (steady + def.damping.rollQuadratic * Math.sqrt(8 / Math.PI) * rate);
    let square = 0;
    for (let i = 0; i < sea.count; i++) {
      const met = out.met[i]!;
      const at = 6 * i + 2;
      divide(rollMoment[2 * i]!, rollMoment[2 * i + 1]!, stiffness.roll - met * met * rollInertia, -met * b, out.parts, at);
      square += 0.5 * (met * sea.a[i]!) ** 2 * (out.parts[at]! ** 2 + out.parts[at + 1]! ** 2);
    }
    rate = 0.5 * (rate + Math.sqrt(square));
  }
  return out;
}

/** (a + ib) / (c + id) into `out` at `n`. */
function divide(a: number, b: number, c: number, d: number, out: Float64Array, n: number): void {
  const square = c * c + d * d;
  out[n] = (a * c + b * d) / square;
  out[n + 1] = (b * c - a * d) / square;
}

/** Where the swell has her now: `sea` as `aimSea` gives it at her place and this moment, with the calm of that place. */
export function swellPose(answer: SwellAnswer, sea: Sea, out: Swayed): Swayed {
  out.heave = out.roll = out.pitch = out.heaveRate = out.rollRate = out.pitchRate = 0;
  const r = answer.parts;
  for (let i = 0; i < sea.count; i++) {
    const c = sea.a[i]! * Math.cos(sea.phase[i]!);
    const s = sea.a[i]! * Math.sin(sea.phase[i]!);
    const met = answer.met[i]!;
    const n = 6 * i;
    out.heave += r[n]! * c - r[n + 1]! * s;
    out.roll += r[n + 2]! * c - r[n + 3]! * s;
    out.pitch += r[n + 4]! * c - r[n + 5]! * s;
    out.heaveRate += met * (r[n]! * s + r[n + 1]! * c);
    out.rollRate += met * (r[n + 2]! * s + r[n + 3]! * c);
    out.pitchRate += met * (r[n + 4]! * s + r[n + 5]! * c);
  }
  return out;
}

/** Her attitude when she lies `q` in still water. Turns are small: their order does not matter. */
export const swayedAttitude = (q: Quat, s: Swayed): Quat => quat.normalize(quat.mul(q, quat.fromRotVec({ x: -s.pitch, y: s.roll, z: 0 })));
/** Her turning in the vessel's axes, beside what her course gives. */
export const swayedTurn = (s: Swayed): Vec3 => ({ x: -s.pitchRate, y: s.rollRate, z: 0 });

/** The attitude `q` with the deck laid level under `up` and the bow where it points: how she would lie in still water. */
export const levelled = (q: Quat, up: Vec3): Quat => quat.normalize(quat.mul(quat.fromTo(quat.rotate(q, v3.unitZ()), up), q));

/** What `q` differs from her attitude in still water, `still`: rolled and pitched. */
export function swayOf(still: Quat, q: Quat): { roll: number; pitch: number } {
  const turn = quat.toRotVec(quat.mul(quat.conj(still), q));
  return { roll: turn.y, pitch: -turn.x };
}

/** Knots of the table of answers: course, rad; speed, m/s; place, m. */
const COURSE_STEP = DEG;
const SPEED_STEP = 0.25;
const PLACE_STEP = 2000;
const MOST_ANSWERS = 2000;

/**
 * ANSWERS KEPT FOR A SHIP THAT TRAVELS. They are worked out at the knots of a table, never for the ship that asks first, so two
 * machines hold the same; between knots of course and speed they are blended, so a ship on a bend or slowing down does not jump.
 */
export class SwellAnswers {
  private readonly kept = new Map<string, SwellAnswer>();
  private readonly sea: Sea;

  constructor(
    private readonly hull: Hull,
    private readonly swell: readonly SwellComponent[],
    private readonly gravity: number,
    private readonly radius: number,
  ) {
    this.sea = newSea(swell.length);
  }

  /** For a ship over the unit direction `n` that heads along `course` (unit, level), both body-fixed. */
  at(n: Vec3, course: Vec3, speed: number, out: SwellAnswer): SwellAnswer {
    const cells = this.radius / PLACE_STEP;
    const cx = Math.round(n.x * cells);
    const cy = Math.round(n.y * cells);
    const cz = Math.round(n.z * cells);
    const up = v3.normalize({ x: cx, y: cy, z: cz });
    const east = Math.hypot(up.x, up.y) > 1e-6 ? v3.normalize({ x: -up.y, y: up.x, z: 0 }) : v3.unitX();
    const north = v3.cross(up, east);
    const there = quat.rotate(quat.fromTo(n, up), course);
    const psi = Math.atan2(v3.dot(there, east), v3.dot(there, north)) / COURSE_STEP;
    const sp = speed / SPEED_STEP;
    const psi0 = Math.floor(psi);
    const sp0 = Math.floor(sp);
    out.parts.fill(0);
    out.met.fill(0);
    for (let a = 0; a <= 1; a++) {
      for (let b = 0; b <= 1; b++) {
        const part = clamp(a === 0 ? 1 - (psi - psi0) : psi - psi0, 0, 1) * clamp(b === 0 ? 1 - (sp - sp0) : sp - sp0, 0, 1);
        if (part === 0) continue;
        const turn = (((psi0 + a) % 360) + 360) % 360;
        const key = `${cx},${cy},${cz},${turn},${sp0 + b}`;
        let knot = this.kept.get(key);
        if (knot === undefined) {
          const angle = turn * COURSE_STEP;
          const forward = v3.addScaled(v3.scale(north, Math.cos(angle)), east, Math.sin(angle));
          aimSea(this.sea, this.swell, this.gravity, this.radius, up, quat.fromBasis(v3.cross(forward, up), forward, up), 0, 1);
          knot = answerSwell(this.hull, this.sea, (sp0 + b) * SPEED_STEP, newAnswer(this.sea.count));
          if (this.kept.size >= MOST_ANSWERS) this.kept.clear();
          this.kept.set(key, knot);
        }
        for (let i = 0; i < out.parts.length; i++) out.parts[i] = out.parts[i]! + part * knot.parts[i]!;
        for (let i = 0; i < out.met.length; i++) out.met[i] = out.met[i]! + part * knot.met[i]!;
      }
    }
    return out;
  }
}
