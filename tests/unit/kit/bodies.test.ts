/** The pieces bodies are made of, on a car and a jet that are nothing but data, and the list of materials they are drawn with. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LookPieceSource } from '@/core/contracts/form';
import type { Vec3Tuple } from '@/core/math/vec3';
import type { BuiltMesh } from '@/render/vehicle/geom/builder';
import { checkMesh } from '@/render/vehicle/geom/validate';
import { makeLook, type LookMesh } from '@/render/vehicle/kit/make';
import { MATERIAL_IDS, isMatId, materialDef, materialTextureFiles } from '@/render/vehicle/materials';
import base from '../../../data/defs/render/materials/base.json';
import paints from '../../../data/defs/render/materials/paints.json';
import rockets from '../../../data/defs/render/materials/rockets.json';
import jeep from './jeep.look.json';
import jet from './jet.look.json';
import { piecesOf } from './pieces';

const LEVELS = [0, 1, 2, 3] as const;
const make = (kit: unknown, level: 0 | 1 | 2 | 3 = 0, name = 'things/test'): LookMesh[] => makeLook(piecesOf(kit as LookPieceSource[]), level, name);
const one = (piece: string, args: Record<string, unknown>, more: Partial<LookPieceSource> = {}, level: 0 | 1 | 2 | 3 = 0): BuiltMesh => make([{ piece, material: 'steel', args, ...more }], level)[0]!.mesh;
const count = (m: LookMesh[]): number => m.reduce((n, x) => n + x.mesh.indices.length / 3, 0);
const sizeOf = (m: LookMesh[]): [Vec3Tuple, Vec3Tuple] =>
  ([[Math.min, 'min'], [Math.max, 'max']] as const).map(([f, k]) => [0, 1, 2].map((a) => f(...m.map((x) => x.mesh.bounds[k][a]!)))) as [Vec3Tuple, Vec3Tuple];

const SOUND = { badNormals: 0, badTangents: 0, degenerate: 0, leaks: [], flipped: 0, insideOut: [] };
/** Triangles whose maps run against the tangent frame: light would fall into their relief from the wrong side. */
function reliefTurned({ positions: P, normals: N, tangents: T, uvs: U, indices: I }: BuiltMesh): number {
  let bad = 0;
  for (let i = 0; i < I.length; i += 3) {
    const [a, b, c] = [I[i]!, I[i + 1]!, I[i + 2]!];
    const [u1, v1, u2, v2] = [U[b * 2]! - U[a * 2]!, U[b * 2 + 1]! - U[a * 2 + 1]!, U[c * 2]! - U[a * 2]!, U[c * 2 + 1]! - U[a * 2 + 1]!];
    const det = u1 * v2 - u2 * v1;
    const sum = (A: Float32Array, size: number, k: number): number => A[a * size + k]! + A[b * size + k]! + A[c * size + k]!;
    const [n, t] = [[0, 1, 2].map((k) => sum(N, 3, k)), [0, 1, 2].map((k) => sum(T, 4, k))] as [Vec3Tuple, Vec3Tuple];
    const w = T[a * 4 + 3]!;
    const across: Vec3Tuple = [(n[1] * t[2] - n[2] * t[1]) * w, (n[2] * t[0] - n[0] * t[2]) * w, (n[0] * t[1] - n[1] * t[0]) * w];
    let [alongU, alongV] = [0, 0];
    for (let k = 0; k < 3; k++) {
      const [p, q] = [P[b * 3 + k]! - P[a * 3 + k]!, P[c * 3 + k]! - P[a * 3 + k]!];
      alongU += ((p * v2 - q * v1) / det) * t[k]!;
      alongV += ((q * u1 - p * u2) / det) * across[k]!;
    }
    if (!(alongU > 0 && alongV > 0)) bad++;
  }
  return bad;
}
function expectSound(meshes: LookMesh[], what: string): void {
  for (const { joint, mesh } of meshes) {
    expect(checkMesh(mesh), `${what} ${joint ?? ''}`).toMatchObject(SOUND);
    expect(reliefTurned(mesh), `${what} ${joint ?? ''}: relief`).toBe(0);
  }
}
/** Area of the faces of a material that look along `n`. */
function areaOf(m: BuiltMesh, material: string, n: Vec3Tuple): number {
  let area = 0;
  for (const g of m.groups) {
    if (m.materialIds[g.material] !== material) continue;
    for (let i = g.start; i < g.start + g.count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((x) => m.positions[m.indices[i + k]! * 3 + x]!)) as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
      const [u, v] = [b.map((x, k) => x - a[k]!), c.map((x, k) => x - a[k]!)] as [Vec3Tuple, Vec3Tuple];
      const s = (n[0] * (u[1] * v[2] - u[2] * v[1]) + n[1] * (u[2] * v[0] - u[0] * v[2]) + n[2] * (u[0] * v[1] - u[1] * v[0])) / 2;
      if (s > 0) area += s;
    }
  }
  return area;
}

