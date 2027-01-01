/** What the store holds of a host, and the host made again from it. */
import { type DirectoryTable, HOST_TABLES, type JournalRow, type StoredUniverse, type StoredValue } from '@/core/contracts/universe';
import { type AdvanceReport, decodeIsland, defsHashOf, type FarObject, FarSet, type Island, type IslandInput, railsStateAt, setFromCom } from '@/sim/island';
import type { Orbit } from '@/sim/orbit';
import { orbitClearForEver } from '@/sim/orbit/conjunction';
import { decodeVessel, encodeVessel, libraryResolver, structureOf, type Vessel } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { isCraft } from '../kinds';
import { TPS } from '../records';
import { byId, type HostedIsland } from './api';
import { bytesOfText, type FarKind, type FarRow, type Figures, textOfBytes } from './documents';
import { addDoc, addOptionsOf, epochOf, eventDoc, eventOfDoc, flushRun, orbitDoc, orbitOfDoc, rowBytes } from './journal';
import { peopleBack } from './people';
import { fillByRule, ReplayLanding, replayRow } from './replay';
import { seatDoc, seatOfDoc } from './seats';
import { figuresOf } from './states';
import { waitsForTerrain } from './terrain';
import type { Arriving } from './transfers';
import { farSetOf, inOrder, islandOfMember, orderOf } from './world';

/** What the store holds of a vessel the host keeps outside every island (the `far` document and the vessel's own): compared at every batch, member by member, with the object as it stands. */
export interface FarWritten {
  /** The object itself, or the entry of `arriving`: another one under the same id is another stay. */
  object: FarObject | Arriving;
  clockId: string;
  bodyId: string;
  kind: FarKind;
  /** The tick the stored vessel's state is of, and the tick a Reduced piece has been stepped to since. */
  tick: number;
  steppedTick: number;
  revision: number;
  orbit: Orbit | null;
  event: FarObject['railsEvent'];
  /** The vessel as it flies, when it is not one that rests or coasts: the codec's bytes as text. */
  flight: string | null;
  figures: Figures | null;
}

/** The document `hosted/<islandId>` (`UniverseHost.hostedDoc`). */
export type HostedBase = [clockId: string, opSeq: number, lookLag: number, behind: boolean, terrainWait: boolean, terrainHold: boolean, terrainText: string | null, replan: string[], clones: string[], order: number];

/**
 * `stands`: under the canonical cut, the tick the island stood at when the batch was written; `work`: the bucket of the
 * work bound as it stood then (`HostedIsland.work`: the bucket, the work of the last step, and how many up-time ticks
 * before the batch it was last given to, and 1 when its last pass left it late). Null without the cut.
 */
export type HostedDoc = [...HostedBase, queued: QueuedDoc[], stands: number | null, work: [bucket: number, step: number, lag: number] | [bucket: number, step: number, lag: number, late: 1] | null];

/** An input the host answered 'queued' as `hosted/<islandId>` holds it (`QueuedInput`): present only while the island holds one. */
export type QueuedDoc = [accountId: string, seq: number, vesselId: string, stampTick: number, tick: number];

/** The store holds something of ONE island or vessel that no restore can be made of; the rest of the store is sound. A restore without that row may succeed. */
export class UnreadableRow extends Error {
  constructor(
    readonly table: 'parked' | 'island_ckpt',
    readonly key: string,
    why: string,
  ) {
    super(why);
  }
}

// WHAT A RESTART NEEDS OF THE HOST. `restoreHost` makes a host again from the store alone, over the directory `restoreUniverse`
// made from the same store, and the host that comes back goes on as the one that wrote the last batch: the same hashes, the same
// decisions.
//   AN ISLAND: its newest checkpoint (the island codec's bytes) and its journal from there on, replayed in order. A checkpoint is
// written when the island is opened (the empty island: every vessel then enters it by an `add` row, by value), and at the cadence
// of `HostOptions.checkpoints`. No structural change needs one: a merge, a split and a hand-over are `add` and `remove` rows. A
// closed island's checkpoint and journal are dropped (`bytes: null`).
//   BESIDE IT: what the host keeps of an island that neither its bytes nor its journal hold (`hosted/<id>`), written with every
// batch in which it changed.
//   A FAR MEMBER, a vessel the host holds by value outside every island: `parked` (its document; of one that is under way the vessel
// codec's bytes, in its row of `far`) and `far/<id>` (the clock that paces it, its body, tier, conic, event, the tick its state is
// of), written in the batch in which the vessel came to be held so and again when what they hold changed. A far set is REBUILT from
// them (`restoreFar`), never read from an image of itself.
//   THE DOCUMENT OF EVERY VESSEL, a member of an island too (./documents.ts): where a later build that cannot read the island puts it.
//   THE HOST'S OWN: the order vessels came into being in, the number of each account's last input, the seats that wait with a
// vessel the directory holds, the neighbour lists (`host/...`).
// A BATCH IS THE DIRECTORY AND ITS ISLANDS AT ONE MOMENT: `writeAhead` runs at the head of every `Universe.flush`, whoever calls
// it, and writes the steps not yet journaled, the checkpoints that are due and the documents that changed, so the island a restart
// replays stands where the directory's records say.

/** Write a document of the host's tables when it differs from what the store holds; `null` deletes it. */
export function putDoc(host: HostImpl, table: DirectoryTable, key: string, doc: StoredValue | null): void {
  if (host.cadence === null || host.restoring) return;
  const at = `${table}|${key}`;
  if (doc === null) {
    if (!host.docs.delete(at)) return;
    host.u.write({ kind: 'row', table, key, row: null });
    return;
  }
  const text = JSON.stringify(doc);
  if (host.docs.get(at) === text) return;
  host.docs.set(at, text);
  host.u.write({ kind: 'row', table, key, row: doc });
}

