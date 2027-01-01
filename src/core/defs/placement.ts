/**
 * WHERE THE PARTS OF A VEHICLE STAND: the pose of each in the frame of the root, from the nodes its file mates. The assembler and
 * whoever asks how large or how heavy a vehicle is work it out here, so that both have the same.
 */
import type { PartDef, VehicleDef, VehiclePartPlacement } from '../contracts/defs';
import { quat, type Quat } from '../math/quat';
import { DEG } from '../math/scalar';
import { v3, type Vec3 } from '../math/vec3';

export interface PartPose {
  pos: Vec3;
  rot: Quat;
}

/** rotationDeg [rx, ry, rz]: rotate about the parent X axis, then Y, then Z (fixed parent axes). */
export function eulerDegToQuat(e: readonly [number, number, number] | undefined): Quat {
  if (!e) return quat.identity();
  const qx = quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, e[0] * DEG);
  const qy = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, e[1] * DEG);
  const qz = quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, e[2] * DEG);
  return quat.normalize(quat.mul(qz, quat.mul(qy, qx)));
}

/** Remove floating-point dust so stack parts with identity rotation stay exactly axis-aligned. */
export function snapQuat(q: Quat): Quat {
  const s = (x: number): number => (Math.abs(x) < 1e-12 ? 0 : x);
  const out = { x: s(q.x), y: s(q.y), z: s(q.z), w: s(q.w) };
  if (out.x === 0 && out.y === 0 && out.z === 0) return { x: 0, y: 0, z: 0, w: 1 };
  return quat.normalize(out);
}

const nodeOf = (def: PartDef, id: string): PartDef['attachNodes'][number] | undefined => def.attachNodes.find((n) => n.id === id);

/** Pose of a child part in the parent's part frame. Throws with the part's name where its file does not place it. */
export function childPose(pl: VehiclePartPlacement, def: PartDef, parentDef: PartDef): PartPose {
  const twist = eulerDegToQuat(pl.rotationDeg);
  if (pl.position) return { pos: v3.fromTuple(pl.position), rot: snapQuat(twist) };
  if (pl.parentNode === undefined || pl.node === undefined) throw new Error(`part "${pl.id}" needs either node + parentNode or an explicit position`);
  const pn = nodeOf(parentDef, pl.parentNode);
  const cn = nodeOf(def, pl.node);
  if (!pn) throw new Error(`part "${pl.id}": parent def "${parentDef.id}" has no attach node "${pl.parentNode}"`);
  if (!cn) throw new Error(`part "${pl.id}": def "${def.id}" has no attach node "${pl.node}"`);
  // The mated nodes face each other: the child's node direction is turned onto the opposite of the parent's.
  const align = quat.fromTo(v3.normalize(v3.fromTuple(cn.dir)), v3.neg(v3.normalize(v3.fromTuple(pn.dir))));
  const rot = snapQuat(quat.mul(twist, align));
  const pos = v3.sub(v3.fromTuple(pn.pos), quat.rotate(rot, v3.fromTuple(cn.pos)));
  return { pos, rot };
}

/** A pose in a frame that itself stands at `at`. */
export const within = (at: PartPose, pose: PartPose): PartPose => ({ rot: snapQuat(quat.mul(at.rot, pose.rot)), pos: v3.add(at.pos, quat.rotate(at.rot, pose.pos)) });

/** The parts of a vehicle's file, each after its parent, keeping the file's order otherwise. Throws where some hang on nothing. */
export function parentsFirst(vehicle: Pick<VehicleDef, 'parts'>): VehiclePartPlacement[] {
  const placed: VehiclePartPlacement[] = [];
  const known = new Set<string>();
  const remaining = vehicle.parts.slice();
  while (remaining.length > 0) {
    const before = remaining.length;
    for (let i = 0; i < remaining.length; ) {
      const pl = remaining[i]!;
      if (pl.parent === null || known.has(pl.parent)) {
        known.add(pl.id);
        placed.push(pl);
        remaining.splice(i, 1);
      } else i++;
    }
    if (remaining.length === before) throw new Error(`parts not connected to the root: ${remaining.map((p) => p.id).join(', ')}`);
  }
  return placed;
}

/** Every part of a vehicle where it stands, in the frame of its root. */
export function posesOf(vehicle: Pick<VehicleDef, 'parts'>, parts: Readonly<Record<string, PartDef>>): { placement: VehiclePartPlacement; def: PartDef; pose: PartPose }[] {
  const out = new Map<string, { placement: VehiclePartPlacement; def: PartDef; pose: PartPose }>();
  for (const placement of parentsFirst(vehicle)) {
    const def = parts[placement.def];
    if (!def) throw new Error(`part "${placement.id}" uses unknown def "${placement.def}"`);
    const parent = placement.parent === null ? undefined : out.get(placement.parent)!;
    out.set(placement.id, { placement, def, pose: parent ? within(parent.pose, childPose(placement, def, parent.def)) : { pos: v3.zero(), rot: quat.identity() } });
  }
  return [...out.values()];
}
