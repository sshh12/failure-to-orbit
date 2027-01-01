/**
 * How a vessel at rest stands: how much ground it covers, what carries it, and the room between two vessels as the directory
 * measures it.
 *
 * In space a vessel is the sphere about its centre of mass (`VesselRec.radius`): it may turn. One that stands does not, and
 * its sphere is as wide as it is tall: two tall ships side by side with air between them would be "inside each other". So a
 * landed row holds its FOOTPRINT: how far it reaches over the ground from its place in eight directions, from east through
 * north. Two that stand are apart when some direction has the ground of the one behind the ground of the other. Heights are
 * not compared: what has one place without standing on each other is inside each other.
 *
 * WHAT STANDS ON WHAT is held in the row too, as the island saw it when the vessel came to rest (`Footing.on`): cargo on a
 * truck and the truck are one PILE. They have met: nobody parts them, they are moved together, and what has lost its support
 * hangs in the air and has to be woken by whoever next comes near.
 */
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { structureOf, type Vessel } from '@/sim/vessel';
import { vesselOfRows, type UniverseCore } from './core';
import type { VesselRec } from './records';

/** What is read of a row here, and where it is read: the directory's own, or what a host sees of it. */
type Row = Readonly<Pick<VesselRec, 'id' | 'status' | 'mergedInto' | 'landed' | 'bodyId' | 'x' | 'y' | 'z' | 'radius' | 'foot' | 'pad'>>;
interface Rows<R extends Row> {
  readonly vessels: ReadonlyMap<string, R>;
  readonly system: Pick<UniverseCore['system'], 'body'>;
}

/** How a vessel at rest stands. */
export interface Footing {
  /** How far it reaches over the ground, m, in eight directions from east through north. */
  readonly reach: readonly number[];
  /** The vessels that bear its weight, by id; none: the ground does. */
  readonly on: readonly string[];
  /** The vessels it leans on, or only touches from the side: they may keep it up, and are no part of its pile. */
  readonly by: readonly string[];
  /** How it stands: its axes in those that turn with the body, x y z w (a list takes two thirds of the room, and there are thousands); absent: upright, as a pad stands it. */
  readonly q?: readonly number[];
}

/** For a document: nothing of it is the row's own. */
export const footCopy = (foot: Footing | null) => (foot === null ? null : { reach: [...foot.reach], on: [...foot.on], by: [...foot.by], ...(foot.q === undefined ? {} : { q: [...foot.q] }) });

/** The directions a footprint is measured in: every 45 degrees from east through north. */
const AXES = 8;
const STEP = (2 * Math.PI) / AXES;
/** A corner of the ground eight reaches enclose is at most this much farther out than the longest of them. */
const CORNER = 1 / Math.cos(STEP / 2);

const eastAt = (lon: number): Vec3 => ({ x: -Math.sin(lon), y: Math.cos(lon), z: 0 });
const northAt = (lat: number, lon: number): Vec3 => ({ x: -Math.sin(lat) * Math.cos(lon), y: -Math.sin(lat) * Math.sin(lon), z: Math.cos(lat) });

export const standing = (q: Quat): readonly number[] => [q.x, q.y, q.z, q.w];

/** How a row at rest stands: as it was measured, else upright with its first axis to the east. */
export function restsAs(rec: Readonly<Pick<VesselRec, 'x' | 'y' | 'foot'>>): Quat {
  const q = rec.foot?.q;
  return q !== undefined ? { x: q[0]!, y: q[1]!, z: q[2]!, w: q[3]! } : quat.fromBasis(eastAt(rec.y), northAt(rec.x, rec.y), v3.normalize(v3.cross(eastAt(rec.y), northAt(rec.x, rec.y))));
}

/** The footprint last measured, by the anchor that fixes the vessel to the ground: it does not turn there, and only a change of its parts changes it. */
const measured = new WeakMap<object, { structure: object; foot: readonly number[] }>();

/** The footprint of a vessel that stands at latitude `lat`, longitude `lon`, `qFixed` its attitude against the body, m to a decimetre. */
export function footprintOf(vessel: Vessel, qFixed: Quat, lat: number, lon: number): readonly number[] {
  const structure = structureOf(vessel);
  const known = vessel.anchor !== null ? measured.get(vessel.anchor) : undefined;
  if (known !== undefined && known.structure === structure) return known.foot;
  const e = quat.rotateInv(qFixed, eastAt(lon));
  const n = quat.rotateInv(qFixed, northAt(lat, lon));
  // (Made at its length: a row holds it for as long as the craft stands, and a list that grew keeps twice the room.)
  const foot = new Array<number>(AXES).fill(0.5);
  for (let k = 0; k < AXES; k++) {
    const d = v3.add(v3.scale(e, Math.cos(k * STEP)), v3.scale(n, Math.sin(k * STEP)));
    let reach = 0;
    for (const p of vessel.parts) {
      // (The bound of a part is a cylinder about its own Y axis: its farthest point is on the rim of one end.)
      const b = p.def.bounds;
      const along = v3.dot(quat.rotate(p.rot, { x: 0, y: 1, z: 0 }), d);
      reach = Math.max(reach, v3.dot(p.pos, d) + Math.max(along * b.yMin, along * b.yMax) + b.radius * Math.sqrt(Math.max(0, 1 - along * along)));
    }
    foot[k] = Math.ceil(reach * 10) / 10;
  }
  if (vessel.anchor !== null) measured.set(vessel.anchor, { structure, foot });
  return foot;
}

/** The footprint of a vehicle that stands upright and that no host has built yet: as wide in every direction as it is about its axis. */
export const uprightFoot = (diameter: number): readonly number[] => new Array<number>(AXES).fill(Math.ceil(5 * diameter) / 10);

