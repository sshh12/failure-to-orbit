/** OFF THE FLOOR: jumping, falling, thrown about without weight. Free flight, exact at any length of step, until a floor is met. */
import { travel } from '../mover';
import type { Stride } from '../stride';

/** Push off: from a floor, or just after it was left. */
export function leap(s: Stride): void {
  s.w.vz = s.pace.jump;
  s.w.grounded = false;
  s.p.mode = 'air';
  s.p.timers.coyote = 0;
  s.out.jumped = true;
}

export function air(s: Stride): void {
  const { p, w, input, dt } = s;
  if (input.jump && p.timers.coyote > 0) leap(s);
  p.timers.coyote = Math.max(0, p.timers.coyote - dt);
  steer(s);
  const { first, second } = s.halves();
  w.vx += first.x;
  w.vy += first.y;
  w.vz += first.z;
  travel(w, s.near, s.size, dt, s.weight > s.rules.weight.stand);
  if (w.grounded) {
    p.mode = 'stand';
    s.out.landed = true;
    return;
  }
  w.vx += second.x;
  w.vy += second.y;
  w.vz += second.z;
}

/** A little steering, never beyond the speed asked for. Not physics: it keeps a mistimed jump playable. */
function steer(s: Stride): void {
  const { w, input } = s;
  if (input.moveX === 0 && input.moveY === 0) return;
  const want = s.wanted();
  const dx = want.x - w.vx;
  const dy = want.y - w.vy;
  const l = Math.sqrt(dx * dx + dy * dy);
  if (l < 1e-9) return;
  const k = Math.min(1, (s.rules.speed.airSteer * s.dt) / l);
  w.vx += dx * k;
  w.vy += dy * k;
}
