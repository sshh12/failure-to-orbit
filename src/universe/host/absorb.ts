/** What an advance of an island did, followed in the directory's rows: births, ends, docks, partings, welds, broken ships. */
import type { SimEvent } from '@/core/contracts/sim';
import type { ShipEnd } from '@/core/contracts/universe';
import { CREW_LOST_BY } from '@/sim/dynamics/failure';
import type { AdvanceReport, Island, IslandMember } from '@/sim/island';
import { launchedCraftId, type Vessel } from '@/sim/vessel';
import type { HostImpl } from '../host';
import type { BornVessel, Piece, ShipBreak } from '../lineage';
import { TPS } from '../records';
import { byId, type HostedIsland, type HostFate, type HostListener } from './api';
import { drain } from './effects';
import { dropQueued } from './inputs';
import { epochOf, markCopy, writeRow } from './journal';
import { deedsDone } from './people';
import { putCarried, seatsFollow } from './seats';
import { carriersOf, craftsOf, rowRadius, rowState, vesselKind } from './states';
import { putDoc, touch } from './store';
import { unbookLanding } from './terrain';
import { forget, orderOf } from './world';

/** A row and a vessel of the same craft (the same craft ids, in any order). */
/** The departures that are the end of a vessel. */
export const ENDS: ReadonlySet<string> = new Set(['burnedUp', 'impact', 'destroyed']);

/** What a ship is said to have broken by, where an advance names more than one thing: what began it before what followed from it. */
export const CAUSE_ORDER = ['burnedUp', 'collision', 'impact', 'destroyed', 'crewLost'] as const;

export const sameCrafts = (a: readonly { craftId: string }[], b: readonly { craftId: string }[]): boolean => a.length === b.length && a.every((c) => b.some((d) => d.craftId === c.craftId));

/** The operations of an island a touch makes (`UniverseHost.firstTouch`): what names a copy among them commits it. */
export const TOUCH_OPS: ReadonlySet<string> = new Set(['split', 'destroy', 'merge', 'capture', 'release', 'outcome']);

