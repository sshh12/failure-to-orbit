/** A wheel, a leg and the collision solver find the same floor: a line meets what the solids are, wherever the ship under it is. */
import { describe, expect, it } from 'vitest';
import type { FrameSource } from '@/core/contracts/frames';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { carried } from '@/sim/frames/ref';
import { setOfForm } from '@/sim/support/set';
import { placeSet, StepSupport, type Stand } from '@/sim/support/world';
import { newClosest, newPiece, pieceDistance, SEGMENT, transformPiece, type Piece } from '@/sim/vessel/collide/convex';
import { matrixOf } from '@/sim/support/set';
import { form, newHit, part, query, sailing, surfaces, track, YARD } from './scene';

const LIFT = 2.5;
const ship = track(sailing);
const lift = (sub: number) => carried(ship(sub), { p: v3.new(0, 12, LIFT), q: quat.identity(), v: v3.zero(), w: v3.zero() });
const set = setOfForm({ form: YARD }, surfaces);
const yard: Stand = { carrier: 0, at: ship, placed: placeSet(set, 'ship', 'hull', YARD.joints, v3.zero(), quat.identity(), () => lift) };
const frames: FrameSource = { at: () => null };

/** Every piece as it stands in the ship, and the distance of a point from the nearest: the collision solver's own measure. */
const pieces: Piece[] = set.groups.flatMap((g) => g.pieces.map((p) => transformPiece(p, matrixOf(quat.identity(), new Float64Array(9)), 0, g.joint === 0 ? 0 : 12, g.joint === 0 ? 0 : LIFT, newPiece())));
const dot = newPiece();
dot.kind = SEGMENT;
const near = newClosest();
function clearance(p: Vec3): number {
  [dot.cx, dot.cy, dot.cz] = [p.x, p.y, p.z];
  return Math.min(...pieces.map((x) => pieceDistance(x, dot, near)));
}
/** How far a line goes before it is in the first piece, by walking it no faster than the nearest solid allows. */
function walked(from: Vec3, dir: Vec3, reach: number): number {
  for (let t = 0, k = 0; t <= reach && k < 4000; k++) {
    const d = clearance(v3.addScaled(from, dir, t));
    if (d < 2e-5) return t;
    t += d;
  }
  return Infinity;
}

describe('a line against the solids of a ship under way', () => {
  it('meets them where the collision solver has them, to 1 mm, over the whole of her', () => {
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [yard]);
    const hit = newHit();
    let met = 0;
    let steep = 0;
    for (const lean of [v3.new(0, 0, -1), v3.normalize(v3.new(0.25, -0.1, -1)), v3.normalize(v3.new(-0.3, 0.45, -1))]) {
      for (let x = -9.03; x < 9; x += 0.37) {
        for (let y = -11.02; y < 15; y += 0.41) {
          const from = v3.new(x, y, 5);
          const truth = walked(from, lean, 7);
          const f = ship(2);
          const found = world.cast(query({ probe: 'foot', from: v3.add(f.o, quat.rotate(f.r, from)), dir: quat.rotate(f.r, lean), reach: 7, sub: 2 }), hit);
          // What is met on a wall is no floor: the line goes on to what lies under it.
          if (!found || hit.gap > truth + 1e-3) {
            if (truth === Infinity) continue;
            const p = v3.addScaled(from, lean, truth);
            clearance(p);
            const nearest = pieces.reduce((a, b) => (pieceDistance(a, dot, near) <= pieceDistance(b, dot, near) ? a : b));
            pieceDistance(nearest, dot, near);
            expect(-(near.nx * lean.x + near.ny * lean.y + near.nz * lean.z)).toBeLessThan(0.65);
            steep++;
            continue;
          }
          expect(Math.abs(hit.gap - truth)).toBeLessThan(1e-3);
          met++;
        }
      }
    }
    expect(met).toBeGreaterThan(5000);
    expect(steep).toBeLessThan(met / 10);
  });

  it('says what it is, whose it is, which way it faces and how fast it goes by', () => {
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [yard]);
    const hit = newHit();
    const ask = (x: number, y: number, sub: number): void => {
      const f = ship(sub);
      expect(world.cast(query({ from: v3.add(f.o, quat.rotate(f.r, v3.new(x, y, 4))), dir: quat.rotate(f.r, v3.new(0, 0, -1)), sub }), hit)).toBe(true);
    };
    ask(6, 9, 3);
    expect(hit).toMatchObject({ frame: part('ship'), surface: 1, carrier: 0, wet: false });
    expect(hit.gap).toBeCloseTo(4, 6);
    // The same plate a moment earlier and later is where that velocity says.
    const plate = (t: number): Vec3 => v3.add(sailing(t).p, quat.rotate(sailing(t).q, v3.new(6, 9, 0)));
    expect(v3.dist(hit.at, plate(3 / 480))).toBeLessThan(1e-6);
    expect(v3.dist(hit.v, v3.scale(v3.sub(plate(3 / 480 + 1e-3), plate(3 / 480 - 1e-3)), 500))).toBeLessThan(1e-4);
    expect(v3.dist(hit.n, quat.rotate(ship(3).r, v3.unitZ()))).toBeLessThan(1e-9);
    ask(1, 13, 0);
    expect(hit).toMatchObject({ frame: part('ship', 'lift'), surface: 2 });
    expect(hit.gap).toBeCloseTo(4 - LIFT, 6);
  });

  it('answers from inside a floor how deep it is, and never from under one', () => {
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [yard]);
    const f = ship(0);
    const hit = newHit();
    const down = (z: number): boolean => world.cast(query({ from: v3.add(f.o, quat.rotate(f.r, v3.new(6, 9, z))), dir: quat.rotate(f.r, v3.new(0, 0, -1)), reach: 2 }), hit);
    expect(down(-0.05)).toBe(true);
    expect(hit.gap).toBeCloseTo(-0.05, 6);
    expect(down(-1.2)).toBe(false);
  });

  it('costs less than a microsecond on a thing of 240 solids', () => {
    const deck = form({ solids: Array.from({ length: 240 }, (_, i) => ({ kind: 'box' as const, at: [2 * (i % 16) - 15, 2 * Math.floor(i / 16) - 14, -0.1 - 0.02 * (i % 3)] as [number, number, number], size: [2, 2, 0.2] as [number, number, number], rotDeg: [i % 5, i % 7, 0] as [number, number, number], surface: 'steel' })) });
    const f = ship(0);
    const stand: Stand = { carrier: 0, at: () => f, placed: placeSet(setOfForm({ form: deck }, surfaces), 'deck', 'hull', [], v3.zero(), quat.identity(), () => () => null) };
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [stand]);
    const hit = newHit();
    const asked = Array.from({ length: 512 }, (_, i) => query({ from: v3.add(f.o, quat.rotate(f.r, v3.new(14 * Math.sin(i), 13 * Math.cos(1.7 * i), 0.7))), dir: quat.rotate(f.r, v3.new(0, 0, -1)), reach: 1 }));
    let best = Infinity;
    let met = 0;
    for (let round = 0; round < 60; round++) {
      const t0 = performance.now();
      for (let k = 0; k < 4; k++) for (const q of asked) if (world.cast(q, hit)) met++;
      best = Math.min(best, (performance.now() - t0) / (4 * asked.length));
    }
    expect(met).toBeGreaterThan(60 * 4 * 450);
    console.log(`a cast on 240 solids: ${(best * 1000).toFixed(3)} us`);
    expect(best * 1000).toBeLessThan(1);
  });
});
