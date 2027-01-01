/** The shape of a thing that has a form: from the pieces of its look, or without one from what one bumps into. */
import type { FormDef, LookDef, LookPiece, SolidDef } from '../../src/core/contracts/form';
import { jointPose } from '../../src/core/form/pose';
import type { Vec3Tuple } from '../../src/core/math/vec3';
import { argsOf, PIECES, type PieceContext } from '../../src/render/vehicle/kit';
import { MeshBuilder } from '../../src/render/vehicle/geom/builder';
import { PARENT } from '../../src/render/shared/rooms';
import { HERE, libraryMaterial, shapeOf, type Numbering, type Piece, type Place } from './piece';
import { joined, partOf, turning, type Shape } from './shape';

/** What a thing without a look is drawn with. */
const BARE = 'paint-grey';
/** What one looks out through from inside. */
const GLASS = new Set(['glass-clear', 'glass-tint']);

/** A face looks into a room when what lies this far before it is in the room, m. */
const BEFORE = 0.1;
/** The inner side of a wall is this near to the room it is round, m: a drum's stands off from the boxes its room is made of. */
const BEHIND = 1.2;
/** The sides of a wall's openings belong to the room up to this far out of it, m. */
const DEEP = 0.35;
/** The cosine to the way to the room from which on a face looks along it. */
const ASLANT = 0.35;

/**
 * The room a face of a thing's outer pieces looks into, of its own or by PARENT the one behind the door it is mounted with; null: it
 * is seen from outside. A wall is round a room and outside at once, and each side of it has its own light.
 */
function lookingInto(form: FormDef): ((p: Vec3Tuple, n: Vec3Tuple, wall: boolean) => string | null) | null {
  if (form.zones.length === 0) return null;
  const doors = form.doors.flatMap((d) => {
    const lip = d.zoneA === PARENT || d.zoneB === PARENT ? form.zones.find((z) => z.id === (d.zoneA === PARENT ? d.zoneB : d.zoneA)) : undefined;
    if (!lip) return [];
    const along = dot(sub(d.at, lip.pieces[0]!.at), d.up);
    const off = sub(d.at, lip.pieces[0]!.at).map((c, a) => c - along * d.up[a]!) as Vec3Tuple;
    return [{ at: d.at, way: off.map((c) => c / Math.hypot(...off)) as Vec3Tuple }];
  });
  return (p, n, wall) => {
    const before = p.map((c, a) => c + n[a]! * BEFORE) as Vec3Tuple;
    for (const z of form.zones) {
      let [nearest, towards, inward] = [Infinity, 0, 0];
      for (const { at, size } of z.pieces) {
        const clamped = (q: Vec3Tuple): Vec3Tuple => q.map((c, a) => Math.max(at[a]! - size[a]! / 2, Math.min(at[a]! + size[a]! / 2, c)) - c) as Vec3Tuple;
        if (Math.hypot(...clamped(before)) === 0) return z.id;
        const to = clamped(p);
        const middle = sub(at, p);
        if (Math.hypot(...to) < nearest) [nearest, towards, inward] = [Math.hypot(...to), dot(to, n), dot(middle, n) / Math.hypot(...middle)];
      }
      // (A wall may be higher than the room's box: what of it is over the box looks over it.)
      if (wall && ((nearest < BEHIND && (towards > nearest * ASLANT || inward > ASLANT)) || (nearest < DEEP && towards >= -nearest * ASLANT))) return z.id;
    }
    return doors.some(({ at, way }) => dot(sub(before, at), way) > 0 && dot(n, way) > ASLANT) ? PARENT : null;
  };
}

const dot = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): Vec3Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** The triangles of a shape by what `into` says of each: its middle and the way it looks, in the axes the shape is placed in. */
function byRoom(shape: Shape, { p, q }: Place, into: (p: Vec3Tuple, n: Vec3Tuple) => string | null): Map<string | null, number[]> {
  const turn = turning(q);
  const placed = (a: ArrayLike<number>, t: number): Vec3Tuple => {
    const middle = Float64Array.from([0, 1, 2], (axis) => [0, 1, 2].reduce((sum, c) => sum + a[shape.index[t * 3 + c]! * 3 + axis]! / 3, 0));
    turn(middle.slice(), 0, middle, 0);
    return [middle[0]!, middle[1]!, middle[2]!];
  };
  const out = new Map<string | null, number[]>();
  for (let t = 0; t < shape.material.length; t++) {
    const at = placed(shape.p, t).map((c, a) => c + p[a]!) as Vec3Tuple;
    const n = placed(shape.n, t);
    const room = into(at, n.map((c) => c / (Math.hypot(...n) || 1)) as Vec3Tuple);
    const list = out.get(room);
    if (list) list.push(t);
    else out.set(room, [t]);
  }
  return out;
}