export function putIds(host: HostImpl): void {
  putDoc(host, 'host', 'ids', { arrivals: host.arrivals, opened: host.opened });
}

/** The vessel codec of this universe's definitions (the island codec's own: a vessel it reads back is the vessel). */
export function codecOf(host: HostImpl): NonNullable<HostImpl['codecDefs']> {
  return (host.codecDefs ??= { hash: defsHashOf(host.u), resolver: libraryResolver(host.u.defs) });
}

/** A vessel by value, in the vessel codec. */
export function bytesOf(host: HostImpl, vessel: Vessel): Uint8Array {
  return encodeVessel(vessel, { defsHash: codecOf(host).hash, refs: codecOf(host).resolver });
}

export function vesselOfBytes(host: HostImpl, bytes: Uint8Array): Vessel {
  return decodeVessel(bytes, { resolver: codecOf(host).resolver }).vessel;
}

/** The island has something for the next batch. */
export function touch(host: HostImpl, h: HostedIsland): void {
  if (host.cadence !== null) host.unwrittenIslands.add(h);
}

/** An object at rest was changed in place (its anchor, its parts): the store holds it as it was until the next batch writes it again, as if it were new. */
export function changedAtRest(host: HostImpl, vesselId: string, clockId: string): void {
  host.farWritten.delete(vesselId);
  host.farTouched.add(vesselId);
  host.unwrittenFars.add(clockId);
}

/** Something was done to a vessel that nobody sees by its parts and links: what it holds goes into its document with the next batch. */
export function deedDone(host: HostImpl, vesselId: string): void {
  const clockId = host.home.get(vesselId);
  const h = clockId === undefined ? islandOfMember(host, vesselId) : null;
  if (clockId !== undefined) changedAtRest(host, vesselId, clockId);
  else if (h) touch(host, h);
  else return;
  host.deeds.add(vesselId);
}

/** What the host keeps beside an island, as the document `hosted/<id>` (a list: it is written with every batch of a control tick). */
export function hostedDoc(host: HostImpl, h: HostedIsland): HostedDoc {
  // (The tick formation last looked at is written as HOW FAR BEHIND THE ISLAND'S TICK it is, 0 at every landing and
  // control tick, -1 for an island nothing has looked at: the document of an island that coasts or steps and
  // changes nothing else is the same document, and is not written again.)
  const lookLag = h.tail ? h.lookLag ?? -1 : h.upkeepTick < 0 ? -1 : h.island.tick - h.upkeepTick;
  const doc: HostedBase = [h.clockId, h.opSeq, lookLag, h.behind, h.terrainWait ?? false, h.terrainHold ?? false, h.terrainText ?? null, [...h.replan].sort(byId), [...(host.cloneIds.get(h.id) ?? [])].sort(byId), h.order];
  // WHAT THE HOST ANSWERED 'QUEUED' AND THE ISLAND STILL HOLDS (`queuedInputs`), in the batch of the input's own
  // journal row: an acknowledgement is sent only for an input that is durable, so a restored host knows of every
  // queued input a client was told of, and can say so when it is never applied (`dropQueued`).
  const queue = (host.queuedInputs.get(h.id) ?? []).map((q): QueuedDoc => [q.accountId, q.seq, q.vesselId, q.stampTick, q.tick]);
  // WHERE THE ISLAND STANDS. Under the canonical cut a landing the rule implies is written nowhere, so the end of the journal is
  // not where the island stands; NOR IS THE DIRECTORY'S RECORD (a jump of its clock moves the record ahead of the island until the
  // host lands it). How far the host had brought the island is implied by no rule: it is written here, and a restore brings the
  // island by the rule to exactly there (`replayTail`). Without the cut every landing is a row.
  // AND THE BUCKET OF THE WORK BOUND (`HostedIsland.work`): how much the island may step in the passes after the batch. Its last
  // refill is written as up-time ticks before the host's last pass (the one document `host/pass`), so that an island that rests
  // writes the same document at every batch.
  if (h.island.canonicalCut) {
    const stands = h.tail ? (h.stands ?? h.island.tick) : h.island.tick;
    const w = h.work;
    if (!w) return [...doc, queue, stands, null];
    // (And whether its last pass left it late: `runPass`.)
    return [...doc, queue, stands, w.late === true ? [w.bucket, w.step, (host.passUpTick ?? w.at) - w.at, 1] : [w.bucket, w.step, (host.passUpTick ?? w.at) - w.at]];
  }
  return [...doc, queue, null, null];
}

/** A checkpoint of an island as it stands (its pending steps journaled first): the store drops its journal before it. */
export function writeCheckpoint(host: HostImpl, h: HostedIsland, bytes: Uint8Array = h.island.encode()): void {
  flushRun(host, h);
  h.island.letPastGo();
  host.u.write({ kind: 'checkpoint', checkpoint: { islandId: h.id, epoch: epochOf(host, h.id), tick: h.island.tick, journalSeq: h.seq, bytes, host: null } });
  h.checkpointTick = h.island.tick;
  h.journalBytes = 0;
  h.stepped = 0;
  writeDocuments(host, h, true);
}

/** The documents of the members of an island, for the next batch: of those something was done to, and with `again` of every one that is at a place to go back to. */
function writeDocuments(host: HostImpl, h: HostedIsland, again: boolean): void {
  if (host.cadence === null) return;
  for (const { vessel, bornTick } of h.island.members) {
    if (!isItself(host, h, vessel)) continue;
    host.documents.flies(vessel, h.island.stateOf(vessel.id), h.island.bodyId, h.island.tick, bornTick, again, host.deeds.delete(vessel.id));
  }
}

