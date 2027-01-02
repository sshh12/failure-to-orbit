/**
 * Conservative advancement ("nothing tunnels"): the
 * first time within an interval at which the colliders of two moving vessels come within a tolerance of each
 * other, with the pair of pieces that does and its closest points and normal at that time.
 *
 * The motion over the interval is rigid and unforced: a body-fixed reference point (the centre of mass) moves
 * in a straight line, the body turns at its constant body rate about it. Over one step of 1/120 s what thrust
 * and gravity gradient add to that is millimetres (0.5 a t^2), which the caller's margin covers.
 *
 * The advance: at time t every pair of pieces closer than a look-ahead L is found through the trees. A pair
 * at distance d with unit normal n cannot come within the tolerance before
 *     t + (d - tol) / c,   c = -(V_b - V_a) . n + |w_a| rho_a + |w_b| rho_b
 * (the pieces are convex: along the fixed direction n their separation shrinks no faster than the reference
 * points close along n plus what each body's turning can add at the piece's farthest point, rho, from its
 * reference point; c <= 0: never), nor before their reaches along n, as the two turn, meet (`apartFor`: two pieces that
 * spin a hair apart are told from two that meet, which the first bound does by hundredths of a millimetre at a
 * time); and a pair farther than L cannot before t + (L - tol) / C with C the
 * same bound without a direction. The time moves to the smallest of these and the search repeats; it ends
 * when a pair is within the tolerance (the impact) or the interval is over (none). Each bound is a true
 * lower bound of the time of impact, so no impact inside the interval is passed over, whatever the speed:
 * at 15.6 km/s the pieces are simply looked at more often along the 130 m of the step.
 */
import { beginNear, foundNear, gapOf, walkNear, walkPairs, type ColliderSet, type Near, type PairHit, type RelPose } from '../vessel/collide/colliders';
import { beyondAlong, newPiece, reachAlong, type Piece } from '../vessel/collide/convex';

/** A rigid motion over an interval: the reference point's position (relative to the pair's own origin) and velocity in the frame's axes, the attitude at the start, the body rate. */
export interface Motion {
  /** Reference point at the start, frame axes, relative to an origin the two motions of a pair share. */
  px: number;
  py: number;
  pz: number;
  /** Its velocity, frame axes, m/s. */
  vx: number;
  vy: number;
  vz: number;
  /** Rotation VES -> frame at the start (row-major). */
  m: Float64Array;
  /** Body rate in VES axes, rad/s. */
  wx: number;
  wy: number;
  wz: number;
  /** The reference point in VES. */
  cx: number;
  cy: number;
  cz: number;
}

export const newMotion = (): Motion => ({ px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, m: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), wx: 0, wy: 0, wz: 0, cx: 0, cy: 0, cz: 0 });

/** The attitude of a motion at time t: M(t) = M(0) Rot(w t), into `out` (row-major). */
export function attitudeAt(mo: Motion, t: number, out: Float64Array): void {
  const rx = mo.wx * t;
  const ry = mo.wy * t;
  const rz = mo.wz * t;
  const a2 = rx * rx + ry * ry + rz * rz;
  const m = mo.m;
  if (a2 === 0) {
    for (let i = 0; i < 9; i++) out[i] = m[i]!;
    return;
  }
  // Rodrigues: I + s K + k K^2 with K the cross matrix of the rotation vector, s = sin(a) / a, k = (1 - cos a) / a^2.
  const a = Math.sqrt(a2);
  const s = a < 1e-4 ? 1 - a2 / 6 : Math.sin(a) / a;
  const k = a < 1e-4 ? 0.5 - a2 / 24 : (1 - Math.cos(a)) / a2;
  const r00 = 1 - k * (ry * ry + rz * rz);
  const r01 = k * rx * ry - s * rz;
  const r02 = k * rx * rz + s * ry;
  const r10 = k * rx * ry + s * rz;
  const r11 = 1 - k * (rx * rx + rz * rz);
  const r12 = k * ry * rz - s * rx;
  const r20 = k * rx * rz - s * ry;
  const r21 = k * ry * rz + s * rx;
  const r22 = 1 - k * (rx * rx + ry * ry);
  for (let i = 0; i < 3; i++) {
    const x = m[3 * i]!;
    const y = m[3 * i + 1]!;
    const z = m[3 * i + 2]!;
    out[3 * i] = x * r00 + y * r10 + z * r20;
    out[3 * i + 1] = x * r01 + y * r11 + z * r21;
    out[3 * i + 2] = x * r02 + y * r12 + z * r22;
  }
}

