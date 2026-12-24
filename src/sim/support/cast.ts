/**
 * A LINE AGAINST SOLIDS: where it enters a convex piece or a smooth patch, in the axes both are given in. The answer is a point
 * of the piece as the collision solver has it, its rounded edges included, so a wheel and a hull never disagree about a floor.
 *
 * Nothing is allocated; the module's scratch is single-threaded, not re-entrant.
 */
import { BOX, HULL, newClosest, newPiece, pieceDistance, ROUND, SEGMENT, type Piece } from '../vessel/collide/convex';
import type { Patch, SupportGroup } from './types';

/** A floor is what leans less than this from facing the line: cos 50 degrees. */
export const FLOOR_FACING = 0.6427876096865394;
/** On the surface, m. */
const TOUCH = 1e-6;
/** A line that only grazes a round edge comes near by halves; this near it counts as there, m. */
const NEAR = 1e-4;
const ROUNDS = 32;
/** Two floats of one face lie this far apart, m. */
const FLAT = 1e-7;
/** A wheel is held by the patch a little below its plane too: the solids under it may stand that much higher or lower, m. */
export const PATCH_SKIN = 0.02;

const point = newPiece();
point.kind = SEGMENT;
const closest = newClosest();

/** Of the last `coreAway`: outward normal from the core. */
let nx = 0;
let ny = 0;
let nz = 0;

/** Distance of a point from the core of a piece; 0 = inside, and then no normal. */
function coreAway(p: Piece, x: number, y: number, z: number): number {
  if (p.kind === HULL) {
    point.cx = x;
    point.cy = y;
    point.cz = z;
    // (Less the hull's margin: `pieceDistance` measures to its surface.)
    const d = pieceDistance(p, point, closest) + p.margin;
    nx = closest.nx;
    ny = closest.ny;
    nz = closest.nz;
    return d > 0 ? d : 0;
  }
  const rx = x - p.cx;
  const ry = y - p.cy;
  const rz = z - p.cz;
  const a = rx * p.ax + ry * p.ay + rz * p.az;
  // What is left between the point and the core, along the three axes of the piece.
  let da = a > p.hh ? a - p.hh : a < -p.hh ? a + p.hh : 0;
  let d: number;
  if (p.kind === BOX) {
    const u = rx * p.ux + ry * p.uy + rz * p.uz;
    const w = rx * p.wx + ry * p.wy + rz * p.wz;
    const du = u > p.hu ? u - p.hu : u < -p.hu ? u + p.hu : 0;
    const dw = w > p.hw ? w - p.hw : w < -p.hw ? w + p.hw : 0;
    d = Math.sqrt(da * da + du * du + dw * dw);
    if (d === 0) return 0;
    nx = (da * p.ax + du * p.ux + dw * p.wx) / d;
    ny = (da * p.ay + du * p.uy + dw * p.wy) / d;
    nz = (da * p.az + du * p.uz + dw * p.wz) / d;
    return d;
  }
  // Round about the axis: the point and the outline of the core in the half plane through both.
  let lx = rx - a * p.ax;
  let ly = ry - a * p.ay;
  let lz = rz - a * p.az;
  const l = Math.sqrt(lx * lx + ly * ly + lz * lz);
  if (l > 0) {
    lx /= l;
    ly /= l;
    lz /= l;
  }
  let dl = l;
  if (p.kind === ROUND) {
    const slope = p.hh > 0 ? (p.r1 - p.r0) / (2 * p.hh) : 0;
    if (da === 0 && l <= p.r0 + slope * (a + p.hh)) return 0;
    // The nearer of the end disc on the point's side and the wall.
    const end = Math.max(0, l - (a >= 0 ? p.r1 : p.r0));
    const toEnd = a >= 0 ? a - p.hh : a + p.hh;
    const t = p.hh > 0 ? Math.min(2 * p.hh, Math.max(0, (a + p.hh + (l - p.r0) * slope) / (1 + slope * slope))) : 0;
    const wallA = a + p.hh - t;
    const wallL = l - (p.r0 + slope * t);
    const byEnd = end * end + toEnd * toEnd <= wallA * wallA + wallL * wallL;
    da = byEnd ? toEnd : wallA;
    dl = byEnd ? end : wallL;
  }
  d = Math.sqrt(da * da + dl * dl);
  if (d === 0) return 0;
  nx = (da * p.ax + dl * lx) / d;
  ny = (da * p.ay + dl * ly) / d;
  nz = (da * p.az + dl * lz) / d;
  return d;
}

