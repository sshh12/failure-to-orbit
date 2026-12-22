/**
 * THE SHARD ON TWO THREADS (the directory seam's stage 5: docs/handoff/universe-directory.md 0.000000000000000.A
 * and "FOR THE SERVER'S BUILDER"; docs/ARCHITECTURE.md 15.4, 16.1): THE ONE `Universe` ON THE PROCESS'S MAIN
 * THREAD, the shard's core with its host and its islands in a worker isolate.
 *
 *   `DirectoryThread`  stands where the `Universe` stands (the main thread): the directory's half of a shard
 *                      (`./directory.ts`, `DirectoryCore`), a `DirectoryEndpoint` of its universe, and the end
 *                      of the blocking exchange (`../link/exchange.ts`) that answers the worker. It is driven as
 *                      a `ShardCore` is (`receive`, `pass`, `idle`): what arrived is handed to the worker with
 *                      the pass, and the pass is over when the worker says so.
 *   `IslandThread`     stands in the worker: a `ShardCore` (`./core.ts`) whose port is a `MirrorPort` over the
 *                      exchange and whose door is `RemoteDoor`: every call of it is a call this isolate WAITS for.
 *
 * WHAT CROSSES, AND WHEN. Up, as calls the worker waits for: every exchange of the host's mirror (the contract's
 * items 1 to 3) and every call of the door (`DirectoryDoor`: what a session says to the directory, the island's
 * part of a session's pass for the join, the end of the pass). Down, as a call the directory waits for: what the
 * directory asks of the host at the head of a flush somebody else made (`HostAsk`). As notes: the pass and what
 * arrived for it; its end. On shared memory: the exchange's two counts, the endpoint's count of marks, up-time
 * and the wall clock (they stand for a pass), THE STORE'S DURABLE NUMBER (`MirrorOptions.durable`).
 *
 * K = 0: the main thread changes nothing of the directory but inside a call of the worker, the worker steps
 * nothing while it waits, and what arrives meanwhile (a socket's message, the writer's word) waits for the next
 * pass. So what the shard says is said in the order of one isolate, and to the byte: tests/unit/server/split.test.ts.
 */
import type { MessagePort } from 'node:worker_threads';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ClientMessage, InputSample } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { DirectoryWrite, StoredUniverse, UniverseTimeSource } from '@/core/contracts/universe';
import { decodeFrame, encodeFrame } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import type { HostGone } from '@/universe/hostGone';
import type { MigrationRegistry } from '@/sim/vessel/migrations';
import { DirectoryEndpoint, MirrorPort, type Exchange, type HostAsk, type Reply } from '@/universe/mirror';
import type { FromShard, ToShard } from '../link/messages';
import { handedOver, PeerGone, SharedTime, SyncDuplex } from '../link/exchange';
import { ShardCore, type ShardSettings } from './core';
import { DirectoryCore, type DirectoryDoor, type DirectorySettings, type InputRow } from './directory';

/** The memory the two threads share: made where the directory stands, handed to the worker at its start. */
export interface SplitMemory {
  /** The exchange's two counts. */
  cells: Int32Array;
  /** The endpoint's count of the directory's marks (`DirectoryEndpoint.news`): a mirror looks at it before every read. */
  news: Int32Array;
  /** Up-time and the wall clock, ms (`SharedTime`). */
  time: SharedArrayBuffer;
  /** THE STORE'S DURABLE NUMBER: the last batch the writer has made durable, set on the directory's thread when a pass carries the writer's word out. */
  durable: Float64Array;
}

export function splitMemory(): SplitMemory {
  return { cells: new Int32Array(new SharedArrayBuffer(8)), news: new Int32Array(new SharedArrayBuffer(4)), time: new SharedArrayBuffer(16), durable: new Float64Array(new SharedArrayBuffer(8)) };
}

/** What the core in the worker said or noted that waits for nothing: handed over, in order, at the head of its next call. */
type DoorNote = { k: 'say'; m: FromShard } | { k: 'row'; row: InputRow } | { k: 'ships'; session: number };

