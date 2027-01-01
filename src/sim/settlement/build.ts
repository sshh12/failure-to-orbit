/**
 * WHAT A SETTLEMENT IS TO THE TOUCH, MADE FROM ITS DOCUMENT: the solid body islands and pages stand on, the graph that rooms, power and
 * pipes are read from, and the ports its modules can be joined at. Whatever is made belongs to the object it was made from: a
 * module that a change did not name is not made again.
 */
import type { CraftId, PartKey } from '@/core/contracts/ids';
import type { CraftDoc, LinkDoc, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { DockingPortModuleDef } from '@/core/contracts/modules';
import type { Pose } from '@/core/contracts/frames';
import { hashText } from '@/core/defs/hash';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, RAD } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { Assembly } from '../assembly/types';
import type { BoxTree, SupportSet } from '../support/types';
import { linkRoll } from '../vessel/assemble';
import { newClosest, newPiece, pieceDistance, transformPiece, type Piece } from '../vessel/collide/convex';
import { partDir, partPoint } from '../vessel/geometry';
import { partMass } from '../vessel/massProps';
import type { CraftRuntime, PartRuntime } from '../vessel/types';
import type { SettlementBody } from './types';

/** A craft as its document says it is. */
export interface BuiltCraft {
  /** Placed in the axes of the craft's root part, whether that part still stands or not; parents before children. */
  parts: PartRuntime[];
  craft: CraftRuntime;
}

/**
 * How documents become parts and parts become solids, over one library of definitions. A process holds one: what is made with it is
 * kept with it.
 */
export interface Makers {
  craft(doc: CraftDoc): BuiltCraft;
  /** The solid shape of a part as it stands now. */
  solid(part: PartRuntime): SupportSet;
  /** Where the group `joint` of that shape is in the part now; 0 is the part itself. */
  joint(part: PartRuntime, joint: number): Pose;
  /** A shape of convex solids, each given by its corners. */
  hulls(solids: readonly (readonly Vec3Tuple[])[], surface: number): SupportSet;
  tree(count: number, box: (i: number, out: Float64Array) => void): BoxTree;
}

/** A port across from which another can stand, in the axes of its module, or of whatever frame it was put in (`portAt`). */
export interface PortFace {
  key: PartKey;
  at: Vec3;
  out: Vec3;
  /** A port with an upright: it is joined upright. */
  up: Vec3 | null;
  /** Diameter of its ring, m. */
  size: number;
  cls: string;
  mates: readonly string[];
  /** The tunnel it can run out. */
  flex: DockingPortModuleDef['flex'];
}

/** A module made ready: everything in its own axes, those of its craft's root part. */
export interface Standing {
  module: SettlementModule;
  parts: readonly PartRuntime[];
  craft: CraftRuntime;
  sets: SettlementBody['modules'][number]['sets'];
  /** Every solid, each in the axes of the module. */
  pieces: readonly Piece[];
  /** Least x, y, z and greatest x, y, z of its solids. */
  box: Float64Array;
  ports: readonly PortFace[];
  mass: number;
}

const kept = new WeakMap<Makers, { modules: WeakMap<SettlementModule, Standing>; docs: WeakMap<SettlementDoc, SettlementBody>; tubes: WeakMap<LinkDoc, Tube> }>();
interface Tube {
  a: SettlementModule;
  b: SettlementModule;
  set: SupportSet;
}

function keptBy(make: Makers): NonNullable<ReturnType<(typeof kept)['get']>> {
  let k = kept.get(make);
  if (k === undefined) kept.set(make, (k = { modules: new WeakMap(), docs: new WeakMap(), tubes: new WeakMap() }));
  return k;
}

// --------------------------------------------------------------------------------------------------------- modules

export function standing(module: SettlementModule, make: Makers): Standing {
  const { modules } = keptBy(make);
  let s = modules.get(module);
  if (s === undefined) modules.set(module, (s = ready(module, make)));
  return s;
}

