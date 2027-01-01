/**
 * Convex pieces and the distance between two of them.
 *
 * A piece is a CORE (a cylinder or cone frustum, a segment, a box, or the hull of a few points) inflated by a
 * ball of radius `margin`. The builders of ./shapes.ts shrink the core of a cylinder, a frustum, a box and a
 * prism by exactly that margin, so the piece's flat faces and side walls are where the part data puts them and
 * only its edges are rounded (radius `margin`, one centimetre by default); a capsule is a segment whose margin
 * is its radius.
 *
 * The distance is GJK on the two cores: the closest points of two convex sets, found on the simplex of at
 * most four support points of their Minkowski difference. It ends when the support plane proves the current
 * point closest (to 1e-10 of the distance), which it does in a FINITE number of steps for cores with flat
 * faces, edges and circular rims facing each other (two parallel faces: the gap, to rounding), where the
 * alternating projections of the clearance query crept toward it. The distance between the pieces is the
 * cores' less the two margins, with the witness points moved out along the normal; so a contact, and an
 * overlap shallower than the two margins, never leaves GJK. Cores that overlap (deeper than two margins) are
 * measured by the smallest overlap over the candidate separating axes of the two cores (their own axes and
 * face normals, the cross products, the line of centres and its lateral parts): exact for boxes and prisms,
 * a close upper bound for round cores, and only ever reached by a pair that was put inside each other.
 *
 * Everything is in ONE frame (the caller's: a vessel's VES); `transformPiece` puts a piece of another vessel
 * into it. No allocation in the distance function; the module's scratch is single-threaded, not re-entrant.
 */

export const ROUND = 0;
export const SEGMENT = 1;
export const BOX = 2;
export const HULL = 3;

export interface Piece {
  /** Index of the part in `Vessel.parts`. */
  part: number;
  kind: 0 | 1 | 2 | 3;
  /** Centre of the core. */
  cx: number;
  cy: number;
  cz: number;
  /** The core's axis `a` and two lateral unit axes `u`, `w` (a right-handed orthonormal frame). */
  ax: number;
  ay: number;
  az: number;
  ux: number;
  uy: number;
  uz: number;
  wx: number;
  wy: number;
  wz: number;
  /** ROUND: the core's radius at -hh and at +hh along `a`. */
  r0: number;
  r1: number;
  /** Half length of the core along `a` (ROUND, SEGMENT, BOX). */
  hh: number;
  /** BOX: half sizes of the core along `u` and `w`. */
  hu: number;
  hw: number;
  /** HULL: the core's points, x y z each. */
  pts: Float64Array | null;
  /** HULL: unit face normals of the core for the overlap measure (x y z each); null = the frame's axes. */
  normals: Float64Array | null;
  /** Radius of the ball the core is inflated by. */
  margin: number;
  /** Radius about the centre that contains the piece, margin included. */
  bound: number;
  /** The piece's smallest dimension, m (the thinnest collider). */
  thin: number;
}

export function newPiece(): Piece {
  return { part: -1, kind: ROUND, cx: 0, cy: 0, cz: 0, ax: 0, ay: 1, az: 0, ux: 1, uy: 0, uz: 0, wx: 0, wy: 0, wz: 1, r0: 0, r1: 0, hh: 0, hu: 0, hw: 0, pts: null, normals: null, margin: 0, bound: 0, thin: 0 };
}

/**
 * `src` under the rigid transform x' = R x + t (R row-major, 9 numbers) into `out`. `out.pts` and
 * `out.normals` are reused when they have the length.
 */
