/**
 * WHAT OTHERS MAY TAKE HOLD OF: the wires and catapults of a deck, the fenders of a pier. A device is a line between two marks of a
 * part and what the part's file says of it; its state is nobody's but that of whoever holds it (`ModuleKind.grip`).
 *
 * TAKEN IS WHAT SOMEBODY HAS HOLD OF AS THE TICK BEGINS. Two that reach for one thing in the same tick both have it at its end, and
 * the one in the lower slot keeps it: so it does not matter who of the two was stepped first, here or on a page.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { FrameState } from '@/core/contracts/frames';
import type { CraftId, PartKey } from '@/core/contracts/ids';
import type { ModuleDefBase, ModuleState } from '@/core/contracts/modules';
import type { DeviceHit } from '@/core/contracts/support';
import { jointPose } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type AnyKind, kindOf } from '../modules';
import type { Grip } from '../modules/kind';
import { partKey } from '../vessel/ids';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';

/** A device of a thing, its line in the axes of the thing. */
export interface PlacedDevice {
  type: string;
  key: PartKey;
  module: number;
  def: ModuleDefBase;
  a: Vec3;
  b: Vec3;
}

/** One module of all that are near, by the key of its part. */
export const nameOf = (part: string, module: number): string => `${part}#${module}`;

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
export function findDevices(devices: readonly PlacedDevice[], f: FrameState, carrier: number, taken: Taken, type: string, at: Vec3, reach: number, out: DeviceHit[], n: number): number {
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
      taken: taken.has(nameOf(partKey(d.key.craft, d.key.part), d.module)),
    };
  }
  return n;
}

// ------------------------------------------------------------------------------------------------- who has what

/** Whatever is held, by `nameOf`, and who holds it with what. */
export type Taken = ReadonlyMap<string, Held>;
export interface Held extends Grip {
  by: Vessel;
  state: ModuleState;
}
export const NOBODY: Taken = new Map();

interface Hand {
  grip: NonNullable<AnyKind['grip']>;
  state: ModuleState;
}
const hands = new WeakMap<object, readonly Hand[]>();

/** The modules of a vessel that can take hold of something. */
function handsOf(v: Vessel): readonly Hand[] {
  const st = structureOf(v);
  let list = hands.get(st);
  if (list === undefined) {
    list = v.parts.flatMap((p) =>
      p.def.modules.flatMap((def, m) => {
        const { grip } = kindOf(def.type);
        return grip === undefined ? [] : [{ grip, state: p.modules[m]! }];
      }),
    );
    hands.set(st, list);
  }
  return list;
}

/** What the members have hold of. `settle`: whoever has what one in a lower slot has too lets go of it. */
export function takenBy(members: readonly { vessel: Vessel; slot: number; removed: boolean }[], settle: boolean): Taken {
  let holders: { vessel: Vessel; slot: number }[] | null = null;
  for (const m of members) if (!m.removed && m.vessel.parts.length > 0 && handsOf(m.vessel).some((h) => h.grip.on(h.state) !== null)) (holders ??= []).push(m);
  if (holders === null) return NOBODY;
  const taken = new Map<string, Held>();
  for (const { vessel } of holders.sort((a, b) => a.slot - b.slot)) {
    for (const { grip, state } of handsOf(vessel)) {
      const on = grip.on(state);
      if (on === null) continue;
      const name = nameOf(on.part, on.module);
      if (!taken.has(name)) taken.set(name, { ...on, by: vessel, state });
      else if (settle) grip.lose(state);
    }
  }
  return taken;
}
