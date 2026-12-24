/**
 * A PERSON AGAINST SOLID THINGS: a capsule that floats a step's height over the soles, and the soles found by a cast downward. Stairs,
 * sills and rubble lower than a step so need no case of their own. Everything is in axes with the person's up as z and the soles at
 * the start of the step as origin, so the Moon, a rolling deck and a lying room are the same to it.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { Vec3 } from '@/core/math/vec3';
import type { GroundHit, NearPiece, SupportWorld } from '../support/types';
import { BOX, HULL, newClosest, newPiece, pieceDistance, ROUND, SEGMENT, transformPiece, type Piece } from '../vessel/collide/convex';
import { passing } from './frames';
import type { Upright } from './heading';

export interface Size {
  r: number;
  h: number;
  step: number;
  /** A floor this far below keeps the feet on it. */
  snap: number;
  /** Cosine of the steepest floor. */
  walkable: number;
}

/** Floors by number: a piece of `Near`, or one of these. */
export const NOTHING = -1;
export const GROUND = -2;

export interface Walker {
  /** Way from where the step began. */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Feet on `floor`, whose normal is (nx, ny, nz). */
  grounded: boolean;
  floor: number;
  nx: number;
  ny: number;
  nz: number;
  /** Greatest speed against anything met, m/s. */
  blow: number;
}

/** The solids and the ground about one person, in the person's axes. */
export interface Near {
  n: number;
  pieces: Piece[];
  /** Box around each piece: x, y, z low then high. */
  bounds: Float64Array;
  source: NearPiece[];
  /** Velocity at the origin, then turning rate, 6 a piece; only read where `moves`. */
  motion: Float64Array;
  moves: boolean[];
  ground: { known: boolean; gap: number; nx: number; ny: number; nz: number; surface: number; water: number; moves: boolean; motion: Float64Array };
}

/** Radius of the sole that is cast down, m, and of the needle that asks what lies behind an edge. */
export const SOLE = 0.1;
const NEEDLE = 0.01;
/** An overlap shallower than this is a touch, m; what is pushed out ends so far away. */
const TOUCH = 1e-4;
const SKIN = 5e-4;
/** A piece counts as the floor before ground this little above it, m: what lies on the ground is what one stands on. */
const LAID = 1e-3;
/** More sub-steps than this are for speeds nobody survives. */
const MOST = 64;

export function newNear(): Near {
  return {
    n: 0, pieces: [], bounds: new Float64Array(0), source: [], motion: new Float64Array(0), moves: [],
    ground: { known: false, gap: 0, nx: 0, ny: 0, nz: 1, surface: 0, water: 0, moves: false, motion: new Float64Array(6) },
  };
}

const rows = new Float64Array(9);
const hit = newClosest();
const under: GroundHit = { z: 0, n: { x: 0, y: 0, z: 1 }, surface: 0, water: 0 };

function boundsOf(p: Piece, out: Float64Array, o: number): void {
  const m = p.margin;
  if (p.kind === HULL) {
    const pts = p.pts!;
    for (let k = 0; k < 3; k++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = k; i < pts.length; i += 3) {
        lo = Math.min(lo, pts[i]!);
        hi = Math.max(hi, pts[i]!);
      }
      out[o + k] = lo - m;
      out[o + 3 + k] = hi + m;
    }
    return;
  }
  const rim = p.kind === ROUND ? Math.max(p.r0, p.r1) : 0;
  const hu = p.kind === BOX ? p.hu : 0;
  const hw = p.kind === BOX ? p.hw : 0;
  const set = (k: number, c: number, a: number, u: number, w: number): void => {
    const e = Math.abs(a) * p.hh + Math.abs(u) * hu + Math.abs(w) * hw + rim * Math.sqrt(Math.max(0, 1 - a * a)) + m;
    out[o + k] = c - e;
    out[o + 3 + k] = c + e;
  };
  set(0, p.cx, p.ax, p.ux, p.wx);
  set(1, p.cy, p.ay, p.uy, p.wy);
  set(2, p.cz, p.az, p.uz, p.wz);
}

