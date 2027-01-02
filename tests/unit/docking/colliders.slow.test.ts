/**
 * The collider library (work package contact-docking): the distance between convex pieces
 * against closed forms (parallel and nearly parallel faces among them), the pieces of real parts, the
 * bounding-volume tree against every pair, and the clearance query it replaces.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CollisionShapeDef, DefLibrary } from '@/core/contracts/defs';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { advance, newImpact, newMotion, type Motion } from '@/sim/contact/advance';
import { buildColliders, closestPair, collidersOf, newNear, newPairHit, newRelPose, queryCounters, resetQueryCounters, setPairPreTest, walkPairs } from '@/sim/vessel/collide/colliders';
import { newClosest, pieceDistance, transformPiece, newPiece, type Piece } from '@/sim/vessel/collide/convex';
import { partPieces, PIECE_MARGIN } from '@/sim/vessel/collide/shapes';
import { poseBetween, vesselDistance, vesselsWithin } from '@/sim/vessel/collide/vessels';
import { assembleVessel, seededCraftIds, splitForStage, vesselClearanceDetail, type Vessel } from '@/sim/vessel';
import type { PartRuntime } from '@/sim/vessel/types';
import { loadLibrary, setup } from '../sim-island/helpers';
import { shedPieces } from './wreckScenes';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** The pieces of one authored shape placed at `pos` with attitude `rot`. */
function shape(s: CollisionShapeDef, pos: Vec3 = v3.zero(), rot: Quat = quat.identity()): Piece[] {
  const part = { def: { bounds: { radius: 1, yMin: 0, yMax: 1 }, collision: [s], modules: [] }, pos, rot, panel: null, modules: [] } as unknown as PartRuntime;
  const out: Piece[] = [];
  partPieces(part, 0, out);
  return out;
}
const one = (s: CollisionShapeDef, pos?: Vec3, rot?: Quat): Piece => shape(s, pos, rot)[0]!;
const cyl = (radius: number, yMin: number, yMax: number): CollisionShapeDef => ({ kind: 'cylinder', radius, yMin, yMax });
const res = newClosest();
const dist = (a: Piece, b: Piece): number => pieceDistance(a, b, res);
const rotX = (angle: number): Quat => quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, angle);
const rotZ = (angle: number): Quat => quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, angle);