function ready(module: SettlementModule, make: Makers): Standing {
  const { parts, craft } = make.craft(module);
  const pieces: Piece[] = [];
  const box = emptyBox();
  let mass = 0;
  const sets = parts.map((part) => {
    mass += partMass(part);
    const set = make.solid(part);
    for (const g of set.groups) {
      if (g.pieces.length === 0) continue;
      const own = make.joint(part, g.joint);
      const q = quat.mul(part.rot, own.q);
      const p = v3.add(part.pos, quat.rotate(part.rot, own.p));
      const R = mat3.fromQuat(q);
      for (const piece of g.pieces) pieces.push(transformPiece(piece, R, p.x, p.y, p.z, newPiece()));
      addBox(g.tree.bounds, R, p, box);
    }
    return { part: part.instanceId, of: part, set, p: part.pos, q: part.rot };
  });
  return { module, parts, craft, sets, pieces, box, ports: portsOf(parts, module.craft), mass };
}

/** Least corner, then greatest; of nothing yet. */
export const emptyBox = (): Float64Array => Float64Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);

/** Widen `out` by a box (least and greatest corner) turned by R and moved to p. */
export function addBox(b: ArrayLike<number>, R: ArrayLike<number>, p: Vec3, out: Float64Array): void {
  for (let k = 0; k < 3; k++) {
    let c = k === 0 ? p.x : k === 1 ? p.y : p.z;
    let h = 0;
    for (let j = 0; j < 3; j++) {
      c += (R[3 * k + j]! * (b[j]! + b[j + 3]!)) / 2;
      h += (Math.abs(R[3 * k + j]!) * (b[j + 3]! - b[j]!)) / 2;
    }
    out[k] = Math.min(out[k]!, c - h);
    out[k + 3] = Math.max(out[k + 3]!, c + h);
  }
}

// ----------------------------------------------------------------------------------------------------------- ports

/** The ports of a craft's parts. A port is a part of its own, so its name is the part's. */
export function portsOf(parts: readonly PartRuntime[], craft: CraftId): PortFace[] {
  const out: PortFace[] = [];
  for (const part of parts) {
    const port = part.def.modules.find((m): m is DockingPortModuleDef => m.type === 'dockingPort');
    const node = port && part.def.attachNodes.find((n) => n.id === port.node);
    if (port === undefined || node === undefined) continue;
    const socket = part.def.form?.sockets.find((s) => s.id === port.node);
    out.push({
      key: { craft, part: part.instanceId },
      at: partPoint(part, node.pos),
      out: v3.normalize(partDir(part, node.dir)),
      up: socket?.up ? v3.normalize(partDir(part, socket.up)) : null,
      size: node.size,
      cls: socket?.cls ?? port.portType,
      mates: socket?.mates ?? [],
      flex: port.flex,
    });
  }
  return out;
}

/** A port in the axes its module stands in. */
export const portAt = (f: PortFace, p: Vec3, q: Quat): PortFace => ({ ...f, at: v3.add(p, quat.rotate(q, f.at)), out: quat.rotate(q, f.out), up: f.up && quat.rotate(q, f.up) });

/** Of one class, or one names the other's. */
export const portsMate = (a: PortFace, b: PortFace): boolean => a.cls === b.cls || a.mates.includes(b.cls) || b.mates.includes(a.cls);

/** How two ports stand to each other, in one frame: m face to face along the way out of `a`, m aside of it, and degrees. */
export interface Facing {
  distance: number;
  gap: number;
  aside: number;
  askewDeg: number;
  /** Between their uprights; 0 when one of them has none. */
  leanDeg: number;
}
export function facing(a: PortFace, b: PortFace): Facing {
  const d = v3.sub(b.at, a.at);
  const gap = v3.dot(d, a.out);
  return {
    distance: v3.len(d),
    gap,
    aside: v3.len(v3.addScaled(d, a.out, -gap)),
    askewDeg: degreesBetween(v3.neg(a.out), b.out),
    leanDeg: a.up !== null && b.up !== null ? degreesBetween(a.up, b.up) : 0,
  };
}
const degreesBetween = (a: Vec3, b: Vec3): number => Math.acos(clamp(v3.dot(a, b), -1, 1)) * RAD;

