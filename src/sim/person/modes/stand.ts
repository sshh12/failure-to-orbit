/** ON THE FEET. What moves a person is grip: one budget for setting off, stopping, turning and for what the floor itself does. */
import { v3 } from '@/core/math/vec3';
import { newClosest, newPiece, pieceDistance, SEGMENT } from '../../vessel/collide/convex';
import { GROUND, lower, newFloor, overGround, SOLE, soles, speedOf, travel, type Floor } from '../mover';
import type { Stride } from '../stride';
import { air, leap } from './air';

/** People nearer to each other than this part, m, at this speed, m/s. */
export const PARTED = 0.5;
export const PARTING = 1;
/** Seconds of running straight on from running to sprinting. */
const WIND_UP = 3;
/** How far ahead a walker looks for an edge at most, m. */
export const FORESIGHT = 1.6;
/** Share of the speed that water at the depth of swimming takes. */
const WADING = 0.6;

const floor = newFloor();
const ahead = newFloor();

export function stand(s: Stride): void {
  const { p, w, near, size, rules, dt } = s;
  // The floor the feet are on now: it may have been taken away, or tilted.
  const held = soles(near, size, 0, 0, 0, size.snap, floor);
  if (!held || floor.nz < size.walkable || s.weight < rules.weight.letGo) {
    p.mode = 'air';
    air(s);
    return;
  }
  w.grounded = true;
  w.floor = floor.piece;
  w.nx = floor.nx;
  w.ny = floor.ny;
  w.nz = floor.nz;
  push(s, floor);
  if (s.input.jump) {
    leap(s);
    air(s);
    return;
  }
  travel(w, near, size, dt, true);
  p.timers.coyote = rules.speed.coyote;
  if (!w.grounded) p.mode = 'air';
}

/** Friction of the floor, and whether water lies on it. */
function gripOf(s: Stride, piece: number): { mu: number; soft: boolean; deep: number } {
  const g = s.near.ground;
  const index = piece === GROUND ? g.surface : s.near.source[piece]!.surface;
  const def = s.world.surfaces[index];
  const deep = g.known ? Math.max(0, g.water - Math.max(0, overGround(g, 0, 0, 0))) : 0;
  if (!def) return { mu: 0.6, soft: true, deep };
  return { mu: deep > 0 ? def.frictionWet : def.friction, soft: def.soft !== undefined, deep };
}

function push(s: Stride, on: Floor): void {
  const { p, w, near, rules, dt, pull, input } = s;
  const { mu, soft, deep } = gripOf(s, on.piece);
  const under = speedOf(near, on.piece, 0, 0, 0);
  const vx = w.vx - under.x;
  const vy = w.vy - under.y;
  const wading = 1 - WADING * Math.min(1, deep / rules.swim.depth);
  const running = input.run && s.mayRun;
  const want = s.wanted(running ? sprint(s, vx, vy, soft) : undefined);
  want.x *= wading;
  want.y *= wading;
  const apart = part(s);
  // Somebody who runs may go over an edge, but nobody is pushed over one.
  const daring = running || input.jump;
  if (daring) mindTheEdge(s, apart, vx, vy, mu);
  want.x += apart.x;
  want.y += apart.y;
  if (!daring) mindTheEdge(s, want, vx, vy, mu);
  // Thrown about harder than feet hold, one is carried off, unless a hand has hold of something.
  const carried = p.k > rules.sway.noRun && !(input.grip && inReach(s, rules.sway.rail));
  const most = (carried ? Math.min(mu, rules.sway.noRun) : mu) * s.weight * dt;
  let fx = want.x - vx - pull.x * dt;
  let fy = want.y - vy - pull.y * dt;
  const f = Math.sqrt(fx * fx + fy * fy);
  if (f > most) {
    fx *= most / f;
    fy *= most / f;
  }
  w.vx += fx + pull.x * dt;
  w.vy += fy + pull.y * dt;
}

/** Whoever runs straight on over something hard gets faster, up to a sprint; a bend costs it again. */
function sprint(s: Stride, vx: number, vy: number, soft: boolean): number {
  const { run, sprint: top } = s.pace;
  if (soft || top <= run) return run;
  const dir = s.wanted(1);
  const l = Math.sqrt(dir.x * dir.x + dir.y * dir.y);
  if (l < 0.99) return run;
  const along = (vx * dir.x + vy * dir.y) / l;
  return along < 0.98 * run ? run : Math.min(top, Math.max(run, along) + ((top - run) / WIND_UP) * s.dt);
}