/** Not a copy made for the island. (One that nobody flies stands there as itself beside one that somebody does, and its row names no island.) */
function isItself(host: HostImpl, h: HostedIsland, vessel: Vessel): boolean {
  const holder = host.u.vessels.get(vessel.id)?.islandId;
  return !host.clones.has(vessel) && (holder === h.id || holder === null);
}

/** What a build that cannot read the islands would find somewhere else than where it is now: it is under thrust, in the air, or on a coast that is open or meets something. */
export function underWay(host: HostImpl): { vessel: Vessel; island: Island }[] {
  const out: { vessel: Vessel; island: Island }[] = [];
  for (const h of host.islands.values()) {
    for (const { vessel } of h.island.members) {
      if (isItself(host, h, vessel) && !host.documents.mayStay(vessel, h.island.stateOf(vessel.id)!, h.island.bodyId, h.island.tick)) out.push({ vessel, island: h.island });
    }
  }
  return out;
}

/**
 * Checkpoint every island now (the executor's stop of a graceful restart: the journal of a build is not read by the next). AN
 * ISLAND THAT CARRIES A REPORT FOR ITS NEXT ADVANCE IS NOT CHECKPOINTED (`HostedIsland.carries`): its journal's tail stands, and
 * its id is returned. An executor that must leave no journal behind runs one more pass (an advance reports what is carried) and
 * calls again; the list is empty when every island is written.
 */
export function checkpointAll(host: HostImpl): string[] {
  const carrying: string[] = [];
  if (host.cadence === null) return carrying;
  for (const h of host.islands.values()) {
    if (h.tail) continue;
    if (h.carries) carrying.push(h.id);
    else writeCheckpoint(host, h);
  }
  return carrying.sort(byId);
}

/** So much of its cadence a checkpoint waits at most for a tick behind which nothing will be wanted: a few seconds of a minute. */
const WAITS = 1 / 16;

/** The checkpoint of an island is due (`HostOptions.checkpoints`: by ticks, or by the bytes its journal has grown by). */
export function checkpointDue(host: HostImpl, h: HostedIsland): boolean {
  const c = host.cadence;
  if (c === null || h.tail) return false;
  // (By the ticks it was STEPPED, not by those it passed on rails or rested through: `CheckpointCadence`.)
  const over = Math.max(h.stepped / c.ticks, h.journalBytes / c.journalBytes) - 1;
  return over >= WAITS || (over >= 0 && allIsHeard(host, h));
}

/**
 * All that the drivers have done up to now is here. Behind a checkpoint no late hand goes back, and their own craft would jump under
 * them; but a line keeps its order, and of whom something for this tick or a later one is here nothing for an earlier one will come.
 */
function allIsHeard(host: HostImpl, h: HostedIsland): boolean {
  const ahead = new Set(host.queuedInputs.get(h.id)?.flatMap((q) => (q.tick >= h.island.tick ? [q.accountId] : [])));
  return h.island.goesBackFor().every((account) => ahead.has(account));
}

/**
 * WHAT IS WRITTEN PER SECOND IS THE INPUTS AND THE EVENTS, NOT THE STATE. A stepped island changes three things at every control
 * tick that are STATE and nothing else: how far it was stepped (the `step` row of its journal), where the directory holds it, and
 * the live part of the rows it reports. All three are functions of its checkpoint and its journal; they are in the store so that a
 * restart need not derive them, and they are written once per batch, in every batch, whoever makes it. This decides WHEN THE HOST
 * ITSELF MAKES ONE at a control tick of a stepped island:
 *   - stepped `CheckpointCadence.eventTicks` since the last batch AND anything waits that is not such state
 *     (`UniverseCore.decided`: an input's row, a vessel born or gone, a hand-over, a seat, a record of any kind), or the advance
 *     itself said something (an event, an operation, the island's `replan`, a frame change);
 *   - stepped `CheckpointCadence.stateTicks` since the last batch: the coarse interval at which the store's copy of a thrusting
 *     vessel's state is refreshed.
 * Nothing in memory waits for a batch: every decision reads the rows as the last report set them, and one that is WRITTEN carries
 * the state of that moment. A crash loses the steps and the inputs since the last batch. An input is durable when its batch is, and
 * its acknowledgement waits for that (`HostMessages.take`, which makes a batch itself whenever something waits). A host that writes
 * nothing ahead (`checkpoints: null`) hands its journal on at every control tick.
 */
export function batchDue(host: HostImpl, h: HostedIsland, report: AdvanceReport): boolean {
  const c = host.cadence;
  if (c === null) return true;
  const stepped = h.unwritten ?? 0;
  if (stepped >= c.stateTicks) return true;
  // (EVERY BATCH HOLDS THE STATE OF EVERY ISLAND THAT WAS STEPPED SINCE THE BATCH BEFORE: a batch per input would
  // write the state of a whole lobby at the rate of its inputs. What is not state waits `eventTicks` at most.)
  if (stepped < c.eventTicks) return false;
  return report.events.length > 0 || report.ops.length > 0 || report.replan.length > 0 || report.arrivals.length > 0 || report.departures.length > 0 || !!report.frameChange || host.u.decided;
}

/**
 * THE HOST'S PART OF A BATCH (`UniverseCore.hostWrites`): for every island that moved, the steps since its
 * last journal row, a checkpoint when the cadence says so, and its `hosted` document when it changed; for
 * every far set that was touched, the vessels that came to be held, changed, or are no longer held.
 */