/** Pieces on one joint and in one room are one; glass is by itself: it is drawn after everything else. */
export function thingPieces(form: FormDef, look: LookDef | null, numbers: Numbering): Piece[] {
  const groups = new Map<string, { joint: string | null; zone: string | null; glass: boolean; parts: { shape: Shape; at: Place }[] }>();
  const add = (joint: string | null, zone: string | null, glass: boolean, shape: Shape, at: Place): void => {
    const key = `${joint}|${zone}|${glass}`;
    const g = groups.get(key) ?? { joint, zone, glass, parts: [] };
    g.parts.push({ shape, at });
    groups.set(key, g);
  };
  if (look && 'kit' in look.model) {
    const into = lookingInto(form);
    look.model.kit.forEach((piece, i) => {
      const shape = made(form, piece, i, numbers);
      // A pane is made with its frame, which stays when the glass does not.
      for (const glass of [false, true]) {
        const of = [...shape.material.keys()].filter((t) => GLASS.has(numbers.list[shape.material[t]!]!) === glass);
        if (of.length === 0) continue;
        const [part, at] = [partOf(shape, of), { p: piece.at, q: piece.turn }];
        if (!into || glass || piece.on !== undefined || piece.zone !== null) add(piece.on ?? null, piece.zone, glass, part, at);
        else for (const [zone, those] of byRoom(part, at, (p, n) => into(p, n, piece.piece === 'wall'))) add(null, zone, false, partOf(part, those), at);
      }
    });
  } else if (look) {
    throw new Error(`the look of "${form.id}" is not made of pieces`);
  } else {
    for (const s of form.solids) add(s.on ?? null, null, false, solidShape(s, numbers.of(BARE)), HERE);
  }
  return [...groups.values()].map(({ joint, zone, glass, parts }) => ({ joint, zone, glass, rest: [joint === null ? HERE : restOf(form, joint)], shape: joined(parts) }));
}

function restOf(form: FormDef, joint: string): Place {
  const { p, q } = jointPose(form, joint, null, { p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 } });
  return { p: [p.x, p.y, p.z], q: [q.x, q.y, q.z, q.w] };
}

/** One piece in its own axes; the second of a pair is its image at x = 0. */
function made(form: FormDef, piece: LookPiece, nth: number, numbers: Numbering): Shape {
  const where = `the look of "${form.id}", piece ${nth}`;
  const def = PIECES.get(piece.piece);
  if (!def) throw new Error(`${where}: there is no piece "${piece.piece}"`);
  const b = new MeshBuilder(0);
  // Two faces may share a material and still be two slots of paint: each triangle keeps the name the look gave its face.
  const names = new Map<string, string[]>();
  let name = '';
  const tri = b.tri.bind(b);
  b.tri = (p, q, r) => {
    tri(p, q, r);
    const list = names.get(b.material);
    if (list) list.push(name);
    else names.set(b.material, [name]);
  };
  const ctx: PieceContext = {
    level: 0,
    mirrored: piece.mirrored,
    face: (group) => {
      const id = piece.materials[group] ?? piece.materials['*'];
      if (id === undefined) throw new Error(`${where}: the look gives the face "${group}" of "${piece.piece}" no material`);
      name = id;
      b.mat(libraryMaterial(id));
    },
  };
  let args: Readonly<Record<string, unknown>> = piece.args;
  if (piece.piece === 'wall') ctx.wall = piece.args as unknown as NonNullable<PieceContext['wall']>;
  else {
    const errors: string[] = [];
    args = argsOf(def, piece.args, where, errors);
    if (errors.length > 0) throw new Error(errors.join('\n'));
  }
  def.make(args, ctx, b);
  const shape = shapeOf(b.build(), numbers, (material, i) => names.get(material)![i]!);
  return piece.mirrored ? mirrored(shape) : shape;
}

function mirrored(s: Shape): Shape {
  const flip = <T extends Float64Array | Float32Array>(a: T): T => a.map((x, i) => (i % 3 === 0 ? -x : x)) as T;
  const index = s.index.slice();
  for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2]!, index[i + 1]!];
  return { ...s, p: flip(s.p), n: flip(s.n), index };
}

// ------------------------------------------------------------------------------------------------- solids

const CYLINDER_SIDES = 24;

function solidShape(s: SolidDef, material: number): Shape {
  return hullShape(pointsOf(s), material);
}

