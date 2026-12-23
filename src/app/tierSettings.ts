/** Settings > Graphics across the two renderers (tier.ts): lite below the full renderer's presets, and the page of lite itself. */
import type { FrameContext } from '@/core/contracts/render';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { GraphicsChange, GraphicsHost, GraphicsView } from '@/shell';

const LITE = 'lite';
const FULL = 'full';
/** What the lite renderer draws at (SCENE_PIXELS of src/render/lite), megapixels. */
const LITE_MEGAPIXELS = 1;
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

const atLite = (display: Pixels): Pixels => {
  const k = Math.min(1, Math.sqrt((LITE_MEGAPIXELS * 1e6) / Math.max(display[0] * display[1], 1)));
  return [Math.round(display[0] * k), Math.round(display[1] * k)];
};

/** The lite renderer's page: one set of numbers, nothing to calibrate. */
export function liteSettings(gpu: GpuHandle, frame: () => FrameContext | null): GraphicsHost {
  const { report } = gpu;
  const view = (): GraphicsView => {
    const f = frame();
    const display = displayPixels();
    return viewOf(LITE, display, f ? f.renderSize : atLite(display));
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

/** `host` of the renderer in use, with the other renderer among its presets where the device can run it; `use` takes a page to it. */
export function withTiers(host: GraphicsHost, tier: GraphicsTier, best: GraphicsTier, use: (tier: GraphicsTier) => void): GraphicsHost {
  const presets = tier === 'full' ? [LITE, ...host.presets] : best === 'full' ? [LITE, FULL] : [LITE];
  const other = (c: GraphicsChange): GraphicsTier | null => (!('preset' in c) ? null : tier === 'full' && c.preset === LITE ? 'lite' : tier === 'lite' && c.preset === FULL ? 'full' : null);
  return {
    ...host,
    // (The model of a measured host changes under these: read it when asked.)
    get calibration() {
      return host.calibration;
    },
    presets,
    preview(change) {
      const to = other(change);
      if (!to) return host.preview(change);
      const display = displayPixels();
      return viewOf(to, display, to === 'lite' ? atLite(display) : display);
    },
    apply(change) {
      const to = other(change);
      if (!to) return host.apply(change);
      use(to);
      return Promise.resolve();
    },
    newPage: (change) => {
      const to = other(change);
      if (!to) return null;
      return {
        title: to === 'lite' ? 'Use lite graphics?' : 'Use full graphics?',
        body: [
          to === 'lite' ? 'Lite graphics run on phones and small graphics chips and are easy on a battery.' : 'Full graphics need a dedicated graphics card.',
          'The page loads again. A ship you fly in the shared universe is taken up again; a practice flight is not kept.',
        ],
      };
    },
  };
}
