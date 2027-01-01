/** THE PLANNER'S WORKER (./index.ts): one plan after another. It has the bodies and the vehicles; all else it asks the page, and stands still until it is told. */
import type { DefLibrary } from '@/core/contracts/defs';
import { workerArrived } from '@/core/pageWorker';
import { plan } from '@/plan/plan';
import { newAtlas } from '@/plan/routes';
import { worldFrom, type WorldQuestion } from '@/plan/world';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { COUNT, type FromPlanner, LENGTH, TEXT, type ToPlanner, UNTOLD } from './protocol';

workerArrived();
const say = (m: FromPlanner): void => self.postMessage(m);
let system: BodySystem;
let told: SharedArrayBuffer;
const atlas = newAtlas();

function ask(question: WorldQuestion): unknown {
  const head = new Int32Array(told, 0, 2);
  const before = Atomics.load(head, COUNT);
  say({ t: 'question', question });
  Atomics.wait(head, COUNT, before);
  const length = head[LENGTH]!;
  if (length === UNTOLD) throw new Error(`the page has no answer to "${question[0]}"`);
  // (A copy: words are not read out of memory that is shared.)
  return JSON.parse(new TextDecoder().decode(new Uint8Array(told, TEXT, length).slice()));
}

self.onmessage = ({ data }: MessageEvent) => {
  const m = data as ToPlanner;
  if (m.t === 'defs') {
    system = createBodySystem(m.defs as unknown as DefLibrary);
    told = m.told;
    return say({ t: 'ready' });
  }
  const { state, caps, goal, now, liveTick } = m.ask;
  try {
    say({ t: 'answer', answer: plan(state, caps, worldFrom(liveTick, system, ask, atlas), goal, now) });
  } catch (e) {
    say({ t: 'broke', error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
  }
};