export function writeAhead(host: HostImpl): void {
  // (The up-time of the last pass that gave the islands work: their buckets beside them are written against it.)
  if (host.passUpTick !== null) putDoc(host, 'host', 'pass', host.passUpTick);
  if (host.seqUnwritten.size > 0) {
    // (By account id: the order the inputs came in is in the journal, not here.)
    for (const accountId of [...host.seqUnwritten].sort(byId)) putDoc(host, 'host', `seq/${accountId}`, host.inputSeq.get(accountId) ?? 0);
    host.seqUnwritten.clear();
  }
  if (host.unwrittenIslands.size > 0) {
    for (const h of host.unwrittenIslands) {
      // (Whatever it was stepped since the last batch is in this one: `batchDue`.)
      h.unwritten = 0;
      if (host.islands.get(h.id) !== h) continue;
      flushRun(host, h);
      writeDocuments(host, h, false);
      putDoc(host, 'hosted', h.id, hostedDoc(host, h));
    }
    host.unwrittenIslands.clear();
  }
  if (host.cadence === null) {
    host.unwrittenFars.clear();
    host.farTouched.clear();
    host.deeds.clear();
    return;
  }
  // (Nothing to look at while no far set was touched and no vessel is, or was written as, on its way to an island.)
  if (host.unwrittenFars.size > 0 || host.arriving.size > 0 || host.arrivingWritten.size > 0) writeFars(host);
  host.deeds.clear();
  host.documents.close();
}

/** How long a vessel at rest that nobody asks for stays built, ms of up-time: whoever is near one asks for it many times a second. */
const ASKED_FOR_MS = 10_000;

/** What nobody has asked for lately and is written is let go: its row and its document are all there is of it (`farObject` builds it again). Once a pass. */
export function putAway(host: HostImpl): void {
  if (host.cadence === null) return;
  for (const [id, asked] of host.awake) {
    if (host.u.up - asked < ASKED_FOR_MS) return;
    host.awake.delete(id);
    const clockId = host.home.get(id);
    const far = clockId !== undefined ? host.fars.get(clockId) : undefined;
    const o = far?.find(id);
    if (!far || !o?.resting) continue;
    const w = host.farWritten.get(id);
    if (w?.object !== o || w.flight !== null || host.farTouched.has(id) || !mayBeAway(host, id)) {
      host.awake.set(id, host.u.up);
      continue;
    }
    far.withdraw(o);
    host.farTouched.delete(id);
    host.farWritten.delete(id);
    host.documents.putAway(id);
  }
}

/** The directory holds it, and no rule looks at the vessel itself as time goes by (a light piece nobody can command is let go when it has lain for a while: `expireFragments`). */
function mayBeAway(host: HostImpl, vesselId: string): boolean {
  const rec = host.u.vessels.get(vesselId);
  return rec?.status === 'passive' && (rec.massKg >= host.u.rules.contact.fragmentMassLimit || rec.crafts.some((c) => isCraft(host.u, c)));
}

/** What a far object is to the store: its kind (tier, or waiting for its run). */
export function farKindOf(o: FarObject): FarKind {
  return o.waiting ? 'waiting' : o.tier;
}

/**
 * The far members as the store must hold them (`restoreFar` is the other half). An object that is new, or whose tier changed, is
 * written whole (its document and `far/<id>`); one whose conic, event, body or clock changed, its document; a Reduced piece that was
 * stepped, the tick it stands at (`host/tick/<id>`: its state is its stored state stepped to there by its own model). A vessel the
 * host no longer holds outside an island has all three deleted. AN OBJECT AT REST IS LOOKED AT WHEN IT WAS TOUCHED and at no other
 * batch: nothing of it changes by itself.
 */
