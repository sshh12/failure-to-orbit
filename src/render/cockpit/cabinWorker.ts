/// <reference lib="webworker" />
/**
 * A cabin off the page's main thread (cabinBuild.ts has the why): one request, one answer with every array and
 * the painted label atlas transferred; the feature ends the worker when it has the answer. The atlas is painted
 * here with the worker's own OffscreenCanvas: the labels' fonts are the system's
 * (atlas.ts FONT), which a worker's canvas has as the page's does; tests/browser/cockpit/atlas.spec.ts holds the
 * worker's atlas, copied in bands, to the one the page's main thread painted and copied whole, byte for byte.
 */
import { paintLabelAtlas } from './atlas';
import { buildCabin, cabinTransfer, type CabinAnswer, type CabinRequest } from './cabinBuild';

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = (ev: MessageEvent<CabinRequest>): void => {
  let answer: CabinAnswer;
  try {
    const build = buildCabin(ev.data);
    answer = { ok: true, build, atlas: paintLabelAtlas(build.model.labels).transferToImageBitmap() };
  } catch (e) {
    answer = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  scope.postMessage(answer, answer.ok ? [...cabinTransfer(answer.build), answer.atlas] : []);
};
