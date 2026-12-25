/**
 * What an IN-PROCESS session needs of its universe beyond what a host offers a gateway
 * (`LocalSession`): the islands a session sees, and the two DEBUG MUTATORS of `SessionDebug`, a teleport
 * of one vessel and a time jump of the whole universe, carried out on the directory and its host so that both
 * stay consistent (a row, the island record, the island and the far set of every vessel agree afterwards, and
 * the live clock reads the session's tick).
 *
 * THE DEBUG MUTATORS ARE IMPOSSIBLE ON A SHARED UNIVERSE, three ways. (1) The contract: `SessionDebug` is a
 * member of `LocalSession` only; a network session has none, and the wire has no message for either
 * (src/core/contracts/net.ts). (2) Here: both refuse unless the caller presents THE TIME SOURCE THE UNIVERSE
 * RUNS ON and it is a `ManualTime`, a clock its owner moves by hand (a server's is the machine's, and nobody
 * who is not the universe's own process holds it). (3) Here: both refuse a universe with more than one
 * account, with a pilot on any clock but the live one, or with a clock that is not at 1x: there is nobody
 * else whose craft a teleport could pass through and no second clock a time jump could tear from the first.
 *
 * HOW. A vessel a pilot is seated in stays in its island, and the island is MADE ANEW in place (the same
 * island of the directory, a new epoch, the island of src/sim/island built again at the tick about the body
 * with the members put back by value): the seat, the controls and the hold direction go with the vessel.
 * Anything else is put down OUTSIDE the islands, as a passive row of the directory held by value in the far
 * set of the live clock, where the rules find it as they find every vessel that enters the universe
 * (formation admits it, a ship that is in the air gets its own island, debris in the air is flown in the
 * Reduced tier). A time jump moves UP-TIME to where the live clock reads the new tick, so every clock and
 * every timer of the directory sees the time pass, and puts every vessel down again at the new tick with
 * the state it had about its body: conics are re-made at the new instant, ages and birthdays move with the
 * clock. Time only moves forward (U1: a head never decreases).
 *
 * WHAT IT COSTS. The journal of a re-made island starts again with the adds of its members under the new
 * epoch: a replay from a checkpoint taken before a debug mutator does not reproduce the island after it. A
 * flight with a mutator is no mission proof anyway (`cheatCounter`).
 */
import type { PartKey } from '@/core/contracts/ids';
import type { ControlInputs } from '@/core/contracts/controls';
import type { JournalRow } from '@/core/contracts/universe';
import { clockUpMsAt } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { comStateOf, createIsland, orbitOf, railsEventOf, type AddOptions, type Island, type IslandInput, type IslandMember } from '@/sim/island';
import { propagate } from '@/sim/orbit';
import { holdHere } from '@/sim/support/hold';
import { isControllable, rideBody, type Vessel } from '@/sim/vessel';
import type { HostedIsland, UniverseHost } from './host';
import { appeared, dissolveIsland, handOver, stamp } from './islands';
import { ManualTime } from './memory';
import { localDirectory } from './port';
import { TPS, type IslandRec, type VesselRec } from './records';
import type { Universe } from './universe';

/** The islands a session of `clockId` sees, in the order they were made: every island of that clock (in a universe of one, every island there is). */
export function islandsOfClock(host: UniverseHost, clockId: string): HostedIsland[] {
  const out: HostedIsland[] = [];
  for (const h of host.islands.values()) if (h.clockId === clockId) out.push(h);
  return out;
}

/** Why the debug mutators are not available on this universe; null when they are (the module comment, 2 and 3). */
export function debugRefusal(host: UniverseHost, time: unknown): string | null {
  const u = localDirectory(host);
  if (!(time instanceof ManualTime) || u.time !== time) return 'the caller does not own the time the universe runs on';
  if (u.accounts.size > 1) return `the universe has ${u.accounts.size} accounts`;
  for (const clock of u.clocks.values()) {
    if (clock.id !== u.live.id && clock.members.size > 0) return `a pilot is on the clock ${clock.id}`;
    if (clock.rate !== 1) return `the clock ${clock.id} runs at ${clock.rate}x`;
  }
  return null;
}