describe('distance between convex pieces', () => {
  it('two parallel faces: the gap, exactly, and a normal along the axis', () => {
    const a = one(cyl(1, -1, 1));
    for (const gap of [1e-4, 0.003, 0.1, 0.5, 20]) {
      for (const lateral of [0, 0.3, 1.2]) {
        const b = one(cyl(0.78, 0, 0.5), { x: lateral, y: 1 + gap, z: 0 });
        expect(Math.abs(dist(a, b) - gap)).toBeLessThan(1e-12);
        expect(res.ny).toBeCloseTo(1, 12);
        expect(res.iterations).toBeLessThan(12);
      }
    }
  });

  it('nearly parallel faces: the closest rim point, to a nanometre', () => {
    const a = one(cyl(1, -1, 1));
    for (const tilt of [1e-6, 1e-4, 1e-3, 0.01, 0.1]) {
      // b's lower face is 0.2 above a's upper face at b's axis and tilted about x: its rim comes down by about r sin(tilt).
      const r = 0.78;
      const b = one(cyl(r, 0, 0.5), { x: 0, y: 1.2, z: 0 }, rotX(tilt));
      // Closed form with the rim rounded by the margin m: the core rim circle (radius r - m, height m in b's frame) plus the ball.
      const m = PIECE_MARGIN;
      const lowest = 1.2 + m * Math.cos(tilt) - (r - m) * Math.sin(tilt) - m;
      expect(Math.abs(dist(a, b) - (lowest - 1))).toBeLessThan(1e-9);
    }
  });

  it('cylinders side by side, crossed, and end to side', () => {
    const a = one(cyl(1, -2, 2));
    expect(Math.abs(dist(a, one(cyl(0.5, -2, 2), { x: 1.7, y: 0, z: 0 })) - 0.2)).toBeLessThan(1e-10);
    // Crossed at right angles: the two walls.
    expect(Math.abs(dist(a, one(cyl(0.5, -2, 2), { x: 0, y: 0, z: 1.9 }, rotZ(Math.PI / 2))) - 0.4)).toBeLessThan(1e-10);
    // b's end face against a's wall.
    expect(Math.abs(dist(a, one(cyl(0.5, -2, 2), { x: 3.25, y: 0, z: 0 }, rotZ(Math.PI / 2))) - 0.25)).toBeLessThan(1e-10);
  });

  it('a flat face against a wall, in both orders (a search direction along an axis has no lateral part)', () => {
    // A port's face 5 cm from a hull's side wall, the port's axis at right angles to the hull's: the closest
    // features are a generator of the wall and the face. The search direction becomes the port's own axis to
    // rounding; what the subtraction leaves of it must not be taken for a lateral direction.
    const q = quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 });
    for (const gap of [0.05, 0.5, 0.001]) {
      for (const along of [0.4, 4, 4.8, 9]) {
        const hull = one(cyl(2.2, 0, 9.6));
        const port = one(cyl(0.78, 0, 0.5), { x: 0, y: along, z: 2.2 + 0.5 + gap }, q);
        const capsule = one(cyl(2, -0.45, 2.85), { x: 0, y: along, z: 2.2 + 3.65 + gap }, q);
        expect(Math.abs(dist(hull, port) - gap)).toBeLessThan(1e-9);
        expect(res.iterations).toBeLessThan(12);
        expect(Math.abs(dist(port, hull) - gap)).toBeLessThan(1e-9);
        expect(Math.abs(dist(hull, capsule) - (gap + 0.8))).toBeLessThan(1e-9);
        expect(Math.abs(dist(capsule, hull) - (gap + 0.8))).toBeLessThan(1e-9);
      }
    }
  });

  it('a capsule is exact; a frustum has its wall where the data puts it', () => {
    const ball = (x: number, y: number, z: number, radius: number): Piece => one({ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius }, { x, y, z });
    expect(Math.abs(dist(ball(0, 0, 0, 0.4), ball(3, 4, 0, 0.6)) - 4)).toBeLessThan(1e-12);
    const strut = one({ kind: 'capsule', a: [0, -1, 0], b: [0, 1, 0], radius: 0.1 });
    expect(Math.abs(dist(strut, ball(2, 0.3, 0, 0.5)) - 1.4)).toBeLessThan(1e-12);
    // A cone frustum r 2 -> 1 over 2 m of height: a small ball beside its wall at mid height.
    const f = one({ kind: 'frustum', r0: 2, y0: 0, r1: 1, y1: 2 });
    const slant = Math.hypot(1, 2);
    const wall = (3 - 1.5) * (2 / slant);
    expect(Math.abs(dist(f, ball(3, 1, 0, 0.05)) - (wall - 0.05))).toBeLessThan(1e-9);
  });

  it('boxes: face, edge and corner', () => {
    const a = one({ kind: 'box', centre: [0, 0, 0], size: [2, 2, 2] });
    const b = (x: number, y: number, z: number, rot?: Quat): Piece => one({ kind: 'box', centre: [0, 0, 0], size: [1, 1, 1] }, { x, y, z }, rot);
    expect(Math.abs(dist(a, b(1.75, 0.2, -0.3)) - 0.25)).toBeLessThan(1e-12);
    // Edge to edge and corner to corner, both rounded by the margin: the core edges are (1 - m) and (0.5 - m) from the centres.
    const m = PIECE_MARGIN;
    const core = Math.hypot(2 - (1 - m) - (0.5 - m), 2 - (1 - m) - (0.5 - m));
    expect(Math.abs(dist(a, b(2, 2, 0)) - (core - 2 * m))).toBeLessThan(1e-12);
    const corner = Math.sqrt(3) * (2 - (1 - m) - (0.5 - m));
    expect(Math.abs(dist(a, b(2, 2, 2)) - (corner - 2 * m))).toBeLessThan(1e-12);
  });

  it('overlap: shallow by the same query, deep by the separating axes', () => {
    const a = one(cyl(1, -1, 1));
    // Faces 5 mm inside each other.
    expect(Math.abs(dist(a, one(cyl(0.78, 0, 0.5), { x: 0.2, y: 0.995, z: 0 })) + 0.005)).toBeLessThan(1e-12);
    expect(res.ny).toBeCloseTo(1, 12);
    // 30 cm deep.
    const deep = dist(a, one(cyl(0.78, 0, 0.5), { x: 0.2, y: 0.7, z: 0 }));
    expect(Math.abs(deep + 0.3)).toBeLessThan(1e-9);
    expect(res.ny).toBeCloseTo(1, 9);
    const box = one({ kind: 'box', centre: [0, 0, 0], size: [2, 2, 2] });
    const other = one({ kind: 'box', centre: [0, 0, 0], size: [1, 1, 1] }, { x: 1.2, y: 0.1, z: 0.2 });
    expect(Math.abs(dist(box, other) + 0.3)).toBeLessThan(1e-9);
    expect(res.nx).toBeCloseTo(1, 9);
    // The witness points lie on the two surfaces along the normal.
    expect(Math.abs(res.bx - res.ax + 0.3)).toBeLessThan(1e-9);
  });

  it('a shell is hollow: a ball inside it touches nothing, a wedge is where the ring is', () => {
    const ring = shape({ kind: 'shell', rInner: 4.35, rOuter: 4.5, yMin: 0, yMax: 6.6, segments: 16 });
    expect(ring.length).toBe(16);
    const ball = one({ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 2 }, { x: 0, y: 3, z: 0 });
    let min = Infinity;
    for (const w of ring) min = Math.min(min, dist(w, ball));
    // The chord of the inner arc is 4.35 cos(pi / 16) from the axis.
    expect(Math.abs(min - (4.35 * Math.cos(Math.PI / 16) - 2))).toBeLessThan(1e-9);
    const outside = one({ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 0.5 }, { x: 0, y: 3, z: 6 });
    min = Infinity;
    for (const w of ring) min = Math.min(min, dist(w, outside));
    expect(min).toBeGreaterThan(6 - 4.5 / Math.cos(Math.PI / 16) - 0.5 - 1e-9);
    expect(min).toBeLessThan(6 - 4.5 - 0.5 + 1e-9);
  });

  it('a random pair has the distance of a dense search over directions (a lower bound that is attained)', () => {
    // For convex sets the distance is the largest separation over directions: h(d) = min_B p.d - max_A p.d.
    let seed = 12345;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const shapes: CollisionShapeDef[] = [cyl(0.8, -0.6, 0.9), { kind: 'frustum', r0: 1.2, y0: -0.5, r1: 0.3, y1: 1.1 }, { kind: 'box', centre: [0.1, 0, -0.2], size: [1.5, 0.4, 0.9], rotationDeg: [10, 20, 30] }, { kind: 'capsule', a: [-0.5, 0, 0], b: [0.7, 0.2, 0], radius: 0.25 }, { kind: 'hull', points: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.8, 0.8, 0.8]] }];
    let worst = 0;
    for (let n = 0; n < 200; n++) {
      const sa = shapes[Math.floor(rnd() * shapes.length)]!;
      const sb = shapes[Math.floor(rnd() * shapes.length)]!;
      const a = one(sa, v3.zero(), quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 }));
      const dir = v3.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5 });
      const b = one(sb, v3.scale(dir, 2.5 + 3 * rnd()), quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 }));
      const d = dist(a, b);
      if (d <= 0) continue;
      // The normal GJK found separates the two by exactly d (checked through the pieces' own support in that direction).
      const n1 = { x: res.nx, y: res.ny, z: res.nz };
      const gapAlong = v3.dot(v3.sub({ x: res.bx, y: res.by, z: res.bz }, { x: res.ax, y: res.ay, z: res.az }), n1);
      expect(Math.abs(gapAlong - d)).toBeLessThan(1e-9);
      // No direction near the normal separates them by more (a perturbed normal gives less): d is the maximum.
      for (let k = 0; k < 8; k++) {
        const p = v3.normalize(v3.add(n1, v3.scale({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5 }, 0.05)));
        const far = separation(a, b, p);
        worst = Math.max(worst, far - d);
        expect(far).toBeLessThan(d + 1e-9);
      }
      expect(separation(a, b, n1)).toBeGreaterThan(d - 1e-8);
    }
    expect(worst).toBeLessThan(1e-9);
  });
});