export function writeFars(host: HostImpl): void {
  const seen = new Set<string>();
  const write = (id: string, object: FarObject | Arriving, vessel: Vessel, clockId: string, bodyId: string, kind: FarKind, tick: number, bornTick: number, revision: number, order: number, orbit: Orbit | null, event: FarObject['railsEvent'], extra: StoredValue): void => {
    seen.add(id);
    const w = host.farWritten.get(id);
    const same = w !== undefined && w.object === object && w.kind === kind;
    let flight: string | null = same ? w.flight : null;
    let figures: Figures | null = same ? w.figures : null;
    if (same && w.clockId === clockId && w.bodyId === bodyId && w.revision === revision && w.orbit === orbit && w.event === event && (kind !== 'reduced' ? w.tick === tick : w.steppedTick === tick)) return;
    if (same && kind === 'reduced' && w.clockId === clockId && w.bodyId === bodyId && w.revision === revision) {
      // Stepped, and nothing else: the tick alone.
      w.steppedTick = tick;
      putDoc(host, 'host', `tick/${id}`, tick);
      return;
    }
    if (!same) {
      // WHAT IS DERIVED OF A VESSEL OUTSIDE AN ISLAND IS WRITTEN AS OF THE TICK ITS STATE IS OF, not as whoever
      // looked at it last left it: its age (`FarSet.stampAges`), and on a conic its position and velocity (the
      // conic's; a vessel at rest is where its anchor says, `rideBody`). Two universes that hold the same far
      // member write the same bytes.
      vessel.age = (tick - bornTick) / TPS;
      if (kind === 'rails' && orbit !== null && vessel.hold === null) {
        const s = railsStateAt(orbit, tick / TPS);
        setFromCom(vessel, s.r, s.v);
      } else if (kind === 'rails' && vessel.hold !== null) host.fars.get(clockId)?.sync(object as FarObject, tick);
      // (What is under way is stored as it flies, beside the document it goes back to when a later build cannot read it.)
      if (kind !== 'rails') host.documents.flies(vessel, null, bodyId, tick, bornTick, false, host.deeds.has(id));
      if (kind === 'rails' && host.documents.rests(vessel, bodyId, tick, bornTick)) {
        const env = host.fars.get(clockId)!.envOf(object as FarObject, tick / TPS);
        env.sunDir = vessel.sun.dir;
        env.sunVisibility = vessel.sun.visibility;
        figures = figuresOf(vessel, env);
      } else flight = textOfBytes(bytesOf(host, vessel));
    }
    // (A document that is written with its vessel holds the tick of that state; one written alone, of a Reduced piece, the tick its stored vessel is of.)
    const stateTick = same && kind === 'reduced' ? w.tick : tick;
    putDoc(host, 'far', id, [clockId, bodyId, kind, stateTick, bornTick, revision, order, orbit ? orbitDoc(orbit) : null, eventDoc(event), extra, flight, figures]);
    putDoc(host, 'host', `tick/${id}`, stateTick === tick ? null : tick);
    if (kind === 'arriving') host.arrivingWritten.add(id);
    else host.arrivingWritten.delete(id);
    host.farWritten.set(id, { object, clockId, bodyId, kind, tick: stateTick, steppedTick: tick, revision, orbit, event, flight, figures });
  };
  const touched = new Map<string, FarObject[]>();
  for (const id of host.farTouched) {
    const clockId = host.home.get(id);
    const o = clockId !== undefined ? host.fars.get(clockId)?.find(id) : null;
    if (clockId === undefined || !o?.resting) continue;
    if (!host.awake.has(id)) host.awake.set(id, host.u.up);
    const list = touched.get(clockId);
    if (list) list.push(o);
    else touched.set(clockId, [o]);
  }
  for (const clockId of [...host.unwrittenFars].sort(byId)) {
    const far = host.fars.get(clockId);
    if (!far) continue;
    for (const o of inOrder(far.moving, touched.get(clockId))) {
      if (o.removed) continue;
      const id = o.vessel.id;
      // (A copy made for an island of another clock is not here: the vessel itself is, once.)
      if (host.home.get(id) !== clockId) continue;
      write(id, o, o.vessel, clockId, o.bodyId, farKindOf(o), o.reducedTick, o.bornTick, o.revision, o.order, o.orbit, o.railsEvent, null);
    }
  }
  for (const [id, a] of [...host.arriving].sort((x, y) => byId(x[0], y[0]))) {
    write(id, a, a.vessel, '', a.bodyId, 'arriving', a.tick, a.tick, 0, orderOf(host, id), null, null, { member: a.member ? addDoc(id, a.member) : null, seats: a.seats ? a.seats.map(seatDoc) : null });
  }
  // What the store holds of a vessel that is no longer held outside an island: gone with this batch.
  const gone: string[] = [];
  for (const id of new Set([...host.farTouched, ...host.arrivingWritten])) {
    const w = host.farWritten.get(id);
    const home = host.home.get(id);
    if (home !== undefined && host.documents.awayAs(id) !== undefined) {
      host.farTouched.delete(id);
      continue;
    }
    // (Of a far set that was not looked at, the vessel is where it was: it is looked at with the set.)
    if (home !== undefined && !host.unwrittenFars.has(home)) {
      if (w?.kind !== 'arriving' && (!w || w.clockId === home)) continue;
    } else host.farTouched.delete(id);
    if (!seen.has(id) && host.docs.has(`far|${id}`)) gone.push(id);
  }
  // (By vessel id: the order the vessels came to be held in is not state.)
  for (const id of gone.sort(byId)) {
    host.arrivingWritten.delete(id);
    host.farWritten.delete(id);
    putDoc(host, 'far', id, null);
    putDoc(host, 'host', `tick/${id}`, null);
  }
  host.unwrittenFars.clear();
}

/** The store lets go of an island this host no longer holds: its checkpoint and its journal, and what the host kept beside it. */
export function dropIsland(host: HostImpl, h: HostedIsland): void {
  host.unwrittenIslands.delete(h);
  host.cloneIds.delete(h.id);
  if (host.cadence === null) return;
  host.u.write({ kind: 'checkpoint', checkpoint: { islandId: h.id, epoch: epochOf(host, h.id), tick: h.island.tick, journalSeq: h.seq, bytes: null, host: null } });
  putDoc(host, 'hosted', h.id, null);
  putDoc(host, 'host', `near/${h.id}`, null);
}

/**
 * `restoreHost`: this host, which holds nothing yet, becomes the host that wrote the last batch of `stored`.
 */
