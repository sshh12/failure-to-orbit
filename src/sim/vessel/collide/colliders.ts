/**
 * The colliders of a vessel: the convex pieces of its parts in VES under a bounding-volume
 * tree, kept with the vessel's structure cache, and the queries between the colliders of two vessels.
 *
 * The set is DERIVED: it is built on demand from the part set, the part poses and the deployment of the legs,
 * holds no state, and is made again whenever the structure cache is (every change of the part set replaces
 * that cache: `invalidateStructure`) or a leg has moved. Two vessels in the same state have the same set.
 *
 * Queries take the pose of the second vessel's VES in the first's (`RelPose`: x_first = R x_second + t) and
 * answer in the FIRST vessel's VES, where every number is metres from that vessel's own origin: the island's
 * frame, at 30 AU as in low orbit, enters only through the difference of the two origins.
 */
import { structureOf } from '../structure';
import type { Vessel } from '../types';
import { newClosest, newPiece, partedBeyond, pieceDistance, sunkBeyond, transformPiece, type Closest, type Piece } from './convex';
import { partPieces } from './shapes';

export interface ColliderSet {
  pieces: Piece[];
  /** Tree nodes: the bounding sphere (x, y, z, radius) of node k at 4 k. */
  spheres: Float64Array;
  /** Children of node k; a leaf has `left` = -1 - (piece index) and `right` = -1. */
  left: Int32Array;
  right: Int32Array;
  /** Radius about the VES origin that contains every piece. */
  radius: number;
  /** The thinnest piece's smallest dimension, m (Infinity for an empty set). */
  thin: number;
  /** Farthest point of each piece from the VES origin, m. */
  reach: Float64Array;
  /** Deployment of every leg set the set was built with. */
  legs: number[];
  /** And how often a load of its vessel had been moved then (`Structure.moved`). */
  moved: number;
}

const cache = new WeakMap<object, ColliderSet>();

/** The colliders of a vessel as it is now. */
export function collidersOf(vessel: Vessel): ColliderSet {
  const st = structureOf(vessel);
  const have = cache.get(st);
  if (have !== undefined) {
    const legs = st.fitted.legs;
    let same = have.moved === st.moved && have.legs.length === legs.length;
    for (let i = 0; same && i < legs.length; i++) if (legs[i]!.state.deploy !== have.legs[i]) same = false;
    if (same) return have;
  }
  const set = buildColliders(vessel);
  set.legs = st.fitted.legs.map((l) => l.state.deploy);
  set.moved = st.moved;
  cache.set(st, set);
  return set;
}

/** Build the collider set of a vessel from its parts (no cache). */
export function buildColliders(vessel: Vessel): ColliderSet {
  const pieces: Piece[] = [];
  for (let i = 0; i < vessel.parts.length; i++) partPieces(vessel.parts[i]!, i, pieces);
  return colliderSet(pieces);
}

/** Pieces that move as one, each with the number of what it belongs to (`Piece.part`), under their tree. */
export function colliderSet(pieces: Piece[]): ColliderSet {
  const n = pieces.length;
  const spheres = new Float64Array(4 * Math.max(1, 2 * n - 1));
  const left = new Int32Array(Math.max(1, 2 * n - 1));
  const right = new Int32Array(Math.max(1, 2 * n - 1));
  const reach = new Float64Array(n);
  let radius = 0;
  let thin = Infinity;
  for (let i = 0; i < n; i++) {
    const p = pieces[i]!;
    reach[i] = Math.hypot(p.cx, p.cy, p.cz) + p.bound;
    if (reach[i]! > radius) radius = reach[i]!;
    if (p.thin < thin) thin = p.thin;
  }
  let next = 0;
  const build = (ids: number[]): number => {
    const node = next++;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const i of ids) {
      cx += pieces[i]!.cx;
      cy += pieces[i]!.cy;
      cz += pieces[i]!.cz;
    }
    cx /= ids.length;
    cy /= ids.length;
    cz /= ids.length;
    let r = 0;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const i of ids) {
      const p = pieces[i]!;
      r = Math.max(r, Math.hypot(p.cx - cx, p.cy - cy, p.cz - cz) + p.bound);
      lo[0] = Math.min(lo[0]!, p.cx);
      lo[1] = Math.min(lo[1]!, p.cy);
      lo[2] = Math.min(lo[2]!, p.cz);
      hi[0] = Math.max(hi[0]!, p.cx);
      hi[1] = Math.max(hi[1]!, p.cy);
      hi[2] = Math.max(hi[2]!, p.cz);
    }
    spheres[4 * node] = cx;
    spheres[4 * node + 1] = cy;
    spheres[4 * node + 2] = cz;
    spheres[4 * node + 3] = r;
    if (ids.length === 1) {
      left[node] = -1 - ids[0]!;
      right[node] = -1;
      return node;
    }
    // Split at the median along the axis the centres are spread widest on (ties by piece index: one tree per state).
    const e0 = hi[0]! - lo[0]!;
    const e1 = hi[1]! - lo[1]!;
    const e2 = hi[2]! - lo[2]!;
    const axis = e0 >= e1 && e0 >= e2 ? 0 : e1 >= e2 ? 1 : 2;
    const key = (i: number): number => (axis === 0 ? pieces[i]!.cx : axis === 1 ? pieces[i]!.cy : pieces[i]!.cz);
    const sorted = ids.slice().sort((a, b) => key(a) - key(b) || a - b);
    const half = sorted.length >> 1;
    left[node] = build(sorted.slice(0, half));
    right[node] = build(sorted.slice(half));
    return node;
  };
  if (n > 0) build(pieces.map((_, i) => i));
  return { pieces, spheres, left, right, radius, thin, reach, legs: [], moved: 0 };
}

