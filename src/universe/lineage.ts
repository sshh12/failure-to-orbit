/**
 * Ids, tombstones and lineage of vessels that dock, undock and shed pieces.
 *
 *   one launched craft          vesselId = craftId: one row per id for ever; a tombstone while docked,
 *                               reopened when the craft undocks alone
 *   two or more craft           `a~<lowest vessel id of the two that first docked>~<tick>`, kept while craft
 *                               join; when two assemblies dock the base's id is kept
 *   pieces after an undock      each single craft: the vessel id of that craft alone; the piece with the
 *                               most craft (tie: the lowest craft id) keeps the assembly id if it still
 *                               has two or more; every other multi-craft piece `a~<its lowest craft id>~<tick>`
 *
 * A tombstone keeps its worldline up to the tick of the operation, so a viewer behind a dock still sees two
 * recorded echoes; whatever pointed at an id follows `mergedInto` (`UniverseCore.vessel`).
 */
import type { PrincipalId } from '@/core/contracts/ids';
import type { CensusKind } from '@/core/contracts/net';
import type { ShipEnd } from '@/core/contracts/universe';
import type { Vec3 } from '@/core/math/vec3';
import { assemblyId, isAssemblyId } from '@/sim/vessel';
import type { UniverseCore } from './core';
import { handOver } from './islands';
import { isCraft } from './kinds';
import { inheritRange } from './range';
import type { Footing } from './footprint';
import type { Craft, IslandRec, VesselRec } from './records';
import { mayInteract } from './solid';

/** A vessel that comes into being inside an island (a staged piece, a fragment, a piece after an undock). */
export interface BornVessel {
  id: string;
  kind: CensusKind;
  crafts: Craft[];
  bodyId: string;
  landed: boolean;
  r: Vec3;
  v: Vec3;
  radius: number;
  massKg: number;
  foot?: Footing | null;
}

/** What an advance of an island did to one of its ships. */
export interface ShipBreak {
  craftId: string;
  /** What broke it; null: nothing did, and the part that commands it left in another piece. */
  cause: 'burnedUp' | 'collision' | 'impact' | 'destroyed' | 'crewLost' | null;
  /** The craft the ship can be flown as from here: itself, or a piece of it; null: none, and the ship has ended. */
  goesOn: string | null;
}

/** A row the directory holds (it was entered, or reopened, a moment ago) becomes a vessel of an island, handed over at the island's tick. */
export function enterIsland(u: UniverseCore, island: IslandRec, rec: VesselRec, attended: boolean): void {
  const clock = u.clockOf(island.clockId);
  u.unindexPassive(rec);
  u.passiveCount--;
  rec.status = attended ? 'attended' : 'unattended';
  rec.clockId = island.clockId;
  clock?.vessels.add(rec.id);
  island.vessels.add(rec.id);
  handOver(u, rec, island, island.tick);
  u.writeRow(rec);
}

/**
 * THE ROW OF A VESSEL WHOSE CRAFT ENDED WHILE ITS PARTS LIVE ON (a weld of debris: `weld`): A TOMBSTONE THAT NO
 * VESSEL EVER BEARS AGAIN. A tombstone is otherwise a row its own craft may come back to: a craft that a dock
 * absorbed reopens its row when it leaves alone, an assembly's id is a function of ids and a tick. A welded
 * piece's craft does not come back, and its row is the one record of where its parts went (`mergedInto`): whatever
 * pointed at the id follows it. A piece that breaks off later under the same root part is issued the next generation,
 * `<id>~2`, because the part's count goes with it; the directory holds the same line on its own records, whoever says
 * otherwise. Stated in the row itself, in the members a store already keeps: it names the vessel its parts went
 * into and AN EMPTY LIST of what it became.
 */
export function isRetired(rec: { readonly status: VesselRec['status']; readonly mergedInto: string | null; readonly splitInto: readonly string[] | null }): boolean {
  return rec.status === 'tombstone' && rec.mergedInto !== null && rec.splitInto !== null && rec.splitInto.length === 0;
}

