/**
 * REACH: how near two spheres are to meeting, which member a point meets first, and which members hang together.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { structureOf } from '../vessel';
import type { IslandDeps, Reach } from './api';
import type { IslandImpl } from './island';
import { posOf, velOf } from './reference';

/** `linkedTo`: above this many members the pairs are found in a grid (below it every pair is tried: cheaper than the grid). */
export const LINK_GRID_FROM = 48;

/** `linkedTo`: members whose reach is within this factor of the smallest are in the grid; one beyond it is tried against every member. */
export const LINK_REACH_SPREAD = 8;

/**
 * Reach between two spheres about one body (ARCHITECTURE 6.2 `tau`, 7.3): the distance between them, the
 * closing speed along the line, the join distance of the pair, and whether they join or have parted.
 */
export function pairReach(claim: IslandDeps['rules']['claim'], a: { r: Vec3; v: Vec3; radius: number }, b: { r: Vec3; v: Vec3; radius: number }): Omit<Reach, 'vesselId'> {
  const d = v3.sub(b.r, a.r);
  const range = v3.len(d);
  const distance = range - a.radius - b.radius;
  const closingSpeed = range > 0 ? -v3.dot(d, v3.sub(b.v, a.v)) / range : 0;
  const joinDistance = claim.joinDistanceBase + claim.joinClosingTime * Math.max(0, closingSpeed);
  return { distance, closingSpeed, joinDistance, joins: distance < joinDistance, parted: distance > claim.islandPartFactor * joinDistance, tau: reachTime(distance - joinDistance, closingSpeed, claim.reachAcceleration) };
}

/** Time to close `gap` metres at `closingSpeed` with the worst-case mutual acceleration, s. */
export function reachTime(gap: number, closingSpeed: number, acceleration: number): number {
  if (gap <= 0) return 0;
  // gap = u t + a t^2 / 2 with u the closing speed (negative = opening): the positive root.
  const u = closingSpeed;
  return (-u + Math.sqrt(u * u + 2 * acceleration * gap)) / acceleration;
}

export function reach(island: IslandImpl, point: { r: Vec3; v: Vec3; radius: number }, exceptId?: string): Reach {
  const claim = island.deps.rules.claim;
  let best: Reach = { distance: Infinity, closingSpeed: 0, joinDistance: claim.joinDistanceBase, joins: false, parted: true, tau: Infinity, vesselId: null };
  const ut = island.ut;
  for (const rec of island.recs) {
    if (rec.vessel.id === exceptId) continue;
    const r: Reach = { ...pairReach(claim, point, { r: posOf(island, rec, ut), v: velOf(island, rec, ut), radius: structureOf(rec.vessel).boundingRadius }), vesselId: rec.vessel.id };
    if (r.tau < best.tau || (r.tau === best.tau && r.distance < best.distance)) best = { ...r, parted: best.parted && r.parted };
    else best.parted = best.parted && r.parted;
  }
  return best;
}

export function linkedTo(island: IslandImpl, vesselId: string): ReadonlySet<string> {
  const linked = new Set<string>();
  const start = island.rec(vesselId);
  if (!start) return linked;
  const claim = island.deps.rules.claim;
  const ut = island.ut;
  const recs = island.recs;
  const n = recs.length;
  const spheres = recs.map((rec) => ({ r: posOf(island, rec, ut), v: velOf(island, rec, ut), radius: structureOf(rec.vessel).boundingRadius }));
  const taken = new Uint8Array(n);
  const open: number[] = [start.slot];
  taken[start.slot] = 1;
  linked.add(vesselId);
  // The rule itself, on one pair: `y` hangs together with `x` unless the two have parted.
  const visit = (x: number, y: number): void => {
    if (taken[y] === 1 || pairReach(claim, spheres[x]!, spheres[y]!).parted) return;
    taken[y] = 1;
    linked.add(recs[y]!.vessel.id);
    open.push(y);
  };
  if (n <= LINK_GRID_FROM) {
    while (open.length > 0) {
      const x = open.pop()!;
      for (let y = 0; y < n; y++) visit(x, y);
    }
    return linked;
  }
  // A large island: the same rule on the pairs that can meet it, found in a grid. Two members are linked at a
  // range of at most their radii + factor x (base + closing time x closing speed), and the closing speed is at
  // most the sum of their speeds relative to any one velocity (the start member's): each member has a REACH,
  // radius + factor x (base / 2 + closing time x that speed), and a linked pair is no farther apart than the sum
  // of its two reaches. Members within `LINK_REACH_SPREAD` of the smallest reach are in cells of twice that
  // size (a linked pair of them is in neighbouring cells); the few beyond it (they cross the island at
  // kilometres a second) are tried against every member.
  const v0 = spheres[start.slot]!.v;
  const half = 0.5 * claim.islandPartFactor * claim.joinDistanceBase;
  const perSpeed = claim.islandPartFactor * claim.joinClosingTime;
  const reachOf = new Float64Array(n);
  let least = Infinity;
  for (let i = 0; i < n; i++) {
    const s = spheres[i]!;
    const reach = (s.radius + half + perSpeed * v3.dist(s.v, v0)) * (1 + 1e-9) + 1e-6;
    reachOf[i] = reach;
    if (reach < least) least = reach;
  }
  const cap = LINK_REACH_SPREAD * least;
  const size = 2 * cap;
  const cellOf = new Int32Array(3 * n);
  const cells = new Map<number, number[]>();
  const wide: number[] = [];
  const key = (ix: number, iy: number, iz: number): number => Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
  for (let i = 0; i < n; i++) {
    if (!(reachOf[i]! <= cap)) {
      wide.push(i);
      continue;
    }
    const r = spheres[i]!.r;
    const ix = (cellOf[3 * i] = Math.floor(r.x / size));
    const iy = (cellOf[3 * i + 1] = Math.floor(r.y / size));
    const iz = (cellOf[3 * i + 2] = Math.floor(r.z / size));
    const k = key(ix, iy, iz);
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  }
  while (open.length > 0) {
    const x = open.pop()!;
    if (!(reachOf[x]! <= cap)) {
      for (let y = 0; y < n; y++) visit(x, y);
      continue;
    }
    for (const y of wide) visit(x, y);
    // (Two cells that share a key are looked at as one: a pair is still judged by the rule, and once.)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = cells.get(key(cellOf[3 * x]! + dx, cellOf[3 * x + 1]! + dy, cellOf[3 * x + 2]! + dz));
          if (list) for (const y of list) visit(x, y);
        }
      }
    }
  }
  return linked;
}
