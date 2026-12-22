/**
 * THE DIRECTORY SEAM, STAGES 3 AND 4 (./port.ts; docs/handoff/universe-directory.md, "THE DIRECTORY SEAM"): A
 * HOST THAT REACHES ITS DIRECTORY THROUGH MESSAGES AND THROUGH NOTHING ELSE.
 *
 *   `DirectoryEndpoint`   stands where the ONE `Universe` stands (the main thread). It takes an `Exchange` (the
 *                         calls of a host, in order), makes them on the directory, and answers with a `Reply`:
 *                         the answers, THE RECORDS THAT CHANGED since its last reply, whole, and a status.
 *   `MirrorPort`          is the `DirectoryPort` of a host that stands elsewhere (a worker). It keeps ITS OWN
 *                         copy of the records a host reads (islands, rows, clocks, sessions, the passive index,
 *                         the rules), patched IN PLACE by every reply: the same object for the same id while
 *                         the record lives, because a host holds a record across its calls. What a record
 *                         answers without the directory, the mirror answers itself (`tickOf`, `liveTick`,
 *                         `ownersOf`, `pilotsAboard`, a row's state at its head or at rest); everything else
 *                         is a call in an exchange, and the host WAITS for the reply (the barrier is the call,
 *                         K = 0: no rule's number changes, the results are those of one isolate).
 *
 * NOTHING IS SHARED BY REFERENCE and nothing here is asynchronous: an `Exchange`, a `Reply` and a `HostAsk` are
 * structured-clone-safe values (ids, numbers, strings, plain objects, arrays, `Map`, `Set`, `Uint8Array`), and
 * the suites' transport passes each through `structuredClone` (tests/universe/portRig.ts). ONE batch sequence,
 * the directory's; the effects stay the directory's until a host drains them; the directory's documents (census,
 * ships, pads, roster, the queue) are not mirrored.
 *
 * WHICH RECORDS CHANGED. The endpoint taps the directory's own marks ON THAT ONE INSTANCE (`touch`, the two row
 * sets of `changed`, `carryLooks`, the passive index, `effect`, `write`, `flush`): a marked record is a
 * candidate, a marked row makes its island and its clocks candidates (their `vessels` sets are derived), every
 * candidate is copied and compared with what was last sent, and what differs is sent. `verify` (the suites)
 * compares EVERY record with what was last sent after every exchange and throws at a change no mark covered.
 *
 * WHAT IS LEFT OF THE POLLS (stage 4). Every reply ends with a status: how many effects wait, the up-time of
 * the timer at the head of the queue, the wall time of the last sweep. With `polls: 'known'` the mirror answers
 * `effects.length`, `timersDue()`, `run()` with no timer due, `drainEffects()` with nothing waiting and
 * `sweepIfDue()` when none is due FROM THAT STATUS and its own reading of the injected time source, with no
 * message: each is a no-op in the directory then. `polls: 'asked'` makes every one of them a message (stage 3;
 * kept for the measurement of what the status saves).
 *
 * NEWS FROM OTHER CALLERS. A session speaks to the directory between two calls of a host. The endpoint counts
 * its marks in ONE CELL (`news`: a number, no record); a mirror that is given the cell to read looks at it
 * before every read and pulls (an exchange with no call) when it moved. A worker that is not given it learns
 * at its next exchange, which is the barrier.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import type { DirectoryWrite, InputAcceptance, IslandFacts, IslandPlan, RemovalReason, StepBudget, UniverseTimeSource } from '@/core/contracts/universe';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { ClaimAnswer } from './claims';
import { committedTick, scheduleTick } from './clock';
import { ownersOfRow, pilotsAboardOf, stateOffChain, type NewVessel } from './core';
import type { SweepReport } from './expiry';
import type { HostGone, IslandRestored, RestoredIsland } from './hostGone';
import type { VesselReport } from './islands';
import type { BornVessel, Piece } from './lineage';
import type { DirectoryPort, PortClock, PortIsland, PortVessel } from './port';
import { VesselRec, type ClockRec, type Effect, type IslandRec, type PadPoint, type PilotRec } from './records';
import type { BehindCause, HolderCalls, Universe } from './universe';

// ------------------------------------------------------------------------------------------ messages

/** One call of a host: a member of the port by name (a holder's call as `holder.<call>`), records named by id. */
export interface PortCall {
  call: string;
  args: unknown[];
}

/** ONE WAY UP: the calls of a host, in order. `decided`: the reply states `UniverseCore.decided` (a host reads it after its report). */
export interface Exchange {
  seq: number;
  calls: PortCall[];
  decided?: boolean;
}

/** A record as it travels: a deep copy of its own members (`Map`, `Set`, arrays and plain objects; a row's private members under their own names). */
export type RecordDoc = Record<string, unknown>;

/** The records that changed since the endpoint's last reply to this mirror, whole; `null` for one that is gone. */
export interface Changed {
  islands: [string, RecordDoc | null][];
  vessels: [string, RecordDoc | null][];
  clocks: [string, RecordDoc | null][];
  pilots: [string, RecordDoc | null][];
  /** The passive index, per body whose shell changed, whole and in the directory's order; null: that body has none. */
  shells: [string, string[] | null][];
  /** The rows of the passive index that are on no shell, whole and in order, when they changed. */
  wanderers: string[] | null;
  /** The rules document when it changed. */
  rules: UniverseRules | null;
}

/** What every reply ends with. */
export interface DirectoryStatus {
  /** The count of the directory's marks when the reply was made (`DirectoryEndpoint.news`). */
  news: number;
  /** How many effects wait to be drained. */
  effects: number;
  /** The up-time of the timer at the head of the queue (`UniverseCore.timerHeadUpMs`); null: none. */
  timerUpMs: number | null;
  /** The wall time of the last expiry sweep; null: none yet (one is due). */
  lastSweepWallMs: number | null;
  shellSeq: number;
  /** `UniverseCore.decided`, when the exchange asked for it; null otherwise. */
  decided: boolean | null;
  /**
   * THE BATCH, AS THE ISLAND'S STREAM COUNTS IT WHERE THE HOST STANDS (request universe-directory-25, item 1): the
   * number of the last batch the directory handed to its store, whether anything of the directory's OWN waits for
   * the next one (`UniverseCore.batchState`: the host of this mirror adds what it has not handed over itself,
   * `MirrorPort.writeSeq`), and the last batch the store had made durable when the reply was made.
   */
  batchSeq: number;
  unwritten: boolean;
  durableSeq: number;
}

/** ONE WAY DOWN. */
export interface Reply {
  seq: number;
  answers: unknown[];
  changed: Changed;
  status: DirectoryStatus;
}

/** What the directory asks the host of its islands at the head of a `flush` somebody else made, and when it counts the batch (`UniverseCore.hostWrites`). */
export type HostAsk = { ask: 'write' } | { ask: 'unwritten' };

// -------------------------------------------------------------------------------------- record copies

/** A deep copy of a record's own members (what travels, and what the endpoint remembers it sent). Functions and a row's `watch` are not of it. */
export function copyOfRecord(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of value) out.set(k, copyOfRecord(v));
    return out;
  }
  if (value instanceof Set) return new Set(value);
  if (Array.isArray(value)) return value.map(copyOfRecord);
  const out: RecordDoc = {};
  for (const key of Object.keys(value)) {
    if (key === 'watch') continue;
    const member = (value as RecordDoc)[key];
    if (typeof member !== 'function') out[key] = copyOfRecord(member);
  }
  return out;
}

