/// <reference lib="webworker" />
/** The lite cabin off the page's main thread: one request, one answer. */
import { workerArrived } from '@/core/pageWorker';
import { buildLiteCabin, type CabinRequest, type LiteCabin } from './cabinMesh';

export type CabinAnswer = { ok: true; cabin: LiteCabin } | { ok: false; error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
scope.onmessage = (ev: MessageEvent<CabinRequest>): void => {
  let answer: CabinAnswer;
  try {
    answer = { ok: true, cabin: buildLiteCabin(ev.data) };
  } catch (e) {
    answer = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  scope.postMessage(answer, answer.ok ? [answer.cabin.mesh.vertices, answer.cabin.mesh.indices.buffer] : []);
};
