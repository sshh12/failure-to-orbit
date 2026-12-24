/**
 * THE SOLID SHAPE OF ONE DEFINITION, made once and shared by every island of the process and by the page: its convex pieces and
 * smooth patches by joint, each joint's under its own small tree of boxes, so a lift that moves makes nothing anew.
 */
import type { PartDef, SurfaceLibrary } from '@/core/contracts/defs';
import type { DriveDef, FormDef, SolidDef, When } from '@/core/contracts/form';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { BOX, HULL, newPiece, ROUND, type Piece } from '../vessel/collide/convex';
import { partPieces, PIECE_MARGIN } from '../vessel/collide/shapes';
import type { PartRuntime } from '../vessel/types';
import { insidePiece } from './cast';
import { NO_ZONE, type BoxTree, type Patch, type SupportGroup, type SupportSet } from './types';

// ----------------------------------------------------------------------------------------------- trees of boxes

/** A tree over `count` boxes; `box(i, out)` writes the six numbers of one. The same boxes make the same tree everywhere. */
export function boxTree(count: number, box: (i: number, out: Float64Array) => void): BoxTree {
  if (count === 0) return { bounds: new Float64Array(0), child: new Int32Array(0) };
  const own = new Float64Array(6 * count);
  for (let i = 0; i < count; i++) box(i, own.subarray(6 * i, 6 * i + 6));
  const tree: BoxTree = { bounds: new Float64Array(6 * (2 * count - 1)), child: new Int32Array(2 * (2 * count - 1)) };
  const middle = (i: number, k: number): number => own[6 * i + k]! + own[6 * i + k + 3]!;
  let next = 0;
  const build = (ids: number[]): number => {
    const node = next++;
    let axis = 0;
    let widest = -1;
    for (let k = 0; k < 3; k++) {
      let lo = Infinity;
      let hi = -Infinity;
      let from = Infinity;
      let to = -Infinity;
      for (const i of ids) {
        lo = Math.min(lo, own[6 * i + k]!);
        hi = Math.max(hi, own[6 * i + k + 3]!);
        from = Math.min(from, middle(i, k));
        to = Math.max(to, middle(i, k));
      }
      tree.bounds[6 * node + k] = lo;
      tree.bounds[6 * node + k + 3] = hi;
      if (to - from > widest) {
        widest = to - from;
        axis = k;
      }
    }
    if (ids.length === 1) {
      tree.child[2 * node] = -1 - ids[0]!;
      tree.child[2 * node + 1] = -1;
      return node;
    }
    const sorted = ids.slice().sort((a, b) => middle(a, axis) - middle(b, axis) || a - b);
    const half = sorted.length >> 1;
    tree.child[2 * node] = build(sorted.slice(0, half));
    tree.child[2 * node + 1] = build(sorted.slice(half));
    return node;
  };
  build(Array.from({ length: count }, (_, i) => i));
  return tree;
}

const stack = new Int32Array(128);

/** The items whose boxes meet the box (x, y, z) +- (hx, hy, hz), ascending, into `out`; how many. */
export function treeOverlap(tree: BoxTree, x: number, y: number, z: number, hx: number, hy: number, hz: number, out: number[]): number {
  const { bounds: b, child } = tree;
  if (child.length === 0) return 0;
  let n = 0;
  let top = 1;
  stack[0] = 0;
  while (top > 0) {
    const node = stack[--top]!;
    const o = 6 * node;
    if (b[o]! > x + hx || b[o + 3]! < x - hx || b[o + 1]! > y + hy || b[o + 4]! < y - hy || b[o + 2]! > z + hz || b[o + 5]! < z - hz) continue;
    const l = child[2 * node]!;
    if (l >= 0) {
      stack[top++] = child[2 * node + 1]!;
      stack[top++] = l;
      continue;
    }
    let j = n++;
    for (; j > 0 && out[j - 1]! > -1 - l; j--) out[j] = out[j - 1]!;
    out[j] = -1 - l;
  }
  return n;
}