export function transformPiece(src: Piece, R: ArrayLike<number>, tx: number, ty: number, tz: number, out: Piece): Piece {
  const r0 = R[0]!;
  const r1 = R[1]!;
  const r2 = R[2]!;
  const r3 = R[3]!;
  const r4 = R[4]!;
  const r5 = R[5]!;
  const r6 = R[6]!;
  const r7 = R[7]!;
  const r8 = R[8]!;
  out.part = src.part;
  out.kind = src.kind;
  out.cx = r0 * src.cx + r1 * src.cy + r2 * src.cz + tx;
  out.cy = r3 * src.cx + r4 * src.cy + r5 * src.cz + ty;
  out.cz = r6 * src.cx + r7 * src.cy + r8 * src.cz + tz;
  out.ax = r0 * src.ax + r1 * src.ay + r2 * src.az;
  out.ay = r3 * src.ax + r4 * src.ay + r5 * src.az;
  out.az = r6 * src.ax + r7 * src.ay + r8 * src.az;
  out.ux = r0 * src.ux + r1 * src.uy + r2 * src.uz;
  out.uy = r3 * src.ux + r4 * src.uy + r5 * src.uz;
  out.uz = r6 * src.ux + r7 * src.uy + r8 * src.uz;
  out.wx = r0 * src.wx + r1 * src.wy + r2 * src.wz;
  out.wy = r3 * src.wx + r4 * src.wy + r5 * src.wz;
  out.wz = r6 * src.wx + r7 * src.wy + r8 * src.wz;
  out.r0 = src.r0;
  out.r1 = src.r1;
  out.hh = src.hh;
  out.hu = src.hu;
  out.hw = src.hw;
  out.margin = src.margin;
  out.bound = src.bound;
  out.thin = src.thin;
  const sp = src.pts;
  if (sp === null) out.pts = null;
  else {
    let op = out.pts;
    if (op === null || op.length !== sp.length) op = out.pts = new Float64Array(sp.length);
    for (let k = 0; k < sp.length; k += 3) {
      const x = sp[k]!;
      const y = sp[k + 1]!;
      const z = sp[k + 2]!;
      op[k] = r0 * x + r1 * y + r2 * z + tx;
      op[k + 1] = r3 * x + r4 * y + r5 * z + ty;
      op[k + 2] = r6 * x + r7 * y + r8 * z + tz;
    }
  }
  const sn = src.normals;
  if (sn === null) out.normals = null;
  else {
    let on = out.normals;
    if (on === null || on.length !== sn.length) on = out.normals = new Float64Array(sn.length);
    for (let k = 0; k < sn.length; k += 3) {
      const x = sn[k]!;
      const y = sn[k + 1]!;
      const z = sn[k + 2]!;
      on[k] = r0 * x + r1 * y + r2 * z;
      on[k + 1] = r3 * x + r4 * y + r5 * z;
      on[k + 2] = r6 * x + r7 * y + r8 * z;
    }
  }
  return out;
}

const sup = [0, 0, 0];

/** Support point of the CORE of `p` in direction d (any length): the point of the core farthest along d, into `sup`. */
function support(p: Piece, dx: number, dy: number, dz: number): void {
  switch (p.kind) {
    case ROUND: {
      const da = dx * p.ax + dy * p.ay + dz * p.az;
      let lx = dx - da * p.ax;
      let ly = dy - da * p.ay;
      let lz = dz - da * p.az;
      let l = Math.sqrt(lx * lx + ly * ly + lz * lz);
      // A direction along the axis (to 1e-10 of its length) has no lateral part: what is left of the
      // subtraction is rounding, which points anywhere, the axis included. The rim's centre is then the support.
      if (l <= 1e-10 * Math.abs(da)) l = 0;
      else {
        // The lateral unit vector, cleared once more of what rounding left along the axis: the point is ON the rim's plane.
        lx /= l;
        ly /= l;
        lz /= l;
        const e = lx * p.ax + ly * p.ay + lz * p.az;
        lx -= e * p.ax;
        ly -= e * p.ay;
        lz -= e * p.az;
      }
      // The farther of the two rims: +-hh along the axis, r along the lateral part of d.
      const top = p.hh * da + p.r1 * l >= -p.hh * da + p.r0 * l;
      const s = top ? p.hh : -p.hh;
      const k = l > 0 ? (top ? p.r1 : p.r0) : 0;
      sup[0] = p.cx + s * p.ax + k * lx;
      sup[1] = p.cy + s * p.ay + k * ly;
      sup[2] = p.cz + s * p.az + k * lz;
      return;
    }
    case SEGMENT: {
      const s = dx * p.ax + dy * p.ay + dz * p.az >= 0 ? p.hh : -p.hh;
      sup[0] = p.cx + s * p.ax;
      sup[1] = p.cy + s * p.ay;
      sup[2] = p.cz + s * p.az;
      return;
    }
    case BOX: {
      const sa = dx * p.ax + dy * p.ay + dz * p.az >= 0 ? p.hh : -p.hh;
      const su = dx * p.ux + dy * p.uy + dz * p.uz >= 0 ? p.hu : -p.hu;
      const sw = dx * p.wx + dy * p.wy + dz * p.wz >= 0 ? p.hw : -p.hw;
      sup[0] = p.cx + sa * p.ax + su * p.ux + sw * p.wx;
      sup[1] = p.cy + sa * p.ay + su * p.uy + sw * p.wy;
      sup[2] = p.cz + sa * p.az + su * p.uz + sw * p.wz;
      return;
    }
    default: {
      const pts = p.pts!;
      let best = -Infinity;
      let bi = 0;
      for (let k = 0; k < pts.length; k += 3) {
        const s = pts[k]! * dx + pts[k + 1]! * dy + pts[k + 2]! * dz;
        if (s > best) {
          best = s;
          bi = k;
        }
      }
      sup[0] = pts[bi]!;
      sup[1] = pts[bi + 1]!;
      sup[2] = pts[bi + 2]!;
    }
  }
}

