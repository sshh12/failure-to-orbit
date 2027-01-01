/**
 * What this device can draw the world with, over an environment that the page reads from the browser and the unit tests build
 * from fakes. In order: a secure page, WebGPU, an adapter (of core WebGPU, else of its compatibility mode), what the program
 * runs on. The first that is missing is the reason for `none`; everything read up to it is in the report. An adapter without
 * what the full renderer needs, a phone and an adapter in software are no failure: they get the lite one.
 *
 * NO DEVICE IS MADE HERE: the program makes the one it keeps (src/core/gpu/device.ts), and a failure of that leaves the page
 * where `none` does. THE GATE NEVER WAITS FOR GOOD: `requestAdapter` races `GATE_TIMEOUT_MS`.
 */
import { adapterKeyOf, adapterTraitsOf, browserOf, GATE_MIN_LIMITS, GATE_REQUIRED_FEATURES, gateClassify, isMobile, reasonWords, type GateReason, type GateReport, type MobileSignals } from './report';

/** The slice of a GPUAdapter the gate reads. */
export interface GateAdapter {
  readonly features: { has(name: string): boolean; forEach(cb: (name: string) => void): void };
  readonly limits: object;
  readonly info?: { vendor?: string; architecture?: string; device?: string; description?: string; isFallbackAdapter?: boolean };
  /** Older Chrome put it on the adapter. */
  readonly isFallbackAdapter?: boolean;
}

