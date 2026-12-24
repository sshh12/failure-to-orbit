/**
 * The contact manifold of two convex pieces: the up to four points at which they bear on each other.
 *
 * The distance query (../vessel/collide/convex.ts) gives one closest point and a normal. Two flat faces need at least
 * three points, or what rests on a face rocks on the one it is given. So the features the two pieces turn to each other
 * along the query's normal are taken (a face, a round's cap as an octagon, a straight side line), the one that faces the
 * normal best is the reference, the other is clipped against its outline, and every corner that is left is a point with
 * its own gap along the reference face's normal. Four of them are kept: the deepest, and the ones that span the widest
 * area. Pieces that meet at a corner, a rim or two crossed edges have the query's one point.
 *
 * The normal of a face contact is the face's own, not the query's: where two flush edges stand a millimetre past each
 * other the query's normal leans over the rounded edge, and a stack would be pushed sideways by it.
 *
 * Every choice is by a fixed order with a tolerance, so rounding does not swap the points of a pair at rest from tick to
 * tick. Nothing is allocated; the scratch is single-threaded.
 */
import { BOX, HULL, ROUND, SEGMENT, type Piece } from '../vessel/collide/convex';
import type { PairHit } from '../vessel/collide/colliders';

/** Points one pair of pieces keeps. */
export const MANIFOLD_POINTS = 4;
/** A feature is a reference face when it turns to the query's normal within this angle (its cosine: 10 degrees). */
const FACING = 0.985;
/** Two side lines bear along their length when they are parallel to within this sine. */
const PARALLEL = 0.05;
/** Corners of a round's cap. */
const CAP_CORNERS = 8;
/** Points closer than this are one, m. */
const SAME_POINT = 0.02;
/** A gap must be smaller by this to be taken as deeper, m. */
const DEEPER = 1e-4;
/** Hull points this far short of the farthest are still of the face: with its normal known, and with the normal taken from the query, m. */
const ON_FACE = 1e-4;
const ON_FACE_GUESSED = 0.01;
const MAX_CORNERS = 48;

/** The points of the last `manifoldOf`, in the first piece's frame. */
export interface Manifold {
  count: number;
  /** Unit normal from the first piece toward the second. */
  nx: number;
  ny: number;
  nz: number;
  /** The same direction by the face of the other piece, when both turn one to each other. */
  mx: number;
  my: number;
  mz: number;
  /** Point on the first piece and on the second (x y z each), and the gap between them along the normal. */
  a: Float64Array;
  b: Float64Array;
  gap: Float64Array;
}

export const newManifold = (): Manifold => ({ count: 0, nx: 0, ny: 1, nz: 0, mx: 0, my: 1, mz: 0, a: new Float64Array(3 * MANIFOLD_POINTS), b: new Float64Array(3 * MANIFOLD_POINTS), gap: new Float64Array(MANIFOLD_POINTS) });

interface Feature {
  /** 1 = a point (the query's), 2 = a line, 3 or more = a face, its corners in order. */
  count: number;
  /** Outward unit normal of the face or the side. */
  nx: number;
  ny: number;
  nz: number;
  /** Its cosine to the direction asked for. */
  facing: number;
  p: Float64Array;
}

const newFeature = (): Feature => ({ count: 1, nx: 0, ny: 0, nz: 0, facing: 1, p: new Float64Array(3 * MAX_CORNERS) });
const featureA = newFeature();
const featureB = newFeature();
const clipped = [new Float64Array(3 * MAX_CORNERS), new Float64Array(3 * MAX_CORNERS)];

// Candidate points: on the first piece, on the second, the gap.
const candA = new Float64Array(3 * (MAX_CORNERS + 1));
const candB = new Float64Array(3 * (MAX_CORNERS + 1));
const candGap = new Float64Array(MAX_CORNERS + 1);
let cands = 0;
const picked = [0, 0, 0, 0];

function onlyPoint(f: Feature, dx: number, dy: number, dz: number): void {
  f.count = 1;
  f.nx = dx;
  f.ny = dy;
  f.nz = dz;
  f.facing = 1;
}