/** The result of a distance query between two pieces. */
export interface Closest {
  /** Distance between the two pieces (margins included), m; negative = they overlap by that much. */
  dist: number;
  /** Unit normal from the first piece toward the second. */
  nx: number;
  ny: number;
  nz: number;
  /** The closest point on the surface of the first piece and of the second. */
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  /** GJK iterations of the query (diagnostic). */
  iterations: number;
}

export function newClosest(): Closest {
  return { dist: Infinity, nx: 0, ny: 1, nz: 0, ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, iterations: 0 };
}

const MAX_ITERATIONS = 64;
/** The support plane proves the point closest to this fraction of the squared distance. */
const REL_TOLERANCE = 1e-10;
/** Cores closer than this are touching or overlapping (m). */
const TOUCH = 1e-9;

// The simplex: Minkowski points y = a - b with the support points a (first core) and b (second core).
const Y = new Float64Array(12);
const SA = new Float64Array(12);
const SB = new Float64Array(12);
const lam = [0, 0, 0, 0];
let count = 0;

// Result of the closest point of a triangle (indices into the simplex) to the origin.
const tw = [0, 0, 0];
let tUsed = 0;
let tDist2 = 0;
let tx = 0;
let ty = 0;
let tz = 0;

/** Closest point to the origin on the triangle of simplex points i, j, k (Ericson, Real-Time Collision Detection 5.1.5). */
function triangle(i: number, j: number, k: number): void {
  const Ax = Y[3 * i]!;
  const Ay = Y[3 * i + 1]!;
  const Az = Y[3 * i + 2]!;
  const Bx = Y[3 * j]!;
  const By = Y[3 * j + 1]!;
  const Bz = Y[3 * j + 2]!;
  const Cx = Y[3 * k]!;
  const Cy = Y[3 * k + 1]!;
  const Cz = Y[3 * k + 2]!;
  const abx = Bx - Ax;
  const aby = By - Ay;
  const abz = Bz - Az;
  const acx = Cx - Ax;
  const acy = Cy - Ay;
  const acz = Cz - Az;
  const d1 = -(abx * Ax + aby * Ay + abz * Az);
  const d2 = -(acx * Ax + acy * Ay + acz * Az);
  let u = 0;
  let v = 0;
  let w = 0;
  if (d1 <= 0 && d2 <= 0) u = 1;
  else {
    const d3 = -(abx * Bx + aby * By + abz * Bz);
    const d4 = -(acx * Bx + acy * By + acz * Bz);
    if (d3 >= 0 && d4 <= d3) v = 1;
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        v = d1 / (d1 - d3);
        u = 1 - v;
      } else {
        const d5 = -(abx * Cx + aby * Cy + abz * Cz);
        const d6 = -(acx * Cx + acy * Cy + acz * Cz);
        if (d6 >= 0 && d5 <= d6) w = 1;
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            w = d2 / (d2 - d6);
            u = 1 - w;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              w = (d4 - d3) / (d4 - d3 + (d5 - d6));
              v = 1 - w;
            } else if (va + vb + vc > 0) {
              const denom = 1 / (va + vb + vc);
              v = vb * denom;
              w = vc * denom;
              u = 1 - v - w;
            } else {
              // Three points on one line (no area, and rounding kept every edge test from firing): the nearest of the three.
              const a2 = Ax * Ax + Ay * Ay + Az * Az;
              const b2 = Bx * Bx + By * By + Bz * Bz;
              const c2 = Cx * Cx + Cy * Cy + Cz * Cz;
              if (a2 <= b2 && a2 <= c2) u = 1;
              else if (b2 <= c2) v = 1;
              else w = 1;
            }
          }
        }
      }
    }
  }
  tw[0] = u;
  tw[1] = v;
  tw[2] = w;
  tUsed = (u > 0 ? 1 : 0) | (v > 0 ? 2 : 0) | (w > 0 ? 4 : 0);
  tx = u * Ax + v * Bx + w * Cx;
  ty = u * Ay + v * By + w * Cy;
  tz = u * Az + v * Bz + w * Cz;
  tDist2 = tx * tx + ty * ty + tz * tz;
}

/** The origin is on the other side of the plane of simplex points i, j, k than point l (or the four are coplanar). */
function outside(i: number, j: number, k: number, l: number): boolean {
  const Ax = Y[3 * i]!;
  const Ay = Y[3 * i + 1]!;
  const Az = Y[3 * i + 2]!;
  const abx = Y[3 * j]! - Ax;
  const aby = Y[3 * j + 1]! - Ay;
  const abz = Y[3 * j + 2]! - Az;
  const acx = Y[3 * k]! - Ax;
  const acy = Y[3 * k + 1]! - Ay;
  const acz = Y[3 * k + 2]! - Az;
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const sp = -(Ax * nx + Ay * ny + Az * nz);
  const sd = (Y[3 * l]! - Ax) * nx + (Y[3 * l + 1]! - Ay) * ny + (Y[3 * l + 2]! - Az) * nz;
  return sp * sd <= 0;
}

