/** A wheel, a leg and the collision solver find the same floor: a line meets what the solids are, wherever the ship under it is. */
import { describe, expect, it } from 'vitest';
import type { FrameSource } from '@/core/contracts/frames';
import type { SupportQuery } from '@/core/contracts/support';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { carried } from '@/sim/frames/ref';
import { hullFaces, setOfForm } from '@/sim/support/set';
import { placeSet, StepSupport, type Stand } from '@/sim/support/world';
import { newClosest, newPiece, pieceDistance, SEGMENT, transformPiece, type Piece } from '@/sim/vessel/collide/convex';
import { matrixOf } from '@/sim/support/set';
import { timed } from '../../support/speed';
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
    let rim = 0;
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
          if (hit.gap < truth - 1e-3) {
            // Only at the edge of a floor: the solver rounds it by a centimetre, a line finds it level to the end.
            const p = v3.addScaled(from, lean, truth);
            const n = quat.rotateInv(f.r, hit.n);
            const under = -v3.dot(n, v3.sub(p, v3.addScaled(from, lean, hit.gap)));
            expect(under).toBeLessThan(0.01 + 1e-4);
            [dot.cx, dot.cy, dot.cz] = [p.x, p.y, p.z];
            const nearest = pieces.reduce((a, b) => (pieceDistance(a, dot, near) <= pieceDistance(b, dot, near) ? a : b));
            pieceDistance(nearest, dot, near);
            expect(near.nx * n.x + near.ny * n.y + near.nz * n.z).toBeLessThan(0.95);
            rim++;
            continue;
          }
          expect(Math.abs(hit.gap - truth)).toBeLessThan(1e-3);
          met++;
        }
      }
    }
    expect(met).toBeGreaterThan(5000);
    expect(steep).toBeLessThan(met / 10);
    expect(rim).toBeLessThan(met / 100);
  });

  it('says what it is, whose it is, which way it faces and how fast it goes by', () => {
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [yard]);
    const hit = newHit();
    const ask = (x: number, y: number, sub: number, probe: SupportQuery['probe'] = 'skid'): void => {
      const f = ship(sub);
      expect(world.cast(query({ probe, from: v3.add(f.o, quat.rotate(f.r, v3.new(x, y, 4))), dir: quat.rotate(f.r, v3.new(0, 0, -1)), sub }), hit)).toBe(true);
    };
    ask(6, 9, 3);
    expect(hit).toMatchObject({ frame: part('ship'), surface: 1, carrier: 0, wet: false });
    expect(hit.gap).toBeCloseTo(4, 6);
    // The same plate a moment earlier and later is where that velocity says.
    const plate = (t: number): Vec3 => v3.add(sailing(t).p, quat.rotate(sailing(t).q, v3.new(6, 9, 0)));
    expect(v3.dist(hit.at, plate(3 / 480))).toBeLessThan(1e-6);
    expect(v3.dist(hit.v, v3.scale(v3.sub(plate(3 / 480 + 1e-3), plate(3 / 480 - 1e-3)), 500))).toBeLessThan(1e-4);
    expect(v3.dist(hit.n, quat.rotate(ship(3).r, v3.unitZ()))).toBeLessThan(1e-9);
    // A wheel is told how it came there in the sub-step just past, whatever became of its speed since.
    ask(6, 9, 3, 'wheel');
    expect(v3.dist(hit.v, v3.scale(v3.sub(plate(3 / 480), plate(2 / 480)), 480))).toBeLessThan(1e-9);
    ask(6, 9, 0, 'wheel');
    expect(v3.dist(hit.v, v3.scale(v3.sub(plate(0), plate(-1 / 480)), 480))).toBeLessThan(1e-4);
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

  /** A deck of 240 plates that lean every way, and 512 questions from just above it. */
  const large = () => {
    const deck = form({ solids: Array.from({ length: 240 }, (_, i) => ({ kind: 'box' as const, at: [2 * (i % 16) - 15, 2 * Math.floor(i / 16) - 14, -0.1 - 0.02 * (i % 3)] as [number, number, number], size: [2, 2, 0.2] as [number, number, number], rotDeg: [i % 5, i % 7, 0] as [number, number, number], surface: 'steel' })) });
    const f = ship(0);
    const stand: Stand = { carrier: 0, at: () => f, placed: placeSet(setOfForm({ form: deck }, surfaces), 'deck', 'hull', [], v3.zero(), quat.identity(), () => () => null) };
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [stand]);
    const hit = newHit();
    const asked = Array.from({ length: 512 }, (_, i) => query({ from: v3.add(f.o, quat.rotate(f.r, v3.new(14 * Math.sin(i), 13 * Math.cos(1.7 * i), 0.7))), dir: quat.rotate(f.r, v3.new(0, 0, -1)), reach: 1 }));
    return { asked, meets: (q: (typeof asked)[number]) => world.cast(q, hit) };
  };

  it('meets a thing of 240 solids nearly everywhere over it', () => {
    const { asked, meets } = large();
    expect(asked.filter(meets).length).toBeGreaterThan(450);
  });

  timed('costs less than a microsecond on a thing of 240 solids', () => {
    const { asked, meets } = large();
    let best = Infinity;
    for (let round = 0; round < 60; round++) {
      const t0 = performance.now();
      for (let k = 0; k < 4; k++) for (const q of asked) meets(q);
      best = Math.min(best, (performance.now() - t0) / (4 * asked.length));
    }
    console.log(`a cast on 240 solids: ${(best * 1000).toFixed(3)} us`);
    expect(best * 1000).toBeLessThan(1);
  });
});

