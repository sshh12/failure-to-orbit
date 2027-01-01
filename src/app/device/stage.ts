/**
 * ONE RENDERER ON ONE CANVAS, with the navball both the HUD and the cabin show, the render features and the profile they are drawn
 * at. A page has one of them, and a second for as long as it goes from one renderer to the other (pictures.ts).
 */
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { RenderFeature } from '@/core/contracts/render';
import { createMapView } from '@/map';
import { createMfdPainter, createNavballRenderer, type NavballRendererImpl } from '@/ui';
import type { GpuBallast } from '../ballast';
import { rankedOrder, timedFeature } from '../featureTiming';
import type { GameCore, GameScene } from '../gamePart';
import type { AppGraphics } from '../graphics';
import type { Picture, PictureFeatures, PictureModule } from '../picture';

export interface ProfileTimes {
  from: number;
  settledAt: number | null;
  to: number;
}

export interface PictureStage {
  readonly kind: GraphicsTier;
  readonly picture: Picture;
  readonly gpu: GpuHandle;
  readonly canvas: HTMLCanvasElement;
  readonly navball: NavballRendererImpl;
  /** The renderer's making, on the page's clock, and the shader modules it created. */
  readonly made: { readonly from: number; readonly to: number; readonly shaderModules: number };
  /** Not to be asked for before `furnish`. */
  readonly features: PictureFeatures;
  /** The graphics profile of this adapter; null for the lite renderer and on a page that pins its picture. */
  readonly graphics: AppGraphics | null;
  readonly ballast: GpuBallast | null;
  /** Wall time of every feature's start, ms, by id. */
  readonly initMs: Readonly<Record<string, number>>;
  /** Make the features and declare their quality settings; none is started. */
  furnish(g: GameScene): void;
  add(feature: RenderFeature): Promise<void>;
  addBallast(): Promise<void>;
  startProfile(g: GameScene): Promise<ProfileTimes | null>;
  /** The canvas has this share of its pixels, side by side. */
  share(k: number): void;
  drop(): void;
}

export async function createPictureStage(g: GameCore, module: PictureModule, gpu: GpuHandle, canvas: HTMLCanvasElement): Promise<PictureStage> {
  const { uiRoot, defs, settings, delivery, memory, reportError } = g.deps;
  const { device } = g.deps.picture;
  const from = performance.now();
  // (A pack that is not the stated one fails the feature that waits for it, with its word.)
  const readerReady = delivery.begin();
  readerReady.catch(() => undefined);
  const picture = await module.createPicture({ canvas, gpu, defs, settings, tileSource: delivery.spec, readerReady, memory: memory.owner, budget: device.budget, reportError });
  const { renderer, work } = picture;
  const made = { from, to: performance.now(), shaderModules: work.shaders.compilations().total };

  let scale = 1;
  const fit = (): void => {
    const px = (window.devicePixelRatio || 1) * scale;
    const max = gpu.device.limits.maxTextureDimension2D;
    renderer.resize(Math.max(1, Math.min(max, Math.round(canvas.clientWidth * px))), Math.max(1, Math.min(max, Math.round(canvas.clientHeight * px))));
  };
  fit();
  const resizeObserver = new ResizeObserver(fit);
  resizeObserver.observe(canvas);
  // The canvas has its size: the half second it must stand before a profile is solved for it runs beside the features'
  // starts, and the quality table is asked for with it. A page that pins the renderer for a measurement takes no profile.
  const prepared = g.deps.menu !== undefined && !settings.governorOff && settings.renderScale === null ? (picture.full?.prepareGraphics(canvas) ?? null) : null;

  const navball = createNavballRenderer(gpu, picture.navball);
  renderer.context.resources.publish('ui.navball', navball.view);
  const mfdPainter = createMfdPainter();
  const ballast = settings.ballast > 0 ? (picture.full?.createBallast(settings.ballast) ?? null) : null;
  const initMs: Record<string, number> = {};
  let features: PictureFeatures | null = null;
  let graphics: AppGraphics | null = null;
  let foreseen: Promise<void> = Promise.resolve();
  let dropped = false;
  const furnished = (): PictureFeatures => {
    if (!features) throw new Error('the picture has no features yet');
    return features;
  };

  return {
    kind: picture.kind,
    picture,
    gpu,
    canvas,
    navball,
    made,
    ballast,
    initMs,
    get features() {
      return furnished();
    },
    get graphics() {
      return graphics;
    },
    furnish({ terrain }) {
      const f = (features = picture.features({ gpu, defs, terrain, navball, mfdPainter, uiRoot, tileSource: delivery.spec, readerReady, memory: memory.owner, createMapView }));
      // For measurements alone, as the core's own `__core`: the features by id, so that one's parts can be switched
      // between two captures. The game never reads it.
      if (new URLSearchParams(location.search).get('coredebug') === '1') window.__features = Object.freeze(Object.fromEntries(f.list.map((x) => [x.id, x])));
      // Declared now, in the registration order, before any start: the profile is solved over all of them and applied
      // before the first frame, when the features that start behind it have not been added yet. A late one reads its
      // level at its start.
      for (const x of f.list) {
        const declared = x.quality?.settings[0];
        if (x.quality && declared) work.quality.params(declared.id, x.quality);
      }
      // (Without them it starts at the highest levels, and `startProfile` says what is wrong.)
      if (prepared) foreseen = picture.full!.foreseeGraphics({ gpu, canvas, prepared }).catch(() => undefined);
    },
    async add(f) {
      const { list } = furnished();
      await foreseen;
      const t0 = performance.now();
      // (The core numbers a feature when its start is over: the wrapper states the list's order, whenever that is.)
      await renderer.addFeature(timedFeature(f, g.timings.hook, { order: rankedOrder(f.order, list.indexOf(f)) }));
      initMs[f.id] = performance.now() - t0;
    },
    async addBallast() {
      if (ballast) await renderer.addFeature(ballast.feature);
    },
    async startProfile(scene) {
      if (!prepared) return null;
      const applyFrom = performance.now();
      try {
        const started = await picture.full!.startGraphics({
          gpu,
          canvas,
          prepared,
          reportError,
          shots: { defs, terrain: scene.terrain, makeSession: (id) => scene.makeSession(id), tiles: delivery.files, packs: delivery.kind === 'pack', fetch: window.fetch.bind(window) },
          // A calibration flies its own short flights in place of the scene: not over a flight that is on.
          cannotCalibrate: () => (scene.snapshot().activeVesselId !== null || g.menu?.owns === false ? 'A flight is on: leave it first, then run the calibration from the menu.' : null),
        });
        if (dropped) started.dispose();
        else graphics = started;
      } catch (e) {
        reportError(`graphics: the profile could not be started: ${e instanceof Error ? e.message : String(e)}`);
      }
      const to = performance.now();
      if (prepared.settledAt !== null) performance.measure('app.boot.the graphics profile: the table, the canvas settled (beside the starts)', { start: prepared.from, end: prepared.settledAt });
      g.bootStep('the graphics profile: solved and applied (behind the starts)', applyFrom);
      return { from: prepared.from, settledAt: prepared.settledAt, to };
    },
    share(k) {
      if (k === scale) return;
      scale = k;
      fit();
    },
    drop() {
      dropped = true;
      resizeObserver.disconnect();
      // (A shot that was in flight when the page went: its session is let go with the rest.)
      graphics?.calibration.runner.end();
      graphics?.dispose();
      navball.dispose();
      renderer.dispose();
    },
  };
}
