/**
 * Where the vessel and the site features get a generator's models (modelBuild.ts): a worker of the page, or -
 * where there is none to start (a unit test, a headless count) - the same function on the spot.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModelData } from '@/core/contracts/render';
import { startWorker, type PageWorker } from '@/core/pageWorker';
import { buildFarModel, type FarItem } from './farModel';
import { buildModels, type BuiltModels, type ModelAnswer, type ModelMessage, type ModelRequest, type PersonRequest } from './modelBuild';

export interface ModelSource {
  /** The models of a part, a structure or an outfit. Rejects with the generator's word when it cannot be built. */
  build(request: ModelRequest | PersonRequest): Promise<BuiltModels>;
  /** The far model of a posed craft (farModel.ts), or null when nothing of it can be seen. The items are copied. */
  buildFar(items: FarItem[]): Promise<ModelData | null>;
  /** Requests asked and not answered yet. */
  outstanding(): number;
  /**
   * What the page's main thread still does itself for a part or a structure - the generator run for its
   * functions (up to 45 ms for the dearest part), the models' buffers written - is done in STEPS, and the
   * features that share a source share the frame: `step` runs `work` when nothing has been stepped in this
   * frame yet, or when what has been took less than STEP_BUDGET_MS so far (the small ones go several a frame,
   * a dear one alone). Returns whether it ran.
   */
  step(frameIndex: number, work: () => void): boolean;
  dispose(): void;
}

/** Main-thread time of a frame's steps after which no further step is begun in it, ms. */
export const STEP_BUDGET_MS = 3;

/** One step of writing models into buffers ends after this, ms: a jet is some two hundred meshes. */
const WRITE_MS = 2;
/** Writes the first of what is `left`, and more of it until that is over. */
export function writeSome<T>(left: T[], write: (one: T) => void): void {
  const from = performance.now();
  do write(left.shift()!);
  while (left.length > 0 && performance.now() - from < WRITE_MS);
}

/** The frame's share of steps (ModelSource.step), kept by a source. */
function stepper(now: () => number): ModelSource['step'] {
  let frame = -1;
  let spent = 0;
  return (frameIndex, work) => {
    if (frameIndex !== frame) {
      frame = frameIndex;
      spent = 0;
    } else if (spent >= STEP_BUDGET_MS) return false;
    const t0 = now();
    work();
    // (A step counts for something even on a clock that stands: two dear steps never share a frame.)
    spent += Math.max(now() - t0, 0.25);
    return true;
  };
}

/** The same function in this thread, answered a turn later (as a worker's answer is never in the asking turn). */
export function directModelSource(defs: DefLibrary): ModelSource {
  let outstanding = 0;
  const later = <T>(work: () => T): Promise<T> => {
    outstanding++;
    return Promise.resolve()
      .then(work)
      .finally(() => outstanding--);
  };
  return {
    build: (request) => later(() => buildModels(defs, request)),
    buildFar: (items) => later(() => buildFarModel(items)),
    outstanding: () => outstanding,
    step: stepper(() => performance.now()),
    dispose() {},
  };
}

/**
 * A worker for the page: started by the first request (the definitions cross to it once, a structured clone of
 * a few milliseconds), ended when nothing is outstanding, started again by the next request.
 */
export function workerModelSource(defs: DefLibrary): ModelSource {
  let worker: PageWorker | null = null;
  let next = 0;
  const waiting = new Map<number, { resolve(answer: Extract<ModelAnswer, { ok: true }>): void; reject(e: Error): void }>();
  const end = (): void => {
    worker?.terminate();
    worker = null;
  };
  const start = (): PageWorker => {
    const w = startWorker((Worker) => new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module', name: 'vehicle-models' }));
    w.onmessage = (ev: MessageEvent<ModelAnswer>): void => {
      const a = ev.data;
      const asked = waiting.get(a.id);
      waiting.delete(a.id);
      if (waiting.size === 0) end();
      if (!asked) return;
      if (a.ok) asked.resolve(a);
      else asked.reject(new Error(a.error));
    };
    w.onerror = (ev): void => {
      const failed = [...waiting.values()];
      waiting.clear();
      end();
      for (const asked of failed) asked.reject(new Error(`the models' worker failed${ev.message ? `: ${ev.message}` : ''}`));
    };
    const first: ModelMessage = { t: 'defs', defs };
    w.postMessage(first);
    return w;
  };
  const ask = (message: (id: number) => ModelMessage): Promise<Extract<ModelAnswer, { ok: true }>> =>
    new Promise((resolve, reject) => {
      worker ??= start();
      const id = next++;
      waiting.set(id, { resolve, reject });
      worker.postMessage(message(id));
    });
  return {
    build: (request) => ask((id) => ({ t: 'build', id, request })).then((a) => ('models' in a ? a.models : {})),
    buildFar: (items) => ask((id) => ({ t: 'far', id, items })).then((a) => ('far' in a ? a.far : null)),
    outstanding: () => waiting.size,
    step: stepper(() => performance.now()),
    dispose() {
      waiting.clear();
      end();
    },
  };
}

/** One source a definition library for the page: the vessel and the site features share a worker. */
const shared = new WeakMap<DefLibrary, ModelSource>();
export function sharedModelSource(defs: DefLibrary): ModelSource {
  let s = shared.get(defs);
  if (!s) shared.set(defs, (s = typeof Worker === 'function' ? workerModelSource(defs) : directModelSource(defs)));
  return s;
}