/** min over B of p.d less max over A of p.d, by dense sampling of the two surfaces through the pieces' own distance to far planes. */
function separation(a: Piece, b: Piece, d: Vec3): number {
  // A very large flat box far away along +-d is a plane: the distance to it gives the extent of a piece along d.
  const plane = (sign: number): Piece => {
    const q = quat.fromTo({ x: 0, y: 1, z: 0 }, v3.scale(d, sign));
    return one({ kind: 'box', centre: [0, 0, 0], size: [4000, 2, 4000] }, v3.scale(d, sign * 1001), q);
  };
  const tmp = newClosest();
  const maxA = 1000 - pieceDistance(a, plane(1), tmp);
  const minB = -(1000 - pieceDistance(b, plane(-1), tmp));
  return minB - maxA;
}

function craft(id: string, stagesFired: number, r: Vec3, q: Quat = quat.identity()): Vessel {
  const vessel = assembleVessel(defs, 'meridian-lunar', { stagesAlreadyFired: stagesFired, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  vessel.r = r;
  vessel.q = q;
  return vessel;
}

describe('the colliders of a vessel', () => {
  it('every part has its pieces; the tree finds the pair that every pair gives', () => {
    // (A craft id is never 'a', the prefix of an assembly's vessel id: src/sim/vessel/ids.ts `assertIssuedCraftId`.)
    const a = craft('ca', 0, v3.zero());
    const A = collidersOf(a);
    expect(new Set(A.pieces.map((p) => p.part)).size).toBe(a.parts.length);
    expect(collidersOf(a)).toBe(A);
    let seed = 99;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const hit = newPairHit();
    const moved = newPiece();
    const each = newClosest();
    for (let n = 0; n < 40; n++) {
      const q = quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 });
      const b = craft('b', 4, { x: 8 + 20 * rnd(), y: 60 * rnd(), z: 10 * rnd() - 5 }, q);
      const B = collidersOf(b);
      const pose = poseBetween(a, b);
      expect(closestPair(A, B, pose, Infinity, hit)).toBe(true);
      let best = Infinity;
      for (const pa of A.pieces) {
        for (const pb of B.pieces) {
          transformPiece(pb, pose.R, pose.tx, pose.ty, pose.tz, moved);
          best = Math.min(best, pieceDistance(pa, moved, each));
        }
      }
      expect(hit.dist).toBe(best);
      // A limit below the distance finds nothing; the walk reports exactly the pairs inside a limit.
      expect(closestPair(A, B, pose, best - 1e-6, newPairHit())).toBe(false);
      let inside = 0;
      for (const pa of A.pieces) {
        for (const pb of B.pieces) {
          transformPiece(pb, pose.R, pose.tx, pose.ty, pose.tz, moved);
          if (pieceDistance(pa, moved, each) <= best + 2) inside++;
        }
      }
      let walked = 0;
      walkPairs(A, B, pose, best + 2, () => {
        walked++;
        return best + 2;
      });
      expect(walked).toBe(inside);
    }
  });

  it('IS the clearance query (src/sim/vessel/clearance.ts): one distance, one pair of parts, on the pieces of the stack (bounds cylinders, panels, legs)', () => {
    // (Until builder 2 the clearance query had envelopes and a distance of its own, alternating projections; at
    // builder 1's commit this case held the two within 2 cm of each other on these pairs, the new one never
    // closer than the old less 5 mm. `clearance.ts` is the library now: the same call.)
    let pairs = 0;
    let overlapping = 0;
    for (let stage = 0; stage < 10; stage++) {
      const whole = assembleVessel(defs, 'meridian-lunar', { stagesAlreadyFired: stage, craft: { craftId: 's', joinedTick: 0, ids: seededCraftIds() } });
      const made = splitForStage(defs, whole, stage);
      const all = [made.vessel, ...made.spawned];
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
          for (const shift of [{ x: 0, y: 3, z: 0 }, { x: 4, y: 1, z: 0 }, { x: 2, y: -2, z: 3 }]) {
            const b = all[j]!;
            const saved = b.r;
            b.r = v3.add(saved, shift);
            const query = vesselClearanceDetail(all[i]!, b);
            const now = vesselDistance(all[i]!, b)!;
            b.r = saved;
            pairs++;
            if (now.distance < 0) overlapping++;
            expect(query.distance).toBe(now.distance);
            expect(query.partA).toBe(all[i]!.parts[now.partA]!.instanceId);
            expect(query.partB).toBe(b.parts[now.partB]!.instanceId);
          }
        }
      }
    }
    expect(pairs).toBeGreaterThan(20);
    // (Some of the shifted pieces still stand inside each other: the query answers there too, with the overlap.)
    expect(overlapping).toBeGreaterThan(0);
  });

  it('costs microseconds per pair of vessels at arm length', () => {
    const a = craft('ca', 4, v3.zero());
    const b = craft('b', 4, { x: 9, y: 0, z: 0 });
    const A = buildColliders(a);
    const B = buildColliders(b);
    const pose = poseBetween(a, b);
    const hit = newPairHit();
    resetQueryCounters();
    const t0 = process.hrtime.bigint();
    const N = 2000;
    for (let n = 0; n < N; n++) closestPair(A, B, pose, Infinity, hit);
    const us = Number(process.hrtime.bigint() - t0) / 1000 / N;
    // (A report, not a gate: the machine is shared.)
    console.log(`closestPair: ${A.pieces.length} x ${B.pieces.length} pieces, distance ${hit.dist.toFixed(3)} m: ${us.toFixed(2)} us per query, ${(queryCounters.nodePairs / N).toFixed(0)} node pairs, ${(queryCounters.piecePairs / N).toFixed(1)} piece pairs, ${(queryCounters.gjkIterations / N).toFixed(1)} GJK iterations`);
    expect(us).toBeLessThan(2000);
  });
});

