/**
 * What the game asks of the renderer it draws with, whichever it is: the full one (fullPicture.ts) or the lite one
 * (litePicture.ts). Each is a chunk of its own; the page's entry asks for the one this page uses beside the program.
 *
 * And the part of the game that draws (`createPicturePart`): it makes the renderer, the navball both the HUD and the cabin
 * show, and the render features; applies the graphics profile; and draws each frame, with the menu stage's cross-fade.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderContext, Renderer, RenderFeature } from '@/core/contracts/render';
import type { ExactFrame } from '@/core/contracts/testApi';
import type { TileSourceSpec } from '@/core/contracts/terrain';
import type { CockpitControls, MfdPainter, NavballRenderer } from '@/core/contracts/ui';
import type { Vec3 } from '@/core/math/vec3';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { MemoryOwner } from '@/core/memory';
import { createMapView, type MapViewApi } from '@/map';
import type { CoreRenderer, TextureUploadFrame } from '@/render/core';
import { pageStorage, type GraphicsHost } from '@/shell';
import type { TerrainAuthority } from '@/terrain';
import { createMfdPainter, createNavballRenderer, type NavballRendererImpl, type NavballRendererOptions } from '@/ui';
import type { GpuBallast } from './ballast';
import { rankedOrder, timedFeature } from './featureTiming';
import type { GameFeatures } from './features';
import type { GameCore, GameFrame, GamePart, GameScene } from './gamePart';
import type { AppGraphics, AppGraphicsDeps, PreparedGraphics } from './graphics';
import type { AppSettings } from './settings';
import { createStageFade, type StageFadeStats } from './stageFade';
import { storeTier, withoutTier } from './tier';
import { withTiers } from './tierSettings';

/** Pictures by name that a page publishes for the renderer to show (the navball, the panels' rectangles). */
export interface PictureResources {
  publish(key: string, value: unknown): void;
  reset(key: string): void;
}

export interface PictureRenderer extends Renderer {
  readonly context: RenderContext;
  readonly resources: PictureResources;
  readonly canvas: HTMLCanvasElement;
  /** False after a `render` that left the canvas with the picture before it (the full renderer, just after a cut). */
  readonly canvasDrawn?: boolean;
  readonly frameContext: FrameContext | null;
  /** A frame-exact capture is being made or is on screen. */
  readonly holding: boolean;
  /** Resolves when the pipelines exist; `first`: those the title's first picture draws with, by their labels. */
  warm(options?: { first?: (label: string) => boolean }): Promise<void>;
  exposureInfo(): { ev100: number; targetEv100: number; override: number | null };
  setDeterministic(on: boolean): void;
  renderExact(frames: number, frame: () => void): Promise<ExactFrame>;
  featureOrder(): string[];
  resetPerf(): void;
  dispose(): void;
}

/** What the page reads of the renderer's work in progress, and the little it steers. */
export interface PictureWork {
  meshes: {
    setTextureUploadBudget(ms: number): void;
    /** `unseen`: maps nothing at all is shown of yet. */
    loads(): { pending: number; total: number; unseen: number };
    isIdle(): boolean;
    textureWrites(sinceMs: number): TextureUploadFrame[];
  };
  shaders: {
    compilations(): { pending: number; total: number };
    pendingCompilations(): number;
    compilingOnly(which: (label: string) => boolean): boolean;
  };
  quality: { params(id: string, declaration: NonNullable<RenderFeature['quality']>): unknown };
}

export interface PictureTerrain extends RenderFeature {
  readonly debug: {
    setUploadBudget(tiles: number, ms: number): void;
    stats(): { stream: { queued: number; loading: number; uploading: number }; bodies: Record<string, { deepestLevel: number } | undefined> };
    residency(bodyId: string): { wantedLevel: number; residentLevel: number; wanted: number[]; resident: number[] } | null;
    materials(): Record<string, { needed: number; shown: number } | undefined>;
    settledAt(bodyId: string, dir: Vec3): boolean;
    readyTileAt(bodyId: string, latDeg: number, lonDeg: number): { level: number } | null;
  };
  /** Resolves when the body's materials are in, their first `scales` scales (default: all). */
  requestMaterials(bodyId: string, scales?: number): Promise<void>;
  setArriving(on: boolean): void;
}