/** The pose of the second vessel's VES in the first's: x_first = R x_second + t (R row-major). */
export interface RelPose {
  R: Float64Array;
  tx: number;
  ty: number;
  tz: number;
}

export const newRelPose = (): RelPose => ({ R: new Float64Array(9), tx: 0, ty: 0, tz: 0 });

/**
 * The relative pose from two rotation matrices VES -> frame (row-major) and the vector from the first
 * origin to the second in the frame's axes.
 */
export function relPoseOf(mA: ArrayLike<number>, mB: ArrayLike<number>, dx: number, dy: number, dz: number, out: RelPose): RelPose {
  const R = out.R;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) R[3 * i + j] = mA[i]! * mB[j]! + mA[3 + i]! * mB[3 + j]! + mA[6 + i]! * mB[6 + j]!;
  }
  out.tx = mA[0]! * dx + mA[3]! * dy + mA[6]! * dz;
  out.ty = mA[1]! * dx + mA[4]! * dy + mA[7]! * dz;
  out.tz = mA[2]! * dx + mA[5]! * dy + mA[8]! * dz;
  return out;
}

/** A pair of pieces within reach of each other, as a query reports it (all in the first vessel's VES). */
export interface PairHit extends Closest {
  /** Indices of the two pieces in their sets. */
  pieceA: number;
  pieceB: number;
}

export const newPairHit = (): PairHit => ({ ...newClosest(), pieceA: -1, pieceB: -1 });

// The second set's pieces in the first's frame, made when a pair of leaves is first met in a query.
let moved: Piece[] = [];
let movedStamp = new Int32Array(0);
let stamp = 0;
/** A piece of a query of one pair (`gapOf`), in the first set's frame. */
const lone = newPiece();
const stackA = new Int32Array(256);
const stackB = new Int32Array(256);
const hit = newPairHit();

/** Counters of the queries since `resetQueryCounters` (diagnostics and the cost tests): `parted` = the piece pairs a pre-test settled: farther apart than the limit, or deeper in each other than was asked (not measured). */
export const queryCounters = { queries: 0, nodePairs: 0, piecePairs: 0, parted: 0, gjkIterations: 0 };
export function resetQueryCounters(): void {
  queryCounters.queries = 0;
  queryCounters.nodePairs = 0;
  queryCounters.piecePairs = 0;
  queryCounters.parted = 0;
  queryCounters.gjkIterations = 0;
}

/**
 * The pre-test of `walkPairs` (`partedBeyond` of ./convex.ts), on. A PROOF'S SWITCH, not a setting: a test turns
 * it off to fly the same scene on the distance alone and hold the two answers against each other (the pairs
 * met, their order, every number of every hit).
 */
let preTest = true;
export function setPairPreTest(on: boolean): void {
  preTest = on;
}