describe('a floor made of several solids', () => {
  type Solid = Parameters<typeof form>[0]['solids'] extends (infer S)[] | undefined ? S : never;
  const box = (x: number, y: number, top: number): Solid => ({ kind: 'box', at: [x, y, top - 0.1], size: [2, 2, 0.2], surface: 'steel' });
  const cell = (x: number, y: number, top: number): Solid => ({ kind: 'hull', points: [-1, 1].flatMap((i) => [-1, 1].flatMap((j) => [top - 0.2, top].map((z): [number, number, number] => [x + i, y + j, z]))), surface: 'steel' });
  const below: Solid = { kind: 'box', at: [0, 0, -3], size: [20, 20, 0.2], surface: 'rock' };
  const f = ship(1);
  const laid = (plate: typeof box, step: number): StepSupport => {
    const solids = [-1, 1].flatMap((x) => [-1, 1].map((y) => plate(x, y, x > 0 ? step : 0)));
    const world = new StepSupport(frames, 1000);
    world.begin(0, null, [{ carrier: 0, at: () => f, placed: placeSet(setOfForm({ form: form({ solids: [...solids, below] }) }, surfaces), 'roof', 'hull', [], v3.zero(), quat.identity(), () => () => null) }]);
    return world;
  };
  const hit = newHit();
  /** Height of the floor met by a line that comes down on (x, y, 0). */
  const height = (world: StepSupport, probe: 'wheel' | 'skid' | 'foot', x: number, y: number, dir: Vec3): number => {
    const from = v3.addScaled(v3.new(x, y, 0), dir, -1);
    expect(world.cast(query({ probe, from: v3.add(f.o, quat.rotate(f.r, from)), dir: quat.rotate(f.r, dir), reach: 5 }), hit)).toBe(true);
    return quat.rotateInv(f.r, v3.sub(hit.at, f.o)).z;
  };
  const ways = [v3.new(0, 0, -1), v3.normalize(v3.new(0.4, 0, -1)), v3.normalize(v3.new(-0.5, 0.3, -1))];
  const across = [-0.02, -0.0099, -0.005, -0.002, -0.0005, -1e-9, 0, 1e-9, 0.0005, 0.002, 0.005, 0.0099, 0.02];

  it.each([['boxes', box], ['cells given by their corners', cell]] as const)('has no slit where %s meet', (_name, plate) => {
    const world = laid(plate, 0);
    for (const probe of ['wheel', 'skid', 'foot'] as const) {
      for (const dir of ways) {
        for (const x of across) {
          for (const y of [0.7, ...across]) {
            expect(Math.abs(height(world, probe, x, y, dir))).toBeLessThan(1e-4);
            expect(v3.dist(hit.n, quat.rotate(f.r, v3.unitZ()))).toBeLessThan(1e-6);
          }
        }
      }
    }
  });

  it('has none either where one of them stands a few millimetres higher', () => {
    for (const plate of [box, cell]) {
      const world = laid(plate, 0.006);
      for (const dir of ways) {
        for (let x = -0.02; x < 0.02; x += 0.0003) {
          const z = height(world, 'wheel', x, 0.7, dir);
          expect(Math.min(Math.abs(z), Math.abs(z - 0.006))).toBeLessThan(1e-4);
        }
      }
    }
  });

  it('ends where the outermost solid does, a round one too', () => {
    const world = new StepSupport(frames, 1000);
    const post: Solid = { kind: 'cylinder', at: [0, 0, -1], axis: [0, 0, 1], radius: 0.5, height: 2, surface: 'steel' };
    world.begin(0, null, [{ carrier: 0, at: () => f, placed: placeSet(setOfForm({ form: form({ solids: [post, below] }) }, surfaces), 'post', 'hull', [], v3.zero(), quat.identity(), () => () => null) }]);
    for (const r of [0, 0.4, 0.489, 0.495, 0.499, 0.4999]) expect(height(world, 'foot', 0.6 * r, 0.8 * r, ways[0]!)).toBeCloseTo(0, 6);
    expect(height(world, 'foot', 0.501, 0, ways[0]!)).toBeCloseTo(-2.9, 6);
    // Coming in at its rounded edge, a hair under the rim, and at its wall well under it.
    for (let x = 0.5001; x < 0.503; x += 0.0002) expect(height(world, 'foot', x, 0, v3.normalize(v3.new(-0.4, 0, -1)))).toBeGreaterThan(-0.01);
    expect(height(world, 'foot', 0.52, 0, v3.normalize(v3.new(-0.4, 0, -1)))).toBeLessThan(-2);
  });
});

