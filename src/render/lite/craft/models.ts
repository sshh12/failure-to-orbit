/** The part and structure generators at a phone's detail: their models without the forms that have more triangles than its picture has room for. */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_LOD_PIXELS } from '../../vehicle/lod';
import type { BuiltModels } from '../../vehicle/modelBuild';
import { sharedModelSource, type ModelSource } from '../../vehicle/modelSource';

/** A form with more triangles is left out where the model has a coarser one. */
const FINEST_TRIANGLES = 7000;
/** The picture is a small one: a coarser form takes over from a finer one at a size larger by this factor. */
const SOONER = 1.4;

export function reduced(models: BuiltModels): BuiltModels {
  const out: BuiltModels = {};
  for (const [name, model] of Object.entries(models)) {
    let drop = 0;
    while (drop < model.lods.length - 1 && model.lods[drop]!.indices.length / 3 > FINEST_TRIANGLES) drop++;
    out[name] = { ...model, lods: model.lods.slice(drop), lodPixels: (model.lodPixels ?? DEFAULT_LOD_PIXELS).slice(drop).map((p) => p * SOONER) };
  }
  return out;
}

export function liteModelSource(defs: DefLibrary, whole: ModelSource = sharedModelSource(defs)): ModelSource {
  return {
    build: async (request) => reduced(await whole.build(request)),
    buildFar: (items) => whole.buildFar(items),
    outstanding: () => whole.outstanding(),
    step: (frameIndex, work) => whole.step(frameIndex, work),
    dispose: () => whole.dispose(),
  };
}