/** What the worker calls on the directory's thread and waits for. */
type UpCall = { t: 'x'; exchange: Exchange } | { t: 'door'; notes: DoorNote[]; method: string; args: unknown[] };
/** What the directory's thread calls on the worker and waits for. */
type DownCall = { t: 'ask'; q: HostAsk };
/** Notes down: a pass, with what arrived for it. `begun`: the pass's time was read where the directory stands before the pass was handed over (`DirectoryDoor.beginPass` is no call in it). */
type ToIsland = { t: 'pass'; id: number; messages: ToShard[]; begun: boolean };
/**
 * Notes up. `done`: the pass `id` is over; how long the shard may sleep, whether it is idle and rests, and whether
 * its core makes passes of a universe that stands (`ShardCore.running`). `flush`: THE PASS'S BATCHES LEAVE WITH
 * THIS NOTE (`DirectoryDoor.flushOut(false)` was no call): `notes` is what the core said up to there, `late` what
 * it said after (nothing: a pass says everything before its batches leave). `log`: a line of the isolate's log
 * (it arrives in the order it was written, before the end of its pass).
 */
type FromIsland = { t: 'ready' } | { t: 'done'; id: number; wait: number; idle: boolean; resting: boolean; running: boolean; flush: boolean; notes: DoorNote[]; late: DoorNote[] } | { t: 'wake' } | { t: 'log'; event: string; fields: Record<string, unknown> | null } | { t: 'fatal'; error: string };

/** How many lever samples one `input` message of a replayed frame holds at most (what a client's own resend holds: src/net/session/inputs.ts). */
const REPLAY_SAMPLES = 64;

/** The checkpoints an exchange carries are handed over, not copied (`./seam.ts`: their sender holds them nowhere else). */
function checkpointsOf(exchange: Exchange): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  const take = (w: unknown): void => {
    const write = w as DirectoryWrite | null;
    if (write && write.kind === 'checkpoint') handedOver(write.checkpoint.bytes, out);
  };
  for (const c of exchange.calls) {
    if (c.call === 'write') take(c.args[0]);
    else if (c.call === 'flush' && Array.isArray(c.args[1])) for (const w of c.args[1]) take(w);
  }
  return out;
}

// ------------------------------------------------------------------------------ the directory's thread

export interface DirectoryThreadOptions {
  defs: DefLibrary;
  settings: DirectorySettings;
  /** A monotonic clock, ms, and the wall clock, ms since the Unix epoch. */
  now: () => number;
  wall: () => number;
  /** One batch of what the shard says: handed over when the worker's pass is over (the worker does not wait for what a gateway does with it). */
  send: (messages: FromShard[]) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
  port: MessagePort;
  memory: SplitMemory;
  /** Whether the worker still lives (a terminated one answers no call). */
  alive: () => boolean;
  /** The worker cannot go on (an error of its pass, or it ended): told once. */
  onFatal: (error: string) => void;
  /** Told the milliseconds this thread spent answering the worker, by what was answered: an exchange of the host's mirror, a call of the door. */
  timed?: (section: 'seam.exchange' | 'seam.door', ms: number) => void;
  /** How long the directory waits for the worker's part of a batch before it takes it for gone, ms (default 2000). */
  askDeadlineMs?: number;
}