export interface GateEnv {
  mobile: MobileSignals;
  /** navigator.gpu, or undefined where the browser has none. */
  gpu: { requestAdapter(opts?: object): Promise<GateAdapter | null> } | undefined;
  brands: readonly { brand: string; version: string }[] | undefined;
  /** Screen size in CSS px, and the device pixel ratio. */
  screenCss: [number, number];
  dpr: number;
  /** window.isSecureContext: WebGPU does not exist on a page served over plain http (except localhost). */
  secureContext: boolean;
  /** What the program runs on: without the first two it draws nothing, the others are a warning each. */
  apis: { offscreenCanvas: boolean; worker: boolean; storage: boolean; webSocket: boolean; audio: boolean };
  /** `?safe=1`: the simple picture, whatever the device could do. */
  safe: boolean;
  /** What the wait for an adapter races, ms (default `GATE_TIMEOUT_MS`), and the timer it uses (default setTimeout). */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/** What the gate decided, with what the page shows beside the game. */
export interface GateResult {
  report: GateReport;
  /** One line each, over the game. */
  warnings: string[];
  /** What tells this adapter from another of the same key (`adapterTraitsOf`); '' when no adapter was read. Stays on the device. */
  traits: string;
}

/** How long the gate waits for the browser's answer to `requestAdapter`, ms. */
export const GATE_TIMEOUT_MS = 8000;

class GateTimeout extends Error {}

const limitValue = (limits: object, name: string): number | undefined => {
  const v = (limits as Record<string, unknown>)[name];
  return typeof v === 'number' ? v : undefined;
};

export async function runGate(env: GateEnv): Promise<GateResult> {
  const report: GateReport = {
    result: 'none',
    reason: null,
    reasonText: null,
    lacks: [],
    vendor: '',
    architecture: '',
    adapterClass: 'unknown',
    features: [],
    limits: {},
    browser: browserOf(env.brands, env.mobile.userAgent),
    mobile: isMobile(env.mobile),
    displayPx: [Math.round(env.screenCss[0] * env.dpr), Math.round(env.screenCss[1] * env.dpr)],
    dpr: env.dpr,
    refreshHz: null,
    fingerprint: adapterKeyOf({ vendor: '', architecture: '' }),
  };
  const warnings: string[] = [];
  if (!env.apis.storage) warnings.push('This browser keeps nothing for the page: who you are here is forgotten when it closes.');
  if (!env.apis.webSocket) warnings.push('This browser has no WebSocket: only practice can be flown.');
  if (!env.apis.audio) warnings.push('This browser has no Web Audio: the game will be silent.');
  let traits = '';
  const none = (reason: GateReason, detail = ''): GateResult => {
    report.reason = reason;
    report.reasonText = reasonWords(reason, report.browser, detail, report.mobile);
    return { report, warnings, traits };
  };

  if (!env.gpu) return none(env.secureContext ? 'noWebGpu' : 'insecure');
  const gpu = env.gpu;
  const timeoutMs = env.timeoutMs === undefined ? GATE_TIMEOUT_MS : env.timeoutMs;
  const setTimer = env.setTimer || ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const ask = (opts: object): Promise<GateAdapter | null> =>
    new Promise((resolve, reject) => {
      setTimer(() => reject(new GateTimeout()), timeoutMs);
      gpu.requestAdapter(opts).then(resolve, reject);
    });
  let adapter: GateAdapter | null = null;
  let compatibility = false;
  try {
    adapter = await ask({ powerPreference: 'high-performance' });
    if (!adapter) {
      // (Older phones and computers have an adapter of WebGPU's compatibility mode only: enough for the lite renderer.)
      adapter = await ask({ powerPreference: 'high-performance', featureLevel: 'compatibility' });
      compatibility = true;
    }
  } catch (e) {
    if (e instanceof GateTimeout) return none('noAnswer', `${Math.round(timeoutMs / 100) / 10} seconds`);
    return none('noAdapter');
  }
  if (!adapter) return none('noAdapter');
  const read = adapter;
  const info = read.info || {};
  report.vendor = info.vendor || '';
  report.architecture = info.architecture || '';
  report.fingerprint = adapterKeyOf({ vendor: report.vendor, architecture: report.architecture, device: info.device || '', description: info.description || '' });
  report.adapterClass = gateClassify(report.vendor, report.architecture, info.description || '');
  read.features.forEach((f) => report.features.push(f));
  report.features.sort();
  traits = adapterTraitsOf(
    (f) => read.features.has(f),
    (name) => limitValue(read.limits, name),
  );
  for (const name of Object.keys(GATE_MIN_LIMITS)) {
    const v = limitValue(read.limits, name);
    if (v !== undefined) report.limits[name] = v;
  }
  if (!env.apis.offscreenCanvas || !env.apis.worker) return none('missingApi', 'OffscreenCanvas in workers');

  if (env.safe) report.lacks.push('safe');
  if (report.mobile) report.lacks.push('mobile');
  if (info.isFallbackAdapter === true || read.isFallbackAdapter === true) {
    report.lacks.push('software');
    warnings.push('The browser draws without the graphics card, which is slow. Turn on graphics acceleration in its settings, or update the graphics driver.');
  }
  // Whatever features and limits such an adapter names: the full renderer is given a device of core WebGPU only.
  if (compatibility) report.lacks.push('core');
  for (const f of GATE_REQUIRED_FEATURES) if (!read.features.has(f)) report.lacks.push(f);
  // A limit the browser does not name is not judged (acquireGpu does the same: src/core/gpu/device.ts).
  for (const name of Object.keys(GATE_MIN_LIMITS)) {
    const have = report.limits[name];
    if (have !== undefined && have < GATE_MIN_LIMITS[name]!) report.lacks.push(name);
  }
  report.result = report.lacks.length === 0 ? 'full' : 'lite';
  return { report, warnings, traits };
}

/** Whether the page may keep anything: a browser that blocks storage throws as it is touched. */
function keeps(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && window.localStorage !== null;
  } catch (e) {
    return false;
  }
}

/** The environment of the page this runs in. */
export function browserEnv(): GateEnv {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean; brands?: { brand: string; version: string }[] }; gpu?: GateEnv['gpu'] };
  const uaData = nav.userAgentData;
  const media = (q: string): boolean => typeof window.matchMedia === 'function' && window.matchMedia(q).matches;
  const scr = window.screen;
  return {
    mobile: {
      userAgent: nav.userAgent,
      uaDataMobile: uaData ? uaData.mobile : undefined,
      platform: nav.platform,
      maxTouchPoints: nav.maxTouchPoints || 0,
      coarsePointer: media('(pointer: coarse)'),
      anyFinePointer: media('(any-pointer: fine)'),
    },
    gpu: 'gpu' in nav && nav.gpu ? nav.gpu : undefined,
    brands: uaData ? uaData.brands : undefined,
    screenCss: scr && scr.width > 0 && scr.height > 0 ? [scr.width, scr.height] : [window.innerWidth, window.innerHeight],
    dpr: window.devicePixelRatio || 1,
    secureContext: window.isSecureContext !== false,
    apis: {
      offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
      worker: typeof Worker !== 'undefined',
      storage: keeps(),
      webSocket: typeof WebSocket !== 'undefined',
      audio: typeof AudioContext !== 'undefined',
    },
    safe: /[?&]safe=1(&|$)/.test(window.location.search),
  };
}
