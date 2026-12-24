/**
 * A CRAFT AS A DOCUMENT, AND THE CRAFT AGAIN. A document names the vehicle and says only what of the craft is not as its file
 * says, so a later build makes it from its own definitions: heavier, stronger or with a new door. What a craft holds only while it
 * flies (a queue of delayed actions, a joint's stress) is not in it.
 *
 * Everything is placed in the axes of the craft's root part, whether that part still stands or not.
 */
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type LendPolicy } from '@/core/contracts/net';
import type { CraftDoc, LinkDoc, PartDoc } from '@/core/contracts/settlement';
import { DEFAULT_ACCESS } from '@/core/contracts/things';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { placeModules } from '../modules';
import { moduleBlocks, setModuleBlocks } from '../modules/document';
import { buildVehicle, createCraft, createPart } from '../vessel/assemble';
import { setRooted } from '../vessel/ident';
import { partMass } from '../vessel/massProps';
import { ruinIn, ruinOf, ruinPart } from '../vessel/ruin';
import { INITIAL_PART_TEMP, type CraftRuntime, type PartRuntime, type Vessel } from '../vessel/types';
import type { BuiltCraft } from './build';

/** Temperatures nearer than this to the starting one are the starting one, K. */
const TEMP_NEAR = 1;
/** A part is where the vehicle's file puts it when it is this near, m and as a component of its attitude. */
const PLACE_NEAR = 1e-6;

// ------------------------------------------------------------------------------------------- the vehicle's own parts

/** The parts a vehicle's file hangs under a root, as new, in the axes of that root; parents before children. */
interface Pattern {
  parts: readonly PartRuntime[];
  at: ReadonlyMap<string, number>;
}

const patterns = new WeakMap<DefLibrary, WeakMap<VehicleDef, Map<string, Pattern | null>>>();

/** Null for a vehicle these definitions cannot make. */
function patternOf(defs: DefLibrary, vehicle: VehicleDef, root: string): Pattern | null {
  let byVehicle = patterns.get(defs);
  if (byVehicle === undefined) patterns.set(defs, (byVehicle = new WeakMap()));
  let byRoot = byVehicle.get(vehicle);
  if (byRoot === undefined) byVehicle.set(vehicle, (byRoot = new Map()));
  let pattern = byRoot.get(root);
  if (pattern === undefined) byRoot.set(root, (pattern = newPattern(defs, vehicle, root)));
  return pattern;
}

function newPattern(defs: DefLibrary, vehicle: VehicleDef, root: string): Pattern | null {
  if (ruinIn(vehicle) !== null) return patternFrom([createPart(vehicle.parts[0]!.id, ruinPart(vehicle.parts[0]!.def)!, '')], 0);
  let parts: PartRuntime[];
  try {
    parts = buildVehicle(defs.vehicles[vehicle.id] === vehicle ? defs : { ...defs, vehicles: { [vehicle.id]: vehicle } }, vehicle.id, { craftId: 'pattern' }).parts;
  } catch {
    return null;
  }
  // (A craft whose root the vehicle no longer has, or that lost a root made later, is made of the vehicle's first tree.)
  return patternFrom(parts, Math.max(0, parts.findIndex((p) => p.instanceId === root)));
}

function patternFrom(all: readonly PartRuntime[], root: number): Pattern {
  const index = new Map<number, number>([[root, 0]]);
  const r = all[root]!;
  const parts: PartRuntime[] = [{ ...r, craft: 0, parent: -1, pos: v3.zero(), rot: quat.identity() }];
  all.forEach((p, i) => {
    const parent = index.get(p.parent);
    if (parent === undefined || i === root) return;
    index.set(i, parts.length);
    parts.push({ ...p, craft: 0, parent, ...within(r, p) });
  });
  return { parts, at: new Map(parts.map((p, i) => [p.instanceId, i])) };
}

type Placed = Pick<PartRuntime, 'pos' | 'rot'>;
const straight = (q: Quat): boolean => q.x === 0 && q.y === 0 && q.z === 0;

/** `p` in the axes of `frame`; to the bit where they are the same axes. */
function within(frame: Placed, p: Placed): Placed {
  const d = v3.sub(p.pos, frame.pos);
  if (straight(frame.rot)) return { pos: plain(d), rot: quat.clone(p.rot) };
  const back = quat.conj(frame.rot);
  return { pos: plain(quat.rotate(back, d)), rot: quat.normalize(quat.mul(back, p.rot)) };
}

/** Where a thing placed in `frame` is in the axes `frame` is given in. */
function outOf(frame: Placed, p: Placed): Placed {
  if (straight(frame.rot)) return { pos: plain(v3.add(frame.pos, p.pos)), rot: quat.clone(p.rot) };
  return { pos: plain(v3.add(frame.pos, quat.rotate(frame.rot, p.pos))), rot: quat.normalize(quat.mul(frame.rot, p.rot)) };
}