/**
 * A vessel is born inside an island at the island's tick. THE ID IS THE ISLAND'S TO SAY (it issues the ids of what
 * a division brings into being and remembers what it retired; a replay issues the same): the directory takes it
 * as it is. A tombstone under that id is the row of the same craft come back (a craft that a dock absorbed and a
 * break freed) and is reopened; A ROW A WELD RETIRED IS NOT (`isRetired`): the birth is refused (null) and said
 * (a `log` effect), and the lineage of the welded piece stands.
 * AN ID THE DIRECTORY ISSUED BEFORE IS NEVER ENTERED AGAIN FOR A BIRTH (review 3 of contact-docking,
 * finding 1: an island can offer one - the island's fault, its cure contact's), NOR ONE WHOSE ROW STANDS (another
 * vessel's): REFUSED WITHOUT A THROW (null, and said), as every refusal of a rule. Until F20 the first threw out of
 * `addVessel` through the host's pass ("was issued before"), and every island after it in the pass was not run.
 */
export function bornInIsland(u: UniverseCore, islandId: string, v: BornVessel): VesselRec | null {
  const island = u.islandRec(islandId);
  if (!island) return null;
  const existing = u.vessels.get(v.id);
  if (existing && isRetired(existing)) {
    u.effect({ kind: 'log', what: 'born', detail: `a vessel born in ${islandId} under the id "${v.id}" is not entered: a weld retired that id (its parts went into "${existing.mergedInto}"), and a tombstoned row is never reopened by another craft` });
    return null;
  }
  if (existing ? existing.status !== 'tombstone' : u.issuedIds.has(v.id)) {
    const whose = existing ? `the row of a vessel that stands (${existing.islandId !== null ? `in island ${existing.islandId}` : existing.status})` : 'a vessel that is gone';
    u.effect({ kind: 'log', what: 'born', detail: `a vessel born in ${islandId} under the id "${v.id}" is not entered: the directory issued that id before, to ${whose}, and an id is never issued twice` });
    return null;
  }
  const rec =
    existing && existing.status === 'tombstone'
      ? u.reopen(v.id, { kind: v.kind, crafts: v.crafts, tick: Math.max(island.tick, existing.headTick), bodyId: v.bodyId, landed: v.landed, r: v.r, v: v.v, radius: v.radius, massKg: v.massKg, foot: v.foot })
      : u.addVessel({ id: v.id, kind: v.kind, crafts: v.crafts, tick: island.tick, bodyId: v.bodyId, landed: v.landed, r: v.r, v: v.v, radius: v.radius, massKg: v.massKg, foot: v.foot });
  enterIsland(u, island, rec, false);
  rec.integrated = true;
  inheritRange(u, rec);
  return rec;
}

/** The accounts whose pilots see from their seat what becomes of a vessel. */
const seenBy = (u: UniverseCore, rec: VesselRec): Set<string> => new Set(u.pilotsAboard(rec.id, true).filter((p) => p.connected).map((p) => p.accountId));

/**
 * THE SHIPS OF AN ISLAND FOLLOW WHAT BROKE THEM, once every piece has its row. A ship ends when nothing that is left
 * of it can be commanded, for what did that: what becomes of the wreck later is no news of the ship. One that goes on
 * in a piece is that piece, and what it came off is debris. An owner who is not aboard is left a note of the damage
 * (`CraftRow.damaged`), which stands until she takes the seat.
 */
