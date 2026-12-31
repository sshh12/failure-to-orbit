/**
 * A SHARD'S CORE IN PROCESS, ON CLOCKS THE TEST MOVES (server/shard/core.ts): up-time and the wall clock are two
 * numbers of the test (an outage is wall time in which no up-time passes), every batch of what the two sides say
 * goes through the link's container as between roles, and the store is the reference rules of the storage
 * contract (`applyBatch`). The ground is the flat stand-in unless a provider is given.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { ClientMessage, EnterQueuedMessage, EnteredMessage, ServerMessage } from '@/core/contracts/wire';
import { DEFAULT_CHECKPOINT_CADENCE, type CheckpointCadence, type StoredUniverse } from '@/core/contracts/universe';
import { decodeFrame, encodeFrame, HandleTableIn } from '@/net';
import { applyBatch, emptyStored } from '@/universe/stored';
import type { SessionInput } from '../../../server/db/store';
import type { FromShard, IslandLine, Seed, SeedAnswer, ToShard } from '../../../server/link/messages';
import { pack, unpack } from '../../../server/pack';
import type { Planner } from '../../../server/shard/agents';
import { ShardCore, type ShardSettings } from '../../../server/shard/core';
import { flatTerrain, loadLibrary } from '../session/fixtures';

export const RIG_EPOCH = 112_588_900_000;
export const RIG_WALL0 = 1_900_000_000_000;

export interface RigOptions {
  rules?: string;
  /** A rules document instead of a set of the library (a rehearsal's `RULES_FILE`). */
  rulesDoc?: UniverseRules;
  idleReleaseS?: number;
  /** With nobody connected for this long what will not come to rest is put to rest, s (`ShardSettings`; absent: never). */
  forcedRestS?: number;
  forcedRestAllS?: number;
  /** The universe slept until now, and its up-time went on to this (`ToShard` `start`). */
  upMs?: number;
  terrain?: TerrainProvider;
  /** Who makes the plans of goals (absent: the shard itself, within the pass). */
  plan?: Planner;
  cadence?: CheckpointCadence;
  /** The monotonic clock at the start, ms, and how far the wall clock is ahead of `RIG_WALL0 + now`, ms. */
  startAtMs?: number;
  wallSkewMs?: number;
  /** Another library than the shipped one (a deploy that changed a definition). */
  defs?: DefLibrary;
  /** The trailing lane's batch, ticks (`ShardSettings.trailingBatchTicks`; 30 unless given). */
  trailingBatchTicks?: number;
  storedInputs?: Map<string, SessionInput>;
  /** The islands whose journal another build wrote (`start`). */
  foreignTails?: string[];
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
  core: ShardCore;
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
  /** Work that takes the shard's thread `ms`: the test's clock goes on by it in the middle of a pass. */
  spend(ms: number): void;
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
   * THE SEAT A SESSION WAS GIVEN, whichever way it came (the universe's d793d042): a
   * launch on a pad is BOOKED before its seat - the session is told `enterQueued` at position 1 with 0 s while the ground
   * under the pad warms - and SEATED a pass or more later, by the directory's effect, as an `entered` in the session's
   * frames; a seat the shard answers in the call (a craft that stands there, a refusal, a launch on a directory that books nothing) is the
   * link's `entered`. The latest for `reqId` (any request when absent), a frame's before the link's; undefined: none yet.
   */
  seat(session: number, reqId?: number): Seated | undefined;
  /** What the session was told of its launch while it waited (`enterQueued` in its frames), the latest for `reqId`. */
  queued(session: number, reqId?: number): EnterQueuedMessage | undefined;
  /** A core made from what the store holds now, `outageS` of wall time later: the process died and came back (no up-time passed). */
  restart(outageS: number, o?: RigOptions): Promise<Rig>;
}

/** An answer to an `enter`. `vesselId`: a ship of one craft has its name. */
export interface Seated {
  reqId: number;
  result: (Extract<EnteredMessage['result'], { ok: true }> & { vesselId: string }) | Extract<EnteredMessage['result'], { ok: false }>;
}

const seated = ({ reqId, result }: Pick<EnteredMessage, 'reqId' | 'result'>): Seated => ({ reqId, result: result.ok ? { ...result, vesselId: result.craft! } : result });