/** No negative zero: JSON has none, and what is read back has to be what was written. */
const plain = (v: Vec3): Vec3 => ({ x: v.x + 0, y: v.y + 0, z: v.z + 0 });
const plainNumber = (x: number): number => x + 0;

const near = (a: Placed, b: Placed): boolean => v3.len(v3.sub(a.pos, b.pos)) <= PLACE_NEAR && 1 - Math.abs(a.rot.x * b.rot.x + a.rot.y * b.rot.y + a.rot.z * b.rot.z + a.rot.w * b.rot.w) <= PLACE_NEAR;

// ----------------------------------------------------------------------------------------------------- writing

export interface Holding {
  /** Absent: who had it when it was launched, which is all the sim keeps. */
  owner?: CraftDoc['owner'];
  access?: CraftDoc['access'];
  placedBy?: CraftDoc['placedBy'];
}

/** The document of craft `craft` of a vessel. `held`: what the sim does not know of it. */
export function craftDocOf(defs: DefLibrary, vessel: Vessel, craft: number, held: Holding = {}): CraftDoc {
  const c = vessel.crafts[craft]!;
  const own = vessel.parts.filter((p) => p.craft === craft);
  const who = {
    owner: held.owner !== undefined ? held.owner : c.ownerId,
    access: held.access ?? c.vehicle.access ?? DEFAULT_ACCESS[c.vehicle.kind] ?? DEFAULT_ACCESS.launcher,
    craft: c.craftId,
    name: c.name,
    placedBy: held.placedBy !== undefined ? held.placedBy : c.ownerId,
  };
  const ruin = ruinIn(c.vehicle);
  if (ruin !== null) return { ...ruin.doc, ...who };

  const pattern = patternOf(defs, c.vehicle, c.root);
  const frame = rootFrame(pattern, vessel, own, c.root);
  const nameOf = (p: PartRuntime): string | null => (p.parent < 0 ? null : vessel.parts[p.parent]!.instanceId);
  const standing = new Set(own.map((p) => p.instanceId));
  const parts: Record<string, PartDoc> = {};
  for (const t of pattern?.parts ?? []) if (!standing.has(t.instanceId)) parts[t.instanceId] = { gone: true };
  for (const p of own) {
    const at = within(frame, p);
    const t = pattern?.parts[pattern.at.get(p.instanceId) ?? -1];
    const doc: PartDoc = {};
    let like = t;
    if (t !== undefined) {
      const on = t.parent < 0 ? null : pattern!.parts[t.parent]!.instanceId;
      const due = on !== null && standing.has(on) ? on : null;
      const has = nameOf(p);
      if (p.def.id !== t.def.id || p.panel !== null || p.stageGroup !== t.stageGroup || (has !== due && has !== null) || !near(at, t)) like = undefined;
      else if (has !== due) doc.loose = true;
    }
    if (like === undefined) {
      doc.made = { def: p.def.id, group: p.stageGroup, on: nameOf(p), p: v3.toTuple(at.pos), q: tupleOf(at.rot), ...(p.panel ? { panel: [p.panel.index, p.panel.count] as [number, number] } : {}) };
      like = asMade(p.instanceId, p.def, p.stageGroup, c.vehicle);
    }
    describe(p, like, doc);
    if (Object.keys(doc).length > 0) parts[p.instanceId] = doc;
  }
  const policy = DEFAULT_UNIVERSE_RULES.docking.defaultLendPolicy;
  const first = pattern?.parts.find((t) => standing.has(t.instanceId) && !parts[t.instanceId]?.made)?.instanceId ?? Object.keys(parts).find((id) => parts[id]!.made);
  return {
    ...who,
    vehicle: c.vehicleId,
    ...(defs.vehicles[c.vehicleId] !== c.vehicle ? { design: c.vehicle } : {}),
    parent: c.parent,
    root: c.root,
    ...(c.solo !== undefined ? { solo: c.solo } : {}),
    nextStage: c.nextStage,
    parts,
    ...(c.joinedTick !== 0 ? { joined: c.joinedTick } : {}),
    ...(samePolicy(c.policy, policy) ? {} : { lends: c.policy }),
    last: extentOf(own),
    ...(first !== own[0]?.instanceId ? { first: own[0]!.instanceId } : {}),
  };
}

const tupleOf = (q: Quat): ReturnType<typeof quat.toTuple> => [plainNumber(q.x), plainNumber(q.y), plainNumber(q.z), plainNumber(q.w)];
const samePolicy = (a: LendPolicy, b: LendPolicy): boolean => JSON.stringify([a.lendAttitude, a.lendEngines, a.lendPropellant, a.helm]) === JSON.stringify([b.lendAttitude, b.lendEngines, b.lendPropellant, b.helm]);