/** Velocity and rate given in the frame's axes, turned into the person's. */
function turnMotion(v: Vec3, w: Vec3, out: Float64Array, o: number): boolean {
  for (let k = 0; k < 3; k++) {
    const x = rows[3 * k]!;
    const y = rows[3 * k + 1]!;
    const z = rows[3 * k + 2]!;
    out[o + k] = x * v.x + y * v.y + z * v.z;
    out[o + 3 + k] = x * w.x + y * w.y + z * w.z;
  }
  return v.x !== 0 || v.y !== 0 || v.z !== 0 || w.x !== 0 || w.y !== 0 || w.z !== 0;
}

/**
 * Gather what lies within `wide` sideways and from `low` to `high` along the up of a person at `p`, as it is at the end of the step.
 * `me` and `land`: the person's frame and the body's then.
 */
export function surround(near: Near, support: Pick<SupportWorld, 'gather' | 'ground'>, ref: FrameRef, p: Vec3, axes: Upright, wide: number, low: number, high: number, me: FrameState, land: FrameState | null): void {
  const { right, ahead, up } = axes;
  rows.set([right.x, right.y, right.z, ahead.x, ahead.y, ahead.z, up.x, up.y, up.z]);
  const mid = (low + high) / 2;
  const tall = (high - low) / 2;
  const half = {
    x: (Math.abs(right.x) + Math.abs(ahead.x)) * wide + Math.abs(up.x) * tall,
    y: (Math.abs(right.y) + Math.abs(ahead.y)) * wide + Math.abs(up.y) * tall,
    z: (Math.abs(right.z) + Math.abs(ahead.z)) * wide + Math.abs(up.z) * tall,
  };
  const n = support.gather(ref, { x: p.x + up.x * mid, y: p.y + up.y * mid, z: p.z + up.z * mid }, half, 4, near.source);
  near.n = n;
  if (near.bounds.length < 6 * n) {
    near.bounds = new Float64Array(12 * n);
    near.motion = new Float64Array(12 * n);
  }
  const tx = -(right.x * p.x + right.y * p.y + right.z * p.z);
  const ty = -(ahead.x * p.x + ahead.y * p.y + ahead.z * p.z);
  const tz = -(up.x * p.x + up.y * p.y + up.z * p.z);
  for (let i = 0; i < n; i++) {
    const s = near.source[i]!;
    const q = transformPiece(s.piece, rows, tx, ty, tz, (near.pieces[i] ??= newPiece()));
    boundsOf(q, near.bounds, 6 * i);
    const at = { x: s.v.x + s.w.y * p.z - s.w.z * p.y, y: s.v.y + s.w.z * p.x - s.w.x * p.z, z: s.v.z + s.w.x * p.y - s.w.y * p.x };
    near.moves[i] = turnMotion(at, s.w, near.motion, 6 * i);
  }
  const g = near.ground;
  g.known = support.ground(ref, p, 4, under);
  if (!g.known) return;
  // The hit says where the frame's third axis through the soles meets the plane. That is no height: the axis may lie along the ground.
  g.gap = under.n.z * (p.z - under.z);
  g.nx = right.x * under.n.x + right.y * under.n.y + right.z * under.n.z;
  g.ny = ahead.x * under.n.x + ahead.y * under.n.y + ahead.z * under.n.z;
  g.nz = up.x * under.n.x + up.y * under.n.y + up.z * under.n.z;
  g.surface = under.surface;
  g.water = under.water;
  g.moves = false;
  if (ref.kind !== 'body' && land !== null) {
    const by = passing(land, me, p);
    g.moves = turnMotion(by.v, by.w, g.motion, 0);
  }
}

/** Height of a point over the ground, along the ground's normal. */
export const overGround = (g: Near['ground'], x: number, y: number, z: number): number => g.gap + g.nx * x + g.ny * y + g.nz * z;

const speed = { x: 0, y: 0, z: 0 };
/** Velocity of a floor or wall at a place. */
export function speedOf(near: Near, piece: number, x: number, y: number, z: number): { x: number; y: number; z: number } {
  const moves = piece === GROUND ? near.ground.moves : piece >= 0 && near.moves[piece]!;
  if (!moves) {
    speed.x = speed.y = speed.z = 0;
    return speed;
  }
  const m = piece === GROUND ? near.ground.motion : near.motion;
  const o = piece === GROUND ? 0 : 6 * piece;
  const p = m[o + 3]!;
  const q = m[o + 4]!;
  const r = m[o + 5]!;
  speed.x = m[o]! + q * z - r * y;
  speed.y = m[o + 1]! + r * x - p * z;
  speed.z = m[o + 2]! + p * y - q * x;
  return speed;
}

