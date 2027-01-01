/** Where a vessel is at a tick, and what its row says of it. Nothing here moves an island. */
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { bears, comStateOf, type FarObject, FarSet, type Island, type IslandMember, orbitOf, railsStateAt, ROTATION_WARP_LIMIT } from '@/sim/island';
import { anyEngineBurning } from '@/sim/modules/engine';
import { makeOrbit, propagate } from '@/sim/orbit';
import { landed, standsAt } from '@/sim/support/hold';
import { isControllable, type PartRuntime, stagingInfo, structureOf, type Vessel } from '@/sim/vessel';
import type { NewVessel } from '../core';
import { type Footing, footprintOf, standing } from '../footprint';
import type { HostImpl } from '../host';
import { isCraft } from '../kinds';
import type { PortVessel } from '../port';
import { type Craft, TPS } from '../records';
import type { HostedIsland } from './api';
import type { Figures } from './documents';
import { farObject, islandOfMember } from './world';

/** What carries a vessel at rest, by name (`Footing`). */
export type Carriers = Pick<Footing, 'on' | 'by'>;

export const NOTHING: Carriers = { on: [], by: [] };

/** Somebody can command it, or could from its seat: an empty cabin is a craft, one whose crew is lost is none. */
export const canBeFlown = (v: Vessel): boolean => isControllable(v) || v.parts.some((p) => p.modules.some((m) => m.type === 'command' && m.crewAlive));

/**
 * THE EXTENT OF A VESSEL ABOUT ITS CENTRE OF MASS: THE ONE MEASURE OF THE DIRECTORY. A row holds the state of the vessel's CENTRE
 * OF MASS (the point that is on the conic), so its radius is that of a sphere about THAT point: the largest distance from it of any
 * point of any part's bound (`PartDef.bounds`: a cylinder about the part's own axis). It is the smallest sphere about the centre of
 * mass that holds those bounds, whatever the attitude, and nothing is added to it: a larger one would have two ships at rest side
 * by side refuse each other a warp for a contact that is mere proximity.
 * Every measure the directory makes on rows reads it (`VesselRec.radius`): the U5 pair, the place the range moves a vessel to, the
 * reach of the screening, the join distance and the armed margin of a copy. The island's own tests of its members (`Island.reach`,
 * its Armed tier) are spheres of `Structure.boundingRadius` about the origins: the two differ by less than the two vessels'
 * lengths, and neither is a bound of the other. The host hands the island's own measurement to the directory where the island
 * decided by it (`admit`, `reserve`).
 */
export function rowRadius(vessel: Vessel): number {
  const st = structureOf(vessel);
  const com = vessel.mp.com;
  // (Asked at every report of every member, 30 times a second: the value is a function of the structure, which is
  // a new object whenever the parts change, and of the centre of mass, which moves only while propellant flows. A
  // coasting vessel is answered from what was computed for it last: the same number, not a recomputed one.)
  const known = extents.get(st);
  if (known !== undefined && known.x === com.x && known.y === com.y && known.z === com.z) return known.radius;
  const { parts } = vessel;
  // (The part that reached farthest last time first: while a stage burns most of the others need no more than a look.)
  let farthest = known?.farthest ?? 0;
  let radius = parts.length > 0 ? reachFrom(com, parts[farthest]!) : 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (i === farthest || cannotReach(com, p, radius)) continue;
    const reach = reachFrom(com, p);
    if (reach <= radius) continue;
    radius = reach;
    farthest = i;
  }
  if (known !== undefined) {
    known.x = com.x;
    known.y = com.y;
    known.z = com.z;
    known.radius = radius;
    known.farthest = farthest;
  } else extents.set(st, { x: com.x, y: com.y, z: com.z, radius, farthest });
  return radius;
}

/** The farthest point of a part from the centre of mass, m: in the part's own frame, that of a cylinder about the frame's Y axis is on the rim of one of its two ends, on the side away from the point. */
function reachFrom(com: Vec3, { def: { bounds: b }, pos, rot }: PartRuntime): number {
  const at = quat.rotateInv(rot, v3.sub(com, pos));
  return Math.hypot(Math.hypot(at.x, at.z) + b.radius, Math.max(Math.abs(at.y - b.yMin), Math.abs(at.y - b.yMax)));
}

/** No point of a part is farther than its origin is and the farthest point of it from that. (A hair more, for the rounding of both.) */
function cannotReach(com: Vec3, { def: { bounds: b }, pos }: PartRuntime, radius: number): boolean {
  const x = com.x - pos.x;
  const y = com.y - pos.y;
  const z = com.z - pos.z;
  const high = Math.max(Math.abs(b.yMin), Math.abs(b.yMax));
  return Math.sqrt(x * x + y * y + z * z) + Math.sqrt(b.radius * b.radius + high * high) < radius * (1 - 1e-9);
}