export class DirectoryThread {
  readonly directory: DirectoryCore;
  private endpoint: DirectoryEndpoint | null = null;
  private duplex: SyncDuplex;
  private alive: () => boolean;
  private readonly inbox: ToShard[] = [];
  /** What the store held, kept from the `start` message for the universe that is made of it here (the worker has its own copy for its host). */
  private stored: StoredUniverse | null = null;
  private outgoing: FromShard[][] = [];
  private nextId = 0;
  private waiting: { id: number; resolve: (done: Extract<FromIsland, { t: 'done' }>) => void; reject: (e: Error) => void } | null = null;
  private idleNow = false;
  private restingNow = false;
  /** The worker's core makes passes of a universe that stands, by its last word (`ShardCore.running`): such a pass begins here, with the pass's time, and the writer's word at the head of what arrived is taken here. */
  private runningNow = false;
  private gone: Error | null = null;
  private wake: (() => void) | null = null;
  private readyResolve!: () => void;
  private readyReject!: (e: Error) => void;
  /** Settles when the worker has its core. */
  ready: Promise<void>;
  /**
   * What this thread answered: exchanges of the mirror (`told`: those by which the worker's stream handed on an
   * effect the directory decided for a session, one each: `MirrorPort.told`), calls of the door, and the passes it drove.
   */
  readonly count = { exchanges: 0, told: 0, doorCalls: 0, passes: 0, lostWithAWorker: 0, replayed: 0, passesAlone: 0 };
  /** What was handed to the pass that is under way (`workerGone` says what becomes of it when the worker ends in that pass). */
  private handed: ToShard[] = [];
  /**
   * A WORKER IS GONE AND ITS ISLANDS WAIT FOR THE NEXT (from `workerGone` to `takeOver`): what the next worker is
   * told to restore, whether the universe stood frozen, and what of the dying pass is handed to it first. The
   * sessions are told by this thread alone meanwhile (`passAlone`).
   */
  private waitingForAHost: { islands: string[]; frozen: 'drain' | 'recovering' | null; again: ToShard[] } | null = null;
  /** The last batch that holds rows of the dead host's journals, when the host was found gone inside a flush (its part of that batch was never handed over: the batch was made without it). */
  private lostAfter: number | null = null;

  constructor(private readonly o: DirectoryThreadOptions) {
    const time = new SharedTime(o.memory.time);
    this.directory = new DirectoryCore({
      defs: o.defs,
      settings: o.settings,
      now: o.now,
      wall: o.wall,
      send: (messages) => void this.outgoing.push(messages),
      log: o.log,
      timeTold: (upMs, wallMs) => time.set(upMs, wallMs),
      durableTold: (seq) => void (o.memory.durable[0] = seq),
      outlivesHost: true,
    });
    this.alive = o.alive;
    this.ready = this.awaited();
    this.duplex = this.exchangeOn(o.port);
  }