describe('the pre-test of a distance query (a separating axis before GJK) is exact', () => {
  /** A seeded generator (mulberry32): the same poses in every run. */
  const seeded = (seed: number) => (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /** Every hit of a query as numbers: the pair, the distance, the normal, the two points. */
  function walk(A: ReturnType<typeof buildColliders>, B: ReturnType<typeof buildColliders>, pose: ReturnType<typeof poseBetween>, limit: number, shrink: boolean, deep = Infinity): number[] {
    const out: number[] = [];
    walkPairs(A, B, pose, limit, (h) => {
      out.push(h.pieceA, h.pieceB, h.dist, h.nx, h.ny, h.nz, h.ax, h.ay, h.az, h.bx, h.by, h.bz);
      // (A search for the minimum hands its distance back as the limit; a search for every pair within reach keeps its own.)
      if (shrink && h.dist < limit) limit = h.dist;
      return limit;
    }, deep);
    return out;
  }

  it('the same pairs in the same order with the same numbers, with it and without it: the pieces a staging sheds and whole stacks in 2,400 seeded poses, at the limits the pass asks with', () => {
    const pieces = shedPieces(setup(defs));
    expect(pieces.length).toBeGreaterThanOrEqual(8);
    const sets = [...pieces, craft('s2', 2, v3.zero()), craft('s4', 4, v3.zero()), craft('s6', 6, v3.zero())];
    const colliders = sets.map((v) => buildColliders(v));
    const rnd = seeded(20261203);
    const limits = [0.005, 0.015, 0.06, 0.5, 3, Infinity];
    let poses = 0;
    let hits = 0;
    let measured = 0;
    let parted = 0;
    for (let n = 0; n < 2400; n++) {
      const i = Math.floor(rnd() * sets.length);
      const j = Math.floor(rnd() * sets.length);
      const a = sets[i]!;
      const b = sets[j]!;
      // The second anywhere from inside the first to beyond the reach of both spheres, in any attitude.
      const reach = colliders[i]!.radius + colliders[j]!.radius;
      const u = v3.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5 });
      const d = reach * (0.05 + 1.1 * rnd());
      a.r = v3.zero();
      a.q = quat.identity();
      b.r = v3.scale(u, d);
      b.q = quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 });
      const pose = poseBetween(a, b);
      poses++;
      for (const limit of limits) {
        for (const shrink of [false, true]) {
          setPairPreTest(false);
          const plain = walk(colliders[i]!, colliders[j]!, pose, limit, shrink);
          setPairPreTest(true);
          resetQueryCounters();
          const tested = walk(colliders[i]!, colliders[j]!, pose, limit, shrink);
          expect(tested, `pose ${n} (${a.id} and ${b.id} ${d.toFixed(2)} m apart), limit ${limit}, ${shrink ? 'the minimum' : 'every pair'}`).toEqual(plain);
          hits += plain.length / 12;
          measured += queryCounters.piecePairs - queryCounters.parted;
          parted += queryCounters.parted;
        }
      }
    }
    setPairPreTest(true);
    // (Of the pairs whose spheres are within the limit of each other: the hits are measured, as they must be; the rest are parted, or measured and found beyond the limit.)
    const beyond = measured - hits;
    console.log(`the pre-test: ${poses} poses, ${limits.length * 2} queries each: ${hits} hits, every one the same; of the ${parted + beyond} piece pairs beyond the limit ${parted} were parted without a distance and ${beyond} measured (${((100 * parted) / (parted + beyond)).toFixed(1)} % parted)`);
    expect(hits).toBeGreaterThan(5000);
    // It is worth its name: four in five of the pairs whose spheres overlap and that do not come within the limit are parted.
    expect(parted).toBeGreaterThan(4 * beyond);
  });

  it('a pair told deeper than was asked lies deeper than that, and every other pair is told as before; whether two vessels stand closer than a limit is what their distance says: 1,200 seeded poses, most of them in each other', () => {
    const sets = [...shedPieces(setup(defs)), craft('s2', 2, v3.zero()), craft('s4', 4, v3.zero())];
    const colliders = sets.map((v) => buildColliders(v));
    const rnd = seeded(7);
    let sunk = 0;
    let deeper = 0;
    for (let n = 0; n < 1200; n++) {
      const i = Math.floor(rnd() * sets.length);
      const j = Math.floor(rnd() * sets.length);
      const a = sets[i]!;
      const b = sets[j]!;
      const u = v3.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5 });
      a.r = v3.zero();
      a.q = quat.identity();
      b.r = v3.scale(u, 0.6 * (colliders[i]!.radius + colliders[j]!.radius) * rnd());
      b.q = quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 });
      const pose = poseBetween(a, b);
      const plain = walk(colliders[i]!, colliders[j]!, pose, 0.06, false);
      for (const deep of [-0.05, 0.05, 0.1, 0.5]) {
        const told = walk(colliders[i]!, colliders[j]!, pose, 0.06, false, deep);
        expect(told.length, `pose ${n}: the same pairs`).toBe(plain.length);
        for (let k = 0; k < plain.length; k += 12) {
          const row = told.slice(k, k + 12);
          if (plain[k + 2]! < -deep) deeper++;
          if (row[2] !== -Infinity) expect(row, `pose ${n}, deeper than ${deep}`).toEqual(plain.slice(k, k + 12));
          else {
            sunk++;
            expect(row.slice(0, 2)).toEqual(plain.slice(k, k + 2));
            expect(plain[k + 2]!, `pose ${n}: told deeper than ${deep}`).toBeLessThan(-deep);
          }
        }
      }
      const clearance = vesselDistance(a, b)!.distance;
      for (const limit of [-0.5, -0.05, 0, 0.05]) expect(vesselsWithin(a, b, limit), `pose ${n}: ${clearance} m apart, within ${limit}`).toBe(clearance < limit);
    }
    console.log(`the sunk pairs: of ${deeper} deeper than was asked ${sunk} were told without a distance (${((100 * sunk) / deeper).toFixed(1)} %)`);
    // It is worth its name: most of them.
    expect(sunk).toBeGreaterThan(0.5 * deeper);
  });

  it('whether two moving, turning craft touch within a tick is what the search for when they touch says: 3,000 seeded motions', () => {
    const sets = [...shedPieces(setup(defs)), craft('s2', 2, v3.zero())];
    const colliders = sets.map((v) => buildColliders(v));
    const rnd = seeded(11);
    const some = (): number => 2 * (rnd() - 0.5);
    const TOL = 0.01;
    const SPAN = 1 / 120;
    const motion = (v: Vessel, speed: number, rate: number): Motion => {
      const m = newMotion();
      [m.px, m.py, m.pz, m.vx, m.vy, m.vz, m.wx, m.wy, m.wz] = [v.r.x, v.r.y, v.r.z, speed * some(), speed * some(), speed * some(), rate * some(), rate * some(), rate * some()];
      m.m.set(mat3.fromQuat(v.q));
      return m;
    };
    const first = newImpact(newPairHit(), newRelPose());
    const asked = newImpact(newPairHit(), newRelPose());
    let touch = 0;
    for (let n = 0; n < 3000; n++) {
      const i = Math.floor(rnd() * sets.length);
      const j = Math.floor(rnd() * sets.length);
      const a = sets[i]!;
      const b = sets[j]!;
      a.r = v3.zero();
      a.q = quat.identity();
      b.q = quat.normalize({ x: rnd() - 0.5, y: rnd() - 0.5, z: rnd() - 0.5, w: rnd() - 0.5 });
      // Brought to some decimetres of each other along a line, then set going.
      const u = v3.normalize({ x: some(), y: some(), z: some() });
      let far = colliders[i]!.radius + colliders[j]!.radius;
      for (let k = 0; k < 6; k++) {
        b.r = v3.scale(u, far);
        far -= 0.9 * Math.max(0, vesselDistance(a, b)!.distance);
      }
      b.r = v3.scale(u, far + 0.3 * rnd());
      const ma = motion(a, 1, 3);
      const mb = motion(b, rnd() < 0.5 ? 60 : 2, 3);
      const met = advance(colliders[i]!, colliders[j]!, ma, mb, SPAN, TOL, first, newNear());
      const does = advance(colliders[i]!, colliders[j]!, ma, mb, SPAN, TOL, asked, newNear(), false);
      if (met) touch++;
      // (The search for when takes a pair a tenth of a millimetre beyond the tolerance as at it: there both answers are right.)
      if (met !== does) expect(met && first.hit.dist > TOL, `motion ${n}: touches ${met} (${first.hit.dist} m), asked ${does}`).toBe(true);
    }
    expect(touch).toBeGreaterThan(300);
    expect(touch).toBeLessThan(2700);
  });
});
