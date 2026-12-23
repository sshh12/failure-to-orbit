/**
 * What the pictures of the probe show and the game does not have yet: modules of a town, what stands between them, a deck at sea,
 * parked craft, people. Shapes as simple as they can be, but with the triangles, the separate meshes, the maps and the moving pieces
 * that such things are planned with: a frame of them costs what a frame of the real ones is to cost.
 * Every shape stands on z = 0 of its own axes (x ahead, z up), except the pieces of a person, which hang from their joints.
 */
import type { MeshData, ModelData } from '@/core/contracts/render';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { boxMesh } from '@/render/core/mesh/primitives';
import { materialDef, type MatId } from '@/render/vehicle/materials';

interface Piece {
  mesh: MeshData;
  look: MatId;
  at?: Vec3Tuple;
  turn?: Quat;
}

type Corner = [x: number, y: number, z: number, nx: number, ny: number, nz: number];

/** A surface over a grid, its triangles wound the way its normals point; `size`: metres across it, for the maps. */
function sheet(across: number, along: number, size: [number, number], at: (u: number, v: number) => Corner): MeshData {
  const count = (across + 1) * (along + 1);
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  for (let j = 0, i = 0; j <= along; j++) {
    for (let k = 0; k <= across; k++, i++) {
      const c = at(k / across, j / along);
      positions.set(c.slice(0, 3), i * 3);
      normals.set(c.slice(3), i * 3);
      uvs.set([(k / across) * size[0], (j / along) * size[1]], i * 2);
    }
  }
  const indices: number[] = [];
  const point = (from: Float32Array, i: number): Vec3 => ({ x: from[i * 3]!, y: from[i * 3 + 1]!, z: from[i * 3 + 2]! });
  const triangle = (a: number, b: number, c: number): void => {
    const p = point(positions, a);
    const n = v3.cross(v3.sub(point(positions, b), p), v3.sub(point(positions, c), p));
    const out = v3.add(v3.add(point(normals, a), point(normals, b)), point(normals, c));
    if (v3.lenSq(n) < 1e-16) return;
    if (v3.dot(n, out) > 0) indices.push(a, b, c);
    else indices.push(a, c, b);
  };
  for (let j = 0; j < along; j++) {
    for (let k = 0; k < across; k++) {
      const a = j * (across + 1) + k;
      triangle(a, a + 1, a + across + 2);
      triangle(a, a + across + 2, a + across + 1);
    }
  }
  return whole(positions, normals, uvs, Uint32Array.from(indices));
}

function whole(positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array, groups: MeshData['groups'] = [{ material: 0, start: 0, count: indices.length }]): MeshData {
  const min: Vec3Tuple = [Infinity, Infinity, Infinity];
  const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3]!, positions[i]!);
    max[i % 3] = Math.max(max[i % 3]!, positions[i]!);
  }
  return { positions, normals, tangents: new Float32Array((positions.length / 3) * 4), uvs, indices, groups, bounds: { min, max } };
}

const TURN = 2 * Math.PI;
/** A pipe along x; seen from inside with `side` -1. */
const tube = (radius: number, length: number, around: number, along = 1, side: 1 | -1 = 1): MeshData =>
  sheet(around, along, [TURN * radius, length], (u, v) => {
    const [c, s] = [Math.cos(u * TURN), Math.sin(u * TURN)];
    return [(v - 0.5) * length, radius * c, radius * s, 0, c * side, s * side];
  });
/** A ring about x. */
const hoop = (radius: number, thick: number, around: number, about = 8): MeshData =>
  sheet(around, about, [TURN * radius, TURN * thick], (u, v) => {
    const [c, s, a, b] = [Math.cos(u * TURN), Math.sin(u * TURN), Math.cos(v * TURN), Math.sin(v * TURN)];
    return [thick * b, (radius + thick * a) * c, (radius + thick * a) * s, b, a * c, a * s];
  });
/** A rounded body with the half axes given. */
const blob = (x: number, y: number, z: number, around = 14, rings = 9): MeshData =>
  sheet(around, rings, [TURN * x, 2 * z], (u, v) => {
    const [c, s, a, b] = [Math.cos(u * TURN), Math.sin(u * TURN), Math.sin(v * Math.PI), Math.cos(v * Math.PI)];
    const n = v3.normalize({ x: (a * c) / x, y: (a * s) / y, z: b / z });
    return [x * a * c, y * a * s, z * b, n.x, n.y, n.z];
  });
