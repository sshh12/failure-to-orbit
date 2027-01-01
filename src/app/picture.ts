/**
 * What the game asks of the renderer it draws with, whichever it is: the full one (fullPicture.ts) or the lite one
 * (litePicture.ts). Each is a chunk of its own; the page's entry asks for the one this page uses beside the program.
 *
 * And the part of the game that draws (`createPicturePart`): the renderer on the screen (device/stage.ts), which may become the
 * other one while the game goes on (device/pictures.ts), its settings page, the pace frames are drawn at, and the menu stage's
 * cross-fade. WHOEVER ASKS IT FOR A RENDERER, ITS FEATURES OR ITS NAVBALL ASKS EACH TIME: none of them is kept.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderContext, Renderer, RenderFeature } from '@/core/contracts/render';
import type { ExactFrame } from '@/core/contracts/testApi';
import type { TileSourceSpec } from '@/core/contracts/terrain';
import type { CockpitControls, MfdPainter, NavballRenderer } from '@/core/contracts/ui';
import type { Vec3 } from '@/core/math/vec3';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { MemoryOwner } from '@/core/memory';
import type { createMapView, MapViewApi } from '@/map';
import type { CoreRenderer, TextureUploadFrame } from '@/render/core';
import type { GraphicsHost } from '@/shell';
import type { TerrainAuthority } from '@/terrain';
import type { NavballRendererImpl, NavballRendererOptions } from '@/ui';
import type { GpuBallast } from './ballast';
import { createPictures } from './device/pictures';
import { createPacer } from './device/pacer';
import type { Visits } from './device/seen';
import { createPictureStage, type ProfileTimes } from './device/stage';
import type { Classified, DeviceBudget } from './device/tier';
import type { GameFeatures } from './features';
import type { GameCore, GameFrame, GamePart, GameScene } from './gamePart';
import type { AppGraphics, AppGraphicsDeps, PreparedGraphics } from './graphics';
import type { AppSettings } from './settings';
import { createStageFade, type StageFadeStats } from './stageFade';
import { pictureSettings } from './tierSettings';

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
  /** `targetEv100`: what the meter wants; a picture whose camera or page says how bright it is follows `hint` or `override` instead. */
  exposureInfo(): { ev100: number; targetEv100: number; override: number | null; hint?: { targetEv100: number } | null };
  setDeterministic(on: boolean): void;
  /** Hold the exposure at a value; null: metered. */
  setExposureOverride(ev100: number | null): void;
  renderExact(frames: number, frame: () => void): Promise<ExactFrame>;
  featureOrder(): string[];
  resetPerf(): void;
  /** Every pass of the graphics card's over the last frames, ms; nothing where the browser does not time them. */
  passStats(): Record<string, { p50: number; p99: number; mean: number }>;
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
    /** Shader source goes to the card in portions, one a `turn`; null: all of it at once. The lite renderer has little of it. */
    paceBy?(turn: (() => Promise<void>) | null): void;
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
  vessels: RenderFeature & { readonly stats: { waiting: number; building: number }; askTextures(vehicleId?: string, behind?: boolean): Promise<void> };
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
  /** How much the lite renderer draws on this device. */
  budget: DeviceBudget;
  reportError(message: string): void;
}

/** How fast a renderer keeps up, and what it does about it. */
export interface PicturePace {
  /** Frames a second it is drawn at, at most. */
  readonly hz: number;
  /** A frame is over: when it was, since the one before, the least the display allows between two, and the page's script in it, ms. */
  drawn(frame: { now: number; intervalMs: number; leastMs: number; scriptMs: number }): void;
  /** It draws the least it can and is still too slow. */
  atFloor(): boolean;
  /** It keeps its pace with nothing taken away. */
  steady(): boolean;
  /** What it draws with now, by name. */
  now(): Record<string, number>;
  /** Judge from here on as if nothing were known of the device; the answer puts back what was. */
  apart(): () => void;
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
  readonly pace: PicturePace;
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
  /** Its levels as far as they can be known before the features start, in force when it ends. */
  foreseeGraphics(deps: Pick<AppGraphicsDeps, 'gpu' | 'canvas' | 'prepared'>): Promise<void>;
  startGraphics(deps: Omit<AppGraphicsDeps, 'renderer'>): Promise<AppGraphics>;
  createBallast(iterations: number): GpuBallast;
}