  /** A promise for the worker's `ready` (a worker that ends before anybody awaits its start is no unhandled rejection: `onFatal` says it). */
  private awaited(): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    ready.catch(() => undefined);
    return ready;
  }

  /** This thread's end of the blocking exchange with a worker, on the port to it. */
  private exchangeOn(port: MessagePort): SyncDuplex {
    const o = this.o;
    return new SyncDuplex({
      port,
      cells: o.memory.cells,
      end: 0,
      alive: () => this.alive(),
      onCall: (body) => {
        const c = body as UpCall;
        if (!o.timed) return this.answer(c);
        const t0 = performance.now();
        try {
          return this.answer(c);
        } finally {
          o.timed(c.t === 'x' ? 'seam.exchange' : 'seam.door', performance.now() - t0);
        }
      },
      onNote: (body) => this.noted(body as FromIsland),
    });
  }

  /** The directory's up-time and wall time (they stand for the length of a pass). */
  get time(): UniverseTimeSource {
    return this.directory.time;
  }

  private answer(c: UpCall): unknown {
    if (c.t === 'x') {
      this.count.exchanges++;
      for (const call of c.exchange.calls) if (call.call === 'told') this.count.told++;
      if (!this.endpoint) throw new Error('split: a host\'s mirror spoke before the universe was made');
      return this.endpoint.handle(c.exchange);
    }
    this.count.doorCalls++;
    const dir = this.directory;
    for (const n of c.notes) this.take(n);
    if (c.method === 'begin') {
      // (What the store held is this thread's own copy: the worker's stays with its host.)
      dir.begin(this.stored, c.args[1] as Parameters<DirectoryDoor['begin']>[1]);
      this.stored = null;
      return undefined;
    }
    const method = (dir as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[c.method];
    if (typeof method !== 'function' || !Object.hasOwn(DOOR_CALLS, c.method)) throw new Error(`split: "${c.method}" is not a call of the directory's door`);
    const result = method.apply(dir, c.args);
    if (c.method === 'makeUniverse') this.listen();
    return result;
  }

  private take(n: DoorNote): void {
    if (n.k === 'say') this.directory.say(n.m);
    else if (n.k === 'row') this.directory.inputRow(n.row);
    else this.directory.shipsDue(n.session);
  }

  /** The universe stands: its endpoint for the worker's mirror, how the directory asks that host for its part of a batch, and where its stream's effects are worded. */
  private listen(): void {
    const endpoint = new DirectoryEndpoint(this.directory.u, { news: this.o.memory.news });
    // AN ISOLATE THAT ANSWERS NOTHING FOR `askDeadlineMs` IS TAKEN FOR GONE (15.4: the missing heartbeat): the batch
    // is made without its rows (what its islands had not written is what a restore re-runs) and nothing asks it again.
    endpoint.attach((q) => {
      const nothing = q.ask === 'unwritten' ? false : null;
      if (this.gone) return nothing;
      try {
        return this.duplex.call({ t: 'ask', q } satisfies DownCall, undefined, this.o.askDeadlineMs ?? 2000);
      } catch (e) {
        if (!(e instanceof PeerGone)) throw e;
        // (The batch being made is made without this host's part: the last that holds rows of its journals is the one before.)
        this.lostAfter ??= this.directory.u.batchState.batchSeq;
        this.fail(e);
        return nothing;
      }
    });
    endpoint.listen((effect, at) => this.directory.effect(effect, at));
    this.endpoint = endpoint;
  }

  private noted(m: FromIsland): void {
    if (m.t === 'ready') this.readyResolve();
    else if (m.t === 'wake') this.wake?.();
    else if (m.t === 'log') this.o.log(m.event, m.fields ?? undefined);
    else if (m.t === 'fatal') this.fail(new Error(`split: the shard's isolate failed: ${m.error}`));
    else {
      const w = this.waiting;
      if (!w || w.id !== m.id) return;
      this.waiting = null;
      w.resolve(m);
    }
  }

  /** The worker is gone (it failed, it was terminated, it ended): nothing waits for it any more, and the directory does not ask it. */
  fail(e: Error): void {
    if (this.gone) return;
    this.gone = e;
    this.readyReject(e);
    this.waiting?.reject(e);
    this.waiting = null;
    this.duplex.close();
    this.o.onFatal(e.message);
  }

  /**
   * THE WORKER IS GONE AND THE DIRECTORY LIVES (after `fail`; 15.4; the universe's rule, src/universe/hostGone.ts).
   * THE UNIVERSE IS TOLD, ONCE, THROUGH THE DEAD ISOLATE'S ENDPOINT (`DirectoryEndpoint.hostGone`: the islands its
   * host held are FENCED, a new epoch, and HELD for the host that restores them; their pilots are on a clock of
   * their own that stands; what the dead host wrote since its last batch is in no batch), the directory's half
   * tells the sessions from here by itself (`DirectoryCore.hostGone`, `passAlone`), what the dead core had said
   * and the batches that were made leave now, and nothing is asked of the dead worker again. Returns what the
   * universe answered and how many sessions stand.
   *
   * WHAT WAS HANDED TO THE PASS THE WORKER ENDED IN. How far it was carried out nobody knows, so what may be said
   * twice goes to the next worker again, ahead of what arrived since: a question (its answer is a reading), a
   * socket that was lost (the directory's half forgets a session once), a freeze and its thaw, an `open` whose
   * session the directory does not hold yet (its `opened` was not said). AND EVERY LEVER SAMPLE OF
   * A CLIENT'S FRAME THAT NOBODY ANSWERED AND THAT IS NOT IN THE ISLAND THAT COMES BACK IS FLOWN AGAIN
   * (`DirectoryCore.replays`): the frame is this thread's own copy of what the gateway's input buffer holds, its
   * samples go to the next worker in a frame of their own, first, and the host that restored the island takes
   * each at its stamp or refuses it, so that its client is told `ack` or `drop`: AN UNACKNOWLEDGED SAMPLE IS
   * EITHER APPLIED OR TOLD DROPPED. The rest is lost with the worker and counted (`lostWithAWorker`): whatever
   * else a client's frame held (a spawn, an attach, a command, a time request: its answer never comes), a seed,
   * a migration, a replica that was let go (every island is sent whole next anyway).
   */
  workerGone(): { gone: HostGone; sessions: number } {
    if (!this.gone) throw new Error('split: the worker is named gone while it is taken to live');
    const endpoint = this.endpoint;
    if (!endpoint) throw new Error('split: a worker is named gone before the universe was made: there is no island to restore');
    const lostAfter = this.lostAfter ?? this.directory.u.batchState.batchSeq;
    this.lostAfter = null;
    const gone = endpoint.hostGone();
    this.endpoint = null;
    // (The writer's word that was handed to the dying pass is taken here: it is true whether or not the dead core had carried it out.)
    const handed = this.handed.splice(0);
    for (const m of handed) if (m.t === 'durable') this.directory.durable(m.seq);
    const told = this.directory.hostGone(gone, lostAfter);
    for (const batch of this.outgoing.splice(0)) this.o.send(batch);
    const again: ToShard[] = [];
    for (const m of handed) {
      if (m.t === 'durable') continue;
      if (m.t === 'ask' || m.t === 'lost' || m.t === 'freeze' || m.t === 'thaw' || (m.t === 'open' && !this.directory.hasSeat(m.session))) again.push(m);
      else if (m.t === 'client') {
        const samples: InputSample[] = [];
        for (const c of decodeFrame(m.frame, { source: 'client' }).messages as ClientMessage[]) {
          if (c.type !== 'input') this.count.lostWithAWorker++;
          else for (const s of c.samples) if (this.directory.replays(m.session, s.seq)) samples.push(s);
        }
        for (let i = 0; i < samples.length; i += REPLAY_SAMPLES) again.push({ t: 'client', session: m.session, frame: encodeFrame([{ type: 'input', samples: samples.slice(i, i + REPLAY_SAMPLES) }]) });
        this.count.replayed += samples.length;
      } else if (m.t !== 'start' && m.t !== 'takeover') this.count.lostWithAWorker++;
    }
    this.waitingForAHost = { islands: told.islands, frozen: told.frozen, again };
    return { gone, sessions: this.directory.standing().length };
  }

  /**
   * A PASS WITH NO WORKER (between `workerGone` and `takeOver`): the writer's word is taken wherever it waits
   * among what arrived (everything else waits for the next worker, in order), and every session is told what the
   * directory decided for it (`DirectoryCore.passAlone`): a pilot of a held island her clock, which stands.
   */
  passAlone(): void {
    if (!this.waitingForAHost) throw new Error('split: a pass without a worker is made only while a dead worker\'s islands wait for the next');
    this.count.passesAlone++;
    this.takeDurable();
    this.directory.passAlone();
    for (const batch of this.outgoing.splice(0)) this.o.send(batch);
  }

  /**
   * WHETHER THE STORE HOLDS EVERY BATCH THE DIRECTORY HANDED IT (with the writer's word taken in first): the store
   * is read for the islands' restore only then (a batch that is not durable yet holds rows of the dead host's
   * journals: restored from an older state, the next host would write rows whose numbers the store then holds twice).
   */
  storeHoldsAll(): boolean {
    this.takeDurable();
    return this.directory.storeHoldsAll;
  }

  private takeDurable(): void {
    for (let i = 0; i < this.inbox.length; ) {
      const m = this.inbox[i]!;
      if (m.t !== 'durable') i++;
      else {
        this.directory.durable(m.seq);
        this.inbox.splice(i, 1);
      }
    }
  }

  /**
   * ANOTHER WORKER STANDS IN THE DEAD ONE'S PLACE: this thread's end of a new exchange on the port to it (the
   * same shared memory: the times, the durable number, the count of marks) and A NEW ENDPOINT OF THE UNIVERSE for
   * its host's mirror (the dead isolate's endpoint is gone with it: what a second copy of that host still says
   * there is refused). It is told nothing yet: `takeOver` hands it the islands.
   */
  replaceWorker(port: MessagePort, alive: () => boolean): void {
    if (!this.gone || !this.waitingForAHost) throw new Error('split: a worker is replaced that was not named gone');
    this.alive = alive;
    this.gone = null;
    this.waiting = null;
    this.idleNow = false;
    this.restingNow = false;
    this.runningNow = false;
    this.ready = this.awaited();
    this.duplex = this.exchangeOn(port);
    this.listen();
  }

  /**
   * THE NEXT WORKER IS TOLD TO TAKE THE ISLANDS OVER FROM WHAT THE STORE HOLDS (`stored`: read when the store held
   * every batch the directory had handed it, `storeHoldsAll`): the islands the universe holds for it and the
   * ones it had closed since their last batch, the sessions that stand, and whether the universe stood frozen;
   * then what of the dying pass goes to it again, then what arrived since. What the directory's half holds for
   * the sessions is placed before everything the new host's stream says (`DirectoryCore.hostRestored`). The
   * passes go on from here.
   */
  takeOver(stored: StoredUniverse): void {
    const w = this.waitingForAHost;
    if (!w || this.gone) throw new Error('split: the islands are handed to a worker that does not stand in a dead one\'s place');
    this.waitingForAHost = null;
    this.directory.hostRestored(stored.seq);
    this.inbox.unshift({ t: 'takeover', stored, islands: w.islands, sessions: this.directory.standing(), frozen: w.frozen }, ...w.again);
    this.wake?.();
  }

  /** Something arrived: it is carried out by the next pass. */
  receive(messages: readonly ToShard[]): void {
    for (const m of messages) {
      if (m.t === 'start') this.stored = m.stored;
      this.inbox.push(m);
    }
    this.wake?.();
  }

  set onWake(fn: (() => void) | null) {
    this.wake = fn;
  }

  /** Whether nothing flies and nobody is connected, by the worker's last word, and nothing waits here. */
  get idle(): boolean {
    return this.idleNow && this.inbox.length === 0;
  }

  get resting(): boolean {
    return this.restingNow;
  }

  /**
   * One pass: what arrived is handed to the worker, which carries it out, steps its islands and tells its
   * sessions, calling here as it goes; resolves with how long the shard may sleep, ms, when the worker says the
   * pass is over. What the shard said in it is handed on then.
   *
   * WHAT OF A PASS IS DONE HERE WITHOUT A CALL OF THE WORKER (each where a core in one isolate does it, and with
   * the same effect: nothing else of the directory moves between): THE PASS'S TIME is read before the pass is
   * handed over; THE WRITER'S WORD AT THE HEAD of what arrived (`durable`: it is the first thing a pass carries
   * out) is taken before that; THE PASS'S BATCHES LEAVE when the worker notes its end, with what its core said
   * up to there.
   */
  async pass(): Promise<number> {
    await this.ready;
    if (this.gone) throw this.gone;
    if (this.waitingForAHost) throw new Error('split: a pass was asked of a worker that has not been handed the dead one\'s islands (`takeOver`)');
    if (this.waiting) throw new Error('split: a pass was asked while one is under way');
    const id = ++this.nextId;
    this.count.passes++;
    const begun = this.runningNow;
    if (begun) {
      const t0 = this.o.timed ? performance.now() : 0;
      while (this.inbox[0]?.t === 'durable') this.directory.durable((this.inbox.shift() as Extract<ToShard, { t: 'durable' }>).seq);
      this.directory.beginPass();
      // (The door's work, done here: counted where the door's calls are.)
      this.o.timed?.('seam.door', performance.now() - t0);
    }
    const done = await new Promise<Extract<FromIsland, { t: 'done' }>>((resolve, reject) => {
      this.waiting = { id, resolve, reject };
      this.handed = this.inbox.splice(0);
      this.duplex.post({ t: 'pass', id, messages: this.handed, begun } satisfies ToIsland);
    });
    this.handed = [];
    {
      const t0 = this.o.timed ? performance.now() : 0;
      for (const n of done.notes) this.take(n);
      if (done.flush) this.directory.flushOut(false);
      this.o.timed?.('seam.door', performance.now() - t0);
    }
    // (Everything a pass says is said before its batches leave: nothing may be left over.)
    if (done.late.length > 0) throw new Error(`split: the shard's isolate said ${done.late.length} thing(s) after the end of its pass`);
    this.idleNow = done.idle;
    this.restingNow = done.resting;
    this.runningNow = done.running;
    for (const batch of this.outgoing.splice(0)) this.o.send(batch);
    // (What arrived here while the worker was in its pass is not in the worker's count of what waits: a shard that
    // would sleep to its timer, or for ever, carries it out at once, as a core does that finds its inbox filled.)
    if (this.inbox.length > 0 && (done.idle || !Number.isFinite(done.wait))) return 0;
    return done.wait;
  }

  close(): void {
    this.duplex.close();
  }
}