describe.each([['jeep', jeep], ['jet', jet]])('the %s from data', (name, look) => {
  it('has four levels without a bad triangle, each within its budget and as large as the thing', () => {
    let before = Infinity;
    for (const level of LEVELS) {
      const meshes = make(look.kit, level, name);
      expectSound(meshes, `${name} at level ${level}`);
      const n = count(meshes);
      expect(n, `level ${level}`).toBeLessThanOrEqual(Math.min(look.level[level]!, before / 2));
      before = n;
      const [min, max] = sizeOf(meshes);
      for (const a of [0, 1, 2]) {
        expect(min[a], `level ${level}`).toBeGreaterThan(look.size.min[a]! - 0.03);
        expect(max[a], `level ${level}`).toBeLessThan(look.size.max[a]! + 0.03);
      }
      expect(max[1] - min[1], `level ${level}: length`).toBeGreaterThan((look.size.max[1]! - look.size.min[1]!) * 0.87);
    }
  });

  it('keeps every moving piece in a mesh of its own', () => {
    const joints = new Set(look.kit.flatMap((p) => ('on' in p ? [p.on] : [])));
    expect(new Set(make(look.kit).flatMap((m) => m.joint ?? []))).toEqual(joints);
  });
});

describe('pieces of bodies', () => {
  const square = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const every: [string, Record<string, unknown>][] = [
    // A ship's bow: it narrows, rises and rounds all at once.
    ['loft', { smooth: 1, sections: [[-158, 14, -2, 18, 6], [-150, 17, -9, 18, 6], [40, 20.4, -11.3, 18, 7], [110, 12, -11.3, 18, 4], [145, 4, -11, 18.2, 2.5], [160, 1.2, 2, 18.4, 2]] }],
    ['loft', { axis: 'z', smooth: 0.5, sections: [[0, 0.2, -0.2, 0.2, 2], [1, 0.35, -0.2, 0.4, 2], [2, 0.15, -0.15, 0.15, 2]] }],
    ['wing', { root: [1, 0, 0], tip: [6, -1, 0.3], cr: 2, ct: 0.6, tc: 0.12, sweep: 20 }],
    ['wheel', { radius: 0.6, width: 0.4, tread: 'mesh' }],
    ['wheel', { radius: 0.4, width: 0.2, tread: 'slick' }],
    ['strut', { length: 1.5, radius: 0.1, stroke: 0.5 }],
    ['tube', { radius: 0.04, path: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 0]] }],
    ['tube', { radius: 0.04, bend: 0.2, path: [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [0, 0, 0]] }],
    ['tube', { radius: 0.1, path: [[0, 0, 0], [0, 0, 2], [1, 0, 2], [1, 0, 0], [0, 0, 0]] }],
    ['tube', { radius: 0.1, path: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] }],
    ['tube', { radius: 0.1, path: [[0, 0, 0], [2, 0, 0], [1, 0, 1.7], [0, 0, 0]] }],
    ['tube', { radius: 0.1, path: [[0, 0, 0], [1, 0, 0], [1, 0.6, 0], [1, 0.6, 1], [0, 0, 0]] }],
    ['ring-tube', { radius: 0.5, tube: 0.05, axis: [1, 1, 0] }],
    ['prism', { outline: [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]], height: 0.4, chamfer: 0.05 }],
    ['canopy', { sections: [[0, 0.3, 0, 0.1, 2], [1, 0.5, 0, 0.8, 2], [2.5, 0.2, 0, 0.1, 2]] }],
    ['dome', { radius: 3, ribs: 8 }],
    ['tank', { radius: 0.6, length: 4 }],
    ['sphere', { radius: 0.5 }],
    ['truss', { length: 8, side: 1, bays: 6, section: 'triangle' }],
    ['sheet', { size: [4, 12], folds: 8, sag: 0.1 }],
    ['nozzle', { throat: 0.1, exit: 0.5, length: 1 }],
    ['plate', { outline: square, height: 0.1 }],
  ];
  it.each(every)('%s %# is whole at every level', (piece, args) => {
    for (const level of LEVELS) {
      const meshes = make([{ piece, material: 'steel', args, mirror: true, at: [-3, 0, 0], rotDeg: [10, 20, 30] }], level);
      expect(count(meshes)).toBeGreaterThan(0);
      expectSound(meshes, `${piece} at level ${level}`);
    }
  });

  it('a body goes through its sections and swells past none', () => {
    const { min, max } = one('loft', { smooth: 1, sections: [[-3, 0.2, 0, 1, 2], [-2.5, 1, 0, 2, 4], [2.5, 1, 0, 2, 4], [3, 0.2, 0, 1, 2]] }).bounds;
    [-1, -3, 0].forEach((x, a) => expect(min[a]).toBeCloseTo(x, 3));
    [1, 3, 2].forEach((x, a) => expect(max[a]).toBeCloseTo(x, 3));
  });

  it('a frame of tube is as wide as its path and the tube, and as thick at its corners as between them', () => {
    const path = [[0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 1, 0], [0, 0, 0]];
    for (const bend of [0, 0.2]) {
      const { positions, bounds } = one('tube', { radius: 0.04, bend, path });
      [-0.04, -0.04].forEach((x, a) => expect(bounds.min[a]).toBeCloseTo(x, 2));
      [2.04, 1.04].forEach((x, a) => expect(bounds.max[a]).toBeCloseTo(x, 2));
      // Every ring round the path is 0.08 m across, those of the corners too.
      for (let i = 0; i < positions.length / 3; i += 13) {
        const [p, q] = [i, i + 6].map((k) => [0, 1, 2].map((a) => positions[k * 3 + a]!));
        expect(Math.hypot(...p!.map((x, a) => x - q![a]!))).toBeCloseTo(0.08, 4);
      }
    }
    const [sharp, wide] = [0, 0.2].map((bend) => Math.max(...[...one('tube', { radius: 0.04, bend, path }).positions].flatMap((x, i, p) => (i % 3 === 0 ? [x + p[i + 1]!] : []))));
    expect(wide).toBeLessThan(sharp! - 0.05);
  });

  it('a mast, or a frame of nothing but rods, is still there from afar', () => {
    const [mast] = make([{ piece: 'truss', material: 'steel', args: { length: 30, side: 1.2, bays: 20 } }], 3);
    expect(mast!.mesh.bounds.max[1]).toBeCloseTo(30, 1);
    const legs = make([{ piece: 'strut', material: 'steel', at: [-2, 0, 0], mirror: true, args: { length: 12, radius: 0.05 } }, { piece: 'box', material: 'steel', args: { size: [0.1, 0.1, 0.1] } }], 3);
    expect(sizeOf(legs)[1][0] - sizeOf(legs)[0][0]).toBeGreaterThan(4);
  });

  it('an outline may be written closed, and one of less than three corners is refused', () => {
    const args = { height: 0.2, chamfer: 0.03 };
    const [open, closed] = [square, [...square, square[0]]].map((outline) => one('prism', { ...args, outline }));
    expect(closed!.positions).toEqual(open!.positions);
    expect(() => one('prism', { ...args, outline: [[0, 0], [1, 0], [1, 0], [0, 0]] })).toThrow('three corners');
  });

  it('a lift close to the bent side of a deck is there at every level', () => {
    const outline = [[-38, 0], [38, 0], [39, 40], [38, 80], [-38, 80]];
    for (const level of LEVELS) {
      const deck = one('deck', { outline, holes: [[[20, 20], [38.2, 20], [38.2, 45], [20, 45]]], thick: 1 }, {}, level);
      expect(checkMesh(deck)).toMatchObject(SOUND);
      expect(areaOf(deck, 'steel', [0, 0, 1])).toBeCloseTo(76.5 * 80 - 18.2 * 25, 1);
    }
  });

  it('a flap closes the wing it is cut from', () => {
    const args = { root: [1, 0, 0], tip: [5, -1, 0], cr: 2, ct: 1, tc: 0.1 };
    const span = (cut: number[]): number[] => {
      const atRoot = [...one('wing', { ...args, cut }).positions].filter((_, i, p) => i % 3 === 1 && Math.abs(p[i - 1]! - 1) < 1e-6);
      return [Math.min(...atRoot), Math.max(...atRoot)];
    };
    expect(span([0, 0.74])[0]).toBeCloseTo(-1.48, 5);
    expect(span([0.75, 1])).toEqual([expect.closeTo(-2, 5), expect.closeTo(-1.5, 5)]);
  });

  it('the paint of a deck lies in the deck: together they cover it once, and nothing covers a lift', () => {
    const marks = [[[-9, -50], [-8, -50], [-8, 70], [-9, 70]], [[0, -20], [6, 40], [5, 40.1], [-1, -19.9]]];
    const lift = [[5, -40], [15, -40], [15, -25], [5, -25]];
    const deck = one('deck', { outline: [[-20, -80], [20, -80], [20, 60], [0, 90], [-20, 60]], holes: [lift], marks, thick: 1 }, { materials: { mark: 'paint-white' } });
    expect(checkMesh(deck)).toMatchObject(SOUND);
    expect(areaOf(deck, 'paint-white', [0, 0, 1])).toBeCloseTo(120 + 60.6, 2);
    expect(areaOf(deck, 'paint-white', [0, 0, 1]) + areaOf(deck, 'steel', [0, 0, 1])).toBeCloseTo(40 * 140 + 600 - 150, 2);
    expect(areaOf(deck, 'steel', [0, 0, -1])).toBeCloseTo(40 * 140 + 600 - 150, 2);
    // No triangle is larger than a tile, so a long deck can be drawn in parts.
    for (let i = 0; i < deck.indices.length; i += 3) {
      const y = [0, 1, 2].map((k) => deck.positions[deck.indices[i + k]! * 3 + 1]!);
      expect(Math.max(...y) - Math.min(...y)).toBeLessThan(24.01);
    }
  });

  it('paint laid over a deck leaves the deck whole, and each mark knows how long and how wide it is and where a corner of it lies', () => {
    const at = (x: number, y: number, long: number, wide: number, turn: number): number[][] =>
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => [x + (u! * long * Math.cos(turn) - v! * wide * Math.sin(turn)) / 2, y + (u! * long * Math.sin(turn) + v! * wide * Math.cos(turn)) / 2]);
    const marks = [{ x: 0, y: 0, long: 50, wide: 0.12, turn: 1.2 }, { x: 6, y: 20, long: 0.8, wide: 2.4, turn: 0 }];
    const kit = [{ piece: 'deck', material: 'steel', materials: { mark: 'paint-white' }, args: { outline: [[-10, -40], [10, -40], [10, 40], [-10, 40]], thick: 1, marks: marks.map((m) => at(m.x, m.y, m.long, m.wide, m.turn)) } }];
    for (const mirror of [false, true]) {
      for (const level of [0, 1, 2] as const) {
        const deck = makeLook(piecesOf([{ ...kit[0]!, ...(mirror ? { at: [30, 0, 0], mirror: true } : {}) }] as unknown as LookPieceSource[]), level, 'things/test', true)[0]!.mesh;
        const sides = mirror ? 2 : 1;
        expect(areaOf(deck, 'steel', [0, 0, 1])).toBeCloseTo(sides * 1600, 1);
        expect(areaOf(deck, 'paint-white.laid', [0, 0, 1])).toBeCloseTo(sides * (50 * 0.12 + 0.8 * 2.4), 2);
        const group = deck.groups.find((g) => deck.materialIds[g.material] === 'paint-white.laid')!;
        for (const i of new Set(deck.indices.slice(group.start, group.start + group.count))) {
          const [p, t, n, uv] = [deck.positions.subarray(i * 3, i * 3 + 3), deck.tangents.subarray(i * 4, i * 4 + 4), deck.normals.subarray(i * 3, i * 3 + 3), deck.uvs.subarray(i * 2, i * 2 + 2)];
          const wide = Math.hypot(t[0]!, t[1]!, t[2]!);
          const along = [t[0]! / wide, t[1]! / wide];
          const across = [-n[2]! * along[1]! * Math.sign(t[3]!), n[2]! * along[0]! * Math.sign(t[3]!)];
          // From any corner the middle of its own mark is found again, and with it which mark it is.
          const x = p[0]! - along[0]! * uv[0]! - across[0]! * uv[1]!;
          const y = p[1]! - along[1]! * uv[0]! - across[1]! * uv[1]!;
          const own = marks.find((m) => Math.abs(m.y - y) < 1e-3 && (mirror ? [m.x + 30, -m.x - 30] : [m.x]).some((c) => Math.abs(c - x) < 1e-3))!;
          expect(own, `${x}, ${y}`).toBeDefined();
          expect([Math.abs(t[3]!) * 2, wide * 2]).toEqual([expect.closeTo(Math.max(own.long, own.wide), 3), expect.closeTo(Math.min(own.long, own.wide), 3)]);
        }
      }
    }
  });

  it('the second of a pair is its mirror image, and a number on it still reads from left to right', () => {
    const box = one('prism', { outline: [[0, 0], [1, 0], [0, 2]], height: 1 }, { at: [2, 0, 0], mirror: true });
    expect([box.bounds.min[0], box.bounds.max[0]]).toEqual([-3, 3]);
    // The foot of a 7 stands left of its middle, however it is put up.
    const foot = (m: BuiltMesh): number[] => [...m.positions].filter((_, i, p) => i % 3 === 0 && p[i + 1]! < -0.4);
    const pair = make([{ piece: 'text', material: 'steel', args: { text: '7', height: 1 }, at: [-5, 0, 0], mirror: true }])[0]!.mesh;
    const [left, right] = [foot(pair).filter((x) => x < 0), foot(pair).filter((x) => x > 0)];
    expect(left.length).toBeGreaterThan(0);
    expect(Math.max(...left)).toBeLessThan(-5);
    expect(Math.max(...right)).toBeLessThan(5);
    expect(checkMesh(pair)).toMatchObject(SOUND);
  });

  it('a mistake is named with its place', () => {
    const wrong = (p: object): (() => unknown) => () => make([{ piece: 'box', material: 'steel', args: { size: [1, 1, 1] } }, { material: 'steel', ...p }], 0, 'things/cart/look.json');
    expect(wrong({ piece: 'bxo', args: {} })).toThrow('things/cart/look.json, piece 2: there is no piece "bxo"');
    expect(wrong({ piece: 'box', args: { size: [1, 1, 1] }, material: 'steal' })).toThrow(/look\.json, piece 2.*"steal"/);
    expect(wrong({ piece: 'box', args: { size: [1, 1, 1] }, materials: { tyre: 'rubber' } })).toThrow(/piece 2.*no face "tyre".*side, top/);
    expect(wrong({ piece: 'text', args: { text: 'A?', height: 1 } })).toThrow(/piece 2.*no sign "\?"/);
    expect(wrong({ piece: 'loft', args: { sections: [[0, 1, 0, 1, 2], [0, 1, 0, 1, 2]] } })).toThrow(/piece 2.*along the axis/);
    expect(wrong({ piece: 'deck', args: { outline: square, thick: 1, marks: [[[3, 0], [4, 0], [4, 1]]] } })).toThrow(/piece 2.*outside the outline/);
  });
});

