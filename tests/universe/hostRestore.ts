/**
 * THE HARNESS OF THE SUITE THAT DECIDES WHETHER A UNIVERSE WITH REAL ISLANDS SURVIVES A RESTART (review 1,
 * finding 3; ./host-restore.test.ts). A FLIGHT is a script driven through the public surface of the directory
 * and its host in slices of a tenth of a second: the operations of the slice (each followed by a batch), the
 * executor (`runAwaited`), then what every session is sent (`HostMessages.take`). It is flown once and never
 * stopped; everything that can be compared is recorded with WHERE THE SCRIPT STOOD WHEN EACH BATCH WAS WRITTEN:
 *
 *   batches     every batch the store was handed, as the store keeps it (its own copy);
 *   lines       the transcript: the answer of every operation, and everything the host tells whoever listens
 *               (every effect of the directory, every event, operation, acknowledgement, fate, island made or
 *               dropped), in order;
 *   hashes      every island's hash at every control tick it stood at, by island and tick;
 *   slices      at the end of every slice: where every island and clock stands and the next timer's up-time.
 *
 * A RESTORE POINT is a batch: a second universe is made from the batches up to it and nothing else
 * (`restoreUniverse`, `restoreHost`: a new process), the script goes on from where it stood when that batch
 * was written, and `compare` holds it to the flight that never stopped: the same batches from there on (every
 * write of the directory and the host, to the bit), the same transcript, the same hash at every control tick
 * of every island, the same slices. (The one thing that is told AFTER a batch about what is IN it is the
 * host's `advanced`, which is not in the transcript.)
 */
import { appendFileSync } from 'node:fs';
import { expect } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { StoredUniverse } from '@/core/contracts/universe';
import { anyEngineBurning } from '@/sim/vessel/modules/engine';
import type { HostListener, HostOptions } from '@/universe/host';
import { HostMessages } from '@/universe/messages';
import { applyBatch, copyBatch, copyStored, emptyStored, type Batch } from '@/universe/stored';
import { hostRig, type HostRig } from './hostRig';
import { storedDiff } from './storage-contract';

/** One operation of a script: something done through the public surface; `say` puts its answer in the transcript. */
export type Operation = (f: Flight, say: (line: string) => void) => void;

/** The operations before slice `k` (a pure function of `k`: both universes are asked). */
export type Script = (k: number) => Operation[];

/** Where the script stood when a batch was written. */
export interface Mark {
  slice: number;
  /** `op`: by the batch that follows operation `index`; `run`: inside the executor's pass; `take`: by the take of session `index`. */
  phase: 'op' | 'run' | 'take';
  index: number;
  /** Transcript lines told before the batch. */
  lines: number;
  /** False for a batch written INSIDE an operation: the script cannot go on from the middle of one. */
  whole: boolean;
  /**
   * What the universe was in the middle of when the batch was written (where the restore points fell): `burn` (a
   * member under thrust), `merge` (a merge decided and not yet made: between its two ticks), `terrain` (an
   * island waiting or held for the ground of a body), `copy` (an island holds an admitted copy), `reduced` (a
   * piece in the Reduced tier), `waiting` (a ship at its entry, waiting for its run), `run` (a ship nobody attends
   * is flown through the air in an island of its own, U13), `held` (the live clock in
   * its resume window), `lost` (a session whose socket is lost, inside its grace), `queued` (an input stamped
   * for a later tick is queued in an island).
   */
  flags: string[];
}