/** The four simplex points span no volume to speak of: less than 1e-8 of the cube of their longest edge. */
function flatTetrahedron(): boolean {
  const bx = Y[3]! - Y[0]!;
  const by = Y[4]! - Y[1]!;
  const bz = Y[5]! - Y[2]!;
  const cx = Y[6]! - Y[0]!;
  const cy = Y[7]! - Y[1]!;
  const cz = Y[8]! - Y[2]!;
  const dx = Y[9]! - Y[0]!;
  const dy = Y[10]! - Y[1]!;
  const dz = Y[11]! - Y[2]!;
  const det = bx * (cy * dz - cz * dy) + by * (cz * dx - cx * dz) + bz * (cx * dy - cy * dx);
  const l2 = Math.max(bx * bx + by * by + bz * bz, cx * cx + cy * cy + cz * cz, dx * dx + dy * dy + dz * dz);
  return Math.abs(det) <= 1e-8 * l2 * Math.sqrt(l2);
}

// The closest point of the simplex to the origin.
let vx = 0;
let vy = 0;
let vz = 0;

function keep(order: readonly number[], weights: readonly number[], n: number): void {
  // Compact the simplex to the points with a positive weight, in the order given.
  let m = 0;
  for (let q = 0; q < n; q++) {
    const wq = weights[q]!;
    if (!(wq > 0)) continue;
    const s = order[q]!;
    T[3 * m] = Y[3 * s]!;
    T[3 * m + 1] = Y[3 * s + 1]!;
    T[3 * m + 2] = Y[3 * s + 2]!;
    TA[3 * m] = SA[3 * s]!;
    TA[3 * m + 1] = SA[3 * s + 1]!;
    TA[3 * m + 2] = SA[3 * s + 2]!;
    TB[3 * m] = SB[3 * s]!;
    TB[3 * m + 1] = SB[3 * s + 1]!;
    TB[3 * m + 2] = SB[3 * s + 2]!;
    lam[m] = wq;
    m++;
  }
  for (let q = 0; q < 3 * m; q++) {
    Y[q] = T[q]!;
    SA[q] = TA[q]!;
    SB[q] = TB[q]!;
  }
  count = m;
}
const T = new Float64Array(12);
const TA = new Float64Array(12);
const TB = new Float64Array(12);
const ORDER3 = [0, 1, 2];
const FACES: readonly (readonly number[])[] = [
  [0, 1, 2, 3],
  [0, 2, 3, 1],
  [0, 3, 1, 2],
  [1, 3, 2, 0],
];

/** Closest point of the simplex to the origin; the simplex is reduced to the points that carry it. False = the origin is inside. */
function solve(): boolean {
  if (count === 1) {
    lam[0] = 1;
    vx = Y[0]!;
    vy = Y[1]!;
    vz = Y[2]!;
    return true;
  }
  if (count === 2) {
    const abx = Y[3]! - Y[0]!;
    const aby = Y[4]! - Y[1]!;
    const abz = Y[5]! - Y[2]!;
    const den = abx * abx + aby * aby + abz * abz;
    const t = den > 0 ? -(Y[0]! * abx + Y[1]! * aby + Y[2]! * abz) / den : 0;
    if (t <= 0) keep(ORDER3, [1, 0], 2);
    else if (t >= 1) keep(ORDER3, [0, 1], 2);
    else {
      lam[0] = 1 - t;
      lam[1] = t;
    }
  } else if (count === 3) {
    triangle(0, 1, 2);
    if (tUsed !== 7) keep(ORDER3, tw, 3);
    else {
      lam[0] = tw[0]!;
      lam[1] = tw[1]!;
      lam[2] = tw[2]!;
    }
  } else {
    let best = Infinity;
    let face = -1;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    // A tetrahedron without volume (four support points of two flat faces, of a face and a wall) holds nothing
    // inside it: the four plane tests are then rounding, and every face is looked at.
    const flat = flatTetrahedron();
    for (let f = 0; f < 4; f++) {
      const F = FACES[f]!;
      if (!flat && !outside(F[0]!, F[1]!, F[2]!, F[3]!)) continue;
      triangle(F[0]!, F[1]!, F[2]!);
      if (tDist2 < best) {
        best = tDist2;
        face = f;
        b0 = tw[0]!;
        b1 = tw[1]!;
        b2 = tw[2]!;
      }
    }
    if (face < 0) return false;
    keep(FACES[face]!, [b0, b1, b2], 3);
  }
  vx = 0;
  vy = 0;
  vz = 0;
  for (let q = 0; q < count; q++) {
    vx += lam[q]! * Y[3 * q]!;
    vy += lam[q]! * Y[3 * q + 1]!;
    vz += lam[q]! * Y[3 * q + 2]!;
  }
  return true;
}

