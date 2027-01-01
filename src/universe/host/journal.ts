/**
 * THE JOURNAL: the sequence of calls on an island. Every input, every run of steps, every rails advance WITH THE TICK IT LANDED ON,
 * every vessel that enters or leaves and every refresh of the margins is a row, written here and nowhere else.
 */
import type { JournalRow, StoredValue } from '@/core/contracts/universe';
import type { AddOptions, FarObject, InputReceipt, Island, IslandInput, IslandMember } from '@/sim/island';
import { makeOrbit, type Orbit } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { DIRECTORY_ACCOUNT, TPS } from '../records';
import { absorb } from './absorb';
import type { HostedIsland } from './api';
import { walked } from './people';
import { bytesOf, touch, writeCheckpoint } from './store';

/** A conic as the five values that make it (`makeOrbit`): what a journal row and a `far` document hold of one. */
export function orbitDoc(o: Orbit): StoredValue {
  return [o.bodyId, o.mu, o.r0.x, o.r0.y, o.r0.z, o.v0.x, o.v0.y, o.v0.z, o.t0];
}

export function orbitOfDoc(doc: StoredValue): Orbit {
  const d = doc as [string, number, number, number, number, number, number, number, number];
  return makeOrbit(d[0], d[1], { x: d[2], y: d[3], z: d[4] }, { x: d[5], y: d[6], z: d[7] }, d[8]);
}

export const eventDoc = (e: FarObject['railsEvent']): StoredValue => (e ? [e.ut, e.kind, e.nextBodyId] : null);

export function eventOfDoc(doc: StoredValue): FarObject['railsEvent'] {
  if (doc === null) return null;
  const d = doc as [number, NonNullable<FarObject['railsEvent']>['kind'], string | null];
  return { ut: d[0], kind: d[1], nextBodyId: d[2] };
}

/** The `AddOptions` of a call as a document (the conic as `orbitDoc`), and back: a replay adds with what the call was given. */
export function addDoc(vesselId: string, options: AddOptions): StoredValue {
  const { conic, ...rest } = options;
  return { vesselId, options: { ...rest } as StoredValue, conic: conic ? { orbit: orbitDoc(conic.orbit), event: eventDoc(conic.event) } : null };
}

export function addOptionsOf(doc: StoredValue): AddOptions {
  const d = doc as unknown as { options: AddOptions; conic: { orbit: StoredValue; event: StoredValue } | null };
  return d.conic ? { ...d.options, conic: { orbit: orbitOfDoc(d.conic.orbit), event: eventOfDoc(d.conic.event) } } : { ...d.options };
}

/** An estimate of what one journal row costs a store beside its input and its bytes (ids, epoch, kind, tick, seq): a bound of bookkeeping for the cadence by journal bytes, not a rule. */
export const JOURNAL_ROW_OVERHEAD = 64;

/** What one journal row costs a store, bytes (an estimate for the cadence by journal bytes: its input as text, its vessel, `JOURNAL_ROW_OVERHEAD`). */
export function rowBytes(row: JournalRow): number {
  return JOURNAL_ROW_OVERHEAD + (row.bytes ? row.bytes.length : 0) + (row.input === null || row.input === undefined ? 0 : JSON.stringify(row.input).length);
}

// ---------------------------------------------------------------------------------------- journal

export function flushRun(host: HostImpl, h: HostedIsland): void {
  h.unforced = false;
  if (h.stepRun === 0) return;
  // (Under the canonical cut the run says where it began: landings the rule implies may stand before it, `fillByRule`.)
  const from = h.island.tick - h.stepRun;
  h.stepRun = 0;
  writeRow(host, h, 'step', h.island.tick, h.island.canonicalCut ? { from } : null, false);
}

/**
 * The epoch at which this host holds an island: every call it makes to the directory about the island states it. In one process the
 * host holds what the directory's record says; a shard states the epoch it was handed.
 */
