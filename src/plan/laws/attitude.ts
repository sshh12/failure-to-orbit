/**
 * The nose onto a direction, by the stick. How briskly a craft answers is not known ahead: it is learnt from what each command did, and
 * the rate that is asked for is one that can still be stopped. So the same law turns a full launcher and a capsule.
 *
 * pitch + = nose toward +Z (about +X), yaw + = nose toward +X (about -Z), roll + = about +Y.
 */
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';

/** Share of the learnt acceleration that stopping is planned with. */
const PROFILE_MARGIN = 0.5;
const TAU_ANGLE = 1.2;
const TAU_RATE = 0.4;
const MAX_RATE = 8 * DEG;
/** rad/s^2 of a full stick: the least and the most that is believed, and the first guess. */
const ALPHA_MIN = 0.004;
const ALPHA_MAX = 4;
const ALPHA_START = 0.04;
/** Only a stick beyond this says how the craft answers. */
const LEARN_MIN_COMMAND = 0.3;
const LEARN_GAIN = 0.08;
const DEADBAND_ANGLE = 0.03 * DEG;
const DEADBAND_RATE = 0.02 * DEG;
/** The stick that a steady push (thrust beside the middle of mass) may take, how fast it is learnt, 1/s, and within which error, rad. */
const TRIM_MAX = 0.9;
const TRIM_GAIN = 0.25;
const TRIM_WITHIN = 25 * DEG;
/** What is left of the stick for the roll while the nose needs all of it, and the roll, rad/s, that comes before the nose: it only grows. */
const ROLL_LEAST = 0.2;
const ROLLS = 0.4;

type Three = [number, number, number];

export interface Stick {
  pitch: number;
  yaw: number;
  roll: number;
  /** Angle between the nose and where it is wanted, rad. */
  error: number;
}

export class AttitudeStick {
  private readonly alpha: Three = [ALPHA_START, ALPHA_START, ALPHA_START];
  private readonly trim: Three = [0, 0, 0];
  private before: { w: Three; u: Three } | null = null;

  /** Forget how it answers: after a separation it is another craft. */
  reset(): void {
    this.alpha.fill(ALPHA_START);
    this.trim.fill(0);
    this.before = null;
  }

  /** `dorsal`: where +Z should face as nearly as the nose allows; null leaves the roll alone. */
  update(q: Quat, w: Vec3, nose: Vec3, dorsal: Vec3 | null, dt: number): Stick {
    const rate: Three = [w.x, w.y, w.z];
    if (this.before && dt > 0) {
      const { w: was, u } = this.before;
      for (let i = 0; i < 3; i++) {
        if (Math.abs(u[i]!) < LEARN_MIN_COMMAND) continue;
        const a = (rate[i]! - was[i]!) / dt / u[i]!;
        if (a > 0) this.alpha[i] = Math.min(ALPHA_MAX, Math.max(ALPHA_MIN, this.alpha[i]! + (a - this.alpha[i]!) * LEARN_GAIN));
      }
    }
    const d = quat.rotateInv(q, nose);
    const across = Math.hypot(d.x, d.z);
    const error = Math.atan2(across, d.y);
    const theta: Three = across > 1e-12 ? [(error * d.z) / across, 0, (-error * d.x) / across] : [d.y < 0 ? Math.PI : 0, 0, 0];
    let rolls = false;
    if (dorsal) {
      const h = quat.rotateInv(q, dorsal);
      rolls = Math.hypot(h.x, h.z) > 1e-6;
      if (rolls) theta[1] = Math.atan2(h.x, h.z);
    }
    const u: Three = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      if (i === 1 && !rolls) continue;
      const a = this.alpha[i]!;
      const off = Math.abs(theta[i]!);
      if (off < DEADBAND_ANGLE && Math.abs(rate[i]!) < DEADBAND_RATE) {
        u[i] = this.trim[i]!;
        continue;
      }
      const want = Math.sign(theta[i]!) * Math.min(MAX_RATE, Math.sqrt(2 * PROFILE_MARGIN * a * off), off / TAU_ANGLE);
      let c = (want - rate[i]!) / (a * TAU_RATE);
      if (i !== 1) {
        if (error < TRIM_WITHIN && Math.abs(c) < 1) this.trim[i] = Math.max(-TRIM_MAX, Math.min(TRIM_MAX, this.trim[i]! + c * TRIM_GAIN * dt));
        c += this.trim[i]!;
      }
      u[i] = Math.max(-1, Math.min(1, c));
    }
    // Gimbals that are full of roll do not turn the nose any more.
    const roll = Math.min(1, Math.max(ROLL_LEAST, 1 - Math.max(Math.abs(u[0]), Math.abs(u[2])), Math.abs(rate[1]) / ROLLS));
    u[1] = Math.max(-roll, Math.min(roll, u[1]));
    this.before = { w: rate, u };
    return { pitch: u[0], yaw: -u[2] || 0, roll: u[1], error };
  }
}
