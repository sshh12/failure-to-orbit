import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FormSource, KitDef, LookSource, SolidDef } from '@/core/contracts/form';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs, resolveRefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import { expandForm, expandLook, type ExpandedForm } from '@/core/defs/things';
import type { Vec3Tuple } from '@/core/math';
import type { Piece } from '@/render/shared/human';
import { girthOf, WARDROBE } from '@/render/shared/outfits';
import { MeshBuilder, xf, type BuiltMesh, type Xf } from '@/render/vehicle/geom/builder';
import { checkMesh, distanceToMesh } from '@/render/vehicle/geom/validate';
import { argsOf, PIECES, type PieceContext } from '@/render/vehicle/kit';
import { generateStructure } from '@/render/vehicle/site';

type Level = PieceContext['level'];
const LEVELS: readonly Level[] = [0, 1, 2, 3];

/** A piece as a look makes it: a face that is named starts out new and unshaded. `apart`: this face gets a material of its own. */
function make(id: string, args: Record<string, unknown>, level: Level = 0, wall?: PieceContext['wall'], apart?: string): BuiltMesh {
  const piece = PIECES.get(id)!;
  const errors: string[] = [];
  const all = argsOf(piece, args, id, errors);
  expect(errors).toEqual([]);
  const b = new MeshBuilder(level);
  const face = (group: string): void => {
    expect(piece.faces, `${id} paints "${group}"`).toContain(group);
    b.mat(group === apart ? 'copper' : 'alu-machined').masks(0, 1, 0, 0);
  };
  piece.make(all, { level, mirrored: false, ...(wall ? { wall } : {}), face }, b);
  return b.build();
}
/** Only what one face of a piece makes, and all the rest of it. */
function split(id: string, args: Record<string, unknown>, level: Level, face: string): [face: BuiltMesh, rest: BuiltMesh] {
  const m = make(id, args, level, undefined, face);
  const of = (mine: boolean): BuiltMesh => ({ ...m, indices: Uint32Array.from(m.groups.filter((g) => (m.materialIds[g.material] === 'copper') === mine).flatMap((g) => [...m.indices.slice(g.start, g.start + g.count)])) });
  return [of(true), of(false)];
}
const triangles = (m: BuiltMesh): number => m.indices.length / 3;

const sub = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3Tuple, b: Vec3Tuple): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const on = (p: Vec3Tuple, d: Vec3Tuple, t: number): Vec3Tuple => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t];
const vertex = (m: BuiltMesh, i: number): Vec3Tuple => [m.positions[i * 3]!, m.positions[i * 3 + 1]!, m.positions[i * 3 + 2]!];

/** Every distance at which a ray meets the skin of a mesh, nearest first, and whether it leaves the solid there or enters it. */
function crossings(m: BuiltMesh, from: Vec3Tuple, dir: Vec3Tuple): { at: number; leaves: boolean }[] {
  const out: { at: number; leaves: boolean }[] = [];
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [vertex(m, m.indices[t]!), vertex(m, m.indices[t + 1]!), vertex(m, m.indices[t + 2]!)];
    const [e, f, s] = [sub(b, a), sub(c, a), sub(from, a)];
    const p = cross(dir, f);
    const det = dot(e, p);
    if (Math.abs(det) < 1e-12) continue;
    const q = cross(s, e);
    const [u, v, at] = [dot(s, p) / det, dot(dir, q) / det, dot(f, q) / det];
    if (u >= 0 && v >= 0 && u + v <= 1 && at > 0) out.push({ at, leaves: det < 0 });
  }
  return out.sort((x, y) => x.at - y.at);
}
const hits = (m: BuiltMesh, from: Vec3Tuple, dir: Vec3Tuple): number[] => crossings(m, from, dir).map((c) => c.at);
const last = (m: BuiltMesh, from: Vec3Tuple, dir: Vec3Tuple): number => hits(m, from, dir).pop() ?? -Infinity;
/** Whether a point is in one of the solids of a mesh. */
const within = (m: BuiltMesh, p: Vec3Tuple): boolean => crossings(m, p, [0.6, 0.48, 0.64]).reduce((n, c) => n + (c.leaves ? 1 : -1), 0) > 0;
/** Directions spread evenly over a globe. */
const around = (n: number): Vec3Tuple[] =>
  Array.from({ length: n }, (_, i) => {
    const z = 1 - (2 * i + 1) / n;
    const [r, a] = [Math.sqrt(1 - z * z), i * 2.399963];
    return [r * Math.cos(a), r * Math.sin(a), z];
  });