export interface Floor {
  piece: number;
  /** How far the ball went down. */
  depth: number;
  nx: number;
  ny: number;
  nz: number;
}
export const newFloor = (): Floor => ({ piece: NOTHING, depth: 0, nx: 0, ny: 0, nz: 1 });

const ball = newPiece();
ball.kind = SEGMENT;

/** Lower a ball until it touches: each round goes as far as nothing can be met, by the distance to every piece. False: nothing within `reach`. */
export function lower(near: Near, x: number, y: number, z: number, r: number, reach: number, out: Floor): boolean {
  ball.margin = ball.bound = r;
  ball.cx = x;
  ball.cy = y;
  const { bounds, ground: g } = near;
  let depth = 0;
  for (let round = 0; round < 12; round++) {
    ball.cz = z - depth;
    let free = Infinity;
    for (let i = 0; i < near.n; i++) {
      const o = 6 * i;
      if (bounds[o]! > x + r || bounds[o + 3]! < x - r || bounds[o + 1]! > y + r || bounds[o + 4]! < y - r || bounds[o + 2]! > ball.cz + r || bounds[o + 5]! < z - reach - r) continue;
      const d = pieceDistance(near.pieces[i]!, ball, hit);
      // A face that does not look up is no floor.
      if (hit.nz <= 1e-6) continue;
      const t = d <= TOUCH ? 0 : d / hit.nz;
      if (t < free) {
        free = t;
        out.piece = i;
        out.nx = hit.nx;
        out.ny = hit.ny;
        out.nz = hit.nz;
      }
    }
    if (g.known && g.nz > 1e-6) {
      const t = Math.max(0, (overGround(g, x, y, ball.cz) - r) / g.nz);
      if (t < free - LAID) {
        free = t;
        out.piece = GROUND;
        out.nx = g.nx;
        out.ny = g.ny;
        out.nz = g.nz;
      }
    }
    depth += free;
    if (!(depth <= reach)) return false;
    if (free < TOUCH) break;
  }
  out.depth = depth;
  return true;
}

const behind = newFloor();

/** The floor under the soles at a place: from a step above them to `below` under them. `out.depth` becomes the height of the floor over z. */
export function soles(near: Near, size: Size, x: number, y: number, z: number, below: number, out: Floor): boolean {
  const top = z + size.step + SOLE;
  if (!lower(near, x, y, top, SOLE, size.step + below + 0.002, out)) return false;
  if (out.nz < 0.999) {
    // An edge or a slope: what is the face just behind it like?
    const l = Math.sqrt(out.nx * out.nx + out.ny * out.ny) || 1;
    const inward = (SOLE * Math.sqrt(Math.max(0, 1 - out.nz * out.nz)) + 2 * NEEDLE) / l;
    if (lower(near, x - out.nx * inward, y - out.ny * inward, top - SOLE + NEEDLE, NEEDLE, size.step + below + SOLE, behind) && behind.nz > out.nz) {
      out.nx = behind.nx;
      out.ny = behind.ny;
      out.nz = behind.nz;
    }
  }
  out.depth = size.step - out.depth;
  return true;
}

const trunk = newPiece();
trunk.kind = SEGMENT;
trunk.ax = 0;
trunk.ay = 0;
trunk.az = 1;
trunk.wy = 1;
trunk.wz = 0;

interface Overlap {
  piece: number;
  /** Negative: how deep. */
  depth: number;
  /** Height of the thing over the soles where it touches. */
  high: number;
  nx: number;
  ny: number;
  nz: number;
}
const worst: Overlap = { piece: NOTHING, depth: 0, high: 0, nx: 0, ny: 0, nz: 0 };

function setTrunk(size: Size, x: number, y: number, z: number): void {
  trunk.margin = size.r;
  trunk.hh = Math.max(0, (size.h - size.step - 2 * size.r) / 2);
  trunk.bound = trunk.hh + size.r;
  trunk.cx = x;
  trunk.cy = y;
  trunk.cz = z + size.step + size.r + trunk.hh;
}

