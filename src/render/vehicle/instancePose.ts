/**
 * Where an item of a part is drawn: the composition of the vessel's pose relative to the camera, the part's
 * place in the vessel and the item's place in the part, WRITTEN INTO OBJECTS THE CALLER KEEPS.
 *
 * The vessel feature composed these with `v3.add`, `quat.rotate` and `quat.mul`, each of which returns a new
 * object: about ten short-lived objects an item, a frame, for every item of every vessel - garbage that the
 * page's collector clears in pauses which land in the frames that allocate (the
 * vehicle's single frames of 9 ms in the climb). The arithmetic here is THE SAME, term for term and in the
 * same order (tests/unit/vehicle/instancePose.test.ts holds it to the bit against the three functions), so no
 * instance moves by one unit of the last place.
 */
import type { Quat, Vec3 } from '@/core/math';
import { newLodState, type LodState } from './lod';

/** A pose relative to the camera, now and one frame ago (a vessel's `VesselPose`, a ghost's coasting pose). */
export interface PosePair {
  originRelCam: Vec3;
  q: Quat;
  prevOriginRelCam: Vec3;
  prevQ: Quat;
}

/** What `composeItem` fills: the fields of a mesh instance that say where it is. */
export interface ItemPose {
  originRelCam: Vec3;
  q: Quat;
  prevOriginRelCam: Vec3;
  prevQ: Quat;
}

export const newItemPose = (): ItemPose => ({ originRelCam: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 }, prevOriginRelCam: { x: 0, y: 0, z: 0 }, prevQ: { x: 0, y: 0, z: 0, w: 1 } });

/** What is kept of an item from picture to picture: its level, and where it stood in its thing (3x4 row by row, item -> vessel or body). */
export interface ItemState extends LodState {
  model: string;
  /** The picture it was last drawn in, where it stood in that one and in the one before. */
  frame: number;
  now: Float64Array;
  before: Float64Array;
  /** The two are not the same place. */
  moved: boolean;
}

export const newItemState = (): ItemState => ({ ...newLodState(), model: '', frame: -2, now: new Float64Array(12), before: new Float64Array(12), moved: false });

/** Nothing on a thing moves this far (m) in a picture: what stands farther off than that is another item of the same model (a second broken leg). */
const ANOTHER_ITEM_M = 3;

const sameRows = (a: Float64Array, b: Float64Array): boolean => {
  for (let i = 0; i < 12; i++) if (a[i] !== b[i]) return false;
  return true;
};

/**
 * Notes that an item stands at `rows` in its thing in picture `frame`, and says where it stood in the picture before: an arm, a
 * leg, a nozzle moves in the thing it is on, and the temporal resolve looks for it where its velocity says it was. One that was
 * not drawn then, or was another model (a pose may emit more items than the last did), has no motion of its own.
 */
export function stoodBefore(s: ItemState, frame: number, model: string, rows: Float64Array): Float64Array {
  if (s.frame === frame && s.model === model) return s.before;
  const wasDrawn = s.frame === frame - 1 && s.model === model;
  if (wasDrawn && sameRows(s.now, rows)) {
    // (A town is thousands of items that stand still: nothing is written for them.)
    if (s.moved) s.before.set(rows);
    s.moved = false;
  } else {
    const spare = s.before;
    s.before = s.now;
    s.now = spare;
    s.now.set(rows);
    s.moved = wasDrawn && Math.hypot(rows[3]! - s.before[3]!, rows[7]! - s.before[7]!, rows[11]! - s.before[11]!) < ANOTHER_ITEM_M;
    if (!s.moved) s.before.set(rows);
  }
  s.frame = frame;
  s.model = model;
  return s.before;
}

/** out = a * b, both 3x4 row by row. */
export function rowsMul(out: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let r = 0; r < 12; r += 4) {
    const x = a[r]!;
    const y = a[r + 1]!;
    const z = a[r + 2]!;
    out[r] = x * b[0]! + y * b[4]! + z * b[8]!;
    out[r + 1] = x * b[1]! + y * b[5]! + z * b[9]!;
    out[r + 2] = x * b[2]! + y * b[6]! + z * b[10]!;
    out[r + 3] = x * b[3]! + y * b[7]! + z * b[11]! + a[r + 3]!;
  }
}

