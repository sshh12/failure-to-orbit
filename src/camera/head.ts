/** The head of somebody in a seat: strapped at the hips, free at the neck. */
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { approach } from './cameraMath';

/** Head -> seat for a look so far to the right and up, rad. */
export const turnedHead = (yaw: number, pitch: number): Quat => quat.mul(quat.fromAxisAngle(v3.unitY(), -yaw), quat.fromAxisAngle(v3.unitX(), pitch));

/** How far the head is out of its place, m, in the axes the acceleration is given in. */
export class HeadSway {
  /** What the body has settled into, m/s^2. */
  private settled: Vec3 | null = null;
  private off = v3.zero();
  private vel = v3.zero();

  /** `gain`: m per m/s^2 of a change; `max`: m. */
  constructor(
    private readonly gain = 0.004,
    private readonly max = 0.05,
  ) {}

  reset(): void {
    this.settled = null;
    this.off = v3.zero();
    this.vel = v3.zero();
  }

  step(accel: Vec3, dt: number): Vec3 {
    if (this.settled === null) this.settled = v3.clone(accel);
    if (dt <= 0) return this.off;
    this.settled = v3.lerp(this.settled, accel, approach(dt, 1.2));
    // The head lags behind CHANGES of acceleration, and the seat gives a little under a lasting one.
    let target = v3.add(v3.scale(v3.sub(accel, this.settled), -this.gain), v3.scale(this.settled, -this.gain * 0.08));
    const len = v3.len(target);
    if (len > this.max) target = v3.scale(target, this.max / len);
    // Critically damped spring, omega = 14 rad/s, in sub-steps small enough to stay stable.
    const omega = 14;
    const n = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      const acc = v3.sub(v3.scale(v3.sub(target, this.off), omega * omega), v3.scale(this.vel, 2 * omega));
      this.vel = v3.addScaled(this.vel, acc, h);
      this.off = v3.addScaled(this.off, this.vel, h);
    }
    return this.off;
  }
}