/** Where two copies differ, as a path; null when they are the same to the bit (`Object.is` on every leaf), key for key and in the same order of every `Map` and `Set`. */
export function recordDiffers(a: unknown, b: unknown, path = ''): string | null {
  if (Object.is(a, b)) return null;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return path || '(the value)';
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return `${path}(size)`;
    const other = b.entries();
    for (const [k, v] of a) {
      const [k2, v2] = other.next().value as [unknown, unknown];
      if (k !== k2) return `${path}(order of keys)`;
      const d = recordDiffers(v, v2, `${path}[${String(k)}]`);
      if (d !== null) return d;
    }
    return null;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return `${path}(size)`;
    const other = b.values();
    for (const k of a) if (k !== other.next().value) return `${path}(members)`;
    return null;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return `${path}(length)`;
    for (let i = 0; i < a.length; i++) {
      const d = recordDiffers(a[i], b[i], `${path}[${i}]`);
      if (d !== null) return d;
    }
    return null;
  }
  if (b instanceof Map || b instanceof Set || Array.isArray(b)) return path || '(the value)';
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return `${path}(members)`;
  for (const key of keys) {
    const at = path === '' ? key : `${path}.${key}`;
    if (!(key in b)) return at;
    const d = recordDiffers((a as RecordDoc)[key], (b as RecordDoc)[key], at);
    if (d !== null) return d;
  }
  return null;
}

/** Bring a set to the members and the order of `to`, in place (a host may be walking a copy of it; one that only gained members gains them at its end). */
function patchSet(target: Set<unknown>, to: Iterable<unknown>): void {
  const want = [...to];
  const wanted = new Set(want);
  for (const member of [...target]) if (!wanted.has(member)) target.delete(member);
  let i = 0;
  let inOrder = true;
  for (const member of target) {
    if (member !== want[i++]) {
      inOrder = false;
      break;
    }
  }
  if (!inOrder) target.clear();
  for (const member of want) target.add(member);
}

/** Bring a map to the keys, the order and the values of `to`, in place: a value that stays is patched, not replaced. */
function patchMap(target: Map<unknown, unknown>, to: Map<unknown, unknown>): void {
  for (const key of [...target.keys()]) if (!to.has(key)) target.delete(key);
  let inOrder = true;
  const want = to.keys();
  for (const key of target.keys()) {
    if (key !== want.next().value) {
      inOrder = false;
      break;
    }
  }
  if (!inOrder) {
    const had = new Map(target);
    target.clear();
    for (const [key, value] of to) target.set(key, patched(had.get(key), value));
    return;
  }
  for (const [key, value] of to) target.set(key, patched(target.get(key), value));
}

/** The value `doc` describes, made of `had` where `had` is a container of the same kind (it keeps its identity). Arrays are replaced. */
function patched(had: unknown, doc: unknown): unknown {
  if (doc === null || typeof doc !== 'object') return doc;
  if (doc instanceof Map) {
    const map = had instanceof Map ? had : new Map<unknown, unknown>();
    patchMap(map, doc);
    return map;
  }
  if (doc instanceof Set) {
    const set = had instanceof Set ? had : new Set<unknown>();
    patchSet(set, doc);
    return set;
  }
  if (Array.isArray(doc)) return doc.map((member) => patched(undefined, member));
  const plain = had !== null && typeof had === 'object' && !(had instanceof Map) && !(had instanceof Set) && !Array.isArray(had);
  const target = plain ? (had as RecordDoc) : {};
  patchRecord(target, doc as RecordDoc);
  return target;
}

/** Bring a record to what `doc` says, in place. */
export function patchRecord(target: RecordDoc, doc: RecordDoc): void {
  for (const key of Object.keys(target)) if (!(key in doc) && key !== 'watch') delete target[key];
  for (const key of Object.keys(doc)) target[key] = patched(target[key], doc[key]);
}

// ------------------------------------------------------------------------------------- the endpoint

type Table = 'islands' | 'vessels' | 'clocks' | 'pilots';
const TABLES: readonly Table[] = ['islands', 'vessels', 'clocks', 'pilots'];

/** The directory's tables whose `touch` names a record a host reads, and which. */
const TOUCHED: Readonly<Record<string, Table>> = { island: 'islands', look: 'islands', clock: 'clocks', member: 'clocks', accepted: 'clocks', session: 'pilots', input: 'pilots' };

/** Wrap a member function of one object, on that object. */
function tap<T extends object, K extends keyof T>(target: T, name: K, before: (...args: never[]) => void): void {
  const original = target[name] as unknown as (...args: unknown[]) => unknown;
  (target as Record<K, unknown>)[name] = function (this: unknown, ...args: unknown[]): unknown {
    (before as (...a: unknown[]) => void)(...args);
    return original.apply(target, args);
  };
}

/** The endpoints of one directory, in the order they were made (one per host that reaches it through messages). */
const ENDPOINTS = new WeakMap<Universe, DirectoryEndpoint[]>();

export interface EndpointOptions {
  /**
   * THE HOST BEHIND THIS ENDPOINT HOLDS WHAT IS OUTSIDE THE ISLANDS (several hosts on one directory: `DirectoryEndpoint.
   * routed`): the vessels a host keeps by value on rails, in the Reduced tier, waiting for a run or on their way
   * into an island. An effect that names no island a host holds is that host's: an island opened for a vessel
   * that is outside (a seat, a fate, a run), a piece that goes to the Reduced tier, a pacing clock that changed, a
   * decision for a session whose pilot is in no island. One endpoint of a directory says so; when none does, the
   * first that was made is it. (Today ONE host holds everything outside the islands. The design gives the
   * outside one holder per clock about a body: docs/handoff/universe-directory.md, 0.00000000000000000.T, D3.)
   */
  outside?: boolean;
  /** The cell the endpoint counts the directory's marks in (default: a cell of its own). Over shared memory a worker reads it without a message: it holds one number. */
  news?: Int32Array;
  /** After every exchange, compare every record with what was last sent and throw at a difference (a change no mark covered). For the suites: it walks every record. */
  verify?: boolean;
}

/**
 * THE DIRECTORY'S SIDE OF THE SEAM: one per host that reaches this `Universe` through messages. `handle` is the
 * whole surface; `attach` names how the directory asks that host for its part of a batch (`HostAsk`).
 */
export class DirectoryEndpoint {
  readonly news: Int32Array;
  private readonly verify: boolean;
  private readonly marked = { islands: new Set<string>(), vessels: new Set<string>(), clocks: new Set<string>(), pilots: new Set<string>(), shells: new Set<string>(), wanderers: false, rules: false };
  /** The next reply holds every record (a mirror that has nothing yet). */
  private everything = false;
  private readonly sent = { islands: new Map<string, RecordDoc>(), vessels: new Map<string, RecordDoc>(), clocks: new Map<string, RecordDoc>(), pilots: new Map<string, RecordDoc>() };
  private readonly sentShells = new Map<string, string[]>();
  private sentWanderers: string[] = [];
  private sentRules: UniverseRules | null = null;
  private ask: ((q: HostAsk) => unknown) | null = null;
  private hears: ((effect: Effect, at: number) => void) | null = null;
  /** What the host behind this endpoint said of itself (`hostJournals`, `hostWrites`). */
  private host = { journals: false, writes: false, stateless: false };
  /** What the host behind this endpoint has written since the last batch (`hostGone`: a host that is gone completes no batch, and these are then in none). */
  private readonly unbatched = new Set<DirectoryWrite>();
  /** The islands the host behind this endpoint holds, as its own calls say (`held`). */
  private readonly holds = new Set<string>();
  /** The host behind this endpoint is gone (`hostGone`, or it answered nothing when the directory asked for its part of a batch): nothing asks it, and of what it still says only what the fence can refuse is heard. */
  private gone = false;
  /** `EndpointOptions.outside`. */
  private readonly outside: boolean;
  /** The host's rows of the batch came with the `flush` being handled: it is not asked for them. */
  private carried = false;
  private readonly calls: Record<string, (...args: never[]) => unknown>;
  /** How many exchanges were handled, and how many calls they held, by name (a measure for the suites and an operator). */
  readonly count = { exchanges: 0, calls: new Map<string, number>() };

