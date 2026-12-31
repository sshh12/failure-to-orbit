/** Decks, quays, lifts, walls that fold away, and people among them: what each of them gives to stand on. */
import { describe, expect, it } from 'vitest';
import type { FrameRef, FrameSource, FrameState } from '@/core/contracts/frames';
import type { DeviceHit } from '@/core/contracts/support';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { carried } from '@/sim/frames/ref';
import { setOfForm, setOfPart } from '@/sim/support/set';
import type { GroundHit, NearPiece } from '@/sim/support/types';
import { placeSet, StepSupport, type Ground, type Stand } from '@/sim/support/world';
import { collidersOf } from '@/sim/vessel/collide/colliders';
import { newClosest, newPiece, pieceDistance, SEGMENT } from '@/sim/vessel/collide/convex';
import { assembleVessel } from '@/sim/vessel';
import { loadLibrary } from '../sim-vessel/helpers';
import { form, LEAN, newHit, part, query, sailing, surfaces, track, YARD } from './scene';

const R = 6_371_000;
const up = quat.identity();
const here: FrameState = { o: v3.zero(), r: up, v: v3.zero(), w: v3.zero() };
const none = (): (() => null) => () => null;
const stand = (f: ReturnType<typeof form>, over: Partial<Stand> = {}): Stand => ({ carrier: 0, at: () => here, placed: placeSet(setOfForm({ form: f }, surfaces), 'ship', 'hull', f.joints, v3.zero(), up, none), ...over });
const nowhere: FrameSource = { at: () => null };
const world = (stands: Stand[], ground: Ground | null = null, frames = nowhere): StepSupport => {
  const w = new StepSupport(frames, 1000);
  w.begin(0, ground, stands);
  return w;
};
const down = v3.new(0, 0, -1);

describe('a deck under wheels', () => {
  // A deck of plates that do not lie quite level, with the smooth patch its wheels roll on, and a coaming that stands out of it.
  const deck = form({
    solids: [
      { kind: 'box', at: [-5, 0, -0.5], size: [10, 20, 1], surface: 'steel' },
      { kind: 'box', at: [5, 0, -0.49], size: [10, 20, 1], surface: 'steel' },
      { kind: 'box', at: [0, 8, 0.1], size: [20, 0.4, 0.2], surface: 'steel' },
      { kind: 'box', at: [0, -8, 1], size: [20, 0.4, 0.1], surface: 'grate', hullOnly: true },
    ],
    // Drawn clockwise: it faces up all the same.
    drive: [{ id: 'deck', outline: [[-9, -9, 0], [-9, 9, 0], [9, 9, 0], [9, -9, 0]], surface: 'nonskid' }],
  });
  const w = world([stand(deck)]);
  const hit = newHit();
  const ask = (probe: 'wheel' | 'foot', x: number, y: number, self = -1): boolean => w.cast(query({ probe, from: v3.new(x, y, 1.5), dir: down, reach: 3, self }), hit);

  it('is smooth for a wheel where its plates are not', () => {
    for (const x of [-3, -0.01, 0.01, 3]) {
      expect(ask('wheel', x, 0)).toBe(true);
      expect(hit.gap).toBeCloseTo(1.5, 9);
      expect(hit).toMatchObject({ surface: 2, n: { x: 0, y: 0, z: 1 } });
    }
    ask('foot', 3, 0);
    expect(hit).toMatchObject({ surface: 1 });
    expect(hit.gap).toBeCloseTo(1.49, 9);
  });

  it('lets the wheel climb what stands out of it, and carries it beyond the patch', () => {
    ask('wheel', 3, 8);
    expect(hit.gap).toBeCloseTo(1.3, 9);
    ask('wheel', 9.5, 0);
    expect(hit).toMatchObject({ surface: 1 });
  });

  it('lets nobody stand on what only hulls meet, nor a ship on herself', () => {
    ask('foot', 3, -8);
    expect(hit.gap).toBeCloseTo(1.49, 9);
    expect(ask('wheel', 3, 0, 0)).toBe(false);
  });

  it('is the deck and not the quay where both are level', () => {
    const quay = stand(form({ solids: [{ kind: 'box', at: [0, 0, -1.0004], size: [30, 30, 2], surface: 'rock' }] }), { carrier: -1 });
    const both = world([quay, stand(deck)]);
    both.cast(query({ from: v3.new(3, 0, 1), dir: down }), hit);
    expect(hit).toMatchObject({ surface: 2, carrier: 0 });
    both.cast(query({ from: v3.new(12, 0, 1), dir: down }), hit);
    expect(hit).toMatchObject({ surface: 0, carrier: -1 });
  });
});

