/**
 * The capability gate's pure part: the report, the words for a device that draws nothing, the adapter class, the
 * mobile rule, the browser family and the two keys of the stored graphics settings.
 * The gate runs before the main bundle, so it imports NOTHING (tools/dev/boundaries.test.ts): the full renderer's
 * features and limits and the class table are copies of src/core/gpu/device.ts, and
 * tests/unit/bench/gate.test.ts holds the two equal, and this report assignable to the contract's
 * `CapabilityReport` (src/core/contracts/net.ts).
 */

/** Why the device draws no picture (the contract's `CapabilityReport.reason`). */
export type GateReason = 'noWebGpu' | 'insecure' | 'noAdapter' | 'noAnswer' | 'missingApi' | 'checkFailed';

/** What the device can draw the world with at best: nothing, the lite renderer, or the full one. */
export type GateVerdict = 'none' | 'lite' | 'full';

/** Structurally the contract's `CapabilityReport` (net.ts). Only vendor, architecture, browser and the reason may leave the client. */
export interface GateReport {
  result: GateVerdict;
  /** Set with `none` alone; `reasonText` is the player's sentence. */
  reason: GateReason | null;
  reasonText: string | null;
  /** What keeps the device from the full renderer: features and limits by their names, 'mobile', 'software', 'core' (an adapter of WebGPU's compatibility mode only), 'safe' (the page asks for the simple picture). */
  lacks: string[];
  vendor: string;
  architecture: string;
  adapterClass: 'discrete' | 'integrated' | 'unknown';
  features: string[];
  limits: Record<string, number>;
  browser: string;
  mobile: boolean;
  /** The screen's CSS size times the device pixel ratio (the display in device pixels at 100 % page zoom; under page zoom Chromium scales the ratio, so this moves with it: `contextOf` divides it out). */
  displayPx: [number, number];
  dpr: number;
  refreshHz: number | null;
  /** The key the graphics settings are stored under: the ADAPTER only (`adapterKeyOf`). */
  fingerprint: string;
}

/** What the full renderer needs, copy of REQUIRED_FEATURES (src/core/gpu/device.ts); a device without it gets the lite one. */
export const GATE_REQUIRED_FEATURES = ['depth-clip-control'] as const;