const box = (x: number, y: number, z: number): MeshData => {
  const m = boxMesh(x, y, z);
  return { ...m, uvs: m.uvs.map((v) => v * Math.min(Math.max(x, y, z), 24)) };
};
/** The end wall of a module: a disc with a doorway in it. */
const doorway = (radius: number, halfWide: number, halfHigh: number): MeshData =>
  sheet(64, 2, [TURN * radius, radius], (u, v) => {
    const [c, s] = [Math.cos(u * TURN), Math.sin(u * TURN)];
    const door = Math.min(halfWide / Math.max(Math.abs(c), 1e-6), halfHigh / Math.max(Math.abs(s), 1e-6));
    const r = door + (radius - door) * v;
    return [0, r * c, r * s, 1, 0, 0];
  });

const MIDDLE: Vec3Tuple = [0, 0, 0];
/** Pieces as one mesh a material. */
function joined(pieces: readonly Piece[]): { mesh: MeshData; looks: MatId[] } {
  const looks = [...new Set(pieces.map((p) => p.look))];
  const vertices = pieces.reduce((n, p) => n + p.mesh.positions.length / 3, 0);
  const positions = new Float32Array(vertices * 3);
  const normals = new Float32Array(vertices * 3);
  const uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(pieces.reduce((n, p) => n + p.mesh.indices.length, 0));
  const groups: MeshData['groups'] = [];
  let first = 0;
  let filled = 0;
  looks.forEach((look, material) => {
    const start = filled;
    for (const { mesh, at = MIDDLE, turn } of pieces.filter((p) => p.look === look)) {
      const turned = (from: Float32Array, i: number): Vec3 => {
        const v = { x: from[i]!, y: from[i + 1]!, z: from[i + 2]! };
        return turn ? quat.rotate(turn, v) : v;
      };
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const p = turned(mesh.positions, i);
        const n = turned(mesh.normals, i);
        positions.set([p.x + at[0], p.y + at[1], p.z + at[2]], first * 3 + i);
        normals.set([n.x, n.y, n.z], first * 3 + i);
      }
      uvs.set(mesh.uvs, first * 2);
      for (const i of mesh.indices) indices[filled++] = i + first;
      first += mesh.positions.length / 3;
    }
    groups.push({ material, start, count: filled - start });
  });
  return { mesh: whole(positions, normals, uvs, indices, groups), looks };
}

/** A model of its forms, the finest first. */
function model(name: string, ...forms: (readonly Piece[])[]): ModelData {
  const made = forms.map(joined);
  const looks = [...new Set(made.flatMap((m) => m.looks))];
  return {
    name,
    materials: looks.map(materialDef),
    lods: made.map(({ mesh, looks: own }) => ({ ...mesh, groups: mesh.groups.map((g) => ({ ...g, material: looks.indexOf(own[g.material]!) })) })),
  };
}

const UPRIGHT = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2);

export const MODULE = { radius: 2.2, length: 6.6, axis: 3.1, floor: 1.95 } as const;

