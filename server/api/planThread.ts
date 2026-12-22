/**
 * THE PLANNING ENDPOINT'S THREAD (`POST /api/plan`): the cache of `./plan.ts` in a worker
 * thread of its own, one request at a time. WHY A THREAD: a plan is the client's worker's work. Most are under a
 * millisecond (a craft in low orbit: 0.3 ms), but one request may ask for 4,096 samples, 64 patches or a month of
 * launch windows, and a computation of tens of milliseconds on the process's main thread is a gateway that pumps
 * no frame and a writer that starts no batch for that long (tests/unit/server/plan.test.ts measures the kinds).
 *
 * THE PROGRAM IS ONE BUNDLE, so the thread runs the same file as the process (as a shard's isolate does):
 * `../shard/entry.ts`, which the role manifest loads in every thread, loads this module in a thread that was
 * started as the planning thread (`workerData.kind`), and the last line of this file runs it there. (The first
 * stack run of the endpoint, 2026-12-03 18:33Z, answered 503: this module stood behind the game role's lazy
 * import, which a worker thread never makes, and the thread ended with nothing to do.) Under the sources a
 * worker runs this file itself. It loads the definition library, like an isolate, and keeps the body system
 * and the cache for as long as it lives.
 *
 * THE MAIN THREAD'S SIDE (`PlanThread`): started with the first request; requests are answered in the order
 * asked; a thread that ends (an error, the heap limit) answers what waits with 503 and the next request starts
 * a new one, with an empty cache. What waits is bounded (`MAX_WAITING`): beyond it a request is answered 503 at
 * once, and a client plans in its own worker (the client's chooser treats 5xx as a link that is down).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { PLAN_THREAD_KIND } from '../shard/entry';
import { createPlanCache, type PlanCacheStats } from './plan';

/** Requests that may wait for the thread at once (each at most 64 kB of text: the route's bound). */
const MAX_WAITING = 64;

interface PlanThreadInit {
  kind: string;
  defsDir: string;
  /** Answers the cache keeps. */
  capacity: number;
}
type ToThread = { id: number; body: string; scope: string };
type FromThread = { t: 'ready'; loadMs: number } | { t: 'answer'; id: number; status: number; body: string; ms: number; stats: PlanCacheStats } | { t: 'fatal'; error: string };

export interface PlanAnswer {
  status: number;
  body: string;
}

export interface PlanThreadStats {
  /** Threads started (1 unless one ended), requests asked, answered by the thread, and answered 503 here (the thread ended under them, or too many waited). */
  started: number;
  requests: number;
  answered: number;
  unavailable: number;
  /** Requests the thread had not answered within the bound (`requestTimeoutMs`): each ended the thread (review 2, finding 13). */
  timedOut: number;
  /** What the thread's start took: the definition library read and the body system made, ms (the last start). */
  loadMs: number;
  /** The thread's own time per request, ms: the longest, and all of it. */
  threadMaxMs: number;
  threadTotalMs: number;
  /** The main thread's time per request (the text handed over and the answer taken), ms: the longest, and all of it. */
  mainMaxMs: number;
  mainTotalMs: number;
  cache: PlanCacheStats | null;
}

const unavailable = (why: string): PlanAnswer => ({ status: 503, body: JSON.stringify({ ok: false, error: { name: 'PlanningUnavailable', message: why } }) });

export class PlanThread {
  private worker: Worker | null = null;
  /** The thread a request's bound is ending (its waiters are answered when it has exited). */
  private ending: Worker | null = null;
  private nextId = 1;
  private readonly waiting = new Map<number, (answer: PlanAnswer) => void>();
  readonly stats: PlanThreadStats = { started: 0, requests: 0, answered: 0, unavailable: 0, timedOut: 0, loadMs: 0, threadMaxMs: 0, threadTotalMs: 0, mainMaxMs: 0, mainTotalMs: 0, cache: null };

  /**
   * `requestTimeoutMs`: A COMPUTATION THAT DOES NOT END STOPS PLANNING FOR NOBODY (review 2 of this package, finding 13: one
   * request that did not end stopped planning for everybody). A request the thread has not answered within it (10 s by
   * default; the thread answers one request after another, so the bound counts from when the thread had it) ENDS THE
   * THREAD: every request that waits is answered 503 (plan locally), and the next request starts a new thread.
   */
  constructor(private readonly opts: { defsDir: string; capacity?: number; heapLimitMb?: number; now?: () => number; requestTimeoutMs?: number }) {}

