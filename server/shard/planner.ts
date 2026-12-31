/**
 * THE PLANNER BESIDE THE SHARD: a plan takes the time of ten passes, so a thread of its own makes them, one after another, while the
 * shard steps on. That thread is there while it is needed and for a minute more: its memory costs what any memory does.
 *
 * It sees the universe through the shard alone. What a plan comes to ask about (./plannerThread.ts) is answered here between two passes,
 * by the same world it would have been made in on this thread.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Capabilities, Goal, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { answerTo, type WorldQuestion } from '@/plan/world';
import { NEWER, noWay, type PlanFrom, type Planner, type PlanTurn, type Refusal } from './agents';
import { PLANNER_KIND } from './entry';

/** Without anything to do the thread stays for so long, ms. */
const IDLE_MS = 60_000;
/** A plan that is not there after this, ms, will not come. The start of the thread counts, on a machine that has much to do. */
const MOST_MS = 20_000;
/** Who only looks gets a new answer once in so many ms, and so many wait for one at most. */
const LOOKS_MS = 2000;
const MOST_LOOKS = 8;
/** It works with 60 MB; the small young generation keeps it from taking twice as much. */
const HEAP = { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 16 };

const CROWDED = 'Too many ask for a way at once: ask again in a moment.';

export interface PlannerInit {
  kind: typeof PLANNER_KIND;
  defsDir: string;
  /** Counts the answers to its questions: the thread sleeps on it until the next one is there. */
  answers: Int32Array<SharedArrayBuffer>;
}
export interface PlanAsk {
  state: PlanState;
  caps: Capabilities;
  goal: Goal;
  now: number;
  liveTick: number;
}
export type ToPlanner = { t: 'ask'; ask: PlanAsk } | { t: 'told'; told: unknown } | { t: 'untold'; error: string };
export type FromPlanner = { t: 'ready'; ms: number } | { t: 'question'; question: WorldQuestion } | { t: 'answer'; answer: PlanAnswer } | { t: 'broke'; error: string };

interface Asked {
  from: () => PlanFrom | Refusal;
  turn: PlanTurn;
  answer(answer: PlanAnswer): void;
  broke(error: unknown): void;
}

const textOf = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));

export class PlannerThread {
  private worker: Worker | null = null;
  /** In the order in which they were asked for. */
  private readonly waiting: Asked[] = [];
  private at: { asked: Asked; world: PlanWorld } | null = null;
  private lookedLast = false;
  /** When somebody's last look began, by name. */
  private readonly looked = new Map<string, number>();
  /** The one thing it waits for: an answer, the next look, or the end of its thread. */
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: { defsDir: string; log: (event: string, fields?: Record<string, unknown>) => void }) {}

  /** Its thread is there and takes memory. */
  get running(): boolean {
    return this.worker !== null;
  }

  readonly plan: Planner = (from, turn) =>
    new Promise((answer, broke) => {
      const asked: Asked = { from, turn, answer, broke };
      const older = this.waiting.findIndex((x) => x.turn.name === turn.name);
      if (older >= 0) this.waiting.splice(older, 1, asked)[0]!.answer(noWay(NEWER));
      else if (turn.looks && this.waiting.filter((x) => x.turn.looks).length >= MOST_LOOKS) return answer(noWay(CROWDED));
      else this.waiting.push(asked);
      this.next();
    });

  private next(): void {
    if (this.at !== null) return;
    const now = performance.now();
    const since = ({ turn }: Asked): number => (turn.looks ? (this.looked.get(turn.name) ?? -Infinity) + LOOKS_MS : -Infinity);
    const may = (looks: boolean): Asked | undefined => this.waiting.find((x) => x.turn.looks === looks && since(x) <= now);
    // (They take turns: who looks waits for one that flies and not for twelve, and nobody keeps those from flying by looking.)
    const [flies, looks] = [may(false), may(true)];
    const next = this.lookedLast ? (flies ?? looks) : (looks ?? flies);
    if (next === undefined) {
      if (this.waiting.length > 0) this.after(Math.min(...this.waiting.map(since)) - now, () => this.next());
      else this.after(IDLE_MS, () => this.end('nobody asks for a plan'));
      return;
    }
    this.waiting.splice(this.waiting.indexOf(next), 1);
    this.lookedLast = next === looks;
    if (next === looks) {
      for (const [name, at] of this.looked) if (now - at >= LOOKS_MS) this.looked.delete(name);
      this.looked.set(next.turn.name, now);
    }
    const from = this.fromOf(next);
    // (There is nothing to plan. The one after it may take its time to look at as well, and does so on its own.)
    if (from === null) return this.after(0, () => this.next());
    const [state, caps, world, goal, tick] = from;
    this.at = { asked: next, world };
    this.after(MOST_MS, () => this.end('a plan came to no end'));
    try {
      this.worker ??= this.start();
      this.worker.postMessage({ t: 'ask', ask: { state, caps, goal, now: tick, liveTick: world.liveTick } } satisfies ToPlanner);
    } catch (e) {
      this.end(textOf(e));
    }
  }

  /** What it is made from; null: it has had its answer. */
  private fromOf({ from, answer, broke }: Asked): PlanFrom | null {
    try {
      const made = from();
      if (Array.isArray(made)) return made;
      answer(made);
    } catch (e) {
      broke(e);
    }
    return null;
  }

  private after(ms: number, then: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(then, ms);
    this.timer.unref();
  }

  private start(): Worker {
    // One bundle in the image and on the stack (a worker runs the same file); the sources under tsx otherwise.
    const self = fileURLToPath(import.meta.url);
    const bundled = !self.endsWith('.ts');
    const answers = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(bundled ? self : path.join(path.dirname(self), 'entry.ts'), {
      workerData: { kind: PLANNER_KIND, defsDir: this.deps.defsDir, answers } satisfies PlannerInit,
      execArgv: bundled ? [] : ['--import', 'tsx'],
      resourceLimits: HEAP,
    });
    const ended = (why: string): void => void (this.worker === worker && this.end(why));
    worker.on('error', (e) => ended(textOf(e)));
    worker.on('exit', (code) => ended(`exit ${code}`));
    worker.on('message', (m: FromPlanner) => {
      const { at } = this;
      if (this.worker !== worker) return;
      if (m.t === 'ready') return this.deps.log('planner-started', { ms: Math.round(m.ms) });
      if (at === null) return;
      if (m.t === 'question') {
        const say = (told: ToPlanner): void => worker.postMessage(told);
        // (What breaks here is the plan's trouble and not the shard's.)
        try {
          say({ t: 'told', told: answerTo(at.world, m.question) });
        } catch (e) {
          say({ t: 'untold', error: textOf(e) });
        }
        Atomics.add(answers, 0, 1);
        Atomics.notify(answers, 0);
        return;
      }
      this.at = null;
      if (m.t === 'answer') at.asked.answer(m.answer);
      else at.asked.broke(new Error(m.error));
      this.next();
    });
    return worker;
  }

  /** The thread is given up. Who it worked for hears why, and the next in line gets a new one. */
  private end(why: string): void {
    const { worker, at } = this;
    clearTimeout(this.timer);
    this.worker = this.at = null;
    if (worker !== null) {
      void worker.terminate();
      this.deps.log('planner-ended', { why });
    }
    at?.asked.broke(new Error(`the planner's thread has ended: ${why}`));
    if (this.waiting.length > 0) this.next();
  }
}