/** One lying module: hull, hoops, jacks and pipes outside; liner, floor, racks and lamps inside; a doorway at each end. */
function moduleOf(name: string, dice: Prng): ModelData {
  const { radius: R, length: L, axis, floor } = MODULE;
  const legs: Piece[] = [-2.4, 2.4].flatMap((x) => [-1.5, 1.5].map((y): Piece => ({ mesh: box(0.24, 0.24, axis - 1.2), look: 'steel-dark', at: [x, y, (axis - 1.2) / 2] })));
  const fine: Piece[] = [
    ...legs,
    { mesh: tube(R, L, 64, 4), look: 'skin-white', at: [0, 0, axis] },
    { mesh: tube(R - 0.12, L, 48, 3, -1), look: 'blanket', at: [0, 0, axis] },
    { mesh: box(L, 3.4, 0.06), look: 'deck-plate', at: [0, 0, floor - 0.03] },
    ...[-1, 1].map((end): Piece => ({ mesh: doorway(R, 0.6, 1.05), look: 'skin-grey', at: [(end * L) / 2, 0, axis] })),
    ...[-3.1, -1.5, 0, 1.5, 3.1].map((x): Piece => ({ mesh: hoop(R + 0.03, 0.07, 56), look: 'alu-machined', at: [x, 0, axis] })),
    ...[-1, 1].map((side): Piece => ({ mesh: box(L - 1, 0.18, 0.05), look: 'lamp', at: [0, side * 0.7, axis + 1.72] })),
  ];
  for (let i = 0; i < 14; i++) {
    const a = dice.next() * Math.PI;
    fine.push({ mesh: tube(0.03 + dice.next() * 0.05, 2 + dice.next() * 4, 10, 2), look: i % 2 ? 'mli-silver' : 'copper', at: [dice.next() - 0.5, (R + 0.12) * Math.cos(a), axis + (R + 0.12) * Math.sin(a)] });
  }
  for (const side of [-1, 1]) {
    for (let i = 0; i < 5; i++) {
      const x = (i - 2) * 1.12;
      fine.push({ mesh: box(1.04, 0.5, 2), look: 'skin-grey-b', at: [x, side * 1.5, floor + 1] });
      for (let k = 0; k < 7; k++) fine.push({ mesh: box(0.9, 0.05 + dice.next() * 0.08, 0.2), look: dice.next() < 0.3 ? 'anodised' : 'skin-white-b', at: [x, side * 1.24, floor + 0.2 + k * 0.27] });
      fine.push({ mesh: tube(0.018, 0.9, 8), look: 'galvanised', at: [x, side * 1.12, floor + 2.06] });
    }
  }
  const coarse: Piece[] = [...legs, { mesh: tube(R, L, 20), look: 'skin-white', at: [0, 0, axis] }, ...[-1, 1].map((end): Piece => ({ mesh: doorway(R, 0.6, 1.05), look: 'skin-grey', at: [(end * L) / 2, 0, axis] }))];
  return model(name, fine, coarse);
}

/** Something that stands about: a frame, boxes, tanks and pipes. */
function standOf(name: string, dice: Prng): ModelData {
  const looks: MatId[] = ['galvanised', 'skin-white', 'mli-gold', 'steel-brushed', 'foam-white', 'anodised', 'skin-grey', 'alu-cast'];
  const pick = (): MatId => looks[Math.floor(dice.next() * looks.length)]!;
  const pieces: Piece[] = [{ mesh: box(2.4, 1.6, 0.16), look: 'steel-dark', at: [0, 0, 0.3] }];
  for (let i = 0; i < 5; i++) pieces.push({ mesh: box(0.3 + dice.next(), 0.3 + dice.next() * 0.7, 0.4 + dice.next() * 1.2), look: pick(), at: [(dice.next() - 0.5) * 1.6, (dice.next() - 0.5) * 0.9, 0.9 + dice.next() * 0.5] });
  for (let i = 0; i < 3; i++) pieces.push({ mesh: blob(0.32 + dice.next() * 0.2, 0.32, 0.5 + dice.next() * 0.4, 18, 12), look: pick(), at: [(dice.next() - 0.5) * 1.8, (dice.next() - 0.5) * 1, 1.2] });
  for (let i = 0; i < 6; i++) pieces.push({ mesh: tube(0.03, 0.8 + dice.next() * 1.4, 10), look: pick(), at: [(dice.next() - 0.5) * 0.8, (dice.next() - 0.5) * 1.4, 0.5 + dice.next() * 1.4], ...(i % 2 ? { turn: UPRIGHT } : {}) });
  return model(name, pieces);
}

/** A ship's deck a town could land on: its top is z = `DECK.top` over the water. */
export const DECK = { length: 300, beam: 70, top: 18 } as const;
function deck(): ModelData {
  const { length, beam, top } = DECK;
  const pieces: Piece[] = [
    { mesh: box(length, beam, 3), look: 'deck-plate', at: [0, 0, top - 1.5] },
    { mesh: box(length * 0.94, 38, top + 6), look: 'skin-grey', at: [0, 0, (top - 12) / 2] },
  ];
  for (let i = 0; i < 9; i++) pieces.push({ mesh: box(26 - i * 2.2, 9 - i * 0.6, 3), look: i % 3 ? 'skin-grey' : 'skin-grey-b', at: [20 - i, 29, top + 1.5 + i * 3] });
  for (let i = 0; i < 40; i++) pieces.push({ mesh: tube(0.05, 1.2, 6), look: 'galvanised', turn: UPRIGHT, at: [-145 + (i % 20) * 15, i < 20 ? -34.6 : 34.6, top + 0.6] });
  for (let i = 0; i < 24; i++) pieces.push({ mesh: hoop(1.1, 0.1, 20), look: 'galvanised', turn: UPRIGHT, at: [18 + (i % 3) * 3, 29, top + 28 + i * 0.5] });
  return model('deck', pieces);
}