/** What an advance did, as the directory must know it: vessels born, vessels gone, trajectories that changed. */
export function absorb(host: HostImpl, h: HostedIsland, report: AdvanceReport): void {
  const island = h.island;
  touch(host, h);
  // (Before the dock and the welds are followed: a copy the advance touched is the island's vessel from here. THE COMMIT IS TOLD
  // AFTER WHAT THE STEP REPORTED: an outcome of the step holds the copy as it was before it, and told first, a replica would put
  // the grant back over the commit.)
  const taken: Parameters<NonNullable<HostListener['inputTaken']>>[] = [];
  host.takenAfterOps = taken;
  try {
    firstTouch(host, h, report);
  } finally {
    host.takenAfterOps = null;
  }
  deedsDone(host, h, report, taken);
  if (taken.length === 0 && uneventful(report)) return;
  for (const c of report.commands) host.tell('pressed', c);
  if (report.orders) host.tell('ordered', report.orders);
  const breaks = breaksOf(host, h, report);
  const ended = new Map<string, ShipEnd>();
  for (const b of breaks) if (b.goesOn === null) ended.set(b.craftId, b.cause!);
  const wrecked = new Set<string>();
  if (breaks.length > 0) {
    const goesOn = new Map(breaks.map((b) => [b.craftId, b.goesOn] as const));
    for (const id of host.u.islands.get(h.id)?.vessels ?? []) {
      const ships = host.u.vessels.get(id)?.crafts.filter((c) => c.command) ?? [];
      if (ships.length > 0 && ships.every((c) => goesOn.has(c.craftId) && goesOn.get(c.craftId) !== c.craftId)) wrecked.add(id);
    }
  }
  // THE DIRECTORY'S ROWS FOLLOW A DOCK AND A PARTING BEFORE ANYBODY IS TOLD OF IT: `followDock`, `followParting`.
  const haveRows = new Set<string>();
  if (report.events.length > 0 || report.departures.length > 0) {
    for (const e of report.events) {
      if (e.type === 'docked') followDock(host, h, e);
      else if (e.type === 'undocked') followParting(host, h, e.vesselId, Math.round(e.ut * TPS), report, ended, haveRows);
      else if (e.type === 'clampsReleased') host.u.liftedOff(e.vesselId, Math.round(e.ut * TPS));
    }
    const assemblies = [...(host.u.islands.get(h.id)?.vessels ?? [])].filter((id) => (host.u.vessels.get(id)?.crafts.length ?? 0) > 1);
    for (const id of assemblies.sort(byId)) followParting(host, h, id, island.tick, report, ended, haveRows);
  }
  if (report.events.length > 0) host.tell('events', { islandId: h.id, clockId: h.clockId, bodyId: island.bodyId, tick: island.tick, wrecked }, report.events);
  if (report.ops.length > 0) host.tell('ops', h.id, report.ops);
  for (const t of taken) host.tell('inputTaken', ...t);
  for (const a of report.arrivals) {
    const m = island.member(a.vesselId);
    if (!m) continue;
    if (haveRows.has(a.vesselId)) {
      // (A piece of an assembly: its row was made, or reopened, with the assembly's by the directory's rule of ids.)
      host.tell('born', h.id, a.vesselId, a.fromVesselId);
      continue;
    }
    // (A vessel whose row stands is said again in the same words: nothing to enter. A TOMBSTONE under the id is no vessel: the
    // birth is the directory's to judge, `lineage.bornInIsland`: the row of the same craft come back is reopened, one a weld
    // retired is refused.)
    const row = host.u.vessels.get(a.vesselId);
    if (row && row.status !== 'tombstone') {
      // ONLY A ROW THAT IS THIS MEMBER, this island's and of the same craft, is passed over. Any other is another craft's: the
      // birth is refused.
      if (row.islandId === h.id && sameCrafts(row.crafts, m.vessel.crafts)) continue;
      refusedBirth(host, h, a.vesselId, a.fromVesselId, `the vessel whose row stands ${row.islandId !== null ? `in island ${row.islandId}` : `(${row.status})`}`);
      continue;
    }
    orderOf(host, a.vesselId);
    const born = bornOf(host, island, m);
    const held = host.u.islands.has(h.id);
    const entered = held ? host.u.holder.born(h.id, born, epochOf(host, h.id)) : null;
    // A birth under an id the directory issued before, to a vessel that is gone (`lineage.bornInIsland` refuses it): the piece is
    // not born.
    if (held && entered === null && !host.u.vessels.get(a.vesselId)) {
      // (The order the host had just given it goes with it.)
      if (host.cadence !== null && host.orders.delete(a.vesselId)) putDoc(host, 'host', `order/${a.vesselId}`, null);
      host.policy.drop(`vessel:${a.vesselId}`);
      refusedBirth(host, h, a.vesselId, a.fromVesselId, 'a vessel that is gone');
      continue;
    }
    host.tell('born', h.id, a.vesselId, a.fromVesselId);
  }
  // (Who saw it from the seat is asked of a ship that ended before the seats follow its pieces, of one that goes on after.)
  if (breaks.length > 0) host.u.holder.broken(h.id, breaks.filter((b) => b.goesOn === null), epochOf(host, h.id));
  if (report.arrivals.length > 0) seatsFollow(host, h, report.arrivals);
  if (breaks.length > 0) host.u.holder.broken(h.id, breaks.filter((b) => b.goesOn !== null), epochOf(host, h.id));
  // THE ROWS FOLLOW A WELD (`AdvanceReport.merged`), after the vessels born in this advance have theirs, in the island's order,
  // EACH INTO THE VESSEL THAT HOLDS ITS PARTS AT THE END OF THE REPORT: within one advance a piece may be born, take pieces and be
  // welded on itself, and it never had a row. The chain is followed to its end; where that holder is gone in the same report and
  // had no row, the piece's row goes as the holder did.
  if (report.merged && report.merged.length > 0) {
    const into = new Map(report.merged.map((w) => [w.vesselId, w.intoVesselId] as const));
    for (const w of report.merged) {
      let holder = w.intoVesselId;
      for (let guard = 0; into.has(holder) && guard < report.merged.length; guard++) holder = into.get(holder)!;
      const standing = host.u.vessels.get(holder);
      if (!island.member(holder) && (!standing || standing.status === 'tombstone')) {
        const row = host.u.vessels.get(w.vesselId);
        if (row && row.status !== 'tombstone') host.u.remove(w.vesselId, 'destroyed', true);
        continue;
      }
      followWeld(host, h, w.vesselId, holder);
    }
  }
  for (const d of report.departures) {
    if (d.reason !== 'burnedUp' && d.reason !== 'impact' && d.reason !== 'destroyed') continue;
    const fate: HostFate = { vesselId: d.vesselId, name: d.name, vessel: d.vessel, crafts: d.vessel.crafts, bodyId: d.bodyId, ut: d.ut, reason: d.reason, latitude: d.latitude, longitude: d.longitude, from: 'island' };
    host.fates.set(d.vesselId, fate);
    h.replan.delete(d.vesselId);
    if (host.u.remove(d.vesselId, d.reason, true) === 'none') forget(host, d.vesselId, fate);
  }
  for (const id of report.replan) h.replan.add(id);
  if (report.frameChange) {
    if (host.u.islandRec(h.id)) host.u.islandBody(h.id, island.bodyId);
    for (const m of island.members) h.replan.add(m.vessel.id);
  }
}

