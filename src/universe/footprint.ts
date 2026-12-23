/**
 * How much ground a vessel at rest covers, and the room between two vessels as the directory measures it.
 *
 * In space a vessel is the sphere about its centre of mass (`VesselRec.radius`): it may turn. One that stands does not, and
 * its sphere is as wide as it is tall: two tall ships side by side with air between them would be "inside each other". So a
 * landed row holds its FOOTPRINT: how far it reaches over the ground from its place in eight directions, from east through
 * north. Two that stand are apart when some direction has the ground of the one behind the ground of the other. Heights are
 * not compared: nothing stands above or below another ship.
 */
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { UniverseCore } from './core';
import type { VesselRec } from './records';

/** The directions a footprint is measured in: every 45 degrees from east through north. */
const AXES = 8;
const STEP = (2 * Math.PI) / AXES;
/** A corner of the ground eight reaches enclose is at most this much farther out than the longest of them. */
const CORNER = 1 / Math.cos(STEP / 2);

const eastAt = (lon: number): Vec3 => ({ x: -Math.sin(lon), y: Math.cos(lon), z: 0 });
const northAt = (lat: number, lon: number): Vec3 => ({ x: -Math.sin(lat) * Math.cos(lon), y: -Math.sin(lat) * Math.sin(lon), z: Math.cos(lat) });

/** The footprint last measured, by the anchor that fixes the vessel to the ground: it does not turn there, and only a change of its parts changes it. */
const measured = new WeakMap<object, { structure: object; foot: readonly number[] }>();

/** The footprint of a vessel that stands at latitude `lat`, longitude `lon`, `qFixed` its attitude against the body, m to a decimetre. */
export function footprintOf(vessel: Vessel, qFixed: Quat, lat: number, lon: number): readonly number[] {
  const structure = structureOf(vessel);
  const known = vessel.anchor !== null ? measured.get(vessel.anchor) : undefined;
  if (known !== undefined && known.structure === structure) return known.foot;
  const e = quat.rotateInv(qFixed, eastAt(lon));
  const n = quat.rotateInv(qFixed, northAt(lat, lon));
  const foot: number[] = [];
  for (let k = 0; k < AXES; k++) {
    const d = v3.add(v3.scale(e, Math.cos(k * STEP)), v3.scale(n, Math.sin(k * STEP)));
    let reach = 0;
    for (const p of vessel.parts) {
      // (The bound of a part is a cylinder about its own Y axis: its farthest point is on the rim of one end.)
      const b = p.def.bounds;
      const along = v3.dot(quat.rotate(p.rot, { x: 0, y: 1, z: 0 }), d);
      reach = Math.max(reach, v3.dot(p.pos, d) + Math.max(along * b.yMin, along * b.yMax) + b.radius * Math.sqrt(Math.max(0, 1 - along * along)));
    }
    foot.push(Math.ceil(reach * 10) / 10);
  }
  if (vessel.anchor !== null) measured.set(vessel.anchor, { structure, foot });
  return foot;
}

/** The footprint of a vehicle that stands upright and that no host has built yet: as wide in every direction as it is about its axis. */
export const uprightFoot = (diameter: number): readonly number[] => new Array<number>(AXES).fill(Math.ceil(5 * diameter) / 10);

/** How far a landed row reaches in the direction `angle` (from east through north): never less than it does. */
function reachOf(rec: VesselRec, angle: number): number {
  if (rec.foot === null) return rec.radius;
  const at = angle / STEP;
  const k = Math.floor(at);
  const part = (at - k) * STEP;
  const from = rec.foot[((k % AXES) + AXES) % AXES]!;
  if (part < 1e-9) return from;
  const to = rec.foot[(((k + 1) % AXES) + AXES) % AXES]!;
  return (from * Math.sin(STEP - part) + to * Math.sin(part)) / Math.sin(STEP);
}

const widest = (rec: VesselRec): number => (rec.foot === null ? rec.radius : CORNER * Math.max(...rec.foot));

/** The room between two rows that stand on one body, m along the ground; below zero by as much as the one has to move to be clear of the other. */
export function groundBetween(bodyRadius: number, a: VesselRec, b: VesselRec): number {
  const out = (rec: VesselRec): Vec3 => ({ x: Math.cos(rec.x) * Math.cos(rec.y), y: Math.cos(rec.x) * Math.sin(rec.y), z: Math.sin(rec.x) });
  const to = v3.scale(v3.sub(out(b), out(a)), bodyRadius + a.z);
  const far = v3.len(to) - widest(a) - widest(b);
  if (far > 0) return far;
  let best = -Infinity;
  for (const own of [a, b]) {
    const e = eastAt(own.y);
    const n = northAt(own.x, own.y);
    for (let k = 0; k < AXES; k++) {
      const d = v3.add(v3.scale(e, Math.cos(k * STEP)), v3.scale(n, Math.sin(k * STEP)));
      const seen = (rec: VesselRec, sign: number): number => reachOf(rec, Math.atan2(sign * v3.dot(d, northAt(rec.x, rec.y)), sign * v3.dot(d, eastAt(rec.y))));
      best = Math.max(best, v3.dot(to, d) - seen(a, 1) - seen(b, -1));
    }
  }
  return best;
}

/** The room between two vessels at `tick`, m, below zero when they are inside each other; null when one of them is not computed there. */
export function roomBetween(u: UniverseCore, a: VesselRec, b: VesselRec, tick: number): number | null {
  const sep = u.separation(a, b, tick);
  if (!sep) return null;
  if (a.landed && b.landed && a.bodyId === b.bodyId) return groundBetween(u.system.body(a.bodyId).radius, a, b);
  return sep.distance - a.radius - b.radius;
}

export const sameFoot = (a: readonly number[] | null, b: readonly number[] | null): boolean => a === b || (a !== null && b !== null && a.every((x, k) => x === b[k]));