/** The deepest overlap of the body with anything, into `worst`; `ceilings`: only with what is over it. */
function deepest(near: Near, size: Size, x: number, y: number, z: number, ceilings: boolean): boolean {
  setTrunk(size, x, y, z);
  const { bounds, ground: g } = near;
  const r = size.r;
  const lo = trunk.cz - trunk.bound;
  const hi = trunk.cz + trunk.bound;
  worst.piece = NOTHING;
  worst.depth = -TOUCH;
  for (let i = 0; i < near.n; i++) {
    const o = 6 * i;
    if (bounds[o]! > x + r || bounds[o + 3]! < x - r || bounds[o + 1]! > y + r || bounds[o + 4]! < y - r || bounds[o + 2]! > hi || bounds[o + 5]! < lo) continue;
    const d = pieceDistance(near.pieces[i]!, trunk, hit);
    if (d >= worst.depth || (ceilings && hit.nz > -0.3)) continue;
    worst.piece = i;
    worst.depth = d;
    worst.high = hit.az - z;
    worst.nx = hit.nx;
    worst.ny = hit.ny;
    worst.nz = hit.nz;
  }
  if (g.known && !ceilings) {
    const d = overGround(g, x, y, z + size.step + r) - r;
    if (d < worst.depth) {
      worst.piece = GROUND;
      worst.depth = d;
      worst.high = size.step + r - g.nz * (d + r);
      worst.nx = g.nx;
      worst.ny = g.ny;
      worst.nz = g.nz;
    }
  }
  return worst.piece !== NOTHING;
}

/** Take away the part of the velocity that goes into something, and remember how hard it was met. */
function meet(w: Walker, near: Near, piece: number, nx: number, ny: number, nz: number): number {
  const s = speedOf(near, piece, w.x, w.y, w.z);
  const into = (w.vx - s.x) * nx + (w.vy - s.y) * ny + (w.vz - s.z) * nz;
  if (into >= 0) return into;
  w.blow = Math.max(w.blow, -into);
  w.vx -= into * nx;
  w.vy -= into * ny;
  w.vz -= into * nz;
  return into;
}

/** Push the body out of everything. False: a ceiling is too low for somebody on their feet. */
function pushOut(w: Walker, near: Near, size: Size): boolean {
  for (let round = 0; round < 6 && deepest(near, size, w.x, w.y, w.z, false); round++) {
    let { nx, ny, nz } = worst;
    let push = SKIN - worst.depth;
    if (w.grounded && worst.high > size.step + size.r * (1 - size.walkable)) {
      // On one's feet what is higher than a step is a wall: taken level, so that leaning on it never lifts, and a low beam never presses
      // into the floor. By its height, not by its normal, which leans more the further one step went into it.
      const l = Math.sqrt(nx * nx + ny * ny);
      if (l < 0.3) return false;
      nx /= l;
      ny /= l;
      nz = 0;
      push = SKIN - worst.depth / l;
    }
    w.x += nx * push;
    w.y += ny * push;
    w.z += nz * push;
    meet(w, near, worst.piece, nx, ny, nz);
  }
  return true;
}

/** Vertical speed that keeps the feet on the floor they are on. */
function follow(w: Walker, near: Near): void {
  const s = speedOf(near, w.floor, w.x, w.y, w.z);
  w.vz = s.z - ((w.vx - s.x) * w.nx + (w.vy - s.y) * w.ny) / w.nz;
}

function standOn(w: Walker, near: Near, f: Floor): void {
  w.grounded = true;
  w.floor = f.piece;
  w.nx = f.nx;
  w.ny = f.ny;
  w.nz = f.nz;
  follow(w, near);
}

const floor = newFloor();

/** The place (x, y, z) is under a ceiling at least as low as one just measured: then going on is no worse than staying. */
function wasCramped(near: Near, size: Size, x: number, y: number, z: number): boolean {
  const now = worst.depth;
  return deepest(near, size, x, y, z, true) && worst.depth <= now + 1e-6;
}

/** Stop a walker dead against the floor they are on. */
function halt(w: Walker, near: Near, x: number, y: number, z: number): void {
  w.x = x;
  w.y = y;
  w.z = z;
  const s = speedOf(near, w.floor, x, y, z);
  w.vx = s.x;
  w.vy = s.y;
  follow(w, near);
}