export interface Flight {
  rg: HostRig;
  feed: HostMessages;
  rules: UniverseRules;
  options: Partial<Omit<HostOptions, 'universe'>>;
  /** The accounts whose sessions are taken at the end of every slice, in this order. */
  sessions: string[];
  batches: Batch[];
  marks: Mark[];
  lines: string[];
  hashes: Map<string, string>;
  slices: string[];
  /** Per slice: the count of batches, of lines when it ended. */
  ends: { batches: number; lines: number }[];
  /** The first slice this universe flew (0 for the flight that never stopped). */
  from: number;
  cursor: { slice: number; phase: Mark['phase']; index: number; inOp: boolean };
  /** What each session was handed by `take`, per slice (the tests of the messages read it). */
  taken: Map<string, unknown[][]>;
  onTake?: (accountId: string, messages: ReturnType<HostMessages['take']>, slice: number) => void;
  /** What an operation notes of HOW it did what it did (not compared: the two universes may do the same thing by different calls). */
  notes: string[];
  /** `flyCut`: the count of batches at which the pass under way is cut; null: none. */
  cutAfter?: number | null;
  /** Up-time of one slice, ms (default 100). */
  sliceMs: number;
  /** The rig of a universe of this flight's world before anything is in it (default: `hostRig` on the suites' library); and the terrain authority a restarted process is given (default: the rig's own kind, new). */
  make: () => Promise<HostRig>;
  terrain?: () => Promise<TerrainProvider>;
}

const short = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x instanceof Uint8Array ? `bytes(${x.length})` : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));

/** The listener that writes the transcript. */
function recorder(f: Flight): HostListener {
  const say = (line: string): void => void f.lines.push(line);
  return {
    events: (source, events) => say(`events ${source.islandId ?? '-'} ${source.clockId} ${source.bodyId} ${source.tick} ${short(events)}`),
    born: (islandId, vesselId, from) => say(`born ${islandId} ${vesselId} of ${from}`),
    gone: (fate) => say(`gone ${fate.vesselId} ${fate.reason} ${fate.bodyId} ${fate.ut} ${fate.latitude} ${fate.longitude} ${fate.from}`),
    islandOpened: (islandId, clockId, reason) => say(`opened ${islandId} ${clockId} ${reason}`),
    islandClosed: (islandId) => say(`closed ${islandId}`),
    inputApplied: (accountId, islandId, seq, stampTick, appliedTick) => say(`ack ${accountId} ${islandId} ${seq} ${stampTick} ${appliedTick}`),
    effect: (e) => say(`effect ${short(e)}`),
    ops: (islandId, ops) => say(`ops ${islandId} ${short(ops.map((o) => [o.tick, o.vesselId, o.body.op, o.checksum]))}`),
    advanced: (islandId) => {
      const h = f.rg.host.islands.get(islandId);
      if (h && h.island.tick % 4 === 0) f.hashes.set(`${islandId}@${h.island.tick}`, h.island.hash());
    },
  };
}

/** The rig's store tells the flight of every batch it is handed. */
function watch(f: Flight): void {
  const storage = f.rg.storage;
  const inner = storage.write.bind(storage);
  storage.write = (batch: Batch): void => {
    inner(batch);
    f.batches.push(copyBatch(batch));
    f.marks.push({ slice: f.cursor.slice, phase: f.cursor.phase, index: f.cursor.index, lines: f.lines.length, whole: !f.cursor.inOp, flags: flagsOf(f) });
    // (`flyCut`: the executor's pass ends with this batch.)
    if (f.cutAfter !== null && f.cutAfter !== undefined && f.batches.length >= f.cutAfter && f.cursor.phase === 'run') {
      f.cutAfter = null;
      throw CUT;
    }
  };
}