function requireLocal(host: UniverseHost, time: unknown, what: string): ManualTime {
  const why = debugRefusal(host, time);
  if (why !== null) throw new Error(`debug.${what}: only in an in-process universe of one account on the live clock (${why})`);
  return time as ManualTime;
}

/** A member as it left its island: the vessel with its state about the body, and what the island kept of it. */
interface Left {
  vessel: Vessel;
  bornTick: number;
  revision: number;
  orbit: IslandMember['orbit'];
  railsEvent: IslandMember['railsEvent'];
}

/** The seat of an account in an island, as it is put back. */
interface SeatKept {
  accountId: string;
  vesselId: string;
  controls: ControlInputs;
  sasHold: Vec3 | null;
  reference: 'surface' | 'orbit';
  /** The craft she sits in, when it is not the craft of the vessel's helm; null: the helm's. */
  craftId: string | null;
  at: { key: PartKey; item: string } | null;
  number: number;
}

/** A row of the island's journal, written as the host writes its own (`UniverseHost.journalRow`). */
function journal(host: UniverseHost, h: HostedIsland, kind: Exclude<JournalRow['kind'], 'add'>, input: unknown): void {
  host.journalRow(h, kind, input);
}

const again = (m: Left): { vessel: Vessel; options: AddOptions } => ({ vessel: m.vessel, options: { bornTick: m.bornTick, revision: m.revision, conic: m.orbit ? { orbit: m.orbit, event: m.railsEvent } : undefined } });

/** The state of a vessel whose origin is at `r`, `v` in BCI of `bodyId` at `tick`, as a row holds it: at rest (latitude, longitude, altitude) or the centre of mass on its coast. */
function rowStateOf(host: UniverseHost, vessel: Vessel, bodyId: string, r: Vec3, v: Vec3, tick: number): { landed: boolean; r: Vec3; v: Vec3 } {
  if (vessel.hold !== null) {
    const fixed = quat.rotateInv(host.frames.orientAt(bodyId, tick / TPS), r);
    const radius = v3.len(fixed);
    return { landed: true, r: { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - host.frames.info(bodyId).radius }, v: v3.zero() };
  }
  const com = comStateOf(vessel);
  return { landed: false, r: v3.add(r, v3.sub(com.r, vessel.r)), v: v3.add(v, v3.sub(com.v, vessel.v)) };
}

/** The copies an island holds go back as they came (U4 RELEASE): a copy is no member to carry through a debug mutator. */
function releaseCopies(host: UniverseHost, h: HostedIsland): void {
  const rec = host.u.islandRec(h.id);
  if (!rec) return;
  for (const id of [...rec.copies.keys()].sort()) host.u.holder.release(h.id, id, host.epochOf(h.id));
  host.drain();
}

/** The seats of the pilots aboard the vessels of an island, read before it is emptied. */
function seatsOf(u: Universe, island: Island): SeatKept[] {
  const out: SeatKept[] = [];
  for (const p of u.pilots.values()) {
    const seat = island.seatOf(p.principal);
    if (!seat) continue;
    const v = island.member(seat.vesselId)?.vessel;
    const helmCraft = v ? (v.crafts[v.helm.craft]?.craftId ?? null) : null;
    out.push({ accountId: p.principal, vesselId: seat.vesselId, ...seat.hand, reference: seat.reference, craftId: seat.craftId !== helmCraft ? seat.craftId : null, at: seat.part !== null && seat.item !== null ? { key: seat.part, item: seat.item } : null, number: seat.number });
  }
  return out.sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
}