/** A query of the second set's pieces begins: none of them stands in the first's frame yet. */
function begin(B: ColliderSet): void {
  queryCounters.queries++;
  if (moved.length < B.pieces.length) {
    while (moved.length < B.pieces.length) moved.push(newPiece());
    const grown = new Int32Array(moved.length);
    grown.set(movedStamp);
    movedStamp = grown;
  }
  stamp++;
}

/** One pair of pieces of a query, visited when it is closer than `limit`; the limit to go on with. One that stands deeper than `deep` may be told at -Infinity, unmeasured. */
function measure(A: ColliderSet, B: ColliderSet, pose: RelPose, ia: number, ib: number, limit: number, visit: (h: PairHit, moved: Piece) => number, deep: number): number {
  if (movedStamp[ib] !== stamp) {
    transformPiece(B.pieces[ib]!, pose.R, pose.tx, pose.ty, pose.tz, moved[ib]!);
    movedStamp[ib] = stamp;
  }
  queryCounters.piecePairs++;
  if (deep < Infinity && sunkBeyond(A.pieces[ia]!, moved[ib]!, deep)) {
    queryCounters.parted++;
    hit.dist = -Infinity;
    hit.pieceA = ia;
    hit.pieceB = ib;
    return visit(hit, moved[ib]!);
  }
  // (A pair an axis shows farther apart than the limit is one the distance would report so: it is not measured.)
  if (preTest && partedBeyond(A.pieces[ia]!, moved[ib]!, limit)) {
    queryCounters.parted++;
    return limit;
  }
  const d = pieceDistance(A.pieces[ia]!, moved[ib]!, hit);
  queryCounters.gjkIterations += hit.iterations;
  if (!(d <= limit)) return limit;
  hit.pieceA = ia;
  hit.pieceB = ib;
  return visit(hit, moved[ib]!);
}

/** The distance of one pair of pieces of two sets, as a walk would report it. */
export function gapOf(A: ColliderSet, B: ColliderSet, pose: RelPose, ia: number, ib: number): number {
  transformPiece(B.pieces[ib]!, pose.R, pose.tx, pose.ty, pose.tz, lone);
  queryCounters.queries++;
  queryCounters.piecePairs++;
  const d = pieceDistance(A.pieces[ia]!, lone, hit);
  queryCounters.gjkIterations += hit.iterations;
  return d;
}

/**
 * WHAT A WALK FOUND, for the walks of the same two sets that follow it: every pair of their pieces that was closer than
 * `limit` in `pose`, in the order met, with its distance. A pair that stood farther than what the two have moved since
 * cannot be near now, and is not measured again: the sub-steps of a contact ask for the same few pairs again and again.
 */
export interface Near {
  A: ColliderSet | null;
  B: ColliderSet | null;
  pose: RelPose;
  limit: number;
  /** Piece of the first, piece of the second, distance. */
  pairs: number[];
}
export const newNear = (): Near => ({ A: null, B: null, pose: newRelPose(), limit: -Infinity, pairs: [] });

/** `near` is to hold what a walk of the two in `pose` finds within `limit` (`foundNear` each pair of it). */
export function beginNear(near: Near, A: ColliderSet, B: ColliderSet, pose: RelPose, limit: number): void {
  near.A = A;
  near.B = B;
  near.pose.R.set(pose.R);
  near.pose.tx = pose.tx;
  near.pose.ty = pose.ty;
  near.pose.tz = pose.tz;
  near.limit = limit;
  near.pairs.length = 0;
}
export function foundNear(near: Near, h: PairHit): void {
  near.pairs.push(h.pieceA, h.pieceB, h.dist);
}

/** Two measures of one distance agree within this, m. */
const NEAR_GUARD = 1e-6;

/** `walkPairs` told from `near`: the same visits in the same order. False, and nothing visited: it does not reach that far. */
export function walkNear(near: Near, A: ColliderSet, B: ColliderSet, pose: RelPose, limit: number, visit: (h: PairHit, moved: Piece) => number, deep = Infinity): boolean {
  if (near.A !== A || near.B !== B) return false;
  // No point of the second set has moved farther against the first than this.
  let turn = 0;
  for (let i = 0; i < 9; i++) turn += (pose.R[i]! - near.pose.R[i]!) ** 2;
  const shift = Math.hypot(pose.tx - near.pose.tx, pose.ty - near.pose.ty, pose.tz - near.pose.tz) + Math.sqrt(turn) * B.radius + NEAR_GUARD;
  if (!(limit + shift <= near.limit)) return false;
  begin(B);
  const { pairs } = near;
  for (let k = 0; k < pairs.length; k += 3) {
    const d = pairs[k + 2]!;
    // (What lay deeper than `deep` by more than the two have moved lies deeper than it still: nobody asks about it.)
    if (d - shift <= limit && !(d > -Infinity && d + shift < -deep)) limit = measure(A, B, pose, pairs[k]!, pairs[k + 1]!, limit, visit, deep);
  }
  return true;
}