describe('a solid given by its corners', () => {
  // A tent, a bow, and a many-sided block whose corners join four faces and more.
  const shapes: [string, [number, number, number][]][] = [
    ['a pyramid', [[-2, -2, 0], [2, -2, 0], [2, 2, 0], [-2, 2, 0], [0, 0, 1.5]]],
    ['a bow', [[-3, 0, 0], [3, 0, 0], [-3, 0, 4], [3, 0, 4], [0, 9, 4], [0, 6, 0], [0, 9.5, 3]]],
    ['a drum on its point', [...Array.from({ length: 9 }, (_, k): [number, number, number] => [2 * Math.cos((2 * Math.PI * k) / 9), 2 * Math.sin((2 * Math.PI * k) / 9), 1]), [0, 0, -1]]],
  ];
  it.each(shapes)('has every face of %s where it is drawn', (_name, points) => {
    const piece = setOfForm({ form: form({ solids: [{ kind: 'hull', points, surface: 'steel' }] }) }, surfaces).groups[0]!.pieces[0]!;
    const faces = hullFaces(points.flat());
    expect(faces.length / 4).toBeGreaterThan(4);
    for (let k = 0; k < faces.length; k += 4) {
      const n = v3.new(faces[k]!, faces[k + 1]!, faces[k + 2]!);
      const on = points.map(v3.fromTuple).filter((p) => Math.abs(v3.dot(n, p) - faces[k + 3]!) < 1e-6);
      const mid = v3.scale(on.reduce(v3.add, v3.zero()), 1 / on.length);
      [dot.cx, dot.cy, dot.cz] = [mid.x + n.x, mid.y + n.y, mid.z + n.z];
      expect(pieceDistance(piece, dot, near)).toBeCloseTo(1, 5);
    }
  });
});