/**
 * The calls of the door a worker makes by name: every member of `DirectoryDoor` but the three that wait for
 * nothing and `begin`, which is answered apart (the compiler holds the list to the interface, both ways).
 */
const DOOR_CALLS: Record<Exclude<keyof DirectoryDoor, 'say' | 'inputRow' | 'shipsDue' | 'begin'>, true> = {
  makeUniverse: true,
  streamRenewed: true,
  restarted: true,
  liveClock: true,
  beginPass: true,
  stopTime: true,
  goTime: true,
  connect: true,
  opened: true,
  lost: true,
  spawn: true,
  cancelSpawn: true,
  attach: true,
  leave: true,
  abandon: true,
  timeRequest: true,
  timeResult: true,
  setTarget: true,
  quick: true,
  flownTo: true,
  subscribe: true,
  names: true,
  craftId: true,
  setState: true,
  durable: true,
  batchCount: true,
  flushOut: true,
  nextDueUpMs: true,
  tellAll: true,
  tellShips: true,
  census: true,
  document: true,
  state: true,
};

// ------------------------------------------------------------------------------------- the worker

export interface IslandThreadOptions {
  defs: DefLibrary;
  terrain: TerrainProvider;
  settings: ShardSettings;
  port: MessagePort;
  memory: SplitMemory;
  /** A monotonic clock of this isolate, ms (what its passes are measured on). */
  now: () => number;
  migrations?: MigrationRegistry;
}