export async function restoreFrom(host: HostImpl, stored: StoredUniverse): Promise<void> {
  if (host.cadence === null) throw new Error('universe host: a host that writes nothing ahead cannot be restored');
  if (host.islands.size > 0 || host.fars.size > 0 || host.orders.size > 0) throw new Error('universe host: only a host that holds nothing is restored');
  host.restoring = true;
  try {
    const table = (name: DirectoryTable): [string, StoredValue][] => [...(stored.rows.get(name) ?? new Map<string, StoredValue>()).entries()].sort((a, b) => byId(a[0], b[0]));
    // What the store holds of the host's documents is what is written: nothing of the restore is a change.
    for (const name of HOST_TABLES) for (const [key, doc] of table(name)) host.docs.set(`${name}|${key}`, JSON.stringify(doc));

    // The host's own state.
    const stepped = new Map<string, number>();
    for (const [key, doc] of table('host')) {
      const at = key.indexOf('/');
      const kind = at < 0 ? key : key.slice(0, at);
      const id = key.slice(at + 1);
      if (kind === 'ids') {
        const ids = doc as { arrivals: number; opened: number };
        host.arrivals = ids.arrivals;
        host.opened = ids.opened;
      } else if (kind === 'order') host.orders.set(id, doc as number);
      else if (kind === 'seq') host.inputSeq.set(id, doc as number);
      else if (kind === 'pass') host.passUpTick = doc as number;
      else if (kind === 'tick') stepped.set(id, doc as number);
      else if (kind === 'carried') {
        const c = doc as { pilot: string | null; attended: boolean; seats: StoredValue[] };
        host.carried.set(id, { pilot: c.pilot, attended: c.attended, seats: c.seats.map(seatOfDoc) });
      } else if (kind === 'movein') {
        const w = doc as { islandId: string; inputs: StoredValue[] };
        host.movingIn.set(id, { islandId: w.islandId, inputs: w.inputs as unknown as IslandInput[] });
      } else if (kind === 'near') {
        const n = doc as { tick: number; bodyId: string; ids: string[] };
        // (Tick -1: formation has looked at the island and never made a list of it, `putNear`.)
        if (n.tick >= 0) host.neighbours.set(id, { tick: n.tick, bodyId: n.bodyId, ids: [...n.ids] });
        else host.unlisted.add(id);
      }
    }

    // The islands, in the order the host held them: each from its checkpoint, with what was kept beside it.
    const hosted = stored.rows.get('hosted') ?? new Map<string, StoredValue>();
    const found: { id: string; bytes: Uint8Array; tick: number; journalSeq: number; rows: JournalRow[]; doc: HostedDoc }[] = [];
    for (const [id, s] of stored.islands) {
      if (!s.checkpoint || s.checkpoint.bytes === null) continue;
      const doc = hosted.get(id) as HostedDoc | undefined;
      if (!doc) throw new UnreadableRow('island_ckpt', id, 'the store holds its checkpoint and nothing of what its host kept beside it');
      found.push({ id, bytes: s.checkpoint.bytes, tick: s.checkpoint.tick, journalSeq: s.checkpoint.journalSeq, rows: s.journal, doc });
    }
    found.sort((a, b) => a.doc[9] - b.doc[9]);
    for (const f of found) {
      const island = decodeIsland(host.islandDeps, f.bytes);
      if (island.tick !== f.tick) {
        island.dispose();
        throw new UnreadableRow('island_ckpt', f.id, `the checkpoint is of tick ${island.tick}, not of ${f.tick}`);
      }
      island.recordOps = host.recordOps;
      island.canonicalCut = host.cut;
      const d = f.doc;
      const last = f.rows[f.rows.length - 1];
      // WHERE THE ISLAND STOOD WHEN THE BATCH WAS WRITTEN, under the canonical cut (`hostedDoc`'s `stands`): its replay
      // is brought there by the rule after its last row - ALSO WHEN IT HAS NO ROW after its checkpoint (it landed by
      // the rule alone since).
      const stands = island.canonicalCut ? (d[11] ?? undefined) : undefined;
      // (The bucket of the work bound as it stood at the batch, `hostedDoc`: its last refill that many ticks before the batch's up-time.)
      const work = host.passUpTick !== null ? d[12] : null;
      const h: HostedIsland = { id: f.id, island, clockId: d[0], journal: host.retainJournal ? [...f.rows] : [], replan: new Set(d[7]), stepRun: 0, opSeq: d[1], behind: d[3], upkeepTick: -1, lookLag: d[2], terrainWait: d[4], terrainHold: d[5], terrainText: d[6], seq: last && last.seq !== undefined ? last.seq + 1 : f.journalSeq, order: d[9], checkpointTick: f.tick, journalBytes: f.rows.reduce((n, r) => n + rowBytes(r), 0), stepped: 0, tail: f.rows.length > 0 || (stands !== undefined && stands > f.tick) ? [...f.rows] : null, ...(stands !== undefined ? { stands } : {}), ...(work ? { work: { bucket: work[0], step: work[1], at: host.passUpTick! - work[2], ...(work[3] === 1 ? { late: true } : {}) } } : {}) };
      host.islands.set(h.id, h);
      if (d[8].length > 0) host.cloneIds.set(h.id, new Set(d[8]));
      // (What the host that wrote the batch had answered 'queued' of the island's queue: `hostedDoc`.)
      if (d[10].length > 0) host.queuedInputs.set(h.id, d[10].map((q) => ({ accountId: q[0], seq: q[1], vesselId: q[2], stampTick: q[3], tick: q[4] })));
      if (!h.tail) settleRestored(host, h);
    }
    host.islandsVersion++;
    // Each island to its durable tick, by its journal: awaiting ground that is on its way; an island the provider refuses keeps its tail.
    const replay = async (h: HostedIsland): Promise<void> => {
      for (let guard = 0; h.tail && !replayTail(host, h); guard++) {
        if (h.island.terrainRefusal() !== null) break;
        const pending = host.policy.pending();
        if (pending === null) {
          if (guard > 0) throw new Error(`universe host: the replay of island "${h.id}" stands at tick ${h.island.tick} with ${h.tail.length} rows left, and no ground is on its way`);
          continue;
        }
        await pending;
      }
    };
    const unreadable = (id: string) => (error: unknown): never => {
      throw new UnreadableRow('island_ckpt', id, `its journal cannot be replayed: ${error instanceof Error ? error.message : String(error)}`);
    };
    for (const f of found) {
      const h = host.islands.get(f.id)!;
      try {
        await replay(h);
      } catch (error) {
        if (!(error instanceof ReplayLanding)) unreadable(f.id)(error);
        // THE ISLAND DID NOT LAND AN ADVANCE WHERE THE ISLAND THAT WROTE THE JOURNAL DID
        // (a decoded island's Armed schedule is not the one it grew). A restart must not fail on it: the island is
        // made again from its checkpoint and brought, row by row, to the ticks the rows were written at
        // (`replayRow`, tolerant). It holds every input and every member at the ticks the directory knows; what
        // only the order of steps and advances decides (invariant 9: an attitude's last bits, a sun sample) may
        // differ from the island that was lost. Said to whoever restores: `restoredInexact`.
        h.island.dispose();
        h.island = decodeIsland(host.islandDeps, f.bytes);
        h.island.recordOps = host.recordOps;
        h.island.canonicalCut = host.cut;
        h.tail = [...f.rows];
        h.stepped = 0;
        h.inexact = true;
        host.restoredInexact.push(`${h.id}: ${(error as Error).message}`);
        await replay(h).catch(unreadable(f.id));
      }
    }

    // (What the store holds of the members of an island beside it is written: nothing of it is a deed.)
    for (const h of host.islands.values()) {
      for (const { vessel } of h.island.members) {
        const text = stored.parked.get(vessel.id);
        if (text !== undefined && !host.clones.has(vessel)) host.documents.remember(vessel, text);
      }
    }

    // The far sets, rebuilt from the vessels the store holds.
    const reduced: { far: FarSet; object: FarObject; tick: number }[] = [];
    for (const [id, doc] of table('far')) {
      const parked = stored.parked.get(id);
      if (parked !== undefined && staysAway(host, id, doc as FarRow)) {
        host.home.set(id, (doc as FarRow)[0]);
        host.documents.putAway(id, parked);
        continue;
      }
      const made = restoreFar(host, id, doc, parked);
      const to = stepped.get(id);
      if (made && to !== undefined && to > made.object.reducedTick) reduced.push({ ...made, tick: to });
    }

    // The ground every island and far set needs is asked for and awaited (what was refused is the executor's to hold).
    for (;;) {
      let waits = false;
      for (const h of host.islands.values()) if (waitsForTerrain(host, h) && h.island.terrainRefusal() === null && (host.fars.get(h.clockId)?.terrainRefusal() ?? null) === null) waits = true;
      for (const far of host.fars.values()) if (far.terrainHeld() && far.terrainRefusal() === null) waits = true;
      const pending = waits ? host.policy.pending() : null;
      if (pending === null) break;
      await pending;
    }
    // A Reduced piece stands where its own model has stepped it to since its vessel was written.
    for (const r of reduced) {
      r.far.sync(r.object, r.tick);
      const w = host.farWritten.get(r.object.vessel.id);
      if (w) w.steppedTick = r.object.reducedTick;
    }
    host.unwrittenIslands.clear();
    host.unwrittenFars.clear();
    host.farTouched.clear();
    for (const id of host.placed) {
      host.farTouched.add(id);
      host.unwrittenFars.add(host.home.get(id)!);
    }
    host.placed.clear();
  } finally {
    host.restoring = false;
  }
}