/** True when the point is in the piece, its margin included. */
export const insidePiece = (p: Piece, x: number, y: number, z: number): boolean => coreAway(p, x, y, z) <= p.margin;

/** Where the line enters and leaves the slab |s| <= half; narrows `enter` and `leave`. */
let enter = 0;
let leave = 0;
function slab(s: number, ds: number, half: number): boolean {
  if (ds < 1e-12 && ds > -1e-12) return s <= half && s >= -half;
  const t0 = (ds > 0 ? -half - s : half - s) / ds;
  const t1 = (ds > 0 ? half - s : -half - s) / ds;
  if (t0 > enter) enter = t0;
  if (t1 < leave) leave = t1;
  return enter <= leave;
}

/** The normal of the last hit of `castPiece`, `castGroup`. */
export const hitNormal = { x: 0, y: 0, z: 0 };

/**
 * Where the line through o along the unit d enters a piece: the distance along it, negative when o is already inside, or
 * Infinity when it misses or the piece lies behind. The normal goes to `hitNormal`. `faces`: of a hull (`SupportGroup.faces`).
 */
export function castPiece(p: Piece, faces: Float64Array | null, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
  const m = p.margin;
  enter = -Infinity;
  leave = Infinity;
  if (p.kind === HULL) {
    if (faces === null) return Infinity;
    let face = -1;
    for (let k = 0; k < faces.length; k += 4) {
      const c = faces[k]! * dx + faces[k + 1]! * dy + faces[k + 2]! * dz;
      const out = faces[k]! * ox + faces[k + 1]! * oy + faces[k + 2]! * oz - faces[k + 3]! - m;
      if (c < 1e-12 && c > -1e-12) {
        if (out > 0) return Infinity;
        continue;
      }
      const t = -out / c;
      if (c > 0) {
        if (t < leave) leave = t;
      } else if (t > enter) {
        enter = t;
        face = k;
      }
      if (enter > leave) return Infinity;
    }
    if (leave < 0 || face < 0) return Infinity;
    // The flat of the face, almost always; beyond it the edge is round and the distance decides.
    const fx = faces[face]!;
    const fy = faces[face + 1]!;
    const fz = faces[face + 2]!;
    const x = ox + enter * dx - m * fx;
    const y = oy + enter * dy - m * fy;
    const z = oz + enter * dz - m * fz;
    let flat = true;
    for (let k = 0; flat && k < faces.length; k += 4) flat = faces[k]! * x + faces[k + 1]! * y + faces[k + 2]! * z - faces[k + 3]! <= FLAT;
    if (flat) {
      hitNormal.x = fx;
      hitNormal.y = fy;
      hitNormal.z = fz;
      return enter;
    }
  } else {
    const rx = ox - p.cx;
    const ry = oy - p.cy;
    const rz = oz - p.cz;
    const wide = p.kind === ROUND ? Math.max(p.r0, p.r1) : 0;
    if (!slab(rx * p.ax + ry * p.ay + rz * p.az, dx * p.ax + dy * p.ay + dz * p.az, p.hh + m)) return Infinity;
    if (!slab(rx * p.ux + ry * p.uy + rz * p.uz, dx * p.ux + dy * p.uy + dz * p.uz, (p.kind === BOX ? p.hu : wide) + m)) return Infinity;
    if (!slab(rx * p.wx + ry * p.wy + rz * p.wz, dx * p.wx + dy * p.wy + dz * p.wz, (p.kind === BOX ? p.hw : wide) + m)) return Infinity;
    if (leave < 0) return Infinity;
  }
  // From the plane through the nearest point of the piece to the next: no such plane cuts it, so the line is never past it.
  let t = enter;
  for (let i = 0; ; i++) {
    const gap = coreAway(p, ox + t * dx, oy + t * dy, oz + t * dz) - m;
    if (gap <= (i < ROUNDS ? TOUCH : NEAR)) break;
    const c = nx * dx + ny * dy + nz * dz;
    if (i === ROUNDS || c > -1e-9) return Infinity;
    t -= gap / c;
    if (t > leave) return Infinity;
  }
  hitNormal.x = nx;
  hitNormal.y = ny;
  hitNormal.z = nz;
  if (t < 0 && !insidePiece(p, ox, oy, oz)) return Infinity;
  return t;
}