/** Copy of MIN_LIMITS (src/core/gpu/device.ts). */
export const GATE_MIN_LIMITS: Readonly<Record<string, number>> = {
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

// ------------------------------------------------------------------------------------- the adapter class
//
// Copy of the class table of src/core/gpu/device.ts (`classifyAdapter`). `adapter.info.vendor` and
// `.architecture` are what Chrome reports from Dawn's GPU list: src/dawn/gpu_info.json of the Dawn
// repository, read at revision cf74b1adf2d96d8ce833aad3313f1c5356397c26 (2026-05-05), spelled by its
// generator (generator/dawn_gpu_info_generator.py, `Name.js_enum_case`: lower case, a hyphen between the
// words of a name except after a digit: "Gen 12 HP" is `gen-12hp`, "Xe 2 HPG" is `xe-2hpg`, "RDNA 3" is
// `rdna-3`, "Img Tec" is `img-tec`). The table is matched on the letters and digits alone, so a spelling
// with the hyphens elsewhere still finds its row.

/**
 * Intel architectures of that file, by class. "Gen 12 HP" (device ids 0x4F00, 0x5600) is the Arc A-series
 * and "Xe 2 HPG" (0xE200) the Arc B-series: discrete cards. Every other one is the graphics of a processor.
 * An Intel architecture that is not a key here is 'unknown' (a middle seed), never integrated.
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
/** Vendors whose every adapter is the graphics of a system-on-chip, or a software rasteriser (the file's vendor names). */
const INTEGRATED_VENDORS: Readonly<Record<string, true>> = { apple: true, qualcomm: true, arm: true, 'img-tec': true, broadcom: true, samsung: true, huawei: true, verisilicon: true, google: true, mesa: true, microsoft: true };
/** Only consulted when the browser fills `description` (developer flags, some drivers). */
const INTEGRATED_NAME = /\b(uhd|iris|hd graphics|radeon\(tm\) graphics|radeon graphics|radeon \d{3}m|vega \d+ graphics|swiftshader|llvmpipe|basic render)\b/i;
const DISCRETE_NAME = /\b(arc|geforce|rtx|gtx|quadro|radeon rx|radeon pro)\b/i;

/**
 * The adapter class hint: the same rules as `classifyAdapter` of src/core/gpu/device.ts.
 *  - NVIDIA: every WebGPU-capable NVIDIA adapter of a desktop browser is a discrete GPU.
 *  - Intel: by the architecture table; then a filled description; else 'unknown'.
 *  - AMD: the same architecture names cover desktop cards and processors' graphics (RDNA 3 is the RX 7900 and
 *    the 780M), so AMD is 'unknown' unless a filled description names the part.
 *  - The system-on-chip vendors and the software rasterisers: integrated.
 * The class only seeds the preset the one-second probe starts from (src/bench/calibration.ts): the
 * measurement decides, whatever the class.
 */
export function gateClassify(vendor: string, architecture: string, description: string): GateReport['adapterClass'] {
  const v = vendor.toLowerCase();
  const a = architecture.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (v === 'nvidia') return 'discrete';
  if (v === 'intel') {
    const known = INTEL_ARCHITECTURES[a];
    if (known) return known;
    if (description && DISCRETE_NAME.test(description)) return 'discrete';
    if (description && INTEGRATED_NAME.test(description)) return 'integrated';
    return 'unknown';
  }
  if (INTEGRATED_VENDORS[v] === true) return 'integrated';
  if (description && INTEGRATED_NAME.test(description)) return 'integrated';
  if (description && DISCRETE_NAME.test(description)) return 'discrete';
  return 'unknown';
}

// --------------------------------------------------------------------------------------- the mobile rule

/** What the mobile rule reads (frontend-ux 9.1 check 1, fact 3). */
export interface MobileSignals {
  userAgent: string;
  /** navigator.userAgentData?.mobile (undefined where the browser has no client hints). */
  uaDataMobile: boolean | undefined;
  platform: string;
  maxTouchPoints: number;
  /** matchMedia('(pointer: coarse)') and matchMedia('(any-pointer: fine)'). */
  coarsePointer: boolean;
  anyFinePointer: boolean;
}

const MOBILE_UA = /\b(Android|iPhone|iPod|iPad|Mobile|Windows Phone|webOS|BlackBerry|Opera Mini|IEMobile)\b/;

/** A touch screen is the only pointer (no mouse, no trackpad). */
const touchOnly = (s: MobileSignals): boolean => s.coarsePointer && !s.anyFinePointer;

/**
 * A desktop operating system on a desktop processor: Windows, ChromeOS, or Linux that is not on an ARM chip
 * (Android's "desktop site" mode sends a Linux desktop user agent, but its `navigator.platform` stays ARM).
 */
function desktopSystem(s: MobileSignals): boolean {
  if (/\b(CrOS|Windows NT)\b/.test(s.userAgent) || /^Win/i.test(s.platform)) return true;
  if (/^Mac/i.test(s.platform) || /\bMac OS X\b/.test(s.userAgent)) return false;
  return (/Linux|X11/i.test(s.platform) || /\b(Linux|X11)\b/.test(s.userAgent)) && !/arm|aarch64/i.test(s.platform);
}

/**
 * Phone or tablet: the client hint, then the user-agent patterns, then iPadOS (a desktop user agent on
 * 'MacIntel' with a touch screen), then a touch screen as the only pointer on anything that is not a desktop
 * operating system. WebGPU being present says nothing: Chrome on Android and iPadOS Safari 26 have it.
 *
 * A Windows 2-in-1 with its keyboard detached, and a Chromebook folded into tablet mode, are desktop
 * computers without their keyboard, not phones: thumbs fly there too.
 */
export function isMobile(s: MobileSignals): boolean {
  if (s.uaDataMobile === true) return true;
  if (MOBILE_UA.test(s.userAgent)) return true;
  if (s.platform === 'MacIntel' && s.maxTouchPoints > 1) return true;
  return touchOnly(s) && !desktopSystem(s);
}

/** Browser family and major version from the client hints, or the user agent. */
export function browserOf(brands: readonly { brand: string; version: string }[] | undefined, userAgent: string): string {
  const list = brands || [];
  for (const [brand, name] of [['Microsoft Edge', 'Edge'], ['Google Chrome', 'Chrome']] as const) for (const b of list) if (b.brand === brand) return `${name} ${b.version}`;
  for (const b of list) if (!/not.?a.?brand|chromium/i.test(b.brand)) return `${b.brand} ${b.version}`;
  const m = /\b(Edg|Chrome|Firefox|Version)\/(\d+)/.exec(userAgent);
  if (!m) return 'unknown';
  return `${m[1] === 'Edg' ? 'Edge' : m[1] === 'Version' ? 'Safari' : m[1]} ${m[2]}`;
}

/** First versions with WebGPU, where a later one that has none is held back by its settings or its driver. */
const HAS_WEBGPU_FROM: Readonly<Record<string, number>> = { Chrome: 121, Edge: 121, Safari: 26 };

/** Why there is no picture, as a player reads it: what is missing and the one thing that helps. */
export function reasonWords(reason: GateReason, browser: string, detail: string, mobile: boolean): string {
  switch (reason) {
    case 'insecure':
      return 'This page was opened over http, where browsers have no WebGPU. Open its https address to see the game.';
    case 'noWebGpu': {
      const [family, version] = browser.split(' ');
      const from = HAS_WEBGPU_FROM[family || ''];
      if (from !== undefined && Number(version) >= from)
        return mobile ? 'This browser keeps WebGPU from the page. Update the browser and the system of this device, then try again.' : 'This browser keeps WebGPU from the page. Turn on graphics acceleration in its settings, or update the graphics driver.';
      return 'This browser has no WebGPU. Chrome 121 or Safari 26 and later have it.';
    }
    case 'noAdapter':
      if (mobile) return 'The browser gives this page no graphics chip. Close every tab and open the page again; if that does not help, update the browser and the system of this device.';
      return 'The browser gives this page no graphics card. Close every window of the browser and open it again; if that does not help, update the graphics driver.';
    case 'noAnswer':
      return `The graphics of this browser did not answer within ${detail}. Close every window of the browser and open it again.`;
    case 'missingApi':
      return `This browser lacks ${detail}. Chrome 121 or Safari 26 and later have it.`;
    case 'checkFailed':
      return `This device could not be looked at (${detail}). Load the page again.`;
  }
}

/**
 * A 64-bit hash of a string as 16 hex digits: two 32-bit FNV-1a lanes with different offsets. Written with
 * Math.imul and no BigInt, and no `?.` and no `??` anywhere in the gate's sources (the build compiles the gate
 * for old browsers, tools/server/gatePlugin.ts; the development page serves these files as they are).
 */
export function hash64(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (a >>> 15);
  }
  const hex = (x: number): string => ('00000000' + (x >>> 0).toString(16)).slice(-8);
  return hex(a) + hex(b);
}

