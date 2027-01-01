/** The full renderer as the game's picture (picture.ts): the render core, every feature, the quality profile. */
import { coreOf, createFullRenderer, DEFAULT_STREAMER_OPTIONS } from '@/render/full';
import { createGpuBallast } from './ballast';
import { createGameFeatures, type GameFeatures } from './features';
import { foreseeAppGraphics, prepareAppGraphics, startAppGraphics } from './graphics';
import type { Picture, PictureDeps } from './picture';

export async function createPicture({ canvas, gpu, defs, settings, reportError }: PictureDeps): Promise<Picture> {
  const renderer = await createFullRenderer(canvas, gpu, defs, {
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
    pace: {
      hz: Infinity,
      drawn: () => undefined,
      atFloor: () => renderer.governorState().atFloor,
      steady: () => true,
      now: () => {
        const { qualityScale, renderScale } = renderer.governorState();
        return { qualityScale, renderScale };
      },
      // (Its governor is back at what the card can carry within seconds, either way.)
      apart: () => () => undefined,
    },
    full: {
      renderer,
      get features() {
        return made;
      },
      prepareGraphics: prepareAppGraphics,
      foreseeGraphics: (deps) => foreseeAppGraphics({ ...deps, renderer }),
      startGraphics: (deps) => startAppGraphics({ ...deps, renderer }),
      createBallast: createGpuBallast,
    },
  };
}