/** The extent last computed for a structure, with the centre of mass it was computed about (`rowRadius`). */
export const extents = new WeakMap<object, { x: number; y: number; z: number; radius: number; farthest: number }>();

/** The seats taken in a vessel, and the delta-v its stages have left (in vacuum: the same wherever it is). */
export function figuresOf(vessel: Vessel, env: VesselEnvironment): Figures {
  const crew = vessel.parts.reduce((n, p) => n + (p.command?.crew.length ?? 0), 0);
  return [crew, stagingInfo(vessel, env).reduce((sum, s) => sum + s.deltaVVac, 0)];
}

// ------------------------------------------------------------------------- vessels of the directory

/** The crafts of a vessel as the directory stores them. */
export function craftsOf(host: HostImpl, vessel: Vessel): Craft[] {
  const authority = isControllable(vessel);
  return vessel.crafts.map((c, i) => ({
    craftId: c.craftId,
    parent: c.parent,
    ownerId: host.ownerOf ? host.ownerOf(vessel, c.craftId) : c.ownerId,
    vehicleId: c.vehicleId,
    name: c.name,
    // Command AUTHORITY (the island's `controllable`: living crew in a command part, or remote avionics), which is what tells a
    // ship from debris for every tier.
    command: authority && vessel.parts.some((p) => p.craft === i && p.modules.some((m) => m.type === 'command')),
    station: false,
    advanceLimit: null,
    abandonedBy: null,
    joinedTick: c.joinedTick,
  }));
}

export function vesselKind(host: HostImpl, vessel: Vessel, crafts: readonly Craft[]): NewVessel['kind'] {
  if (crafts.some((c) => isCraft(host.u, c))) return crafts.length > 1 ? 'assembly' : 'ship';
  return landed(vessel) ? 'wreck' : 'debris';
}

/** The state of a vessel given in BCI of `bodyId` at `tick`, as a row holds it: at rest (latitude, longitude, altitude) or the centre of mass on its coast. */
export function rowState(host: HostImpl, vessel: Vessel, bodyId: string, r: Vec3, v: Vec3, tick: number, carriers: Carriers = NOTHING): { landed: boolean; r: Vec3; v: Vec3; foot: Footing | null } {
  if (landed(vessel)) {
    const turned = host.frames.orientAt(bodyId, tick / TPS);
    const fixed = quat.rotateInv(turned, r);
    const radius = v3.len(fixed);
    const lat = Math.asin(fixed.z / radius);
    const lon = Math.atan2(fixed.y, fixed.x);
    const q = standsAt(vessel)?.q ?? quat.mul(quat.conj(turned), vessel.q);
    const foot = { reach: footprintOf(vessel, q, lat, lon), on: carriers.on, by: carriers.by, q: standing(q) };
    return { landed: true, r: { x: lat, y: lon, z: radius - host.frames.info(bodyId).radius }, v: { x: 0, y: 0, z: 0 }, foot };
  }
  const com = comStateOf(vessel);
  return { landed: false, r: v3.add(r, v3.sub(com.r, vessel.r)), v: v3.add(v, v3.sub(com.v, vessel.v)), foot: null };
}

/** What carries a member at rest: the members its island sees under it, and what carried it before and has left the island (it stands there still, or the row says that it does not: `hangs`). */
export function carriersOf(host: HostImpl, island: Island, vessel: Vessel): Carriers {
  if (!landed(vessel)) return NOTHING;
  const now = island.carriersOf(vessel.id);
  const was = host.u.vessels.get(vessel.id)?.foot ?? NOTHING;
  const kept = (ids: readonly string[], had: readonly string[]): readonly string[] => {
    const left = had.filter((id) => !island.member(id));
    // (Most stand on nothing: thousands of rows share the one empty list.)
    return left.length > 0 ? [...ids, ...left].sort() : ids.length > 0 ? ids : NOTHING.on;
  };
  return { on: kept(now.on, was.on), by: kept(now.by, was.by) };
}