const ma = new Float64Array(9);
const mb = new Float64Array(9);

/** The pose of the second body's VES in the first's at time t; the first body's attitude at t is left in `attitudeA`. */
export function relPoseAt(a: Motion, b: Motion, t: number, out: RelPose, attitudeA: Float64Array = ma): void {
  attitudeAt(a, t, attitudeA);
  attitudeAt(b, t, mb);
  const A = attitudeA;
  // VES origins at t: the reference point less the rotated offset of the reference point.
  const oax = a.px + a.vx * t - (A[0]! * a.cx + A[1]! * a.cy + A[2]! * a.cz);
  const oay = a.py + a.vy * t - (A[3]! * a.cx + A[4]! * a.cy + A[5]! * a.cz);
  const oaz = a.pz + a.vz * t - (A[6]! * a.cx + A[7]! * a.cy + A[8]! * a.cz);
  const dx = b.px + b.vx * t - (mb[0]! * b.cx + mb[1]! * b.cy + mb[2]! * b.cz) - oax;
  const dy = b.py + b.vy * t - (mb[3]! * b.cx + mb[4]! * b.cy + mb[5]! * b.cz) - oay;
  const dz = b.pz + b.vz * t - (mb[6]! * b.cx + mb[7]! * b.cy + mb[8]! * b.cz) - oaz;
  const R = out.R;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) R[3 * i + j] = A[i]! * mb[j]! + A[3 + i]! * mb[3 + j]! + A[6 + i]! * mb[6 + j]!;
  }
  out.tx = A[0]! * dx + A[3]! * dy + A[6]! * dz;
  out.ty = A[1]! * dx + A[4]! * dy + A[7]! * dz;
  out.tz = A[2]! * dx + A[5]! * dy + A[8]! * dz;
}

/**
 * THE SECOND BODY AS IT IS SEEN FROM THE FIRST, WHICH TURNS: two pieces of one spinning craft hardly move against each other,
 * however fast each of them turns. `C`: no point of the second, `reach` at most from its reference point, moves faster than
 * this against the first body's material within the `span` (constant velocities and rates, as everywhere here), m/s.
 */
interface Seen {
  C: number;
  /** The velocity of its reference point against the first body's material there, frame axes, m/s; and the rate it turns at against it, rad/s. */
  x: number;
  y: number;
  z: number;
  w: number;
  /** What that velocity can change by along an axis that turns with the first body, over the span, m/s. */
  bend: number;
}
const seen: Seen = { C: 0, x: 0, y: 0, z: 0, w: 0, bend: 0 };
/** `seen` at time t for the span that follows. */
function seenFrom(a: Motion, b: Motion, t: number, span: number, reach: number): Seen {
  const A = a.m;
  const B = b.m;
  const wx = A[0]! * a.wx + A[1]! * a.wy + A[2]! * a.wz;
  const wy = A[3]! * a.wx + A[4]! * a.wy + A[5]! * a.wz;
  const wz = A[6]! * a.wx + A[7]! * a.wy + A[8]! * a.wz;
  const ux = b.vx - a.vx;
  const uy = b.vy - a.vy;
  const uz = b.vz - a.vz;
  const dx = b.px - a.px + ux * t;
  const dy = b.py - a.py + uy * t;
  const dz = b.pz - a.pz + uz * t;
  seen.x = ux - (wy * dz - wz * dy);
  seen.y = uy - (wz * dx - wx * dz);
  seen.z = uz - (wx * dy - wy * dx);
  seen.w = Math.hypot(B[0]! * b.wx + B[1]! * b.wy + B[2]! * b.wz - wx, B[3]! * b.wx + B[4]! * b.wy + B[5]! * b.wz - wy, B[6]! * b.wx + B[7]! * b.wy + B[8]! * b.wz - wz);
  const turn = Math.hypot(wx, wy, wz);
  const speed = Math.hypot(ux, uy, uz);
  seen.C = Math.hypot(seen.x, seen.y, seen.z) + turn * speed * span + seen.w * reach;
  seen.bend = turn * (2 * speed + turn * (Math.hypot(dx, dy, dz) + speed * span)) * span;
  return seen;
}
/** The fastest two bodies' points can move against each other over the interval, by how the second is seen from the first, m/s. */
export const seenBound = (a: Motion, b: Motion, span: number, reach: number): number => seenFrom(a, b, 0, span, reach).C;

