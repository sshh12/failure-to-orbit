/// <reference lib="webworker" />
/** The tiles of the far clouds off the page's main thread: a request for one, answered with its levels transferred; the cloud system ends the worker then. */
import { workerArrived } from '@/core/pageWorker';
import { bakeSheetTile, type SheetTileAnswer, type SheetTileRequest } from './sheetTile';

const scope = self as unknown as DedicatedWorkerGlobalScope;
workerArrived();
scope.onmessage = (ev: MessageEvent<SheetTileRequest>): void => {
  let answer: SheetTileAnswer;
  try {
    answer = { ok: true, levels: bakeSheetTile(ev.data) };
  } catch (e) {
    answer = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  scope.postMessage(answer, answer.ok ? answer.levels.map((l) => l.buffer) : []);
};
