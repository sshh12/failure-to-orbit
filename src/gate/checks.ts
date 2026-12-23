/**
 * The ordered checks of ARCHITECTURE 24 / frontend-ux 9.1, over an environment that the page reads from the
 * browser and the unit tests build from fakes (tests/unit/bench/gate.test.ts). In order: WebGPU
 * present, an adapter, not a fallback adapter, device creation, support APIs. The first failure is the reason;
 * everything read up to it is in the report. A phone, and an adapter without what the full renderer needs, are no
 * failure: they pass with the tier `lite`. The device the
 * gate creates is destroyed at once (the app acquires its own: src/core/gpu/device.ts).
 *
 * THE GATE NEVER WAITS FOR GOOD: each of its two awaits (`requestAdapter`, `requestDevice`) races
 * `GATE_TIMEOUT_MS`. A GPU process that does not answer (a driver that hangs, a browser that lost its GPU
 * process) ends in the `deviceFailed` page with Reload, never on the boot screen.
 */
import { adapterKeyOf, adapterTraitsOf, browserOf, GATE_MIN_LIMITS, GATE_REQUIRED_FEATURES, gateClassify, isMobile, needsKeyboard, type GateReason, type GateReport, type MobileSignals } from './report';

/** The slice of a GPUAdapter the gate reads. */
export interface GateAdapter {
  readonly features: { has(name: string): boolean; forEach(cb: (name: string) => void): void };
  readonly limits: object;
  readonly info?: { vendor?: string; architecture?: string; device?: string; description?: string; isFallbackAdapter?: boolean };
  /** Older Chrome put it on the adapter. */
  readonly isFallbackAdapter?: boolean;
  requestDevice(desc?: object): Promise<{ destroy(): void }>;
}

export interface GateEnv {
  mobile: MobileSignals;
  /** navigator.gpu, or undefined where the browser has none. */
  gpu: { requestAdapter(opts?: object): Promise<GateAdapter | null> } | undefined;
  brands: readonly { brand: string; version: string }[] | undefined;
  /** Window size and screen size in CSS px, and the device pixel ratio. */
  windowCss: [number, number];
  screenCss: [number, number];
  dpr: number;
  /** window.isSecureContext: WebGPU does not exist on a page served over plain http (except localhost). */
  secureContext: boolean;
  /** Support APIs (check 8): the first three block, audio only warns. */
  apis: { offscreenCanvas: boolean; worker: boolean; indexedDb: boolean; webSocket: boolean; audio: boolean };
  /** What each await of the gate races, ms (default `GATE_TIMEOUT_MS`), and the timer it uses (default setTimeout). */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/** What the gate decided, with what the page shows beside the game when it passes. */
export interface GateResult {
  report: GateReport;
  /** The support APIs the browser lacks. */
  missing: string[];
  /** Non-blocking findings: a small window, no audio, a browser that is not tested, no keyboard. */
  warnings: string[];
  /** The page is not a secure context (the `noWebGpu` page then says so instead of "update the browser"). */
  insecure: boolean;
  /** What tells this adapter from another of the same key (`adapterTraitsOf`); '' when no adapter was read. Stays on the device. */
  traits: string;
}

/** Smallest window the menu is laid out for (frontend-ux 9.1 check 9): below it an overlay, not a block. */
export const MIN_WINDOW_CSS: readonly [number, number] = [1024, 600];

/** How long the gate waits for the browser's answer to `requestAdapter` and to `requestDevice`, each, ms. */
export const GATE_TIMEOUT_MS = 8000;

class GateTimeout extends Error {}

const limitValue = (limits: object, name: string): number | undefined => {
  const v = (limits as Record<string, unknown>)[name];
  return typeof v === 'number' ? v : undefined;
};

export async function runGate(env: GateEnv): Promise<GateResult> {
  const { browser, untested } = browserOf(env.brands, env.mobile.userAgent);
  const displayPx: [number, number] = [Math.round(env.screenCss[0] * env.dpr), Math.round(env.screenCss[1] * env.dpr)];
  const report: GateReport = {
    pass: false,
    reason: null,
    reasonText: null,
    tier: null,
    lacks: [],
    vendor: '',
    architecture: '',
    adapterClass: 'unknown',
    features: [],
    limits: {},
    browser,
    untestedBrowser: untested,
    mobile: isMobile(env.mobile),
    displayPx,
    dpr: env.dpr,
    refreshHz: null,
    fingerprint: '',
  };
  const missing: string[] = [];
  const warnings: string[] = [];
  let key = { vendor: '', architecture: '', device: '', description: '' };
  let traits = '';
  const done = (reason: GateReason | null, text: string | null): GateResult => {
    report.pass = reason === null;
    report.reason = reason;
    if (reason !== null) report.tier = null;
    report.reasonText = text;
    report.fingerprint = adapterKeyOf(key);
    return { report, missing, warnings, insecure: !env.secureContext, traits };
  };
  const timeoutMs = env.timeoutMs === undefined ? GATE_TIMEOUT_MS : env.timeoutMs;
  const setTimer = env.setTimer || ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  /** `p`, or a GateTimeout after `timeoutMs`; `late` gets a value that arrives after the timeout. */
  const race = <T>(p: Promise<T>, late?: (v: T) => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let over = false;
      setTimer(() => {
        over = true;
        reject(new GateTimeout());
      }, timeoutMs);
      p.then(
        (v) => {
          if (over && late) late(v);
          resolve(v);
        },
        (e) => reject(e),
      );
    });
  const seconds = `${Math.round(timeoutMs / 100) / 10} seconds`;
  const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  if (!env.gpu) return done('noWebGpu', env.secureContext ? 'This browser has no WebGPU.' : 'This page was opened over an insecure connection (http), where browsers offer no WebGPU.');
  let adapter: GateAdapter | null = null;
  let compatibility = false;
  try {
    adapter = await race(env.gpu.requestAdapter({ powerPreference: 'high-performance' }));
    if (!adapter) {
      // (Older phones and computers have an adapter of WebGPU's compatibility mode only: enough for the lite renderer.)
      adapter = await race(env.gpu.requestAdapter({ powerPreference: 'high-performance', featureLevel: 'compatibility' }));
      compatibility = true;
    }
  } catch (e) {
    if (e instanceof GateTimeout) return done('deviceFailed', `The browser did not answer the request for a graphics adapter within ${seconds}.`);
    return done('noAdapter', `The browser refused a graphics adapter (${why(e)}).`);
  }
  if (!adapter) return done('noAdapter', 'The browser returned no graphics adapter.');
  const info = adapter.info || {};
  report.vendor = info.vendor || '';
  report.architecture = info.architecture || '';
  key = { vendor: report.vendor, architecture: report.architecture, device: info.device || '', description: info.description || '' };
  report.adapterClass = gateClassify(report.vendor, report.architecture, info.description || '');
  adapter.features.forEach((f) => report.features.push(f));
  report.features.sort();
  const read = adapter;
  traits = adapterTraitsOf(
    (f) => read.features.has(f),
    (name) => limitValue(read.limits, name),
  );
  for (const name of Object.keys(GATE_MIN_LIMITS)) {
    const v = limitValue(adapter.limits, name);
    if (v !== undefined) report.limits[name] = v;
  }
  if (info.isFallbackAdapter === true || adapter.isFallbackAdapter === true) return done('fallbackAdapter', 'The browser offers only a software graphics adapter.');

