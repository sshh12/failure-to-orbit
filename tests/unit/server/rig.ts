/**
 * A SHARD'S CORE IN PROCESS, ON CLOCKS THE TEST MOVES (server/shard/core.ts): up-time and the wall clock are two
 * numbers of the test (an outage is wall time in which no up-time passes), every batch of what the two sides say
 * goes through the link's container as between roles, and the store is the reference rules of the storage
 * contract (`applyBatch`). The ground is the flat stand-in unless a provider is given.
 *
 * TWO SHAPES (`RigOptions.shape`, else the environment's `RIG_SHAPE`, else `one`):
 *   `one`     the core with the directory's half in this isolate, as a shard of one isolate is;
 *   `split`   THE DIRECTORY ON THE TEST'S THREAD AND THE CORE IN A WORKER THREAD (server/shard/split.ts), as the
 *             game process has them: the worker runs the sources under tsx on the rig's clock (shared memory).
 *             A rig that is handed a library, a ground or a migration registry of its own is made in one isolate
 *             in either shape (none of the three crosses a thread).
 * A suite that makes its rigs through `makeRig` is flown the other way round by `RIG_SHAPE=split`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { afterEach } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ClientMessage, ServerMessage, UniverseRules } from '@/core/contracts/net';
import type { MigrationRegistry } from '@/sim/vessel/migrations';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { DEFAULT_CHECKPOINT_CADENCE, type CheckpointCadence, type StoredUniverse } from '@/core/contracts/universe';
import { decodeFrame, encodeFrame, HandleTableIn } from '@/net';
import type { HostGone } from '@/universe/hostGone';
import { applyBatch, emptyStored } from '@/universe/stored';
import type { SessionInput } from '../../../server/db/store';
import type { FromShard, IslandLine, Seed, SeedAnswer, ToShard } from '../../../server/link/messages';
import { pack, unpack } from '../../../server/pack';
import { ShardCore, type ShardSettings } from '../../../server/shard/core';
import { DirectoryThread, splitMemory } from '../../../server/shard/split';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import type { SplitWorkerInit } from './splitWorker';

export const RIG_EPOCH = 112_588_900_000;
export const RIG_WALL0 = 1_900_000_000_000;

/** What a rig drives: the shard's core in this isolate, or the directory's thread of a shard on two (`DirectoryThread`). */
export type RigCore = Pick<ShardCore, 'receive' | 'pass' | 'idle' | 'resting' | 'time'>;

/** The worker threads of the rigs of the test that runs: ended when it is over. */
const workers: Worker[] = [];
afterEach(async () => {
  for (const w of workers.splice(0)) await w.terminate();
});

export interface RigOptions {
  /** Where the core stands: in this isolate (`one`) or in a worker thread (`split`). Default: the environment's `RIG_SHAPE`, else `one`. */
  shape?: 'one' | 'split';
  rules?: string;
  /** A rules document instead of a set of the library (a rehearsal's `RULES_FILE`). */
  rulesDoc?: UniverseRules;
  idleReleaseS?: number;
  terrain?: TerrainProvider;
  cadence?: CheckpointCadence;
  /** The monotonic clock at the start, ms, and how far the wall clock is ahead of `RIG_WALL0 + now`, ms. */
  startAtMs?: number;
  wallSkewMs?: number;
  /** Another library than the shipped one (a deploy that changed a definition), and the migration registry the decode sweep reads through. */
  defs?: DefLibrary;
  migrations?: MigrationRegistry;
  /** The trailing lane's batch, ticks (`ShardSettings.trailingBatchTicks`; 30 unless given). */
  trailingBatchTicks?: number;
  storedInputs?: Map<string, SessionInput>;
  /** The islands whose journal another build wrote (`start`). */
  foreignTails?: string[];
  /** THE COMPACT CONTACT OUTCOME (`ShardSettings.compactOutcomes`, a deployment's `COMPACT_OUTCOMES=on`): the shard's islands report state-form outcomes where they are exact. Off unless given, as every server has it. */
  compactOutcomes?: boolean;
}

export interface ShardState {
  documents: { asked: number; sweeps: number; swept: number };
  seeded: string[];
  passive: number;
  rows: { id: string; kind: string; status: string; clockId: string | null; islandId: string | null; pad: string | null; anchor: string | null; expiry: { atWallMs: number | null; rule: string; reasonText: string; protectedBy: string | null }; crafts: { craftId: string; ownerId: string | null; name: string; command: boolean }[] }[];
  upMs: number;
  liveTick: number;
  frozen: string | null;
  resting: boolean;
  nextDueUpMs: number | null;
  islands: IslandLine[];
  vessels: number;
  pilots: { accountId: string; connected: boolean; vesselId: string | null; clockId: string | null }[];
  sessions: number;
  writeSeq: number;
  durableSeq: number;
}