  constructor(
    private readonly u: Universe,
    options: EndpointOptions = {},
  ) {
    this.news = options.news ?? new Int32Array(1);
    this.verify = options.verify ?? false;
    this.outside = options.outside ?? false;
    const beside = ENDPOINTS.get(u);
    if (beside) beside.push(this);
    else ENDPOINTS.set(u, [this]);
    this.tapMarks();
    const mark = this.marked;
    const holder: HolderCalls = u.holder;
    this.calls = {
      hello: () => {
        this.everything = true;
        return u.live.id;
      },
      hostAttached: (journals: boolean, writes: boolean, stateless: boolean) => {
        this.host = { journals, writes, stateless };
        this.wire();
      },
      // (An exchange with nothing to say: its reply is what changed since the last one.)
      sync: () => null,
      decided: () => u.decided,
      // (The host has carried out an effect the directory decided for a session, and its stream says so with its place in the host's sequence: `listen`.)
      told: (effect: Effect, at: number) => {
        if (!this.hears) throw new Error('universe: the stream of a host told an effect the directory decided for a session, and nothing stands beside the directory to word it (DirectoryEndpoint.listen)');
        this.hears(effect, at);
      },
      // ---- the polls of a settle
      timersDue: () => u.timersDue(),
      run: () => u.run(),
      drainEffects: () => this.routed(true),
      sweepIfDue: () => u.sweepIfDue(),
      // ---- the batch
      write: (w: DirectoryWrite) => this.written(w),
      flush: (heartbeat: boolean | undefined, rows: DirectoryWrite[] | null) => {
        if (this.gone) {
          // (A host that is gone makes no batch: what it hands over is heard as far as the fence can refuse it, `written`.)
          for (const w of rows ?? []) this.written(w);
          return u.batchState.batchSeq;
        }
        if (rows === null) return u.flush(heartbeat);
        // (A flush the host asked for carries the host's rows: they are what its `hostWrites.write` hands over at the head of this flush.)
        for (const w of rows) this.written(w);
        this.carried = true;
        try {
          return u.flush(heartbeat);
        } finally {
          this.carried = false;
        }
      },
      // ---- the executor
      plan: (budget: StepBudget, facts: Map<string, IslandFacts>) => u.plan(budget, (id) => facts.get(id) ?? null),
      // ---- one way, about a vessel
      addPassive: (v: NewVessel, pacingClockId: string | null | undefined) => u.addPassive(v, pacingClockId).id,
      remove: (vesselId: string, reason: RemovalReason, now: boolean | undefined) => u.remove(vesselId, reason, now),
      fateBegan: (vesselId: string, tick: number) => u.fateBegan(vesselId, tick),
      atHorizon: (vesselId: string, tick: number) => u.atHorizon(vesselId, tick),
      reportReduced: (vesselId: string, tick: number, state: { bodyId: string; landed: boolean; r: Vec3; v: Vec3 }, coasting: boolean) => u.reportReduced(vesselId, tick, state, coasting),
      beginReservation: (islandId: string, vesselId: string) => u.beginReservation(islandId, vesselId),
      noteInput: (accountId: string, stampTick: number) => u.noteInput(accountId, stampTick),
      effect: (e: Effect) => u.effect(e),
      // ---- the shared range
      padPoints: () => [...u.padPoints()].map(([key, p]): [string, PadPoint] => [key, { bodyId: p.bodyId, latitude: p.latitude, longitude: p.longitude, altitude: p.altitude, keepOutRadius: p.keepOutRadius }]),
      padCleared: (vesselId: string, tick: number) => u.padCleared(vesselId, tick),
      padWarm: (padKey: string) => u.padWarm(padKey),
      rangeSafety: (vesselId: string, altitude: number, impact: { latitude: number; longitude: number }) => u.rangeSafety(vesselId, altitude, impact),
      recoverResting: () => u.recoverResting(),
      // ---- answers that are the directory's (a row's forecast is state)
      stateAt: (vesselId: string, tick: number) => {
        const rec = u.vessels.get(vesselId);
        return rec ? u.stateAt(rec, tick) : null;
      },
      localState: (vesselId: string, tick: number) => u.localState({ id: vesselId }, tick),
      // ---- what a host says of a record it read (the three that carry no mark of their own are marked here)
      islandRec: (id: string) => u.islandRec(id) !== undefined,
      islandBody: (islandId: string, bodyId: string) => {
        mark.islands.add(islandId);
        u.islandBody(islandId, bodyId);
      },
      nextInputSeq: (islandId: string) => {
        mark.islands.add(islandId);
        return u.nextInputSeq(islandId);
      },
      rowSettled: (vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3, controllable: boolean) => {
        mark.vessels.add(vesselId);
        u.rowSettled(vesselId, tick, bodyId, landed, r, v, controllable);
      },
      clockHeldText: (clockId: string, text: string) => u.clockHeldText(clockId, text),
      // ---- a holder's calls, each with its epoch
      'holder.report': (islandId: string, epoch: number, tick: number, reports: VesselReport[], thresholdWatch: boolean | undefined) => {
        const taken = holder.report(islandId, epoch, tick, reports, thresholdWatch);
        // (An island whose report is taken through this endpoint is held by the host behind it: `held`.)
        if (taken && !this.holds.has(islandId)) this.claim(islandId);
        return taken;
      },
      'holder.restored': (islands: RestoredIsland[]) => {
        const answers = holder.restored(islands);
        for (const a of answers) if (a.ok && !a.closed) this.claim(a.islandId);
        return answers;
      },
      'holder.acceptInput': (islandId: string, epoch: number, stampTick: number, islandTick: number, budget: StepBudget | undefined) => holder.acceptInput(islandId, epoch, stampTick, islandTick, budget),
      'holder.reserve': (islandId: string, epoch: number, vesselId: string) => holder.reserve(islandId, epoch, vesselId),
      'holder.commit': (islandId: string, epoch: number, vesselId: string, together: readonly string[] | null) => holder.commit(islandId, epoch, vesselId, together ?? undefined),
      'holder.admit': (islandId: string, vesselId: string, measured: { gap: number; closingSpeed: number } | null, epoch: number) => holder.admit(islandId, vesselId, measured, epoch),
      'holder.release': (islandId: string, vesselId: string, epoch: number) => holder.release(islandId, vesselId, epoch),
      'holder.toReduced': (vesselId: string, measuredDebris: boolean, epoch: number) => holder.toReduced(vesselId, measuredDebris, epoch),
      'holder.absorb': (islandId: string, vesselId: string, epoch: number) => holder.absorb(islandId, vesselId, epoch),
      'holder.toPassive': (vesselId: string, epoch: number) => holder.toPassive(vesselId, epoch),
      'holder.decideMerge': (a: string, b: string, mergeTick: number, epochs: readonly [number, number]) => holder.decideMerge(a, b, mergeTick, epochs),
      'holder.completeMerge': (a: string, b: string, epochs: readonly [number, number]) => holder.completeMerge(a, b, epochs)?.id ?? null,
      'holder.split': (islandId: string, vesselIds: string[], epoch: number) => holder.split(islandId, vesselIds, epoch)?.id ?? null,
      'holder.born': (islandId: string, v: BornVessel, epoch: number) => holder.born(islandId, v, epoch)?.id ?? null,
      'holder.docked': (islandId: string, baseId: string, otherId: string, tick: number, epoch: number) => holder.docked(islandId, baseId, otherId, tick, epoch)?.id ?? null,
      'holder.undocked': (islandId: string, assemblyVesselId: string, pieces: Piece[], seats: [string, string][], tick: number, epoch: number) => holder.undocked(islandId, assemblyVesselId, pieces, seats, tick, epoch).map((rec) => rec.id),
      'holder.welded': (islandId: string, vesselId: string, intoVesselId: string, tick: number, epoch: number) => holder.welded(islandId, vesselId, intoVesselId, tick, epoch)?.id ?? null,
      'holder.fallBehind': (islandId: string, rate: number, why: BehindCause, epoch: number) => holder.fallBehind(islandId, rate, why, epoch)?.id ?? null,
      'holder.holdsAgain': (islandId: string, epoch: number) => holder.holdsAgain(islandId, epoch),
    };
  }

  /**
   * How the directory asks the host behind this endpoint for its part of a batch (`HostAsk`): synchronous, answered
   * before the batch is made. `{ ask: 'write' }` IS ANSWERED `true` BY A HOST THAT HAS HANDED ITS PART OVER
   * (`MirrorPort.asked`); any other answer is a host that did not (it is gone: its isolate ended, or answered
   * nothing in the time its transport allows), and THE BATCH IS THEN MADE WITHOUT ANYTHING OF THAT HOST: what it
   * had written since the last batch is taken out of this one (`silent`), because a batch is the directory and
   * its islands at one moment and that host's islands are not in this one.
   */
  attach(ask: (q: HostAsk) => unknown): void {
    this.ask = ask;
  }