describe('the materials', () => {
  it('of the rockets and their pads are to the last digit what those were made with', () => {
    expect(createHash('sha256').update(JSON.stringify(rockets.map((m) => materialDef(m.id)))).digest('hex')).toMatch(/^a3f3a15803c15171/);
  });

  it('have a name of their own and their maps on disk', () => {
    expect(MATERIAL_IDS).toHaveLength(rockets.length + base.length + paints.length);
    for (const f of materialTextureFiles()) expect(fs.existsSync(path.join('public/assets', f)), f).toBe(true);
    expect(isMatId('steal')).toBe(false);
  });

  it('share the 24 colour and 24 normal layers of the small renderer, a map in each', () => {
    const maps = [new Map<number, string>(), new Map<number, string>()] as const;
    for (const m of [...rockets, ...base] as { id: string; tex?: { a?: string; n?: string }; lite: number[] }[]) {
      [m.tex?.a, m.tex?.n].forEach((map, k) => {
        const layer = m.lite[k]!;
        if (layer < 0) return;
        expect(layer, m.id).toBeLessThan(24);
        expect(map, `${m.id} has a layer and no map`).toBeDefined();
        expect(maps[k]!.get(layer) ?? map, `layer ${layer} of ${m.id}`).toBe(map);
        maps[k]!.set(layer, map!);
      });
    }
  });

  it("a paint slot keeps its name, takes the owner's colour and is white without one", () => {
    const slot = materialDef('@body');
    expect(slot).toMatchObject({ name: '@body', baseColor: [1, 1, 1], textures: materialDef('paint').textures });
    expect(new Set(paints.map((p) => p.id)).size).toBe(paints.length);
  });
});