/**
 * Distance between the CORES of two pieces by GJK. Returns the distance (0 when they touch or overlap); the
 * witness points on the cores and the iteration count go to `out` (its normal is set when the distance is
 * positive).
 */
function coreDistance(A: Piece, B: Piece, out: Closest): number {
  vx = A.cx - B.cx;
  vy = A.cy - B.cy;
  vz = A.cz - B.cz;
  if (vx * vx + vy * vy + vz * vz < 1e-24) {
    vx = 1;
    vy = 0;
    vz = 0;
  }
  count = 0;
  let vv = Infinity;
  let it = 0;
  for (; it < MAX_ITERATIONS; it++) {
    support(A, -vx, -vy, -vz);
    const sax = sup[0]!;
    const say = sup[1]!;
    const saz = sup[2]!;
    support(B, vx, vy, vz);
    const wx = sax - sup[0]!;
    const wy = say - sup[1]!;
    const wz = saz - sup[2]!;
    if (count > 0) {
      // The plane through w with normal v: nothing of the difference is closer than v.w / |v|.
      if (vv - (vx * wx + vy * wy + vz * wz) <= REL_TOLERANCE * vv) break;
      // A support point the simplex already has cannot bring it closer.
      let dup = false;
      for (let q = 0; q < count; q++) {
        if (Y[3 * q] === wx && Y[3 * q + 1] === wy && Y[3 * q + 2] === wz) dup = true;
      }
      if (dup) break;
    }
    Y[3 * count] = wx;
    Y[3 * count + 1] = wy;
    Y[3 * count + 2] = wz;
    SA[3 * count] = sax;
    SA[3 * count + 1] = say;
    SA[3 * count + 2] = saz;
    SB[3 * count] = sup[0]!;
    SB[3 * count + 1] = sup[1]!;
    SB[3 * count + 2] = sup[2]!;
    count++;
    if (!solve()) {
      out.iterations = it + 1;
      return 0;
    }
    const next = vx * vx + vy * vy + vz * vz;
    if (next <= TOUCH * TOUCH) {
      out.iterations = it + 1;
      return 0;
    }
    // No progress to rounding: the point is the closest the arithmetic can tell.
    if (next >= vv) {
      vv = next;
      it++;
      break;
    }
    vv = next;
  }
  out.iterations = it;
  let pax = 0;
  let pay = 0;
  let paz = 0;
  let pbx = 0;
  let pby = 0;
  let pbz = 0;
  for (let q = 0; q < count; q++) {
    const l = lam[q]!;
    pax += l * SA[3 * q]!;
    pay += l * SA[3 * q + 1]!;
    paz += l * SA[3 * q + 2]!;
    pbx += l * SB[3 * q]!;
    pby += l * SB[3 * q + 1]!;
    pbz += l * SB[3 * q + 2]!;
  }
  const d = Math.sqrt(vv);
  out.ax = pax;
  out.ay = pay;
  out.az = paz;
  out.bx = pbx;
  out.by = pby;
  out.bz = pbz;
  // v = a - b: the normal from the first toward the second is -v.
  out.nx = -vx / d;
  out.ny = -vy / d;
  out.nz = -vz / d;
  return d;
}

/** max over the core of p . d, for a unit d. */
function extent(p: Piece, dx: number, dy: number, dz: number): number {
  support(p, dx, dy, dz);
  return sup[0]! * dx + sup[1]! * dy + sup[2]! * dz;
}

/** `extents`' two answers: `extent(p, d)` and `extent(p, -d)`. */
let extHi = 0;
let extNeg = 0;

/**
 * `extent(p, d)` into `extHi` and `extent(p, -d)` into `extNeg`, TO THE BIT, with a hull's points read ONCE for both
 * (they were read twice: the step's cost, review 1's finding [5]). The farthest point along d is the first that has the
 * largest p . d, and the farthest along -d the first that has the smallest (`x * -dx` is `-(x * dx)` to the bit, and so
 * is each sum: the two orders are one); each value is then the one `extent` makes of that point.
 */