/** The parts of the picture the game talks to; everything else of it is in `list`. */
export interface PictureFeatures {
  /** In registration order. */
  list: RenderFeature[];
  terrain: PictureTerrain;
  vessels: RenderFeature & { readonly stats: { waiting: number; building: number }; askTextures(vehicleId?: string): Promise<void> };
  site: RenderFeature & { readonly stats: { building: number }; askTextures(siteId?: string, padId?: string): Promise<void> };
  ocean: RenderFeature & { beginNearSea(): void };
  sky: RenderFeature & {
    parts: { flare: boolean; flareGain?: number };
    status(): { starsLoaded: boolean; milkyWayLoaded: boolean; milkyWayFaceSize: number };
    probe(): { completed: number };
  };
  atmosphere: RenderFeature & { status(): { tablesReady: boolean; noiseReady: boolean; coverage: { loaded: number; total: number; refining: number } } };
  cockpit: RenderFeature & { askCabin(layoutId: string): Promise<unknown> };
  cockpitControls: CockpitControls;
  map: MapViewApi;
  packageOf: Record<string, string>;
  /** Ids of the features the title's picture is drawn with: on the menu path they start before the first frame. */
  titlePicture: ReadonlySet<string>;
}

export interface PictureFeatureDeps {
  gpu: GpuHandle;
  defs: DefLibrary;
  terrain: TerrainAuthority;
  tileSource: TileSourceSpec;
  readerReady: Promise<void>;
  memory: MemoryOwner;
  navball: NavballRenderer;
  mfdPainter: MfdPainter;
  uiRoot: HTMLElement;
  /** The map is the program's, not a renderer's chunk's. */
  createMapView: typeof createMapView;
}

export interface PictureDeps {
  canvas: HTMLCanvasElement;
  gpu: GpuHandle;
  defs: DefLibrary;
  settings: AppSettings;
  tileSource: TileSourceSpec;
  /** The page's reader has what it is to answer from (delivery.ts `begin`). */
  readerReady: Promise<void>;
  /** What the page may hold (src/core/memory). */
  memory: MemoryOwner;
  reportError(message: string): void;
}

export interface Picture {
  readonly kind: GraphicsTier;
  readonly renderer: PictureRenderer;
  readonly work: PictureWork;
  /** How the navball is drawn beside this renderer. */
  readonly navball: NavballRendererOptions;
  /** The terrain's uploads a frame when nothing is held for them (`PictureTerrain.debug.setUploadBudget`). */
  readonly uploadBudget: { tiles: number; ms: number };
  features(deps: PictureFeatureDeps): PictureFeatures;
  /** The settings page of a renderer that has nothing to measure; null: `full.startGraphics` makes one. */
  readonly settings: GraphicsHost | null;
  /** The full renderer with what only a measurement of it reads; null for the lite one. */
  readonly full: FullPicture | null;
}

export interface FullPicture {
  readonly renderer: CoreRenderer;
  /** Null before `features` was called. */
  readonly features: GameFeatures | null;
  /** The profile of this adapter (graphics.ts): its waits, and its start when the features are there. */
  prepareGraphics(canvas: HTMLCanvasElement): PreparedGraphics;
  startGraphics(deps: Omit<AppGraphicsDeps, 'renderer'>): Promise<AppGraphics>;
  createBallast(iterations: number): GpuBallast;
}

/** A renderer's chunk. */
export interface PictureModule {
  createPicture(deps: PictureDeps): Promise<Picture>;
}

/**
 * Milliseconds a frame for writing textures that have arrived (the mesh store writes them in pieces of this budget):
 * where frames are watched - the title, a turntable, a transit's camera flight, a flight - and, more, only while a transit
 * holds above its pad, where the picture waits for the craft anyway. The larger one on a turntable puts a craft's full
 * maps in with single frames of twice the display's period.
 */
const WATCHED_TEXTURE_UPLOAD_MS = 2;
const HELD_TRANSIT_TEXTURE_UPLOAD_MS = 8;
/** Seconds the menu stage's cross-fade takes. */
const STAGE_FADE_S = 0.33;