/** What a pass of a core in a worker is told and leaves behind beside its calls: whether its time was read where the directory stands, and what its core had said when its batches were to leave (null: they left by a call, or the pass made none leave). */
interface PassState {
  begun: boolean;
  flushed: DoorNote[] | null;
}

/**
 * The door as a core in a worker has it: `say`, `inputRow` and `shipsDue` are kept and handed over at the head of
 * the next call; every other call is one this isolate waits for, BUT TWO THAT A PASS MAKES EVERY TIME AND THAT
 * NEED NO ANSWER OF THEIR OWN: `beginPass` in a pass whose time the directory's thread read before it handed the
 * pass over, and `flushOut(false)`, the end of a pass: the batches leave when the pass's end is noted, with what
 * the core said up to here (`pass.flushed`). A flush that an advance asked for (`flushOut(true)`) is a call: its
 * answer says whether a batch was marked.
 */
function remoteDoor(call: (notes: DoorNote[], method: string, args: unknown[]) => unknown, pass: PassState): { door: DirectoryDoor; take: () => DoorNote[] } {
  let pending: DoorNote[] = [];
  const take = (): DoorNote[] => {
    const notes = pending;
    pending = [];
    return notes;
  };
  const kept: Pick<DirectoryDoor, 'say' | 'inputRow' | 'shipsDue' | 'beginPass' | 'flushOut'> = {
    say: (m) => void pending.push({ k: 'say', m }),
    inputRow: (row) => void pending.push({ k: 'row', row }),
    shipsDue: (session) => void pending.push({ k: 'ships', session }),
    beginPass: () => {
      if (pass.begun) pass.begun = false;
      else call(take(), 'beginPass', []);
    },
    flushOut: (now) => {
      // (A pass ends once: what it said after its batches were to leave would leave behind them.)
      if (pass.flushed !== null) throw new Error('split: a pass of the shard\'s core let its batches leave twice');
      if (now) return call(take(), 'flushOut', [true]) as boolean;
      pass.flushed = take();
      return false;
    },
  };
  const door = new Proxy(kept as DirectoryDoor, {
    get(target, name) {
      if (typeof name !== 'string') return undefined;
      const own = (target as unknown as Record<string, unknown>)[name];
      if (own !== undefined) return own;
      // (What the store held is not sent back up: the directory's thread kept its own copy of the `start` message.)
      if (name === 'begin') return (_stored: unknown, inputs: unknown) => call(take(), name, [null, inputs]);
      return (...args: unknown[]) => call(take(), name, args);
    },
  });
  return { door, take };
}