/** Nothing of it changes a row or is told to anybody, as at most ticks. (What is under way in the island the directory asks for at the control tick.) */
const uneventful = ({ events, ops, commands, orders, arrivals, departures, merged, replan, frameChange }: AdvanceReport): boolean =>
  events.length === 0 && ops.length === 0 && commands.length === 0 && orders === undefined && arrivals.length === 0 && departures.length === 0 && merged === undefined && replan.length === 0 && frameChange === null;

/**
 * THE FIRST TOUCH COMMITS A RESERVED COPY (U4: the first force, contact, capture, transfer or command on it makes it the island's).
 * A copy that an advance TOUCHED is committed: one a `collision` event names (either side), one an operation a touch makes names
 * (`TOUCH_OPS`; not formation's, the range's and the welds' own), and one that is free and in contact at the advance's end (a touch
 * that broke nothing makes no event). Only a copy the directory has granted: an ungranted one inside the armed margin holds the
 * island. THE COPIES OF ONE ADVANCE ARE COMMITTED TOGETHER: none becomes a clearing pair of another, whose contact would be off (U5
 * is for ships parked inside each other). The commits' effects are carried out at once: the member is the vessel itself.
 */
export function firstTouch(host: HostImpl, h: HostedIsland, report: AdvanceReport): void {
  const rec = host.u.islands.get(h.id);
  if (!rec || rec.copies.size === 0) return;
  const touched = new Set<string>();
  for (const e of report.events) {
    if (e.type !== 'collision') continue;
    touched.add(e.vesselId);
    touched.add(e.otherVesselId);
  }
  for (const o of report.ops) if (TOUCH_OPS.has(o.body.op)) touched.add(o.vesselId);
  for (const m of h.island.members) if (m.admittedFromHead !== null && m.vessel.hold === null && m.vessel.contact.anyContact) touched.add(m.vessel.id);
  const commits = [...touched].filter((id) => h.island.member(id)?.admittedFromHead != null && rec.copies.get(id)?.reservation === 'granted').sort(byId);
  for (const id of commits) {
    host.u.holder.commit(h.id, epochOf(host, h.id), id, commits);
    drain(host);
  }
}

/**
 * THE HOST FOLLOWS A HARD DOCK. The island merged two of its members into one (src/sim/island/docking.ts): the absorbed member is
 * gone WITHOUT a departure, its seats are seats of the merged vessel, and that has the id the rule of ids gives it (an assembly
 * keeps its id; two single craft become `a~<lower id>~<tick>`). The two rows are handed to the directory with the tick of the dock:
 * its own rule makes the same id, entombs the row that is no vessel with the assembly's name on it, and seats the pilots of both on
 * the assembly. NOT FOLLOWED, and said (a `log` effect): a dock with a member the directory does not count among the island's
 * vessels.
 */