/** The side line of a round or a capsule along the unit lateral direction (lx, ly, lz), leaning by `lean` of the axis. */
function sideLine(p: Piece, f: Feature, dx: number, dy: number, dz: number, lx: number, ly: number, lz: number): void {
  const lean = p.kind === ROUND && p.hh > 0 ? (p.r0 - p.r1) / (2 * p.hh) : 0;
  const s = 1 / Math.sqrt(1 + lean * lean);
  f.nx = s * (lx + lean * p.ax);
  f.ny = s * (ly + lean * p.ay);
  f.nz = s * (lz + lean * p.az);
  f.facing = f.nx * dx + f.ny * dy + f.nz * dz;
  f.count = 2;
  for (let k = 0; k < 2; k++) {
    const h = k === 0 ? -p.hh : p.hh;
    const r = p.kind === ROUND ? (k === 0 ? p.r0 : p.r1) : 0;
    f.p[3 * k] = p.cx + h * p.ax + r * lx + p.margin * f.nx;
    f.p[3 * k + 1] = p.cy + h * p.ay + r * ly + p.margin * f.ny;
    f.p[3 * k + 2] = p.cz + h * p.az + r * lz + p.margin * f.nz;
  }
}

/** The feature of `p` that turns best toward the unit direction d. */
function featureOf(p: Piece, dx: number, dy: number, dz: number, f: Feature): void {
  const out = f.p;
  const da = dx * p.ax + dy * p.ay + dz * p.az;
  if (p.kind === BOX) {
    const du = dx * p.ux + dy * p.uy + dz * p.uz;
    const dw = dx * p.wx + dy * p.wy + dz * p.wz;
    const a = Math.abs(da);
    const u = Math.abs(du);
    const w = Math.abs(dw);
    const m = p.margin;
    const ha = p.hh + m;
    const hu = p.hu + m;
    const hw = p.hw + m;
    // The face's axis with its half size, then the two axes that span it.
    let s: number;
    let nx: number, ny: number, nz: number, hn: number;
    let ex: number, ey: number, ez: number;
    let gx: number, gy: number, gz: number;
    if (a >= u && a >= w) {
      s = da >= 0 ? 1 : -1;
      nx = p.ax; ny = p.ay; nz = p.az; hn = ha;
      ex = hu * p.ux; ey = hu * p.uy; ez = hu * p.uz;
      gx = hw * p.wx; gy = hw * p.wy; gz = hw * p.wz;
    } else if (u >= w) {
      s = du >= 0 ? 1 : -1;
      nx = p.ux; ny = p.uy; nz = p.uz; hn = hu;
      ex = ha * p.ax; ey = ha * p.ay; ez = ha * p.az;
      gx = hw * p.wx; gy = hw * p.wy; gz = hw * p.wz;
    } else {
      s = dw >= 0 ? 1 : -1;
      nx = p.wx; ny = p.wy; nz = p.wz; hn = hw;
      ex = ha * p.ax; ey = ha * p.ay; ez = ha * p.az;
      gx = hu * p.ux; gy = hu * p.uy; gz = hu * p.uz;
    }
    f.nx = s * nx;
    f.ny = s * ny;
    f.nz = s * nz;
    f.facing = s * (nx * dx + ny * dy + nz * dz);
    f.count = 4;
    for (let k = 0; k < 4; k++) {
      const i = k === 0 || k === 3 ? -1 : 1;
      const j = k < 2 ? -1 : 1;
      out[3 * k] = p.cx + hn * f.nx + i * ex + j * gx;
      out[3 * k + 1] = p.cy + hn * f.ny + i * ey + j * gy;
      out[3 * k + 2] = p.cz + hn * f.nz + i * ez + j * gz;
    }
    return;
  }
  if (p.kind === HULL) {
    hullFace(p, dx, dy, dz, f);
    return;
  }
  let lx = dx - da * p.ax;
  let ly = dy - da * p.ay;
  let lz = dz - da * p.az;
  const l = Math.sqrt(lx * lx + ly * ly + lz * lz);
  if (l > Math.abs(da)) {
    if (!(p.hh > 0)) return onlyPoint(f, dx, dy, dz);
    lx /= l;
    ly /= l;
    lz /= l;
    sideLine(p, f, dx, dy, dz, lx, ly, lz);
    return;
  }
  const r = da >= 0 ? p.r1 : p.r0;
  if (p.kind === SEGMENT || !(r > 0)) return onlyPoint(f, dx, dy, dz);
  // A round's cap: its corners stand on the piece's own lateral axes, so they stay where they are on the piece.
  const s = da >= 0 ? 1 : -1;
  f.nx = s * p.ax;
  f.ny = s * p.ay;
  f.nz = s * p.az;
  f.facing = Math.abs(da);
  f.count = CAP_CORNERS;
  const h = p.hh + p.margin;
  const R = r + p.margin;
  for (let k = 0; k < CAP_CORNERS; k++) {
    const cu = R * CAP_U[k]!;
    const cw = R * CAP_W[k]!;
    out[3 * k] = p.cx + h * f.nx + cu * p.ux + cw * p.wx;
    out[3 * k + 1] = p.cy + h * f.ny + cu * p.uy + cw * p.wy;
    out[3 * k + 2] = p.cz + h * f.nz + cu * p.uz + cw * p.wz;
  }
}