  /**
   * ONE DIRECTORY, ONE BATCH, SEVERAL HOSTS: what the directory asks "its host" at the head of a flush it asks
   * every host that writes and is not gone, in the order their endpoints were made (the batch is the directory
   * and ALL its islands at one moment).
   */
  private wire(): void {
    const u = this.u;
    const all = ENDPOINTS.get(u) ?? [];
    const writers = all.filter((e) => e.host.writes && !e.gone);
    // (A host that is gone wrote its islands' journals, and the host that restores them will: the directory writes none meanwhile.)
    u.hostJournals = all.some((e) => e.host.journals);
    u.hostWrites =
      writers.length === 0
        ? null
        : {
            write: () => {
              for (const e of writers) if (!e.carried && !e.gone && e.askHost({ ask: 'write' }) !== true) e.silent();
            },
            unwritten: () => writers.some((e) => !e.gone && e.askHost({ ask: 'unwritten' }) === true),
            stateless: writers.every((e) => e.host.stateless),
          };
  }

  /**
   * SEVERAL HOSTS ON ONE DIRECTORY: AN EFFECT IS TAKEN BY ITS ADDRESSEE AND BY NOBODY ELSE (request
   * universe-directory-25, item 1, commit 5; docs/handoff/universe-directory.md, 0.00000000000000000.T, D2). The
   * directory's effects stay ONE ordered queue (it is written with every batch as it is: nothing that waits is
   * lost by a restart). A host that drains takes out of it, in order, what is addressed to it, as the holders
   * stand AT THE DRAIN (an island that migrated between the decision and the drain is its receiver's), and
   * leaves the rest where it is:
   *
   *   names an island          `islandInput`, `admit`, `absorbed`, `clearing`, `relocate`, `islandClosed`: the
   *                            holder of that island (`held`); `handover`: the holder of the island that
   *                            receives the vessel, else of the island it leaves; `reduced`: of the island the
   *                            piece left; `removed`: of the island its `remove` input, earlier in the queue, names
   *   an island that is made   `islandOpen`: the holder of the island its vessels were handed over from (a split),
   *                            else THE HOST OF THE OUTSIDE (`EndpointOptions.outside`: a seat, a fate, a run: the
   *                            vessels are there); what names the new island after it in the queue goes with it
   *   outside the islands      `reduced` of a fate, `paced`, `removed` of a vessel no island held: the host of the outside
   *   A DECISION FOR A SESSION `seat`, `prompt`, `offer`, `padReleased`, `spawnQueued`, `seatResult`: THE HOLDER OF
   *                            THE ISLAND THAT SESSION'S PILOT IS IN, so it is told by that host's stream and its
   *                            place is in the sequence its island's events are numbered in (`StreamPlace.at`); a
   *                            session whose pilot is in no island: the host of the outside, where it has no
   *                            island events to be placed among. A `notice` is split: each host is handed it
   *                            with its own accounts
   *   nobody's in particular   `clock`, `census`, `log`: WHOEVER DRAINS, once. No host acts on them (a host reads
   *                            the clocks off its port); the stream of the host that is handed a `clock` tells
   *                            the directory's side, whose flags are per session and have no place in a sequence.
   *                            (Handed to every host they waited in the queue for the slowest, and while anything
   *                            waits to be handed out the directory is "not durable": no clock was told.)
   *
   * WITH ONE HOST EVERYTHING IS ITS OWN: the queue it drains is the directory's, to the byte. THE INVARIANT THIS
   * STANDS ON IS THE CALLER'S: TWO ISLANDS THAT CAN MEET ARE ON ONE HOST (formation is a host's: `UniverseHost.
   * mergePass`, `form` and `admitCopy` look at what that host holds), and the outside of a clock about a body has
   * one holder. A server keeps it today by placing every island of a clock about a body on one host; nothing here
   * assumes that policy: the addressee is read off the holders, island by island. `take` false: how many wait
   * for this endpoint (the status of a reply), nothing taken.
   */
  private routed(take: true): Effect[];
  private routed(take: false): number;
  private routed(take: boolean): Effect[] | number {
    const u = this.u;
    const made = ENDPOINTS.get(u) ?? [];
    const all = made.filter((e) => !e.gone);
    // (One host, and none that is gone: everything is its own.)
    if (all.length <= 1 && all.length === made.length) return take ? u.drainEffects() : u.effects.length;
    if (u.effects.length === 0) return take ? [] : 0;
    const outside = all.find((e) => e.outside) ?? all[0]!;
    const holderOf = (islandId: string): DirectoryEndpoint | null => {
      for (const e of all) if (e.holds.has(islandId)) return e;
      return null;
    };
    /** Earlier in the queue: the island a vessel was handed over from, the island a member is to be taken out of, and who an island that is opened and not held yet is addressed to. */
    const left = new Map<string, string>();
    const removedFrom = new Map<string, string>();
    const opened = new Map<string, DirectoryEndpoint>();
    // (AN ISLAND THAT IS HELD FOR A HOST THAT IS GONE HAS NO HOLDER YET: what names it, and what was decided for a
    // session aboard it, WAITS IN THE QUEUE for the host that restores it, whose first report makes it the
    // holder. The host of the outside is not handed another host's island for want of a holder.)
    const ofIsland = (islandId: string): DirectoryEndpoint | null => opened.get(islandId) ?? holderOf(islandId) ?? (u.islands.get(islandId)?.heldFor.has('host') ? null : outside);
    const ofAccount = (accountId: string): DirectoryEndpoint | null => {
      const pilot = u.pilots.get(accountId);
      const rec = pilot && pilot.vesselId !== null ? u.vessel(pilot.vesselId) : null;
      return rec && rec.islandId !== null ? ofIsland(rec.islandId) : outside;
    };
    const mine: Effect[] = [];
    const rest: Effect[] = [];
    let count = 0;
    for (const e of u.effects) {
      /** The addressee; null: nobody yet (it waits). */
      let to: DirectoryEndpoint | null;
      switch (e.kind) {
        case 'islandInput':
          if (e.input.kind === 'remove') removedFrom.set(e.input.vesselId, e.islandId);
          to = ofIsland(e.islandId);
          break;
        case 'admit':
        case 'absorbed':
        case 'clearing':
        case 'relocate':
        case 'islandClosed':
          to = ofIsland(e.islandId);
          break;
        case 'handover': {
          if (e.from.kind === 'island') left.set(e.vesselId, e.from.islandId);
          const into = e.to.kind === 'island' ? opened.get(e.to.islandId) ?? holderOf(e.to.islandId) : null;
          to = into ?? (e.from.kind === 'island' ? ofIsland(e.from.islandId) : outside);
          break;
        }
        case 'islandOpen': {
          let from: string | undefined;
          for (const id of e.vesselIds) if ((from = left.get(id)) !== undefined) break;
          to = from !== undefined ? ofIsland(from) : outside;
          if (to !== null) opened.set(e.islandId, to);
          break;
        }
        case 'reduced':
          to = e.from !== null ? ofIsland(e.from) : outside;
          break;
        case 'removed': {
          const from = removedFrom.get(e.vesselId) ?? left.get(e.vesselId);
          to = from !== undefined ? ofIsland(from) : outside;
          break;
        }
        case 'paced':
          to = outside;
          break;
        case 'seat':
        case 'prompt':
        case 'offer':
        case 'spawnQueued':
        case 'seatResult':
          to = ofAccount(e.accountId);
          break;
        case 'padReleased':
          to = e.accountId !== null ? ofAccount(e.accountId) : outside;
          break;
        case 'padWarm':
          // (The host that builds the craft at its seat: the island of a seat is opened by the host of the outside.)
          to = outside;
          break;
        case 'notice': {
          if (e.accountIds.length === 0) {
            to = outside;
            break;
          }
          // Split by the holder of each account's island: this host is handed it with its own accounts.
          const here = e.accountIds.filter((id) => ofAccount(id) === this);
          if (here.length === 0 || !take) {
            if (here.length > 0) count++;
            rest.push(e);
            continue;
          }
          count++;
          mine.push(here.length === e.accountIds.length ? e : { ...e, accountIds: here });
          if (here.length < e.accountIds.length) rest.push({ ...e, accountIds: e.accountIds.filter((id) => !here.includes(id)) });
          continue;
        }
        default:
          // (`clock`, `census`, `log`: whoever drains.)
          to = this;
      }
      if (to !== this) rest.push(e);
      else {
        count++;
        if (take) mine.push(e);
        else rest.push(e);
      }
    }
    if (!take) return count;
    if (mine.length > 0) {
      u.effects = rest;
      // (The queue changed: what a status says of it did.)
      this.news[0] = (this.news[0]! + 1) | 0;
    }
    return u.handedOut(mine);
  }

