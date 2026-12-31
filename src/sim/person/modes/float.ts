/**
 * AFLOAT. Without weight a body is a ball about its hips. Indoors hands move it, off whatever is near; outdoors a pack does, by speeds
 * against the thing it is at, so that a hand let go stands still beside a ship and not in space. Outdoors everybody is on a line to it.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { Person, SuitDef } from '@/core/contracts/person';
import { v3 } from '@/core/math/vec3';
import { newClosest, newPiece, pieceDistance, SEGMENT } from '../../vessel/collide/convex';
import { HIPS, onFeet } from '../afloat';
import { frameOfTheLoose, type Neighbourhood } from '../frames';
import { lower, newFloor, overGround, SOLE, travel, type Near } from '../mover';
import type { Stride } from '../stride';
import { waterOver } from './swim';

/** What is this near is what a floating person is at, m; another thing has to be nearer by this much to become it, m. */
const AT = 200;
const NEARER = 5;
/** With haste a pack goes so many times as fast. */
const HASTE = 5;
/** Where there is weight again: the legs go down to a floor this near, m, once the body is within this of upright (cosine). */
const LEGS = 0.6;
const UPRIGHT = 0.866;
/** The line gives like a spring: so many metres past its length it pulls twice as hard. */
const GIVES = 10;
/** It brings nobody back faster than this, m/s. */
const REELS = 1;

const ball = newPiece();
ball.kind = SEGMENT;
const hit = newClosest();
const floor = newFloor();

/** The frame of somebody afloat: the nearest craft, which is also what their pack stops against. */
export function frameAfloat(p: Person, near: Neighbourhood, body: string): FrameRef {
  const mine = p.frame.kind === 'part' ? near.outside(p.frame, p.p) : Infinity;
  if (mine === 0) return p.frame;
  const other = near.craftAt(p.frame, p.p, mine > AT ? AT : Math.max(0, mine - NEARER));
  return other ?? (mine > AT ? frameOfTheLoose(p, near, body) : p.frame);
}

/** Something solid is no farther than `reach` from the skin of the ball. */
function inReach(near: Near, r: number, reach: number): boolean {
  if (near.ground.known && overGround(near.ground, 0, 0, r) <= r + reach) return true;
  ball.cz = r;
  ball.margin = ball.bound = r;
  for (let i = 0; i < near.n; i++) if (pieceDistance(near.pieces[i]!, ball, hit) <= reach) return true;
  return false;
}

/** The line is taut: the way back along it, in the axes of the body, and how far past its length they are, m. */
function lineOf({ p, axes, rules, world }: Stride): { back: { x: number; y: number; z: number }; past: number } | null {
  const past = p.frame.kind === 'part' ? world.outside(p.frame, p.p) - rules.tether.length : 0;
  if (past <= 0) return null;
  const to = v3.scale(v3.normalize(p.p), -1);
  return { back: { x: v3.dot(axes.right, to), y: v3.dot(axes.ahead, to), z: v3.dot(axes.up, to) }, past };
}
type Line = ReturnType<typeof lineOf>;
const homewards = ({ w }: Stride, { back }: NonNullable<Line>): number => w.vx * back.x + w.vy * back.y + w.vz * back.z;

/** The change of speed the hands or the pack make in this step. */
function push(s: Stride, falls: boolean, line: Line): void {
  const { p, w, input, rules, dt, world, near, size } = s;
  const l = Math.sqrt(input.moveX * input.moveX + input.moveY * input.moveY + input.moveZ * input.moveZ);
  const suit = p.body.suit === null ? null : (world.gear(p.body.suit) as SuitDef | null);
  const packed = suit !== null && suit.packAccel > 0 && p.body.pack > 0 && world.room(p.frame, p.p) === null;
  const asks = l > 0 && !input.stop;
  const free = p.frame.kind === 'orbit';
  const top = packed ? (input.run ? HASTE : 1) : rules.float.speed;
  let most: number;
  if (packed) {
    // Against weight it only steers, and with nothing near there is no standing still.
    if (!asks && (falls || free)) return;
    // (A line that brings them back does it for nothing.)
    if (!asks && line !== null && homewards(s, line) >= 0) return;
    most = Math.min(suit.packAccel * dt, p.body.pack);
  } else {
    if (falls || free) return;
    most = (inReach(near, size.r, rules.float.near) ? rules.float.push : world.room(p.frame, p.p) === null ? 0 : rules.float.anywhere) * dt;
  }
  const k = asks ? top / Math.max(1, l) : 0;
  let dx = k * input.moveX - w.vx;
  let dy = k * input.moveY - w.vy;
  let dz = k * input.moveZ - w.vz;
  if (free) {
    dx = (input.moveX / l) * most;
    dy = (input.moveY / l) * most;
    dz = (input.moveZ / l) * most;
  }
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (d === 0) return;
  const share = Math.min(1, most / d);
  w.vx += dx * share;
  w.vy += dy * share;
  w.vz += dz * share;
  if (packed) p.body.pack = Math.max(0, p.body.pack - d * share);
}

/** Beyond its length the line pulls back whoever is on it. */
function pullBack(s: Stride, line: NonNullable<Line>): void {
  const { w, rules, dt } = s;
  const { back, past } = line;
  const short = REELS - homewards(s, line);
  if (short <= 0) return;
  const dv = Math.min(short, rules.tether.pull * (1 + past / GIVES) * dt);
  w.vx += back.x * dv;
  w.vy += back.y * dv;
  w.vz += back.z * dv;
}

export function float(s: Stride): void {
  const { p, w, near, size, rules, dt, pull } = s;
  const weight = Math.sqrt(pull.x * pull.x + pull.y * pull.y + pull.z * pull.z);
  const falls = weight > rules.weight.stand;
  const { first, second } = s.halves();
  w.vx += first.x;
  w.vy += first.y;
  w.vz += first.z;
  const line = lineOf(s);
  push(s, falls, line);
  if (line !== null) pullBack(s, line);
  travel(w, near, size, dt, false);
  w.vx += second.x;
  w.vy += second.y;
  w.vz += second.z;
  if (!falls || s.weight < UPRIGHT * weight) return;
  const floored = lower(near, w.x, w.y, w.z + size.r, SOLE, LEGS + size.r - SOLE, floor);
  // (The sea bears whoever has their legs under them.)
  if (!floored && waterOver(near) <= 0) return;
  // On the feet from here: the soles on the floor when it is nearer than legs are long.
  onFeet(p);
  if (floored) p.p = v3.addScaled(p.p, p.up, Math.max(0, HIPS - SOLE - floor.depth));
  p.mode = 'air';
}