/**
 * Empty an island. EVERY MEMBER LEAVES THROUGH THE ISLAND'S OWN `remove`, which hands the vessel out with its
 * state about the body (in the star's sphere a member's own `r`, `v` are offsets from the island's reference
 * orbit); the anchor goes last, so no reference orbit is made for the ones that stay a moment longer.
 */
function takeAll(host: UniverseHost, h: HostedIsland): Left[] {
  const island = h.island;
  const anchor = island.anchorId;
  const members: Left[] = island.members.map((m) => ({ vessel: m.vessel, bornTick: m.bornTick, revision: m.revision, orbit: m.orbit, railsEvent: m.railsEvent }));
  const leave = (id: string): void => {
    journal(host, h, 'remove', { vesselId: id, reason: 'left' });
    island.remove(id, 'left');
  };
  for (const m of members) if (m.vessel.id !== anchor) leave(m.vessel.id);
  if (anchor !== null) leave(anchor);
  return members;
}

/**
 * The island `h` of the directory is made anew in place at `tick` about `bodyId` with the given members (their
 * states about that body): a new epoch (what still carries the old one is refused), a new island of
 * src/sim/island under the same id, the seats put back with their controls. Returns the island as the host
 * holds it from here.
 */
function remake(host: UniverseHost, h: HostedIsland, tick: number, bodyId: string, members: readonly { vessel: Vessel; options: AddOptions }[], seats: readonly SeatKept[]): HostedIsland {
  const u = localDirectory(host);
  const rec = u.islandRec(h.id);
  if (!rec) throw new Error(`universe: the island ${h.id} is not the directory's`);
  // (The steps made since the last row are written before the island they were made on is given up.)
  host.journalOf(h.id, Number.MAX_SAFE_INTEGER);
  u.fence(h.id);
  const island = createIsland(host.islandDeps, { id: h.id, tick, bodyId, rate: h.island.rate });
  island.recordOps = h.island.recordOps;
  const made: HostedIsland = { id: h.id, island, clockId: h.clockId, journal: [], replan: new Set(), stepRun: 0, opSeq: h.opSeq, behind: h.behind, upkeepTick: -1, seq: h.seq, order: h.order, checkpointTick: tick, journalBytes: 0, stepped: 0, tail: null };
  // (The island made anew is its own checkpoint, empty: its journal goes on from the next row under the same id.)
  host.adopt(made);
  rec.tick = tick;
  rec.bodyId = bodyId;
  rec.lastReportTick = tick;
  rec.prevReportTick = tick;
  rec.lastReportUpMs = u.up;
  rec.prevReportUpMs = u.up;
  for (const m of members) {
    host.journalAdd(made, m.vessel, m.options);
    island.add(m.vessel, m.options);
    // Every row of the island is stated again at its next report (an Armed member's too: its conic has a new epoch).
    made.replan.add(m.vessel.id);
  }
  // (Given as the host gives its own: journaled, and the island's answer told to the host's taps, `giveInput`.)
  const apply = (input: IslandInput): void => void host.giveInput(made, input);
  for (const s of seats) {
    if (!island.member(s.vesselId)) continue;
    apply({ ...stamp(rec, tick), accountId: s.accountId, kind: 'station', account: s.accountId, vesselId: s.vesselId, craftId: s.craftId, key: s.at?.key ?? null, item: s.at?.item ?? null, number: s.number });
    apply(island.inputOf(s.accountId, { kind: 'controls', controls: s.controls, sasHold: s.sasHold }, { tick, seq: 0 }));
    apply(island.inputOf(s.accountId, { kind: 'reference', reference: s.reference }, { tick, seq: 0 }));
  }
  journal(host, made, 'margins', null);
  island.refreshMargins();
  return made;
}

/**
 * A row an island holds becomes a passive row of the directory at `tick`, WHATEVER the vessel is doing (the
 * hand-over of `toPassive` without its refusals: a debug mutator moves a vessel that burns, flies or stands).
 * The caller states the row and lets the rules look at it (`restate`).
 */