/** The roll a joint of these two ports is written down with, as a dock's is. */
export function rollBetween(a: Standing, partA: string, b: Standing, partB: string): number {
  const at = (s: Standing, id: string): PartRuntime => {
    const part = s.parts.find((x) => x.instanceId === id)!;
    return { ...part, rot: quat.mul(quat.fromTuple(s.module.q), part.rot) };
  };
  const pa = at(a, partA);
  const out = a.ports.find((f) => f.key.part === partA)!.out;
  return linkRoll(pa, at(b, partB), quat.rotate(quat.fromTuple(a.module.q), out));
}

// --------------------------------------------------------------------------------------------------------- tunnels

/** Its walls are this thick, m. */
const WALL = 0.1;

/** What a person walks through at a port: half the width, and the sill and the lintel over the port's axis. */
function doorway(part: PartRuntime, face: PortFace): { half: number; sill: number; lintel: number } {
  const door = part.def.form?.doors[0];
  // (A round port without a door: the square that lies in its ring.)
  const round = 0.35 * face.size;
  if (door === undefined || face.up === null) return { half: round, sill: -round, lintel: round };
  const sill = v3.dot(v3.sub(partPoint(part, door.at), face.at), face.up);
  return { half: door.width / 2, sill, lintel: sill + door.height };
}

/** The four corners of a doorway at its face, seen from inside: sill left and right, lintel right and left. `mirror`: from outside. */
function corners(face: PortFace, d: { half: number; sill: number; lintel: number }, up: Vec3, mirror: boolean, grow: number): Vec3[] {
  const right = v3.scale(v3.normalize(v3.cross(face.out, up)), mirror ? -1 : 1);
  const at = (x: number, z: number): Vec3 => v3.addScaled(v3.addScaled(face.at, right, x), up, z);
  const h = d.half + grow;
  return [at(-h, d.sill - grow), at(h, d.sill - grow), at(h, d.lintel + grow), at(-h, d.lintel + grow)];
}

/** The two doorways a tunnel runs between: four corners each, those `grow` farther out, and the port it runs out of; in the axes of the module it runs out of. */
function tunnelEnds(a: Standing, b: Standing, link: LinkDoc): { part: PartRuntime; ring(end: 0 | 1, grow: number): Vec3[] } | null {
  const fa = a.ports.find((f) => f.key.part === link.a.part);
  const fb = b.ports.find((f) => f.key.part === link.b.part);
  if (fa === undefined || fb === undefined) return null;
  const pa = a.parts.find((p) => p.instanceId === link.a.part)!;
  const pb = b.parts.find((p) => p.instanceId === link.b.part)!;
  // Everything in the axes of `a`: small numbers.
  const turn = quat.conj(quat.fromTuple(a.module.q));
  const p = quat.rotate(turn, v3.sub(v3.fromTuple(b.module.p), v3.fromTuple(a.module.p)));
  const far = portAt(fb, p, quat.mul(turn, quat.fromTuple(b.module.q)));
  const up = fa.up ?? v3.anyOrthogonal(fa.out);
  const upB = far.up ?? v3.normalize(v3.reject(up, far.out));
  return { part: pa, ring: (end, grow) => (end === 0 ? corners(fa, doorway(pa, fa), up, false, grow) : corners(far, doorway(pb, fb), upB, true, grow)) };
}

/** What there is to see of a tunnel: the corners of its near and of its far doorway, sill left and right, lintel right and left as one looks out of the near one. */
export const tunnelRings = (a: Standing, b: Standing, link: LinkDoc): [Vec3[], Vec3[]] | null => {
  const ends = tunnelEnds(a, b, link);
  return ends && [ends.ring(0, 0), ends.ring(1, 0)];
};

/** Floor, walls and roof of a tunnel from door to door, straight, its ends turned to each face; in the axes of the port it runs out of. */
function tunnelWalls(a: Standing, b: Standing, link: LinkDoc): { part: PartRuntime; walls: Vec3Tuple[][] } | null {
  const between = tunnelEnds(a, b, link);
  if (between === null) return null;
  const { part: pa, ring } = between;
  const near = [ring(0, 0), ring(0, WALL)];
  const ends = [ring(1, 0), ring(1, WALL)];
  const own = (x: Vec3): Vec3Tuple => v3.toTuple(quat.rotateInv(pa.rot, v3.sub(x, pa.pos)));
  const walls = [0, 1, 2, 3].map((i) => [near, ends].flatMap((e) => e.flatMap((ring) => [own(ring[i]!), own(ring[(i + 1) % 4]!)])));
  return { part: pa, walls };
}

