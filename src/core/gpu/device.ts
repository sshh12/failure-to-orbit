/**
 * WebGPU adapter/device acquisition shared by the app and every lab page.
 *
 * Facts this encodes:
 *  - The HARD failures stay errors: no WebGPU, no adapter, no answer within `ANSWER_MS`. Everything else has a renderer: a
 *    device with what the full one needs is made ready for BOTH (`want: 'best'`), so that one can take over from the other on
 *    it; any other adapter, one of WebGPU's compatibility mode or in software among them, carries the lite one alone, which
 *    asks for nothing an adapter may lack. Whether a card is quick enough for the full one is NOT decided here:
 *    `adapterClass` is a hint from the vendor and architecture tables, and the calibration on the real renderer decides
 *    (src/bench). Production Chrome leaves `adapter.info.description` empty, so the description is used only when the browser
 *    gives one, and never alone against the architecture.
 *  - `powerPreference` is ignored by Chrome on Windows (crbug 369219127): a hybrid laptop may run on the
 *    iGPU; the class says so and the calibration measures it.
 *  - Limits default to the WebGPU minimums unless requested: everything the engine relies on is raised
 *    here and checked, with a clear message when the adapter falls short.
 *  - Uncaptured GPU errors and device loss are surfaced through `onError` (tests fail on any of them); a page that gets over a
 *    loss names `onLoss`.
 * The inline capability gate (src/gate/report.ts) holds the same table: it imports nothing, and
 * tests/unit/bench/gate.test.ts checks that both give the same class for every fixture.
 */
import type { CapabilityReport } from '../contracts/net';
import type { AdapterReport } from '../contracts/testApi';

/** The adapter class of ARCHITECTURE 24: a hint that seeds the preset before the calibration has run. */
export type AdapterClass = CapabilityReport['adapterClass'];

export class GpuUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GpuUnavailableError';
  }
}

/** The two renderers: `full` (src/render/core), and `lite` (src/render/lite), which every WebGPU device can run. */
export type GraphicsTier = 'full' | 'lite';

/** Features the full renderer cannot run without. */
export const REQUIRED_FEATURES: GPUFeatureName[] = ['depth-clip-control'];

/** What the lite renderer uses where the device has it. */
const LITE_FEATURES: GPUFeatureName[] = ['rg11b10ufloat-renderable', 'timestamp-query'];

/** Features used when present (all are present on the target GPU). */
export const OPTIONAL_FEATURES: GPUFeatureName[] = [
  'timestamp-query',
  'rg11b10ufloat-renderable',
  'indirect-first-instance',
  'dual-source-blending',
  'float32-blendable',
  'clip-distances',
  'depth32float-stencil8',
  'shader-f16',
  'bgra8unorm-storage',
];

/** Minimum limits the full renderer is designed around; the device is created with max(adapter, these). */
export const MIN_LIMITS: Partial<Record<keyof GPUSupportedLimits, number>> = {
  maxTextureDimension2D: 8192,
  maxTextureArrayLayers: 2048,
  maxBufferSize: 1 << 27,
  maxStorageBufferBindingSize: 1 << 27,
  maxSampledTexturesPerShaderStage: 32,
  maxStorageBuffersPerShaderStage: 10,
  maxStorageTexturesPerShaderStage: 8,
  maxColorAttachmentBytesPerSample: 64,
  maxBindGroups: 4,
};

export interface GpuHandle {
  adapter: GPUAdapter;
  device: GPUDevice;
  report: AdapterReport;
  /** The class hint of the adapter (`classifyAdapter`); never a reason to refuse it. */
  adapterClass: AdapterClass;
  /** navigator.gpu.getPreferredCanvasFormat() */
  canvasFormat: GPUTextureFormat;
  hasFeature(name: GPUFeatureName): boolean;
  /** What this device can draw with at best. */
  readonly tier: GraphicsTier;
  /** The device is gone and the page did not let go of it; the browser's words. */
  readonly lost: Promise<string>;
  /** Told each time something did not fit in its memory. */
  onOutOfMemory(told: () => void): void;
  /** The page lets go of it. */
  release(): void;
}

/** What makes textures and buffers: the device, or an owner of memory that counts them. */
export type GpuMaker = Pick<GPUDevice, 'createTexture' | 'createBuffer'>;