export interface PicturePart extends GamePart {
  readonly renderer: PictureRenderer;
  readonly work: PictureWork;
  readonly full: FullPicture | null;
  /** The render core's making, on the page's clock, and the shader modules it created. */
  readonly made: { readonly from: number; readonly to: number; readonly shaderModules: number };
  /** The navball's one texture: the HUD draws it, the cabin's instrument shows it. */
  readonly navball: NavballRendererImpl;
  /** The render features; not to be asked for before `furnish`. */
  readonly features: PictureFeatures;
  /** The graphics profile of this adapter and the Settings screen's model; null on the direct path and on a page that pins the renderer. */
  readonly graphics: AppGraphics | null;
  readonly ballast: GpuBallast | null;
  /** The terrain's uploads a frame when nothing is held for them. */
  readonly uploadBudget: { readonly tiles: number; readonly ms: number };
  /** Wall time of every feature's start, ms, by id. */
  readonly featureInitMs: Readonly<Record<string, number>>;
  /** Make the features and declare their quality settings; none is started. */
  furnish(g: GameScene): void;
  /** Start one of the features. */
  add(feature: RenderFeature): Promise<void>;
  /** The GPU ballast a page asked for, behind every feature of the game. */
  addBallast(): Promise<void>;
  /** Start them all, one after the other, and wait for their pipelines. */
  startAll(): Promise<void>;
  /** Solve the graphics profile over the declared settings and apply it; what it took, null where the page takes none. */
  startProfile(g: GameScene): Promise<{ from: number; settledAt: number | null; to: number } | null>;
  /** Ids of the started features that report work in progress. */
  busy(started: (id: string) => boolean): string[];
  /** Before the frame's own work: what may be uploaded in it. */
  steer(f: GameFrame): void;
  /** Draw the game's view. */
  frame(f: GameFrame): void;
  fadeStats(): StageFadeStats | null;
}