/**
 * Walk the pairs of pieces of two sets that are closer than `limit` (their bounding spheres first, then the
 * pieces): `visit` is given each such pair with its distance, normal and closest points and returns the limit
 * to go on with (the same, or a smaller one: a search for the minimum hands back the distance it found), and the second
 * set's piece as it stands in the first's frame (the walk's own object, good until the visit returns).
 * Pairs are met in a fixed order (the trees', which are functions of the two states). `deep`: who does not care how much
 * deeper than this two pieces lie in each other is told of them at a distance of -Infinity, with no points and no normal.
 */
export function walkPairs(A: ColliderSet, B: ColliderSet, pose: RelPose, limit: number, visit: (h: PairHit, moved: Piece) => number, deep = Infinity): void {
  if (A.pieces.length === 0 || B.pieces.length === 0) return;
  begin(B);
  const R = pose.R;
  const sa = A.spheres;
  const sb = B.spheres;
  let top = 0;
  stackA[0] = 0;
  stackB[0] = 0;
  top = 1;
  while (top > 0) {
    top--;
    const na = stackA[top]!;
    const nb = stackB[top]!;
    queryCounters.nodePairs++;
    const bx = sb[4 * nb]!;
    const by = sb[4 * nb + 1]!;
    const bz = sb[4 * nb + 2]!;
    const dx = R[0]! * bx + R[1]! * by + R[2]! * bz + pose.tx - sa[4 * na]!;
    const dy = R[3]! * bx + R[4]! * by + R[5]! * bz + pose.ty - sa[4 * na + 1]!;
    const dz = R[6]! * bx + R[7]! * by + R[8]! * bz + pose.tz - sa[4 * na + 2]!;
    const ra = sa[4 * na + 3]!;
    const rb = sb[4 * nb + 3]!;
    const reach = limit + ra + rb;
    if (reach < 0 || dx * dx + dy * dy + dz * dz > reach * reach) continue;
    const la = A.left[na]!;
    const lb = B.left[nb]!;
    if (la < 0 && lb < 0) {
      limit = measure(A, B, pose, -1 - la, -1 - lb, limit, visit, deep);
      continue;
    }
    if (top + 2 > stackA.length) throw new Error('walkPairs: the collider trees are deeper than the traversal stack');
    // Open the larger node (a leaf cannot be opened).
    if (lb < 0 || (la >= 0 && ra >= rb)) {
      stackA[top] = A.right[na]!;
      stackB[top] = nb;
      top++;
      stackA[top] = la;
      stackB[top] = nb;
      top++;
    } else {
      stackA[top] = na;
      stackB[top] = B.right[nb]!;
      top++;
      stackA[top] = na;
      stackB[top] = lb;
      top++;
    }
  }
}

/**
 * The closest pair of pieces of two sets, if any is closer than `limit`: its distance (negative = overlap),
 * normal and closest points into `out`. Returns false when every pair is farther than `limit`.
 */
export function closestPair(A: ColliderSet, B: ColliderSet, pose: RelPose, limit: number, out: PairHit): boolean {
  let found = false;
  walkPairs(A, B, pose, limit, (h) => {
    // Of equally close pairs the first met stays (a fixed order).
    if (found && h.dist >= out.dist) return out.dist;
    found = true;
    copyHit(h, out);
    return h.dist;
  });
  return found;
}

export function copyHit(h: PairHit, out: PairHit): void {
  out.dist = h.dist;
  out.nx = h.nx;
  out.ny = h.ny;
  out.nz = h.nz;
  out.ax = h.ax;
  out.ay = h.ay;
  out.az = h.az;
  out.bx = h.bx;
  out.by = h.by;
  out.bz = h.bz;
  out.iterations = h.iterations;
  out.pieceA = h.pieceA;
  out.pieceB = h.pieceB;
}
