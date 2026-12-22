/**
 * A HOST THAT IS GONE WHILE ITS DIRECTORY LIVES (docs/ARCHITECTURE.md 15.4, "a worker isolate dying"; request
 * universe-directory-25, item 3; the lead's rule of 2026-12-03). The isolate that stepped some islands has died;
 * the one directory, its records, its sessions and its store stand. THE RULE, in the order it happens:
 *
 *   1. ONE CALL, `hostGone(islandIds)`: the server names the islands the dead isolate held (the directory keeps
 *      no record of which host holds which island; `DirectoryEndpoint.held` counts them, ./mirror.ts).
 *   2. FENCED. Every island named gets a new epoch (`fenceIsland`: its uncommitted copies are released, its
 *      reservations carry the new epoch). Whatever the dead host said that is still under way, and whatever a
 *      second copy of it says later, carries the old epoch: refused, and journaled (`refusedCall`), a row of its
 *      journal and a checkpoint included (`Universe.write`).
 *   3. HELD, NOT ENDED. A hold of its own, `heldFor: 'host'`, beside `pilots` and `terrain`: no plan steps the
 *      island (`scheduler.planIsland`), no timer ends it (the latch and the dead-man timers of a pilot whose
 *      socket is lost meanwhile start no earlier than for an island held for its pilots, `sessions.socketLost`),
 *      the seats stand (no socket was lost: no grace runs), an unattended run waits. A pilot aboard is on a clock
 *      of her own from this moment, which STANDS (`fallBehind` at rate 0, cause `host`): the clock's held text is
 *      all she is told. An island with nobody aboard stays on the clock it is on.
 *   4. WHAT THE DEAD HOST HAD NOT BATCHED IS IN NO BATCH (`UniverseCore.withdraw`): a batch is the directory and
 *      its islands at one moment, so the rows of its journals, its checkpoints and its own documents that waited
 *      for a batch it can no longer complete are taken out of it. The store holds each island as its last batch
 *      left it: `restoreHost(options, stored, { islands })` makes exactly that island again.
 *   5. THE DIRECTORY FOLLOWS THE ISLAND (`restoredIslands`: the first report of the new holder, with the
 *      new epoch, said once). What the dead host reported after that batch is in the directory's records and in
 *      no journal. SINCE F25 (review 4 of contact-docking, N2; the lead's law: A RESTORED ISLAND FLIES TO THE
 *      DIRECTORY'S TICK BEFORE IT REPORTS, AND THE DIRECTORY NEVER HEARS FROM IT A HEAD OLDER THAN THE ONE IT HOLDS)
 *      the new holder flies the island by its own rule from the batch to the tick its dead host last reported, and
 *      reports there (`UniverseHost.flyTo`): it flew what the dead host flew, but for the inputs given after the batch
 *      (lost with that host). The island that comes back is the truth and the records follow it, at that tick:
 *        - the island's tick, and every member's state, AT THE TICK THE ISLAND STANDS AT (with `flyTo`, the tick the
 *          dead host last reported; without it, or for an island whose ground was refused, an earlier one: the one
 *          place a head decreases, `UniverseCore.setBack`);
 *        - A MEMBER WITH NO ROW (the flight again went otherwise than the dead host's: an input of the lost interval
 *          that it lacks kept a piece whole that the dead host saw destroyed or docked) IS ENTERED AGAIN UNDER ITS ID,
 *          its removal taken back;
 *        - A ROW THAT IS NO MEMBER (born in the lost interval of the dead host's flight and not of the flight again: a
 *          stage it was told to fire, a fragment, an assembly) IS ROLLED BACK: its row is a tombstone that names no
 *          other (gone for every viewer; when the island issues the same id later, the row is reopened then, as
 *          after an undock), and it is told as removed with the reason `rolledBack`;
 *        - a member the directory holds ELSEWHERE by a decision of its own (it went passive, its pilot took it
 *          onto another clock) stays where the directory holds it: the new host gives the vessel to its row;
 *        - THE SEATS: a pilot who lost her craft in the lost second and has taken no other seat is seated where
 *          the island seats her; a seat the island holds and the directory does not is ended in the island, one
 *          the directory holds and the island does not is taken in it (stamped inputs of the island).
 *      What the restored island then says again in the same words is taken, not refused (6.1: facts are
 *      idempotent): a birth under an id that stands is passed over by its host, one under a rolled-back id
 *      reopens the row, a removal of a row that is gone removes nothing.
 *   6. RELEASED, AND BEHIND ITS CLOCK BY THE OUTAGE. The hold ends with that call. ITS PILOTS' clock runs again
 *      at 1x from the tick the island stands at: behind the clock they were on by the outage and by what is
 *      flown again, with the rejoin offered when the flight is next quiescent (U18: THE PILOT'S CHOICE, never
 *      forced) and a notice that says in words what happened and by how much she is behind. NOBODY ELSE'S CLOCK
 *      MOVES. AN ISLAND WITH NO PILOT ABOARD is on no clock of its own: its executor brings it to its clock's
 *      tick by itself (`UniverseHost.run`: the catch-up).
 *      THE OUTAGE IS MEASURED WHERE THE ISLAND IS RELEASED: at the restored host's first settle (`holder.restored`),
 *      at the universe's up-time as its time source says THEN. The source is the caller's (`UniverseDeps.time`),
 *      and neither `restoreHost` nor the host can read it for the caller: A CALLER WHOSE SOURCE IS READ ONCE A PASS
 *      (a server's latch) READS IT ANEW BEFORE THAT SETTLE, or the island is released at the time of the last pass
 *      before the restore, its pilots' clock runs from there, and the next pass finds the clock ahead of the
 *      island by the time the restore took and steps the island there at once (found by the server's stack suite,
 *      its a2b69308).
 */