/** What carries a vessel at rest that enters by value at `tick`, among what rests near it at that time: what stands there on another day bears nothing. */
export function carriersNear(host: HostImpl, vessel: Vessel, bodyId: string, tick: number): Carriers {
  const h = standsAt(vessel);
  if (h === null) return NOTHING;
  const near = host.u.resting.nearFixed(bodyId, h.p, rowRadius(vessel) + host.u.resting.widestOn(bodyId) + 1);
  const out: { on: string[]; by: string[] } = { on: [], by: [] };
  const live = host.u.liveTick();
  for (const id of near.sort()) {
    if (Math.max(live, host.u.vessels.get(id)!.headTick) !== Math.max(live, tick)) continue;
    const other = farObject(host, id)?.object.vessel ?? islandOfMember(host, id)?.island.member(id)?.vessel;
    const how = other !== undefined && other !== vessel && other.hold !== null ? bears(other, vessel) : null;
    if (how !== null) (how === 'weight' ? out.on : out.by).push(id);
  }
  return out;
}

export function inAir(host: HostImpl, bodyId: string, r: Vec3, ut: number): boolean {
  const atm = host.frames.base(bodyId).def.atmosphere;
  return atm !== null && atm !== undefined && host.frames.altitudeAt(bodyId, r, ut) < atm.simTop;
}

/**
 * The state of a far object at `tick` for a comparison with states of that tick, WITHOUT bringing the object there: on its conic,
 * the conic's state at the tick (its vessel's own `r`, `v` are where it was last brought to, by whoever asked last: no decision may
 * read them); anything else as the far set says (`FarSet.stateAt`).
 */
export function farStateAt(far: FarSet, o: FarObject, tick: number): { r: Vec3; v: Vec3 } {
  const vessel = o.vessel;
  if (o.tier === 'rails' && o.orbit !== null && !o.waiting && vessel.hold === null) {
    // (The centre of mass on the conic, and the vessel's origin from it as `setFromCom` puts it.)
    const s = railsStateAt(o.orbit, tick / TPS);
    const com = vessel.mp.com;
    return { r: v3.sub(s.r, quat.rotate(vessel.q, com)), v: v3.sub(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))) };
  }
  // (Held on its body: where the body has carried it at the tick, which is its anchor's to say.)
  if (vessel.hold !== null && !o.waiting && !o.removed) far.sync(o, tick);
  return far.stateAt(o, tick);
}

/**
 * THE STATE OF A MEMBER OF AN ISLAND AT `tick`, FOR A COMPARISON WITH STATES OF THAT TICK, WITHOUT MOVING THE ISLAND. The islands
 * of one clock do not stand at one tick: an island that rests stands where its last landing left it, and whoever measures against
 * it must measure where it IS at the tick asked for. At the island's own tick: its state. A member on a conic: the conic's state,
 * the vessel's origin from its centre of mass as `setFromCom` puts it. A member at rest: where its body has carried it. `exact`
 * false: a member the island integrates has no state but at the island's tick (it is the caller's to allow for the difference).
 * A FREE MEMBER THAT NOTHING ACTS ON AND THAT HAS NO CONIC YET (an engine has just stopped, and the island rests before anything
 * advances it) is on THE CONIC THROUGH ITS CENTRE OF MASS AT THE TICK THE ISLAND STANDS AT, the one the island's next rails advance
 * puts it on. That state is given, exact: taken where it stood, two such craft would come inside the join distance unseen.
 */
export function memberStateAt(host: HostImpl, h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; exact: boolean } {
  const island = h.island;
  const vessel = m.vessel;
  const s = island.stateOf(vessel.id)!;
  if (island.tick === tick) return { r: s.r, v: s.v, exact: true };
  if (m.orbit !== null && vessel.hold === null) {
    const at = railsStateAt(m.orbit, tick / TPS);
    const com = vessel.mp.com;
    return { r: v3.sub(at.r, quat.rotate(vessel.q, com)), v: v3.sub(at.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))), exact: true };
  }
  if (landed(vessel)) {
    // (At rest on its body: the place is fixed in the body's frame, and the body turns.)
    const fixed = quat.rotateInv(host.frames.orientAt(island.bodyId, island.ut), s.r);
    const at = (ut: number): Vec3 => quat.rotate(host.frames.orientAt(island.bodyId, ut), fixed);
    const ut = tick / TPS;
    const half = 0.5;
    return { r: at(ut), v: v3.scale(v3.sub(at(ut + half), at(ut - half)), 1 / (2 * half)), exact: true };
  }
  // (Asked of the member alone, `Island.integrationCause`: one look at its own environment, whatever the island holds
  // beside it. A burning engine is the common cause and is read off the vessel first.)
  if (!anyEngineBurning(vessel) && island.integrationCause(vessel.id) === null) {
    // ITS ORIGIN, NOT ONLY ITS CENTRE OF MASS: a craft that turns while its island rests carries its origin round its centre of
    // mass, and what is called exact here is taken as the craft's place.
    const c = carriedTo(host, h, m, tick);
    return { r: c.r, v: c.v, exact: true };
  }
  return { r: s.r, v: s.v, exact: false };
}