  /** A write of the host behind this endpoint: counted until the batch that holds it is made, and the islands it names are that host's (`held`). */
  private written(w: DirectoryWrite): void {
    if (this.gone) {
      // (Of a host that is gone only what the fence can refuse, and journal, is heard: a row of a journal and a checkpoint state their epoch.)
      if (w.kind === 'journal' || w.kind === 'checkpoint') this.u.write(w);
      return;
    }
    if (w.kind === 'journal') {
      if (!this.holds.has(w.row.islandId)) this.claim(w.row.islandId);
    } else if (w.kind === 'checkpoint') {
      if (w.checkpoint.bytes === null) this.holds.delete(w.checkpoint.islandId);
      else if (!this.holds.has(w.checkpoint.islandId)) this.claim(w.checkpoint.islandId);
    }
    this.unbatched.add(w);
    this.u.write(w);
  }

  /** The island is held by the host behind this endpoint from here (its report was taken here, or it wrote of it), and by no other. */
  private claim(islandId: string): void {
    for (const e of ENDPOINTS.get(this.u) ?? []) if (e !== this) e.holds.delete(islandId);
    this.holds.add(islandId);
  }

  /** The host behind this endpoint did not answer for its part of a batch: what it wrote since the last one is in none, and nothing asks it again. */
  private silent(): void {
    if (this.unbatched.size > 0) this.u.withdraw((w) => this.unbatched.has(w));
    this.gone = true;
    this.ask = null;
    this.hears = null;
    this.wire();
  }

  /**
   * THE ISLANDS THE HOST BEHIND THIS ENDPOINT HOLDS, as its own calls say (the directory keeps no record of which
   * host holds which island): those whose report was taken through this endpoint, or of which its host wrote a
   * journal row or a checkpoint, and that its host has not closed (a checkpoint without bytes) nor another
   * endpoint's host taken since (a migration). By id. What the server names in `hostGone` when the isolate dies.
   */
  get held(): string[] {
    return [...this.holds].sort();
  }

  /**
   * THE ISOLATE BEHIND THIS ENDPOINT IS GONE (15.4; ./hostGone.ts; `Universe.hostGone`): nothing asks it again,
   * what it had written since the last batch is in no batch, and the islands it held (`held`; or `islandIds`,
   * for a server that knows better: an island it had sent on its way to another host is not its own) are fenced
   * and held for the host that restores them. Of what the dead isolate still says through this endpoint only
   * what carries an epoch is heard, and refused. A NEW endpoint and mirror are made for the isolate that
   * restores them (`restoreHost(options, stored, { islands })`).
   */
  hostGone(islandIds: readonly string[] = this.held): HostGone {
    const unbatched = new Set(this.unbatched);
    this.unbatched.clear();
    this.gone = true;
    this.ask = null;
    this.hears = null;
    this.holds.clear();
    this.wire();
    return this.u.hostGone(islandIds, unbatched);
  }

  /**
   * WHERE WHAT THE DIRECTORY DECIDED FOR A SESSION IS WORDED (request universe-directory-25, item 1): the host
   * behind this endpoint carries out the directory's effects, and its stream hands on those that are the
   * directory's to word (`IslandStream`, `StreamOptions.told`: in a worker `MirrorPort.told`) AT THE MOMENT THE
   * HOST TELLS THEM, as a call of an exchange, with their place in the host's sequence. `hears` is what stands
   * beside the directory for that host's sessions (`DirectoryDocuments.effect`). One per endpoint: the stream of
   * one host; a second call replaces the first.
   */
  listen(hears: ((effect: Effect, at: number) => void) | null): void {
    this.hears = hears;
  }

  private askHost(q: HostAsk): unknown {
    if (!this.ask) throw new Error('universe: the directory asked the host of its islands for its part of a batch, and the endpoint of that host has no way to ask (DirectoryEndpoint.attach)');
    return this.ask(q);
  }

  /** The names of the calls an exchange may hold. */
  get callNames(): string[] {
    return Object.keys(this.calls);
  }

  private tapMarks(): void {
    const u = this.u;
    const mark = this.marked;
    const news = this.news;
    const moved = (): void => void (news[0] = (news[0]! + 1) | 0);
    tap(u, 'touch', (table: string, key: string) => {
      moved();
      const of = TOUCHED[table];
      if (of !== undefined) mark[of].add(of === 'clocks' && table !== 'clock' ? key.slice(0, key.indexOf('/')) : key);
      else if (table === 'meta' && key === 'rules') mark.rules = true;
      else if (table === 'meta' && key === 'live') mark.clocks.add(u.live.id);
    });
    const row = (id: string): void => {
      moved();
      mark.vessels.add(id);
    };
    tap(u.changed.rows, 'add', row);
    tap(u.changed.mirrors, 'add', row);
    tap(u.vessels, 'set', row);
    tap(u.vessels, 'delete', row);
    tap(u.carryLooks, 'add', (id: string) => {
      moved();
      mark.clocks.add(id);
    });
    const indexed = (rec: { id: string; bodyId: string }): void => {
      moved();
      mark.shells.add(rec.bodyId);
      mark.wanderers = true;
      mark.vessels.add(rec.id);
    };
    tap(u, 'indexPassive', indexed);
    tap(u, 'unindexPassive', indexed);
    // (`Universe.plan` lets go of the hold of an island whose awaited pilots are aboard no longer, `sessions.releasePilotHold`,
    // and says so with no mark: an island that is held for its pilots when a plan is made is a candidate.)
    tap(u, 'plan', () => {
      for (const island of u.islands.values()) {
        if (!island.heldFor.has('pilots')) continue;
        moved();
        mark.islands.add(island.id);
      }
    });
    // (What changes no record a host reads and changes what a status says: the effects, the batch, the timers through `touch`.)
    tap(u, 'effect', moved);
    tap(u, 'drainEffects', moved);
    tap(u, 'write', moved);
    tap(u, 'flush', moved);
    // (The batch's number and whether anything waits for the next are of the status since request universe-directory-25:
    // a table marked whole, the launch queue, waits for a batch with no `touch`; and a batch is counted when its
    // flush has ENDED, where every tap above speaks before its call.)
    tap(u.changed.tables, 'add', moved);
    const flush = u.flush;
    const unbatched = this.unbatched;
    u.flush = function (this: unknown, heartbeat?: boolean): number {
      try {
        return flush.call(u, heartbeat);
      } finally {
        moved();
        // (Whatever this endpoint's host had written is in a batch now, or was taken out of this one: `silent`.)
        if (unbatched.size > 0) unbatched.clear();
      }
    };
  }