/** How far ahead of the tolerance pairs are looked for in one advance, m (it bounds the pairs examined, not the result). */
export const ADVANCE_LOOK = 2;
/** A pair within the tolerance plus this is at the tolerance, m (the advance converges onto it geometrically). */
export const ADVANCE_SLACK = 1e-4;
/** Who only asks whether two pieces touch has them looked at where they would stand this far beyond the touch, m. */
const ADVANCE_PAST = 0.005;
/** The end of an axis's use is looked for in this many halvings at most, and is found when no more than this is left along it, m. */
const AXIS_STEPS = 8;
const AXIS_CLOSE = 1e-6;
/** More advances than this in one interval and the pair is taken as touching where it stands (a guard; a pass of 300 m at the look-ahead takes 150). */
export const ADVANCE_MAX = 4000;

export interface Impact {
  /** Time into the interval, s. */
  t: number;
  /** The pair of pieces within the tolerance at that time, in the first body's VES at that time. */
  hit: PairHit;
  /** The pose of the second body in the first's, and the first body's attitude, at that time. */
  pose: RelPose;
  attitudeA: Float64Array;
  /** Advances and pairs of pieces examined (diagnostic). */
  advances: number;
}

export function newImpact(hit: PairHit, pose: RelPose): Impact {
  return { t: 0, hit, pose, attitudeA: new Float64Array(9), advances: 0 };
}

/** A body's turn as it carries one of its pieces towards the other along a normal n: n and n x w in the body's axes, (n x w) . c, w^2 rho / 2. */
interface Turn {
  piece: Piece;
  nx: number;
  ny: number;
  nz: number;
  x: number;
  y: number;
  z: number;
  about: number;
  bend: number;
  /** How far the piece reaches along n now. */
  reach: number;
}
const newTurn = (): Turn => ({ piece: newPiece(), nx: 0, ny: 0, nz: 0, x: 0, y: 0, z: 0, about: 0, bend: 0, reach: 0 });
const turnA = newTurn();
const turnB = newTurn();
function turnOf(out: Turn, piece: Piece, mo: Motion, nx: number, ny: number, nz: number, w: number, rho: number): void {
  out.piece = piece;
  out.nx = nx;
  out.ny = ny;
  out.nz = nz;
  out.x = ny * mo.wz - nz * mo.wy;
  out.y = nz * mo.wx - nx * mo.wz;
  out.z = nx * mo.wy - ny * mo.wx;
  out.about = mo.cx * out.x + mo.cy * out.y + mo.cz * out.z;
  out.bend = 0.5 * w * w * rho;
  out.reach = reachAlong(piece, nx, ny, nz);
}
/** How far a turn can have carried its piece along n after s seconds, m: of a point r of it no more than s (w x r) . n + w^2 rho s^2 / 2, and (w x r) . n = r . (n x w). */
const carried = (u: Turn, s: number): number => reachAlong(u.piece, u.nx + s * u.x, u.ny + s * u.y, u.nz + s * u.z) - u.reach - s * u.about + u.bend * s * s;