function extents(p: Piece, dx: number, dy: number, dz: number): void {
  if (p.kind !== HULL) {
    extHi = extent(p, dx, dy, dz);
    extNeg = extent(p, -dx, -dy, -dz);
    return;
  }
  const pts = p.pts!;
  let hi = -Infinity;
  let lo = Infinity;
  let bi = 0;
  let bj = 0;
  for (let k = 0; k < pts.length; k += 3) {
    const s = pts[k]! * dx + pts[k + 1]! * dy + pts[k + 2]! * dz;
    if (s > hi) {
      hi = s;
      bi = k;
    }
    if (s < lo) {
      lo = s;
      bj = k;
    }
  }
  extHi = pts[bi]! * dx + pts[bi + 1]! * dy + pts[bi + 2]! * dz;
  const nx = -dx;
  const ny = -dy;
  const nz = -dz;
  extNeg = pts[bj]! * nx + pts[bj + 1]! * ny + pts[bj + 2]! * nz;
}

let bestDepth = 0;
let bestX = 0;
let bestY = 0;
let bestZ = 0;

/** The farthest a piece reaches along d (any length), margin included: the greatest x . d of its points. */
export function reachAlong(p: Piece, dx: number, dy: number, dz: number): number {
  return extent(p, dx, dy, dz) + p.margin * Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** How far `B` stands beyond `A` along the unit axis d (from the first toward the second), margins included, m; below zero: how far it reaches behind it. */
export function beyondAlong(A: Piece, B: Piece, dx: number, dy: number, dz: number): number {
  return -extent(B, -dx, -dy, -dz) - B.margin - extent(A, dx, dy, dz) - A.margin;
}

/** Try the axis d (any length) in both senses: the depth along it is how far the second core must move along it to be clear of the first. */
function tryAxis(A: Piece, B: Piece, dx: number, dy: number, dz: number): void {
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(l > 1e-9)) return;
  dx /= l;
  dy /= l;
  dz /= l;
  extents(A, dx, dy, dz);
  const aHi = extHi;
  const aNeg = extNeg;
  extents(B, dx, dy, dz);
  // extent(A, d) + extent(B, -d), and extent(A, -d) + extent(B, d).
  const plus = aHi + extNeg;
  const minus = aNeg + extHi;
  if (plus < bestDepth) {
    bestDepth = plus;
    bestX = dx;
    bestY = dy;
    bestZ = dz;
  }
  if (minus < bestDepth) {
    bestDepth = minus;
    bestX = -dx;
    bestY = -dy;
    bestZ = -dz;
  }
}

const axesA = new Float64Array(3 * 40);
const axesB = new Float64Array(3 * 40);

/** A piece's own axes into `out` (a hull's first 40 face normals, else its axis and, for a box or a hull, its two lateral axes); how many. (No closure made at each call.) */
function ownAxes(p: Piece, out: Float64Array): number {
  const nrm = p.normals;
  if (p.kind === HULL && nrm !== null) {
    const n = Math.min(40, Math.floor(nrm.length / 3));
    for (let k = 0; k < 3 * n; k++) out[k] = nrm[k]!;
    return n;
  }
  out[0] = p.ax;
  out[1] = p.ay;
  out[2] = p.az;
  if (p.kind !== BOX && p.kind !== HULL) return 1;
  out[3] = p.ux;
  out[4] = p.uy;
  out[5] = p.uz;
  out[6] = p.wx;
  out[7] = p.wy;
  out[8] = p.wz;
  return 3;
}

/** The line of centres (dx, dy, dz) without its part along the axis of a round core or a segment `p` (the lateral direction), tried; nothing for a box or a hull. */
function tryLateral(A: Piece, B: Piece, p: Piece, dx: number, dy: number, dz: number): void {
  if (p.kind === BOX || p.kind === HULL) return;
  const k = dx * p.ax + dy * p.ay + dz * p.az;
  tryAxis(A, B, dx - k * p.ax, dy - k * p.ay, dz - k * p.az);
}

