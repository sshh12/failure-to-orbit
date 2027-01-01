/**
 * THE TUNNELS BETWEEN THE HOUSES OF A TOWN: a bellows from the doorway of one port to that of another, as they really stand, with a
 * floor from sill to sill. Those of one shape, as between houses in a row, are one mesh.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { ModelData } from '@/core/contracts/render';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { MeshBuilder, unifyMaterials, type BuiltMesh } from './geom/builder';
import { SEALED_SKY } from './rooms';

/** What a tunnel is made of: its bellows, what one sees of them from within, and its floor. */
export interface TunnelLook {
  out: string;
  in: string;
  floor: string;
}

export interface Tunnel {
  /** The four corners of the near and of the far doorway: sill left and right, lintel right and left as one looks out of the near one. */
  rings: readonly (readonly Vec3[])[];
  look: TunnelLook;
}

/** A fold of the bellows is about this long and stands out this far, m. */
const FOLD = 0.3;
const DEPTH = 0.06;
/** The bellows are this thick, as their solid is, m. */
const THICK = 0.1;
/** Corners are taken to this, m: tunnels that differ by less are one mesh. */
const ALIKE = 0.005;
/** The floor lies this much over the skin under it, m. */
const PLATE = 0.004;

/** What the tunnels of a thing are made of, by its port: what runs out with one, the skin of the port's wall in the room, and the floor of its doorway. Null: no port of it has any. */
export function tunnelLookOf(parts: readonly (PartDef | undefined)[]): TunnelLook | null {
  for (const def of parts) {
    const model = def?.look?.model;
    if (!def?.form || !model || !('kit' in model) || !def.modules.some((m) => m.type === 'dockingPort' && m.flex)) continue;
    const { doors, joints } = def.form;
    const channelOf = (joint: string | null | undefined): string | undefined => joints.find((j) => j.id === joint)?.channel;
    const ofDoors = doors.map((d) => channelOf(d.joint));
    const skin = (of: (typeof model.kit)[number] | undefined, face = '*'): string | undefined => of && (of.materials[face] ?? of.materials['*']);
    const inner = skin(model.kit.find((p) => p.piece === 'wall'), 'in');
    const out = skin(model.kit.find((p) => p.on !== undefined && !ofDoors.includes(channelOf(p.on)))) ?? inner;
    if (inner && out) return { in: inner, out, floor: skin(model.kit.find((p) => p.zone !== null)) ?? inner };
  }
  return null;
}

/** A corner of the tunnel, `t` of the way along it and `grow` metres out of the doorway's line. */
function corner([near, far]: Tunnel['rings'], i: number, t: number, grow: number): Vec3 {
  const of = (ring: readonly Vec3[]): Vec3 => {
    const right = v3.normalize(v3.sub(ring[1]!, ring[0]!));
    const up = v3.normalize(v3.sub(ring[3]!, ring[0]!));
    return v3.addScaled(v3.addScaled(ring[i]!, right, i === 1 || i === 2 ? grow : -grow), up, i > 1 ? grow : -grow);
  };
  return v3.lerp(of(near!), of(far!), t);
}