  get running(): boolean {
    return this.worker !== null;
  }

  private timed(t0: number): void {
    const ms = (this.opts.now ?? (() => performance.now()))() - t0;
    this.stats.mainTotalMs += ms;
    if (ms > this.stats.mainMaxMs) this.stats.mainMaxMs = ms;
  }

  private start(): Worker {
    // One bundle in the image and on the stack (a worker runs the same file); the sources under tsx otherwise.
    const self = fileURLToPath(import.meta.url);
    const bundled = !self.endsWith('.ts');
    const worker = new Worker(self, {
      workerData: { kind: PLAN_THREAD_KIND, defsDir: this.opts.defsDir, capacity: this.opts.capacity ?? 4096 } satisfies PlanThreadInit,
      execArgv: bundled ? [] : ['--import', 'tsx'],
      resourceLimits: { maxOldGenerationSizeMb: this.opts.heapLimitMb ?? 256 },
    });
    this.worker = worker;
    this.stats.started++;
    const ended = (why: string): void => {
      if (this.worker !== worker) return;
      this.worker = null;
      for (const [, answer] of this.waiting) {
        this.stats.unavailable++;
        answer(unavailable(why));
      }
      this.waiting.clear();
    };
    worker.on('message', (m: FromThread) => {
      if (m.t === 'ready') this.stats.loadMs = m.loadMs;
      else if (m.t === 'fatal') ended(`the planning thread ended: ${m.error}`);
      else {
        const t0 = (this.opts.now ?? (() => performance.now()))();
        const answer = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        this.stats.answered++;
        this.stats.threadTotalMs += m.ms;
        if (m.ms > this.stats.threadMaxMs) this.stats.threadMaxMs = m.ms;
        this.stats.cache = m.stats;
        answer?.({ status: m.status, body: m.body });
        this.timed(t0);
      }
    });
    worker.on('error', (e) => ended(`the planning thread failed: ${e.message}`));
    worker.on('exit', (code) => ended(`the planning thread exited (${code})`));
    return worker;
  }

  /** A plan request's JSON text -> the status and the answer's JSON text, from the thread. */
  handle(body: string, scope: string): Promise<PlanAnswer> {
    const t0 = (this.opts.now ?? (() => performance.now()))();
    this.stats.requests++;
    if (this.waiting.size >= MAX_WAITING) {
      this.stats.unavailable++;
      return Promise.resolve(unavailable('too many plans wait for this server: plan locally'));
    }
    const worker = this.worker ?? this.start();
    const id = this.nextId++;
    // (The bound counts from when the thread can have it: the requests before it in its queue get their own bounds first.)
    const bound = (this.opts.requestTimeoutMs ?? 10_000) * (this.waiting.size + 1);
    const answered = new Promise<PlanAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.waiting.has(id) || this.worker !== worker || this.ending === worker) return;
        this.ending = worker;
        this.stats.timedOut++;
        void worker.terminate();
      }, bound);
      timer.unref?.();
      this.waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
    });
    worker.postMessage({ id, body, scope } satisfies ToThread);
    this.timed(t0);
    return answered;
  }

  /** End the thread (a drain, a test's end): what waits is answered 503. */
  async stop(): Promise<void> {
    const worker = this.worker;
    if (worker) await worker.terminate();
  }
}

/** The thread's own side: the library, the cache, one request after another. */
async function runPlanThread(): Promise<void> {
  const init = workerData as PlanThreadInit;
  const port = parentPort!;
  try {
    const t0 = performance.now();
    const defs = await loadDefs(fsDefSource(path.resolve(init.defsDir)));
    const cache = createPlanCache(defs, () => performance.now(), init.capacity);
    port.postMessage({ t: 'ready', loadMs: performance.now() - t0 } satisfies FromThread);
    port.on('message', (m: ToThread) => {
      const t1 = performance.now();
      const answer = cache.handle(m.body, m.scope);
      port.postMessage({ t: 'answer', id: m.id, status: answer.status, body: answer.body, ms: performance.now() - t1, stats: cache.stats() } satisfies FromThread);
    });
  } catch (e) {
    port.postMessage({ t: 'fatal', error: e instanceof Error ? e.message : String(e) } satisfies FromThread);
  }
}

if (!isMainThread && (workerData as { kind?: string } | null)?.kind === PLAN_THREAD_KIND) void runPlanThread();