const D = Math.SQRT1_2;
const CAP_U = [1, D, 0, -D, -1, -D, 0, D];
const CAP_W = [0, D, 1, D, 0, -D, -1, -D];

/** A number that grows with the angle of (x, y) once round the circle. */
const turn = (x: number, y: number): number => {
  const s = Math.abs(x) + Math.abs(y);
  if (!(s > 0)) return 0;
  const t = y / s;
  return x >= 0 ? (y >= 0 ? t : 4 + t) : 2 - t;
};

const order = new Float64Array(MAX_CORNERS);

/** The face of a hull toward d: the points on the plane of its best normal, or of d itself when it states none. */
function hullFace(p: Piece, dx: number, dy: number, dz: number, f: Feature): void {
  let nx = dx;
  let ny = dy;
  let nz = dz;
  let facing = 1;
  let tolerance = ON_FACE_GUESSED;
  const nrm = p.normals;
  if (nrm !== null) {
    let best = -Infinity;
    for (let k = 0; k < nrm.length; k += 3) {
      const c = nrm[k]! * dx + nrm[k + 1]! * dy + nrm[k + 2]! * dz;
      if (Math.abs(c) <= best) continue;
      best = Math.abs(c);
      const s = c >= 0 ? 1 : -1;
      nx = s * nrm[k]!;
      ny = s * nrm[k + 1]!;
      nz = s * nrm[k + 2]!;
    }
    facing = best;
    tolerance = ON_FACE;
  }
  const pts = p.pts!;
  let top = -Infinity;
  for (let k = 0; k < pts.length; k += 3) top = Math.max(top, pts[k]! * nx + pts[k + 1]! * ny + pts[k + 2]! * nz);
  let n = 0;
  let mx = 0;
  let my = 0;
  let mz = 0;
  const out = f.p;
  for (let k = 0; k < pts.length && n < MAX_CORNERS; k += 3) {
    if (pts[k]! * nx + pts[k + 1]! * ny + pts[k + 2]! * nz < top - tolerance) continue;
    out[3 * n] = pts[k]! + p.margin * nx;
    out[3 * n + 1] = pts[k + 1]! + p.margin * ny;
    out[3 * n + 2] = pts[k + 2]! + p.margin * nz;
    mx += out[3 * n]!;
    my += out[3 * n + 1]!;
    mz += out[3 * n + 2]!;
    n++;
  }
  if (n < 2) return onlyPoint(f, dx, dy, dz);
  f.count = n;
  f.nx = nx;
  f.ny = ny;
  f.nz = nz;
  f.facing = facing;
  if (n < 3) return;
  // The corners in their order round the face, about their mean.
  mx /= n;
  my /= n;
  mz /= n;
  const ux = out[0]! - mx;
  const uy = out[1]! - my;
  const uz = out[2]! - mz;
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;
  for (let k = 0; k < n; k++) {
    const x = out[3 * k]! - mx;
    const y = out[3 * k + 1]! - my;
    const z = out[3 * k + 2]! - mz;
    const at = turn(x * ux + y * uy + z * uz, x * vx + y * vy + z * vz);
    const qx = out[3 * k]!;
    const qy = out[3 * k + 1]!;
    const qz = out[3 * k + 2]!;
    let i = k;
    for (; i > 0 && order[i - 1]! > at; i--) {
      order[i] = order[i - 1]!;
      out[3 * i] = out[3 * i - 3]!;
      out[3 * i + 1] = out[3 * i - 2]!;
      out[3 * i + 2] = out[3 * i - 1]!;
    }
    order[i] = at;
    out[3 * i] = qx;
    out[3 * i + 1] = qy;
    out[3 * i + 2] = qz;
  }
}