/** The axes of the craft's root part in the vessel's; of a root that is gone, from a part that still hangs where the file puts it; else those of its first part. */
function rootFrame(pattern: Pattern | null, vessel: Vessel, own: readonly PartRuntime[], root: string): Placed {
  const stands = own.find((p) => p.instanceId === root);
  if (stands !== undefined) return stands;
  for (const p of own) {
    const t = pattern?.parts[pattern.at.get(p.instanceId) ?? -1];
    if (t === undefined || t.def.id !== p.def.id) continue;
    const rot = straight(t.rot) ? quat.clone(p.rot) : quat.normalize(quat.mul(p.rot, quat.conj(t.rot)));
    return { rot, pos: v3.sub(p.pos, quat.rotate(rot, t.pos)) };
  }
  return own[0] ?? vessel.parts[0] ?? { pos: v3.zero(), rot: quat.identity() };
}

/** What of a part is not as new. */
function describe(p: PartRuntime, as: PartRuntime, doc: PartDoc): void {
  (p.def.resources ?? []).forEach((r, k) => {
    if (p.resources[k] !== as.resources[k]) (doc.res ??= {})[r.resource] = plainNumber(p.resources[k]!);
  });
  if (p.wear !== 0) doc.damage = p.wear;
  if (p.temps.some((t) => Math.abs(t - INITIAL_PART_TEMP) > TEMP_NEAR)) doc.temp = p.temps.map(plainNumber);
  const state = moduleBlocks(p);
  if (Object.keys(state).length > 0) doc.state = state;
  if (p.command !== null) {
    if (JSON.stringify(p.command.crew) !== JSON.stringify(as.command?.crew ?? [])) doc.crew = p.command.crew.map((s) => ({ seat: s.seat, name: s.name }));
    if (p.command.gDose !== 0) doc.dose = p.command.gDose;
  }
  if (p.originCraft !== undefined && p.originName !== undefined) doc.origin = [p.originCraft, p.originName];
  if (p.rooted !== undefined) doc.rooted = p.rooted;
}

/** Mass and box of the parts of a craft, by the envelope of each. */
function extentOf(own: readonly PartRuntime[]): NonNullable<CraftDoc['last']> {
  const min: Vec3Tuple = [Infinity, Infinity, Infinity];
  const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
  let kg = 0;
  for (const p of own) {
    kg += partMass(p);
    const { radius, yMin, yMax } = p.def.bounds;
    const { pos, rot } = within(own[0]!, p);
    const axis = v3.toTuple(quat.rotate(rot, { x: 0, y: 1, z: 0 }));
    const o = v3.toTuple(pos);
    for (let k = 0; k < 3; k++) {
      const a = axis[k]!;
      const rim = radius * Math.sqrt(Math.max(0, 1 - a * a));
      min[k] = Math.min(min[k]!, o[k]! + Math.min(a * yMin, a * yMax) - rim);
      max[k] = Math.max(max[k]!, o[k]! + Math.max(a * yMin, a * yMax) + rim);
    }
  }
  const cm = (x: number): number => Math.round(x * 100) / 100 + 0;
  return { kg: Math.round(kg), min: [cm(min[0]), cm(min[1]), cm(min[2])], max: [cm(max[0]), cm(max[1]), cm(max[2])] };
}

function asMade(id: string, def: PartDef, group: string, vehicle: VehicleDef): PartRuntime {
  const p = createPart(id, def, group);
  placeModules(p, 0, vehicle);
  return p;
}

// ----------------------------------------------------------------------------------------------------- reading

/** A craft by the definitions of this build. `dropped`: what the document names and they do not have. */
export interface ReadCraft extends BuiltCraft {
  dropped: string[];
}