export function shipsBroken(u: UniverseCore, islandId: string, breaks: readonly ShipBreak[]): void {
  const island = u.islandRec(islandId);
  if (!island) return;
  const find = (craftId: string): { rec: VesselRec; craft: Craft } | null => {
    for (const id of island.vessels) {
      const rec = u.vessels.get(id);
      const craft = rec?.crafts.find((c) => c.craftId === craftId);
      if (rec && craft) return { rec, craft };
    }
    return null;
  };
  for (const b of breaks) {
    const was = find(b.craftId);
    if (b.goesOn === null) {
      if (!was?.craft.command) continue;
      u.shipEnded(was.rec, was.craft, b.cause ?? 'destroyed', island.tick, seenBy(u, was.rec));
      was.craft.command = false;
      u.writeRow(was.rec);
      continue;
    }
    const on = b.goesOn === b.craftId ? was : find(b.goesOn);
    if (!on) continue;
    if (was && was.craft !== on.craft) {
      if (was.craft.damaged) on.craft.damaged = was.craft.damaged;
      was.craft.command = false;
      u.writeRow(was.rec);
    }
    const ownerId = on.craft.ownerId;
    if (b.cause !== null && b.cause !== 'crewLost' && ownerId !== null && !seenBy(u, on.rec).has(ownerId)) on.craft.damaged = { cause: b.cause, wallMs: Math.round(u.wall) };
    if (on.craft.damaged) u.writeRow(on.rec);
  }
}

/**
 * Two vessels of one island dock at the island's tick (U3: only vessels that may interact). The vessel of
 * the two keeps or gets its assembly id; the row that is no longer a vessel becomes a tombstone that points
 * at it. Returns the row of the assembly. `at`: THE TICK OF THE DOCK WHERE THE ISLAND'S HOLDER SAYS IT (the island
 * merges at a tick of its own, which may be past the tick of its last report: the id of a new assembly is a
 * function of that tick, and the row's id is the vessel's); null: the tick the directory holds the island at.
 */
export function dock(u: UniverseCore, baseId: string, otherId: string, at: number | null = null): VesselRec | null {
  const base = u.vessels.get(baseId);
  const other = u.vessels.get(otherId);
  if (!base || !other || base === other || base.islandId === null || base.islandId !== other.islandId) return null;
  if (!mayInteract(u, base, other)) return null;
  const island = u.islandRec(base.islandId);
  if (!island) return null;
  const tick = at ?? island.tick;
  // (EVERY PILOT ABOARD MOVES WITH THE DOCK, ONE AT HOLD INCLUDED - review 3, finding 7: a held pilot was left in the
  // tombstone. Only those who fly make the assembly attended. Since F26 no island reserves a held ship, `hold.aboard`, so
  // none docks: this is the one statement of who is aboard, not a second rule.)
  const pilots = [...u.pilotsAboard(base.id, true), ...u.pilotsAboard(other.id, true)];
  const flying = pilots.filter((p) => !p.holding);
  const crafts = [...base.crafts, ...other.crafts.map((c) => ({ ...c, joinedTick: tick }))];
  let keep: VesselRec;
  const gone: VesselRec[] = [];
  if (isAssemblyId(base.id)) {
    keep = base;
    gone.push(other);
  } else if (isAssemblyId(other.id)) {
    // The vessel of two or more craft keeps its id; the single craft's row becomes the tombstone.
    keep = other;
    gone.push(base);
  } else {
    const id = assemblyId(base.id, other.id, tick);
    const body = { kind: 'assembly' as const, crafts: [], tick, bodyId: base.bodyId, landed: base.landed, r: { x: base.x, y: base.y, z: base.z }, v: { x: base.vx, y: base.vy, z: base.vz }, radius: base.radius + other.radius, massKg: base.massKg + other.massKg };
    // The same two docked, parted and docked again within one tick: the id is a function of ids and the
    // tick, so it is the same assembly's row, reopened (an id never names two vessels).
    const old = u.vessels.get(id);
    // (An id issued before to another vessel is never issued again: refused, said, no throw - F20, a pass never throws.)
    if (!(old && old.status === 'tombstone') && u.issuedIds.has(id)) {
      u.effect({ kind: 'log', what: 'dock', detail: `the dock of "${otherId}" into "${baseId}" at tick ${tick} is not entered: its assembly's id "${id}" was issued before to another vessel, and an id is never issued twice` });
      return null;
    }
    keep = old && old.status === 'tombstone' ? u.reopen(id, { ...body, tick: Math.max(tick, old.headTick) }) : u.addVessel({ id, ...body });
    enterIsland(u, island, keep, flying.length > 0);
    gone.push(base, other);
  }
  // (The craft of what goes are out of the indexes before the assembly enters them: each is in one place.)
  for (const rec of [keep, ...gone]) u.unindexOwners(rec);
  keep.crafts = keep === base || keep === other ? (keep === base ? crafts : [...other.crafts, ...base.crafts.map((c) => ({ ...c, joinedTick: tick }))]) : crafts;
  keep.kind = 'assembly';
  keep.radius = Math.max(keep.radius, base.radius + other.radius);
  keep.foot = null;
  keep.massKg = base.massKg + other.massKg;
  keep.integrated = base.integrated || other.integrated;
  if (flying.length > 0) keep.status = 'attended';
  u.indexOwners(keep);
  // (5.2: the craft aboard the row changed in place. The clock's limit is a minimum over the same craft as before
  // the dock; which vessel holds it is not the same, and the clock says so when the limit is what holds it.)
  u.carried(keep);
  for (const rec of gone) {
    island.vessels.delete(rec.id);
    const clock = rec.clockId !== null ? u.clockOf(rec.clockId) : null;
    clock?.vessels.delete(rec.id);
    u.entomb(rec, tick, keep.id, null);
  }
  for (const p of pilots) {
    p.vesselId = keep.id;
    const clock = p.clockId !== null ? u.clockOf(p.clockId) : null;
    const m = clock?.members.get(p.principal);
    if (m) m.vesselId = keep.id;
    u.effect({ kind: 'seat', accountId: p.principal, vesselId: keep.id, clockId: p.clockId });
  }
  u.chains.delete(keep.id);
  u.writeRow(keep);
  return keep;
}