/** The box about a piece in the axes it is given in: least x, y, z, greatest x, y, z. */
export function pieceBox(p: Piece, out: Float64Array): void {
  const m = p.margin;
  if (p.kind === HULL) {
    out.fill(Infinity, 0, 3);
    out.fill(-Infinity, 3, 6);
    const pts = p.pts!;
    for (let k = 0; k < pts.length; k++) {
      const a = k % 3;
      if (pts[k]! - m < out[a]!) out[a] = pts[k]! - m;
      if (pts[k]! + m > out[a + 3]!) out[a + 3] = pts[k]! + m;
    }
    return;
  }
  for (let k = 0; k < 3; k++) {
    const c = k === 0 ? p.cx : k === 1 ? p.cy : p.cz;
    const a = Math.abs(k === 0 ? p.ax : k === 1 ? p.ay : p.az);
    let e = a * p.hh + m;
    if (p.kind === BOX) e += Math.abs(k === 0 ? p.ux : k === 1 ? p.uy : p.uz) * p.hu + Math.abs(k === 0 ? p.wx : k === 1 ? p.wy : p.wz) * p.hw;
    else if (p.kind === ROUND) e += Math.sqrt(Math.max(0, 1 - a * a)) * Math.max(p.r0, p.r1);
    out[k] = c - e;
    out[k + 3] = c + e;
  }
}

// ------------------------------------------------------------------------------------------------------- hulls

/** The faces of the convex hull of a few points (x y z each): outward normal and offset, 4 numbers a face. */
export function hullFaces(pts: ArrayLike<number>): Float64Array {
  const n = pts.length / 3;
  let size = 0;
  for (let k = 3; k < pts.length; k++) size = Math.max(size, Math.abs(pts[k]! - pts[k % 3]!));
  const thick = 1e-6 * Math.max(size, 1e-3);
  const faces: number[] = [];
  const at = (i: number): Vec3 => ({ x: pts[3 * i]!, y: pts[3 * i + 1]!, z: pts[3 * i + 2]! });
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const c = v3.cross(v3.sub(at(j), at(i)), v3.sub(at(k), at(i)));
        const l = v3.len(c);
        if (l < 1e-6 * size * size) continue;
        const f = v3.scale(c, 1 / l);
        const d = v3.dot(f, at(i));
        let below = true;
        let above = true;
        for (let q = 0; q < n && (below || above); q++) {
          const s = v3.dot(f, at(q)) - d;
          if (s > thick) below = false;
          if (s < -thick) above = false;
        }
        if (below === above) continue;
        const s = below ? 1 : -1;
        let known = false;
        for (let q = 0; q < faces.length && !known; q += 4) known = s * (f.x * faces[q]! + f.y * faces[q + 1]! + f.z * faces[q + 2]!) > 1 - 1e-9;
        if (!known) faces.push(s * f.x, s * f.y, s * f.z, s * d);
      }
    }
  }
  return Float64Array.from(faces);
}

/** The corners of what is left when every face is moved inward by `m`, x y z each; empty when nothing is. */
function movedCorners(faces: Float64Array, size: number, m: number): number[] {
  const out: number[] = [];
  const n = faces.length;
  for (let i = 0; i < n; i += 4) {
    const a = v3.new(faces[i]!, faces[i + 1]!, faces[i + 2]!);
    for (let j = i + 4; j < n; j += 4) {
      const b = v3.new(faces[j]!, faces[j + 1]!, faces[j + 2]!);
      const ab = v3.cross(a, b);
      for (let k = j + 4; k < n; k += 4) {
        const c = v3.new(faces[k]!, faces[k + 1]!, faces[k + 2]!);
        const det = v3.dot(ab, c);
        if (Math.abs(det) < 1e-10) continue;
        // Where the three planes meet.
        const sum = v3.addScaled(v3.addScaled(v3.scale(v3.cross(b, c), faces[i + 3]! - m), v3.cross(c, a), faces[j + 3]! - m), ab, faces[k + 3]! - m);
        const p = v3.scale(sum, 1 / det);
        let there = true;
        for (let q = 0; there && q < n; q += 4) there = faces[q]! * p.x + faces[q + 1]! * p.y + faces[q + 2]! * p.z - faces[q + 3]! + m <= 1e-7 * size;
        for (let q = 0; there && q < out.length; q += 3) there = Math.hypot(p.x - out[q]!, p.y - out[q + 1]!, p.z - out[q + 2]!) > 1e-5 * size;
        if (there) out.push(p.x, p.y, p.z);
      }
    }
  }
  return out;
}