function parked(): ModelData {
  return model('parked', [
    { mesh: blob(8.5, 1, 1.15, 48, 32), look: 'skin-grey', at: [0, 0, 2.4] },
    { mesh: blob(1.6, 6.4, 0.16, 30, 10), look: 'skin-grey-b', at: [-1, 0, 2.3] },
    { mesh: blob(1, 3, 0.1, 24, 10), look: 'skin-grey-b', at: [-7, 0, 2.6] },
    { mesh: blob(1.3, 0.1, 1.8, 24, 10), look: 'skin-grey-b', at: [-6.4, 0, 4] },
    { mesh: blob(1.5, 0.55, 0.6, 20, 12), look: 'glass', at: [4, 0, 3.4] },
    ...[[5, 0], [-1.4, 1.5], [-1.4, -1.5]].map(([x, y]): Piece => ({ mesh: hoop(0.32, 0.12, 20), look: 'rubber', turn: quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2), at: [x!, y!, 0.44] })),
    ...[[5, 0], [-1.4, 1.5], [-1.4, -1.5]].map(([x, y]): Piece => ({ mesh: box(0.12, 0.12, 1.6), look: 'steel-brushed', at: [x!, y!, 1.2] })),
  ]);
}

/** The pieces of a person: what hangs from a joint hangs down from its origin. */
export const LIMB = { thigh: 0.45, shin: 0.42, upperArm: 0.3, forearm: 0.27 } as const;
const PERSON = {
  hips: [{ mesh: blob(0.17, 0.2, 0.15), look: 'blanket' }],
  chest: [{ mesh: blob(0.19, 0.25, 0.3), look: 'blanket' }, { mesh: hoop(0.16, 0.03, 20), look: 'alu-machined', turn: UPRIGHT, at: [0, 0, 0.25] }],
  head: [{ mesh: blob(0.17, 0.16, 0.18, 18, 12), look: 'skin-white' }, { mesh: blob(0.12, 0.13, 0.11, 16, 10), look: 'glass', at: [0.07, 0, 0.01] }],
  pack: [{ mesh: box(0.22, 0.44, 0.62), look: 'skin-white-b' }, { mesh: box(0.1, 0.3, 0.2), look: 'anodised', at: [-0.12, 0, 0.1] }],
  upperArm: [{ mesh: blob(0.085, 0.085, 0.19), look: 'blanket', at: [0, 0, -LIMB.upperArm / 2] }],
  forearm: [{ mesh: blob(0.075, 0.075, 0.17), look: 'blanket', at: [0, 0, -LIMB.forearm / 2] }],
  hand: [{ mesh: blob(0.05, 0.04, 0.09), look: 'boot', at: [0, 0, -0.07] }],
  thigh: [{ mesh: blob(0.11, 0.11, 0.27), look: 'blanket', at: [0, 0, -LIMB.thigh / 2] }],
  shin: [{ mesh: blob(0.09, 0.09, 0.25), look: 'blanket', at: [0, 0, -LIMB.shin / 2] }],
  boot: [{ mesh: blob(0.17, 0.08, 0.08), look: 'boot', at: [0.05, 0, -0.03] }],
} satisfies Record<string, Piece[]>;
export type PersonPiece = keyof typeof PERSON;

export const MODULES = 12;
export const STANDS = 26;

/** Every shape by the name the pictures place it by. */
export function standInModels(): ModelData[] {
  const dice = new Prng(7);
  return [
    ...Array.from({ length: MODULES }, (_, i) => moduleOf(`module-${i}`, dice)),
    model('tunnel', [{ mesh: tube(1.25, 1.4, 40, 6), look: 'blanket-silver', at: [0, 0, MODULE.axis] }, { mesh: tube(1.2, 1.4, 40, 6, -1), look: 'blanket', at: [0, 0, MODULE.axis] }, { mesh: box(1.4, 1.2, 0.05), look: 'deck-plate', at: [0, 0, MODULE.floor] }]),
    ...Array.from({ length: STANDS }, (_, i) => standOf(`stand-${i}`, dice)),
    deck(),
    parked(),
    ...Object.entries(PERSON).map(([name, pieces]) => model(name, pieces)),
  ];
}