// ------------------------------------------------------------------------------------------ a room with its walls

const files = fsDefSource();
let lib: DefLibrary;
let node: ExpandedForm;
let skins: BuiltMesh[];

/** A round room 6 m long with a port at each end and at each side. */
const NODE = {
  id: 'node',
  envelope: { min: [-2.35, -3.3, -2.2], max: [2.35, 3.3, 2.2] },
  kits: [
    { kit: 'door-ring', as: 'a', at: [0, 3.3, 0] },
    { kit: 'door-ring', as: 'b', at: [0, -3.3, 0], rotDeg: [0, 0, 180] },
    { kit: 'door-ring', as: 'l', at: [-2.3, 0, 0], rotDeg: [0, 0, 90] },
    { kit: 'door-ring', as: 'r', at: [2.3, 0, 0], rotDeg: [0, 0, -90] },
  ],
  zones: [{ id: 'room', pieces: [{ at: [0, 0, 0.1], size: [3.6, 6, 2.3] }], up: [0, 0, 1], volume: 74, sealed: true, sound: 'lined', light: 'cabin-white' }],
  walls: [
    { id: 'drum', kind: 'drum', at: [0, 0, 0], axis: [0, 1, 0], zero: [0, 0, 1], radius: 2.2, length: 6, wedges: 24, thick: 0.2, surface: 'panel', openings: ['l.door', 'r.door'] },
    { id: 'cap-b', kind: 'disc', at: [0, -3, 0], out: [0, -1, 0], up: [0, 0, 1], radius: 2.2, thick: 0.2, surface: 'panel', openings: ['b.door'] },
    { id: 'cap-a', kind: 'disc', at: [0, 3, 0], out: [0, 1, 0], up: [0, 0, 1], radius: 2.2, thick: 0.2, surface: 'panel', openings: ['a.door'] },
  ],
} as unknown as FormSource;

beforeAll(async () => {
  lib = await loadDefs(files);
  const kits: Record<string, KitDef> = {};
  for (const f of await files.list()) if (f.startsWith('kits/')) kits[f.slice(5, -5)] = (await resolveRefs(await files.read(f), f, files)) as KitDef;
  node = expandForm(NODE, kits);
  const look = expandLook({ form: 'node', model: { kit: [] } } as unknown as LookSource, node);
  if (!('kit' in look.model)) throw new Error('the look has no pieces');
  // The walls stand in the form's own axes.
  skins = look.model.kit.filter((p) => p.piece === 'wall').map((p) => make('wall', {}, 0, p.args as unknown as NonNullable<PieceContext['wall']>));
});

type Plane = [n: Vec3Tuple, d: number];
/** The outer planes of a convex solid. */
function planesOf(points: readonly Vec3Tuple[]): Plane[] {
  const out: Plane[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      for (let k = j + 1; k < points.length; k++) {
        const c = cross(sub(points[j]!, points[i]!), sub(points[k]!, points[i]!));
        const l = Math.hypot(...c);
        if (l < 1e-4) continue;
        for (const s of [1, -1]) {
          const n: Vec3Tuple = [(s * c[0]) / l, (s * c[1]) / l, (s * c[2]) / l];
          const d = dot(n, points[i]!);
          if (points.every((p) => dot(n, p) < d + 2e-4) && !out.some(([m, e]) => dot(m, n) > 1 - 1e-7 && Math.abs(e - d) < 2e-4)) out.push([n, d]);
        }
      }
    }
  }
  return out;
}
/** Where a ray enters a convex solid, or null. */
function entry(solid: readonly Plane[], from: Vec3Tuple, dir: Vec3Tuple): number | null {
  let [near, far] = [0, Infinity];
  for (const [n, d] of solid) {
    const [gap, speed] = [d - dot(n, from), dot(n, dir)];
    if (Math.abs(speed) < 1e-12) {
      if (gap < 0) return null;
    } else if (speed < 0) near = Math.max(near, gap / speed);
    else far = Math.min(far, gap / speed);
  }
  return near > 0 && near <= far ? near : null;
}