/** On foot: after a move of `h` seconds, onto the floor within a step up or down; without one the feet are off it. */
function footing(w: Walker, near: Near, size: Size, bx: number, by: number, bz: number, h: number, again = false): void {
  if (!soles(near, size, w.x, w.y, w.z, size.snap, floor)) {
    w.grounded = false;
    w.floor = NOTHING;
    return;
  }
  if (floor.nz < size.walkable) {
    // Too steep to walk on: as a wall, from where the feet still held, and then along it.
    const l = Math.sqrt(floor.nx * floor.nx + floor.ny * floor.ny);
    w.x = bx;
    w.y = by;
    w.z = bz;
    meet(w, near, floor.piece, floor.nx / l, floor.ny / l, 0);
    follow(w, near);
    if (again) return;
    w.x += w.vx * h;
    w.y += w.vy * h;
    w.z += w.vz * h;
    if (pushOut(w, near, size)) footing(w, near, size, bx, by, bz, h, true);
    else halt(w, near, bx, by, bz);
    return;
  }
  const z = w.z + floor.depth;
  if (z > bz + 1e-3 && deepest(near, size, w.x, w.y, z, true) && !wasCramped(near, size, bx, by, bz)) {
    halt(w, near, bx, by, bz);
    return;
  }
  w.z = z;
  standOn(w, near, floor);
}

/** In the air: the legs meet a floor. `stands`: there is weight to stand with; without it a floor is only something to bump into. */
function touchdown(w: Walker, near: Near, size: Size, stands: boolean): void {
  if (!soles(near, size, w.x, w.y, w.z, 0, floor)) return;
  const s = speedOf(near, floor.piece, w.x, w.y, w.z);
  const away = (w.vx - s.x) * floor.nx + (w.vy - s.y) * floor.ny + (w.vz - s.z) * floor.nz;
  if (away > 0.05) return;
  if (floor.nz < size.walkable) {
    meet(w, near, floor.piece, floor.nx, floor.ny, floor.nz);
    return;
  }
  // Rising past an edge is not landing on it.
  if (floor.depth > 0.25 && away > -0.2) return;
  if (floor.depth > 1e-3 && deepest(near, size, w.x, w.y, w.z + floor.depth, true)) return;
  w.z += floor.depth;
  if (!stands) {
    meet(w, near, floor.piece, floor.nx, floor.ny, floor.nz);
    return;
  }
  w.blow = Math.max(w.blow, -away);
  standOn(w, near, floor);
}

/** Nobody is ever under the ground, however fast they came. */
function keepAbove(w: Walker, near: Near, size: Size, stands: boolean): void {
  const g = near.ground;
  const over = g.known ? overGround(g, w.x, w.y, w.z) : 0;
  if (over >= -TOUCH) return;
  if (g.nz < size.walkable) {
    // The legs may stand in a steep slope, the body not (`pushOut`).
    if (over > -size.step) return;
    w.x -= g.nx * over;
    w.y -= g.ny * over;
    w.z -= g.nz * over;
    meet(w, near, GROUND, g.nx, g.ny, g.nz);
    return;
  }
  w.z -= over / g.nz;
  const into = meet(w, near, GROUND, g.nx, g.ny, g.nz);
  if (stands && into <= 0.05) standOn(w, near, { piece: GROUND, depth: 0, nx: g.nx, ny: g.ny, nz: g.nz });
}

/** Carry a walker through `dt` at the velocity they have, against everything near. */
export function travel(w: Walker, near: Near, size: Size, dt: number, stands: boolean): void {
  const v = Math.sqrt(w.vx * w.vx + w.vy * w.vy + w.vz * w.vz);
  const n = Math.min(MOST, Math.max(1, Math.ceil((v * dt) / (size.r / 2))));
  const h = dt / n;
  for (let i = 0; i < n; i++) {
    const { x, y, z } = w;
    if (w.grounded) follow(w, near);
    w.x += w.vx * h;
    w.y += w.vy * h;
    w.z += w.vz * h;
    if (!pushOut(w, near, size) && !wasCramped(near, size, x, y, z)) halt(w, near, x, y, z);
    if (w.grounded) footing(w, near, size, x, y, z, h);
    else touchdown(w, near, size, stands);
    if (!w.grounded) keepAbove(w, near, size, stands);
  }
}
