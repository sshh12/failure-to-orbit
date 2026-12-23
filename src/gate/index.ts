/**
 * The capability gate's entry (frontend-ux 9.1, 9.7). The page starts it BEFORE the main
 * bundle and before any tile request, through the boot module:
 *
 *   <meta name="fto-main" content="/src/app/main.ts" />
 *   <script type="module" src="/src/gate/boot.ts" data-fto-gate></script>
 *
 * In a build tools/server/gatePlugin.ts compiles the gate for old browsers and puts it INTO the page in
 * place of that script element, so the checks start with no request, and writes the main chunk's address
 * into the meta element. The gate imports nothing outside src/gate, and it does not name the program: it
 * loads the address the page states, as a module script, only after a pass.
 *
 * The gate fails open to a PAGE, never to the boot screen:
 *  - a block shows the block page of its reason, and the main bundle is never requested;
 *  - a browser that does not answer `requestAdapter` or `requestDevice` within `GATE_TIMEOUT_MS`, and a check
 *    that throws, show the `deviceFailed` page with Reload and the safe-mode link;
 *  - a main bundle that does not arrive shows "the game could not be loaded" with Reload;
 *  - where no script runs at all (a browser too old to read this, scripts switched off), the page's own boot
 *    screen reveals a line with what the game needs after a few seconds (index.html, CSS only).
 *
 * Page switch: `?safe=1` (start at the Low preset without a calibration: the recovery after a crash). The
 * gate passes it on in `window.__ftoGate.safe`, which `startGraphics` of src/bench honours; the
 * `deviceFailed` page links it. The documents the gate reads are named in the page by
 * `<meta name="fto-status" content="...">` and `<meta name="fto-credits" content="...">`.
 */
import { browserEnv, runGate, type GateEnv, type GateResult } from './checks';
import { showBanner, showBlockPage, showLoadFailed, showRefused, showStartFailed } from './page';
import { refusalWords } from './refusal';
import { contextOf, type CalibrationContext, type GateReport } from './report';

/** What the gate leaves for the app at `window.__ftoGate`. */
export interface GateHandoff {
  report: GateReport;
  warnings: string[];
  /** `?safe=1`: start at the Low preset with no calibration. */
  safe: boolean;
  /** Wall time the checks took, ms. */
  ms: number;
  /** What a calibration made now is stored with (the browser and the display: src/bench/store.ts). */
  context: CalibrationContext;
  /** What tells this adapter from another of the same key (`GraphicsBootInput.adapterTraits` of src/bench); '' when none was read. */
  traits: string;
}

declare global {
  interface Window {
    __ftoGate?: GateHandoff;
  }
}

const meta = (name: string, fallback: string): string => {
  const m = document.querySelector(`meta[name="${name}"]`);
  const v = m ? m.getAttribute('content') : null;
  return v || fallback;
};

/** Load a module by a script element: no `import()` in the gate's text, and a failed load is an event, not a silence. */
function loadModule(url: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.type = 'module';
    s.src = url;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`${url} did not load`));
    document.head.appendChild(s);
  });
}

export interface GateStart {
  /** Loads the main bundle after a pass (default: the module `<meta name="fto-main">` names). */
  loadMain?: () => Promise<unknown>;
  /** The environment the checks read (default: this page's). */
  env?: GateEnv;
}

/** Run the checks; on a pass load the main bundle, on a block show the block page. Resolves with the result; never rejects. */
export async function startGate(opts: GateStart = {}): Promise<GateResult> {
  const t0 = performance.now();
  const safe = /[?&]safe=1(&|$)/.test(location.search);
  const urls = { status: meta('fto-status', '/status.json'), credits: meta('fto-credits', '/defs/visuals/credits.json') };
  let result: GateResult;
  try {
    result = await runGate(opts.env || browserEnv());
  } catch (e) {
    const report = emptyReport();
    report.reason = 'deviceFailed';
    report.reasonText = `The capability check failed: ${e instanceof Error ? e.message : String(e)}`;
    result = { report, missing: [], warnings: [], insecure: false, traits: '' };
  }
  const report = result.report;
  window.__ftoGate = { report, warnings: result.warnings, safe, ms: performance.now() - t0, context: contextOf(report), traits: result.traits };
  document.documentElement.dataset['gate'] = report.pass ? 'pass' : `blocked:${report.reason}`;
  if (!report.pass) {
    showBlockPage(report, urls, result.insecure);
    return result;
  }
  showBanner(result.warnings);
  const failed = async (show: typeof showLoadFailed, message: string): Promise<void> => {
    document.documentElement.dataset['gate'] = 'loadFailed';
    const words = await refusalWords();
    if (words !== null) showRefused(report, words, urls);
    else show(report, message, urls);
  };
  // A program that ARRIVES AND THROWS AS IT STARTS (review 2, finding 9d): until the program has taken the
  // boot screen away (it removes #boot-splash when its own loading screen is up), an uncaught error or an
  // unhandled rejection of the page shows the load-failed page with what was thrown, instead of the boot
  // screen's "Still loading" line. Once the boot screen is gone the program owns its errors.
  const stop = watchStart((message) => void failed(showStartFailed, message));
  try {
    const main = meta('fto-main', '');
    if (opts.loadMain) await opts.loadMain();
    else if (main) await loadModule(main);
    else throw new Error('the page names no program (meta fto-main)');
  } catch (e) {
    stop();
    await failed(showLoadFailed, e instanceof Error ? e.message : String(e));
  }
  return result;
}

/** The boot screen of the page (index.html): the program removes it when it has started. */
const BOOT_SCREEN_ID = 'boot-splash';

/**
 * Watch the page from the pass to the program's start: the first uncaught error or unhandled rejection
 * while the boot screen is still up is told to `failed` (once). Returns the function that ends the watch.
 */
function watchStart(failed: (message: string) => void): () => void {
  let over = false;
  const stop = (): void => {
    over = true;
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
  const told = (what: unknown): void => {
    if (over) return;
    stop();
    // The program has started (its loading screen replaced the boot screen): from here on its errors are its own.
    if (!document.getElementById(BOOT_SCREEN_ID)) return;
    failed(what instanceof Error ? what.message : String(what));
  };
  function onError(e: ErrorEvent): void {
    told(e.error !== undefined && e.error !== null ? e.error : e.message);
  }
  function onRejection(e: PromiseRejectionEvent): void {
    told(e.reason);
  }
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return stop;
}

function emptyReport(): GateReport {
  const dpr = window.devicePixelRatio || 1;
  return {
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
    browser: 'unknown',
    untestedBrowser: false,
    mobile: false,
    displayPx: [Math.round(window.innerWidth * dpr), Math.round(window.innerHeight * dpr)],
    dpr,
    refreshHz: null,
    fingerprint: '',
  };
}