describe('a room that folds', () => {
  const dome = form({
    rest: { deploy: 0 },
    solids: [
      { kind: 'box', at: [0, 0, 0.5], size: [1, 1, 1], surface: 'steel', when: { deploy: 0 } },
      { kind: 'box', at: [0, 0, 1.5], size: [6, 6, 3], surface: 'steel', when: { deploy: 1 } },
    ],
  });
  it('is as high as it stands now', () => {
    const hit = newHit();
    const top = (deploy: number | undefined): number => {
      const set = setOfForm({ form: dome }, surfaces, () => deploy);
      const w = world([{ carrier: 0, at: () => here, placed: placeSet(set, 'dome', 'hull', [], v3.zero(), up, none) }]);
      return w.cast(query({ from: v3.new(0, 0, 4), dir: down }), hit) ? 4 - hit.gap : 0;
    };
    expect(top(undefined)).toBeCloseTo(1, 9);
    expect(top(1)).toBeCloseTo(3, 9);
    expect(top(0.5)).toBe(0);
  });
});

describe('a rocket that lies on the pad', () => {
  it('is stood on where the collision solver has it, part by part', async () => {
    const defs = await loadLibrary();
    const rocket = assembleVessel(defs, Object.values(defs.vehicles).reduce((a, b) => (b.parts.length > a.parts.length ? b : a)).id);
    const lying: FrameState = { ...here, r: quat.fromAxisAngle(v3.unitZ(), 0.3) };
    const placed = rocket.parts.flatMap((p) => placeSet(setOfPart(p, 1), 'rocket', p.instanceId, [], p.pos, p.rot, none));
    const w = world([{ carrier: 0, at: () => lying, placed }]);
    const { pieces, radius } = collidersOf(rocket);
    const hit = newHit();
    const dot = newPiece();
    dot.kind = SEGMENT;
    const parts = new Set<string>();
    for (let y = -radius; y < radius; y += 0.31) {
      const from = quat.rotate(lying.r, v3.new(0.4, y, 0));
      from.z = 30;
      if (!w.cast(query({ probe: 'foot', from, dir: down, reach: 40 }), hit)) continue;
      const p = quat.rotateInv(lying.r, hit.at);
      [dot.cx, dot.cy, dot.cz] = [p.x, p.y, p.z];
      const met = hit.frame.kind === 'part' ? hit.frame.part : '';
      const clear = pieces.map((x) => pieceDistance(x, dot, newClosest()));
      expect(Math.min(...clear.filter((_, i) => rocket.parts[pieces[i]!.part]!.instanceId === met).map(Math.abs))).toBeLessThan(1e-3);
      // In no other part, but for the rounded centimetre at its edge, which is too steep to stand on.
      expect(Math.min(...clear)).toBeGreaterThan(-0.01);
      parts.add(met);
    }
    expect(parts.size).toBeGreaterThan(3);
  });
});

describe('what is round a person', () => {
  const ship = track(sailing);
  const lift = (sub: number): FrameState => carried(ship(sub), { p: v3.new(0, 12, 2.5), q: up, v: v3.new(0, 0, 0.8), w: v3.zero() });
  const frames: FrameSource = { at: (ref: FrameRef, sub: number) => (ref.kind === 'part' ? (ref.joint ? lift(sub) : ship(sub)) : ref.kind === 'body' ? { o: v3.zero(), r: LEAN, v: v3.zero(), w: v3.zero() } : null) };
  const yard: Stand = { carrier: 0, at: ship, placed: placeSet(setOfForm({ form: YARD }, surfaces), 'ship', 'hull', YARD.joints, v3.zero(), up, () => lift) };
  const w = world([yard], null, frames);

  it('stands still in their own ship to the last bit, whatever the ship does', () => {
    const ask = (sub: number): NearPiece[] => {
      const out: NearPiece[] = [];
      out.length = w.gather(part('ship'), v3.new(-4, -4, 1), v3.new(1, 1.5, 1.5), sub, out);
      return out;
    };
    const first = ask(-12);
    expect(first).toHaveLength(2);
    expect(first.every((p) => v3.len(p.v) === 0 && v3.len(p.w) === 0)).toBe(true);
    expect(ask(4)).toEqual(first);
  });

  it('moves with its own velocity where it is a lift, and the whole ship does for who stands on the lift', () => {
    const out: NearPiece[] = [];
    let n = w.gather(part('ship'), v3.new(0, 12, 2.5), v3.new(0.4, 0.4, 0.6), 0, out);
    expect(n).toBe(1);
    expect(out[0]!.frame).toEqual(part('ship', 'lift'));
    expect(v3.dist(out[0]!.v, v3.new(0, 0, 0.8))).toBeLessThan(1e-6);
    n = w.gather(part('ship', 'lift'), v3.new(0, -4, -2.5), v3.new(0.4, 0.4, 0.6), 0, out);
    expect(n).toBe(1);
    expect(v3.dist(out[0]!.v, v3.new(0, 0, -0.8))).toBeLessThan(1e-6);
    expect(out[0]!.piece.cz).toBeCloseTo(-3, 6);
  });

  it('passes by who stands on the shore as the ship does', () => {
    const near = newClosest();
    const dot = newPiece();
    dot.kind = SEGMENT;
    /** Distance of a point of the planet from the deck, in the planet's axes. */
    const away = (p: Vec3, sub: number): { d: number; piece: NearPiece } => {
      const out: NearPiece[] = [];
      const n = w.gather({ kind: 'body', body: 'planet' }, p, v3.new(4, 4, 4), sub, out);
      expect(n).toBeGreaterThan(0);
      [dot.cx, dot.cy, dot.cz] = [p.x, p.y, p.z];
      return { d: pieceDistance(out[0]!.piece, dot, near), piece: out[0]! };
    };
    const f = ship(0);
    const shore = quat.rotateInv(LEAN, v3.add(f.o, quat.rotate(f.r, v3.new(6, 9, 1))));
    const { d, piece } = away(shore, 0);
    expect(d).toBeCloseTo(1, 5);
    const n = v3.new(near.nx, near.ny, near.nz);
    const speed = v3.dot(v3.add(piece.v, v3.cross(piece.w, shore)), n);
    expect((away(shore, 4).d - away(shore, -4).d) * 60).toBeCloseTo(-speed, 3);
  });
});