describe('a room with ports', () => {
  const MM = 0.001;

  it('is walked into where it is seen, to a millimetre', () => {
    const solids = node.form.solids.filter((s): s is SolidDef & { kind: 'hull' } => s.kind === 'hull').map((s) => planesOf(s.points));
    expect(solids.length).toBe(node.walls.reduce((n, w) => n + w.cells.length, 0));
    let met = 0;
    for (const eye of [[0, 0, 0.4], [0.9, -2.2, -0.6], [-1.2, 1.5, 0.9], [6, 5, 3], [-7, 1, -2], [1, -9, 1]] as Vec3Tuple[]) {
      for (const dir of around(700)) {
        const seen = Math.min(...skins.map((m) => hits(m, eye, dir)[0] ?? Infinity));
        const felt = Math.min(...solids.map((s) => entry(s, eye, dir) ?? Infinity));
        // Past the edge of a doorway a ray may miss the one and touch the other: what counts is how far each is from the other's skin.
        if (seen < Infinity) {
          const p = on(eye, dir, seen);
          const over = solids.map((s) => Math.max(...s.map(([n, d]) => dot(n, p) - d)));
          expect(Math.min(...over), `seen at ${p.join(' ')} in front of the solid`).toBeLessThanOrEqual(MM);
          expect(Math.min(...over), `seen at ${p.join(' ')} behind the solid`).toBeGreaterThanOrEqual(-MM);
          met++;
        }
        if (felt < Infinity) {
          const p = on(eye, dir, felt);
          expect(Math.min(...skins.map((m) => distanceToMesh(m, p, 1))), `felt at ${p.join(' ')}`).toBeLessThanOrEqual(MM);
        }
      }
    }
    expect(met).toBeGreaterThan(1500);
  });

  it('is open where its doors are, and closed in between', () => {
    for (const d of node.form.doors) {
      const to = on(d.at, d.up, d.height / 2);
      const l = Math.hypot(...to);
      const dir: Vec3Tuple = [to[0] / l, to[1] / l, to[2] / l];
      expect(skins.flatMap((m) => hits(m, [0, 0, 0], dir)), d.id).toEqual([]);
    }
    for (const dir of [[0, 0, 1], [0.8, 0, 0.6], [0.6, 0.8, 0]] as Vec3Tuple[]) expect(skins.flatMap((m) => hits(m, [0, 0, 0], dir)).length).toBeGreaterThanOrEqual(2);
  });

  it('has walls without a gap at any distance, and few triangles far away', () => {
    for (const { def, cells } of node.walls) {
      const sizes = LEVELS.map((level) => {
        const m = make('wall', {}, level, { def, cells });
        expect(checkMesh(m), `${def.id} at level ${level}`).toMatchObject({ leaks: [], flipped: 0, insideOut: [], degenerate: 0, badNormals: 0, badTangents: 0 });
        return triangles(m);
      });
      expect(sizes[3]).toBeLessThan(sizes[0]! / 3);
    }
  });
});

// ----------------------------------------------------------------------------------------------- the launch pad

it('the launch mount and its tower stay as light as they are', () => {
  const COUNTS: Record<string, number[]> = {
    'pad.launchMount.body': [20308, 6964, 272],
    'pad.launchMount.mast': [2432, 1128, 60],
    'pad.umbilicalTower.body': [8080, 3288, 324],
    'pad.umbilicalTower.lattice': [42504, 1840, 0],
    'pad.umbilicalTower.gratings': [44712, 3036, 0],
    'pad.umbilicalTower.latticeCaster': [2944, 2944, 0],
    'pad.umbilicalTower.arm0': [4364, 1728, 72],
    'pad.umbilicalTower.armGrating0': [612, 204, 12],
  };
  const site = Object.values(lib.sites).find((s) => padsOf(s).some((p) => p.structures.some((q) => q.model === 'pad.umbilicalTower')))!;
  const pad = padsOf(site).find((p) => p.structures.some((q) => q.model === 'pad.umbilicalTower'))!;
  const got: Record<string, number[]> = {};
  for (const s of pad.structures) {
    if (s.model !== 'pad.launchMount' && s.model !== 'pad.umbilicalTower') continue;
    for (const [name, m] of Object.entries(generateStructure(lib, site, s.model, s.params ?? {}, s, undefined, pad).models)) got[`${s.model}.${name}`] = m.lods.map((l) => l.indices.length / 3);
  }
  expect(got).toMatchObject(COUNTS);
});