/**
 * A convex solid of a form given by its corners: its faces stand where they are drawn, only its edges are rounded (and a face
 * narrower than that rounding with them).
 */
function hullPiece(points: readonly Vec3[]): Piece {
  const p = newPiece();
  p.kind = HULL;
  const flat = points.flatMap((q) => [q.x, q.y, q.z]);
  const faces = hullFaces(flat);
  const c = v3.scale(points.reduce(v3.add, v3.zero()), 1 / points.length);
  let size = 0;
  for (const q of points) size = Math.max(size, v3.dist(q, c));
  // Thickness between each face and the corner farthest under it.
  let thin = Infinity;
  for (let k = 0; k < faces.length; k += 4) {
    let depth = 0;
    for (const q of points) depth = Math.max(depth, faces[k + 3]! - (faces[k]! * q.x + faces[k + 1]! * q.y + faces[k + 2]! * q.z));
    thin = Math.min(thin, depth);
  }
  if (!(thin > 0 && thin < Infinity)) throw new Error('a solid given by its corners has no volume');
  let m = Math.min(PIECE_MARGIN, 0.25 * thin);
  let core = movedCorners(faces, size, m);
  // A thin sliver of a solid may have no room for that much rounding.
  for (; hullFaces(core).length < 16; core = movedCorners(faces, size, m)) m /= 2;
  p.cx = c.x;
  p.cy = c.y;
  p.cz = c.z;
  p.pts = Float64Array.from(core);
  p.normals = Float64Array.from({ length: (faces.length / 4) * 3 }, (_, k) => faces[4 * Math.floor(k / 3) + (k % 3)]!);
  p.margin = m;
  p.thin = thin;
  p.bound = 0;
  for (let k = 0; k < core.length; k += 3) p.bound = Math.max(p.bound, Math.hypot(core[k]! - c.x, core[k + 1]! - c.y, core[k + 2]! - c.z) + m);
  return p;
}

// ------------------------------------------------------------------------------------------------------ groups

/** The number a surface has in a step: its place in data/defs/surfaces.json. */
export function surfaceIndex(library: SurfaceLibrary, id: string): number {
  let index = surfaceNumbers.get(library);
  if (index === undefined) surfaceNumbers.set(library, (index = new Map(Object.keys(library.classes).map((k, i) => [k, i]))));
  const i = index.get(id);
  if (i === undefined) throw new Error(`no surface "${id}" in data/defs/surfaces.json`);
  return i;
}
const surfaceNumbers = new WeakMap<SurfaceLibrary, Map<string, number>>();

/** One piece of a group, before it has a number. */
interface Solid {
  piece: Piece;
  surface: number;
  zone: number;
  hullOnly: boolean;
}

function group(joint: number, solids: readonly Solid[], patches: Patch[]): SupportGroup {
  const pieces = solids.map((s) => s.piece);
  return {
    joint,
    pieces,
    surface: Uint16Array.from(solids, (s) => s.surface),
    zone: Uint8Array.from(solids, (s) => s.zone),
    hullOnly: Uint8Array.from(solids, (s) => (s.hullOnly ? 1 : 0)),
    faces: pieces.map((p) => (p.kind === HULL ? hullFaces(p.pts!) : null)),
    tree: boxTree(pieces.length, (i, out) => pieceBox(pieces[i]!, out)),
    patches,
  };
}