export function epochOf(host: HostImpl, islandId: string): number {
  return host.u.islands.get(islandId)?.epoch ?? 0;
}

export function writeRow(host: HostImpl, h: HostedIsland, kind: JournalRow['kind'], tick: number, input: unknown, flush = true, bytes?: Uint8Array): void {
  // PER INPUT ONLY THE INPUT. The steps since the island's last row are a row of their own (`flushRun`) before any row but an
  // INPUT'S: that holds the tick the island stood at when it was given, so it says itself how far the island was stepped before it
  // (`replayRow` steps there, then applies it). (Not after a step the island's state did not force, under the cut: `unforced`.)
  if (flush && kind === 'input' && tick === h.island.tick && !h.unforced) h.stepRun = 0;
  else if (flush) flushRun(host, h);
  const epoch = host.u.islands.get(h.id)?.epoch ?? 0;
  // (`seq`: the row's place in the island's journal, from 0 without gaps: a restart replays the rows from its checkpoint's on.)
  const row: JournalRow = bytes ? { islandId: h.id, epoch, kind, tick, input, seq: h.seq++, bytes } : { islandId: h.id, epoch, kind, tick, input, seq: h.seq++ };
  // (A member the host takes out is no longer a copy of this island.)
  if (kind === 'remove') markCopy(host, h.id, (input as { vesselId: string }).vesselId, false);
  // (An input applied where the island stands may bring forward what was queued for its tick: `HostedIsland.carries`.)
  if (kind === 'input' && !((input as { tick?: number }).tick! > h.island.tick)) h.carries = true;
  if (host.cadence !== null) {
    h.journalBytes += rowBytes(row);
    host.unwrittenIslands.add(h);
  }
  if (host.retainJournal) h.journal.push(row);
  host.u.write({ kind: 'journal', row });
  if (host.taps.length > 0) host.tell('journal', h.id, row);
}

/**
 * AN INPUT THE HOST GIVES AN ISLAND: its journal row (holding `kept`, the caller's own copy where the caller may
 * change the input afterwards), the island's call, and THE ISLAND'S ANSWER TOLD to the taps before anything the call
 * made is (`HostListener.inputTaken`: what a stream carries is what the island took).
 * Every input the host journals is given here, and how people walk, which it does not (`walked`); the caller absorbs the receipt's report.
 */
export function giveInput(host: HostImpl, h: HostedIsland, input: IslandInput, kept: IslandInput = input): InputReceipt {
  // (No document keeps bytes: those of who comes in are the row's own.)
  if (kept.kind === 'enter') writeRow(host, h, 'input', h.island.tick, { ...kept, person: null }, true, kept.person);
  else if (!walked(h, input)) writeRow(host, h, 'input', h.island.tick, kept);
  const receipt = h.island.applyInput(input);
  if (host.takenAfterOps) host.takenAfterOps.push([h.id, input, receipt]);
  else host.tell('inputTaken', h.id, input, receipt);
  return receipt;
}

/** An island its caller made anew under an id the host holds (the debug mutators of an in-process session): the host holds it from here, and the empty island is its checkpoint. */
export function adoptIsland(host: HostImpl, h: HostedIsland): void {
  host.islands.set(h.id, h);
  if (host.cadence === null) return;
  writeCheckpoint(host, h);
  touch(host, h);
}

/** The `add` row of a vessel its caller puts into an island itself: the vessel by value as it is now, and the options of the call. */
export function journalAdd(host: HostImpl, h: HostedIsland, vessel: Vessel, options: AddOptions): void {
  // (The age of a member is the island's to say, from the tick it came into being: `Island.add` sets it so in the
  // call that follows. A vessel that comes out of a far set carries whatever age it was last stamped with: the row
  // holds the vessel as the island will hold it, not that.)
  vessel.age = (h.island.tick - (options.bornTick ?? h.island.tick)) / TPS;
  writeRow(host, h, 'add', h.island.tick, addDoc(vessel.id, options), true, bytesOf(host, vessel));
}