  // A limit the browser does not name is not judged (acquireGpu does the same: src/core/gpu/device.ts).
  if (report.mobile) report.lacks.push('mobile');
  // Whatever features and limits such an adapter names: the full renderer is given a device of core WebGPU only.
  if (compatibility) report.lacks.push('core');
  for (const f of GATE_REQUIRED_FEATURES) if (!adapter.features.has(f)) report.lacks.push(f);
  for (const name of Object.keys(GATE_MIN_LIMITS)) {
    const have = limitValue(adapter.limits, name);
    if (have !== undefined && have < GATE_MIN_LIMITS[name]!) report.lacks.push(name);
  }
  report.tier = report.lacks.length === 0 ? 'full' : 'lite';

  try {
    const requiredLimits: Record<string, number> = {};
    if (report.tier === 'full') {
      for (const name of Object.keys(GATE_MIN_LIMITS)) {
        const have = limitValue(adapter.limits, name);
        if (have !== undefined) requiredLimits[name] = have;
      }
    }
    // A device that arrives after the timeout is destroyed as well: the gate keeps none.
    const device = await race(adapter.requestDevice({ label: 'gate', requiredFeatures: report.tier === 'full' ? [...GATE_REQUIRED_FEATURES] : [], requiredLimits }), (d) => d.destroy());
    device.destroy();
  } catch (e) {
    if (e instanceof GateTimeout) return done('deviceFailed', `The graphics device was not created within ${seconds}: the browser's graphics process does not answer.`);
    return done('deviceFailed', `The graphics device could not be created (${why(e)}).`);
  }

  const apis: string[] = [];
  if (!env.apis.offscreenCanvas || !env.apis.worker) apis.push('OffscreenCanvas in workers');
  if (!env.apis.indexedDb) apis.push('IndexedDB');
  if (!env.apis.webSocket) apis.push('WebSocket');
  if (apis.length > 0) {
    missing.push(...apis);
    return done('missingApi', `The browser lacks: ${apis.join(', ')}.`);
  }
  if (needsKeyboard(env.mobile)) warnings.push('The game is flown with a keyboard and a mouse: attach them (a touch screen alone cannot fly it).');
  if (!env.apis.audio) warnings.push('This browser has no Web Audio: the game will be silent.');
  if (!report.mobile && (env.windowCss[0] < MIN_WINDOW_CSS[0] || env.windowCss[1] < MIN_WINDOW_CSS[1])) warnings.push(`The window is ${env.windowCss[0]} x ${env.windowCss[1]}; the game is laid out for at least ${MIN_WINDOW_CSS[0]} x ${MIN_WINDOW_CSS[1]}. Enlarge it or go full screen.`);
  if (report.untestedBrowser) warnings.push(`Not tested on this browser (${report.browser}). The game is built for desktop Chrome and Edge.`);
  return done(null, null);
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
    windowCss: [window.innerWidth, window.innerHeight],
    screenCss: scr && scr.width > 0 && scr.height > 0 ? [scr.width, scr.height] : [window.innerWidth, window.innerHeight],
    dpr: window.devicePixelRatio || 1,
    secureContext: window.isSecureContext !== false,
    apis: {
      offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
      worker: typeof Worker !== 'undefined',
      indexedDb: typeof indexedDB !== 'undefined',
      webSocket: typeof WebSocket !== 'undefined',
      audio: typeof AudioContext !== 'undefined',
    },
  };
}