export interface AcquireOptions {
  /** Called for uncaptured GPU errors and device loss. */
  onError?: (message: string) => void;
  /** Told of a loss in place of `onError`. */
  onLoss?: (message: string) => void;
  /** `best` (the default): ready for the full renderer where the adapter has what it needs; `lite`: for the lite one alone. */
  want?: 'lite' | 'best';
}

/** How long the browser has to answer for an adapter and for a device, each, ms: a graphics process that hangs answers neither. */
const ANSWER_MS = 8000;

function answered<T>(what: string, asked: Promise<T>, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let over = false;
    const timer = setTimeout(() => {
      over = true;
      reject(new GpuUnavailableError(`The browser did not answer the request for a graphics ${what} within ${ANSWER_MS / 1000} seconds.`));
    }, ANSWER_MS);
    asked.then(
      (value) => {
        clearTimeout(timer);
        if (over) late?.(value);
        else resolve(value);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(new GpuUnavailableError(`The browser refused a graphics ${what}: ${e instanceof Error ? e.message : String(e)}`));
      },
    );
  });
}

function describeAdapter(adapter: GPUAdapter, device: GPUDevice | null): AdapterReport {
  const info = adapter.info;
  const limits: Record<string, number> = {};
  const src = (device ?? adapter).limits as unknown as Record<string, unknown>;
  for (const k in src) {
    const v = src[k];
    if (typeof v === 'number') limits[k] = v;
  }
  return {
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
    isFallbackAdapter: Boolean((info as GPUAdapterInfo & { isFallbackAdapter?: boolean }).isFallbackAdapter),
    features: [...(device ?? adapter).features].sort(),
    limits,
  };
}

/**
 * Vendor and architecture tables of the adapter class (frontend-ux 9.2). `adapter.info.vendor` and
 * `.architecture` are what Chrome reports from Dawn's GPU list: src/dawn/gpu_info.json of the Dawn
 * repository, read at revision cf74b1adf2d96d8ce833aad3313f1c5356397c26 (2026-05-05), spelled by its
 * generator (generator/dawn_gpu_info_generator.py, `Name.js_enum_case`: lower case, a hyphen between the
 * words of a name except after a digit: "Gen 12 HP" is `gen-12hp`, "Xe 2 HPG" is `xe-2hpg`, "RDNA 3" is
 * `rdna-3`). The table is matched on the letters and digits alone. tests/unit/bench/gate.test.ts runs every
 * name of that file (fixtures/dawn-gpu-names.json) through this function and through the gate's copy
 * (src/gate/report.ts, which may import nothing).
 *  - NVIDIA: every WebGPU-capable NVIDIA adapter of a desktop browser is a discrete GPU.
 *  - Intel: "Gen 12 HP" (device ids 0x4F00, 0x5600: the Arc A-series) and "Xe 2 HPG" (0xE200: the Arc
 *    B-series) are discrete cards; every other architecture of the file is the graphics of a processor; an
 *    architecture the table does not know is 'unknown' (a middle seed), never integrated.
 *  - AMD: the same architecture names cover desktop cards and processors' graphics (RDNA 3 is the RX 7900 and
 *    the 780M), so AMD is 'unknown' unless the browser gives a description that names the part.
 *  - The system-on-chip vendors and the software rasterisers of the file: integrated.
 * The class only seeds the preset the calibration's one-second probe starts from (src/bench): the
 * measurement decides, whatever the class.
 */
const INTEL_ARCHITECTURES: Readonly<Record<string, 'discrete' | 'integrated'>> = {
  gen7: 'integrated',
  gen8: 'integrated',
  gen9: 'integrated',
  gen11: 'integrated',
  gen12lp: 'integrated',
  gen12hp: 'discrete',
  xelpg: 'integrated',
  xe2lpg: 'integrated',
  xe2hpg: 'discrete',
  xe3lpg: 'integrated',
  xe3lpgxs: 'integrated',
};
const INTEGRATED_VENDORS: Readonly<Record<string, true>> = { apple: true, qualcomm: true, arm: true, 'img-tec': true, broadcom: true, samsung: true, huawei: true, verisilicon: true, google: true, mesa: true, microsoft: true };
/** Only consulted when the browser fills `description` (developer flags, some drivers). */
const INTEGRATED_NAME = /\b(uhd|iris|hd graphics|radeon\(tm\) graphics|radeon graphics|radeon \d{3}m|vega \d+ graphics|swiftshader|llvmpipe|basic render)\b/i;
const DISCRETE_NAME = /\b(arc|geforce|rtx|gtx|quadro|radeon rx|radeon pro)\b/i;