export interface Rig {
  core: RigCore;
  /** The shape the rig was made in. */
  shape: 'one' | 'split';
  /** In the split shape: what the directory's thread answered (exchanges of the mirror, calls of the door) and the passes it drove; null in one isolate. */
  seam: DirectoryThread['count'] | null;
  logged: Record<string, unknown>[];
  said: FromShard[];
  messages: Map<number, ServerMessage[]>;
  stored: StoredUniverse;
  inputs: Map<string, SessionInput>;
  /** How long a commit takes from now on, ms of the rig's clock (0 at first: a batch is durable when it is said). */
  commitMs: number;
  now(): number;
  wall(): number;
  /** Passes for `seconds` of the test's clock, a control tick at a time. */
  run(seconds: number): Promise<void>;
  /** Both clocks stand `seconds` later and one pass is made there (a process that slept on its one timer); resolves with what the pass asks to sleep, ms. */
  jump(seconds: number): Promise<number>;
  /** The wall clock alone stands `seconds` later (no pass). */
  skipWall(seconds: number): void;
  tell(...m: ToShard[]): void;
  client(session: number, ...m: ClientMessage[]): void;
  ask<T>(what: Extract<ToShard, { t: 'ask' }>['what'], more?: { soi?: string; since?: number | null }): Promise<T>;
  seed(...seeds: Seed[]): Promise<SeedAnswer>;
  islands(): Promise<IslandLine[]>;
  state(): Promise<ShardState>;
  liveTick(): Promise<number>;
  last<T extends FromShard['t']>(t: T): Extract<FromShard, { t: T }> | undefined;
  /**
   * THE SEAT A SESSION WAS GIVEN, whichever way it came (request universe-directory-45 way (a), the universe's d793d042): a
   * launch on a pad is BOOKED before its seat - the session is told `spawnQueued` at position 1 with 0 s while the ground
   * under the pad warms - and SEATED a pass or more later, by the directory's effect, as a `seatResult` in the session's
   * frames; a seat the shard answers in the call (an attach, a refusal, a launch on a directory that books nothing) is the
   * link's `seat`. The latest for `reqId` (any request when absent), a frame's before the link's; undefined: none yet.
   */
  seat(session: number, reqId?: number): Extract<FromShard, { t: 'seat' }> | undefined;
  /** What the session was told of its launch while it waited (`spawnQueued` in its frames), the latest for `reqId`. */
  queued(session: number, reqId?: number): Extract<ServerMessage, { type: 'spawnQueued' }> | undefined;
  /** A core made from what the store holds now, `outageS` of wall time later: the process died and came back (no up-time passed). */
  restart(outageS: number, o?: RigOptions): Promise<Rig>;
  /**
   * THE SPLIT SHAPE ONLY: THE WORKER THREAD IS ENDED UNDER ITS DIRECTORY (between two passes, or with a pass under
   * way), and another one takes its islands over from what the store holds, the directory, its clocks and its
   * sessions standing (`DirectoryThread.workerGone`, `passAlone`, `replaceWorker`, `takeOver`). Resolves when the
   * new worker's first pass is over, with what the universe answered when it was told its host was gone, how
   * many sessions stood and how many passes the directory made alone. `outageS`: the rig's clock stands that
   * much later when the new worker takes over (the directory's passes alone at the control rate meanwhile);
   * without it the clock is not moved.
   */
  kill(how?: { midPass?: boolean; outageS?: number }): Promise<{ gone: HostGone; sessions: number; alone: number }>;
}

/** `Rig.seat` over what a rig keeps (the link's words, each session's frames): exported for the rigs of their own that some cases keep. */
export function seatOf(said: readonly FromShard[], messages: ReadonlyMap<number, readonly ServerMessage[]>, session: number, reqId?: number): Extract<FromShard, { t: 'seat' }> | undefined {
  const list = messages.get(session) ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]!;
    if (m.type === 'seatResult' && (reqId === undefined || m.reqId === reqId)) return { t: 'seat', session, reqId: m.reqId, result: m.result };
  }
  for (let i = said.length - 1; i >= 0; i--) {
    const m = said[i]!;
    if (m.t === 'seat' && m.session === session && (reqId === undefined || m.reqId === reqId)) return m;
  }
  return undefined;
}