/**
 * A FREE MEMBER THAT NOTHING ACTS ON, CARRIED FROM ITS ISLAND'S TICK TO `tick` AS THE ISLAND'S OWN RAILS ADVANCE
 * WOULD LAND IT (`Island.advanceTo`, `enterRailsWarp`): its centre of mass on its conic (the member's own, or the
 * conic through its state at the island's tick), its attitude turned, its origin round its centre of mass with
 * the attitude. One computation for whoever draws it (`memberShownAt`) and whoever measures it (`memberStateAt`).
 */
export function carriedTo(host: HostImpl, h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; q: Quat } {
  const island = h.island;
  const vessel = m.vessel;
  // ITS ATTITUDE AT THE TICK, as the island's own advance leaves it: a vessel that is really turning is carried on at its body
  // rate, a slow residual rate is stopped, and one whose SAS holds a direction does not turn. The vessel's ORIGIN goes round its
  // centre of mass with it. On its conic already the island has decided (`trackHold`, and a rate it stopped is zero); before that
  // it is decided here by the island's bound, and a pilot's SAS in a mode that holds a direction is taken to hold it (only the
  // island can ask how far off the craft points).
  const rate = v3.len(vessel.w);
  const turning = m.orbit !== null ? !m.trackHold && rate > 0 : rate >= ROTATION_WARP_LIMIT && !(m.pilot !== null && vessel.sas.enabled && vessel.sas.mode !== 'stability');
  const q = turning ? quat.normalize(quat.mul(vessel.q, quat.fromRotVec(v3.scale(vessel.w, (tick - island.tick) / TPS)))) : vessel.q;
  // ITS CENTRE OF MASS ON ITS CONIC: the member's own, or the conic through its state at the island's tick.
  const com = vessel.mp.com;
  let orbit = m.orbit;
  if (orbit === null) {
    const s = island.stateOf(vessel.id)!;
    orbit = orbitOf(host.frames, island.bodyId, { r: v3.add(s.r, quat.rotate(vessel.q, com)), v: v3.add(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))) }, island.ut);
  }
  const at = railsStateAt(orbit, tick / TPS);
  return { r: v3.sub(at.r, quat.rotate(q, com)), v: turning ? v3.sub(at.v, quat.rotate(q, v3.cross(vessel.w, com))) : at.v, q };
}

/**
 * WHERE A MEMBER IS AT `tick`, AND HOW IT IS TURNED, FOR WHOEVER DRAWS IT (the near tier of another session): `memberStateAt`, and
 * a free member the island integrates CARRIED ON from the island's tick along the conic through its centre of mass there. For an
 * island under thrust that stands a step behind the tick asked for it is the osculating conic over that step (0.3 mm a tick at 1
 * g). Drawn where it stood, the craft would slide back along its orbit at orbital speed. The merge rule and the approach horizon
 * allow for a state that is not exact themselves (`memberStateAt`).
 */
export function memberShownAt(host: HostImpl, h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; q: Quat } {
  const island = h.island;
  const vessel = m.vessel;
  if (island.tick === tick || landed(vessel)) {
    const s = memberStateAt(host, h, m, tick);
    return { r: s.r, v: s.v, q: vessel.q };
  }
  return carriedTo(host, h, m, tick);
}

/** The state of a passive row about `bodyId` at `tick` on its committed coast; null when it is not about that body there, or not computed. */
export function passiveStateAt(host: HostImpl, rec: PortVessel, bodyId: string, tick: number): { r: Vec3; v: Vec3 } | null {
  const u = host.u;
  if (rec.landed) {
    if (rec.bodyId !== bodyId) return null;
    const s = u.stateAt(rec, tick);
    if (!s) return null;
    const about = u.system.stateRoot(bodyId, tick / TPS);
    return { r: v3.sub(s.r, about.r), v: v3.sub(s.v, about.v) };
  }
  if (u.shells.get(rec.bodyId)?.has(rec.id)) {
    // A closed orbit that is clear for ever: one conic, evaluated without keeping a chain for it.
    if (rec.bodyId !== bodyId) return null;
    const at = propagate(makeOrbit(bodyId, u.system.body(bodyId).mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), tick / TPS);
    return { r: at.r, v: at.v };
  }
  const s = u.localState(rec, tick);
  return s && s.bodyId === bodyId ? { r: s.r, v: s.v } : null;
}