/** `Rig.seat` over what a rig keeps (the link's words, each session's frames): exported for the rigs of their own that some cases keep. */
export function seatOf(said: readonly FromShard[], messages: ReadonlyMap<number, readonly ServerMessage[]>, session: number, reqId?: number): Seated | undefined {
  const list = messages.get(session) ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]!;
    if (m.type === 'entered' && (reqId === undefined || m.reqId === reqId)) return seated(m);
  }
  for (let i = said.length - 1; i >= 0; i--) {
    const m = said[i]!;
    if (m.t === 'entered' && m.session === session && (reqId === undefined || m.reqId === reqId)) return seated(m);
  }
  return undefined;
}

export async function makeRig(stored: StoredUniverse | null, o: RigOptions = {}): Promise<Rig> {
  const defs = o.defs ?? (await loadLibrary());
  const inputs = new Map(o.storedInputs ?? []);
  let now = o.startAtMs ?? 0;
  let skew = o.wallSkewMs ?? 0;
  const said: FromShard[] = [];
  const messages = new Map<number, ServerMessage[]>();
  const handles = new HandleTableIn();
  const store = stored ?? emptyStored();
  let asks = 0;
  /** The batches handed over whose commit has not come back (`Rig.commitMs`), in order. */
  const commits: { seq: number; atMs: number }[] = [];
  const logged: Record<string, unknown>[] = [];
  const settings: ShardSettings = { rulesName: o.rules ?? 'local', rulesDoc: o.rulesDoc ?? null, epochTick: RIG_EPOCH, cadence: o.cadence ?? DEFAULT_CHECKPOINT_CADENCE, idleHeartbeatS: 5, idleReleaseS: o.idleReleaseS ?? 600, readyAheadS: 60, forcedRestS: o.forcedRestS, forcedRestAllS: o.forcedRestAllS, trailingBatchTicks: o.trailingBatchTicks ?? 30, shipsEveryS: 10, padGroundMarginM: 600 };
  const log = (event: string, fields?: Record<string, unknown>): void => void logged.push({ event, ...fields });
  const send = (batch: FromShard[]): void => {
    for (const m of unpack(pack(batch)) as FromShard[]) {
      said.push(m);
      if (m.t === 'batch') {
        applyBatch(store, m.batch);
        for (const i of m.inputs ?? []) inputs.set(i.accountId, i);
        if (out.commitMs > 0 || commits.length > 0) commits.push({ seq: m.batch.seq, atMs: now + out.commitMs });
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
  const core = new ShardCore({ defs, terrain: o.terrain ?? flatTerrain(defs), settings, plan: o.plan, now: () => now, wall: () => RIG_WALL0 + now + skew, log, send });
  const answered = async <T>(id: number): Promise<T> => {
    await core.pass();
    const a = said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }> | undefined;
    if (!a) throw new Error('rig: the shard did not answer in the pass');
    return a.data as T;
  };
  const out: Rig = {
    core,
    logged,
    said,
    messages,
    stored: store,
    inputs,
    commitMs: 0,
    now: () => now,
    wall: () => RIG_WALL0 + now + skew,
    async run(seconds) {
      const until = now + seconds * 1000;
      while (now < until) {
        while (commits.length > 0 && commits[0]!.atMs <= now) core.receive([{ t: 'durable', seq: commits.shift()!.seq }]);
        await core.pass();
        now = now + 1000 / 30;
      }
    },
    async jump(seconds) {
      now = now + seconds * 1000;
      return core.pass();
    },
    spend(ms) {
      now += ms;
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
        if (m.type === 'enterQueued' && (reqId === undefined || m.reqId === reqId)) return m;
      }
      return undefined;
    },
    restart: (outageS, more = {}) => makeRig(store, { ...o, ...more, startAtMs: now, wallSkewMs: skew + outageS * 1000, storedInputs: inputs }),
  };
  out.tell({ t: 'start', stored, buildChanged: false, inputs: [...inputs.values()], ...(o.foreignTails ? { foreignTails: o.foreignTails } : {}), ...(o.upMs !== undefined ? { upMs: o.upMs } : {}) });
  await core.pass();
  return out;
}