/**
 * How long the two pieces stay apart along one axis, s, up to `rest`: they stand `apart` beyond the tolerance along it now, and
 * close at `along` but for their turns. What is left of the distance is concave in time (a reach is convex in its direction),
 * so where the line between two instants meets zero it is not used up yet.
 */
function apartFor(apart: number, along: number, rest: number): number {
  const left = (s: number): number => apart - along * s - carried(turnA, s) - carried(turnB, s);
  let end = left(rest);
  if (end > 0) return Infinity;
  let from = 0;
  let to = rest;
  let begin = apart;
  for (let k = 0; k < AXIS_STEPS && begin > AXIS_CLOSE; k++) {
    from += ((to - from) * begin) / (begin - end);
    begin = left(from);
    const half = 0.5 * (from + to);
    const l = left(half);
    if (l > 0) {
      from = half;
      begin = l;
    } else {
      to = half;
      end = l;
    }
  }
  return from;
}

/**
 * The first time in [0, T] at which the colliders of the two bodies are within `tol` of each other. True: the
 * time, the pair of pieces, the pose are in `out`. False: they stay farther apart than `tol` over the whole
 * interval (under the motion stated above). `near`: what is known of the two from a look before (it may be
 * of nothing); it keeps what the first look here finds when that reaches farther. `when` false: only whether is asked,
 * and nothing in `out` is to be read. The pair that closes first is then looked at where it would stand just past the touch, or
 * at the end: when it is within the tolerance there, the many small advances onto the touch are left out.
 */