function releaseToDirectory(u: Universe, rec: VesselRec, island: IslandRec, tick: number): void {
  island.vessels.delete(rec.id);
  for (const key of [...island.clearing.keys()]) {
    const pair = island.clearing.get(key)!;
    if (pair.a === rec.id || pair.b === rec.id) island.clearing.delete(key);
  }
  if (rec.clockId !== null) u.clockOf(rec.clockId)?.vessels.delete(rec.id);
  rec.clockId = null;
  rec.status = 'passive';
  rec.integrated = false;
  rec.inContact = false;
  rec.softCapture = false;
  u.passiveCount++;
  handOver(u, rec, null, tick);
  u.indexPassive(rec);
  if (island.vessels.size === 0) dissolveIsland(u, island);
}

/** A row the directory holds is stated at `tick` as the vessel now is (given in BCI of `bodyId`), passive, and the rules look at it as at a vessel that has just appeared. */
function restate(host: UniverseHost, rec: VesselRec, vessel: Vessel, bodyId: string, tick: number): void {
  const u = localDirectory(host);
  const s = rowStateOf(host, vessel, bodyId, vessel.r, vessel.v, tick);
  if (rec.status === 'reduced') {
    // A Reduced piece: its report with `coasting` makes it passive at the tick, with the clock that paced it watching its next fate.
    u.reportReduced(rec.id, Math.max(tick, rec.headTick), { bodyId, landed: s.landed, r: s.r, v: s.v }, true);
    return;
  }
  u.unindexPassive(rec);
  u.setState(rec, Math.max(tick, rec.headTick), bodyId, s.landed, s.r, s.v);
  u.chains.delete(rec.id);
  if (!isControllable(vessel)) for (const c of rec.crafts) c.command = false;
  u.indexPassive(rec);
  u.writeRow(rec);
  appeared(u, rec, u.live.id);
}

/**
 * The row of a passive vessel the host holds outside the islands is brought to `tick`: its head and its state
 * are where its far set has the vessel now, on the same coast (what `settle` of the directory does along the
 * row's chain, read off the vessel itself). A pilot who then takes its seat is seated on the live clock from
 * there (U8b (iii)). False when the host holds no such vessel outside an island, or it is not passive.
 */
export function settleOutside(host: UniverseHost, vesselId: string, tick: number): boolean {
  const u = localDirectory(host);
  const rec = u.vessels.get(vesselId);
  const at = host.farObject(vesselId);
  if (!rec || !at || rec.status !== 'passive' || rec.headTick >= tick) return false;
  at.far.sync(at.object, tick);
  if (at.object.removed || at.object.waiting || at.far.lagging(at.object)) return false;
  const s = rowStateOf(host, at.object.vessel, at.object.bodyId, at.object.vessel.r, at.object.vessel.v, tick);
  u.unindexPassive(rec);
  u.setState(rec, tick, at.object.bodyId, s.landed, s.r, s.v);
  u.chains.delete(vesselId);
  u.indexPassive(rec);
  return true;
}

/** A free vessel is put down at a state: nothing holds it there but clamps or the ground it is fixed to. */
function place(vessel: Vessel, r: Vec3, v: Vec3): void {
  vessel.r = v3.clone(r);
  vessel.v = v3.clone(v);
  const { hold } = vessel;
  if (hold?.kind === 'clamps' || hold?.kind === 'fixed') vessel.hold = holdHere(hold.kind);
  else {
    vessel.hold = null;
    vessel.surface = 'none';
  }
}

/**
 * `SessionDebug.setVesselState` on the universe: the vessel `vesselId` is put down at `r`, `v` in BCI of
 * `bodyId` at `tick` (the session's tick), everything else stays where it is. A vessel a pilot is seated in
 * stays in its island, which is made anew about the body (about another body the other members leave for the
 * directory first); any other vessel is put down outside the islands. Throws on a shared universe, on an
 * unknown vessel or body, and on a state that is not finite.
 */