import type { DirectoryWrite } from '@/core/contracts/universe';
import { HOST_TABLES } from '@/core/contracts/universe';
import { fallBehind, holdsAgain, secondsText } from './behind';
import { dropCopies } from './claims';
import { rebind } from './clockPlan';
import type { UniverseCore } from './core';
import { dissolveIsland, fenceIsland, handOver, islandInput, islandPilots, refusedCall, stamp, type VesselReport } from './islands';
import { enterIsland, type BornVessel } from './lineage';
import { TPS, type ClockRec, type Effect, type IslandRec, type PilotRec } from './records';
import { armLostTimers, seatInput } from './sessions';

/** An island that is held for the host that will restore it. */
export interface GoneIsland {
  islandId: string;
  /** The epoch in force from now on: what the new holder states. */
  epoch: number;
  /** The tick the directory's record stood at (what the dead host last reported). */
  tick: number;
  /** The clock its vessels are on now: a clock of their own, held, when a pilot is aboard. */
  clockId: string;
  /** The pilots aboard (their sessions are sent the island anew when it is back). */
  pilots: string[];
}

/** What `hostGone` did. */
export interface HostGone {
  /** The islands that are fenced and held, by id. */
  held: GoneIsland[];
  /** The ids named of which the directory holds no island (closed since the dead host last wrote; never opened). A host restores one its store still holds, and lets it go as the directory did. */
  closed: string[];
  /** How many writes of the dead host's part were taken out of the pending batch. */
  withdrawn: number;
}

/** A write of the HOST'S part of a batch (./host.ts, PERSISTENCE): a row of an island's journal that a host wrote, a checkpoint, a vessel by value, a document of the host's tables. */
export function isHostWrite(w: DirectoryWrite): boolean {
  switch (w.kind) {
    case 'journal':
      return w.row.kind !== 'refused' && w.row.seq !== undefined;
    case 'checkpoint':
    case 'dyn':
      return true;
    case 'row':
      return HOST_TABLES.includes(w.table);
    default:
      return false;
  }
}