/** A renderer's chunk. */
export interface PictureModule {
  createPicture(deps: PictureDeps): Promise<Picture>;
  /** Asks for what of its program comes later than the module, and has the parts built that it would show first. */
  ahead?(defs: DefLibrary, parts: readonly string[], report: (message: string) => void): Promise<void>;
}

/** What the page can draw with (tier.ts), on what kind of device. */
export interface PictureSource {
  /** The renderer of the first picture, asked for by the page's entry. */
  readonly first: Promise<PictureModule>;
  /** The page goes on to the full renderer by itself; `heldBack`: it would, had that not been too much for the device not long ago. */
  readonly goesOn: boolean;
  readonly heldBack: boolean;
  /** The page may go from one renderer to the other for a reason of the picture's. */
  readonly changes: boolean;
  readonly best: GraphicsTier;
  load(tier: GraphicsTier): Promise<PictureModule>;
  readonly device: Classified;
  readonly visits: Visits;
  /** Another graphics device in place of a lost one, for the lite renderer. */
  regain(): Promise<GpuHandle>;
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
  readonly gpu: GpuHandle;
  /** The first renderer's making, on the page's clock, and the shader modules it created. */
  readonly made: { readonly from: number; readonly to: number; readonly shaderModules: number };
  /** The navball's one texture: the HUD draws it, the cabin's instrument shows it. */
  readonly navball: NavballRendererImpl;
  /** The render features; not to be asked for before `furnish`. */
  readonly features: PictureFeatures;
  /** The graphics profile of this adapter and the Settings screen's model; null on the direct path and on a page that pins the renderer. */
  readonly graphics: AppGraphics | null;
  readonly ballast: GpuBallast | null;
  readonly pace: PicturePace;
  /** The page is without a graphics card, and gets another. */
  readonly blind: boolean;
  /** No renderer is on its way, and none is to come by itself. */
  readonly settled: boolean;
  /** The page can go from one renderer to the other. */
  readonly mayChange: boolean;
  /** Draw with the renderer `tier` without keeping it as the player's choice. Resolves when it is on the screen. */
  trial(tier: GraphicsTier): Promise<void>;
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
  startProfile(g: GameScene): Promise<ProfileTimes | null>;
  /** The pipelines exist; `first`: those of the title's picture. */
  warm(options?: { first?: (label: string) => boolean }): Promise<void>;
  /** Ids of the started features that report work in progress. */
  busy(started: (id: string) => boolean): string[];
  /** The next frame of the game is due at `now`: a device that is drawn thirty frames a second has the others to itself. */
  due(now: number): boolean;
  /** Before the frame's own work: what may be uploaded in it. */
  steer(f: GameFrame): void;
  /** Draw the game's view. */
  frame(f: GameFrame): void;
  /** The frame is over: the page's script took so long in it, ms. */
  drawn(f: GameFrame, scriptMs: number): void;
  /** A frame threw: true when the graphics card was lost under it and the picture comes back by itself. */
  overcomes(): Promise<boolean>;
  fadeStats(): StageFadeStats | null;
}