export async function makeRig(stored: StoredUniverse | null, o: RigOptions = {}): Promise<Rig> {
  const defs = o.defs ?? (await loadLibrary());
  const inputs = new Map(o.storedInputs ?? []);
  // (The rig's clock is one float of shared memory: a core in a worker reads the number the test moves.)
  const clock = new Float64Array(new SharedArrayBuffer(8));
  clock[0] = o.startAtMs ?? 0;
  let skew = o.wallSkewMs ?? 0;
  const said: FromShard[] = [];
  const messages = new Map<number, ServerMessage[]>();
  const handles = new HandleTableIn();
  const store = stored ?? emptyStored();
  let asks = 0;
  /** The batches handed over whose commit has not come back (`Rig.commitMs`), in order. */
  const commits: { seq: number; atMs: number }[] = [];
  const logged: Record<string, unknown>[] = [];
  const settings: ShardSettings = { rulesName: o.rules ?? 'local', rulesDoc: o.rulesDoc ?? null, epochTick: RIG_EPOCH, cadence: o.cadence ?? DEFAULT_CHECKPOINT_CADENCE, idleHeartbeatS: 5, idleReleaseS: o.idleReleaseS ?? 600, readyAheadS: 60, trailingBatchTicks: o.trailingBatchTicks ?? 30, shipsEveryS: 10, padGroundMarginM: 600, ...(o.compactOutcomes ? { compactOutcomes: true } : {}) };
  const wanted = o.shape ?? (process.env.RIG_SHAPE === 'split' ? 'split' : 'one');
  const shape = wanted === 'split' && !o.defs && !o.terrain && !o.migrations ? 'split' : 'one';
  const log = (event: string, fields?: Record<string, unknown>): void => void logged.push({ event, ...fields });
  const send = (batch: FromShard[]): void => {
    for (const m of unpack(pack(batch)) as FromShard[]) {
      said.push(m);
      if (m.t === 'batch') {
        applyBatch(store, m.batch);
        for (const i of m.inputs ?? []) inputs.set(i.accountId, i);
        if (out.commitMs > 0 || commits.length > 0) commits.push({ seq: m.batch.seq, atMs: clock[0]! + out.commitMs });
        else core.receive([{ t: 'durable', seq: m.batch.seq }]);
      } else if (m.t === 'server') {
        const decoded = decodeFrame(m.frame, { source: 'server', handles });
        if (!decoded.ok) throw new Error(`a server frame of the link does not decode: ${decoded.error.code}`);
        const list = messages.get(m.session) ?? [];
        list.push(...(decoded.messages as ServerMessage[]));
        messages.set(m.session, list);
      } else if (m.t === 'fatal') throw new Error(m.error);
    }
  };
  let core: RigCore;
  let seam: DirectoryThread['count'] | null = null;
  let kill: Rig['kill'] = () => Promise.reject(new Error('rig: only a core in a worker thread can be killed under its directory (the split shape)'));
  if (shape === 'split') {
    const memory = splitMemory();
    /** A worker thread with the shard's core, on a port of its own; `alive` says whether it still runs. */
    const isolate = (): { worker: Worker; port: MessageChannel['port1']; alive: () => boolean } => {
      const { port1, port2 } = new MessageChannel();
      let alive = true;
      const worker = new Worker(path.join(path.dirname(fileURLToPath(import.meta.url)), 'splitWorker.ts'), { execArgv: ['--import', 'tsx'], workerData: { kind: 'split-test-isolate', port: port2, memory, clock: clock.buffer as SharedArrayBuffer, settings } satisfies SplitWorkerInit, transferList: [port2] });
      workers.push(worker);
      worker.on('exit', () => {
        alive = false;
      });
      return { worker, port: port1, alive: () => alive };
    };
    let now = isolate();
    const thread = new DirectoryThread({
      defs,
      settings,
      now: () => clock[0]!,
      wall: () => RIG_WALL0 + clock[0]! + skew,
      send,
      log,
      port: now.port,
      memory,
      alive: now.alive,
      // (The pass that is under way rejects with it, and every pass after it.)
      onFatal: () => undefined,
    });
    now.worker.on('error', (e) => thread.fail(e));
    core = thread;
    seam = thread.count;
    kill = async (how = {}) => {
      // (With a pass under way: the thread ends somewhere inside it, wherever the two threads happen to stand.)
      const dying = how.midPass ? thread.pass() : null;
      await now.worker.terminate();
      thread.fail(new Error('the isolate was ended'));
      if (dying) await dying.catch(() => undefined);
      // THE DIRECTORY LIVES (the order of server/shard/host.ts, `takeOver`): the universe is told, what was said and
      // made leaves, another isolate is started; the sessions are told by the directory alone until the store
      // holds every batch it was handed (this rig's store has a batch when it is said: its word is in the inbox)
      // and once more for what waited for that; then the new isolate is told to take the islands over from the
      // store, with the sessions that stand.
      const { gone, sessions } = thread.workerGone();
      now = isolate();
      now.worker.on('error', (e) => thread.fail(e));
      thread.replaceWorker(now.port, now.alive);
      for (let n = 0; ; n++) {
        thread.passAlone();
        if (thread.storeHoldsAll()) break;
        if (n > 30) throw new Error('rig: the store never held every batch of the directory while its worker was gone');
      }
      thread.passAlone();
      if (how.outageS !== undefined) {
        // (An outage: the rig's clock stands that much later, a pass alone at every control tick of it.)
        for (const until = clock[0]! + how.outageS * 1000; clock[0]! < until; ) {
          clock[0] = clock[0]! + 1000 / 30;
          thread.passAlone();
        }
      }
      thread.takeOver(structuredClone(store));
      await thread.pass();
      return { gone, sessions, alone: thread.count.passesAlone };
    };
  } else {
    core = new ShardCore({ defs, terrain: o.terrain ?? flatTerrain(defs), settings, now: () => clock[0]!, wall: () => RIG_WALL0 + clock[0]! + skew, ...(o.migrations ? { migrations: o.migrations } : {}), log, send });
  }
  const answered = async <T>(id: number): Promise<T> => {
    await core.pass();
    const a = said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }> | undefined;
    if (!a) throw new Error('rig: the shard did not answer in the pass');
    return a.data as T;
  };
  const out: Rig = {
    core,
    shape,
    seam,
    logged,
    said,
    messages,
    stored: store,
    inputs,
    commitMs: 0,
    now: () => clock[0]!,
    wall: () => RIG_WALL0 + clock[0]! + skew,
    async run(seconds) {
      const until = clock[0]! + seconds * 1000;
      while (clock[0]! < until) {
        while (commits.length > 0 && commits[0]!.atMs <= clock[0]!) core.receive([{ t: 'durable', seq: commits.shift()!.seq }]);
        await core.pass();
        clock[0] = clock[0]! + 1000 / 30;
      }
    },
    async jump(seconds) {
      clock[0] = clock[0]! + seconds * 1000;
      return core.pass();
    },
    skipWall(seconds) {
      skew += seconds * 1000;
    },
    tell(...m) {
      core.receive(unpack(pack(m)) as ToShard[]);
    },
    client(session, ...m) {
      out.tell({ t: 'client', session, frame: encodeFrame(m) });
    },
    ask<T>(what: Extract<ToShard, { t: 'ask' }>['what'], more: { soi?: string; since?: number | null } = {}) {
      const id = ++asks;
      out.tell({ t: 'ask', id, what, ...more });
      return answered<T>(id);
    },
    seed(...seeds) {
      const id = ++asks;
      out.tell({ t: 'seed', id, seeds });
      return answered<SeedAnswer>(id);
    },
    islands: () => out.ask<IslandLine[]>('islands'),
    state: () => out.ask<ShardState>('state'),
    liveTick: async () => Math.ceil((await out.state()).liveTick),
    last(t) {
      for (let i = said.length - 1; i >= 0; i--) if (said[i]!.t === t) return said[i] as never;
      return undefined;
    },
    seat: (session, reqId) => seatOf(said, messages, session, reqId),
    queued(session, reqId) {
      const list = messages.get(session) ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i]!;
        if (m.type === 'spawnQueued' && (reqId === undefined || m.reqId === reqId)) return m;
      }
      return undefined;
    },
    restart: (outageS, more = {}) => makeRig(store, { ...o, ...more, startAtMs: clock[0]!, wallSkewMs: skew + outageS * 1000, storedInputs: inputs }),
    kill: (how) => kill(how),
  };
  out.tell({ t: 'start', stored, buildChanged: false, inputs: [...inputs.values()], ...(o.foreignTails ? { foreignTails: o.foreignTails } : {}) });
  await core.pass();
  return out;
}