export function followDock(host: HostImpl, h: HostedIsland, e: Extract<SimEvent, { type: 'docked' }>): void {
  const u = host.u;
  const rec = u.islands.get(h.id);
  const m = h.island.member(e.vesselId);
  if (!rec || !m) return;
  // The row the merged vessel had before: the vessel of the island, other than the absorbed one, that holds a craft of it.
  const crafts = new Set(m.vessel.crafts.map((c) => c.craftId));
  let baseId: string | null = null;
  for (const id of [...rec.vessels].sort(byId)) {
    if (id === e.absorbedVesselId) continue;
    if (u.vessels.get(id)?.crafts.some((c) => crafts.has(c.craftId))) {
      baseId = id;
      break;
    }
  }
  const tick = Math.round(e.ut * TPS);
  const kept = baseId !== null && rec.vessels.has(e.absorbedVesselId) ? u.holder.docked(h.id, baseId, e.absorbedVesselId, tick, epochOf(host, h.id)) : null;
  if (!kept || baseId === null) {
    host.tell('effect', { kind: 'log', what: 'dock', detail: `the dock of "${e.absorbedVesselId}" into "${e.vesselId}" at tick ${tick} is not followed by the directory: the two are not both vessels of island ${h.id} that may interact` });
    return;
  }
  if (kept.id !== e.vesselId) throw new Error(`universe host: the directory names the vessel of the dock at tick ${tick} "${kept.id}" and its island "${e.vesselId}"`);
  for (const id of [baseId, e.absorbedVesselId]) if (id !== kept.id) renamed(host, h, id);
  orderOf(host, kept.id);
  h.replan.add(kept.id);
}

/**
 * THE HOST FOLLOWS AN ASSEMBLY THAT PARTED, by an undock or by a break (a joint or a port that gave way, a craft of it
 * destroyed whole: the island says neither by an event of its own). The pieces, each with the id the rule of ids gives
 * it, are handed to the directory with the tick (`holder.parted`: a craft that is left alone REOPENS ITS OWN ROW, the
 * piece with the most craft keeps the assembly's while it has two or more, the pilots go with the piece their seat is
 * in), and the ids the directory gives must be the island's. A piece that was destroyed in the same advance is one
 * too: its row is what the departure removes. Nothing to follow while the row's craft are all in the member of its
 * id. `haveRows` takes the ids of the pieces: their arrivals are not entered a second time.
 */
export function followParting(host: HostImpl, h: HostedIsland, wholeId: string, tick: number, report: AdvanceReport, ended: ReadonlyMap<string, ShipEnd>, haveRows: Set<string>): void {
  const u = host.u;
  const island = h.island;
  const whole = u.vessels.get(wholeId);
  if (!whole || whole.status === 'tombstone' || whole.islandId !== h.id || whole.crafts.length < 2) return;
  const holds = (v: Vessel): boolean => v.crafts.some((c) => whole.crafts.some((w) => w.craftId === c.craftId));
  const members = island.members.filter((m) => holds(m.vessel));
  if (members.length === 1 && members[0]!.vessel.id === wholeId && whole.crafts.every((w) => members[0]!.vessel.crafts.some((c) => c.craftId === w.craftId))) return;
  const pieces: (Piece & { vesselId: string })[] = members.map((m) => {
    const born = bornOf(host, island, m);
    return { craftIds: born.crafts.map((c) => c.craftId), crafts: born.crafts, bodyId: born.bodyId, landed: born.landed, r: born.r, v: born.v, radius: born.radius, massKg: born.massKg, foot: born.foot, vesselId: m.vessel.id };
  });
  for (const d of report.departures) {
    if (d.vesselId === wholeId || !ENDS.has(d.reason) || !holds(d.vessel)) continue;
    pieces.push({ craftIds: d.vessel.crafts.map((c) => c.craftId), crafts: craftsOf(host, d.vessel), bodyId: whole.bodyId, landed: whole.landed, r: { x: whole.x, y: whole.y, z: whole.z }, v: { x: whole.vx, y: whole.vy, z: whole.vz }, radius: whole.radius, massKg: whole.massKg, foot: whole.foot, vesselId: d.vesselId });
  }
  if (pieces.length === 0) return;
  for (const p of pieces) if (p.craftIds.length === 1) p.singleVesselId = p.vesselId;
  const seats: [string, string][] = [];
  for (const p of u.pilotsAboard(wholeId, true)) {
    const seat = island.seatOf(p.principal);
    const craftId = seat ? members.find((m) => m.vessel.id === seat.vesselId)?.vessel.crafts[0]?.craftId : undefined;
    if (craftId !== undefined) seats.push([p.principal, craftId]);
  }
  const rows = u.holder.parted(h.id, wholeId, pieces, seats, ended, tick, epochOf(host, h.id));
  if (rows.length !== pieces.length) {
    host.tell('effect', { kind: 'log', what: 'undock', detail: `the parting of "${wholeId}" at tick ${tick} is not followed by the directory: it is no vessel of island ${h.id}` });
    return;
  }
  rows.forEach((row, i) => {
    if (row.id !== pieces[i]!.vesselId) throw new Error(`universe host: the directory names a piece of the parting at tick ${tick} "${row.id}" and its island "${pieces[i]!.vesselId}"`);
    if (row.id !== wholeId) haveRows.add(row.id);
  });
  if (!rows.some((row) => row.id === wholeId)) renamed(host, h, wholeId);
  for (const m of members) {
    orderOf(host, m.vessel.id);
    h.replan.add(m.vessel.id);
  }
}

