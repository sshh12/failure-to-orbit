/** THE PLANNER'S OWN THREAD (./planner.ts): one plan after another. It has the definitions and the bodies; all else it asks the shard, and stands still until it is told. */
import path from 'node:path';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { plan } from '@/plan/plan';
import { newAtlas } from '@/plan/routes';
import { worldFrom, type WorldQuestion } from '@/plan/world';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import type { FromPlanner, PlannerInit, ToPlanner } from './planner';

export async function runPlanner(): Promise<void> {
  const { defsDir, answers } = workerData as PlannerInit;
  const port = parentPort!;
  const say = (m: FromPlanner): void => port.postMessage(m);
  const t0 = performance.now();
  const atlas = newAtlas();
  const system = createBodySystem(await loadDefs(fsDefSource(path.resolve(defsDir))));

  const ask = (question: WorldQuestion): unknown => {
    const before = Atomics.load(answers, 0);
    say({ t: 'question', question });
    for (;;) {
      // (Until it is answered nothing else is sent here: the next plan is asked for when this one is done.)
      const told = receiveMessageOnPort(port)?.message as Exclude<ToPlanner, { t: 'ask' }> | undefined;
      if (told?.t === 'told') return told.told;
      if (told?.t === 'untold') throw new Error(told.error);
      Atomics.wait(answers, 0, before);
    }
  };

  port.on('message', (m: ToPlanner) => {
    if (m.t !== 'ask') return;
    const { state, caps, goal, now, liveTick } = m.ask;
    try {
      say({ t: 'answer', answer: plan(state, caps, worldFrom(liveTick, system, ask, atlas), goal, now) });
    } catch (e) {
      say({ t: 'broke', error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
    }
  });
  say({ t: 'ready', ms: performance.now() - t0 });
}