/**
 * THE HOST OF THESE ISLANDS IS GONE (the module comment, 1 to 4). `unbatched`: the writes that host had made
 * since the last batch, as whoever stood between it and the directory counted them (`DirectoryEndpoint`); null:
 * the host stood in the directory's own isolate, and every write of a host's part that waits is its own.
 */
export function hostGone(u: UniverseCore, islandIds: readonly string[], unbatched: ReadonlySet<DirectoryWrite> | null = null): HostGone {
  const out: HostGone = { held: [], closed: [], withdrawn: 0 };
  out.withdrawn = u.withdraw(unbatched === null ? isHostWrite : (w) => unbatched.has(w)).length;
  for (const id of [...new Set(islandIds)].sort()) {
    const island = u.islandRec(id);
    if (!island || island.dissolved) {
      out.closed.push(id);
      continue;
    }
    if (!island.heldFor.has('host')) {
      const pilots = islandPilots(u, island);
      fenceIsland(u, id);
      island.heldFor.add('host');
      // (How far its dead host had told of it - births and welds at the island's tick come up to a control tick after its
      // last report: where the island is flown again to before it reports, `UniverseHost.flyTo`.)
      island.gone = { upMs: u.up, tick: island.tick, clockId: island.clockId, heard: Math.max(island.lastReportTick, u.heard.get(id) ?? island.lastReportTick) };
      // (Its pilots' clock stands from here, with the held text: a clock of their own, so that nobody else's is touched.)
      if (pilots.length > 0) fallBehind(u, id, 0, 'host');
    } else {
      // EVERY "GONE" FENCES (review 3, finding 9; request -55, F9). An island already held for a host that is gone, whose
      // RESTORER is declared gone in its turn before it said `restored`, gets a new epoch too: what that restorer says
      // afterwards - its `restored`, its journal rows, its steps - is of an old epoch and refused (`restoredIslands`,
      // `Universe.holds`, `Universe.write`). It kept the epoch, and a third holder restoring the island would have held it
      // at the same epoch beside the second. The first `gone` (its up-time, the tick its first dead host was heard at)
      // stands: the flight is flown again to where that host was heard.
      fenceIsland(u, id);
    }
    out.held.push({ islandId: id, epoch: island.epoch, tick: island.tick, clockId: island.clockId, pilots: islandPilots(u, island) });
  }
  // WHAT THE DIRECTORY HAD DECIDED FOR THESE ISLANDS AND THEIR HOST NEVER CARRIED OUT IS CARRIED OUT BY NOBODY: a
  // stamped input, a copy to admit, a vessel to hand over or take in. Each was decided of the island as the dead
  // host had last reported it; the island that comes back stands before that, and the directory makes its records
  // and that island one again when its new holder says where it stands (`restoredIslands`: the members, the
  // seats, the pending merge, the rate), from the records as they are then. (A pair of the range, a removal, a
  // seat, a clock and a notice are no call on one island: they wait for the host that drains next.)
  const named = new Set(out.held.map((g) => g.islandId));
  if (named.size > 0 && u.effects.length > 0) {
    const stale = (e: Effect): boolean => {
      switch (e.kind) {
        case 'islandInput':
        case 'admit':
        case 'absorbed':
          return named.has(e.islandId);
        case 'handover':
          return (e.from.kind === 'island' && named.has(e.from.islandId)) || (e.to.kind === 'island' && named.has(e.to.islandId));
        default:
          return false;
      }
    };
    if (u.effects.some(stale)) u.effects = u.effects.filter((e) => !stale(e));
  }
  return out;
}

/** A member of an island that was restored, as its new holder says it: where it is, and what a row of it is made of. */
export interface RestoredMember {
  report: VesselReport;
  born: BornVessel;
}