  /** The calls of one exchange, in order, and the reply: the answers, the records that changed, the status. */
  handle(exchange: Exchange): Reply {
    const answers: unknown[] = [];
    this.count.exchanges++;
    for (const c of exchange.calls) {
      const fn = this.calls[c.call] as ((...args: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`universe: "${c.call}" is not a call of the directory port`);
      this.count.calls.set(c.call, (this.count.calls.get(c.call) ?? 0) + 1);
      // WHAT A HOST THAT IS GONE STILL SAYS (an exchange that was under way when its isolate ended; a second copy of
      // it): only what states an epoch is heard, and the fence refuses and journals it (a holder's call, a journal
      // row, a checkpoint). Nothing else it says is made, it drains nothing, and it is told nothing: its mirror
      // never learns the epoch its islands were given.
      if (this.gone && !(c.call.startsWith('holder.') || c.call === 'write' || c.call === 'flush')) {
        answers.push(null);
        continue;
      }
      answers.push(fn(...c.args));
    }
    const u = this.u;
    const decided = exchange.decided ? u.decided : null;
    const changed: Changed = this.gone ? { islands: [], vessels: [], clocks: [], pilots: [], shells: [], wanderers: null, rules: null } : this.collect();
    if (this.verify && !this.gone) this.verifyAll();
    const batch = u.batchState;
    // (How many effects wait FOR THE HOST BEHIND THIS ENDPOINT: with several hosts, its own, `routed`.)
    return { seq: exchange.seq, answers, changed, status: { news: this.news[0]!, effects: this.gone ? 0 : this.routed(false), timerUpMs: u.timerHeadUpMs(), lastSweepWallMs: u.lastSweepWallMs, shellSeq: u.shellSeq, decided, batchSeq: batch.batchSeq, unwritten: batch.unwritten, durableSeq: u.durableSeq } };
  }

  private collect(): Changed {
    const u = this.u;
    const mark = this.marked;
    const out: Changed = { islands: [], vessels: [], clocks: [], pilots: [], shells: [], wanderers: null, rules: null };
    if (this.everything) {
      this.everything = false;
      for (const table of TABLES) {
        this.sent[table].clear();
        for (const id of (u[table] as Map<string, unknown>).keys()) mark[table].add(id);
      }
      this.sentShells.clear();
      for (const bodyId of u.shells.keys()) mark.shells.add(bodyId);
      this.sentWanderers = [];
      out.wanderers = [];
      mark.wanderers = true;
      this.sentRules = null;
      mark.rules = true;
    }
    // (A row that moved names its island and its clocks, before and after: their `vessels` sets are derived of the rows and marked by nobody.)
    for (const id of mark.vessels) {
      const rec = u.vessels.get(id);
      const was = this.sent.vessels.get(id) as { _islandId?: string | null; _clockId?: string | null; _reservation?: { clockId: string; islandId: string } | null } | undefined;
      for (const islandId of [rec?.islandId, was?._islandId, rec?.reservation?.islandId, was?._reservation?.islandId]) if (islandId) mark.islands.add(islandId);
      for (const clockId of [rec?.clockId, was?._clockId, rec?.reservation?.clockId, was?._reservation?.clockId]) if (clockId) mark.clocks.add(clockId);
    }
    for (const table of TABLES) {
      const ids = mark[table];
      if (ids.size === 0) continue;
      const records = u[table] as Map<string, unknown>;
      const sent = this.sent[table];
      for (const id of ids.size > 1 ? [...ids].sort() : ids) {
        const rec = records.get(id);
        if (rec === undefined) {
          if (sent.delete(id)) out[table].push([id, null]);
          continue;
        }
        const doc = copyOfRecord(rec) as RecordDoc;
        const before = sent.get(id);
        if (before !== undefined && recordDiffers(doc, before) === null) continue;
        sent.set(id, doc);
        out[table].push([id, doc]);
      }
      ids.clear();
    }
    for (const bodyId of mark.shells.size > 1 ? [...mark.shells].sort() : mark.shells) {
      const set = u.shells.get(bodyId);
      const now = set ? [...set] : null;
      const before = this.sentShells.get(bodyId);
      if (now === null ? before === undefined : before !== undefined && recordDiffers(now, before) === null) continue;
      if (now === null) this.sentShells.delete(bodyId);
      else this.sentShells.set(bodyId, now);
      out.shells.push([bodyId, now]);
    }
    mark.shells.clear();
    if (mark.wanderers) {
      mark.wanderers = false;
      const now = [...u.wanderers];
      if (out.wanderers !== null || recordDiffers(now, this.sentWanderers) !== null) {
        this.sentWanderers = now;
        out.wanderers = now;
      }
    }
    if (mark.rules || u.rules !== this.sentRules) {
      mark.rules = false;
      this.sentRules = u.rules;
      out.rules = u.rules;
    }
    return out;
  }

  /** Every record against what was last sent: a difference is a change no mark covered. */
  private verifyAll(): void {
    const u = this.u;
    for (const table of TABLES) {
      const records = u[table] as Map<string, unknown>;
      const sent = this.sent[table];
      for (const [id, rec] of records) {
        const before = sent.get(id);
        const where = before === undefined ? '(never sent)' : recordDiffers(copyOfRecord(rec), before);
        if (where !== null) throw new Error(`universe: the mirror of the directory is behind: ${table} "${id}" differs at ${where} and nothing marked it`);
      }
      for (const id of sent.keys()) if (!records.has(id)) throw new Error(`universe: the mirror of the directory is behind: ${table} "${id}" is gone and nothing marked it`);
    }
    for (const [bodyId, set] of u.shells) {
      const before = this.sentShells.get(bodyId);
      if (before === undefined || recordDiffers([...set], before) !== null) throw new Error(`universe: the mirror of the directory is behind: the shell of "${bodyId}" changed and nothing marked it`);
    }
    if (recordDiffers([...u.wanderers], this.sentWanderers) !== null) throw new Error('universe: the mirror of the directory is behind: the rows on no shell changed and nothing marked it');
    if (u.rules !== this.sentRules) throw new Error('universe: the mirror of the directory is behind: the rules were replaced and nothing marked it');
  }
}

// --------------------------------------------------------------------------------------- the mirror

export interface MirrorOptions {
  /** The build's definitions and the bodies made of them: the same in every isolate of a build. */
  defs: DefLibrary;
  system: BodySystem;
  /** The directory's time source, as this isolate reads it (the same up-time and wall time: the schedule of a clock is closed form on it). */
  time: UniverseTimeSource;
  /** One blocking exchange: the reply is there when this returns. */
  send: (exchange: Exchange) => Reply;
  /** The endpoint's count of marks, read without a message (`DirectoryEndpoint.news`); absent: the mirror learns at its exchanges alone. */
  news?: () => number;
  /** `known` (default): what a status says is answered from it (stage 4). `asked`: every poll is a message (stage 3). */
  polls?: 'known' | 'asked';
  /**
   * The last batch the store has made durable, read without a message (a store makes a batch durable at a moment
   * of its own, which marks nothing in the directory: the writer's thread sets a cell of shared memory, this reads
   * it). Absent: `durableSeq` is the number of the mirror's last reply, which is behind by what the store made
   * durable since.
   */
  durable?: () => number;
}

/** THE HOST'S SIDE OF THE SEAM: a `DirectoryPort` kept by the directory's replies. */
export class MirrorPort implements DirectoryPort {
  readonly defs: DefLibrary;
  readonly system: BodySystem;
  private readonly time: UniverseTimeSource;
  private readonly send: (exchange: Exchange) => Reply;
  private readonly newsNow: (() => number) | null;
  private readonly durableNow: (() => number) | null;
  private readonly known: boolean;
  private readonly tables = { islands: new Map<string, IslandRec>(), vessels: new Map<string, VesselRec>(), clocks: new Map<string, ClockRec>(), pilots: new Map<string, PilotRec>() };
  private readonly shellSets = new Map<string, Set<string>>();
  private readonly wandering = new Set<string>();
  private rulesNow!: UniverseRules;
  private readonly liveId: string;
  private status: DirectoryStatus = { news: 0, effects: 0, timerUpMs: null, lastSweepWallMs: null, shellSeq: 0, decided: null, batchSeq: 0, unwritten: false, durableSeq: 0 };
  private readonly waiting = { length: 0 };
  private pads: Map<string, PadPoint> | null = null;
  private seq = 0;
  private journals = false;
  private writes: DirectoryPort['hostWrites'] = null;
  /** The host's rows of the batch it asked for, while they are being made (`flush`). */
  private carrying: DirectoryWrite[] | null = null;
  /** How many exchanges this mirror made, and how many of its port's members were answered without one, by name (a measure). */
  readonly count = { exchanges: 0, local: new Map<string, number>() };

