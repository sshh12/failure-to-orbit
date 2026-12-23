/**
 * WebGPU adapter/device acquisition shared by the app and every lab page.
 *
 * Facts this encodes:
 *  - The HARD failures stay errors: no WebGPU, no adapter, a fallback (software) adapter, and for the full renderer
 *    a missing feature or limit. The lite renderer (`tier`) asks for nothing an adapter may lack, and takes one that has
 *    only WebGPU's compatibility mode. Whether an integrated GPU, an older card or a laptop is enough is NOT decided here:
 * `adapterClass` is a hint from the vendor and architecture tables, and the calibration
 *    on the real renderer decides (src/bench). Production Chrome leaves `adapter.info.description` empty, so
 *    a name test classed every Intel adapter, Arc included, as integrated; the description is used only when
 *    the browser gives one, and never alone against the architecture.
 *  - `powerPreference` is ignored by Chrome on Windows (crbug 369219127): a hybrid laptop may run on the
 *    iGPU; the class says so and the calibration measures it.
 *  - Limits default to the WebGPU minimums unless requested: everything the engine relies on is raised
 *    here and checked, with a clear message when the adapter falls short.
 *  - Uncaptured GPU errors and device loss are surfaced through `onError` (tests fail on any of them).
 * The inline capability gate (src/gate/classify.ts) holds the same table: it imports nothing, and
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

/** Which of the two renderers a device is for: `full` (src/render/core), or `lite` (src/render/lite), which every WebGPU device can run. */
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
  /**
   * Resolves when the device is gone and this page did not let go of it. (The browser's reason does not tell: Safari says
   * 'destroyed' of a device the system took.)
   */
  readonly lost: Promise<GPUDeviceLostInfo>;
  /** The page is done with the device. */
  release(): void;
}

export interface AcquireOptions {
  /** Called for uncaptured GPU errors and device loss. */
  onError?: (message: string) => void;
  /** The renderer the device is for (default `full`). */
  tier?: GraphicsTier;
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
  const lite = opts.tier === 'lite';
  const adapter =
    (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) ??
    (lite ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance', featureLevel: 'compatibility' } as GPURequestAdapterOptions) : null);
  if (!adapter) throw new GpuUnavailableError('No WebGPU adapter was returned by the browser.');

  const pre = describeAdapter(adapter, null);
  if (pre.isFallbackAdapter) {
    throw new GpuUnavailableError(
      'The browser offers only a software (fallback) WebGPU adapter. Update the graphics driver; on a laptop set the browser to ' +
        '"High performance" in Windows Settings > System > Display > Graphics, then restart the browser.',
    );
  }

  const missing = lite ? [] : REQUIRED_FEATURES.filter((f) => !adapter.features.has(f));
  if (missing.length > 0) throw new GpuUnavailableError(`The GPU adapter lacks required WebGPU features: ${missing.join(', ')}`);

  const requiredLimits: Record<string, number> = {};
  const adapterLimits = adapter.limits as unknown as Record<string, number>;
  for (const [name, min] of Object.entries(lite ? {} : MIN_LIMITS)) {
    const have = adapterLimits[name];
    if (have === undefined) continue;
    if (have < min) throw new GpuUnavailableError(`The GPU adapter limit ${name} = ${have} is below the required ${min}.`);
    requiredLimits[name] = have;
  }
  // Take the adapter maximum for a few more limits the tile pools and compute passes benefit from.
  for (const name of lite ? [] : ['maxTextureDimension3D', 'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxUniformBufferBindingSize']) {
    const have = adapterLimits[name];
    if (have !== undefined) requiredLimits[name] = have;
  }

  const requiredFeatures = [...(lite ? [] : REQUIRED_FEATURES), ...(lite ? LITE_FEATURES : OPTIONAL_FEATURES).filter((f) => adapter.features.has(f))];
  const device = await adapter.requestDevice({ label: 'fto-main', requiredFeatures, requiredLimits });

  device.addEventListener('uncapturederror', (ev) => {
    opts.onError?.(`GPU uncaptured error: ${(ev as GPUUncapturedErrorEvent).error.message}`);
  });
  let released = false;
  const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
    void device.lost.then((info) => {
      if (released) return;
      opts.onError?.(`GPU device lost (${info.reason}): ${info.message}`);
      resolve(info);
    });
  });

  const report = describeAdapter(adapter, device);
  return {
    adapter,
    device,
    report,
    adapterClass: classifyAdapter(report),
    canvasFormat: navigator.gpu.getPreferredCanvasFormat(),
    hasFeature: (name) => device.features.has(name),
    lost,
    release() {
      released = true;
      device.destroy();
    },
  };
}