// ---------------------------------------------------------------------------------------------------- the pieces

const PERSON = ['hips', 'chest', 'head', 'pack', 'armL', 'armR', 'foreL', 'foreR', 'handL', 'handR', 'thighL', 'thighR', 'shinL', 'shinR', 'bootL', 'bootR'];
const WEAR = ['clothes', 'soft-suit', 'hard-suit'];

const ROOM: [piece: string, args: Record<string, unknown>][] = [
  ['ring', { radius: 1.45, depth: 0.3, door: [1.2, 2.1] }],
  ['ring', { radius: 0.6, depth: 0.2 }],
  ['door-leaf', { size: [1.24, 2.14], pane: [0.35, 0.5] }],
  ['door-leaf', { size: [0.9, 2], pane: [0, 0], handle: 'lever' }],
  ['door-leaf', { size: [0.4, 0.3] }],
  ['hatch-leaf', { size: [0.8, 0.8], pane: [0.2, 0.2] }],
  ['roller-door', { size: [6, 4], pane: [0.7, 0.35] }],
  ['stairs', { rise: 2.4, run: 3.2, width: 1 }],
  ['ladder', { length: 3.9 }],
  ['rail', { path: [[0, 0, 0], [2, 0, 0], [2, 3, 0]] }],
  ['grating', { size: [2, 1.2] }],
  ['seat', { width: 0.5, back: 0.62 }],
  ['seat', { width: 0.6, back: 0.9, stand: 0.33, belts: true }],
  ['console', { size: [1.6, 0.7, 1.15], screens: 3 }],
  ['console', { size: [0.8, 0.6, 1], screens: 0 }],
  ['stick', { length: 0.3 }],
  ['bunk', { size: [0.8, 2] }],
  ['table', { size: [2.2, 0.8, 0.74] }],
  ['locker', { size: [1, 0.5, 1.9] }],
  ['rack', { size: [1.2, 0.5, 1.8] }],
  ['sink', { size: [0.8, 0.55, 0.9] }],
  ['suit-stand', { height: 1.9 }],
  ['dish', { radius: 1 }],
  ['mast', { height: 4, radius: 0.08 }],
  ['lamp-body', { size: [0.4, 0.2, 0.3] }],
  ['cleat', { size: [0.5, 0.12, 0.16] }],
  ['bollard', { size: [1.4, 0.6, 0.7] }],
  ['fender', { size: [2.4, 0.6, 1.2] }],
  ...['greens', 'stalks', 'vines', 'tree'].map((kind): [string, Record<string, unknown>] => ['plants', { area: [2.4, 1], kind, density: 3 }]),
  ...WEAR.flatMap((wear) => PERSON.map((part): [string, Record<string, unknown>] => ['person-part', { part, wear }])),
  ['person-part', { part: 'head', wear: 'soft-suit', open: true }],
  ['person-part', { part: 'head', wear: 'hard-suit', open: true }],
];