/**
 * Walking does not go over an edge with a drop: the part of the wish that leads out over it is left out, early enough to stop. A run
 * or a jump goes.
 */
function mindTheEdge(s: Stride, want: { x: number; y: number }, vx: number, vy: number, mu: number): void {
  const { rules, near, size } = s;
  for (let round = 0; round < 3; round++) {
    const l = Math.sqrt(want.x * want.x + want.y * want.y);
    if (l < 1e-6) return;
    const dx = want.x / l;
    const dy = want.y / l;
    const along = Math.max(0, vx * dx + vy * dy);
    const far = Math.min(FORESIGHT, rules.edge.ahead + (along * along) / (2 * mu * s.weight));
    const x = dx * far;
    const y = dy * far;
    if (lower(near, x, y, size.step + 0.01, 0.01, size.step + rules.edge.drop, ahead) || bridged(s, x, y)) return;
    const [ox, oy] = outward(s, x, y, dx, dy);
    const k = want.x * ox + want.y * oy;
    if (k <= 1e-6) break;
    want.x -= ox * k;
    want.y -= oy * k;
  }
  want.x = 0;
  want.y = 0;
}

/** A gap no wider than the soles, with a floor behind it as near in height as an edge that may be walked down: feet pass over it. */
function bridged(s: Stride, x: number, y: number): boolean {
  const { near, size, rules } = s;
  const below = size.step + rules.edge.drop;
  if (!lower(near, x, y, size.step + SOLE, SOLE, below, ahead)) return false;
  const l = Math.sqrt(ahead.nx * ahead.nx + ahead.ny * ahead.ny);
  if (l < 1e-6) return false;
  // From the edge the sole rests on straight across to where the other one must be.
  const across = (2 * SOLE - SOLE * l + 0.01) / l;
  return lower(near, x + ahead.nx * across, y + ahead.ny * across, size.step + 0.01, 0.01, below, ahead);
}

const probe = newPiece();
probe.kind = SEGMENT;
const hit = newClosest();

/** Level direction away from the nearest piece to a place beside it at the height of the soles; the way there when nothing is near. */
function outward(s: Stride, x: number, y: number, dx: number, dy: number): [number, number] {
  const { near } = s;
  probe.cx = x;
  probe.cy = y;
  probe.cz = -0.05;
  let best = Infinity;
  let ox = dx;
  let oy = dy;
  for (let i = 0; i < near.n; i++) {
    const d = pieceDistance(near.pieces[i]!, probe, hit);
    const l = Math.sqrt(hit.nx * hit.nx + hit.ny * hit.ny);
    if (d >= best || l < 0.3) continue;
    best = d;
    ox = hit.nx / l;
    oy = hit.ny / l;
  }
  return [ox, oy];
}

/** People who stand in each other walk apart. It is no collision, so nobody can block a door. */
function part(s: Stride): { x: number; y: number } {
  const way = { x: 0, y: 0 };
  const { right, ahead: north, up } = s.axes;
  for (const o of s.world.others(s.p.frame, s.p.p, PARTED)) {
    const d = v3.sub(s.p.p, o.p);
    const x = d.x * right.x + d.y * right.y + d.z * right.z;
    const y = d.x * north.x + d.y * north.y + d.z * north.z;
    const z = d.x * up.x + d.y * up.y + d.z * up.z;
    const l = Math.sqrt(x * x + y * y);
    if (l >= PARTED || Math.abs(z) > s.size.h) continue;
    if (l < 1e-6) {
      // On the very same spot: both sides know who of the two goes which way.
      way.x += s.p.id < o.id ? -PARTING : PARTING;
      continue;
    }
    way.x += (x / l) * PARTING;
    way.y += (y / l) * PARTING;
  }
  return way;
}

/** Something to hold on to at the height of the hands. */
function inReach(s: Stride, reach: number): boolean {
  const { near, size } = s;
  probe.cx = 0;
  probe.cy = 0;
  probe.cz = 0.6 * size.h;
  for (let i = 0; i < near.n; i++) if (pieceDistance(near.pieces[i]!, probe, hit) <= size.r + reach && Math.abs(hit.nz) < 0.7) return true;
  return false;
}
