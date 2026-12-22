/**
 * THE SHARD HOST, the process's side (docs/ARCHITECTURE.md 16.1): it starts a worker isolate ON DEMAND, hands it
 * what it is told in batches (one per flush interval, `LINK_FLUSH_MS`), and passes on what the isolate says.
 * One isolate is what this builder's slice runs; the second isolate of stage 0, migration between isolates and
 * the recovery of a dead one are named in docs/handoff/server-persistence.md.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { StoredUniverse } from '@/core/contracts/universe';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import type { FromShard, ToShard } from '../link/messages';
import { portLink, type LinkEnd } from '../link/port';
import { ISLAND_KIND, ISOLATE_KIND } from './entry';
import { lobbyRules, type IslandIsolateInit, type IsolateInit } from './isolate';
import { DirectoryThread, splitMemory, type SplitMemory } from './split';
import { supplyOf, type TileOrigin } from './tiles';

/** What an isolate is started with, its tiles by where this process has them from (`./tiles.ts`). */
export type ShardInit = Omit<IsolateInit, 'kind' | 'tiles'> & { tiles: TileOrigin };

export interface ShardHostOptions {
  init: ShardInit;
  flushMs: number;
  /** The isolate's old-generation heap limit, MB (a worker isolate's budget is 200 MB plus what it holds of islands; 16.2). */
  heapLimitMb: number;
  onMessage: (message: FromShard) => void;
  /** The isolate ended (its exit code; an operator's fault command, an error). */
  onExit: (code: number) => void;
  /** The process's side of the link is timed (the main thread's time in the link's containers: `../meter.ts`). */
  timed?: (section: 'link.pack' | 'link.unpack', ms: number) => void;
}

export class ShardHost {
  private worker: Worker | null = null;
  private link: LinkEnd<FromShard, ToShard> | null = null;
  private queue: ToShard[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: ShardHostOptions) {}

  get running(): boolean {
    return this.worker !== null;
  }

  get stats(): LinkEnd<FromShard, ToShard>['stats'] | null {
    return this.link?.stats ?? null;
  }

  /** (The universe is in the isolate: when it ends, nothing is left to restore under.) */
  get restoring(): boolean {
    return false;
  }

  faultWorker(): boolean {
    return false;
  }

  start(): void {
    if (this.worker) return;
    // One bundle in the image and on the stack (`main.mjs`: a worker runs the same file); the sources under tsx otherwise.
    const self = fileURLToPath(import.meta.url);
    const bundled = !self.endsWith('.ts');
    const file = bundled ? self : path.join(path.dirname(self), 'entry.ts');
    const { tiles, transfer } = supplyOf(this.opts.init.tiles);
    const worker = new Worker(file, {
      workerData: { ...this.opts.init, tiles, kind: ISOLATE_KIND } satisfies IsolateInit,
      transferList: transfer,
      execArgv: bundled ? [] : ['--import', 'tsx'],
      resourceLimits: { maxOldGenerationSizeMb: this.opts.heapLimitMb },
    });
    this.worker = worker;
    const link = portLink<FromShard, ToShard>(worker, this.opts.timed);
    this.link = link;
    link.onBatch((messages) => {
      for (const m of messages) this.opts.onMessage(m);
    });
    worker.on('error', (e) => this.opts.onMessage({ t: 'fatal', error: e.message }));
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.link = null;
      this.opts.onExit(code);
    });
  }

  /** Something for the shard: it leaves with the next batch. `now`: the batch leaves at once (a start, a freeze). */
  send(message: ToShard, now = false): void {
    this.queue.push(message);
    if (now) this.flush();
    else if (this.timer === null) this.timer = setTimeout(() => this.flush(), this.opts.flushMs);
  }

  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.queue.length === 0 || !this.link) return;
    const batch = this.queue;
    this.queue = [];
    this.link.send(batch);
  }

  /** End the isolate without a word (the operator's fault command; the end of a drain). */
  async terminate(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.link = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    if (w) await w.terminate();
  }
}