/** An island as the host that restored it holds it: the first report of its new holder (`restoredIslands`). */
export interface RestoredIsland {
  islandId: string;
  /** The epoch at which the new holder holds it (`GoneIsland.epoch`). */
  epoch: number;
  /** The tick the island stands at: that of its last durable batch. */
  tick: number;
  /** Its vessels (not the copies it holds of passive vessels), in any order. An island the store held nothing of has none. */
  members: RestoredMember[];
  /** The seats the island holds: `[accountId, vesselId]`. */
  seats: [string, string][];
  /** How many ticks its new holder flew it, from where its last batch left it to the directory's tick, before this report (`UniverseHost.flyTo`); absent: none. */
  flown?: number;
}

/** What the directory made of one restored island. */
export interface IslandRestored {
  islandId: string;
  /** False: nothing was taken (an old epoch, which is refused and journaled; no such island; an island that is not held for a host that is gone). */
  ok: boolean;
  /** How far the directory's record went back, ticks: what the dead host had reported after its last batch that its new holder did not fly again before it reported (0 since `UniverseHost.flyTo`, but for an island that stood ahead of the record). */
  backTicks: number;
  /** How far its new holder flew it again before it reported, ticks (`RestoredIsland.flown`). */
  flownTicks: number;
  /** Members that had no row, or a tombstone, and were entered again under their ids. */
  entered: string[];
  /** Rows that are no members (born after the batch): rolled back. */
  rolledBack: string[];
  /** Members whose row the directory holds elsewhere by a decision of its own: the host gives each vessel to its row. */
  elsewhere: string[];
  /** The island has no vessel left and is closed. */
  closed: boolean;
  /** The pilots aboard when it was released, and how far their clock is behind the one they were on, s (0: behind nobody). */
  pilots: string[];
  behindSeconds: number;
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * THE DIRECTORY FOLLOWS THE ISLANDS BACK, AND RELEASES THEM (the module comment, 5 and 6): what the host that
 * restored them says of every island it restored, IN ONE CALL (a vessel that passed between two of them in the
 * lost second is a member of one and a row of the other: both are looked at before anything is rolled back).
 */
export function restoredIslands(u: UniverseCore, islands: readonly RestoredIsland[]): IslandRestored[] {
  const out = new Map<string, IslandRestored>();
  const taken: { said: RestoredIsland; island: IslandRec; answer: IslandRestored }[] = [];
  for (const said of [...islands].sort((a, b) => byId(a.islandId, b.islandId))) {
    const answer: IslandRestored = { islandId: said.islandId, ok: false, backTicks: 0, flownTicks: said.flown ?? 0, entered: [], rolledBack: [], elsewhere: [], closed: false, pilots: [], behindSeconds: 0 };
    out.set(said.islandId, answer);
    const island = u.islandRec(said.islandId);
    if (!island || island.dissolved) continue;
    if (said.epoch !== island.epoch) {
      refusedCall(u, island, said.epoch, 'restored');
      continue;
    }
    if (!island.heldFor.has('host')) continue;
    answer.ok = true;
    taken.push({ said, island, answer });
  }
  // Who was aboard a row of each island before anything moves (a seat is looked at once, after the rows).
  const aboard = new Map<string, { pilot: PilotRec; island: IslandRec }>();
  for (const { island } of taken) for (const p of u.pilots.values()) if (p.vesselId !== null && island.vessels.has(u.vessel(p.vesselId)?.id ?? p.vesselId)) aboard.set(p.accountId, { pilot: p, island });
  // 1. Where each island stands.
  for (const { said, island, answer } of taken) {
    answer.backTicks = Math.max(0, island.tick - said.tick);
    island.tick = said.tick;
    island.lastReportTick = island.prevReportTick = said.tick;
    island.lastReportUpMs = island.prevReportUpMs = u.up;
  }
  // 2. The members: entered again, taken back from another island of the same dead host, or brought to where they stand.
  const member = new Set<string>();
  for (const { said, island, answer } of taken) {
    for (const m of [...said.members].sort((a, b) => byId(a.report.vesselId, b.report.vesselId))) {
      const id = m.report.vesselId;
      const r = m.report;
      let rec = u.vessels.get(id);
      if (!rec || rec.status === 'tombstone') {
        if (!rec) {
          // (Its removal is taken back: the id names this vessel, the removal that waits for a batch is in none, and
          // the one that waits to be carried out by a host is carried out by nobody.)
          u.goneIds.delete(id);
          u.withdraw((w) => w.kind === 'removed' && w.vesselId === id);
          if (u.effects.some((e) => e.kind === 'removed' && e.vesselId === id)) u.effects = u.effects.filter((e) => !(e.kind === 'removed' && e.vesselId === id));
          rec = u.addVessel({ id, kind: m.born.kind, crafts: m.born.crafts, tick: said.tick, bodyId: r.bodyId, landed: r.landed, r: r.r, v: r.v, radius: m.born.radius, massKg: m.born.massKg });
        } else {
          if (said.tick < rec.headTick) rec.headTick = said.tick;
          rec = u.reopen(id, { kind: m.born.kind, crafts: m.born.crafts, tick: said.tick, bodyId: r.bodyId, landed: r.landed, r: r.r, v: r.v, radius: m.born.radius, massKg: m.born.massKg });
        }
        enterIsland(u, island, rec, false);
        answer.entered.push(id);
      } else if (rec.islandId !== island.id) {
        const other = rec.islandId !== null ? u.islands.get(rec.islandId) : undefined;
        if (!other || !other.heldFor.has('host')) {
          // The directory holds it elsewhere by a decision of its own (it went passive, it is on another clock's island): that stands.
          answer.elsewhere.push(id);
          continue;
        }
        // It passed to another island of the dead host after the batch (a split, a merge): it is this island's again.
        other.vessels.delete(id);
        for (const key of [...other.clearing.keys()]) {
          const pair = other.clearing.get(key)!;
          if (pair.a === id || pair.b === id) other.clearing.delete(key);
        }
        u.touch('island', other.id);
        island.vessels.add(id);
        if (rec.clockId !== island.clockId) {
          if (rec.clockId !== null) u.clockOf(rec.clockId)?.vessels.delete(id);
          rec.clockId = island.clockId;
          u.clockOf(island.clockId)?.vessels.add(id);
        }
        handOver(u, rec, island, said.tick);
      }
      member.add(id);
      u.setBack(rec, said.tick, r.bodyId, r.landed, r.r, r.v);
      u.touchLive(rec);
      // (What it is made of, when a dock, an undock or a weld of the lost second changed it: the craft aboard it now, each as the row knew it.)
      const now = m.born.crafts.map((c) => c.craftId).sort(byId);
      const had = rec.crafts.map((c) => c.craftId).sort(byId);
      if (now.length !== had.length || now.some((c, i) => c !== had[i])) {
        const known = new Map(rec.crafts.map((c) => [c.craftId, c] as const));
        u.unindexOwners(rec);
        rec.crafts = m.born.crafts.map((c) => known.get(c.craftId) ?? c);
        rec.kind = m.born.kind;
        u.indexOwners(rec);
        u.carried(rec);
      }
      rec.integrated = r.integrated;
      rec.inContact = r.inContact;
      rec.softCapture = r.softCapture;
      if (!r.landed) rec.restSinceTick = null;
      if (r.radius !== undefined) rec.radius = r.radius;
      if (r.massKg !== undefined) rec.massKg = r.massKg;
      u.writeRow(rec);
    }
  }
  // 3. The rows that are no members: born after the batch.
  for (const { said, island, answer } of taken) {
    for (const id of [...island.vessels].sort(byId)) {
      if (member.has(id)) continue;
      const rec = u.vessels.get(id);
      island.vessels.delete(id);
      for (const key of [...island.clearing.keys()]) {
        const pair = island.clearing.get(key)!;
        if (pair.a === id || pair.b === id) island.clearing.delete(key);
      }
      if (!rec || rec.status === 'tombstone') continue;
      dropCopies(u, rec);
      u.deferred.delete(id);
      u.denied.delete(id);
      u.entomb(rec, said.tick, null, null);
      u.effect({ kind: 'removed', vesselId: id, reason: 'rolledBack', tick: said.tick });
      answer.rolledBack.push(id);
    }
  }
  // 4. The seats.
  for (const { said, island } of taken) reseat(u, said, island, aboard);
  // 5. Released: behind its clock by the outage.
  for (const { island, answer } of taken) release(u, island, answer);
  return islands.map((said) => out.get(said.islandId)!);
}

/**
 * The seats of a restored island (the module comment, 5): the island's own seats and the directory's, made one.
 * `aboard`: who was aboard a row of a restored island before the rows were followed back.
 */
function reseat(u: UniverseCore, said: RestoredIsland, island: IslandRec, aboard: ReadonlyMap<string, { pilot: PilotRec; island: IslandRec }>): void {
  const tick = said.tick;
  const seated = new Map<string, string>();
  for (const [accountId, vesselId] of [...said.seats].sort((a, b) => byId(a[0], b[0]))) {
    const pilot = u.pilot(accountId);
    const rec = u.vessels.get(vesselId);
    const row = pilot && pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
    const was = aboard.get(accountId);
    // The seat stands in the island when the directory seats her there too, or seats her nowhere that is its own
    // decision: she lost her craft in the lost second (no vessel), or sat in a row of a restored island that the
    // lost second had made of her craft (a dock, an undock, a piece).
    const hers = pilot !== undefined && rec !== undefined && island.vessels.has(vesselId) && (row?.id === vesselId || pilot.vesselId === null || was !== undefined);
    if (!hers) {
      // A seat the island holds and the directory does not (her session ended, she left, she sits elsewhere): ended in the island, the throttle closed there.
      islandInput(u, island, { ...stamp(island, tick), accountId, kind: 'timer', timer: 'graceEnd', vesselId });
      islandInput(u, island, { ...stamp(island, tick), accountId, kind: 'seat', vesselId, aboard: false });
      continue;
    }
    seated.set(accountId, vesselId);
    if (row?.id === vesselId) continue;
    const clock = u.clockOf(pilot.clockId ?? island.clockId) ?? u.clockOf(island.clockId);
    if (!clock) continue;
    const had = clock.members.get(accountId);
    if (had) had.vesselId = vesselId;
    else {
      clock.members.set(accountId, { accountId, vesselId, bound: false, requestedRate: 1, accepted: true });
      clock.acceptedBy.add(accountId);
      if (clock.kind === 'private' && (clock.hostAccountId === null || !clock.members.has(clock.hostAccountId))) clock.hostAccountId = accountId;
    }
    u.touchMembers(clock, accountId);
    rebind(u, clock);
    pilot.vesselId = vesselId;
    pilot.clockId = clock.id;
    pilot.holding = false;
    u.touch('input', accountId);
    u.effect({ kind: 'seat', accountId, vesselId, clockId: clock.id });
  }
  // A pilot the directory holds aboard a row of this island whom the island does not seat.
  for (const [accountId, was] of [...aboard].sort((a, b) => byId(a[0], b[0]))) {
    if (was.island !== island || seated.has(accountId)) continue;
    // (Taken as a record that may change: it is looked at by the next batch.)
    const pilot = u.pilot(accountId) ?? was.pilot;
    const rec = pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
    if (rec && rec.status !== 'tombstone' && rec.islandId === island.id) {
      // (She took the seat after the batch: it is taken in the island that came back, in her own craft as `takeSeat` takes it.)
      islandInput(u, island, seatInput(stamp(island, tick), accountId, rec));
      continue;
    }
    if (rec && rec.status !== 'tombstone') continue;
    // The row she sat in was rolled back, and the island that came back seats her nowhere: her seat is gone with it.
    const clock = pilot.clockId !== null ? u.clockOf(pilot.clockId) : null;
    clock?.members.delete(accountId);
    const lost = pilot.vesselId;
    pilot.vesselId = null;
    pilot.clockId = null;
    pilot.holding = false;
    u.effect({ kind: 'seat', accountId, vesselId: null, clockId: null });
    u.effect({ kind: 'notice', accountIds: [accountId], notice: 'range', text: 'Rolled back: the craft you sat in came to be after the last save of a flight that was restored', vesselIds: lost !== null ? [lost] : [], untilUpMs: null });
  }
  // Attended is who has a pilot aboard.
  for (const id of island.vessels) {
    const rec = u.vessels.get(id);
    if (!rec || (rec.status !== 'attended' && rec.status !== 'unattended')) continue;
    const status = u.pilotsAboard(id, true).length > 0 ? 'attended' : 'unattended';
    if (rec.status !== status) {
      rec.status = status;
      u.writeRow(rec);
    }
  }
}

/** The hold of a restored island ends: its pilots' clock runs again from where the island stands, behind the one they were on; an island with nobody aboard is its executor's to bring to its clock (the module comment, 6). */
function release(u: UniverseCore, island: IslandRec, answer: IslandRestored): void {
  const gone = island.gone;
  island.heldFor.delete('host');
  delete island.gone;
  if (island.vessels.size === 0) {
    dissolveIsland(u, island);
    answer.closed = true;
    return;
  }
  const pilots = islandPilots(u, island);
  answer.pilots = pilots;
  let clock: ClockRec | undefined = u.clockOf(island.clockId);
  if (!clock) return;
  // (What the island that came back must be told of the record as it stands, whatever its dead host had been told
  // since the batch: the merge that is pending, or none; the rate of a clock nothing plans. A clock that is planned
  // says its rate with every plan, `clockPlan.planClock`, and the one below is planned here.)
  islandInput(u, island, { ...stamp(island), kind: 'mergeAt', mergeTick: island.mergeTick });
  if (clock.kind === 'live' || clock.kind === 'cohort') islandInput(u, island, { ...stamp(island), kind: 'rate', rate: clock.rate });
  // (A pilot who is aboard again only now, her craft was gone when the host was declared gone, is on the clock the
  // island stayed on: she leaves it here, onto a clock of her own, as the others did then.)
  if (pilots.length > 0 && !(clock.behind && clock.behindRate === 0)) clock = fallBehind(u, island.id, 0, 'host') ?? clock;
  if (clock.behind && clock.behindRate === 0 && island.heldFor.size === 0) holdsAgain(u, island.id);
  if (pilots.length === 0) return;
  const left = clock.behindOf !== null ? u.clocks.get(clock.behindOf) : undefined;
  const stood = gone ? Math.max(0, u.up - gone.upMs) / 1000 : 0;
  // (What is flown again: by its new holder before it reported, `UniverseHost.flyTo`, the lost interval up to the directory's
  // tick - what was given in it after the last batch is lost with the host that died - and what the record went back by.)
  const again = (answer.backTicks + answer.flownTicks) / TPS;
  answer.behindSeconds = left ? Math.max(0, u.tickOf(left) - island.tick) / TPS : 0;
  const text = `Flight restored: the server that flew it failed. It stood for ${secondsText(stood)}${again > 0 ? `, and its last ${secondsText(again)} are flown again` : ''}. ${
    left ? `You are ${secondsText(answer.behindSeconds)} behind the clock you were on: REJOIN is offered when the flight is next at rest or coasting, and is yours to take or leave` : 'Your clock went on from where the flight was saved'
  }.${again > 0 ? ` What you did in those ${secondsText(again)} is lost with that server: the flight was flown again without it.` : ''}`;
  u.effect({ kind: 'notice', accountIds: pilots, notice: 'behind', text, vesselIds: [...island.vessels].sort(), untilUpMs: null });
  // (A pilot whose socket was lost while the flight stood: the latch's time, and the dead-man's, begins where the flight flies again.)
  for (const accountId of pilots) armLostTimers(u, accountId);
}