/** Overlapping cores: the smallest overlap over the candidate separating axes. The normal, the depth (as a negative distance) and the witness points go to `out`. */
function coreOverlap(A: Piece, B: Piece, out: Closest): number {
  bestDepth = Infinity;
  const na = ownAxes(A, axesA);
  const nb = ownAxes(B, axesB);
  for (let i = 0; i < na; i++) tryAxis(A, B, axesA[3 * i]!, axesA[3 * i + 1]!, axesA[3 * i + 2]!);
  for (let j = 0; j < nb; j++) tryAxis(A, B, axesB[3 * j]!, axesB[3 * j + 1]!, axesB[3 * j + 2]!);
  for (let i = 0; i < na; i++) {
    const x = axesA[3 * i]!;
    const y = axesA[3 * i + 1]!;
    const z = axesA[3 * i + 2]!;
    for (let j = 0; j < nb; j++) {
      const p = axesB[3 * j]!;
      const q = axesB[3 * j + 1]!;
      const r = axesB[3 * j + 2]!;
      tryAxis(A, B, y * r - z * q, z * p - x * r, x * q - y * p);
    }
  }
  const dx = B.cx - A.cx;
  const dy = B.cy - A.cy;
  const dz = B.cz - A.cz;
  tryAxis(A, B, dx, dy, dz);
  // The line of centres without its part along each axis of a round core or a segment (the lateral direction).
  tryLateral(A, B, A, dx, dy, dz);
  tryLateral(A, B, B, dx, dy, dz);
  if (!Number.isFinite(bestDepth)) {
    // Two points at one place: any direction separates them.
    bestDepth = 0;
    bestX = 0;
    bestY = 1;
    bestZ = 0;
  }
  const depth = bestDepth < 0 ? 0 : bestDepth;
  out.nx = bestX;
  out.ny = bestY;
  out.nz = bestZ;
  support(A, bestX, bestY, bestZ);
  out.ax = sup[0]!;
  out.ay = sup[1]!;
  out.az = sup[2]!;
  support(B, -bestX, -bestY, -bestZ);
  out.bx = sup[0]!;
  out.by = sup[1]!;
  out.bz = sup[2]!;
  return -depth;
}

/**
 * A pair is parted by the pre-test only when an axis shows it this much farther apart than was asked, m. GJK's
 * own distance is the norm of a point of the two cores' difference (never below the true distance but for
 * rounding: 1e-14 m at these sizes), and a support along an axis is the core's true extent to 1e-9 m (a round
 * core's rim taken at its centre for a direction along its axis): three orders under this.
 */
const PARTED_GUARD = 1e-6;
/** How many of a hull's face normals are tried (a prism has at most eight; what they do not part goes to GJK). */
const PARTED_NORMALS = 8;

/** True when the unit axis (x, y, z) parts the two cores by more than `need`, in either sense. */
function partedAlong(A: Piece, B: Piece, x: number, y: number, z: number, need: number): boolean {
  extents(A, x, y, z);
  const aHi = extHi;
  const aNeg = extNeg;
  extents(B, x, y, z);
  // The second core wholly beyond the first along the axis (-extent(B, -d) - extent(A, d)) ...
  if (-extNeg - aHi > need) return true;
  // ... or wholly behind it (-extent(A, -d) - extent(B, d)).
  return -aNeg - extHi > need;
}

/** `partedAlong` over a piece's own axes (the ones `coreOverlap` measures by): a hull's face normals, else its axis and, for a box or a hull, its two lateral axes, for a round core the way from its axis to the other piece. */
function partedByAxesOf(P: Piece, A: Piece, B: Piece, need: number): boolean {
  const n = P.normals;
  if (P.kind === HULL && n !== null) {
    const end = Math.min(n.length, 3 * PARTED_NORMALS);
    for (let k = 0; k < end; k += 3) if (partedAlong(A, B, n[k]!, n[k + 1]!, n[k + 2]!, need)) return true;
    return false;
  }
  if (partedAlong(A, B, P.ax, P.ay, P.az, need)) return true;
  if (P.kind === BOX || P.kind === HULL) return partedAlong(A, B, P.ux, P.uy, P.uz, need) || partedAlong(A, B, P.wx, P.wy, P.wz, need);
  // What is round is passed beside: from its axis square to the other's centre (`tryLateral`).
  let x = B.cx - A.cx;
  let y = B.cy - A.cy;
  let z = B.cz - A.cz;
  const along = x * P.ax + y * P.ay + z * P.az;
  x -= along * P.ax;
  y -= along * P.ay;
  z -= along * P.az;
  const l = Math.sqrt(x * x + y * y + z * z);
  return l > 1e-9 && partedAlong(A, B, x / l, y / l, z / l, need);
}

/**
 * THE PRE-TEST OF A DISTANCE QUERY (the mid-phase of the pair pass):
 * true when the two pieces are CERTAINLY farther apart than `limit`, shown by a separating axis - the line of
 * centres (GJK's own first direction: its first pair of support points already bounds the distance from
 * below), then each piece's own axes. For two convex sets the gap along ANY axis is no more than their
 * distance, so a pair this answers true for is one `pieceDistance` reports farther than `limit` (by the
 * guard): a query that asks for the pairs within `limit` meets the same pairs with it and without it. It
 * answers false for a pair it cannot part (which is then measured), never true for one within the limit. A
 * few supports (tens of nanoseconds) where the distance is microseconds: thin plates metres apart whose
 * bounding spheres overlap are what a pile of panels is made of.
 */