describe('the pieces of rooms', () => {
  it('are whole at every distance and lighter the farther they are', () => {
    for (const [id, args] of ROOM) {
      const counts = LEVELS.map((level) => {
        const m = make(id, args, level);
        expect(checkMesh(m), `${id} ${JSON.stringify(args)} at level ${level}`).toMatchObject({ leaks: [], flipped: 0, insideOut: [], degenerate: 0, badNormals: 0, badTangents: 0 });
        return triangles(m);
      });
      for (let i = 1; i < 4; i++) expect(counts[i], `${id} ${JSON.stringify(args)}: ${counts.join(' ')}`).toBeLessThanOrEqual(counts[i - 1]!);
      expect(counts[3], `${id} far away`).toBeLessThanOrEqual(144);
    }
  });

  it('are the same from the same seed, and another bed from another', () => {
    const bed = (seed: number): number[] => [...make('plants', { area: [2, 1], kind: 'greens', density: 9, seed }).positions];
    expect(bed(4)).toEqual(bed(4));
    expect(bed(4)).not.toEqual(bed(5));
  });

  it('a port lets a person through its doorway and nowhere else', () => {
    const port = make('ring', { radius: 1.45, depth: 0.3, door: [1.2, 2.1] });
    for (const x of [-0.58, 0, 0.58]) for (const z of [-1.03, 0, 1.03]) expect(hits(port, [x, 1, z], [0, -1, 0]), `${x} ${z}`).toEqual([]);
    for (const [x, z] of [[0.7, 0], [-0.7, 0.6], [0, 1.2], [0.3, -1.2]] as const) expect(hits(port, [x, 1, z], [0, -1, 0]).length, `${x} ${z}`).toBeGreaterThanOrEqual(2);
  });

  it('a port with a doorway close to its edge is whole at every distance', () => {
    for (const args of [{ radius: 0.4, depth: 0.1, door: [0.5, 0.5] }, { radius: 0.5, depth: 0.2, door: [0.6, 0.65] }, { radius: 1, depth: 0.2, door: [1.3, 1.35] }]) {
      for (const level of LEVELS) {
        const m = make('ring', args, level);
        expect(checkMesh(m), `${JSON.stringify(args)} at level ${level}`).toMatchObject({ leaks: [], flipped: 0, insideOut: [], degenerate: 0 });
        const [x, z] = args.door.map((d) => 0.49 * d) as [number, number];
        for (const s of [-1, 1]) expect(hits(m, [s * x, 1, z], [0, -1, 0])).toEqual([]);
      }
    }
  });

  it('the handle of a low door is on the door', () => {
    for (const handle of ['grip', 'lever']) {
      for (const h of [0.3, 0.8, 1.2, 2.1]) {
        const { min, max } = make('door-leaf', { size: [0.8, h], handle }).bounds;
        expect([min[2], max[2]], `${handle} on a door of ${h} m`).toEqual([Math.fround(-h / 2), Math.fround(h / 2)]);
      }
    }
  });

  it('steel that is walked on, gripped and docked to is worn at its edges', () => {
    for (const id of ['ring', 'stairs', 'ladder', 'rail', 'grating']) {
      const { masks } = make(id, ROOM.find((r) => r[0] === id)![1]);
      expect(Math.min(...masks!.filter((_, i) => i % 4 === 0)), id).toBeGreaterThan(40);
    }
  });

  it('stairs go up in even steps to the floor they lead to', () => {
    const [rise, run] = [2.4, 3.2];
    const flight = make('stairs', { rise, run, width: 1, rails: false });
    const heights: number[] = [];
    for (let y = 0.02; y < run; y += 0.01) {
      const z = 5 - (hits(flight, [0.013, y, 5], [0, 0, -1])[0] ?? 5);
      if (z > 0.05 && Math.abs(z - (heights[heights.length - 1] ?? 0)) > 0.02) heights.push(z);
    }
    const steps = heights.map((z, i) => z - (heights[i - 1] ?? 0));
    expect(steps.length).toBeGreaterThan(8);
    for (const s of steps) expect(s).toBeCloseTo(steps[0]!, 2);
    expect(steps[0]).toBeLessThan(0.23);
    expect(rise - heights[heights.length - 1]!).toBeLessThan(0.23);
  });

  it('a ladder has a rung wherever a foot is put', () => {
    const ladder = make('ladder', { length: 3, rung: 0.3 });
    for (let k = 1; k < 10; k++) {
      expect(hits(ladder, [0, -1, 0.3 * k], [0, 1, 0]).length, `rung ${k}`).toBeGreaterThan(0);
      expect(hits(ladder, [0, -1, 0.3 * k + 0.15], [0, 1, 0]), `over rung ${k}`).toEqual([]);
    }
  });

  it('a seat carries whoever sits in it, with the back behind them', () => {
    const seat = make('seat', { width: 0.5, back: 0.62 });
    const down = 1 - hits(seat, [0, 0.05, 1], [0, 0, -1])[0]!;
    expect(down).toBeCloseTo(0.02, 2);
    expect(hits(seat, [0, 0, 0.3], [0, -1, 0])[0]).toBeLessThan(0.26);
    expect(hits(seat, [0, 0, 0.3], [0, 1, 0])).toEqual([]);
  });

  it('a garden and everybody in it keep to their share of what a frame may draw', () => {
    const LIMITS = [8000, 2000, 600, 200];
    for (const wear of WEAR) {
      for (const open of [false, true]) {
        LEVELS.forEach((level) => {
          const whole = PERSON.reduce((n, part) => n + triangles(make('person-part', { part, wear, open }, level)), 0);
          expect(whole, `${wear}${open ? ' with the visor up' : ''} at level ${level}`).toBeLessThanOrEqual(LIMITS[level]!);
        });
      }
    }
    const beds = ['greens', 'stalks', 'vines'].map((kind) => triangles(make('plants', { area: [2.4, 1], kind, density: kind === 'vines' ? 3 : 12 })));
    for (const n of beds) expect(n).toBeLessThan(900);
  });
});