export class IslandThread {
  readonly core: ShardCore;
  private readonly duplex: SyncDuplex;
  private mirror: MirrorPort | null = null;
  private readonly inbox: ToIsland[] = [];
  private running = false;
  private inPass = false;
  /** What the core said that waits for nothing and has not been handed over yet (`remoteDoor`). */
  private readonly takeNotes: () => DoorNote[];
  /** The pass under way, as the door sees it (`remoteDoor`). */
  private readonly passState: PassState = { begun: false, flushed: null };

  constructor(o: IslandThreadOptions) {
    const time = new SharedTime(o.memory.time);
    this.duplex = new SyncDuplex({
      port: o.port,
      cells: o.memory.cells,
      end: 1,
      onCall: (body) => {
        const c = body as DownCall;
        if (c.t === 'ask') return this.mirror ? this.mirror.asked(c.q) : c.q.ask === 'unwritten' ? false : null;
        throw new Error(`split: "${(c as { t: string }).t}" is not a call of the directory`);
      },
      // (A note may be handed over at the end of a call this isolate is in the middle of: it is only taken note
      // of here, and carried out from the isolate's loop.)
      onNote: (body) => {
        this.inbox.push(body as ToIsland);
        setImmediate(() => void this.run());
      },
    });
    const remote = remoteDoor((notes, method, args) => this.duplex.call({ t: 'door', notes, method, args } satisfies UpCall), this.passState);
    this.takeNotes = remote.take;
    this.core = new ShardCore({
      defs: o.defs,
      terrain: o.terrain,
      settings: o.settings,
      now: o.now,
      // (The wall clock and what is said are the directory's thread's: this core reads the shared time and says through its door.)
      wall: () => time.wallMs(),
      send: () => {
        throw new Error('split: a core in a worker says nothing itself');
      },
      // (The isolate's log is written where the process's is: a line travels as a note, in the order it was written.)
      log: (event, fields) => this.duplex.post({ t: 'log', event, fields: fields ?? null } satisfies FromIsland),
      ...(o.migrations ? { migrations: o.migrations } : {}),
      directory: {
        door: remote.door,
        port: () => {
          this.mirror = new MirrorPort({
            defs: o.defs,
            system: createBodySystem(o.defs),
            time,
            send: (exchange) => this.duplex.call({ t: 'x', exchange } satisfies UpCall, checkpointsOf(exchange)) as Reply,
            news: () => Atomics.load(o.memory.news, 0),
            durable: () => o.memory.durable[0]!,
          });
          return this.mirror;
        },
        told: (effect, at) => this.mirror!.told(effect, at),
        time,
      },
    });
    // (Ground that came in between two passes wakes an idle shard: the directory's thread drives the passes.)
    this.core.onWake = () => {
      if (!this.inPass) this.duplex.post({ t: 'wake' } satisfies FromIsland);
    };
    this.duplex.post({ t: 'ready' } satisfies FromIsland);
  }

  /** The passes that were told are made in the order they arrived, one at a time (a pass awaits ground that is on its way). */
  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let m = this.inbox.shift(); m; m = this.inbox.shift()) {
        this.inPass = true;
        this.passState.begun = m.begun;
        this.passState.flushed = null;
        this.core.receive(m.messages);
        const wait = await this.core.pass();
        this.inPass = false;
        const flushed = this.passState.flushed;
        this.duplex.post({ t: 'done', id: m.id, wait, idle: this.core.idle, resting: this.core.resting, running: this.core.running, flush: flushed !== null, notes: flushed ?? [], late: this.takeNotes() } satisfies FromIsland);
      }
    } catch (e) {
      this.duplex.post({ t: 'fatal', error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) } satisfies FromIsland);
    } finally {
      this.running = false;
      this.inPass = false;
    }
  }
}