function pointsOf(s: SolidDef): Vec3Tuple[] {
  if (s.kind === 'hull') return s.points;
  if (s.kind === 'box') {
    const [rx, ry, rz] = (s.rotDeg ?? [0, 0, 0]).map((d) => (d * Math.PI) / 360) as Vec3Tuple;
    // Rz Ry Rx, as everywhere in a form.
    const turns = [turning([0, 0, Math.sin(rz), Math.cos(rz)]), turning([0, Math.sin(ry), 0, Math.cos(ry)]), turning([Math.sin(rx), 0, 0, Math.cos(rx)])];
    return Array.from({ length: 8 }, (_, i): Vec3Tuple => {
      const p = Float64Array.from([i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5, i & 4 ? 0.5 : -0.5], (c, a) => c * s.size[a]!);
      for (let k = 2; k >= 0; k--) turns[k]!(p.slice(), 0, p, 0);
      return [p[0]! + s.at[0], p[1]! + s.at[1], p[2]! + s.at[2]];
    });
  }
  const [x, y, z] = s.axis;
  // From +Y to the axis.
  const l = Math.hypot(z, x) || 1;
  const half = Math.acos(Math.min(1, Math.max(-1, y))) / 2;
  const turn = turning(Math.hypot(z, x) < 1e-9 ? [y < 0 ? 1 : 0, 0, 0, y < 0 ? 0 : 1] : [(z / l) * Math.sin(half), 0, (-x / l) * Math.sin(half), Math.cos(half)]);
  return Array.from({ length: CYLINDER_SIDES * 2 }, (_, i): Vec3Tuple => {
    const a = ((i >> 1) / CYLINDER_SIDES) * 2 * Math.PI;
    const p = Float64Array.from([Math.cos(a) * s.radius, ((i & 1) - 0.5) * s.height, Math.sin(a) * s.radius]);
    turn(p.slice(), 0, p, 0);
    return [p[0]! + s.at[0], p[1]! + s.at[1], p[2]! + s.at[2]];
  });
}

/** The skin of a convex body given by its corners: every plane that has all of them on one side. */
function hullShape(points: readonly Vec3Tuple[], material: number): Shape {
  const size = Math.max(...points.flatMap((p) => points[0]!.map((c, a) => Math.abs(p[a]! - c))));
  const flat = size * 1e-5;
  const p: number[] = [];
  const n: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  const known = new Set<string>();
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      for (let k = j + 1; k < points.length; k++) {
        const a = points[i]!;
        const e = points[j]!.map((c, x) => c - a[x]!);
        const f = points[k]!.map((c, x) => c - a[x]!);
        let m = [e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!];
        const l = Math.hypot(...m);
        if (l < flat * size) continue;
        m = m.map((c) => c / l);
        const off = points.map((q) => q.reduce((s, c, x) => s + (c - a[x]!) * m[x]!, 0));
        const over = off.some((d) => d > flat);
        if (over && off.some((d) => d < -flat)) continue;
        if (over) m = m.map((c) => -c);
        const on = points.map((_, q) => q).filter((q) => Math.abs(off[q]!) <= flat);
        if (known.has(on.join())) continue;
        known.add(on.join());
        // Round the middle, seen from outside.
        const mid = [0, 1, 2].map((x) => on.reduce((s, q) => s + points[q]![x]!, 0) / on.length);
        const u = points[on[0]!]!.map((c, x) => c - mid[x]!);
        const lu = Math.hypot(...u);
        const U = u.map((c) => c / lu);
        const V = [m[1]! * U[2]! - m[2]! * U[1]!, m[2]! * U[0]! - m[0]! * U[2]!, m[0]! * U[1]! - m[1]! * U[0]!];
        const at = (q: number, axis: readonly number[]): number => points[q]!.reduce((s, c, x) => s + (c - mid[x]!) * axis[x]!, 0);
        const ring = on.sort((x, y) => Math.atan2(at(x, V), at(x, U)) - Math.atan2(at(y, V), at(y, U)));
        const base = p.length / 3;
        for (const q of ring) {
          p.push(...points[q]!);
          n.push(...m);
          uv.push(at(q, U), at(q, V));
        }
        for (let q = 1; q + 1 < ring.length; q++) {
          // A point in the middle of an edge has no triangle with its ends.
          const [g, h] = [ring[q]!, ring[q + 1]!].map((r) => points[r]!.map((c, x) => c - points[ring[0]!]![x]!)) as [number[], number[]];
          if (Math.hypot(g[1]! * h[2]! - g[2]! * h[1]!, g[2]! * h[0]! - g[0]! * h[2]!, g[0]! * h[1]! - g[1]! * h[0]!) > flat * Math.max(Math.hypot(...g), Math.hypot(...h))) index.push(base, base + q, base + q + 1);
        }
      }
    }
  }
  return { p: Float64Array.from(p), n: Float32Array.from(n), uv: Float32Array.from(uv), mask: new Float32Array(p.length).fill(1), index: Uint32Array.from(index), material: new Uint16Array(index.length / 3).fill(material) };
}