/** The adapter class hint: from the vendor and the architecture, a filled description only refining it. */
export function classifyAdapter(report: Pick<AdapterReport, 'vendor' | 'architecture' | 'description'>): AdapterClass {
  const vendor = report.vendor.toLowerCase();
  const arch = report.architecture.toLowerCase().replace(/[^a-z0-9]/g, '');
  const name = report.description;
  if (vendor === 'nvidia') return 'discrete';
  if (vendor === 'intel') {
    const known = INTEL_ARCHITECTURES[arch];
    if (known) return known;
    if (name && DISCRETE_NAME.test(name)) return 'discrete';
    if (name && INTEGRATED_NAME.test(name)) return 'integrated';
    return 'unknown';
  }
  if (INTEGRATED_VENDORS[vendor] === true) return 'integrated';
  if (name && INTEGRATED_NAME.test(name)) return 'integrated';
  if (name && DISCRETE_NAME.test(name)) return 'discrete';
  return 'unknown';
}

export async function acquireGpu(opts: AcquireOptions = {}): Promise<GpuHandle> {
  if (!('gpu' in navigator) || !navigator.gpu) {
    throw new GpuUnavailableError('WebGPU is not available in this browser.');
  }
  const { gpu } = navigator;
  const ask = (o: object): Promise<GPUAdapter | null> => answered('adapter', gpu.requestAdapter({ powerPreference: 'high-performance', ...o }));
  const core = await ask({});
  const adapter = core ?? (await ask({ featureLevel: 'compatibility' }));
  if (!adapter) throw new GpuUnavailableError('No WebGPU adapter was returned by the browser.');

  const adapterLimits = adapter.limits as unknown as Record<string, number>;
  // (A limit the browser does not name is not judged; the gate does the same.)
  const carriesFull = core !== null && !describeAdapter(adapter, null).isFallbackAdapter && REQUIRED_FEATURES.every((f) => adapter.features.has(f)) && Object.entries(MIN_LIMITS).every(([name, min]) => !(adapterLimits[name]! < min));
  const tier: GraphicsTier = carriesFull && opts.want !== 'lite' ? 'full' : 'lite';

  const requiredLimits: Record<string, number> = {};
  if (tier === 'full') {
    // The adapter's maximum, also of a few more limits the tile pools and compute passes benefit from.
    for (const name of [...Object.keys(MIN_LIMITS), 'maxTextureDimension3D', 'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxUniformBufferBindingSize']) {
      const have = adapterLimits[name];
      if (have !== undefined) requiredLimits[name] = have;
    }
  }
  const wanted = tier === 'full' ? [...new Set([...REQUIRED_FEATURES, ...OPTIONAL_FEATURES, ...LITE_FEATURES])] : LITE_FEATURES;
  const device = await answered('device', adapter.requestDevice({ label: 'fto-main', requiredFeatures: wanted.filter((f) => adapter.features.has(f)), requiredLimits }), (d) => d.destroy());

  const full: (() => void)[] = [];
  device.addEventListener('uncapturederror', (ev) => {
    const { error } = ev as GPUUncapturedErrorEvent;
    opts.onError?.(`GPU uncaptured error: ${error.message}`);
    if (typeof GPUOutOfMemoryError !== 'undefined' && error instanceof GPUOutOfMemoryError) for (const told of full) told();
  });
  // (Safari says 'destroyed' of a device the system took as well: only the page knows whether it was its own doing.)
  let released = false;
  const lost = new Promise<string>((resolve) => {
    void device.lost.then((info) => {
      if (released) return;
      const words = `GPU device lost (${info.reason}): ${info.message}`;
      (opts.onLoss ?? opts.onError)?.(words);
      resolve(words);
    });
  });

  const report = describeAdapter(adapter, device);
  return {
    adapter,
    device,
    report,
    adapterClass: classifyAdapter(report),
    canvasFormat: gpu.getPreferredCanvasFormat(),
    hasFeature: (name) => device.features.has(name),
    tier,
    lost,
    onOutOfMemory: (told) => void full.push(told),
    release() {
      released = true;
      device.destroy();
    },
  };
}