function lay(b: MeshBuilder, { rings, look }: Tunnel, folded: boolean): void {
  const length = v3.dist(corner(rings, 0, 0.5, 0), rings[0]![0]!) * 2;
  const steps = folded ? 2 * Math.max(2, Math.round(length / FOLD)) : 1;
  /** A side of the tunnel between two of its rings, seen from outside or from within, each corner with the light that reaches it. */
  const quad = (i: number, k: number, grow: (k: number) => number, inner: boolean, sky: (k: number) => number): void => {
    const j = (i + 1) % 4;
    const at = ([[i, k], [i, k + 1], [j, k + 1], [j, k]] as const).map(([c, s]) => ({ p: corner(rings, c, s / steps, grow(s)), s }));
    const along = v3.normalize(v3.sub(at[1]!.p, at[0]!.p));
    const across = v3.normalize(v3.sub(at[3]!.p, at[0]!.p));
    // (The doorway's corners go round it so that this points out of the tunnel.)
    const n = v3.scale(v3.normalize(v3.cross(along, across)), inner ? -1 : 1);
    const ids = at.map(({ p, s }, c) => {
      b.masks(0, sky(s), 0, 0);
      return b.vt(v3.toTuple(p), v3.toTuple(n), v3.toTuple(across), c > 1 ? v3.dist(at[0]!.p, at[3]!.p) : 0, (s / steps) * length, inner ? 1 : -1);
    });
    if (inner) b.quad(ids[0]!, ids[3]!, ids[2]!, ids[1]!);
    else b.quad(ids[0]!, ids[1]!, ids[2]!, ids[3]!);
  };
  b.begin(false, 'tunnel');
  const ridge = (k: number): boolean => k % 2 === 1;
  b.mat(look.out);
  for (let i = 0; i < 4; i++) for (let k = 0; k < steps; k++) quad(i, k, (s) => THICK + (folded && ridge(s) ? DEPTH : 0), false, (s) => (!folded || ridge(s) ? 1 : 0.6));
  if (!folded) return;
  b.mat(look.in);
  // (Folded away from whoever walks through it: what stops them is flat.)
  for (let i = 1; i < 4; i++) for (let k = 0; k < steps; k++) quad(i, k, (s) => (ridge(s) ? DEPTH : 0), true, (s) => SEALED_SKY * (ridge(s) ? 0.6 : 0.9));
  b.mat(look.floor);
  // From sill to sill, and as far to each side as the folds stand out.
  const edge = (i: number, t: number): Vec3 => {
    const ring = rings[t]!;
    const right = v3.normalize(v3.sub(ring[1]!, ring[0]!));
    return v3.addScaled(v3.addScaled(ring[i]!, right, i === 0 ? -DEPTH : DEPTH), v3.normalize(v3.sub(ring[3]!, ring[0]!)), PLATE);
  };
  const [left, right, far] = [edge(0, 0), edge(1, 0), edge(0, 1)];
  const across = v3.normalize(v3.sub(right, left));
  const up = v3.normalize(v3.cross(across, v3.sub(far, left)));
  b.masks(0, SEALED_SKY * 0.9, 0, 0);
  const ids = ([[left, 0, 0], [right, 1, 0], [edge(1, 1), 1, length], [far, 0, length]] as const).map(([p, u, v]) => b.vt(v3.toTuple(p), v3.toTuple(up), v3.toTuple(across), u * v3.dist(left, right), v));
  b.quad(ids[0]!, ids[1]!, ids[2]!, ids[3]!);
}

/** The rooms at both ends of a tunnel end this far before it, m: the wall and the port lie between. */
export const DOORWAY = 0.8;
/** Whether a point is in a tunnel or in the doorway at one of its ends, in the axes its rings are given in. */
export function inTunnel([near, far]: Tunnel['rings'], p: Vec3): boolean {
  const middle = (ring: readonly Vec3[]): Vec3 => v3.lerp(ring[0]!, ring[2]!, 0.5);
  const from = middle(near!), way = v3.sub(middle(far!), from), length = v3.len(way);
  const off = v3.sub(p, from), along = v3.dot(off, way) / length;
  if (!(along > -DOORWAY && along < length + DOORWAY)) return false;
  const aside = v3.addScaled(off, way, -along / length);
  return [near![1]!, near![3]!].every((corner) => {
    const side = v3.sub(corner, near![0]!);
    return Math.abs(v3.dot(aside, side)) < v3.lenSq(side) / 2;
  });
}

/** Tunnels in the axes of the thing they run out of, each as a shape that others may have too (`key`) and where that stands. */
export function placeTunnels(rings: readonly Tunnel['rings'][], look: TunnelLook): { key: string; tunnel: Tunnel; p: Vec3; q: Quat }[] {
  return rings.map((of) => {
    const p = of[0]![0]!;
    const right = v3.normalize(v3.sub(of[0]![1]!, p));
    const up = v3.normalize(v3.sub(of[0]![3]!, p));
    const q = quat.fromBasis(right, v3.cross(up, right), up);
    const round = (x: number): number => Math.round(x / ALIKE) * ALIKE + 0;
    const own = of.map((ring) => ring.map((x) => quat.rotateInv(q, v3.sub(x, p))).map(({ x, y, z }) => ({ x: round(x), y: round(y), z: round(z) })));
    return { key: JSON.stringify([look, own.map((ring) => ring.map(({ x, y, z }) => [x, y, z].map((v) => v.toFixed(3))))]), tunnel: { look, rings: own }, p, q };
  });
}

/** A tunnel as a model, and from how small a size of it (px) it is a plain tube. */
export function tunnelModel(tunnel: Tunnel): { data: ModelData; lodPixels: number[] } {
  const lods = [true, false].map((folded): BuiltMesh => {
    const b = new MeshBuilder(folded ? 0 : 2);
    lay(b, tunnel, folded);
    return b.build();
  });
  const { min, max } = lods[0]!.bounds;
  // (A fold is two pixels long then.)
  const lodPixels = [(Math.hypot(...max.map((c, a) => c - min[a]!)) / FOLD) * 2];
  const { lods: made, materials } = unifyMaterials(lods);
  return { data: { name: 'tunnel', lods: made, materials }, lodPixels };
}