export function partedBeyond(A: Piece, B: Piece, limit: number): boolean {
  const need = limit + A.margin + B.margin + PARTED_GUARD;
  if (!(need < Infinity)) return false;
  let dx = B.cx - A.cx;
  let dy = B.cy - A.cy;
  let dz = B.cz - A.cz;
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (l > 1e-9) {
    dx /= l;
    dy /= l;
    dz /= l;
    if (-extent(B, -dx, -dy, -dz) - extent(A, dx, dy, dz) > need) return true;
  }
  return partedByAxesOf(A, A, B, need) || partedByAxesOf(B, A, B, need);
}

/**
 * How deep the point (x, y, z) lies within the core of a piece: the radius of the ball about it that the core holds. Below
 * zero it is outside, by at least that much; -Infinity where a hull does not state its faces.
 */
function depthIn(P: Piece, x: number, y: number, z: number): number {
  const dx = x - P.cx;
  const dy = y - P.cy;
  const dz = z - P.cz;
  if (P.kind === HULL) {
    const n = P.normals;
    if (n === null) return -Infinity;
    let least = Infinity;
    for (let k = 0; k < n.length; k += 3) {
      extents(P, n[k]!, n[k + 1]!, n[k + 2]!);
      const s = n[k]! * x + n[k + 1]! * y + n[k + 2]! * z;
      least = Math.min(least, extHi - s, extNeg + s);
    }
    return least;
  }
  const a = dx * P.ax + dy * P.ay + dz * P.az;
  const end = P.hh - Math.abs(a);
  if (P.kind === BOX) return Math.min(end, P.hu - Math.abs(dx * P.ux + dy * P.uy + dz * P.uz), P.hw - Math.abs(dx * P.wx + dy * P.wy + dz * P.wz));
  const lateral = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz - a * a));
  if (P.kind === SEGMENT) return end < 0 ? -Math.hypot(lateral, end) : -lateral;
  const h = 2 * P.hh;
  return h > 0 ? Math.min(end, ((P.r0 + ((P.r1 - P.r0) * (a + P.hh)) / h - lateral) * h) / Math.hypot(h, P.r1 - P.r0)) : Math.min(end, 0);
}

/** How many times the stretch of an axis that is searched for the deepest point of two pieces is cut. */
const SUNK_CUTS = 6;

/** `sunkBeyond`, by balls about the points of the first piece's axis: how deep they lie in the two is concave along it. */
function sunkAlong(P: Piece, Q: Piece, depth: number): boolean {
  const need = depth - P.margin - Q.margin;
  let best = -Infinity;
  const at = (s: number): number => {
    const x = P.cx + s * P.ax;
    const y = P.cy + s * P.ay;
    const z = P.cz + s * P.az;
    const p = depthIn(P, x, y, z);
    const q = depthIn(Q, x, y, z);
    // (A point outside is farther from the core than the nearest face tells, but for a segment's.)
    if ((p >= 0 || P.kind === SEGMENT) && (q >= 0 || Q.kind === SEGMENT)) best = Math.max(best, p + q);
    return p + q;
  };
  const reach = P.kind === HULL ? 0 : P.hh;
  let from = -reach;
  let to = reach;
  at(Math.max(from, Math.min(to, (Q.cx - P.cx) * P.ax + (Q.cy - P.cy) * P.ay + (Q.cz - P.cz) * P.az)));
  for (let k = 0; k < SUNK_CUTS && !(best > need); k++) {
    const third = (to - from) / 3;
    if (at(from + third) < at(to - third)) from += third;
    else to -= third;
  }
  return best > need;
}

/**
 * True when the two pieces are CERTAINLY deeper in each other than `depth` (`partedBeyond`'s counterpart): two balls about
 * one point, one in each piece, have to be parted by the sum of their radii before the pieces are. What is nested (an engine
 * in its stage) is told so for a few multiplications, where the overlap's measure tries every axis of the two.
 */
export function sunkBeyond(A: Piece, B: Piece, depth: number): boolean {
  const reach = A.bound + B.bound - depth;
  if (reach < 0 || (B.cx - A.cx) ** 2 + (B.cy - A.cy) ** 2 + (B.cz - A.cz) ** 2 > reach * reach) return false;
  return sunkAlong(A, B, depth) || sunkAlong(B, A, depth);
}

/**
 * The distance between two pieces given in one frame, with the closest points on their surfaces and the unit
 * normal from the first toward the second. Negative = overlap.
 */
export function pieceDistance(A: Piece, B: Piece, out: Closest): number {
  let d = coreDistance(A, B, out);
  if (d <= 0) d = coreOverlap(A, B, out);
  const ma = A.margin;
  const mb = B.margin;
  out.ax += ma * out.nx;
  out.ay += ma * out.ny;
  out.az += ma * out.nz;
  out.bx -= mb * out.nx;
  out.by -= mb * out.ny;
  out.bz -= mb * out.nz;
  out.dist = d - ma - mb;
  return out.dist;
}