/** How far a landed row reaches in the direction `angle` (from east through north): never less than it does. */
function reachOf(rec: Row, angle: number): number {
  if (rec.foot === null) return rec.radius;
  const at = angle / STEP;
  const k = Math.floor(at);
  const part = (at - k) * STEP;
  const { reach } = rec.foot;
  const from = reach[((k % AXES) + AXES) % AXES]!;
  if (part < 1e-9) return from;
  const to = reach[(((k + 1) % AXES) + AXES) % AXES]!;
  return (from * Math.sin(STEP - part) + to * Math.sin(part)) / Math.sin(STEP);
}

const widest = (rec: Row): number => (rec.foot === null ? rec.radius : CORNER * Math.max(...rec.foot.reach));

/** The room between two rows that stand on one body, m along the ground; below zero by as much as the one has to move to be clear of the other. */
export function groundBetween(bodyRadius: number, a: Row, b: Row): number {
  const out = (rec: Row): Vec3 => ({ x: Math.cos(rec.x) * Math.cos(rec.y), y: Math.cos(rec.x) * Math.sin(rec.y), z: Math.sin(rec.x) });
  const to = v3.scale(v3.sub(out(b), out(a)), bodyRadius + a.z);
  const far = v3.len(to) - widest(a) - widest(b);
  if (far > 0) return far;
  let best = -Infinity;
  for (const own of [a, b]) {
    const e = eastAt(own.y);
    const n = northAt(own.x, own.y);
    for (let k = 0; k < AXES; k++) {
      const d = v3.add(v3.scale(e, Math.cos(k * STEP)), v3.scale(n, Math.sin(k * STEP)));
      const seen = (rec: Row, sign: number): number => reachOf(rec, Math.atan2(sign * v3.dot(d, northAt(rec.x, rec.y)), sign * v3.dot(d, eastAt(rec.y))));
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

const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, k) => id === b[k]);
const sameTurn = (a: readonly number[] | undefined, b: readonly number[] | undefined): boolean => a === b || (a !== undefined && b !== undefined && a.every((x, k) => x === b[k]));
export const sameFoot = (a: Footing | null, b: Footing | null): boolean => a === b || (a !== null && b !== null && sameTurn(a.q, b.q) && a.reach.every((x, k) => x === b.reach[k]) && sameIds(a.on, b.on) && sameIds(a.by, b.by));

/** Farther apart than this, m, one carries the other no more (the footprints are measured to a decimetre). */
const CARRIES_WITHIN = 0.2;

/** The vessel that carries `rec` under the name `id`, as long as it stands under it; null when it is gone, moved away or flies. */
function carrier<R extends Row>(u: Rows<R>, rec: Row, id: string): R | null {
  const c = vesselOfRows(u.vessels, id);
  if (!c || c === rec || c.status === 'tombstone' || !c.landed || c.bodyId !== rec.bodyId) return null;
  return groundBetween(u.system.body(rec.bodyId).radius, c, rec) <= CARRIES_WITHIN ? c : null;
}

/** The names of what may keep `rec` where it stands: what bears it, and what it leans on. */
const heldBy = (rec: Row): readonly string[] => (rec.foot === null ? [] : [...rec.foot.on, ...rec.foot.by]);
const bearersOf = (rec: Row): readonly string[] => rec.foot?.on ?? [];

/** `rec` and all it stands on by `names`, down to the ground. */
function downFrom<R extends Row>(u: Rows<R>, rec: R, names: (rec: Row) => readonly string[]): Set<R> {
  const out = new Set([rec]);
  for (const r of out) {
    if (!r.landed) continue;
    for (const id of names(r)) {
      const c = carrier(u, r, id);
      if (c !== null) out.add(c);
    }
  }
  return out;
}

/** All that bears the weight of a vessel at rest, down to the ground. */
export const below = <R extends Row>(u: Rows<R>, rec: R): R[] => [...downFrom(u, rec, bearersOf)].filter((r) => r !== rec);

/** True for a vessel at rest whose support is not there any more, or hangs itself. (What stands on its pad is held by the pad.) */
export const hangs = <R extends Row>(u: Rows<R>, rec: R): boolean => rec.landed && rec.pad === null && [...downFrom(u, rec, heldBy)].some((r) => r.pad === null && heldBy(r).some((id) => carrier(u, r, id) === null));

/** The two are in one place and are not inside each other: they stand on each other or on one thing, or one hangs over the other and comes down on it. */
export function standTogether<R extends Row>(u: Rows<R>, a: R, b: R): boolean {
  if (!a.landed || !b.landed) return false;
  if (hangs(u, a) || hangs(u, b)) return true;
  const under = downFrom(u, a, heldBy);
  for (const c of downFrom(u, b, heldBy)) if (under.has(c)) return true;
  return false;
}

/** The pile `rec` belongs to, itself first: all it stands on, all that stands on any of it. What stands beside it, touching, is not of it. */
export function pileOf(u: Pick<UniverseCore, 'vessels' | 'system'>, rec: VesselRec): VesselRec[] {
  const pile = downFrom(u, rec, bearersOf);
  const carried = [...u.vessels.values()].filter((o) => o.status !== 'tombstone' && o.landed && o.bodyId === rec.bodyId && o.foot !== null && o.foot.on.length > 0);
  for (let n = 0; n < pile.size; ) {
    n = pile.size;
    for (const o of carried) if (!pile.has(o)) {
      const own = downFrom(u, o, bearersOf);
      if ([...own].some((c) => pile.has(c))) for (const x of own) pile.add(x);
    }
  }
  return [...pile];
}