export async function createPicturePart(g: GameCore, gpu: GpuHandle): Promise<PicturePart> {
  const { canvas, uiRoot, defs, settings, delivery, memory, loading, reportError } = g.deps;
  const onMenuPath = g.deps.menu !== undefined;
  loading.begin('pipelines', { detail: 'render core' });
  const from = performance.now();
  // (A pack that is not the stated one fails the feature that waits for it, with its word.)
  const readerReady = delivery.begin();
  readerReady.catch(() => undefined);
  const picture = await (await g.deps.picture).createPicture({ canvas, gpu, defs, settings, tileSource: delivery.spec, readerReady, memory: memory.owner, reportError });
  const { renderer, work } = picture;
  const made = { from, to: performance.now(), shaderModules: work.shaders.compilations().total };
  g.bootStep('the render core', from);
  work.meshes.setTextureUploadBudget(WATCHED_TEXTURE_UPLOAD_MS);
  let uploadsHeld = false;

  const fit = (): void => {
    const dpr = window.devicePixelRatio || 1;
    const max = gpu.device.limits.maxTextureDimension2D;
    renderer.resize(Math.max(1, Math.min(max, Math.round(canvas.clientWidth * dpr))), Math.max(1, Math.min(max, Math.round(canvas.clientHeight * dpr))));
  };
  fit();
  const resizeObserver = new ResizeObserver(fit);
  resizeObserver.observe(canvas);
  // The canvas has its size: the half second it must stand before a profile is solved for it runs beside the features'
  // starts, and the quality table is asked for with it. A page that pins the renderer for a measurement takes no profile.
  const prepared = onMenuPath && !settings.governorOff && settings.renderScale === null ? (picture.full?.prepareGraphics(canvas) ?? null) : null;

  const navball = createNavballRenderer(gpu, picture.navball);
  renderer.context.resources.publish('ui.navball', navball.view);
  const mfdPainter = createMfdPainter();

  // A change of the menu's stage is a cross-fade, never a cut (stageFade.ts).
  const stageFade = onMenuPath ? createStageFade(canvas, { seconds: STAGE_FADE_S }) : null;
  const ballast = settings.ballast > 0 ? (picture.full?.createBallast(settings.ballast) ?? null) : null;
  const featureInitMs: Record<string, number> = {};
  let features: PictureFeatures | null = null;
  let graphics: AppGraphics | null = null;
  const furnished = (): PictureFeatures => {
    if (!features) throw new Error('the picture has no features yet');
    return features;
  };

  /** Settings > Graphics with the page's other renderer in it: that one is a new page. */
  const tiered = (host: GraphicsHost): GraphicsHost =>
    withTiers(host, picture.kind, window.__ftoGate?.report.tier ?? 'full', (tier) => {
      storeTier(tier, pageStorage());
      g.deps.comeBack.remember(g.flightNow());
      g.leaving = true;
      location.replace(withoutTier(location.href));
    });

  const add = async (f: RenderFeature): Promise<void> => {
    const { list } = furnished();
    const t0 = performance.now();
    // (The core numbers a feature when its start is over: the wrapper states the list's order, whenever that is.)
    await renderer.addFeature(timedFeature(f, g.timings.hook, { order: rankedOrder(f.order, list.indexOf(f)) }));
    featureInitMs[f.id] = performance.now() - t0;
  };
  const addBallast = async (): Promise<void> => {
    if (ballast) await renderer.addFeature(ballast.feature);
  };

  return {
    renderer,
    work,
    full: picture.full,
    made,
    navball,
    ballast,
    uploadBudget: picture.uploadBudget,
    featureInitMs,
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
    },
    add,
    addBallast,
    async startAll() {
      for (const f of furnished().list) await add(f);
      await addBallast();
      await renderer.warm();
    },
    async startProfile(scene) {
      const { menu } = g.deps;
      if (menu && picture.settings) menu.entry.settings.graphics = tiered(picture.settings);
      if (!menu || !prepared) return null;
      const applyFrom = performance.now();
      try {
        graphics = await picture.full!.startGraphics({
          gpu,
          canvas,
          prepared,
          reportError,
          shots: { defs, terrain: scene.terrain, makeSession: (id) => scene.makeSession(id), tiles: delivery.files, packs: delivery.kind === 'pack', fetch: window.fetch.bind(window) },
          // A calibration flies its own short flights in place of the scene: not over a flight that is on.
          cannotCalibrate: () => (scene.snapshot().activeVesselId !== null || g.menu?.owns === false ? 'A flight is on: leave it first, then run the calibration from the menu.' : null),
        });
        menu.entry.settings.graphics = tiered(graphics.host);
      } catch (e) {
        reportError(`graphics: the profile could not be started: ${e instanceof Error ? e.message : String(e)}`);
      }
      const to = performance.now();
      if (prepared.settledAt !== null) performance.measure('app.boot.the graphics profile: the table, the canvas settled (beside the starts)', { start: prepared.from, end: prepared.settledAt });
      g.bootStep('the graphics profile: solved and applied (behind the starts)', applyFrom);
      return { from: prepared.from, settledAt: prepared.settledAt, to };
    },
    busy: (started) => furnished().list.filter((f) => started(f.id) && f.isIdle !== undefined && !f.isIdle()).map((f) => f.id),
    steer() {
      const held = g.menu?.holding ?? false;
      if (held === uploadsHeld) return;
      uploadsHeld = held;
      work.meshes.setTextureUploadBudget(held ? HELD_TRANSIT_TEXTURE_UPLOAD_MS : WATCHED_TEXTURE_UPLOAD_MS);
    },
    frame(f) {
      const { view, menu } = g;
      if (!view) return;
      g.watching?.beforeRender(view.camera);
      furnished().terrain.setArriving(menu?.inTransit ?? false);
      renderer.render(f.shown, view.camera, view.observers, f.realDt);
      // When this frame changed what the menu's stage draws (known once it is drawn), the frame kept from the last one is
      // laid over it and blended away; while a change is pending, this frame is kept - copied now, while it is the
      // canvas's current picture: before the next one is drawn the canvas reads empty. The step back to the live clock is
      // blended the same way: the sun and the ground jump with it.
      if (!stageFade || !menu) return;
      const homing = f.inMenu ? null : (g.embodiment?.friends.homing ?? null);
      if (menu.afterRender() || homing === 'arrived') stageFade.begin();
      else if (menu.stageHeld() || homing === 'away') stageFade.hold();
      else if (menu.stageMayChange() || homing === 'asked') {
        // (A frame that left the canvas as it was has no picture to copy: the one kept before it is still the last seen.)
        if (renderer.canvasDrawn !== false) stageFade.keep();
      }
      else stageFade.idle();
    },
    fadeStats: () => stageFade?.stats() ?? null,
    stop() {
      resizeObserver.disconnect();
      stageFade?.dispose();
      // (A shot that was in flight when the page went: its session is let go with the rest.)
      graphics?.calibration.runner.end();
      graphics?.dispose();
      renderer.dispose();
    },
  };
}