/**
 * A SEAT WENT WITH A PIECE THAT BROKE OFF. A seat goes with the command part of its craft, so when a joint of the ship
 * breaks its island may seat a pilot in the piece. The directory follows, or it would go on taking the pilot for aboard
 * the other one: the next attach, hand-over or restart would put the pilot there. False: nothing to follow.
 */
export function seatFollows(u: UniverseCore, islandId: string, who: PrincipalId, vesselId: string): boolean {
  const p = u.pilots.get(who);
  const from = p && p.vesselId !== null ? u.vessels.get(p.vesselId) : undefined;
  const to = u.vessels.get(vesselId);
  if (!p || !from || !to || from === to || from.islandId !== islandId || to.islandId !== islandId || to.status === 'tombstone') return false;
  p.vesselId = to.id;
  if (!p.holding) to.status = 'attended';
  if (from.status === 'attended' && u.pilotsAboard(from.id).length === 0) from.status = 'unattended';
  const m = p.clockId !== null ? u.clockOf(p.clockId)?.members.get(who) : undefined;
  if (m) m.vesselId = to.id;
  u.effect({ kind: 'seat', accountId: who, vesselId: to.id, clockId: p.clockId });
  u.writeRow(from);
  u.writeRow(to);
  return true;
}

/**
 * A PIECE OF DEBRIS WAS WELDED INTO ANOTHER VESSEL OF ITS ISLAND (fragment merging: the island welds debris when
 * a step has more pairs in contact than the rules allow, or when it holds more vessels than its budget).
 * The row of the piece is a tombstone that names the vessel that holds its parts now:
 * its worldline ends at the tick of the weld, and whatever pointed at its id (a target, a plan, a census handle)
 * follows the lineage (`UniverseCore.vessel`). Its craft ended with it (the parts are parts of the staying
 * vessel's craft: no craft joins that row), and the ids are never issued again. The staying row keeps its id;
 * its mass, its radius and its state come with the island's next report. Returns the staying row, or null when
 * the two are not both vessels of one island.
 */
export function weld(u: UniverseCore, vesselId: string, intoVesselId: string, at: number | null = null): VesselRec | null {
  const rec = u.vessels.get(vesselId);
  const into = u.vessels.get(intoVesselId);
  if (!rec || !into || rec === into || rec.status === 'tombstone' || into.status === 'tombstone' || rec.islandId === null || rec.islandId !== into.islandId) return null;
  const island = u.islandRec(rec.islandId);
  if (!island) return null;
  island.vessels.delete(rec.id);
  // (The empty list: its craft ended with it, and no vessel bears the id again. `isRetired`.)
  u.entomb(rec, at ?? island.tick, into.id, []);
  u.chains.delete(into.id);
  u.writeRow(into);
  return into;
}