/**
 * WHAT AN ADVANCE BROKE, SHIP BY SHIP: what did it, and what the ship can be flown as now. Read before the rows follow
 * the advance: a row still names the ship as it was. The cause is what the island says of the ship's own parts, those
 * of the pieces it broke into included; the reason of a departure alone does not tell the ground from another craft.
 */
export function breaksOf(host: HostImpl, h: HostedIsland, report: AdvanceReport): ShipBreak[] {
  if (report.arrivals.length === 0 && !report.events.some((e) => e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'crewLost')) return [];
  const u = host.u;
  const vessels = new Map(report.departures.map((d) => [d.vesselId, d.vessel] as const));
  for (const m of h.island.members) vessels.set(m.vessel.id, m.vessel);
  const flown = new Set<string>();
  for (const v of vessels.values()) if (v.parts.length > 0) for (const c of craftsOf(host, v)) if (c.command) flown.add(c.craftId);
  const born = report.arrivals.flatMap((a) => vessels.get(a.vesselId)?.crafts ?? []);
  const launched = (vesselId: string): string[] => {
    const row = u.vessels.get(vesselId);
    return (row && row.crafts.length > 0 ? row.crafts : vessels.get(vesselId)?.crafts ?? []).map((c) => launchedCraftId(c.craftId));
  };
  const out: ShipBreak[] = [];
  for (const id of [...(u.islands.get(h.id)?.vessels ?? [])].sort(byId)) {
    for (const craft of u.vessels.get(id)?.crafts ?? []) {
      if (!craft.command) continue;
      // The craft and what broke off it in this advance, piece of a piece included.
      const own = new Set([craft.craftId]);
      for (let n = 0; n < own.size; ) {
        n = own.size;
        for (const c of born) if (c.parent !== null && own.has(c.parent)) own.add(c.craftId);
      }
      const aboard = new Set([id]);
      for (const [vesselId, v] of vessels) if (v.crafts.some((c) => own.has(c.craftId))) aboard.add(vesselId);
      const top = launchedCraftId(craft.craftId);
      // A joint that gives way and a tank that bursts are what follows: of what hit the ship, or of the ground it met.
      const struck = report.events.some((e) => e.type === 'collision' && aboard.has(e.vesselId) && !launched(e.otherVesselId).includes(top));
      const down = report.events.some((e) => (e.type === 'touchdown' || e.type === 'splash') && aboard.has(e.vesselId));
      const begun = struck ? 'collision' : down ? 'impact' : null;
      const causes = new Set<ShipBreak['cause']>();
      for (const e of report.events) {
        if (e.type === 'partDestroyed' || e.type === 'jointBroken') {
          if (![...own].some((c) => e.partId.startsWith(`${c}/`))) continue;
          const by = e.type === 'partDestroyed' ? e.cause : null;
          causes.add(by === 'overheat' ? 'burnedUp' : by === 'impact' ? 'impact' : begun ?? 'destroyed');
        } else if (e.type === 'crewLost' && aboard.has(e.vesselId)) causes.add(e.cause === CREW_LOST_BY.overheat ? 'burnedUp' : e.cause === CREW_LOST_BY.impact ? 'impact' : begun ?? 'crewLost');
      }
      const cause = CAUSE_ORDER.find((c) => causes.has(c)) ?? null;
      const goesOn = flown.has(craft.craftId) ? craft.craftId : [...own].find((c) => flown.has(c)) ?? null;
      if (cause !== null || (goesOn !== null && goesOn !== craft.craftId)) out.push({ craftId: craft.craftId, cause, goesOn });
    }
  }
  return out;
}