describe('the ground under a person', () => {
  const slope = v3.normalize(v3.new(0.2, 0.1, 1));
  const ground: Ground = { frame: { kind: 'body', body: 'planet' }, radius: R, top: 100, height: () => 12, normal: (d) => quat.rotate(quat.fromTo(v3.unitZ(), d), slope), surface: () => 0, sea: null };
  const body: FrameState = { o: v3.zero(), r: LEAN, v: v3.zero(), w: v3.zero() };
  const ship = track(sailing);
  const frames: FrameSource = { at: (ref, sub) => (ref.kind === 'body' ? body : ref.kind === 'part' ? ship(sub) : null) };
  const w = world([], ground, frames);

  it.each<[string, FrameRef]>([['a ship', part('ship')], ['the planet', { kind: 'body', body: 'planet' }]])('is the same plane told in the axes of %s', (_name, ref) => {
    const f = frames.at(ref, 0)!;
    for (const dir of [v3.new(0, 0, 1), v3.new(1, 0, 0), v3.normalize(v3.new(0.4, -0.9, 0.02))]) {
      const x = quat.rotate(LEAN, v3.scale(dir, R + 13));
      const at = quat.rotateInv(f.r, v3.sub(x, f.o));
      const out: GroundHit = { z: 0, n: v3.zero(), surface: -1, water: -1 };
      expect(w.ground(ref, at, 0, out)).toBe(true);
      // The foot of the plumb line, a metre below, lies in it.
      const foot = quat.rotateInv(f.r, v3.sub(quat.rotate(LEAN, v3.scale(dir, R + 12)), f.o));
      expect(v3.dot(out.n, v3.sub(foot, at))).toBeCloseTo(out.n.z * (out.z - at.z), 5);
      expect(out).toMatchObject({ surface: 0, water: 0 });
    }
  });
});

describe('what a rider lays on its carrier', () => {
  const deck = form({ solids: [{ kind: 'box', at: [0, 0, -0.5], size: [10, 10, 1], surface: 'steel' }] });
  const ask = (rider: number, nominalMass: number): Float64Array => {
    const load = new Float64Array(6);
    const w = world([stand(deck, { carrier: 4, nominalMass, load, at: () => ({ ...here, o: v3.new(100, 0, 0) }) })]);
    w.rider = rider;
    w.cast(query({ from: v3.new(103, 2, 1), dir: down }), newHit());
    w.react(4, v3.new(103, 2, 0), v3.new(0, 0, -20_000));
    w.react(-1, v3.new(0, 0, 0), v3.new(0, 0, -1));
    return load;
  };
  it('is felt by a landing craft, about her own middle, and not by a carrier of a thousand times the weight', () => {
    expect([...ask(2000, 150_000)]).toEqual([0, 0, -20_000, -40_000, 60_000, 0]);
    expect([...ask(2000, 9.8e7)].every((x) => x === 0)).toBe(true);
  });
});

describe('a wire across a deck', () => {
  it('is found by the hook that comes near it, with the way the ship makes', () => {
    const ship = track(sailing);
    const w = world([{ carrier: 2, at: ship, placed: [], devices: [{ type: 'wire', key: { craft: 'ship', part: 'hull' }, module: 3, a: v3.new(-12, -80, 0.1), b: v3.new(12, -80, 0.1), def: { type: 'wire' } }] }]);
    const f = ship(1);
    const out: DeviceHit[] = [];
    const near = (y: number): number => w.devices('wire', v3.add(f.o, quat.rotate(f.r, v3.new(3, y, 0.1))), 3, 1, out);
    expect(near(-90)).toBe(0);
    expect(near(-82)).toBe(1);
    expect(out[0]).toMatchObject({ carrier: 2, module: 3, taken: false });
    expect(v3.dist(out[0]!.a, out[0]!.b)).toBeCloseTo(24, 6);
    expect(v3.len(out[0]!.v)).toBeGreaterThan(10);
    expect(w.devices('fender', out[0]!.a, 3, 1, out)).toBe(0);
  });
});