export function advance(A: ColliderSet, B: ColliderSet, a: Motion, b: Motion, T: number, tol: number, out: Impact, near: Near, when = true): boolean {
  out.advances = 0;
  if (A.pieces.length === 0 || B.pieces.length === 0) return false;
  const ux = b.vx - a.vx;
  const uy = b.vy - a.vy;
  const uz = b.vz - a.vz;
  const wa = Math.sqrt(a.wx * a.wx + a.wy * a.wy + a.wz * a.wz);
  const wb = Math.sqrt(b.wx * b.wx + b.wy * b.wy + b.wz * b.wz);
  const ca = Math.sqrt(a.cx * a.cx + a.cy * a.cy + a.cz * a.cz);
  const cb = Math.sqrt(b.cx * b.cx + b.cy * b.cy + b.cz * b.cz);
  const apart = Math.sqrt(ux * ux + uy * uy + uz * uz) + wa * (A.radius + ca) + wb * (B.radius + cb);
  const C = when ? apart : Math.min(apart, seenBound(a, b, T, B.radius + cb));
  const att = out.attitudeA;
  const hit = out.hit;
  let t = 0;
  for (;;) {
    relPoseAt(a, b, t, out.pose, att);
    if (!when) seenFrom(a, b, t, T - t, 0);
    const look = Math.min(C * (T - t), ADVANCE_LOOK);
    let limit = tol + ADVANCE_SLACK + look;
    let safe = C > 0 ? look / C : Infinity;
    let touching = false;
    let keep = false;
    /** The pair that bounds `safe`, and when it stands past the touch, if it goes on closing as it does now. */
    let firstA = -1;
    let firstB = -1;
    let past = T;
    const visit = (h: PairHit, moved: Piece): number => {
      if (keep) foundNear(near, h);
      if (h.dist <= tol + ADVANCE_SLACK) {
        // The deepest of the pairs within the tolerance; of equals the first met.
        if (!touching || h.dist < hit.dist) {
          touching = true;
          hit.dist = h.dist;
          hit.nx = h.nx;
          hit.ny = h.ny;
          hit.nz = h.nz;
          hit.ax = h.ax;
          hit.ay = h.ay;
          hit.az = h.az;
          hit.bx = h.bx;
          hit.by = h.by;
          hit.bz = h.bz;
          hit.iterations = h.iterations;
          hit.pieceA = h.pieceA;
          hit.pieceB = h.pieceB;
        }
        if (!when) {
          // (That they touch is the answer: what the look has not come to is not known.)
          if (keep) near.A = null;
          return -Infinity;
        }
        // (Only a deeper pair is asked for now.)
        if (!keep) limit = hit.dist;
        return limit;
      }
      // The normal in the frame's axes, and how fast the pair can close along it.
      const nx = att[0]! * h.nx + att[1]! * h.ny + att[2]! * h.nz;
      const ny = att[3]! * h.nx + att[4]! * h.ny + att[5]! * h.nz;
      const nz = att[6]! * h.nx + att[7]! * h.ny + att[8]! * h.nz;
      const pa = A.pieces[h.pieceA]!;
      const pb = B.pieces[h.pieceB]!;
      const ra = Math.hypot(pa.cx - a.cx, pa.cy - a.cy, pa.cz - a.cz) + pa.bound;
      const rb = Math.hypot(pb.cx - b.cx, pb.cy - b.cy, pb.cz - b.cz) + pb.bound;
      const along = -(ux * nx + uy * ny + uz * nz);
      let c = along + wa * ra + wb * rb;
      if (!when) c = Math.min(c, seen.w * rb + seen.bend - (seen.x * nx + seen.y * ny + seen.z * nz));
      if (c > 0) {
        let s = (h.dist - tol) / c;
        // (The normal is the distance's to some thousandths: how far apart the two are along it is asked of the pieces.)
        const apart = s < safe ? beyondAlong(pa, moved, h.nx, h.ny, h.nz) - tol : 0;
        if (apart > 0) {
          const R = out.pose.R;
          turnOf(turnA, pa, a, h.nx, h.ny, h.nz, wa, ra);
          turnOf(turnB, pb, b, -(R[0]! * h.nx + R[3]! * h.ny + R[6]! * h.nz), -(R[1]! * h.nx + R[4]! * h.ny + R[7]! * h.nz), -(R[2]! * h.nx + R[5]! * h.ny + R[8]! * h.nz), wb, rb);
          s = Math.max(s, apartFor(apart, along, T - t));
        }
        if (s < safe) {
          safe = s;
          firstA = h.pieceA;
          firstB = h.pieceB;
          past = along > 0 ? Math.min(T, t + (h.dist - tol + ADVANCE_PAST) / along) : T;
          // What cannot close the rest of its distance sooner, at the most any pair closes at, need not be measured.
          if (!touching && !keep) limit = Math.min(limit, tol + ADVANCE_SLACK + C * safe);
        }
      }
      return limit;
    };
    if (!walkNear(near, A, B, out.pose, limit, visit)) {
      keep = out.advances === 0;
      if (keep) beginNear(near, A, B, out.pose, limit);
      walkPairs(A, B, out.pose, limit, visit);
    }
    out.advances++;
    if (touching || out.advances >= ADVANCE_MAX) {
      out.t = t;
      if (!touching) {
        // The guard: the closest pair where the search stands (none within reach: no impact).
        let any = false;
        walkPairs(A, B, out.pose, Infinity, (h) => {
          if (any && h.dist >= hit.dist) return hit.dist;
          any = true;
          hit.dist = h.dist;
          hit.nx = h.nx;
          hit.ny = h.ny;
          hit.nz = h.nz;
          hit.ax = h.ax;
          hit.ay = h.ay;
          hit.az = h.az;
          hit.bx = h.bx;
          hit.by = h.by;
          hit.bz = h.bz;
          hit.pieceA = h.pieceA;
          hit.pieceB = h.pieceB;
          return h.dist;
        });
        return any;
      }
      return true;
    }
    if (!(safe < T - t)) return false;
    if (!when && firstA >= 0) {
      relPoseAt(a, b, past, out.pose, att);
      if (gapOf(A, B, out.pose, firstA, firstB) <= tol) return true;
    }
    t += safe;
  }
}