export async function createPicturePart(g: GameCore, gpu: GpuHandle): Promise<PicturePart> {
  const { canvas, loading, picture: source } = g.deps;
  loading.begin('pipelines', { detail: 'render core' });
  const from = performance.now();
  const first = await createPictureStage(g, await source.first, gpu, canvas);
  g.bootStep('the render core', from);
  document.documentElement.dataset['graphics'] = first.kind;
  const pictures = createPictures({ g, first, make: (module, device, on) => createPictureStage(g, module, device, on) });
  const now = (): Picture => pictures.now.picture;

  // A change of the menu's stage is a cross-fade, never a cut (stageFade.ts).
  const stageFade = g.deps.menu !== undefined ? createStageFade(canvas, () => pictures.now.canvas, { seconds: STAGE_FADE_S }) : null;
  /** The uploads' budget in force, and the renderer it was told. */
  let uploads: { ms: number; of: PictureWork } | null = null;
  const pacer = createPacer();

  return {
    get renderer() {
      return now().renderer;
    },
    get work() {
      return now().work;
    },
    get full() {
      return now().full;
    },
    get gpu() {
      return pictures.now.gpu;
    },
    get navball() {
      return pictures.now.navball;
    },
    get features() {
      return pictures.now.features;
    },
    get graphics() {
      return pictures.now.graphics;
    },
    get ballast() {
      return pictures.now.ballast;
    },
    get pace() {
      return now().pace;
    },
    get blind() {
      return pictures.blind;
    },
    get settled() {
      return pictures.settled;
    },
    get mayChange() {
      return source.changes && pictures.best === 'full';
    },
    trial: (tier) => pictures.trial(tier),
    get uploadBudget() {
      return now().uploadBudget;
    },
    get featureInitMs() {
      return pictures.now.initMs;
    },
    made: first.made,
    furnish(scene) {
      first.furnish(scene);
      pictures.begin(scene);
    },
    add: (f) => pictures.now.add(f),
    addBallast: () => pictures.now.addBallast(),
    async startAll() {
      for (const f of first.features.list) await first.add(f);
      await first.addBallast();
      await first.picture.renderer.warm();
    },
    async startProfile(scene) {
      const times = await first.startProfile(scene);
      const { menu } = g.deps;
      const host = (): GraphicsHost | null => now().settings ?? pictures.now.graphics?.host ?? null;
      if (menu && host()) menu.entry.settings.graphics = pictureSettings({ host: () => host()!, kind: () => now().kind, best: () => pictures.best, gone: () => pictures.gone, liteMegapixels: source.device.budget.megapixels, use: (tier) => pictures.use(tier) });
      return times;
    },
    async warm(options) {
      await first.picture.renderer.warm(options);
      source.visits.note({ pipelinesMs: Math.round(performance.now() - from) });
    },
    busy: (started) => pictures.now.features.list.filter((f) => (pictures.now !== first || started(f.id)) && f.isIdle !== undefined && !f.isIdle()).map((f) => f.id),
    due: (at) => pacer.due(at, g.deterministic ? Infinity : now().pace.hz),
    steer() {
      const { work } = now();
      const ms = g.menu?.holding ? HELD_TRANSIT_TEXTURE_UPLOAD_MS : WATCHED_TEXTURE_UPLOAD_MS;
      if (uploads?.ms === ms && uploads.of === work) return;
      uploads = { ms, of: work };
      work.meshes.setTextureUploadBudget(ms);
    },
    frame(f) {
      const { view, menu } = g;
      if (!view || pictures.blind) return;
      g.watching?.beforeRender(view.camera);
      pictures.now.features.terrain.setArriving(menu?.inTransit ?? false);
      pictures.draw(f, view.camera, view.observers);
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
        if (now().renderer.canvasDrawn !== false) stageFade.keep();
      }
      else stageFade.idle();
    },
    drawn(f, scriptMs) {
      // (What a test draws says nothing of the player's own hours.)
      if (!g.performance?.running) pictures.now.graphics?.frame(f.realDt);
      // (Not the frames of a page that still loads: they say nothing of what the device can draw.)
      const { pace } = now();
      if (!pictures.blind && !loading.active) pace.drawn({ now: f.now, intervalMs: f.displayMs, leastMs: pacer.intervalMs(pace.hz), scriptMs });
    },
    overcomes: () => pictures.overcomes(),
    fadeStats: () => stageFade?.stats() ?? null,
    stop() {
      stageFade?.dispose();
      pictures.stop();
    },
  };
}