function setOf(groups: SupportGroup[]): SupportSet {
  let radius = 0;
  for (const g of groups) {
    for (const p of g.pieces) radius = Math.max(radius, Math.hypot(p.cx, p.cy, p.cz) + p.bound);
    for (const { corners: c } of g.patches) for (let k = 0; k < c.length; k += 3) radius = Math.max(radius, Math.hypot(c[k]!, c[k + 1]!, c[k + 2]!));
  }
  return { groups, radius };
}

const upright = { bounds: { radius: 0, yMin: 0, yMax: 0 }, modules: [] };

/** A solid of a form as the collision solver has its kind of shape. */
function pieceOf(s: SolidDef): Piece {
  if (s.kind === 'hull') return hullPiece(s.points.map(v3.fromTuple));
  // (A cylinder stands on its middle, as a box does.)
  const shape =
    s.kind === 'box'
      ? { kind: 'box' as const, centre: [0, 0, 0] as [number, number, number], size: s.size, ...(s.rotDeg ? { rotationDeg: s.rotDeg } : {}) }
      : { kind: 'cylinder' as const, radius: s.radius, yMin: -s.height / 2, yMax: s.height / 2 };
  const rot = s.kind === 'box' ? quat.identity() : quat.fromTo(v3.unitY(), v3.normalize(v3.fromTuple(s.axis)));
  const out: Piece[] = [];
  partPieces({ def: { ...upright, collision: [shape] }, modules: [], panel: null, pos: v3.fromTuple(s.at), rot } as unknown as PartRuntime, 0, out);
  return out[0]!;
}

/** A patch from its corners. It faces away from the solids it lies on, whichever way round it was drawn. */
function patchOf(d: DriveDef, surface: number, solids: readonly Solid[]): Patch {
  const pts = d.outline.map(v3.fromTuple);
  const c = v3.scale(pts.reduce(v3.add, v3.zero()), 1 / pts.length);
  let sum = v3.zero();
  for (let k = 0; k < pts.length; k++) sum = v3.add(sum, v3.cross(v3.sub(pts[k]!, c), v3.sub(pts[(k + 1) % pts.length]!, c)));
  let n = v3.normalize(sum);
  const filled = (side: number): boolean => {
    const at = v3.addScaled(c, n, side * PROBE_DEPTH);
    return solids.some((s) => insidePiece(s.piece, at.x, at.y, at.z));
  };
  const over = filled(1);
  const flip = over !== filled(-1) ? over : n.z < -1e-3;
  if (flip) n = v3.neg(n);
  const edges = new Float64Array(4 * pts.length);
  for (let k = 0; k < pts.length; k++) {
    const a = pts[k]!;
    let e = v3.normalize(v3.cross(n, v3.sub(pts[(k + 1) % pts.length]!, a)));
    if (v3.dot(e, v3.sub(c, a)) < 0) e = v3.neg(e);
    edges.set([e.x, e.y, e.z, v3.dot(e, a)], 4 * k);
  }
  return { id: d.id, n, d: v3.dot(n, c), edges, corners: Float64Array.from(d.outline.flat()), surface };
}
/** A solid under a patch is looked for this far from its plane, m: more than the two may differ. */
const PROBE_DEPTH = 0.03;

// -------------------------------------------------------------------------------------------- sets of definitions

/** Channel values of a part by name (`PartChannels`, or the form's `rest`). */
export type Published = (channel: string) => number | undefined;

const forms = new WeakMap<FormDef, Map<string, SupportSet>>();

/**
 * The set of a part that has a form, as far as it is there now: a folded wall or a dome not yet blown up is left out (`When`).
 * A part whose folding pieces stand the same way gets the same object.
 */