export function buildCraft(defs: DefLibrary, doc: CraftDoc, links: LinkDoc[] = []): ReadCraft {
  const dropped: string[] = [];
  const vehicle = (doc.design as VehicleDef | undefined) ?? (Object.hasOwn(defs.vehicles, doc.vehicle) ? defs.vehicles[doc.vehicle] : undefined);
  const pattern = vehicle === undefined ? null : patternOf(defs, vehicle, doc.root);
  if (vehicle === undefined || pattern === null) return ruined(defs, doc, links, [doc.vehicle]);

  const said = doc.parts;
  const says = (id: string): PartDoc | undefined => (Object.hasOwn(said, id) ? said[id] : undefined);
  const parts: PartRuntime[] = [];
  const at = new Map<string, number>();
  const put = (p: PartRuntime, as: PartRuntime, parent: number): void => {
    at.set(p.instanceId, parts.length);
    p.parent = parent;
    apply(p, as, says(p.instanceId));
    parts.push(p);
  };
  // (Under a root that came into being after the launch the file hangs nothing.)
  if (says(doc.root)?.made === undefined) {
    for (const t of pattern.parts) {
      const d = says(t.instanceId);
      if (d?.gone || d?.made) continue;
      const on = t.parent < 0 ? undefined : pattern.parts[t.parent]!.instanceId;
      put(newLike(t, vehicle), t, d?.loose || on === undefined ? -1 : (at.get(on) ?? -1));
    }
  }
  const waiting = Object.entries(said).filter(([, d]) => d.made && !d.gone);
  while (waiting.length > 0) {
    // Whatever hangs on a part that is there; when nothing does, the first of them hangs on nothing.
    const next = Math.max(0, waiting.findIndex(([, { made }]) => made!.on === null || at.has(made!.on)));
    const [id, { made }] = waiting.splice(next, 1)[0]!;
    const def = Object.hasOwn(defs.parts, made!.def) ? defs.parts[made!.def] : undefined;
    if (def === undefined) {
      dropped.push(`${doc.vehicle}/${id}: ${made!.def}`);
      continue;
    }
    const as = asMade(id, def, made!.group, vehicle);
    const p = newLike(as, vehicle);
    p.pos = v3.fromTuple(made!.p);
    p.rot = quat.fromTuple(made!.q);
    p.panel = made!.panel ? { index: made!.panel[0], count: made!.panel[1] } : null;
    put(p, as, made!.on === null ? -1 : (at.get(made!.on) ?? -1));
  }
  if (parts.length === 0) return ruined(defs, doc, links, [...dropped, doc.vehicle]);
  for (const [id, d] of Object.entries(said)) if (!d.gone && !at.has(id) && !d.made) dropped.push(`${doc.vehicle}/${id}`);

  const craft = craftOf(doc, vehicle);
  if (doc.first !== undefined) lead(parts, at.get(doc.first) ?? 0);
  for (const p of parts) {
    const rooted = says(p.instanceId)?.rooted;
    if (rooted !== undefined) setRooted(craft, p, rooted);
  }
  return { parts, craft, dropped };
}

/** Part `i`, which hangs on nothing, goes to the head of the list. */
function lead(parts: PartRuntime[], i: number): void {
  const p = parts[i]!;
  if (i === 0 || p.parent >= 0) return;
  parts.splice(i, 1);
  parts.unshift(p);
  for (const q of parts) if (q.parent >= 0) q.parent = q.parent === i ? 0 : q.parent < i ? q.parent + 1 : q.parent;
}

function ruined(defs: DefLibrary, doc: CraftDoc, links: LinkDoc[], dropped: string[]): ReadCraft {
  const vehicle = ruinOf(doc, links);
  return { parts: patternOf(defs, vehicle, doc.root)!.parts.map((t) => newLike(t, vehicle)), craft: craftOf(doc, vehicle), dropped };
}

function craftOf(doc: CraftDoc, vehicle: VehicleDef): CraftRuntime {
  const craft = createCraft(vehicle, { craftId: doc.craft, ownerId: doc.owner, name: doc.name, root: doc.root, joinedTick: doc.joined ?? 0, ...(doc.lends ? { policy: doc.lends } : {}) });
  craft.parent = doc.parent;
  if (doc.solo !== undefined) craft.solo = doc.solo;
  craft.nextStage = Math.min(doc.nextStage, vehicle.stages.length);
  return craft;
}

/** A new part where `t` is, with what the vehicle's file puts in it. */
function newLike(t: PartRuntime, vehicle: VehicleDef): PartRuntime {
  return { ...asMade(t.instanceId, t.def, t.stageGroup, vehicle), pos: v3.clone(t.pos), rot: quat.clone(t.rot), resources: t.resources.slice() };
}

function apply(p: PartRuntime, as: PartRuntime, d: PartDoc | undefined): void {
  if (d === undefined) return;
  (p.def.resources ?? []).forEach((r, k) => {
    const kg = d.res && Object.hasOwn(d.res, r.resource) ? d.res[r.resource]! : null;
    // (A tank a later build made smaller holds what it can.)
    if (kg !== null) p.resources[k] = Math.min(kg, Math.max(r.capacity, as.resources[k]!));
  });
  p.wear = d.damage ?? 0;
  if (d.temp && d.temp.length === p.temps.length) p.temps = d.temp.slice();
  if (d.state) setModuleBlocks(p, d.state);
  if (p.command !== null) {
    if (d.crew) p.command.crew = d.crew.map((s) => ({ ...s }));
    p.command.gDose = d.dose ?? 0;
  }
  if (d.origin) [p.originCraft, p.originName] = d.origin;
}