/**
 * The key the graphics settings are stored under: the ADAPTER and nothing else (vendor, architecture, and the
 * device and description where the browser fills them). A new browser version, another window size, page
 * zoom or another display never changes it, so the player's own settings are never lost to one of them; a
 * laptop that switches between two GPUs has two keys and keeps both sets. (frontend-ux 9.6 listed features,
 * limits, the browser's major version, a display bucket and dpr in the key: review finding 4 showed what
 * that costs, and the lead decided on the adapter alone.)
 */
export function adapterKeyOf(a: { vendor: string; architecture: string; device?: string; description?: string }): string {
  return hash64(['adapter', a.vendor.toLowerCase(), a.architecture.toLowerCase(), (a.device || '').toLowerCase(), (a.description || '').toLowerCase()].join('|'));
}

/**
 * The limits and features that tell one adapter from another of the same key (review 2, finding 5: a
 * laptop's integrated and discrete part of one family report the same vendor and architecture, and a stock
 * Chrome fills neither `device` nor `description`). All of them are what WebGPU exposes to any page, without
 * a permission. FIXED LISTS, so that a feature a later browser adds does not move the digest:
 *  - every limit of the WebGPU specification that scales with the adapter's memory or its shader stage
 *    counts (texture sizes, buffer and binding sizes, per-stage counts, compute workgroup sizes);
 *  - the optional features that are a property of the hardware or its driver (the compressed texture
 *    families, 16-bit floats in shaders, float blending and filtering, dual-source blending, ...).
 * Chrome buckets limits into tiers, so two adapters of one family can still read alike: the stored record's
 * own one-second probe covers that case (src/bench/boot.ts `storeProbeCheck`).
 */