/** What the store holds of a vessel outside every island. */
export function farRowOf(host: HostImpl, vesselId: string): FarRow {
  return JSON.parse(host.docs.get(`far|${vesselId}`)!) as FarRow;
}

/** The conic of a row of `far`; null of one at rest. */
export function orbitOfRow(row: FarRow): Orbit | null {
  return row[7] === null ? null : orbitOfDoc(row[7]);
}

/** What the store holds of a vessel says that it rests or coasts clear of everything: there is nothing to build before somebody asks. */
function staysAway(host: HostImpl, vesselId: string, row: FarRow): boolean {
  if (row[2] !== 'rails' || row[11] === null || !mayBeAway(host, vesselId)) return false;
  const orbit = orbitOfRow(row);
  return orbit === null || orbitClearForEver(host.u.system, orbit);
}

/** The members of a restored island that are copies made for it are known as such again (when its journal is replayed to its end). */
export function recloned(host: HostImpl, h: HostedIsland): void {
  for (const id of host.cloneIds.get(h.id) ?? []) {
    const m = h.island.member(id);
    if (m) host.clones.add(m.vessel);
  }
}

/** Apply the rows of a restored island's journal that are still to be replayed, as far as the ground allows. True when none is left. */
export function replayTail(host: HostImpl, h: HostedIsland): boolean {
  const tail = h.tail;
  if (!tail) return true;
  h.island.replays = true;
  // (The rule `runPass` steps by. Asking is the request.)
  const waits = (island: Island): boolean => island.terrainHeld();
  let done = 0;
  for (; done < tail.length; done++) {
    const row = tail[done]!;
    // (The steps the row made, an input row's implied steps among them and, under the cut, those of the landings
    // the rule implies before it (`fillByRule`): what the host that wrote them counted toward its next checkpoint.)
    const steps0 = h.island.counters.steps;
    const from = h.island.tick;
    const whole = replayRow(h.island, row, codecOf(host).resolver, waits, h.inexact === true);
    const steps = h.island.canonicalCut ? h.island.counters.steps - steps0 : row.kind === 'step' || row.kind === 'input' ? h.island.tick - from : 0;
    h.stepped += steps;
    // (What the island that wrote the rows carried for its next advance, this one carries: `HostedIsland.carries`.)
    if (row.kind === 'step' || row.kind === 'advance' || steps > 0) h.carries = false;
    if (row.kind === 'input' && whole && !((row.input as { tick?: number }).tick! > h.island.tick)) h.carries = true;
    if (!whole) break;
  }
  if (done < tail.length) {
    tail.splice(0, done);
    return false;
  }
  // THE LANDINGS THE RULE IMPLIES AFTER THE LAST ROW: the island that wrote the journal stood where its batch says
  // (`HostedIsland.stands`), and the restored one is brought there by the same rule, AND NO FURTHER: the directory's record may
  // stand ahead of it (a jump the host had not landed yet, whose `jump` input the host gives there).
  if (h.stands !== undefined && h.stands > h.island.tick && !fillByRule(h.island, h.stands, waits)) {
    tail.length = 0;
    return false;
  }
  delete h.stands;
  h.tail = null;
  settleRestored(host, h);
  return true;
}