/** One piece of an assembly after an undock or a break: the craft ids aboard it and its state. */
export interface Piece {
  craftIds: string[];
  /** The records of the craft the assembly did not hold: what broke off one of its craft is a craft of its own. */
  crafts?: readonly Craft[];
  bodyId: string;
  landed: boolean;
  r: Vec3;
  v: Vec3;
  radius: number;
  massKg: number;
  foot?: Footing | null;
  /** The single-craft vessel id of a piece craft (a derived id); a launched craft's is its craft id. */
  singleVesselId?: string;
  /**
   * THE ID THE ISLAND GAVE THE PIECE (the island issues the ids of what a
   * division brings into being, and a derived id that a weld retired or another member bears comes as its next
   * generation). A holder states it for every piece and the directory takes it as it is; absent (the directory's
   * own side: a model that drives it without islands), the rule of the module comment derives the id.
   */
  vesselId?: string;
}

/**
 * An assembly parts into pieces at its island's tick, by an undock or a break; one piece is what is left when a
 * craft of it is gone whole. Ids by the rule of the module comment. Pilots stay with the piece that holds
 * `seatOf(accountId)`'s craft. Returns the rows of the pieces, in the order given. `at`: the tick of the parting where
 * the island's holder says it (`dock`); null: the directory's tick of the island. `ended`: the ships that ended with
 * it, and why; said of those that are in no piece (`shipsBroken` says it of a wreck).
 */
