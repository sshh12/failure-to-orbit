/** IN THE WATER: what floats comes up to where the chest is just under it, and arms and legs pull it along. */
import type { SuitDef } from '@/core/contracts/person';
import { newFloor, SOLE, soles, travel, type Near } from '../mover';
import type { Stride } from '../stride';

/** Chest over soles, and how far under the water it comes to rest, m. */
const CHEST = 1.25;
const UNDER = 0.35;
/** How hard the water brings somebody there: 1/s^2, 1/s, and what it can do beyond carrying them, m/s^2. */
const SPRING = 4;
const DRAG = 4;
const LIFT = 2;
/** How it stops whoever comes in fast, 1/m. */
const STOPS = 0.3;
/** So much shallower than where swimming begins one stands again, m. */
const SHALLOWER = 0.1;
/** Share of the speed that is left to somebody in a suit. */
const SUITED = 0.5;

const floor = newFloor();

/** Height of the water over the soles, m; negative: they are over it. -Infinity where there is none, or nobody knows. */
export const waterOver = ({ ground: g }: Near): number => (g.known && g.water > 0 ? g.water - g.gap / Math.max(0.1, g.nz) : -Infinity);

export function swim(s: Stride): void {
  const { p, w, near, size, rules, dt, world } = s;
  const deep = waterOver(near);
  if (deep === -Infinity || (soles(near, size, 0, 0, 0, SOLE, floor) && floor.nz >= size.walkable && deep - floor.depth < rules.swim.depth - SHALLOWER)) {
    p.mode = 'air';
    p.timers.water = 0;
    return;
  }
  p.timers.water = Math.max(0, p.timers.water - dt);
  const most = s.weight + LIFT + STOPS * w.vz * w.vz;
  const up = SPRING * (deep - UNDER - CHEST) - DRAG * w.vz;
  w.vz += Math.max(-most, Math.min(most, up)) * dt;
  const suited = p.body.suit !== null && (world.gear(p.body.suit) as SuitDef | null) !== null;
  const want = s.wanted(rules.swim.speed * (suited ? SUITED : 1));
  const dx = want.x - w.vx;
  const dy = want.y - w.vy;
  const l = Math.sqrt(dx * dx + dy * dy);
  const share = l === 0 ? 0 : Math.min(1, ((rules.swim.accel + STOPS * l * l) * dt) / l);
  w.vx += dx * share;
  w.vy += dy * share;
  travel(w, near, size, dt, false);
}
