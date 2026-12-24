import type { CameraState, LodObserver, PerfSnapshot } from './render';
import type { SimSnapshot } from './sim';

/** What draws the world. The app, the HUD and the map know this and nothing of a renderer. */
export interface Picture {
  readonly kind: 'lite' | 'full';
  /** 'first': can draw something true; 'all': nothing left out. */
  until(what: 'first' | 'all'): Promise<void>;
  resize(cssWidth: number, cssHeight: number, dpr: number): void;
  render(s: SimSnapshot, camera: CameraState, observers: readonly LodObserver[], realDt: number): void;
  /** Lines and markers of the map and guides, drawn over the picture after tone mapping. */
  overlay(lines: LineList): void;
  /** A canvas whose pixels are one of the dynamic screens (instrument panels). */
  screen(slot: number, source: OffscreenCanvas | HTMLCanvasElement): void;
  isIdle(): boolean;
  /** Same numbers from both: frame, script, GPU where timestamps exist, draws, triangles, bytes. */
  perfSnapshot(): PerfSnapshot;
  setQuality(q: PictureQuality): void;
  /** One frame to a blob, `width` pixels wide. */
  still(width: number): Promise<Blob>;
  dispose(): void;
}

/** What a device can bear. Exposure is not here: both renderers share it, so that a hand-over does not change brightness. */
export interface PictureQuality {
  megapixels: number;
  hz: 60 | 30;
  msaa: 1 | 4;
  shadow: 0 | 1024 | 1536 | 2048;
  people: number;
  lamps: number;
  textures: 256 | 512;
}

/** Positions in ROOT, m; colours rgba8; dash in px. At most 16,384 points. */
export interface LineList {
  points: Float64Array;
  colors: Uint32Array;
  runs: { first: number; count: number; width: number; dash: number; occluded: 'hide' | 'dim' | 'no' }[];
}