/**
 * A restored island stands at its durable tick (its journal is replayed to its end): the tick formation last
 * looked at is that tick less what the store says (`hostedDoc`); a neighbour list of which the store holds
 * nothing is the empty list of that look (`putNear`); its copies are known as copies again.
 */
export function settleRestored(host: HostImpl, h: HostedIsland): void {
  if (h.lookLag !== undefined) {
    h.upkeepTick = h.lookLag < 0 ? -1 : h.island.tick - h.lookLag;
    delete h.lookLag;
  }
  if (!host.unlisted.delete(h.id) && h.upkeepTick >= 0 && !host.neighbours.has(h.id)) host.neighbours.set(h.id, { tick: h.upkeepTick, bodyId: h.island.bodyId, ids: [] });
  recloned(host, h);
  peopleBack(host, h);
}

/**
 * A FAR MEMBER, MADE AGAIN FROM WHAT IS WRITTEN:
 *   the vessel: `parked`, its document, or in its row of `far` the vessel codec's bytes when it is on no conic and not at rest; as it
 *     was when it came to be held (and again when its tier changed). On a conic or at rest nothing of it moves but what is derived:
 *     its position and velocity, at whatever tick it was last brought to (nothing decides by them, `farStateAt`), and its age (the
 *     tick less `bornTick`).
 *   its clock, body, conic and epoch, next event, `bornTick`, revision and order: `far/<id>`, written with the vessel and again
 *     when any of them changed. The conic as the values that make it, the event as it was computed.
 *   its tier: `far/<id>`: on rails, in the Reduced tier, or waiting at its entry for its run. `FarSet.add` decides the tier by
 *     where the vessel is and by what the host protects; here the store has decided it.
 *   a Reduced piece: its stored vessel is its state at the tick `far/<id>` names; `host/tick/<id>` is the tick its own model has
 *     stepped it to since: it is stepped there again, saying nothing.
 *   a pending fate is the directory's: the far set holds its own event.
 * `arriving`: a vessel entered for a seat, or between two islands, that no island had taken in.
 */
export function restoreFar(host: HostImpl, id: string, doc: StoredValue, parked: string | undefined): { far: FarSet; object: FarObject } | null {
  const d = doc as FarRow;
  const [clockId, bodyId, kind, tick, bornTick, revision, order] = d;
  const [flight, figures] = [d[10], d[11]];
  const vessel = restoredVessel(host, id, bodyId, parked, flight);
  const orbit = orbitOfRow(d);
  const event = eventOfDoc(d[8]);
  if (kind === 'arriving') {
    const x = d[9] as { member: StoredValue; seats: StoredValue[] | null };
    const a: Arriving = { vessel, bodyId, tick, ...(x.member !== null ? { member: addOptionsOf(x.member) } : {}), ...(x.seats !== null ? { seats: x.seats.map(seatOfDoc) } : {}) };
    host.arriving.set(id, a);
    host.farWritten.set(id, { object: a, clockId: '', bodyId, kind, tick, steppedTick: tick, revision: 0, orbit: null, event: null, flight, figures });
    host.arrivingWritten.add(id);
    return null;
  }
  const far = farSetOf(host, clockId);
  const free = vessel.hold === null;
  if (kind === 'rails' && flight === null && figures === null) {
    // (Put back where it last rested by a start that could not read its flight: what its document does not say is made here.)
    const object = far.add(vessel, bodyId, tick, { bornTick, revision, orbit: null, railsEvent: null, order });
    host.home.set(id, clockId);
    host.placed.add(id);
    return { far, object };
  }
  // THE MEMBER AS IT WAS HELD (`FarSet.adopt`): every field as the store gives it, nothing decided by where the vessel is or by
  // what the host protects, the sink told nothing.
  const object = far.adopt(vessel, bodyId, { tier: kind === 'reduced' ? 'reduced' : 'rails', waiting: kind === 'waiting', orbit: free && kind === 'rails' ? orbit : null, railsEvent: free && kind === 'rails' ? event : null, reducedTick: tick, bornTick, revision, order });
  if (farKindOf(object) !== kind) throw new Error(`universe host: the far member "${id}" was written as ${kind} and is ${farKindOf(object)} when it is made again`);
  host.home.set(id, clockId);
  host.farWritten.set(id, { object, clockId, bodyId, kind, tick, steppedTick: object.reducedTick, revision: object.revision, orbit: object.orbit, event: object.railsEvent, flight, figures });
  return { far, object };
}

/** A vessel outside every island as the store holds it: as it flies, or as its document. */
function restoredVessel(host: HostImpl, id: string, bodyId: string, parked: string | undefined, flight: string | null): Vessel {
  try {
    if (flight !== null) {
      const vessel = vesselOfBytes(host, bytesOfText(flight));
      if (!(vessel.mp.mass > 0)) structureOf(vessel);
      if (parked !== undefined) host.documents.remember(vessel, parked);
      return vessel;
    }
    if (parked === undefined) throw new Error('the store says it is outside every island and does not hold it');
    const { vessel, doc } = host.documents.read(parked, bodyId);
    host.documents.remember(vessel, parked, doc);
    return vessel;
  } catch (error) {
    throw new UnreadableRow('parked', id, error instanceof Error ? error.message : String(error));
  }
}