describe('a person', () => {
  /** Upper piece, the one that hangs in its joint, how far down that is, and how far it bends, degrees about y. */
  const JOINTS: [string, string, number, number[]][] = [
    ['thighL', 'shinL', 0.44, [0, 60, 110]],
    ['armR', 'foreR', 0.29, [0, -70, -130]],
    ['foreL', 'handL', 0.26, [0, 40, -40]],
    ['shinR', 'bootR', 0.43, [0, 25, -25]],
  ];

  it('has no gap in a knee, an elbow, a wrist or an ankle however far it bends', () => {
    for (const wear of WEAR) {
      for (const [upper, lower, down, angles] of JOINTS) {
        const [a, b] = [make('person-part', { part: upper, wear }), make('person-part', { part: lower, wear })];
        const width = Math.min(...around(60).map((d) => hits(b, [0, 0, 0], d).pop() ?? 0));
        expect(width, `${lower} in ${wear}`).toBeGreaterThan(0.025);
        for (const angle of angles) {
          const turn: Xf = xf.rotY((-angle * Math.PI) / 180);
          for (const d of around(120)) {
            const skin = Math.max(hits(a, [0, 0, -down], d).pop() ?? 0, hits(b, [0, 0, 0], xf.dir(turn, d)).pop() ?? 0);
            expect(skin, `${wear}: ${upper} and ${lower} bent by ${angle}, towards ${d.map((x) => x.toFixed(2)).join(' ')}`).toBeGreaterThan(0.94 * width);
          }
        }
      }
    }
  });

  /** A piece as somebody of a build has it: it is made for the middle one and drawn wider or narrower. */
  const worn = (mesh: BuiltMesh, part: Piece, girth: number): BuiltMesh => {
    const wide = girthOf(part, girth);
    return { ...mesh, positions: mesh.positions.map((x, i) => (i % 3 === 2 ? x : x * wide)) };
  };
  /** Over the middle of the spine: the root of the neck and the middle of the back, where the head and the pack are held. */
  const NECK = 0.2;
  const BACK: Vec3Tuple = [-0.14, 0, 0.05];

  it('carries the pack on the back, with no daylight between', () => {
    for (const wear of ['soft-suit', 'hard-suit']) {
      for (const { id: build, girth } of WARDROBE.builds) {
        for (const level of LEVELS) {
          const [chest, pack] = (['chest', 'pack'] as const).map((part) => worn(make('person-part', { part, wear }, level), part, girth)) as [BuiltMesh, BuiltMesh];
          for (const z of [-0.1, -0.03, 0.04, 0.11]) {
            for (const y of [-0.07, 0.003, 0.07]) {
              const back = hits(chest, [-1, y, z], [1, 0, 0])[0]! - 1;
              const rear = hits(pack, sub([-1, y, z], BACK), [1, 0, 0])[0]! - 1;
              expect(rear).toBeLessThan(back - 0.05);
              for (let x = rear + 0.002; x < back; x += 0.004) expect(within(pack, sub([x, y, z], BACK)), `${build} in a ${wear} at level ${level}: air at ${x.toFixed(3)} ${y} ${z}`).toBe(true);
            }
          }
        }
      }
    }
  });

  it('has the head on the neck at any distance', () => {
    for (const wear of WEAR) {
      for (const { id: build, girth } of WARDROBE.builds) {
        for (const level of LEVELS) {
          const [chest, head] = (['chest', 'head'] as const).map((part) => worn(make('person-part', { part, wear }, level), part, girth)) as [BuiltMesh, BuiltMesh];
          const top = last(chest, [0.01, 0.01, 0], [0, 0, 1]);
          const chin = NECK - 1 + hits(head, [0.01, 0.01, -1], [0, 0, 1])[0]!;
          expect(chin, `${build} in ${wear} at level ${level}`).toBeLessThan(top - 0.005);
        }
      }
    }
  });

  it('wears the cap over the whole crown', () => {
    for (const level of LEVELS) {
      const [cap, rest] = split('person-part', { part: 'head', wear: 'clothes' }, level, 'trim');
      let seen = 0;
      for (let x = -0.12; x < 0.12; x += 0.0083) {
        for (let y = -0.076; y < 0.08; y += 0.0083) {
          const top = hits(cap, [x, y, 1], [0, 0, -1])[0];
          const bare = hits(rest, [x, y, 1], [0, 0, -1])[0];
          if (top === undefined) continue;
          seen++;
          expect(bare ?? Infinity, `level ${level}: the head comes through the cap at ${x.toFixed(3)} ${y.toFixed(3)}`).toBeGreaterThan(top);
        }
      }
      expect(seen).toBeGreaterThan(200);
    }
  });

  it('has a zip and straps that lie on the chest', () => {
    for (const { id: build, girth } of WARDROBE.builds) {
      for (const [wear, face, y] of [['clothes', 'hard', 0.001], ['soft-suit', 'trim', 0.115 * girth]] as const) {
        const [band, chest] = split('person-part', { part: 'chest', wear }, 0, face).map((mesh) => worn(mesh, 'chest', girth)) as [BuiltMesh, BuiltMesh];
        for (let z = -0.12; z < 0.18; z += 0.013) {
          const [out, into] = hits(band, [1, y, z], [-1, 0, 0]);
          const cloth = hits(chest, [1, y, z], [-1, 0, 0])[0]!;
          expect(cloth - out!, `${build} in ${wear}, ${z.toFixed(2)} m up: hidden`).toBeGreaterThan(0.001);
          expect(cloth - into!, `${build} in ${wear}, ${z.toFixed(2)} m up: in the air`).toBeLessThanOrEqual(0);
        }
      }
    }
  });

  it('stands on the soles of the boots, and reaches as high as a person is tall', () => {
    for (const wear of WEAR) {
      const low = Math.min(...['bootL', 'bootR'].map((part) => make('person-part', { part, wear }).bounds.min[2]));
      expect(low).toBeCloseTo(-0.09, 3);
      const crown = make('person-part', { part: 'head', wear }).bounds.max[2];
      expect(crown).toBeGreaterThan(0.31);
      expect(crown).toBeLessThan(0.49);
    }
  });

  it('looks out of an open visor', () => {
    const eyes: Vec3Tuple = [0.07, 0, 0.18];
    const helmet = make('person-part', { part: 'head', wear: 'hard-suit', open: true });
    const shut = make('person-part', { part: 'head', wear: 'hard-suit' });
    // From well in front of the eyes, past the nose.
    const ahead: Vec3Tuple = [0.12, 0.03, eyes[2]];
    expect(hits(helmet, ahead, [1, 0, 0.1])).toEqual([]);
    expect(hits(shut, ahead, [1, 0, 0.1]).length).toBeGreaterThan(0);
  });
});
