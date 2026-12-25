/**
 * What the game asks of the renderer it draws with, whichever it is: the full one (fullPicture.ts) or the lite one
 * (litePicture.ts). Each is a chunk of its own; the page's entry asks for the one this page uses beside the program.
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
import type { NavballRendererOptions } from '@/ui';
import type { GpuBallast } from './ballast';
import type { GameFeatures } from './features';
import type { AppGraphics, AppGraphicsDeps, PreparedGraphics } from './graphics';
import type { AppSettings } from './settings';

/** Pictures by name that a page publishes for the renderer to show (the navball, the panels' rectangles). */
export interface PictureResources {
  publish(key: string, value: unknown): void;
  reset(key: string): void;
}

export interface PictureRenderer extends Renderer {
  readonly context: RenderContext;
  readonly resources: PictureResources;
  readonly canvas: HTMLCanvasElement;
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
