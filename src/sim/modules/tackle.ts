/** What a hook and a launch bar ask in a sub-step: where a point of theirs is and goes, the deck under it, and what they have hold of. */
import type { DeviceHit, SupportHit, SupportQuery } from '@/core/contracts/support';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyState } from '../dynamics/contact';
import type { SupportWorld } from '../support/types';
import { partKey } from '../vessel/ids';
import type { ModuleContext } from './kind';

/** From the axes of the vessel to those of the island, and back. */
export const outOf = ({ m }: BodyState, a: Vec3): Vec3 => ({ x: m[0]! * a.x + m[1]! * a.y + m[2]! * a.z, y: m[3]! * a.x + m[4]! * a.y + m[5]! * a.z, z: m[6]! * a.x + m[7]! * a.y + m[8]! * a.z });
export const into = ({ m }: BodyState, a: Vec3): Vec3 => ({ x: m[0]! * a.x + m[3]! * a.y + m[6]! * a.z, y: m[1]! * a.x + m[4]! * a.y + m[7]! * a.z, z: m[2]! * a.x + m[5]! * a.y + m[8]! * a.z });

/** Place and velocity in island axes. */
export interface Moving {
  at: Vec3;
  v: Vec3;
}

/** A point of the vessel (its own axes) in the sub-step under way. */
export function pointOf(c: ModuleContext, body: BodyState, p: Vec3): Moving {
  const l = v3.sub(p, c.vessel.mp.com);
  const at = outOf(body, l);
  const v = outOf(body, v3.cross({ x: body.wx, y: body.wy, z: body.wz }, l));
  return { at: { x: at.x + body.rx, y: at.y + body.ry, z: at.z + body.rz }, v: { x: v.x + body.vx, y: v.y + body.vy, z: v.z + body.vz } };
}

const look: SupportQuery = { probe: 'hook', from: v3.zero(), dir: v3.zero(), reach: 0, sub: 0, baseline: 0, self: -1 };
const met: SupportHit = { frame: { kind: 'orbit', body: '' }, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: -1, wet: false, carrier: -1 };

/** The deck from a point on along `dir`; the object is the next call's too. */
export function deckBelow(support: SupportWorld, from: Vec3, dir: Vec3, reach: number, sub: number): SupportHit | null {
  look.from = from;
  look.dir = dir;
  look.reach = reach;
  look.sub = sub;
  return support.cast(look, met) ? met : null;
}

/** No deck is longer, m. */
const ANYWHERE = 1000;
const around: DeviceHit[] = [];

/** The device a module has hold of; null: it is gone. */
export function heldBy(support: SupportWorld, type: string, at: Vec3, part: string, module: number, sub: number): DeviceHit | null {
  const n = support.devices(type, at, ANYWHERE, sub, around);
  for (let i = 0; i < n; i++) {
    const d = around[i]!;
    if (d.module === module && partKey(d.key.craft, d.key.part) === part) return d;
  }
  return null;
}