/** A vessel enters an island. */
export function addMember(host: HostImpl, h: HostedIsland, vessel: Vessel, options: AddOptions): IslandMember {
  journalAdd(host, h, vessel, options);
  // (A copy made for an island of another clock leaves the vessel itself where it is.)
  if (!host.clones.has(vessel)) {
    // (What was done to it out there since the last batch goes into its document all the same.)
    if (host.home.delete(vessel.id) && host.farWritten.get(vessel.id)?.object.vessel !== vessel) host.deeds.add(vessel.id);
  } else markCopy(host, h.id, vessel.id, true);
  return h.island.add(vessel, options);
}

/** Which members of an island are copies made for it (`clones`), kept by id beside the WeakSet: the `hosted` document lists them. */
export function markCopy(host: HostImpl, islandId: string, vesselId: string, on: boolean): void {
  let ids = host.cloneIds.get(islandId);
  if (on) {
    if (!ids) host.cloneIds.set(islandId, (ids = new Set()));
    ids.add(vesselId);
  } else if (ids?.delete(vesselId) && ids.size === 0) host.cloneIds.delete(islandId);
}

/** A checkpoint of an island: its bytes and where its journal stood (`replayJournal` goes on from there). */
export function checkpointOf(host: HostImpl, islandId: string): { bytes: Uint8Array; journalIndex: number; tick: number } | null {
  const h = host.islands.get(islandId);
  if (!h) return null;
  flushRun(host, h);
  h.island.letPastGo();
  return { bytes: h.island.encode(), journalIndex: h.journal.length, tick: h.island.tick };
}

/** The journal rows of an island from `fromIndex` on (pending steps written first). */
export function journalOf(host: HostImpl, islandId: string, fromIndex = 0): JournalRow[] {
  const h = host.islands.get(islandId);
  if (!h) return [];
  flushRun(host, h);
  return h.journal.slice(fromIndex);
}

/**
 * The island as a session's seat and view hold it: every call that changes it is journaled (`applyInput`,
 * `settle`, `refreshMargins`); everything else is the island's own.
 */
export function journaledIsland(host: HostImpl, islandId: string): Island | null {
  const h = host.islands.get(islandId);
  if (!h) return null;
  const journaled = new Map<string | symbol, unknown>();
  journaled.set('applyInput', (input: IslandInput): InputReceipt => {
    // (The row keeps the controls as they were given: the caller's object is its own to change afterwards.)
    const kept = input.kind === 'controls' && host.retainJournal ? { ...input, controls: { ...input.controls, values: input.controls.values.slice() } } : input;
    return giveInput(host, h, input, kept);
  });
  journaled.set('settle', (vesselId: string): void => {
    // AN ISLAND INPUT SINCE ISLAND CODEC VERSION 6: stamped as the host's other inputs,
    // journaled as an 'input' row and replayed as every input.
    const input: IslandInput = { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: host.u.nextInputSeq(h.id) ?? 0, kind: 'settle', vesselId };
    const receipt = giveInput(host, h, input);
    if (receipt.report) absorb(host, h, receipt.report);
  });
  journaled.set('refreshMargins', (): void => {
    writeRow(host, h, 'margins', h.island.tick, null);
    h.island.refreshMargins();
  });
  let boundTo = h.island;
  const bound = new Map<string | symbol, unknown>();
  return new Proxy(h.island, {
    get: (_target, prop) => {
      const known = journaled.get(prop);
      if (known !== undefined) return known;
      const target = h.island;
      if (target !== boundTo) {
        bound.clear();
        boundTo = target;
      }
      const kept = bound.get(prop);
      if (kept !== undefined) return kept;
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const fn = (value as (...args: unknown[]) => unknown).bind(target);
      bound.set(prop, fn);
      return fn;
    },
    set: (_target, prop, value) => Reflect.set(h.island, prop, value, h.island),
  });
}