export function debugSetVesselState(host: UniverseHost, time: unknown, tick: number, vesselId: string, bodyId: string, r: Vec3, v: Vec3): void {
  requireLocal(host, time, 'setVesselState');
  const u = localDirectory(host);
  const rec = u.vessels.get(vesselId);
  const h = host.islandOfMember(vesselId);
  const at = h ? null : host.farObject(vesselId);
  if (!rec || rec.status === 'tombstone' || (!h && !at) || !u.defs.bodies[bodyId] || !v3.isFinite(r) || !v3.isFinite(v)) throw new Error('debug.setVesselState: unknown vessel or body, or a state that is not finite');
  if (h && rec.islandId === h.id && rec.status === 'attended') {
    const island = h.island;
    const islandRec = u.islandRec(h.id)!;
    const here = island.bodyId;
    const at0 = island.tick;
    const seats = seatsOf(u, island);
    releaseCopies(host, h);
    if (bodyId !== here) {
      // About another body the island cannot hold the others: each leaves for the directory where it is, by value.
      for (const m of island.members.slice()) {
        const other = u.vessels.get(m.vessel.id);
        if (m.vessel.id === vesselId || !other || other.islandId !== h.id) continue;
        if (u.pilotsAboard(other.id, true).length > 0) throw new Error(`debug.setVesselState: ${other.id} of the same island has a pilot aboard`);
        const about = island.stateOf(other.id)!;
        const s = rowStateOf(host, m.vessel, here, about.r, about.v, at0);
        if (other.headTick <= at0) u.setState(other, at0, here, s.landed, s.r, s.v);
        u.chains.delete(other.id);
        if (!isControllable(m.vessel)) for (const c of other.crafts) c.command = false;
        releaseToDirectory(u, other, islandRec, at0);
        u.writeRow(other);
        // (The host moves the vessel by value into the far set of the clock that paces it: the hand-over's effect.)
        host.drain();
        appeared(u, other, h.clockId);
      }
    }
    const left = takeAll(host, h);
    const was = left.find((m) => m.vessel.id === vesselId)!;
    place(was.vessel, r, v);
    const members = left.map((m) => (m === was ? { vessel: m.vessel, options: { bornTick: m.bornTick, revision: m.revision + 1 } } : again(m)));
    const made = remake(host, h, at0, bodyId, members, seats);
    host.report(made);
  } else {
    let vessel: Vessel;
    let from: { bornTick: number; revision: number };
    if (h) {
      const island = h.island;
      const m = island.member(vesselId)!;
      from = { bornTick: m.bornTick, revision: m.revision };
      const at0 = island.tick;
      journal(host, h, 'remove', { vesselId, reason: 'removed' });
      vessel = island.remove(vesselId, 'removed')!;
      const islandRec = u.islandRec(h.id);
      if (islandRec?.copies.has(vesselId)) u.holder.release(h.id, vesselId, host.epochOf(h.id));
      else if (islandRec && rec.islandId === h.id) {
        if (u.pilotsAboard(vesselId, true).length > 0) throw new Error(`debug.setVesselState: ${vesselId} has a pilot aboard who is not seated in it`);
        releaseToDirectory(u, rec, islandRec, at0);
      }
      host.drain();
      if (host.islands.get(h.id) === h && island.members.length > 0) {
        journal(host, h, 'margins', null);
        island.refreshMargins();
      }
    } else {
      const o = at!.far.take(vesselId, tick);
      if (!o) throw new Error(`debug.setVesselState: ${vesselId} cannot be taken at this tick (it waits for the ground of its body, or it is gone)`);
      vessel = o.vessel;
      from = { bornTick: o.bornTick, revision: o.revision };
    }
    place(vessel, r, v);
    restate(host, rec, vessel, bodyId, tick);
    host.hold(vessel, bodyId, tick, u.live.id, { bornTick: from.bornTick, revision: from.revision + 1 });
  }
  host.settle();
}