  constructor(options: MirrorOptions) {
    this.defs = options.defs;
    this.system = options.system;
    this.time = options.time;
    this.send = options.send;
    this.newsNow = options.news ?? null;
    this.durableNow = options.durable ?? null;
    this.known = (options.polls ?? 'known') === 'known';
    this.liveId = this.ask('hello', []) as string;
  }

  // ---- the exchange

  private ask(call: string, args: unknown[], decided = false): unknown {
    this.count.exchanges++;
    const reply = this.send(decided ? { seq: ++this.seq, calls: [{ call, args }], decided: true } : { seq: ++this.seq, calls: [{ call, args }] });
    this.take(reply);
    return reply.answers[0];
  }

  private take(reply: Reply): void {
    const c = reply.changed;
    for (const [id, doc] of c.islands) this.put(this.tables.islands as Map<string, unknown>, id, doc, () => ({}));
    for (const [id, doc] of c.vessels) this.put(this.tables.vessels as Map<string, unknown>, id, doc, () => new VesselRec(id, 'ship', [], 0, '', 0, 0));
    for (const [id, doc] of c.clocks) this.put(this.tables.clocks as Map<string, unknown>, id, doc, () => ({}));
    for (const [id, doc] of c.pilots) this.put(this.tables.pilots as Map<string, unknown>, id, doc, () => ({}));
    for (const [bodyId, ids] of c.shells) {
      if (ids === null) {
        this.shellSets.delete(bodyId);
        continue;
      }
      let set = this.shellSets.get(bodyId);
      if (!set) this.shellSets.set(bodyId, (set = new Set()));
      patchSet(set, ids);
    }
    if (c.wanderers !== null) patchSet(this.wandering, c.wanderers);
    if (c.rules !== null) {
      this.rulesNow = c.rules;
      // (A pad's keep-out radius is the rules' where its site file states none.)
      this.pads = null;
    }
    this.status = reply.status;
    this.waiting.length = reply.status.effects;
  }

  private put(table: Map<string, unknown>, id: string, doc: RecordDoc | null, make: () => object): void {
    if (doc === null) {
      table.delete(id);
      return;
    }
    let rec = table.get(id);
    if (rec === undefined) table.set(id, (rec = make()));
    patchRecord(rec as RecordDoc, doc);
  }

  /** What another caller of the directory changed since this mirror's last reply is here before anything is read. */
  private fresh(): void {
    if (this.newsNow !== null && this.newsNow() !== this.status.news) this.ask('sync', []);
  }

  private answered(name: string): void {
    this.count.local.set(name, (this.count.local.get(name) ?? 0) + 1);
  }

  /** The directory's up-time and wall time, read off the time source this isolate was given (`MirrorOptions.time`: the same base as the directory's). */
  get up(): number {
    return this.time.upMs();
  }

  get wall(): number {
    return this.time.wallMs();
  }

  /**
   * THE NUMBER OF THE BATCH THAT HOLDS, OR WILL HOLD, EVERYTHING THIS HOST AND THE DIRECTORY HAVE DECIDED SO FAR
   * (`UniverseCore.writeSeq`, counted where the host stands): the last batch of the status, and one more while the
   * directory has something of its own that waits or this host has something it has not handed over. With ONE
   * host on a directory it is the directory's number at every exchange. With several it does not count what
   * ANOTHER host has not handed over: nothing of this host is in that batch.
   */
  get writeSeq(): number {
    this.fresh();
    return this.status.batchSeq + (this.status.unwritten || (this.writes?.unwritten() ?? false) ? 1 : 0);
  }

  /** The last batch the store has made durable: read off the cell this isolate was given (`MirrorOptions.durable`), else as the last reply stated it. */
  get durableSeq(): number {
    if (this.durableNow !== null) return this.durableNow();
    this.fresh();
    return this.status.durableSeq;
  }

  /**
   * WHAT THE STREAM OF THIS MIRROR'S HOST HANDS ON TO THE DIRECTORY'S SIDE (`StreamOptions.told`; not a member of
   * the port: the host does not say it, its stream does): an effect the host has carried out that the directory
   * decided for a session, with its place in the host's sequence. One exchange, which the host waits for: what
   * stands beside the directory words it there, of the directory's records as they are at that point
   * (`DirectoryEndpoint.listen`).
   */
  told(effect: Effect, at: number): void {
    this.ask('told', [effect, at]);
  }

  /** What the directory asks of the host over this mirror (`DirectoryEndpoint.attach`). `write` is answered `true` when the host's part of the batch is handed over: an endpoint that hears anything else takes its host for gone. */
  asked(q: HostAsk): unknown {
    if (q.ask === 'write') {
      this.writes?.write();
      return true;
    }
    return this.writes?.unwritten() ?? false;
  }

  // ---- the tables and fields

  get rules(): UniverseRules {
    this.fresh();
    return this.rulesNow;
  }

  get islands(): ReadonlyMap<string, IslandRec> {
    this.fresh();
    return this.tables.islands;
  }

  get vessels(): ReadonlyMap<string, VesselRec> {
    this.fresh();
    return this.tables.vessels;
  }

  get clocks(): ReadonlyMap<string, ClockRec> {
    this.fresh();
    return this.tables.clocks;
  }

  get pilots(): ReadonlyMap<string, PilotRec> {
    this.fresh();
    return this.tables.pilots;
  }

  get live(): ClockRec {
    this.fresh();
    return this.tables.clocks.get(this.liveId)!;
  }

  get shells(): ReadonlyMap<string, ReadonlySet<string>> {
    this.fresh();
    return this.shellSets;
  }

  get wanderers(): ReadonlySet<string> {
    this.fresh();
    return this.wandering;
  }

  get shellSeq(): number {
    this.fresh();
    return this.status.shellSeq;
  }

  get effects(): { readonly length: number } {
    this.fresh();
    return this.waiting;
  }

  get decided(): boolean {
    this.fresh();
    if (this.status.decided === null) this.ask('decided', [], true);
    return this.status.decided!;
  }

  get hostJournals(): boolean {
    return this.journals;
  }

  set hostJournals(journals: boolean) {
    this.journals = journals;
    this.attached();
  }

  get hostWrites(): DirectoryPort['hostWrites'] {
    return this.writes;
  }

  set hostWrites(writes: DirectoryPort['hostWrites']) {
    this.writes = writes;
    this.attached();
  }

  private attached(): void {
    this.ask('hostAttached', [this.journals, this.writes !== null, this.writes?.stateless ?? false]);
  }

  // ---- answered of the mirror's own records

  liveTick(): number {
    return scheduleTick(this.live, this.up);
  }

  tickOf(clock: PortClock): number {
    return committedTick(clock, this.up, this.rules);
  }

  ownersOf(rec: PortVessel): string[] {
    return ownersOfRow(rec);
  }

  pilotsAboard(vesselId: string, withHolding = false): PilotRec[] {
    return pilotsAboardOf(this.pilots.values(), vesselId, withHolding);
  }

  stateAt(rec: PortVessel, tick: number): { r: Vec3; v: Vec3; bodyId: string } | null {
    const known = stateOffChain(this.system, rec, tick);
    if (known !== undefined) return known;
    return this.ask('stateAt', [rec.id, tick]) as { r: Vec3; v: Vec3; bodyId: string } | null;
  }