/** out = origin + rotate(q, p): `v3.add(origin, quat.rotate(q, p))`. */
function place(out: Vec3, origin: Vec3, q: Quat, px: number, py: number, pz: number): void {
  const tx = 2 * (q.y * pz - q.z * py);
  const ty = 2 * (q.z * px - q.x * pz);
  const tz = 2 * (q.x * py - q.y * px);
  out.x = origin.x + (px + q.w * tx + (q.y * tz - q.z * ty));
  out.y = origin.y + (py + q.w * ty + (q.z * tx - q.x * tz));
  out.z = origin.z + (pz + q.w * tz + (q.x * ty - q.y * tx));
}

/** out = a * b: `quat.mul(a, b)`. */
function compose(out: Quat, a: Quat, bx: number, by: number, bz: number, bw: number): void {
  out.x = a.w * bx + a.x * bw + a.y * bz - a.z * by;
  out.y = a.w * by - a.x * bz + a.y * bw + a.z * bx;
  out.z = a.w * bz + a.x * by - a.y * bx + a.z * bw;
  out.w = a.w * bw - a.x * bx - a.y * by - a.z * bz;
}

/**
 * The pose of an item of a part.
 *   parent              the vessel relative to the camera, now and one frame ago
 *   localPos, localRot  the part in the vessel (`PartSnapshot.localPos`, `localRot`)
 *   pos, rot            the item in the part as its visual's pose emits them (null: at the part's origin,
 *                       unturned)
 * Exactly what the vessel feature computed:
 *   p = localPos (+ pos, turned by localRot unless localRot is the identity)
 *   q = localRot (unless the identity) composed with rot
 *   origin = parent.origin + rotate(parent.q, p);  orientation = parent.q * q (parent.q itself when q is none)
 * and the same with the parent's pose of the frame before.
 */
export function composeItem(out: ItemPose, parent: PosePair, localPos: Vec3, localRot: Quat, pos: readonly [number, number, number] | null, rot: readonly [number, number, number, number] | null): void {
  const identityRot = localRot.w === 1 || localRot.w === -1;
  let px = localPos.x;
  let py = localPos.y;
  let pz = localPos.z;
  if (pos) {
    if (identityRot) {
      px = localPos.x + pos[0];
      py = localPos.y + pos[1];
      pz = localPos.z + pos[2];
    } else {
      const tx = 2 * (localRot.y * pos[2] - localRot.z * pos[1]);
      const ty = 2 * (localRot.z * pos[0] - localRot.x * pos[2]);
      const tz = 2 * (localRot.x * pos[1] - localRot.y * pos[0]);
      px = localPos.x + (pos[0] + localRot.w * tx + (localRot.y * tz - localRot.z * ty));
      py = localPos.y + (pos[1] + localRot.w * ty + (localRot.z * tx - localRot.x * tz));
      pz = localPos.z + (pos[2] + localRot.w * tz + (localRot.x * ty - localRot.y * tx));
    }
  }
  place(out.originRelCam, parent.originRelCam, parent.q, px, py, pz);
  place(out.prevOriginRelCam, parent.prevOriginRelCam, parent.prevQ, px, py, pz);
  // The item's own turn: localRot (unless the identity) composed with rot; none when both are absent.
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  let turned = false;
  if (!identityRot) {
    qx = localRot.x;
    qy = localRot.y;
    qz = localRot.z;
    qw = localRot.w;
    turned = true;
  }
  if (rot) {
    if (turned) {
      const ax = qx;
      const ay = qy;
      const az = qz;
      const aw = qw;
      qx = aw * rot[0] + ax * rot[3] + ay * rot[2] - az * rot[1];
      qy = aw * rot[1] - ax * rot[2] + ay * rot[3] + az * rot[0];
      qz = aw * rot[2] + ax * rot[1] - ay * rot[0] + az * rot[3];
      qw = aw * rot[3] - ax * rot[0] - ay * rot[1] - az * rot[2];
    } else {
      qx = rot[0];
      qy = rot[1];
      qz = rot[2];
      qw = rot[3];
      turned = true;
    }
  }
  if (turned) {
    compose(out.q, parent.q, qx, qy, qz, qw);
    compose(out.prevQ, parent.prevQ, qx, qy, qz, qw);
  } else {
    out.q.x = parent.q.x;
    out.q.y = parent.q.y;
    out.q.z = parent.q.z;
    out.q.w = parent.q.w;
    out.prevQ.x = parent.prevQ.x;
    out.prevQ.y = parent.prevQ.y;
    out.prevQ.z = parent.prevQ.z;
    out.prevQ.w = parent.prevQ.w;
  }
}
