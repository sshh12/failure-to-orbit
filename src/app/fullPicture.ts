/** The full renderer as the game's picture (picture.ts): the render core, every feature, the quality profile. */
import { coreOf, createRenderer } from '@/render/core';
import { DEFAULT_STREAMER_OPTIONS } from '@/render/terrain';
import { createGpuBallast } from './ballast';
import { createGameFeatures, type GameFeatures } from './features';
import { prepareAppGraphics, startAppGraphics } from './graphics';
import type { Picture, PictureDeps } from './picture';

export async function createPicture({ canvas, gpu, defs, settings, reportError }: PictureDeps): Promise<Picture> {
  const renderer = await createRenderer(canvas, gpu, defs, {
    onError: reportError,
    perfFeatures: settings.perfFeatures,
    quality: settings.renderScale !== null ? { renderScaleMin: settings.renderScale, renderScaleMax: settings.renderScale } : {},
    governor: settings.governorOff ? { qualityMin: 1 } : {},
  });
  const ctx = renderer.context;
  let made: GameFeatures | null = null;
  return {
    kind: 'full',
    renderer,
    work: coreOf(ctx),
    navball: { perf: ctx.perf },
    uploadBudget: { tiles: DEFAULT_STREAMER_OPTIONS.uploadTiles, ms: DEFAULT_STREAMER_OPTIONS.uploadMs },
    features: (deps) => (made = createGameFeatures({ ctx, ...deps })),
    settings: null,
    full: {
      renderer,
      get features() {
        return made;
      },
      prepareGraphics: prepareAppGraphics,
      startGraphics: (deps) => startAppGraphics({ ...deps, renderer }),
      createBallast: createGpuBallast,
    },
  };
}