/**
 * THE HOST FOLLOWS A WELD OF DEBRIS: the island welded a piece into another of its vessels, being over its budget of pairs or of
 * vessels (`AdvanceReport.merged`, with a departure whose reason is no fate). The row becomes a tombstone that names the vessel
 * that holds its parts (`holder.welded`), and what the host kept by its id goes with it. A piece that was born and welded within
 * one advance never had a row: there is nothing to follow.
 */
export function followWeld(host: HostImpl, h: HostedIsland, vesselId: string, intoVesselId: string): void {
  const u = host.u;
  const row = u.vessels.get(vesselId);
  if (!row || row.status === 'tombstone') return;
  if (!u.holder.welded(h.id, vesselId, intoVesselId, h.island.tick, epochOf(host, h.id))) {
    host.tell('effect', { kind: 'log', what: 'weld', detail: `the weld of "${vesselId}" into "${intoVesselId}" at tick ${h.island.tick} is not followed by the directory: the two are not both vessels of island ${h.id}` });
    return;
  }
  renamed(host, h, vesselId);
  h.replan.add(intoVesselId);
}

/**
 * A PIECE THE ISLAND ISSUED UNDER AN ID THE DIRECTORY ISSUED BEFORE IS NOT BORN, in the directory or in the island: it is taken out
 * at the island's tick by a `remove` row, so that a replay and every replica hold the island as it is, nobody is told of a vessel
 * born or gone, and the fault is counted and said. The island makes no id twice by construction, so this is the backstop of a fault
 * that should not come. (No fresh id: one the directory would issue is of a form the vessel package's rule of ids does not make.)
 * Its price: the piece's parts are lost to the world.
 */
export function refusedBirth(host: HostImpl, h: HostedIsland, vesselId: string, fromVesselId: string, whose: string): void {
  host.refusedBirths++;
  const detail = `a piece born in island ${h.id} at tick ${h.island.tick} off "${fromVesselId}" under the id "${vesselId}", which the directory issued before to ${whose}, is not born: it is taken out of the island (the island issued an id twice)`;
  writeRow(host, h, 'remove', h.island.tick, { vesselId, reason: 'removed' });
  if (host.queuedInputs.size > 0) dropQueued(host, h, vesselId);
  h.island.remove(vesselId, 'removed');
  h.replan.delete(vesselId);
  host.tell('effect', { kind: 'log', what: 'born', detail });
}

/** A row that a dock or an undock made a tombstone while its vessel lives on under another id: what the host kept by the id goes with it. Nothing is gone: no fate is told. */
export function renamed(host: HostImpl, h: HostedIsland, vesselId: string): void {
  host.home.delete(vesselId);
  host.documents.gone(vesselId);
  if (host.carried.delete(vesselId)) putCarried(host, vesselId);
  if (host.cadence !== null && host.orders.delete(vesselId)) putDoc(host, 'host', `order/${vesselId}`, null);
  unbookLanding(host, vesselId);
  host.policy.drop(`vessel:${vesselId}`);
  h.replan.delete(vesselId);
  markCopy(host, h.id, vesselId, false);
  // (What a pilot was told is queued for a vessel of that id is never applied: the island holds none.)
  if (host.queuedInputs.size > 0) dropQueued(host, h, vesselId);
}

export function bornOf(host: HostImpl, island: Island, m: IslandMember): BornVessel {
  const v = m.vessel;
  const s = island.stateOf(v.id)!;
  // The craft of a vessel that comes into being are part of IT from this tick: what counts from a piece's own beginning (the
  // lifetime of a fragment; seniority in an assembly) does not inherit the tick of the craft it came off.
  const crafts = craftsOf(host, v).map((c) => ({ ...c, joinedTick: island.tick }));
  const state = rowState(host, v, island.bodyId, s.r, s.v, island.tick, carriersOf(host, island, v));
  return { id: v.id, kind: vesselKind(host, v, crafts), crafts, bodyId: island.bodyId, landed: state.landed, r: state.r, v: state.v, radius: rowRadius(v), massKg: v.mp.mass, foot: state.foot };
}