/** Where the line meets a patch from above, or Infinity. */
function castPatch(p: Patch, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
  const c = p.n.x * dx + p.n.y * dy + p.n.z * dz;
  if (c > -FLOOR_FACING) return Infinity;
  const t = (p.d - (p.n.x * ox + p.n.y * oy + p.n.z * oz)) / c;
  if (t < -PATCH_SKIN) return Infinity;
  const x = ox + t * dx;
  const y = oy + t * dy;
  const z = oz + t * dz;
  const e = p.edges;
  for (let k = 0; k < e.length; k += 4) if (e[k]! * x + e[k + 1]! * y + e[k + 2]! * z < e[k + 3]!) return Infinity;
  return t;
}

/** The nearest floor of one thing so far. A caller keeps one and clears it for each line and thing. */
export interface FloorHit {
  /** Of the nearest solid and of the nearest patch; Infinity = none. */
  solid: number;
  patch: number;
  /** Where they were found, as the caller counts its groups, and which piece or patch of it. */
  solidGroup: number;
  solidPiece: number;
  patchGroup: number;
  patchIndex: number;
  /** Normal of the solid there, in its group's axes. */
  nx: number;
  ny: number;
  nz: number;
}

export const newFloorHit = (): FloorHit => ({ solid: Infinity, patch: Infinity, solidGroup: -1, solidPiece: -1, patchGroup: -1, patchIndex: -1, nx: 0, ny: 0, nz: 1 });

const stack = new Int32Array(128);

/**
 * The first floor of a group between `least` and `most` along the line, if nearer than what `hit` has. `smooth`: the patches laid
 * over the solids count too. `tag`: the caller's number for this group.
 */
export function castGroup(g: SupportGroup, tag: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, least: number, most: number, smooth: boolean, hit: FloorHit): void {
  if (smooth) {
    for (let k = 0; k < g.patches.length; k++) {
      const t = castPatch(g.patches[k]!, ox, oy, oz, dx, dy, dz);
      if (t >= hit.patch || t > most) continue;
      hit.patch = t;
      hit.patchGroup = tag;
      hit.patchIndex = k;
    }
  }
  const { bounds, child } = g.tree;
  if (child.length === 0) return;
  const ix = dx === 0 ? 1e30 : 1 / dx;
  const iy = dy === 0 ? 1e30 : 1 / dy;
  const iz = dz === 0 ? 1e30 : 1 / dz;
  let top = 1;
  stack[0] = 0;
  while (top > 0) {
    const node = stack[--top]!;
    const o = 6 * node;
    let t0 = (bounds[o]! - ox) * ix;
    let t1 = (bounds[o + 3]! - ox) * ix;
    let lo = t0 < t1 ? t0 : t1;
    let hi = t0 < t1 ? t1 : t0;
    t0 = (bounds[o + 1]! - oy) * iy;
    t1 = (bounds[o + 4]! - oy) * iy;
    lo = Math.max(lo, t0 < t1 ? t0 : t1);
    hi = Math.min(hi, t0 < t1 ? t1 : t0);
    t0 = (bounds[o + 2]! - oz) * iz;
    t1 = (bounds[o + 5]! - oz) * iz;
    lo = Math.max(lo, t0 < t1 ? t0 : t1);
    hi = Math.min(hi, t0 < t1 ? t1 : t0);
    if (lo > hi || hi < 0 || lo > most || lo >= hit.solid) continue;
    const l = child[2 * node]!;
    if (l >= 0) {
      stack[top++] = child[2 * node + 1]!;
      stack[top++] = l;
      continue;
    }
    const i = -1 - l;
    if (g.hullOnly[i] === 1) continue;
    const t = castPiece(g.pieces[i]!, g.faces[i]!, ox, oy, oz, dx, dy, dz);
    if (t >= hit.solid || t > most || t < least) continue;
    if (hitNormal.x * dx + hitNormal.y * dy + hitNormal.z * dz > -FLOOR_FACING) continue;
    hit.solid = t;
    hit.solidGroup = tag;
    hit.solidPiece = i;
    hit.nx = hitNormal.x;
    hit.ny = hitNormal.y;
    hit.nz = hitNormal.z;
  }
}
