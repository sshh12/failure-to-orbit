/**
 * WHERE A PART IS HELD: its docking ports and the sockets of its form, as faces that meet face to face. What fits what is a
 * matter of class names, which are data.
 */
import type { PartDef } from '../contracts/defs';
import { quat, type Quat } from '../math/quat';
import { v3, type Vec3 } from '../math/vec3';

/** A face of a part, in its part frame. */
export interface PartFace {
  /** Attach node, or socket. */
  node: string;
  pos: Vec3;
  out: Vec3;
  /** Null: it goes on at any of its port's steps. */
  up: Vec3 | null;
  cls: string;
  mates: readonly string[];
  /** Of a docking port. */
  port: boolean;
}

const known = new WeakMap<PartDef, readonly PartFace[]>();

/** Every face of a part, its ports first. A port whose part has no form is of the class of its type. */
export function facesOf(def: PartDef): readonly PartFace[] {
  let faces = known.get(def);
  if (faces === undefined) {
    const sockets = def.form?.sockets ?? [];
    const ports = def.modules.flatMap((m): PartFace[] => {
      if (m.type !== 'dockingPort') return [];
      const node = def.attachNodes.find((n) => n.id === m.node);
      if (node === undefined) return [];
      const s = sockets.find((x) => x.id === m.node);
      return [{ node: m.node, pos: v3.fromTuple(node.pos), out: v3.normalize(v3.fromTuple(node.dir)), up: s?.up ? v3.fromTuple(s.up) : null, cls: s?.cls ?? m.portType, mates: s?.mates ?? [], port: true }];
    });
    const rest = sockets.filter((s) => !ports.some((p) => p.node === s.id));
    faces = [...ports, ...rest.map((s): PartFace => ({ node: s.id, pos: v3.fromTuple(s.at), out: v3.normalize(v3.fromTuple(s.out)), up: s.up ? v3.fromTuple(s.up) : null, cls: s.cls, mates: s.mates ?? [], port: false }))];
    known.set(def, faces);
  }
  return faces;
}

/** Whether two faces fit each other: one class, or either names the other's. */
export const facesFit = (a: Pick<PartFace, 'cls' | 'mates'>, b: Pick<PartFace, 'cls' | 'mates'>): boolean => a.cls === b.cls || a.mates.includes(b.cls) || b.mates.includes(a.cls);

/** The first two faces of two parts that fit each other; null = none do. */
export function fittingFaces(a: PartDef, b: PartDef): { a: PartFace; b: PartFace } | null {
  for (const fa of facesOf(a)) for (const fb of facesOf(b)) if (fa.port === fb.port && facesFit(fa, fb)) return { a: fa, b: fb };
  return null;
}

/** The roll reference of a face: its up where the pair is keyed, else the part's x axis in the face (its z axis where x is the way out). */
export function rollReference(f: PartFace, keyed: boolean): Vec3 {
  if (keyed && f.up !== null) return v3.normalize(v3.reject(f.up, f.out));
  const x = v3.reject({ x: 1, y: 0, z: 0 }, f.out);
  return v3.normalize(v3.len(x) < 1e-6 ? v3.reject({ x: 0, y: 0, z: 1 }, f.out) : x);
}

/** The pose of `b`'s frame in `a`'s that puts the two faces together, their roll references one: upright when both have an up. */
export function faceToFace(a: PartFace, b: PartFace): { pos: Vec3; rot: Quat } {
  const keyed = a.up !== null && b.up !== null;
  const want = rollReference(a, keyed);
  const first = quat.fromTo(b.out, v3.neg(a.out));
  const have = v3.normalize(v3.reject(quat.rotate(first, rollReference(b, keyed)), a.out));
  const turn = Math.atan2(v3.dot(v3.cross(have, want), a.out), v3.dot(have, want));
  const rot = quat.normalize(quat.mul(quat.fromAxisAngle(a.out, turn), first));
  return { pos: v3.sub(a.pos, quat.rotate(rot, b.pos)), rot };
}