/**
 * `SessionDebug.setUt` on the universe: the clock goes from `fromTick` (the session's tick) to `toTick`, and
 * every vessel keeps the state it has about its body. Up-time moves to where the live clock reads `toTick`;
 * every island is made anew at `toTick` with its members' conics re-made at the new instant; the far sets and
 * the rows of the directory follow; ages and birthdays move with the clock. Throws on a shared universe and
 * on a tick before the present one (U1: a head never decreases).
 */
export function debugSetTick(host: UniverseHost, time: unknown, fromTick: number, toTick: number): void {
  const clock = requireLocal(host, time, 'setUt');
  const u = localDirectory(host);
  if (!Number.isSafeInteger(toTick)) throw new Error('debug.setUt: invalid time');
  const shift = toTick - fromTick;
  if (shift < 0) throw new Error(`debug.setUt: the clock of a universe does not go back (from tick ${fromTick} to ${toTick}): a head never decreases (U1)`);
  if (shift === 0) return;
  const from = fromTick / TPS;
  const to = toTick / TPS;
  const islands = [...host.islands.values()];
  for (const h of islands) {
    if (h.island.tick !== fromTick) throw new Error(`debug.setUt: the island ${h.id} stands at tick ${h.island.tick}, the clock at ${fromTick}`);
    releaseCopies(host, h);
  }
  const taken = islands.filter((h) => host.islands.get(h.id) === h).map((h) => ({ h, bodyId: h.island.bodyId, seats: seatsOf(u, h.island), left: takeAll(host, h) }));
  // Up-time moves to where the live clock reads the new tick: every clock and every timer of the directory sees the time pass.
  const at = clockUpMsAt(u.live, toTick);
  if (at === null) throw new Error('debug.setUt: the live clock never reads that tick');
  if (at > clock.upMs()) clock.advance(at - clock.upMs());
  // Birthdays move with the clock (a fragment's lifetime is counted from the tick its craft joined it).
  for (const rec of u.vessels.values()) for (const c of rec.crafts) c.joinedTick += shift;
  // The vessels outside the islands: their conics are re-made at the new instant from where they are, and their rows state them there.
  for (const clockId of [...u.clocks.keys()]) {
    const far = host.far(clockId);
    far.shiftClock(shift, from, to);
    for (const o of far.objects.slice()) {
      if (o.removed) continue;
      far.sync(o, toTick);
      const rec = u.vessels.get(o.vessel.id);
      if (o.removed || !rec || rec.islandId !== null || (rec.status !== 'passive' && rec.status !== 'reduced')) continue;
      if (rec.status === 'reduced') {
        const s = rowStateOf(host, o.vessel, o.bodyId, o.vessel.r, o.vessel.v, toTick);
        u.reportReduced(rec.id, toTick, { bodyId: o.bodyId, landed: s.landed, r: s.r, v: s.v }, o.tier !== 'reduced');
      } else restate(host, rec, o.vessel, o.bodyId, toTick);
    }
  }
  for (const t of taken) {
    const members = t.left.map((m) => {
      const orbit = m.orbit ? orbitOf(host.frames, t.bodyId, propagate(m.orbit, from), to) : null;
      return { vessel: m.vessel, options: { bornTick: m.bornTick + shift, revision: m.revision, conic: orbit ? { orbit, event: m.railsEvent ? railsEventOf(host.frames, t.bodyId, orbit, to, false, true) : null } : undefined } };
    });
    const made = remake(host, t.h, toTick, t.bodyId, members, t.seats);
    // What is held on its body rides it: it stands where the body has carried it at the new instant.
    for (const m of made.island.members) if (m.vessel.hold !== null) rideBody(m.vessel, made.island.environmentOf(m.vessel.id)!, 0);
    host.report(made);
  }
  host.settle();
}