/** Clip `inc` against the outline of the face `ref`: the corners left, in `clipped[clippedIn]`. */
let clippedIn = 0;
function clip(ref: Feature, inc: Feature): number {
  const r = ref.p;
  let mx = 0;
  let my = 0;
  let mz = 0;
  for (let k = 0; k < ref.count; k++) {
    mx += r[3 * k]! / ref.count;
    my += r[3 * k + 1]! / ref.count;
    mz += r[3 * k + 2]! / ref.count;
  }
  clippedIn = 0;
  clipped[0]!.set(inc.p.subarray(0, 3 * inc.count));
  let n = inc.count;
  for (let e = 0; e < ref.count && n > 0; e++) {
    const k = 3 * e;
    const j = e + 1 === ref.count ? 0 : k + 3;
    const ex = r[j]! - r[k]!;
    const ey = r[j + 1]! - r[k + 1]!;
    const ez = r[j + 2]! - r[k + 2]!;
    // The inward normal of the outline's edge, in the face.
    let sx = ref.ny * ez - ref.nz * ey;
    let sy = ref.nz * ex - ref.nx * ez;
    let sz = ref.nx * ey - ref.ny * ex;
    let c = sx * r[k]! + sy * r[k + 1]! + sz * r[k + 2]!;
    if (sx * mx + sy * my + sz * mz < c) {
      sx = -sx;
      sy = -sy;
      sz = -sz;
      c = -c;
    }
    const from = clipped[clippedIn]!;
    const to = clipped[1 - clippedIn]!;
    let m = 0;
    // (A line is open: its last point is not joined to its first.)
    const edges = n === 2 ? 1 : n;
    for (let q = 0; q < n; q++) {
      const px = from[3 * q]!;
      const py = from[3 * q + 1]!;
      const pz = from[3 * q + 2]!;
      const dp = sx * px + sy * py + sz * pz - c;
      if (dp >= 0 && m < MAX_CORNERS) {
        to[3 * m] = px;
        to[3 * m + 1] = py;
        to[3 * m + 2] = pz;
        m++;
      }
      if (q >= edges) continue;
      const o = q + 1 === n ? 0 : 3 * q + 3;
      const dq = sx * from[o]! + sy * from[o + 1]! + sz * from[o + 2]! - c;
      if (dp >= 0 === dq >= 0 || m >= MAX_CORNERS) continue;
      const t = dp / (dp - dq);
      to[3 * m] = px + t * (from[o]! - px);
      to[3 * m + 1] = py + t * (from[o + 1]! - py);
      to[3 * m + 2] = pz + t * (from[o + 2]! - pz);
      m++;
    }
    clippedIn = 1 - clippedIn;
    n = m;
  }
  return n;
}

function candidate(ax: number, ay: number, az: number, bx: number, by: number, bz: number, gap: number): void {
  const k = 3 * cands;
  candA[k] = ax;
  candA[k + 1] = ay;
  candA[k + 2] = az;
  candB[k] = bx;
  candB[k + 1] = by;
  candB[k + 2] = bz;
  candGap[cands++] = gap;
}

/** Two parallel side lines: the two ends of the length they share. */
function lines(n: PairHit): void {
  const a = featureA.p;
  const b = featureB.p;
  const ux = a[3]! - a[0]!;
  const uy = a[4]! - a[1]!;
  const uz = a[5]! - a[2]!;
  const vx = b[3]! - b[0]!;
  const vy = b[4]! - b[1]!;
  const vz = b[5]! - b[2]!;
  const uu = ux * ux + uy * uy + uz * uz;
  const vv = vx * vx + vy * vy + vz * vz;
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  if (!(uu > 0) || !(vv > 0) || cx * cx + cy * cy + cz * cz > PARALLEL * PARALLEL * uu * vv) return;
  const s0 = ((b[0]! - a[0]!) * ux + (b[1]! - a[1]!) * uy + (b[2]! - a[2]!) * uz) / uu;
  const s1 = ((b[3]! - a[0]!) * ux + (b[4]! - a[1]!) * uy + (b[5]! - a[2]!) * uz) / uu;
  const lo = Math.max(0, Math.min(s0, s1));
  const hi = Math.min(1, Math.max(s0, s1));
  if (!(hi >= lo)) return;
  for (let k = 0; k < 2; k++) {
    const s = k === 0 ? lo : hi;
    const t = (s - s0) / (s1 - s0);
    const px = a[0]! + s * ux;
    const py = a[1]! + s * uy;
    const pz = a[2]! + s * uz;
    const qx = b[0]! + t * vx;
    const qy = b[1]! + t * vy;
    const qz = b[2]! + t * vz;
    candidate(px, py, pz, qx, qy, qz, (qx - px) * n.nx + (qy - py) * n.ny + (qz - pz) * n.nz);
  }
}

