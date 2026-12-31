/// <reference lib="webworker" />
/**
 * The near sea's tables off the page's main thread (tables.ts has the why): one request, answered with the
 * tables transferred; the feature ends the worker when it has them.
 */
import { workerArrived } from '@/core/pageWorker';
import { buildOceanTables, tablesTransfer, type OceanTablesAnswer, type OceanTablesRequest } from './tables';

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
scope.onmessage = (ev: MessageEvent<OceanTablesRequest>): void => {
  let answer: OceanTablesAnswer;
  try {
    answer = { ok: true, tables: buildOceanTables(ev.data) };
  } catch (e) {
    answer = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  scope.postMessage(answer, answer.ok ? tablesTransfer(answer.tables) : []);
};
