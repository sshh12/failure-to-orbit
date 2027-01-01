/** Settings > Graphics across the two renderers (tier.ts): lite below the full renderer's presets, and the settings of lite itself. */
import type { FrameContext } from '@/core/contracts/render';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { GraphicsChange, GraphicsHost, GraphicsView } from '@/shell';

const LITE = 'lite';
const FULL = 'full';
/** Between two frames of an ordinary display, ms. */
const FRAME_MS = 1000 / 60;

type Pixels = readonly [number, number];
const displayPixels = (): Pixels => [Math.round(window.innerWidth * window.devicePixelRatio), Math.round(window.innerHeight * window.devicePixelRatio)];

function viewOf(preset: string, displayPx: Pixels, internalPx: Pixels): GraphicsView {
  const pixelCap = Math.round((internalPx[0] * internalPx[1]) / 1e5) / 10;
  return {
    preset,
    resolution: { pixelCap, native: internalPx[0] >= displayPx[0], internalPx, floorPx: internalPx, dynamic: false, displayPx, caps: [pixelCap] },
    rows: [],
    estimate: { gpuMs: null, budgetMs: FRAME_MS },
    calibratedWallMs: null,
  };
}

const atLite = (display: Pixels, megapixels: number): Pixels => {
  const k = Math.min(1, Math.sqrt((megapixels * 1e6) / Math.max(display[0] * display[1], 1)));
  return [Math.round(display[0] * k), Math.round(display[1] * k)];
};

/** The lite renderer's settings: one set of numbers, nothing to calibrate. */
export function liteSettings(gpu: GpuHandle, megapixels: number, frame: () => FrameContext | null): GraphicsHost {
  const { report } = gpu;
  const view = (): GraphicsView => {
    const f = frame();
    const display = displayPixels();
    return viewOf(LITE, display, f ? f.renderSize : atLite(display, megapixels));
  };
  return {
    view,
    preview: view,
    presets: [LITE],
    apply: () => Promise.resolve(),
    reset: () => Promise.resolve(),
    adapter: report.description || `${report.vendor} ${report.architecture}`.trim() || 'This device',
    origin: () => 'seed',
    stale: () => [],
    overrides: () => [],
    calibration: { shots: [], seconds: null, run: null, unavailable: 'Lite graphics are the same on every device: there is nothing to measure.' },
  };
}

export interface PictureSettings {
  /** The settings of the renderer in use, and which one that is. */
  host(): GraphicsHost;
  kind(): GraphicsTier;
  /** The best the player can have, and why it is not what the device could draw. */
  best(): GraphicsTier;
  gone(): string | null;
  liteMegapixels: number;
  /** Resolves when the other renderer is on the screen. */
  use(tier: GraphicsTier): Promise<void>;
}

/** One page of settings for the renderer in use, whichever it is, with the other one among its presets where the device can run it. */
export function pictureSettings(o: PictureSettings): GraphicsHost {
  const other = (c: GraphicsChange): GraphicsTier | null => (!('preset' in c) ? null : o.kind() === 'full' && c.preset === LITE ? 'lite' : o.kind() === 'lite' && c.preset === FULL ? 'full' : null);
  return {
    view: () => o.host().view(),
    preview(change) {
      const to = other(change);
      if (!to) return o.host().preview(change);
      const display = displayPixels();
      return viewOf(to, display, to === 'lite' ? atLite(display, o.liteMegapixels) : display);
    },
    get presets() {
      return o.kind() === 'full' ? [LITE, ...o.host().presets] : o.best() === 'full' ? [LITE, FULL] : [LITE];
    },
    apply: (change) => {
      const to = other(change);
      return to ? o.use(to) : o.host().apply(change);
    },
    reset: () => o.host().reset(),
    get adapter() {
      return o.host().adapter;
    },
    origin: () => o.host().origin(),
    stale: () => o.host().stale(),
    overrides: () => o.host().overrides(),
    get calibration() {
      const { calibration } = o.host();
      const gone = o.gone();
      return gone !== null && calibration.run === null ? { ...calibration, unavailable: gone } : calibration;
    },
  };
}