/**
 * The one point of two pieces deep in each other. The query gives the farthest point of each along its axis, and on a
 * side line or a face that is any of its points, metres from where the other piece is: there the corner of the one is taken
 * with its foot on the other, and of two side lines that cross the crossing.
 */
function deepPoint(hit: PairHit): void {
  const { nx, ny, nz, dist } = hit;
  const flatA = featureA.count > 1 && featureA.facing >= FACING;
  const flatB = featureB.count > 1 && featureB.facing >= FACING;
  let { ax, ay, az, bx, by, bz } = hit;
  if (flatA && !flatB) {
    ax = bx - dist * nx;
    ay = by - dist * ny;
    az = bz - dist * nz;
  } else if (flatB && !flatA) {
    bx = ax + dist * nx;
    by = ay + dist * ny;
    bz = az + dist * nz;
  } else if (featureA.count === 2 && featureB.count === 2 && flatA) {
    const a = featureA.p;
    const b = featureB.p;
    const ux = a[3]! - a[0]!;
    const uy = a[4]! - a[1]!;
    const uz = a[5]! - a[2]!;
    const vx = b[3]! - b[0]!;
    const vy = b[4]! - b[1]!;
    const vz = b[5]! - b[2]!;
    // Seen along the normal: a + s u meets b + t v.
    const side = (x: number, y: number, z: number, p: number, q: number, r: number): number => (y * r - z * q) * nx + (z * p - x * r) * ny + (x * q - y * p) * nz;
    const det = side(ux, uy, uz, vx, vy, vz);
    if (det !== 0) {
      const wx = b[0]! - a[0]!;
      const wy = b[1]! - a[1]!;
      const wz = b[2]! - a[2]!;
      const s = Math.min(1, Math.max(0, side(wx, wy, wz, vx, vy, vz) / det));
      const t = Math.min(1, Math.max(0, side(wx, wy, wz, ux, uy, uz) / det));
      ax = a[0]! + s * ux;
      ay = a[1]! + s * uy;
      az = a[2]! + s * uz;
      bx = b[0]! + t * vx;
      by = b[1]! + t * vy;
      bz = b[2]! + t * vz;
    }
  }
  candidate(ax, ay, az, bx, by, bz, (bx - ax) * nx + (by - ay) * ny + (bz - az) * nz);
}

const between2 = (i: number, j: number): number => {
  const x = candA[3 * i]! - candA[3 * j]!;
  const y = candA[3 * i + 1]! - candA[3 * j + 1]!;
  const z = candA[3 * i + 2]! - candA[3 * j + 2]!;
  return x * x + y * y + z * z;
};

/** Twice the signed area of candidates i, j, k seen along the normal. */
const area = (i: number, j: number, k: number, m: Manifold): number => {
  const ux = candA[3 * j]! - candA[3 * i]!;
  const uy = candA[3 * j + 1]! - candA[3 * i + 1]!;
  const uz = candA[3 * j + 2]! - candA[3 * i + 2]!;
  const vx = candA[3 * k]! - candA[3 * i]!;
  const vy = candA[3 * k + 1]! - candA[3 * i + 1]!;
  const vz = candA[3 * k + 2]! - candA[3 * i + 2]!;
  return (uy * vz - uz * vy) * m.nx + (uz * vx - ux * vz) * m.ny + (ux * vy - uy * vx) * m.nz;
};

