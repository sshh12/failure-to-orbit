/**
 * WHAT OTHERS MAY TAKE HOLD OF: the wires and catapults of a deck, the fenders of a pier. A device is a line between two marks of a
 * part and what the part's file says of it.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { FrameState } from '@/core/contracts/frames';
import type { CraftId, PartKey } from '@/core/contracts/ids';
import type { ModuleDefBase } from '@/core/contracts/modules';
import type { DeviceHit } from '@/core/contracts/support';
import { jointPose } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { kindOf } from '../modules';

/** A device of a thing, its line in the axes of the thing. */
export interface PlacedDevice {
  type: string;
  key: PartKey;
  module: number;
  def: ModuleDefBase;
  a: Vec3;
  b: Vec3;
}

type Fixed = Pick<PlacedDevice, 'type' | 'module' | 'def' | 'a' | 'b'>;
const fixed = new WeakMap<PartDef, readonly Fixed[]>();

/** The devices of a part in its own axes, those on a joint where it rests. */
function fixedOf(part: PartDef): readonly Fixed[] {
  let list = fixed.get(part);
  if (list === undefined) {
    const { form } = part;
    const at = (id: string): Vec3 | null => {
      const mark = form?.marks.find((m) => m.id === id);
      if (!form || mark === undefined) return null;
      const on = jointPose(form, mark.on ?? '', null, { p: v3.zero(), q: quat.identity() });
      return v3.add(on.p, quat.rotate(on.q, v3.fromTuple(mark.at)));
    };
    list = part.modules.flatMap((def, module) => {
      const ends = kindOf(def.type).device?.(def);
      const [a, b] = ends === undefined ? [null, null] : ends.map(at);
      return a && b ? [{ type: def.type, module, def, a, b }] : [];
    });
    fixed.set(part, list);
  }
  return list;
}

/** The devices of a part that sits at `p`, turned by `q`, in a thing. */
export const placeDevices = (part: PartDef, craft: CraftId, id: string, p: Vec3, q: Quat): PlacedDevice[] =>
  fixedOf(part).map((d) => ({ ...d, key: { craft, part: id }, a: v3.add(p, quat.rotate(q, d.a)), b: v3.add(p, quat.rotate(q, d.b)) }));

/** From a point to the line of a device, both in the axes of the thing, m. */
export function toDevice({ a, b }: Pick<PlacedDevice, 'a' | 'b'>, p: Vec3): number {
  const way = v3.sub(b, a);
  const long = v3.lenSq(way);
  const s = long > 0 ? Math.min(1, Math.max(0, v3.dot(v3.sub(p, a), way) / long)) : 0;
  return v3.dist(p, v3.addScaled(a, way, s));
}

/** The devices of one thing whose line comes within `reach` of `at` (island axes), from place `n` on in `out`; returns the next place. */
export function findDevices(devices: readonly PlacedDevice[], f: FrameState, carrier: number, type: string, at: Vec3, reach: number, out: DeviceHit[], n: number): number {
  const p = quat.rotateInv(f.r, v3.sub(at, f.o));
  for (const d of devices) {
    if (d.type !== type || toDevice(d, p) > reach) continue;
    out[n++] = {
      carrier,
      key: d.key,
      module: d.module,
      def: d.def,
      a: v3.add(f.o, quat.rotate(f.r, d.a)),
      b: v3.add(f.o, quat.rotate(f.r, d.b)),
      v: v3.add(f.v, quat.rotate(f.r, v3.cross(f.w, v3.lerp(d.a, d.b, 0.5)))),
      taken: false,
    };
  }
  return n;
}
