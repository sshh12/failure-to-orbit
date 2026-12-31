/** KNOCKED OVER: thrown about like anybody in the air, sliding where there is a floor, and nothing the hands ask counts until it is over. */
import type { Person, PersonRules } from '@/core/contracts/person';
import { v3 } from '@/core/math/vec3';
import { onFeet } from '../afloat';
import { begin, gettingUp } from '../hold';
import { newFloor, soles, speedOf, travel } from '../mover';
import type { Stride } from '../stride';

/** Friction of clothes and gear on any floor. */
const SLIDES = 0.5;
/** Seconds without running after a blow that hurts. */
const HURT_FOR = 10;

const floor = newFloor();

export function fallDown(p: Person): void {
  onFeet(p);
  p.mode = 'down';
  p.hold = null;
  p.timers.still = p.timers.tip = p.timers.coyote = 0;
}

/** What a blow at `speed`, m/s, does: 0 nothing, 1 the end, between them hurt, and from `fallsAt` on they fall. */
export function hurtBy(speed: number, { fall }: PersonRules): number {
  return speed <= fall.fine ? 0 : Math.min(1, (speed - fall.fine) / (fall.down - fall.fine));
}
const fallsAt = ({ fall }: PersonRules): number => (fall.hurt - fall.fine) / (fall.down - fall.fine);

/** They are hurt so much. Whoever sits stays in their seat, and nobody lies down in deep water: it bears them. */
export function hurt(p: Person, much: number, rules: PersonRules): void {
  p.body.hurt = Math.max(p.body.hurt, much);
  p.timers.hurt = HURT_FOR;
  if (much > fallsAt(rules) && p.mode !== 'station' && p.mode !== 'swim') fallDown(p);
}

export function down(s: Stride): void {
  const { p, w, near, size, dt, rules, pull } = s;
  let vx = 0;
  let vy = 0;
  if (w.vz <= rules.speed.snap && s.weight > rules.weight.letGo && soles(near, size, 0, 0, 0, SLIDES * size.snap, floor) && floor.nz >= size.walkable) {
    w.grounded = true;
    w.floor = floor.piece;
    w.nx = floor.nx;
    w.ny = floor.ny;
    w.nz = floor.nz;
    const under = speedOf(near, floor.piece, 0, 0, 0);
    vx = under.x;
    vy = under.y;
    w.vx += pull.x * dt;
    w.vy += pull.y * dt;
    const [dx, dy] = [w.vx - vx, w.vy - vy];
    const l = Math.sqrt(dx * dx + dy * dy);
    const keep = l < 1e-9 ? 0 : Math.max(0, l - SLIDES * s.weight * dt) / l;
    w.vx = vx + dx * keep;
    w.vy = vy + dy * keep;
    travel(w, near, size, dt, true);
  } else {
    const { first, second } = s.halves();
    w.vx += first.x;
    w.vy += first.y;
    w.vz += first.z;
    travel(w, near, size, dt, s.weight > rules.weight.stand);
    if (w.grounded) s.out.landed = true;
    else {
      w.vx += second.x;
      w.vy += second.y;
      w.vz += second.z;
    }
  }
  const slow = v3.len({ x: w.vx - vx, y: w.vy - vy, z: w.grounded ? 0 : w.vz }) < rules.down.still;
  p.timers.still = slow ? p.timers.still + dt : 0;
  if (p.timers.still >= rules.down.for - 1e-9) begin(p, gettingUp());
}
