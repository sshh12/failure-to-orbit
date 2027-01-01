/**
 * THE PLANNER BESIDE THE PAGE. A plan takes the time of many frames, and one to a far orbit seconds: a worker makes it while the page
 * draws and flies on. What the plan comes to ask about the universe is answered here between two frames, out of the same world it would
 * have been made in on the page. The worker stands still until it is told, so it is told through memory both can see. Without such memory
 * (a page that is not isolated), and where the worker does not come, plans are made on the page after all.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { PlanAnswer, PlanWorld } from '@/core/contracts/plan';
import { startWorker, type PageWorker } from '@/core/pageWorker';
import { plan as here } from '@/plan/plan';
import { answerTo, type WorldQuestion } from '@/plan/world';
import type { Planner } from '@/session/practiceGoal';
import { COUNT, type FromPlanner, LENGTH, MEMORY, TEXT, type ToPlanner, UNTOLD } from './protocol';

/** Until its first word it is waited for this long, ms: its file may be on a line that is down. */
const ARRIVES_MS = 5000;

export interface PagePlanner {
  readonly plan: Planner;
  stop(): void;
}

interface Asked {
  ask: Parameters<typeof here>;
  answer(answer: PlanAnswer): void;
  broke(error: unknown): void;
}

export function createPlanner(defs: DefLibrary): PagePlanner {
  if (globalThis.crossOriginIsolated !== true) return { plan: here, stop() {} };
  let worker: PageWorker | null = null;
  let told: SharedArrayBuffer;
  let late: ReturnType<typeof setTimeout> | undefined;
  /** It did not come, or it died. */
  let gone = false;
  /** One at a time, in the order they were asked for: the first is being made. */
  const waiting: Asked[] = [];

  const makeHere = ({ ask, answer, broke }: Asked): void => {
    try {
      answer(here(...ask));
    } catch (e) {
      broke(e);
    }
  };
  const end = (): void => {
    clearTimeout(late);
    worker?.terminate();
    worker = null;
  };
  const giveUp = (): void => {
    end();
    gone = true;
    waiting.splice(0).forEach(makeHere);
  };
  const next = (): void => {
    if (waiting[0] === undefined) return;
    const [state, caps, world, goal, now] = waiting[0].ask;
    worker!.postMessage({ t: 'ask', ask: { state, caps, goal, now, liveTick: world.liveTick } } satisfies ToPlanner);
  };
  const tell = (world: PlanWorld, question: WorldQuestion): void => {
    const head = new Int32Array(told, 0, 2);
    let length: number;
    // (What breaks here is the plan's trouble: the worker says so.)
    try {
      const text = new TextEncoder().encode(JSON.stringify(answerTo(world, question)));
      new Uint8Array(told, TEXT).set(text);
      ({ length } = text);
    } catch {
      length = UNTOLD;
    }
    head[LENGTH] = length;
    Atomics.add(head, COUNT, 1);
    Atomics.notify(head, COUNT);
  };
  const heard = (m: FromPlanner): void => {
    if (m.t === 'ready') return clearTimeout(late);
    if (m.t === 'question') return waiting[0] && tell(waiting[0].ask[2], m.question);
    const asked = waiting.shift();
    if (m.t === 'answer') asked?.answer(m.answer);
    else asked?.broke(new Error(m.error));
    next();
  };
  const start = (): PageWorker => {
    const made = startWorker((Worker) => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }));
    made.onmessage = ({ data }) => heard(data as FromPlanner);
    made.onerror = giveUp;
    late = setTimeout(giveUp, ARRIVES_MS);
    told = new SharedArrayBuffer(MEMORY);
    const { bodies, rootBodyId, vehicles, resources } = defs;
    const parts = Object.fromEntries(Object.entries(defs.parts).map(([id, { form: _form, look: _look, collision: _collision, ...part }]) => [id, part]));
    made.postMessage({ t: 'defs', defs: { bodies, rootBodyId, vehicles, resources, parts }, told } satisfies ToPlanner);
    return made;
  };

  return {
    plan: (...ask) => {
      if (gone) return here(...ask);
      worker ??= start();
      return new Promise((answer, broke) => {
        if (waiting.push({ ask, answer, broke }) === 1) next();
      });
    },
    stop() {
      end();
      gone = true;
      waiting.length = 0;
    },
  };
}