/** What the universe is in the middle of (`Mark.flags`). */
function flagsOf(f: Flight): string[] {
  const u = f.rg.u;
  const host = f.rg.host;
  const flags = new Set<string>();
  for (const h of host.islands.values()) {
    const rec = u.islands.get(h.id);
    if (rec && rec.mergeTick !== null) flags.add('merge');
    if (rec && rec.copies.size > 0) flags.add('copy');
    if (h.terrainWait || h.terrainHold || h.island.terrainHeld()) flags.add('terrain');
    if (h.island.nextEvent()?.kind === 'input') flags.add('queued');
    for (const m of h.island.members) {
      if (anyEngineBurning(m.vessel)) flags.add('burn');
      // (U13: a ship nobody attends, flown through the air in an island of its own.)
      if (!m.attended && m.controllable && m.mode === 'integrated' && h.island.members.length === 1) flags.add('run');
    }
  }
  for (const clock of u.clocks.values()) {
    for (const o of host.far(clock.id).objects) {
      if (o.removed) continue;
      if (o.waiting) flags.add('waiting');
      else if (o.tier === 'reduced') flags.add('reduced');
    }
  }
  for (const clock of u.clocks.values()) if (clock.unpaced) flags.add('unpaced');
  if (u.liveHeldUntilUpMs !== null) flags.add('held');
  for (const p of u.pilots.values()) if (!p.connected) flags.add('lost');
  return [...flags].sort();
}

function listen(f: Flight): void {
  f.feed = new HostMessages(f.rg.host);
  f.rg.host.taps.push(recorder(f));
  watch(f);
}

export async function newFlight(rules: UniverseRules, options: Partial<Omit<HostOptions, 'universe'>>, sessions: string[], world: { sliceMs?: number; make?: () => Promise<HostRig>; terrain?: () => Promise<TerrainProvider> } = {}): Promise<Flight> {
  const make = world.make ?? ((): Promise<HostRig> => hostRig(rules, { recordOps: true, ...options }));
  const rg = await make();
  const f: Flight = { rg, feed: null as unknown as HostMessages, rules, options, sessions, batches: [], marks: [], lines: [], hashes: new Map(), slices: [], ends: [], from: 0, cursor: { slice: 0, phase: 'op', index: -1, inOp: false }, taken: new Map(), notes: [], sliceMs: world.sliceMs ?? 100, make, ...(world.terrain ? { terrain: world.terrain } : {}) };
  listen(f);
  return f;
}