export function setOfForm(def: Pick<PartDef, 'zones'> & { form: FormDef }, surfaces: SurfaceLibrary, published: Published = () => undefined): SupportSet {
  const { form } = def;
  const there = (w: When | undefined): boolean => w === undefined || Object.entries(w).every(([ch, end]) => (published(ch) ?? form.rest[ch] ?? 0) === end);
  const solids = form.solids.map((s) => there(s.when));
  const drive = form.drive.map((s) => there(s.when));
  const key = [...solids, ...drive].map((x) => (x ? 1 : 0)).join('');
  let byKey = forms.get(form);
  if (byKey === undefined) forms.set(form, (byKey = new Map()));
  const have = byKey.get(key);
  if (have !== undefined) return have;

  const jointOf = (on: string | undefined, what: string): number => {
    if (on === undefined || on === '') return 0;
    const j = form.joints.findIndex((x) => x.id === on);
    if (j < 0) throw new Error(`${form.id}: ${what} is on "${on}", which is no joint of it`);
    return j + 1;
  };
  const groups: SupportGroup[] = [];
  for (let joint = 0; joint <= form.joints.length; joint++) {
    const mine: Solid[] = [];
    form.solids.forEach((s, i) => {
      if (!solids[i] || jointOf(s.on, 'a solid') !== joint) return;
      const zone = def.zones?.findIndex((z) => z.id === (s.zone ?? '')) ?? -1;
      mine.push({ piece: pieceOf(s), surface: surfaceIndex(surfaces, s.surface), zone: zone < 0 ? NO_ZONE : zone, hullOnly: s.hullOnly === true });
    });
    const patches = form.drive.filter((d, i) => drive[i] && jointOf(d.on, `the patch "${d.id}"`) === joint).map((d) => patchOf(d, surfaceIndex(surfaces, d.surface), mine));
    if (mine.length > 0 || patches.length > 0) groups.push(group(joint, mine, patches));
  }
  const set = setOf(groups);
  byKey.set(key, set);
  return set;
}

const plain = new WeakMap<PartDef, Map<string, SupportSet>>();

/** The set of a part without a form, from the pieces it collides with, all of one surface; its legs as they stand now. */
export function setOfPart(p: PartRuntime, surface: number): SupportSet {
  const legs = p.modules.map((m) => (m.type === 'legs' ? m.deploy : '')).join();
  const key = `${surface} ${p.panel ? `${p.panel.index}/${p.panel.count}` : ''} ${legs}`;
  let byKey = plain.get(p.def);
  if (byKey === undefined) plain.set(p.def, (byKey = new Map()));
  let set = byKey.get(key);
  if (set === undefined) {
    const pieces: Piece[] = [];
    partPieces({ ...p, pos: v3.zero(), rot: quat.identity() }, 0, pieces);
    set = setOf([group(0, pieces.map((piece) => ({ piece, surface, zone: NO_ZONE, hullOnly: false })), [])]);
    // Legs on their way pass through many angles; only where they come to rest is worth keeping.
    if (p.modules.every((m) => m.type !== 'legs' || m.deploy === 0 || m.deploy === 1)) byKey.set(key, set);
  }
  return set;
}

/** Rotation matrix of a quaternion, row-major. */
export function matrixOf(q: Quat, out: Float64Array): Float64Array {
  const { x, y, z, w } = q;
  out[0] = 1 - 2 * (y * y + z * z);
  out[1] = 2 * (x * y - z * w);
  out[2] = 2 * (x * z + y * w);
  out[3] = 2 * (x * y + z * w);
  out[4] = 1 - 2 * (x * x + z * z);
  out[5] = 2 * (y * z - x * w);
  out[6] = 2 * (x * z - y * w);
  out[7] = 2 * (y * z + x * w);
  out[8] = 1 - 2 * (x * x + y * y);
  return out;
}