  localState(rec: PortVessel, tick: number): { bodyId: string; r: Vec3; v: Vec3 } | null {
    if (rec.landed) return null;
    if (tick === rec.headTick) return { bodyId: rec.bodyId, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
    return this.ask('localState', [rec.id, tick]) as { bodyId: string; r: Vec3; v: Vec3 } | null;
  }

  padPoints(): ReadonlyMap<string, PadPoint> {
    this.fresh();
    return (this.pads ??= new Map(this.ask('padPoints', []) as [string, PadPoint][]));
  }

  // ---- the polls of a settle

  timersDue(): boolean {
    if (!this.known) return this.ask('timersDue', []) as boolean;
    this.fresh();
    this.answered('timersDue');
    const head = this.status.timerUpMs;
    return head !== null && head <= this.up;
  }

  run(): void {
    if (this.known && !this.timersDue()) return this.answered('run');
    this.ask('run', []);
  }

  drainEffects(): Effect[] {
    if (this.known) {
      this.fresh();
      if (this.status.effects === 0) {
        this.answered('drainEffects');
        return [];
      }
    }
    return this.ask('drainEffects', []) as Effect[];
  }

  sweepIfDue(): SweepReport | null {
    if (this.known) {
      this.fresh();
      const last = this.status.lastSweepWallMs;
      if (last !== null && !(this.wall - last >= this.rulesNow.expiry.sweepInterval * 1000)) {
        this.answered('sweepIfDue');
        return null;
      }
    }
    return this.ask('sweepIfDue', []) as SweepReport | null;
  }

  // ---- the batch

  write(w: DirectoryWrite): void {
    if (this.carrying !== null) this.carrying.push(w);
    else this.ask('write', [w]);
  }

  /**
   * A FLUSH THE HOST ASKS FOR CARRIES THE HOST'S ROWS: what the directory would ask of the host at the head of
   * this flush (`hostWrites.write`) is made here first and goes up in the one exchange, in the order it was
   * written; the directory then makes the batch without asking. The batch is the one a host in process makes.
   */
  flush(heartbeat?: boolean): number {
    if (!this.known || this.writes === null || this.carrying !== null) return this.ask('flush', [heartbeat, null]) as number;
    const rows: DirectoryWrite[] = (this.carrying = []);
    try {
      this.writes.write();
    } finally {
      this.carrying = null;
    }
    return this.ask('flush', [heartbeat, rows]) as number;
  }

  // ---- the executor

  plan(budget: StepBudget, factsOf: (islandId: string) => IslandFacts | null): IslandPlan[] {
    // (The directory asks the facts of every island it knows, by id: the host says them in that order, with the call.)
    const facts = new Map<string, IslandFacts>();
    for (const id of [...this.islands.keys()].sort()) {
      const f = factsOf(id);
      if (f) facts.set(id, f);
    }
    return this.ask('plan', [budget, facts]) as IslandPlan[];
  }

  // ---- one way, about a vessel

  addPassive(v: NewVessel, pacingClockId?: string | null): VesselRec {
    return this.tables.vessels.get(this.ask('addPassive', [v, pacingClockId]) as string)!;
  }

  remove(vesselId: string, reason: RemovalReason, now?: boolean): 'removed' | 'deferred' | 'none' {
    return this.ask('remove', [vesselId, reason, now]) as 'removed' | 'deferred' | 'none';
  }

  fateBegan(vesselId: string, tick: number): boolean {
    return this.ask('fateBegan', [vesselId, tick]) as boolean;
  }

  atHorizon(vesselId: string, tick: number): boolean {
    return this.ask('atHorizon', [vesselId, tick]) as boolean;
  }

  reportReduced(vesselId: string, tick: number, state: { bodyId: string; landed: boolean; r: Vec3; v: Vec3 }, coasting: boolean): boolean {
    return this.ask('reportReduced', [vesselId, tick, state, coasting]) as boolean;
  }

  beginReservation(islandId: string, vesselId: string): boolean {
    return this.ask('beginReservation', [islandId, vesselId]) as boolean;
  }

  noteInput(accountId: string, stampTick: number): void {
    this.ask('noteInput', [accountId, stampTick]);
  }

  effect(e: Effect): void {
    this.ask('effect', [e]);
  }

  // ---- the shared range

  padCleared(vesselId: string, tick: number): boolean {
    return this.ask('padCleared', [vesselId, tick]) as boolean;
  }

  padWarm(padKey: string): boolean {
    return this.ask('padWarm', [padKey]) as boolean;
  }

  rangeSafety(vesselId: string, altitude: number, impact: { latitude: number; longitude: number }): boolean {
    return this.ask('rangeSafety', [vesselId, altitude, impact]) as boolean;
  }

  recoverResting(): string[] {
    return this.ask('recoverResting', []) as string[];
  }

  // ---- what a host says of a record it read

  islandRec(id: string): PortIsland | undefined {
    return this.ask('islandRec', [id]) ? this.tables.islands.get(id) : undefined;
  }

  islandBody(islandId: string, bodyId: string): void {
    this.ask('islandBody', [islandId, bodyId]);
  }

  nextInputSeq(islandId: string): number | null {
    return this.ask('nextInputSeq', [islandId]) as number | null;
  }

  rowSettled(vesselId: string, tick: number, bodyId: string, landed: boolean, r: Vec3, v: Vec3, controllable: boolean): void {
    this.ask('rowSettled', [vesselId, tick, bodyId, landed, r, v, controllable]);
  }

  clockHeldText(clockId: string, text: string): boolean {
    return this.ask('clockHeldText', [clockId, text]) as boolean;
  }

  // ---- a holder's calls

  readonly holder: DirectoryPort['holder'] = {
    // (The reply to a report states whether anything waits for a batch: the host asks that next, `UniverseHost.batchDue`.)
    report: (islandId, epoch, tick, reports, thresholdWatch) => this.ask('holder.report', [islandId, epoch, tick, reports, thresholdWatch], true) as boolean,
    acceptInput: (islandId, epoch, stampTick, islandTick, budget) => this.ask('holder.acceptInput', [islandId, epoch, stampTick, islandTick, budget]) as InputAcceptance,
    reserve: (islandId, epoch, vesselId) => this.ask('holder.reserve', [islandId, epoch, vesselId]) as ClaimAnswer,
    commit: (islandId, epoch, vesselId, together) => this.ask('holder.commit', [islandId, epoch, vesselId, together ?? null]) as ClaimAnswer,
    admit: (islandId, vesselId, measured, epoch) => this.ask('holder.admit', [islandId, vesselId, measured, epoch]) as ClaimAnswer,
    release: (islandId, vesselId, epoch) => this.ask('holder.release', [islandId, vesselId, epoch]) as boolean,
    toReduced: (vesselId, measuredDebris, epoch) => this.ask('holder.toReduced', [vesselId, measuredDebris, epoch]) as boolean,
    absorb: (islandId, vesselId, epoch) => this.ask('holder.absorb', [islandId, vesselId, epoch]) as boolean,
    toPassive: (vesselId, epoch) => this.ask('holder.toPassive', [vesselId, epoch]) as boolean,
    decideMerge: (a, b, mergeTick, epochs) => this.ask('holder.decideMerge', [a, b, mergeTick, epochs]) as boolean,
    completeMerge: (a, b, epochs) => this.recordOf(this.tables.islands, this.ask('holder.completeMerge', [a, b, epochs]) as string | null),
    split: (islandId, vesselIds, epoch) => this.recordOf(this.tables.islands, this.ask('holder.split', [islandId, vesselIds, epoch]) as string | null),
    born: (islandId, v, epoch) => this.recordOf(this.tables.vessels, this.ask('holder.born', [islandId, v, epoch]) as string | null),
    docked: (islandId, baseId, otherId, tick, epoch) => this.recordOf(this.tables.vessels, this.ask('holder.docked', [islandId, baseId, otherId, tick, epoch]) as string | null),
    undocked: (islandId, assemblyVesselId, pieces, seats, tick, epoch) => (this.ask('holder.undocked', [islandId, assemblyVesselId, pieces, seats, tick, epoch]) as string[]).map((id) => this.tables.vessels.get(id)!),
    welded: (islandId, vesselId, intoVesselId, tick, epoch) => this.recordOf(this.tables.vessels, this.ask('holder.welded', [islandId, vesselId, intoVesselId, tick, epoch]) as string | null),
    fallBehind: (islandId, rate, why, epoch) => this.recordOf(this.tables.clocks, this.ask('holder.fallBehind', [islandId, rate, why, epoch]) as string | null),
    holdsAgain: (islandId, epoch) => void this.ask('holder.holdsAgain', [islandId, epoch]),
    restored: (islands) => this.ask('holder.restored', [islands]) as IslandRestored[],
  };

  private recordOf<V>(table: Map<string, V>, id: string | null): V | null {
    return id === null ? null : table.get(id) ?? null;
  }
}