export function undock(u: UniverseCore, assemblyVesselId: string, pieces: readonly Piece[], seatCraft: (who: PrincipalId) => string | null = () => null, at: number | null = null, ended: ReadonlyMap<string, ShipEnd> = new Map()): VesselRec[] {
  const whole = u.vessels.get(assemblyVesselId);
  if (!whole || whole.status === 'tombstone' || whole.islandId === null || pieces.length === 0) return [];
  const island = u.islandRec(whole.islandId);
  if (!island) return [];
  const tick = at ?? island.tick;
  const craftOf = new Map([...pieces.flatMap((p) => p.crafts ?? []), ...whole.crafts].map((c) => [c.craftId, c] as const));
  // The piece that keeps the assembly id: the most craft, tie the lowest craft id; only with two or more.
  let keeper = -1;
  pieces.forEach((p, i) => {
    if (p.craftIds.length < 2) return;
    const lowest = [...p.craftIds].sort()[0]!;
    const best = keeper >= 0 ? pieces[keeper]! : null;
    if (!best || p.craftIds.length > best.craftIds.length || (p.craftIds.length === best.craftIds.length && lowest < [...best.craftIds].sort()[0]!)) keeper = i;
  });
  // (A piece under an id issued before to another vessel is never entered: the undock is refused before anything of it
  // is changed, said, no throw - F20, a pass never throws; its holder says it is not followed.)
  const keeps = (p: Piece, i: number): boolean => (p.vesselId === undefined ? i === keeper && isAssemblyId(whole.id) : p.vesselId === whole.id);
  for (const [i, p] of pieces.entries()) {
    if (keeps(p, i)) continue;
    const n = p.craftIds.filter((id) => craftOf.has(id)).length;
    const id = p.vesselId ?? (n > 1 ? assemblyId([...p.craftIds].sort()[0]!, [...p.craftIds].sort()[0]!, tick) : p.singleVesselId ?? p.craftIds[0]!);
    const old = u.vessels.get(id);
    if (!(old && old.status === 'tombstone') && u.issuedIds.has(id)) {
      u.effect({ kind: 'log', what: 'undock', detail: `the undock of "${whole.id}" at tick ${tick} is not entered: its piece's id "${id}" was issued before to another vessel, and an id is never issued twice` });
      return [];
    }
  }
  for (const c of whole.crafts) {
    const reason = ended.get(c.craftId);
    if (reason !== undefined && !pieces.some((p) => p.craftIds.includes(c.craftId))) u.shipEnded(whole, c, reason, tick, seenBy(u, whole));
  }
  // (Every pilot aboard goes with her piece, one at hold included: review 3, finding 7. Only one who flies attends it.)
  const pilots = u.pilotsAboard(whole.id, true);
  const out: VesselRec[] = [];
  const ids: string[] = [];
  // (5.2: the craft aboard the row change in place; the pieces that get a row of their own enter the clock's vessels.)
  u.carried(whole);
  u.unindexOwners(whole);
  pieces.forEach((p, i) => {
    const crafts = p.craftIds.map((id) => craftOf.get(id)).filter((c): c is Craft => c !== undefined);
    const kind: CensusKind = crafts.length > 1 ? 'assembly' : crafts.some((c) => isCraft(u, c)) ? 'ship' : 'debris';
    let rec: VesselRec;
    if (keeps(p, i)) {
      rec = whole;
      rec.kind = kind;
      rec.crafts = crafts;
      u.setState(rec, tick, p.bodyId, p.landed, p.r, p.v, p.foot);
      rec.radius = p.radius;
      rec.massKg = p.massKg;
      u.indexOwners(rec);
    } else {
      const id = p.vesselId ?? (crafts.length > 1 ? assemblyId([...p.craftIds].sort()[0]!, [...p.craftIds].sort()[0]!, tick) : p.singleVesselId ?? p.craftIds[0]!);
      const body = { kind, crafts: crafts.map((c) => (crafts.length === 1 ? { ...c, abandonedBy: null } : c)), tick, bodyId: p.bodyId, landed: p.landed, r: p.r, v: p.v, radius: p.radius, massKg: p.massKg, foot: p.foot };
      const old = u.vessels.get(id);
      if (old && old.status === 'tombstone') rec = u.reopen(id, { ...body, tick: Math.max(tick, old.headTick) });
      else rec = u.addVessel({ id, ...body });
      enterIsland(u, island, rec, false);
      inheritRange(u, rec);
    }
    rec.integrated = true;
    u.chains.delete(rec.id);
    out.push(rec);
    ids.push(rec.id);
  });
  for (const p of pilots) {
    // A PILOT THE ISLAND HOLDS NO SEAT OF YET (his `seat` input waits in its queue for its stamp) GOES WHERE THAT INPUT
    // WILL PUT HIM: the piece that holds the craft it names,
    // kept with his record (`PilotRec.seatCraft`) - the island applies it there at the stamp (contact-docking-23 item 1).
    // Until F24 he went to the keeper piece (Ann's ferry in the review's two-pilot dock) while the island seated him in
    // his own station: two answers to where he is, for the rest of the flight.
    const craftId = seatCraft(p.principal) ?? (p.seatCraft ?? null);
    const index = pieces.findIndex((piece) => craftId !== null && piece.craftIds.includes(craftId));
    const rec = out[index >= 0 ? index : Math.max(0, keeper)]!;
    p.vesselId = rec.id;
    if (!p.holding) rec.status = 'attended';
    const clock = p.clockId !== null ? u.clockOf(p.clockId) : null;
    const m = clock?.members.get(p.principal);
    if (m) m.vesselId = rec.id;
    u.effect({ kind: 'seat', accountId: p.principal, vesselId: rec.id, clockId: p.clockId });
  }
  if (!out.includes(whole)) {
    // The assembly id's last multi-craft piece is gone: a tombstone that names what it became.
    island.vessels.delete(whole.id);
    const clock = whole.clockId !== null ? u.clockOf(whole.clockId) : null;
    clock?.vessels.delete(whole.id);
    whole.crafts = [];
    u.entomb(whole, tick, null, ids);
  } else if (pilots.every((p) => p.vesselId !== whole.id || p.holding)) whole.status = 'unattended';
  for (const rec of out) u.writeRow(rec);
  return out;
}