export const TRAIT_LIMITS: readonly string[] = [
  'maxTextureDimension1D',
  'maxTextureDimension2D',
  'maxTextureDimension3D',
  'maxTextureArrayLayers',
  'maxBindGroups',
  'maxBindingsPerBindGroup',
  'maxDynamicUniformBuffersPerPipelineLayout',
  'maxDynamicStorageBuffersPerPipelineLayout',
  'maxSampledTexturesPerShaderStage',
  'maxSamplersPerShaderStage',
  'maxStorageBuffersPerShaderStage',
  'maxStorageTexturesPerShaderStage',
  'maxUniformBuffersPerShaderStage',
  'maxUniformBufferBindingSize',
  'maxStorageBufferBindingSize',
  'maxVertexBuffers',
  'maxBufferSize',
  'maxVertexAttributes',
  'maxVertexBufferArrayStride',
  'maxInterStageShaderVariables',
  'maxColorAttachments',
  'maxColorAttachmentBytesPerSample',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxComputeWorkgroupSizeX',
  'maxComputeWorkgroupSizeY',
  'maxComputeWorkgroupSizeZ',
  'maxComputeWorkgroupsPerDimension',
];
export const TRAIT_FEATURES: readonly string[] = [
  'bgra8unorm-storage',
  'clip-distances',
  'depth-clip-control',
  'depth32float-stencil8',
  'dual-source-blending',
  'float32-blendable',
  'float32-filterable',
  'indirect-first-instance',
  'rg11b10ufloat-renderable',
  'shader-f16',
  'subgroups',
  'texture-compression-astc',
  'texture-compression-astc-sliced-3d',
  'texture-compression-bc',
  'texture-compression-bc-sliced-3d',
  'texture-compression-etc2',
  'timestamp-query',
];

/** The digest of an adapter's traits: `has` its features, `limit` its limits by name (undefined: the browser does not name it). */
export function adapterTraitsOf(has: (feature: string) => boolean, limit: (name: string) => number | undefined): string {
  const parts: string[] = ['traits'];
  for (let i = 0; i < TRAIT_LIMITS.length; i++) {
    const v = limit(TRAIT_LIMITS[i]!);
    parts.push(v === undefined ? '-' : String(v));
  }
  for (let i = 0; i < TRAIT_FEATURES.length; i++) parts.push(has(TRAIT_FEATURES[i]!) ? '1' : '0');
  return hash64(parts.join('|'));
}

/**
 * What a calibration was measured under, beside the adapter: the browser family and major version and the
 * display's size in half-stop buckets. A stored calibration whose context differs from today's is STALE: it
 * is offered again (src/bench/store.ts `staleReasons`), never forced, and what is applied does not change.
 *
 * THE DISPLAY IS THE SCREEN IN CSS PIXELS AS CHROMIUM REPORTS THEM (review 2, finding 6). Under page zoom
 * Chromium keeps `screen.width` and `screen.height` and multiplies `devicePixelRatio` by the zoom, so the
 * screen times the ratio (what this bucket was made of) moved with the zoom: 1440p at 125 % read as a larger
 * display and the player was told the display had changed. `report.displayPx` is the screen times the
 * ratio; divided by the ratio again it is the screen, which the zoom does not move. (What the bucket no
 * longer sees is the operating system's own scale, which changes the ratio and the screen together; the
 * pixel count that matters to a profile is the CANVAS, which a record now carries: store.ts `canvasPx`.
 * Firefox shrinks the screen under zoom instead; it is not a browser the game runs in.)
 */
export interface CalibrationContext {
  /** 'Chrome 142'. */
  browser: string;
  /** round(2 x log2(screen width x height in CSS pixels)): 1920 x 1080 is 42, 2560 x 1440 is 44, 3840 x 2160 is 46. */
  displayBucket: number;
}

export function contextOf(r: Pick<GateReport, 'browser' | 'displayPx' | 'dpr'>): CalibrationContext {
  const m = /(\d+)/.exec(r.browser);
  const family = r.browser.split(' ')[0] || 'unknown';
  const dpr = r.dpr > 0 ? r.dpr : 1;
  const screen = (r.displayPx[0] / dpr) * (r.displayPx[1] / dpr);
  return { browser: `${family} ${m ? m[1] : '0'}`, displayBucket: Math.round(2 * Math.log2(Math.max(1, screen))) };
}