/** What the process holds of its shard, whichever shape it has: one isolate with the universe in it (`ShardHost`), or the universe here and the islands in a worker (`SplitShardHost`). */
export interface ShardLike {
  readonly running: boolean;
  /** What the shape counts of its own traffic, for the operator's page. */
  readonly stats: Record<string, number> | null;
  /** Whether a worker that ended is being replaced under the living directory (never, where the universe is in the worker). */
  readonly restoring: boolean;
  /** The operator's terminate-worker command: true when a worker was ended that another will replace; false where that is not this shape's (a worker that ends is the whole universe's end). */
  faultWorker(): boolean;
  start(): void;
  send(message: ToShard, now?: boolean): void;
  flush(): void;
  terminate(): Promise<void>;
}

/** A pass without a worker is made at the control rate, ms; and how many of them may each hand the store a batch before the store is given up on as never whole. */
const ALONE_PASS_MS = (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
const ALONE_PASSES_TO_A_WHOLE_STORE = 30;

export interface SplitShardHostOptions {
  init: ShardInit;
  /** The worker isolate's old-generation heap limit, MB. */
  heapLimitMb: number;
  onMessage: (message: FromShard) => void;
  /** The worker isolate ended (its exit code). */
  onExit: (code: number) => void;
  /** The main thread's time answering the worker: the exchanges of its host's mirror and the calls of the door (`../meter.ts`). */
  timed?: (section: 'seam.exchange' | 'seam.door', ms: number) => void;
  /**
   * A WORKER THAT ENDS WHILE THE DIRECTORY LIVES IS REPLACED (15.4: "a worker dies, the directory survives"), when
   * this is given: the caller's writer, to make every batch it was handed durable (`flush`: the writer's word
   * `durable` is sent to this host as ever) and to read what the store holds (`read`, as at a restart). Absent:
   * a worker that ends is said by `onExit`, and its process decides.
   */
  store?: { flush: () => Promise<void>; read: () => Promise<StoredUniverse> };
  /** Told when a worker ended and another takes its islands over: the exit code, the islands the universe holds for the next host (and those it had closed since their last batch), the pilots aboard them, the sessions that stand. */
  onTakeover?: (what: { code: number; islands: string[]; closed: string[]; pilots: string[]; sessions: number }) => void;
}

/**
 * THE SHARD ON TWO THREADS, the process's side (the directory seam's stage 5; `./split.ts`): THE ONE `Universe` ON
 * THIS THREAD (`DirectoryThread`: the directory's half of the shard, the join of every session's stream, the
 * batches handed to the writer without a link) and its islands in ONE worker isolate (`IslandThread`), started on
 * demand. This thread drives the passes: it hands the worker what arrived, answers its calls, and sleeps to the
 * boundary the worker names (an idle universe to its earliest timer; an arrival wakes it).
 *
 * The definition library is loaded here as well (the universe reads it: the pads, the bodies, the rules); the
 * terrain authority is the worker's alone.
 */
export class SplitShardHost implements ShardLike {
  private worker: Worker | null = null;
  private thread: DirectoryThread | null = null;
  /** What was sent before the directory's thread stood (the library is read first). */
  private early: ToShard[] = [];
  private wake: (() => void) | null = null;
  /** A worker ended and another is taking its islands over: the passes stand until it has them. */
  private taking = false;
  private takeovers = 0;
  private memory: SplitMemory | null = null;
  private lobby: IslandIsolateInit['lobby'] | null = null;

  constructor(private readonly opts: SplitShardHostOptions) {}

  get running(): boolean {
    return this.worker !== null;
  }

  /** Whether a worker that ended is being replaced (its islands stand until the next one has them). */
  get restoring(): boolean {
    return this.taking;
  }

  get stats(): Record<string, number> | null {
    return this.thread ? { ...this.thread.count, acksForAGoneHost: this.thread.directory.counts.acksForAGoneHost, takeovers: this.takeovers } : null;
  }

  private fatal(e: unknown): void {
    this.opts.onMessage({ t: 'fatal', error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) });
  }

  /** A worker isolate that holds the islands, on a port of its own to this thread; its end is taken note of here. */
  private isolate(): { worker: Worker; port: MessagePort } {
    // One bundle in the image and on the stack (`main.mjs`: a worker runs the same file); the sources under tsx otherwise.
    const self = fileURLToPath(import.meta.url);
    const bundled = !self.endsWith('.ts');
    const file = bundled ? self : path.join(path.dirname(self), 'entry.ts');
    const { port1, port2 } = new MessageChannel();
    const { tiles, transfer } = supplyOf(this.opts.init.tiles);
    const worker = new Worker(file, {
      workerData: { ...this.opts.init, tiles, kind: ISLAND_KIND, port: port2, memory: this.memory!, lobby: this.lobby! } satisfies IslandIsolateInit,
      transferList: [port2, ...transfer],
      execArgv: bundled ? [] : ['--import', 'tsx'],
      resourceLimits: { maxOldGenerationSizeMb: this.opts.heapLimitMb },
    });
    this.worker = worker;
    worker.on('error', (e) => this.fatal(e));
    worker.on('exit', (code) => {
      // (Ended by `terminate`: this host let go of it first.)
      if (this.worker !== worker) return;
      this.worker = null;
      const thread = this.thread;
      // THE DIRECTORY LIVES: another worker takes the islands over, where the process gave this host the way to
      // read the store and the universe stands. Else the end of the worker is the process's to judge.
      if (thread && thread.directory.made && this.opts.store && !this.taking) {
        void this.takeOver(thread, code);
        return;
      }
      this.thread = null;
      thread?.fail(new Error(`the shard's isolate ended (exit code ${code})`));
      this.opts.onExit(code);
    });
    return { worker, port: port1 };
  }

  private log(event: string, fields?: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'info', event, role: this.opts.init.name, thread: 'isolate', ...fields })}\n`);
  }

  start(): void {
    if (this.worker) return;
    const init = this.opts.init;
    try {
      this.lobby = lobbyRules(init, (event, fields) => this.log(event, fields));
    } catch (e) {
      this.fatal(e);
      return;
    }
    const lobby = this.lobby;
    const memory = (this.memory = splitMemory());
    const { worker, port } = this.isolate();
    const t0 = performance.now();
    void (async () => {
      const defs = await loadDefs(fsDefSource(path.resolve(init.defsDir)));
      if (this.worker !== worker) return;
      const thread = new DirectoryThread({
        defs,
        settings: { ...lobby, epochTick: init.epochTick, shipsEveryS: init.shipsEveryS },
        now: () => performance.now(),
        wall: () => Date.now(),
        send: (messages) => {
          for (const m of messages) this.opts.onMessage(m);
        },
        log: (event, fields) => this.log(event, fields),
        port,
        memory,
        alive: () => this.worker === worker,
        onFatal: (error) => {
          // (Not while a worker that ended is being replaced: its end is not the shard's.)
          if (this.thread === thread && !this.taking) this.opts.onMessage({ t: 'fatal', error });
        },
        ...(this.opts.timed ? { timed: this.opts.timed } : {}),
      });
      this.thread = thread;
      thread.onWake = () => this.wake?.();
      thread.receive(this.early.splice(0));
      await thread.ready;
      this.opts.onMessage({ t: 'prepared', ms: performance.now() - t0 });
      await this.loop(thread);
    })().catch((e) => this.fatal(e));
  }

  /**
   * A WORKER ENDED AND THE DIRECTORY LIVES (15.4; the universe's rule for a host that is gone,
   * src/universe/hostGone.ts; `DirectoryThread.workerGone`). In this order:
   *   1. the pass that was under way ends with the worker; THE UNIVERSE IS TOLD (the islands fenced and held, their
   *      pilots on a clock of their own that stands), what the dead worker's core had said and the batches that
   *      were made leave, and ANOTHER WORKER IS STARTED at once (it loads its library and its ground meanwhile);
   *   2. THE STORE IS READ WHEN IT HOLDS EVERY BATCH THE DIRECTORY HANDED IT (the writer is flushed and its word
   *      taken in until the two numbers are one: a batch that is not durable yet holds rows of the dead host's
   *      journals), and until then and until the new worker stands THE SESSIONS ARE TOLD BY THE DIRECTORY ALONE,
   *      at the control rate (`passAlone`: a held pilot her clock, which stands);
   *   3. the new worker is told to take the islands over with the sessions that stand, and the passes go on.
   * The gateway's sockets are not touched. Nobody's island is run fast afterwards: a held island's pilots are
   * behind the clock they were on, by the outage, and are offered the rejoin.
   */
  private async takeOver(thread: DirectoryThread, code: number): Promise<void> {
    this.taking = true;
    try {
      const store = this.opts.store!;
      thread.fail(new Error(`the shard's isolate ended (exit code ${code})`));
      this.wake?.();
      const { gone, sessions } = thread.workerGone();
      this.opts.onTakeover?.({ code, islands: gone.held.map((g) => g.islandId), closed: gone.closed, pilots: gone.held.flatMap((g) => g.pilots), sessions });
      const { worker, port } = this.isolate();
      thread.replaceWorker(port, () => this.worker === worker);
      for (let n = 0; ; n++) {
        thread.passAlone();
        await store.flush();
        if (this.thread !== thread) return;
        if (thread.storeHoldsAll()) break;
        // (A pass alone hands the store a batch when something was decided; one that does so every time would never let the store be read.)
        if (n >= ALONE_PASSES_TO_A_WHOLE_STORE) throw new Error(`the store did not hold every batch of the directory after ${n} passes without a worker: the islands of the worker that ended are not restored`);
      }
      // (What waited for that batch is told before the store is read: the held pilots' clock.)
      thread.passAlone();
      const stored = await store.read();
      let stands = false;
      void thread.ready.then(
        () => (stands = true),
        () => (stands = true),
      );
      while (!stands && this.thread === thread) {
        await new Promise<void>((resolve) => setTimeout(resolve, ALONE_PASS_MS));
        if (!stands && this.thread === thread) thread.passAlone();
      }
      if (this.thread !== thread) return;
      // (A worker that ended before it stood: the takeover's own failure, said by `ready`.)
      await thread.ready;
      thread.takeOver(stored);
      this.takeovers++;
      this.taking = false;
      await this.loop(thread);
    } catch (e) {
      this.taking = false;
      if (this.thread === thread) this.fatal(e);
    }
  }

  /**
   * THE OPERATOR'S TERMINATE-WORKER COMMAND (28.7): the worker isolate is ended without a word, as a fault would
   * end it. True when a worker was there to end.
   */
  faultWorker(): boolean {
    const w = this.worker;
    if (!w || this.taking) return false;
    void w.terminate();
    return true;
  }

  /** The passes, one after another: the next at the boundary the pass before named, at once when it is behind, and when something arrives for a shard that sleeps on its timer. */
  private async loop(thread: DirectoryThread): Promise<void> {
    while (this.thread === thread && !this.taking) {
      let wait: number;
      try {
        wait = await thread.pass();
      } catch (e) {
        // (The worker is gone or its pass failed: `onFatal` and `onExit` have said so; a worker that is being replaced has another loop coming.)
        if (this.thread === thread && !this.taking) this.opts.onMessage({ t: 'fatal', error: e instanceof Error ? e.message : String(e) });
        return;
      }
      if (wait <= 0) {
        // (Behind its boundary: the next pass at once, after whatever arrived meanwhile is taken in.)
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = Number.isFinite(wait) ? setTimeout(done, wait) : null;
        const self = this;
        function done(): void {
          if (timer !== null) clearTimeout(timer);
          self.wake = null;
          resolve();
        }
        // Something arrived: an idle shard carries it out at once; a running one at its next boundary.
        this.wake = thread.idle || !Number.isFinite(wait) ? done : null;
      });
    }
  }

  /** Something for the shard: carried out by its next pass (`now` changes nothing here: there is no link to batch for). */
  send(message: ToShard): void {
    if (this.thread) this.thread.receive([message]);
    else this.early.push(message);
  }

  flush(): void {
    // (Nothing waits on a link: what was sent is in the directory's inbox already.)
  }

  /** End the isolate without a word (the end of a drain). */
  async terminate(): Promise<void> {
    const w = this.worker;
    const thread = this.thread;
    this.worker = null;
    this.thread = null;
    this.early = [];
    this.wake?.();
    // (A pass that is under way ends with it: nothing waits for a worker that is told to go.)
    thread?.fail(new Error('the shard was ended'));
    if (w) await w.terminate();
  }
}
