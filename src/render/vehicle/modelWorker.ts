/// <reference lib="webworker" />
/**
 * The vehicle's and the site's geometry off the page's main thread (modelBuild.ts has the why): the
 * definitions once, then a request a part or a structure, each answered with its models, every array
 * transferred. The page ends the worker when nothing is outstanding.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { workerArrived } from '@/core/pageWorker';
import { buildFarModel } from './farModel';
import { buildModels, modelsTransfer, type ModelAnswer, type ModelMessage } from './modelBuild';

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
let defs: DefLibrary | null = null;
scope.onmessage = (ev: MessageEvent<ModelMessage>): void => {
  const m = ev.data;
  if (m.t === 'defs') {
    defs = m.defs;
    return;
  }
  let answer: ModelAnswer;
  try {
    if (!defs) throw new Error('the definitions were not sent');
    answer = m.t === 'far' ? { id: m.id, ok: true, far: buildFarModel(m.items) } : { id: m.id, ok: true, models: buildModels(defs, m.request) };
  } catch (e) {
    answer = { id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const built = !answer.ok ? {} : 'models' in answer ? answer.models : answer.far ? { far: answer.far } : {};
  scope.postMessage(answer, modelsTransfer(built));
};