function tube(link: LinkDoc, a: Standing, b: Standing, make: Makers): SupportSet | null {
  const { tubes } = keptBy(make);
  const had = tubes.get(link);
  if (had !== undefined && had.a === a.module && had.b === b.module) return had.set;
  const made = tunnelWalls(a, b, link);
  if (made === null) return null;
  // The floor of the tunnel is the floor of its port.
  const floor = a.sets.find((s) => s.part === link.a.part)!.set.groups[0]?.surface[0] ?? 0;
  const set = make.hulls(made.walls, floor);
  tubes.set(link, { a: a.module, b: b.module, set });
  return set;
}

/** The solids of a tunnel in the axes of the module it runs out of. */
export function tunnelPieces(link: LinkDoc, a: Standing, b: Standing, make: Makers): Piece[] {
  const set = tube(link, a, b, make);
  const part = a.parts.find((p) => p.instanceId === link.a.part);
  if (set === null || part === undefined) return [];
  const R = mat3.fromQuat(part.rot);
  return set.groups.flatMap((g) => g.pieces.map((x) => transformPiece(x, R, part.pos.x, part.pos.y, part.pos.z, newPiece())));
}

// --------------------------------------------------------------------------------------------------- the whole of it

export function bodyOf(doc: SettlementDoc, make: Makers): SettlementBody {
  const { docs } = keptBy(make);
  let body = docs.get(doc);
  if (body === undefined) docs.set(doc, (body = made(doc, make)));
  return body;
}

/** A module's solids with those of its tunnels: one list as long as each of them is the same one, for what is made from it is kept by it (fixture.ts). */
const joined = new WeakMap<Standing['sets'], Standing['sets']>();
function withTunnels(own: Standing['sets'], tunnels: Standing['sets']): Standing['sets'] {
  const had = joined.get(own);
  if (had !== undefined && had.length === own.length + tunnels.length && tunnels.every(({ set }, i) => had[own.length + i]!.set === set)) return had;
  const sets = [...own, ...tunnels];
  joined.set(own, sets);
  return sets;
}

function made(doc: SettlementDoc, make: Makers): SettlementBody {
  const all = new Map(doc.modules.map((m) => [m.craft, standing(m, make)]));
  const tunnels = new Map<CraftId, { said: string; sets: Standing['sets'] }>();
  for (const l of doc.links) {
    const a = all.get(l.a.craft);
    const b = all.get(l.b.craft);
    const set = l.join === 'flex' && a && b ? tube(l, a, b, make) : null;
    if (set === null) continue;
    const port = a!.sets.find((s) => s.part === l.a.part)!;
    const own = tunnels.get(l.a.craft) ?? { said: '', sets: [] };
    own.said += JSON.stringify([l, b!.module.p, b!.module.q]);
    own.sets.push({ part: l.a.part, of: port.of, set, p: port.p, q: port.q });
    tunnels.set(l.a.craft, own);
  }
  const modules = doc.modules.map((m) => {
    const s = all.get(m.craft)!;
    const more = tunnels.get(m.craft);
    const said = JSON.stringify([m.vehicle, m.design ?? null, m.parts]) + (more?.said ?? '');
    return { craft: m.craft, p: v3.fromTuple(m.p), q: quat.fromTuple(m.q), sets: more ? withTunnels(s.sets, more.sets) : s.sets, mass: s.mass, key: parseInt(hashText(said).slice(0, 8), 16) };
  });
  const boxes = modules.map((m) => {
    const s = all.get(m.craft)!;
    const own = Float64Array.from(s.box);
    for (const t of tunnels.get(m.craft)?.sets ?? []) for (const g of t.set.groups) addBox(g.tree.bounds, mat3.fromQuat(t.q), t.p, own);
    const out = emptyBox();
    addBox(own, mat3.fromQuat(m.q), m.p, out);
    return out;
  });
  const centre = v3.zero();
  let radius = 0;
  if (boxes.length > 0) {
    const whole = Float64Array.from(boxes[0]!);
    for (const b of boxes) for (let k = 0; k < 3; k++) [whole[k], whole[k + 3]] = [Math.min(whole[k]!, b[k]!), Math.max(whole[k + 3]!, b[k + 3]!)];
    v3.copyTo(centre, v3.new((whole[0]! + whole[3]!) / 2, (whole[1]! + whole[4]!) / 2, (whole[2]! + whole[5]!) / 2));
    for (const b of boxes) radius = Math.max(radius, Math.hypot(Math.max(centre.x - b[0]!, b[3]! - centre.x), Math.max(centre.y - b[1]!, b[4]! - centre.y), Math.max(centre.z - b[2]!, b[5]! - centre.z)));
  }
  return { modules, tree: make.tree(boxes.length, (i, out) => out.set(boxes[i]!)), centre, radius };
}