/** Where every island and clock stands, and the next timer: one line a slice. */
function sliceLine(f: Flight): string {
  const u = f.rg.u;
  const islands = [...f.rg.host.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((h) => `${h.id}@${h.island.tick}=${h.island.hash()}/${h.clockId}/${h.behind ? 'behind' : ''}${h.terrainHold ? 'terrain' : ''}`);
  const clocks = [...u.clocks.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((c) => `${c.id}:${u.tickOf(c)}x${c.rate}`);
  return `${islands.join(' ')} | ${clocks.join(' ')} | timer ${u.nextDueUpMs()} | rows ${u.vessels.size}`;
}

/**
 * Fly the script from where `start` says to the end of slice `to - 1`. `start`: the mark of the batch a
 * universe was restored at (the script goes on after it), or null for the beginning.
 */
export async function fly(f: Flight, script: Script, to: number, start: Mark | null = null): Promise<void> {
  const first = start ? start.slice : f.ends.length + f.from;
  for (let k = first; k < to; k++) {
    const resumed = start !== null && k === start.slice ? start : null;
    const say = (line: string): void => void f.lines.push(line);
    if (!resumed || resumed.phase === 'op') {
      const ops = script(k);
      for (let i = resumed ? resumed.index + 1 : 0; i < ops.length; i++) {
        f.cursor = { slice: k, phase: 'op', index: i, inOp: true };
        ops[i]!(f, say);
        // (Every operation is followed by its batch: "one batch after an input's acknowledgement" is a restore point.)
        f.cursor.inOp = false;
        f.rg.u.flush();
      }
    }
    if (!resumed || resumed.phase !== 'take') {
      f.cursor = { slice: k, phase: 'run', index: 0, inOp: false };
      // (A universe restored at a batch of this pass stands at the pass's up-time: the pass goes on.)
      if (!resumed || resumed.phase === 'op') f.rg.time.advance(f.sliceMs);
      await f.rg.host.runAwaited({ upMs: f.rg.time.upMs() });
    }
    for (let j = resumed && resumed.phase === 'take' ? resumed.index : 0; j < f.sessions.length; j++) {
      f.cursor = { slice: k, phase: 'take', index: j, inOp: false };
      const accountId = f.sessions[j]!;
      const messages = f.rg.u.pilots.has(accountId) ? f.feed.take(accountId) : [];
      let list = f.taken.get(accountId);
      if (!list) f.taken.set(accountId, (list = []));
      list[k] = messages;
      f.onTake?.(accountId, messages, k);
    }
    f.cursor = { slice: k + 1, phase: 'op', index: -1, inOp: false };
    f.slices[k] = sliceLine(f);
    f.ends[k - f.from] = { batches: f.batches.length, lines: f.lines.length };
  }
}

/** Thrown out of the executor's pass by the store of a flight when the batch a cut names has been written (`flyCut`). */
const CUT = new Error('host restore: the pass is cut here');

/** Where a flight flown by `flyCut` was cut, and what the universe was in the middle of. */
export interface Cut {
  slice: number;
  /** `run`: the n-th batch written inside the executor's pass of the slice; `op`: after the batch of operation n. */
  phase: 'run' | 'op';
  n: number;
  flags: string[];
}

/**
 * THE EXACT TWIN OF A KILL (for a kill in the middle of the executor's pass, where "the script goes on where it
 * stood" would mean taking the pass up in its middle, which no restart does). The script is flown with CUTS:
 * at a cut in the `run` phase the pass of that slice ENDS when its n-th batch has been written (the store
 * throws out of it), and the flight goes on with what the sessions are sent and the next slice. Two universes
 * are flown so, from one script and one list of cuts:
 *
 *   the one that never stops   (`restore` false) only has its pass cut;
 *   the one that is killed     (`restore` true) is, at each cut, made again from its own store (`HostRig.restore`
 *                              of what the store holds: the batch of the cut is its last), again and again.
 *
 * Both hold the same batches when they are cut, so they are cut at the same places; what the killed one lost is
 * exactly what a process loses. `sameFlights` then holds the two to each other over the WHOLE flight.
 */
export async function flyCut(f: Flight, script: Script, to: number, cuts: readonly { slice: number; phase: 'run' | 'op'; n: number }[], restore: boolean): Promise<Cut[]> {
  const made: Cut[] = [];
  const dies = async (cut: Cut): Promise<void> => {
    made.push(cut);
    if (!restore) {
      // (Every session's connection is gone with the process in the universe that is killed: what each is sent
      // begins anew there, from an assembler that has sent nothing. In the one that never stops it begins anew too:
      // what an assembler asks of the directory for a session it has sent nothing is asked in both.)
      const taps = f.rg.host.taps;
      // (The host's listener is the island's stream of the assembler: `HostMessages.stream`.)
      taps.splice(taps.indexOf(f.feed.stream), 1);
      f.feed = new HostMessages(f.rg.host);
      return;
    }
    await f.rg.restore(f.rg.storage.read()!, f.terrain ? await f.terrain() : undefined);
    listen(f);
  };
  for (let k = f.ends.length + f.from; k < to; k++) {
    const say = (line: string): void => void f.lines.push(line);
    const ops = script(k);
    for (let i = 0; i < ops.length; i++) {
      f.cursor = { slice: k, phase: 'op', index: i, inOp: true };
      ops[i]!(f, say);
      f.cursor.inOp = false;
      f.rg.u.flush();
      if (cuts.some((c) => c.slice === k && c.phase === 'op' && c.n === i)) await dies({ slice: k, phase: 'op', n: i, flags: flagsOf(f) });
    }
    f.cursor = { slice: k, phase: 'run', index: 0, inOp: false };
    const cut = cuts.find((c) => c.slice === k && c.phase === 'run');
    f.cutAfter = cut ? f.batches.length + cut.n : null;
    f.rg.time.advance(f.sliceMs);
    try {
      await f.rg.host.runAwaited({ upMs: f.rg.time.upMs() });
    } catch (error) {
      if (error !== CUT) throw error;
      await dies({ slice: k, phase: 'run', n: cut!.n, flags: f.marks[f.marks.length - 1]!.flags });
    }
    f.cutAfter = null;
    for (let j = 0; j < f.sessions.length; j++) {
      f.cursor = { slice: k, phase: 'take', index: j, inOp: false };
      const accountId = f.sessions[j]!;
      if (f.rg.u.pilots.has(accountId)) f.feed.take(accountId);
    }
    f.cursor = { slice: k + 1, phase: 'op', index: -1, inOp: false };
    f.slices[k] = sliceLine(f);
    f.ends[k - f.from] = { batches: f.batches.length, lines: f.lines.length };
  }
  return made;
}

/** The first difference between two flights of one script (the one that never stopped, the one that was killed at the cuts); null when there is none: every batch, transcript line, slice and hash. */
export function sameFlights(never: Flight, killed: Flight): string | null {
  return sameWrites(never, killed) ?? sameTold(never, killed);
}

function sameTold(never: Flight, killed: Flight): string | null {
  for (const [key, hash] of killed.hashes) if (never.hashes.get(key) !== hash) return `the hash of ${key} is ${hash} in the universe that was killed; ${never.hashes.get(key) ?? 'no such island at that tick'} in the one that never stopped`;
  for (const [key, hash] of never.hashes) if (!killed.hashes.has(key)) return `the universe that never stopped had ${key} = ${hash}; the one that was killed never stood there`;
  for (let i = 0; i < Math.max(never.lines.length, killed.lines.length); i++) {
    if (never.lines[i] === killed.lines[i]) continue;
    const around = (lines: string[]): string => lines.slice(Math.max(0, i - 4), i + 3).map((l) => l.slice(0, 200)).join('\n      ');
    return `transcript line ${i}: killed "${killed.lines[i] ?? '(nothing more)'}"; never stopped "${never.lines[i] ?? '(nothing more)'}"\n   killed, around it:\n      ${around(killed.lines)}\n   never stopped:\n      ${around(never.lines)}`;
  }
  for (let k = 0; k < Math.max(never.slices.length, killed.slices.length); k++) if (never.slices[k] !== killed.slices[k]) return `at the end of slice ${k}: killed ${killed.slices[k]}; never stopped ${never.slices[k]}`;
  return null;
}

/** The first batch, and write of it, in which the two flights differ (the earliest sign of any difference: everything that changes is written). */
function sameWrites(never: Flight, killed: Flight): string | null {
  for (let i = 0; i < Math.max(never.batches.length, killed.batches.length); i++) {
    const was = never.batches[i];
    const now = killed.batches[i];
    if (!was || !now) return `batch ${i + 1}: ${was ? 'the killed universe wrote none' : 'the universe that never stopped wrote none'}`;
    if (was.upMs !== now.upMs || was.wallMs !== now.wallMs) return `batch ${i + 1} was written at up-time ${now.upMs} by the killed universe (slice ${killed.marks[i]?.slice}, ${killed.marks[i]?.phase} ${killed.marks[i]?.index}: ${now.writes.slice(0, 5).map((w) => short(w).slice(0, 300)).join(' ; ')}), ${was.upMs} by the one that never stopped (${was.writes.slice(0, 3).map((w) => short(w).slice(0, 200)).join(' ; ')})`;
    for (let w = 0; w < Math.max(was.writes.length, now.writes.length); w++) {
      const x = short(was.writes[w] ?? null);
      const y = short(now.writes[w] ?? null);
      if (x !== y) return `write ${w} of batch ${i + 1} (slice ${killed.marks[i]?.slice}, ${killed.marks[i]?.phase}): killed ${y.slice(0, 500)}; never stopped ${x.slice(0, 500)}`;
      if (!sameBytes(was.writes[w], now.writes[w])) return `write ${w} of batch ${i + 1}: the bytes differ (${y.slice(0, 200)})`;
    }
  }
  return null;
}

/** What the store held when batch `index` (0-based) of the flight was durable, as a restart reads it. */
export function storedAt(f: Flight, index: number, cache?: { stored: StoredUniverse; next: number }): StoredUniverse {
  const c = cache && cache.next <= index + 1 ? cache : { stored: emptyStored(), next: 0 };
  for (; c.next <= index; c.next++) applyBatch(c.stored, f.batches[c.next]!);
  if (cache) {
    cache.stored = c.stored;
    cache.next = c.next;
  }
  return copyStored(c.stored);
}

/**
 * A universe restored at batch `index` of `a` (a new process: nothing but the batches up to it), with the
 * script standing where it stood then. `fly(b, script, to, b.start)` goes on with it.
 */
export async function restoredAt(a: Flight, index: number, stored: StoredUniverse = storedAt(a, index)): Promise<Flight & { start: Mark }> {
  const mark = a.marks[index]!;
  if (!mark.whole) throw new Error(`host restore: batch ${index + 1} was written inside an operation: the script cannot go on from there`);
  const rg = await a.make();
  await rg.restore(stored, a.terrain ? await a.terrain() : undefined);
  const b: Flight & { start: Mark } = { rg, feed: null as unknown as HostMessages, rules: a.rules, options: a.options, sessions: a.sessions, batches: a.batches.slice(0, index + 1), marks: a.marks.slice(0, index + 1), lines: [], hashes: new Map(), slices: [], ends: [], from: mark.slice, cursor: { slice: mark.slice, phase: mark.phase, index: mark.index, inOp: false }, taken: new Map(), notes: [], start: mark, sliceMs: a.sliceMs, make: a.make, ...(a.terrain ? { terrain: a.terrain } : {}) };
  listen(b);
  return b;
}

/** The same universe killed again where it stands and restored from its own store (a restore of a restore): the flight goes on in the new one. */
export async function restoredAgain(b: Flight & { start: Mark }): Promise<void> {
  const mark: Mark = { slice: b.cursor.slice, phase: 'op', index: -1, lines: b.lines.length, whole: true, flags: [] };
  const before = b.batches.length;
  await b.rg.restore(undefined, b.terrain ? await b.terrain() : undefined);
  // (The rig writes a last batch before it dies, an empty one when nothing was pending, so that the store holds the
  // up-time of the kill. The universe that never stopped wrote none there: it is not one of the batches compared.)
  if (b.batches.length === before + 1 && b.batches[before]!.writes.length === 0) {
    b.batches.pop();
    b.marks.pop();
  }
  listen(b);
  b.start = mark;
}

/** The first difference between a flight that never stopped and one restored at batch `index` of it, over what the restored one flew; null when there is none. */
export function firstDifference(a: Flight, b: Flight & { start: Mark }, index: number, timing = true): string | null {
  const mark = a.marks[index]!;
  // (a) every island's hash at every control tick the restored universe stood at.
  for (const [key, hash] of b.hashes) {
    const was = a.hashes.get(key);
    if (was !== hash) return `the hash of ${key} is ${hash}; the universe that never stopped had ${was ?? 'no such island at that tick'}`;
  }
  // (b) the transcript from the batch on.
  for (let i = 0; i < b.lines.length; i++) {
    const was = a.lines[mark.lines + i];
    if (was !== b.lines[i]) {
      const around = (lines: string[], at: number): string => lines.slice(Math.max(0, at - 4), at + 3).map((l) => l.slice(0, 200)).join('\n      ');
      return `transcript line ${i} after the restore: "${b.lines[i]}"; the universe that never stopped: "${was ?? '(nothing more)'}"\n   restored, around it:\n      ${around(b.lines, i)}\n   never stopped:\n      ${around(a.lines, mark.lines + i)}`;
    }
  }
  // (`timing` false: WHEN each thing was said and written is not compared, only that it was, in that order. For a
  // universe that waits for the ground of a body: when a held island goes on is the loader's to say, and a
  // process that was restarted awaits another load than the one it was killed in.)
  if (!timing) return null;
  const last = b.from + b.ends.length - 1;
  if (last >= b.from) {
    const told = a.ends[last]!.lines - mark.lines;
    if (b.lines.length !== told) return `the restored universe told ${b.lines.length} lines to the end of slice ${last}; the one that never stopped ${told}: "${a.lines[mark.lines + b.lines.length] ?? ''}"`;
  }
  for (let k = b.from; k <= last; k++) if (a.slices[k] !== b.slices[k]) return `at the end of slice ${k}: ${b.slices[k]}; the universe that never stopped: ${a.slices[k]}`;
  // The batches: every write of the directory and of the host after the restore.
  for (let i = index + 1; i < b.batches.length; i++) {
    const was = a.batches[i];
    const now = b.batches[i]!;
    if (!was) return `batch ${i + 1} of the restored universe; the universe that never stopped wrote none`;
    if (was.upMs !== now.upMs || was.wallMs !== now.wallMs) return `batch ${i + 1} was written at up-time ${now.upMs}, wall ${now.wallMs} (${now.writes.slice(0, 6).map((w) => short(w).slice(0, 260)).join(' ; ')}); the universe that never stopped: ${was.upMs}, ${was.wallMs} (${was.writes.slice(0, 6).map((w) => short(w).slice(0, 260)).join(' ; ')})`;
    const n = Math.max(was.writes.length, now.writes.length);
    for (let w = 0; w < n; w++) {
      const x = short(was.writes[w] ?? null);
      const y = short(now.writes[w] ?? null);
      if (x !== y) return `write ${w} of batch ${i + 1} (slice ${b.marks[i]?.slice}, ${b.marks[i]?.phase}): ${y.slice(0, 400)}; the universe that never stopped: ${x.slice(0, 400)}`;
    }
    // (Bytes, to the bit: the text above shows only their length.)
    for (let w = 0; w < n; w++) if (!sameBytes(was.writes[w], now.writes[w])) return `write ${w} of batch ${i + 1}: the bytes differ (${short(now.writes[w])})`;
  }
  return null;
}

function sameBytes(x: unknown, y: unknown): boolean {
  if (x instanceof Uint8Array || y instanceof Uint8Array) return x instanceof Uint8Array && y instanceof Uint8Array && x.length === y.length && x.every((v, i) => v === y[i]);
  if (typeof x !== 'object' || x === null || typeof y !== 'object' || y === null) return true;
  for (const k of Object.keys(x)) if (!sameBytes((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k])) return false;
  return true;
}

/** What the two stores hold at the end of the last slice the restored universe flew: empty when the same. */
export function storesDiffer(a: Flight, b: Flight): string[] {
  const last = b.from + b.ends.length - 1;
  const stored = emptyStored();
  for (let i = 0; i < a.ends[last]!.batches; i++) applyBatch(stored, a.batches[i]!);
  b.rg.u.flush();
  // (The count of batches is not compared: a universe that was killed wrote one more, to say when it died.)
  return storedDiff(stored, b.rg.storage.read()!).filter((d) => !d.startsWith('seq '));
}

/**
 * Restore points of a flight: `spread` batches evenly over it, and for every flag a mark can have (`Mark.flags`)
 * and every phase of the script `perKind` batches written in the middle of it. Sorted, each once.
 */
export function pickPoints(a: Flight, spread: number, perKind: number): number[] {
  const whole: number[] = [];
  for (let i = 0; i < a.batches.length - 1; i++) if (a.marks[i]!.whole) whole.push(i);
  const out = new Set<number>();
  const some = (list: number[], n: number): void => {
    for (let k = 0; k < Math.min(n, list.length); k++) out.add(list[Math.floor(((k + 0.5) * list.length) / Math.min(n, list.length))]!);
  };
  some(whole, spread);
  for (const flag of new Set(a.marks.flatMap((m) => m.flags))) some(whole.filter((i) => a.marks[i]!.flags.includes(flag)), perKind);
  for (const phase of ['op', 'run', 'take'] as const) some(whole.filter((i) => a.marks[i]!.phase === phase), perKind);
  return [...out].sort((x, y) => x - y);
}

/** What `holdTo` held, and where its restore points fell. */
export interface Held {
  points: number;
  /** Control ticks of an island and batches that were compared (each once per restore point that reached it). */
  hashes: number;
  batches: number;
  lines: number;
  /** Universes that were flown to the end of the flight, killed once more on the way and restored again. */
  deep: number;
  flags: Map<string, number>;
  phases: Map<string, number>;
}

/**
 * Each of `points` (batches of `a`, ascending): a universe restored there flies `horizon` slices on and is held
 * to `a` (`expectSame`); every `deep`-th one flies to the end of the flight, IS KILLED AGAIN half way and
 * restored from its own store (a restore of a restore), and the two stores are compared at the end.
 */
export async function holdTo(a: Flight, script: Script, slices: number, points: number[], what: string, horizon: number, deep: number, timing = true): Promise<Held> {
  const held: Held = { points: 0, hashes: 0, batches: 0, lines: 0, deep: 0, flags: new Map(), phases: new Map() };
  const cache = { stored: storedAt(a, -1), next: 0 };
  for (const [n, index] of points.entries()) {
    const b = await restoredAt(a, index, storedAt(a, index, cache));
    if (deep > 0 && n % deep === deep - 1 && b.start.slice + 2 < slices) {
      await fly(b, script, b.start.slice + Math.max(1, Math.floor((slices - b.start.slice) / 2)), b.start);
      await restoredAgain(b);
      await fly(b, script, slices, b.start);
      expectSame(a, b, index, `${what} (flown to the end, restored again on the way)`, timing);
      if (timing) expect(storesDiffer(a, b), `${what}: the stores at the end, restored at batch ${index + 1} and again on the way`).toEqual([]);
      // (Without the timing: everything the flight told from the batch on was told, to its last line.)
      else expect(b.lines.length, `${what}: lines told to the end of the flight, restored at batch ${index + 1} and again on the way`).toBe(a.lines.length - a.marks[index]!.lines);
      held.deep++;
    } else {
      await fly(b, script, Math.min(slices, b.start.slice + horizon), b.start);
      expectSame(a, b, index, what, timing);
    }
    held.points++;
    held.hashes += b.hashes.size;
    held.batches += b.batches.length - index - 1;
    held.lines += b.lines.length;
    const mark = a.marks[index]!;
    for (const flag of mark.flags) held.flags.set(flag, (held.flags.get(flag) ?? 0) + 1);
    held.phases.set(mark.phase, (held.phases.get(mark.phase) ?? 0) + 1);
    b.rg.host.dispose();
  }
  return held;
}

export const tally = (m: Map<string, number>): string => [...m].sort().map(([k, v]) => `${k} ${v}`).join(', ');

/** A line of what a suite counted or measured: printed, and appended to the file `RESTORE_REPORT` names (the output of a test that passes is not shown). */
export function report(line: string): void {
  console.log(line);
  if (process.env.RESTORE_REPORT) appendFileSync(process.env.RESTORE_REPORT, `${line}\n`);
}

export function expectSame(a: Flight, b: Flight & { start: Mark }, index: number, what: string, timing = true): void {
  expect(firstDifference(a, b, index, timing), `${what}: restored at batch ${index + 1} (slice ${a.marks[index]!.slice}, ${a.marks[index]!.phase} ${a.marks[index]!.index}; during ${a.marks[index]!.flags.join(', ')})`).toBeNull();
}