/** The candidates kept: the deepest, the one farthest from it, then the widest on each side of the line between them. */
function reduce(m: Manifold): number {
  let low = Infinity;
  for (let k = 0; k < cands; k++) low = Math.min(low, candGap[k]!);
  let first = 0;
  while (candGap[first]! > low + DEEPER) first++;
  picked[0] = first;
  let second = -1;
  let far = SAME_POINT * SAME_POINT;
  for (let k = 0; k < cands; k++) {
    const d = between2(k, first);
    if (d > far * (1 + 1e-6)) {
      far = d;
      second = k;
    }
  }
  if (second < 0) return 1;
  picked[1] = second;
  let n = 2;
  const width = SAME_POINT * Math.sqrt(far);
  for (let side = 0; side < 2; side++) {
    let best = width;
    let at = -1;
    for (let k = 0; k < cands; k++) {
      const s = side === 0 ? area(first, second, k, m) : -area(first, second, k, m);
      if (s > best * (1 + 1e-6)) {
        best = s;
        at = k;
      }
    }
    if (at >= 0) picked[n++] = at;
  }
  return n;
}

/**
 * The points at which `A` and `B` bear on each other, from their closest points `hit` (all in one frame), those with a
 * gap of at most `reach`. At least one.
 */
export function manifoldOf(A: Piece, B: Piece, hit: PairHit, reach: number, out: Manifold): void {
  out.nx = out.mx = hit.nx;
  out.ny = out.my = hit.ny;
  out.nz = out.mz = hit.nz;
  cands = 0;
  featureOf(A, hit.nx, hit.ny, hit.nz, featureA);
  featureOf(B, -hit.nx, -hit.ny, -hit.nz, featureB);
  const faceA = featureA.count > 2 && featureA.facing >= FACING;
  const faceB = featureB.count > 2 && featureB.facing >= FACING;
  // The query's own points are true ones only while the two cores are apart (a deeper overlap is measured along an axis).
  const exact = hit.dist > -(A.margin + B.margin);
  if (faceA || faceB) {
    // (Of two that face it alike the first piece's: rounding must not swap them.)
    const byA = faceA && (!faceB || featureA.facing >= featureB.facing - 1e-3);
    const ref = byA ? featureA : featureB;
    const inc = byA ? featureB : featureA;
    out.nx = byA ? ref.nx : -ref.nx;
    out.ny = byA ? ref.ny : -ref.ny;
    out.nz = byA ? ref.nz : -ref.nz;
    const facing = faceA && faceB ? inc : ref;
    const s = facing === featureA ? 1 : -1;
    out.mx = s * facing.nx;
    out.my = s * facing.ny;
    out.mz = s * facing.nz;
    const plane = ref.p[0]! * ref.nx + ref.p[1]! * ref.ny + ref.p[2]! * ref.nz;
    const n = inc.count > 1 ? clip(ref, inc) : 0;
    const from = clipped[clippedIn]!;
    let low = Infinity;
    for (let k = 0; k < n; k++) {
      const x = from[3 * k]!;
      const y = from[3 * k + 1]!;
      const z = from[3 * k + 2]!;
      const gap = x * ref.nx + y * ref.ny + z * ref.nz - plane;
      if (gap > reach) continue;
      low = Math.min(low, gap);
      const qx = x - gap * ref.nx;
      const qy = y - gap * ref.ny;
      const qz = z - gap * ref.nz;
      if (byA) candidate(qx, qy, qz, x, y, z, gap);
      else candidate(x, y, z, qx, qy, qz, gap);
    }
    // A rim between two of its corners, a capsule's end: the query's point is the deepest there is.
    if (exact) {
      const gap = (hit.bx - hit.ax) * out.nx + (hit.by - hit.ay) * out.ny + (hit.bz - hit.az) * out.nz;
      if (gap < low - DEEPER) candidate(hit.ax, hit.ay, hit.az, hit.bx, hit.by, hit.bz, gap);
    }
  } else if (featureA.count === 2 && featureB.count === 2 && featureA.facing >= FACING && featureB.facing >= FACING) lines(hit);
  if (cands === 0) {
    out.nx = out.mx = hit.nx;
    out.ny = out.my = hit.ny;
    out.nz = out.mz = hit.nz;
    if (exact) candidate(hit.ax, hit.ay, hit.az, hit.bx, hit.by, hit.bz, hit.dist);
    else deepPoint(hit);
  }
  const n = reduce(out);
  out.count = n;
  for (let k = 0; k < n; k++) {
    const c = 3 * picked[k]!;
    for (let e = 0; e < 3; e++) {
      out.a[3 * k + e] = candA[c + e]!;
      out.b[3 * k + e] = candB[c + e]!;
    }
    out.gap[k] = candGap[picked[k]!]!;
  }
}