/**
 * The graph of a settlement, as a vessel has one: every part of every module in the order of the document, in the axes of the first
 * module, and its links. A link whose port is gone is no way any more and is left out.
 */
export function assemblyOf(doc: SettlementDoc, make: Makers): Assembly {
  const parts: PartRuntime[] = [];
  const crafts: CraftRuntime[] = [];
  const index = new Map<string, number>();
  const nameOf = (k: PartKey): string => JSON.stringify([k.craft, k.part]);
  const first = doc.modules[0];
  for (const m of doc.modules) {
    const s = standing(m, make);
    const turn = quat.conj(quat.fromTuple(first!.q));
    const p = quat.rotate(turn, v3.sub(v3.fromTuple(m.p), v3.fromTuple(first!.p)));
    const q = quat.mul(turn, quat.fromTuple(m.q));
    const base = parts.length;
    for (const part of s.parts) {
      index.set(nameOf({ craft: m.craft, part: part.instanceId }), parts.length);
      parts.push({ ...part, craft: crafts.length, parent: part.parent < 0 ? -1 : part.parent + base, pos: v3.add(p, quat.rotate(q, part.pos)), rot: quat.normalize(quat.mul(q, part.rot)) });
    }
    crafts.push(s.craft);
  }
  const links = doc.links.flatMap((l) => {
    const a = index.get(nameOf(l.a));
    const b = index.get(nameOf(l.b));
    return a === undefined || b === undefined ? [] : [{ a, b, roll: l.roll, join: l.join, gap: l.gap }];
  });
  return { parts, crafts, links };
}

// ------------------------------------------------------------------------------------------------------- overlaps

const moved = newPiece();
const close = newClosest();

/** The deepest that solids of `b` stand in solids of `a`, m, and which way out of `a` they lie there; 0 = they do not. Module axes of `a`; `b`'s module at (p, q) in them. */
export function overlap(a: Pick<Standing, 'pieces' | 'box'>, b: Pick<Standing, 'pieces' | 'box'>, p: Vec3, q: Quat, slack = 0): { depth: number; way: Vec3 } | null {
  const R = mat3.fromQuat(q);
  const box = emptyBox();
  addBox(b.box, R, p, box);
  for (let k = 0; k < 3; k++) if (box[k]! > a.box[k + 3]! + slack || box[k + 3]! < a.box[k]! - slack) return null;
  let deepest: { depth: number; way: Vec3 } | null = null;
  for (const y of b.pieces) {
    transformPiece(y, R, p.x, p.y, p.z, moved);
    for (const x of a.pieces) {
      if (Math.hypot(x.cx - moved.cx, x.cy - moved.cy, x.cz - moved.cz) > x.bound + moved.bound + slack) continue;
      const depth = -pieceDistance(x, moved, close);
      if (depth > -slack && (deepest === null || depth > deepest.depth)) deepest = { depth, way: v3.new(close.nx, close.ny, close.nz) };
    }
  }
  return deepest;
}

/** The place of one module in the axes of another. */
export function relative(a: SettlementModule, b: SettlementModule): Pose {
  const turn = quat.conj(quat.fromTuple(a.q));
  return { p: quat.rotate(turn, v3.sub(v3.fromTuple(b.p), v3.fromTuple(a.p))), q: quat.normalize(quat.mul(turn, quat.fromTuple(b.q))) };
}
