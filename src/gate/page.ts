/**
 * The block page (frontend-ux 9.7), the page for a program that did not load, and the pass banners. One static
 * template, copy by reason and by operating system: what happened, what to do, Reload and the safe-mode link
 * where they help, a copy-report control (the CapabilityReport as JSON, for bug reports), the live player
 * count from the public status document (`GET /status.json`, `online`), and Credits rendered
 * from the credits section when it is served. No WebGPU, no image, nothing of the main bundle.
 */
import { osOf, type GateOs, type GateReason, type GateReport } from './report';

export interface Copy {
  headline: string;
  body: string;
  steps: string[];
}

/** What the copy depends on beside the report. */
export interface CopyContext {
  os: GateOs;
  /** The page is not a secure context (http): WebGPU is absent for that reason. */
  insecure: boolean;
}

/** "The browser uses the wrong graphics chip", per operating system; null where the system has no such setting. */
export function dualGpuStep(os: GateOs): string | null {
  switch (os) {
    case 'windows':
      return 'On a laptop with two graphics chips: Windows Settings > System > Display > Graphics, choose Chrome or Edge, set it to "High performance", then restart the browser.';
    case 'mac':
      return 'On a MacBook with two graphics chips: System Settings > Battery > Options, turn off "Automatic graphics switching", then restart the browser.';
    case 'linux':
      return 'On a laptop with two graphics chips, start the browser on the dedicated one (for example DRI_PRIME=1 google-chrome, or with the NVIDIA driver __NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia google-chrome).';
    default:
      return null;
  }
}

const driverStep = (os: GateOs): string =>
  os === 'mac' ? 'Update macOS: the graphics driver comes with it.' : os === 'chromeos' ? 'Update ChromeOS: the graphics driver comes with it.' : os === 'linux' ? "Update the graphics driver (a current Mesa, or the vendor's own driver)." : 'Update your graphics driver.';
const ACCELERATION_STEP = 'Open chrome://settings/system (edge://settings/system) and check that "Use graphics acceleration when available" is on; chrome://gpu should then read WebGPU: "Hardware accelerated".';
const CHROME_STEP = 'Use an up-to-date desktop Chrome or Edge: this browser may not offer everything the graphics card can do.';
const steps = (...s: (string | null)[]): string[] => s.filter((x): x is string => x !== null);

/** Headline, explanation and what to do, per reason, browser and operating system. */
export function copyFor(reason: GateReason, report: GateReport, ctx: CopyContext): Copy {
  const os = ctx.os;
  switch (reason) {
    case 'mobile':
      return {
        headline: 'This needs a desktop computer',
        body: 'The universe runs a true-scale solar system and live multiplayer on your graphics card through WebGPU. It is built for desktop Chrome or Edge with a dedicated graphics card. Phones and tablets are not supported.',
        steps: ['Copy the link or e-mail it to yourself, and open it on a desktop computer.'],
      };
    case 'noWebGpu':
      if (ctx.insecure) {
        return {
          headline: 'This page needs a secure connection',
          body: 'The page was opened over http. Browsers offer WebGPU, which the game draws with, only over https.',
          steps: ['Open the https:// address of this page.'],
        };
      }
      return {
        headline: 'Your browser has no WebGPU',
        body: `${report.browser === 'unknown' ? 'This browser' : report.browser} does not offer WebGPU to this page.`,
        steps: report.untestedBrowser
          ? ['Use an up-to-date desktop Chrome or Edge.']
          : os === 'linux'
            ? [
                'On Linux, Chrome does not turn WebGPU on for every graphics driver yet. Open chrome://gpu and look for the WebGPU line.',
                'To turn it on: open chrome://flags, enable "Unsafe WebGPU Support" (#enable-unsafe-webgpu) and "Vulkan" (#enable-vulkan), then restart the browser.',
                driverStep(os),
              ]
            : os === 'chromeos'
              ? [driverStep(os), 'If ChromeOS is current, this Chromebook has no WebGPU: the game needs a computer with a dedicated graphics card.']
              : ['Update Chrome or Edge to the latest version.', ACCELERATION_STEP, driverStep(os)],
      };
    case 'noAdapter':
    case 'fallbackAdapter':
      return {
        headline: 'Your browser is not using a graphics card',
        body: reason === 'noAdapter' ? 'The browser gave this page no graphics adapter.' : 'The browser offers only a software renderer, which cannot run the game.',
        // (A browser whose graphics process ended a few times gives no page a card until it is started again.)
        steps: steps(reason === 'noAdapter' ? 'If the game ran a moment ago: close every window of the browser and open it again.' : null, ACCELERATION_STEP, driverStep(os), dualGpuStep(os)),
      };
    case 'missingFeature':
    case 'lowLimits':
      return {
        headline: 'Your graphics card is missing something this needs',
        body: report.reasonText || '',
        steps: steps(report.untestedBrowser ? CHROME_STEP : null, `${driverStep(os)} Update the browser as well; if neither helps, this graphics card cannot run the game.`, dualGpuStep(os)),
      };
    case 'deviceFailed':
      return {
        headline: 'The graphics device could not be started',
        body: report.reasonText || '',
        steps: steps('Reload the page. If it happens again, close other programs that use the graphics card, or restart the browser.', driverStep(os), dualGpuStep(os), 'Safe mode starts the game on its lowest settings without the graphics calibration.'),
      };
    case 'missingApi':
      return {
        headline: 'Your browser is missing something this needs',
        body: report.reasonText || '',
        steps: ['Use an up-to-date desktop Chrome or Edge, outside a private window.'],
      };
  }
}

/** The page when the gate passed and the program itself did not arrive. */
export function loadFailedCopy(message: string): Copy {
  return {
    headline: 'The game could not be loaded',
    body: `Your computer can run it, but the program did not arrive (${message}).`,
    steps: ['Check the connection and reload the page.', 'If it keeps failing, the game may be in the middle of an update: try again in a minute.'],
  };
}

/** The program arrived and threw as it started (review 2, finding 9d): the same page, saying that and what was thrown. */
export function startFailedCopy(message: string): Copy {
  return {
    headline: 'The game could not be loaded',
    body: `Your computer can run it, but the game stopped as it started: ${message}.`,
    steps: ['Reload the page.', 'If it keeps failing, the game may be in the middle of an update: try again in a minute. "Copy report" holds what your browser reported.'],
  };
}

/** The server's limits turned this computer away: its own sentence says why and until when. */
export function refusedCopy(words: string): Copy {
  return { headline: 'The game could not be loaded', body: words, steps: ['Reload the page then. Your ships are kept.'] };
}

/** The style of the gate's pages (one element, `#fto-gate-style`; a Content-Security-Policy must allow it: tools/server/gatePlugin.ts lists its hash). */
export const GATE_CSS = `
#fto-gate{position:fixed;inset:0;z-index:1000;overflow:auto;background:radial-gradient(120% 90% at 50% 30%,#0c1522 0%,#070b12 55%,#04060a 100%);color:#eef4fb;font:15px/1.5 Bahnschrift,'DIN Alternate','Segoe UI',system-ui,sans-serif}
#fto-gate .w{max-width:46rem;margin:0 auto;padding:12vh 6vw 4rem}
#fto-gate .k{letter-spacing:.24em;color:#55d4ff;font-size:.8rem}
#fto-gate h1{font-size:1.9rem;font-weight:600;margin:.6rem 0 .8rem;text-transform:uppercase;letter-spacing:.04em}
#fto-gate p,#fto-gate li{color:#b9c4d4}
#fto-gate ol{padding-left:1.2rem}
#fto-gate button,#fto-gate a.b{display:inline-block;margin:.4rem .6rem .4rem 0;padding:.45rem 1rem;border:1px solid #55d4ff;background:transparent;color:#eef4fb;font:inherit;letter-spacing:.08em;text-transform:uppercase;text-decoration:none;cursor:pointer}
#fto-gate button:focus-visible,#fto-gate a.b:focus-visible{outline:2px solid #fff;outline-offset:2px}
#fto-gate pre{white-space:pre-wrap;word-break:break-all;background:#0a111b;border:1px solid #1d2a3a;padding:.8rem;color:#9fb0c6;font-size:.8rem}
#fto-gate .live{margin-top:1.4rem;color:#8fe3a8}
#fto-gate .f{margin-top:2.4rem;font-size:.85rem;color:#7d8aa0}
#fto-banner{position:fixed;top:0;left:0;right:0;z-index:1000;display:flex;gap:1rem;align-items:center;justify-content:center;padding:.4rem 1rem;background:#1a2433;color:#eef4fb;font:13px/1.4 'Segoe UI',system-ui,sans-serif}
#fto-banner button{background:transparent;border:1px solid #55d4ff;color:#eef4fb;font:inherit;cursor:pointer}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function addStyle(): void {
  if (document.getElementById('fto-gate-style')) return;
  const s = el('style', GATE_CSS);
  s.id = 'fto-gate-style';
  document.head.appendChild(s);
}

async function copyText(text: string, button: HTMLButtonElement, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const area = el('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  button.textContent = done;
}

/** "live: 1,284 players online" from the public status document; nothing when it does not answer. */
async function showPlayerCount(url: string, line: HTMLElement): Promise<void> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return;
    const doc = (await res.json()) as { online?: unknown };
    if (typeof doc.online !== 'number' || !isFinite(doc.online)) return;
    line.textContent = `live: ${Math.round(doc.online).toLocaleString('en-US')} players online`;
    line.hidden = false;
  } catch (e) {
    line.hidden = true;
  }
}

/** Every string of the credits document, as lines (its layout is the menu's; the block page lists what it holds). */
function creditLines(doc: unknown, out: string[]): void {
  if (typeof doc === 'string') out.push(doc);
  else if (Array.isArray(doc)) for (const x of doc) creditLines(x, out);
  else if (doc && typeof doc === 'object') {
    const parts: string[] = [];
    const nested: unknown[] = [];
    const o = doc as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string') parts.push(v);
      else nested.push(v);
    }
    if (parts.length > 0) out.push(parts.join(' - '));
    for (const n of nested) creditLines(n, out);
  }
}

async function showCredits(url: string, box: HTMLElement): Promise<void> {
  box.textContent = '';
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status}`);
    const lines: string[] = [];
    creditLines(await res.json(), lines);
    const list = el('ul');
    for (const l of lines) list.appendChild(el('li', l));
    box.appendChild(list);
  } catch (e) {
    box.appendChild(el('p', 'The credits could not be loaded.'));
  }
}

export interface BlockPageUrls {
  status: string;
  credits: string;
}

/** This page's address with `safe=1` (the Low preset, no calibration: frontend-ux 9.6). */
export function safeUrl(href: string): string {
  const hash = href.indexOf('#');
  const base = hash >= 0 ? href.slice(0, hash) : href;
  if (/[?&]safe=1(&|$)/.test(base)) return href;
  return base + (base.indexOf('?') >= 0 ? '&' : '?') + 'safe=1' + (hash >= 0 ? href.slice(hash) : '');
}

/** The one template: `key` is the block reason, or 'loadFailed'. */
function showPage(key: GateReason | 'loadFailed', copy: Copy, report: GateReport, urls: BlockPageUrls, insecure: boolean): HTMLElement {
  addStyle();
  const root = el('div');
  root.id = 'fto-gate';
  root.setAttribute('role', 'alert');
  root.dataset['reason'] = key;
  const w = el('div', undefined, 'w');
  root.appendChild(w);
  w.appendChild(el('div', 'FAILURE TO ORBIT', 'k'));
  w.appendChild(el('h1', copy.headline));
  if (copy.body) w.appendChild(el('p', copy.body));
  const list = el('ol');
  for (const s of copy.steps) list.appendChild(el('li', s));
  w.appendChild(list);

  const actions = el('div');
  const link = location.href;
  if (key === 'mobile') {
    const copyLink = el('button', 'Copy link');
    copyLink.onclick = () => void copyText(link, copyLink, 'Link copied');
    actions.appendChild(copyLink);
    const mail = el('a', 'E-mail me the link', 'b');
    mail.href = `mailto:?subject=${encodeURIComponent('Failure to Orbit')}&body=${encodeURIComponent(link)}`;
    actions.appendChild(mail);
  }
  if (key === 'noWebGpu' && insecure) {
    const https = el('a', 'Open over https', 'b');
    https.href = link.replace(/^http:/, 'https:');
    https.dataset['action'] = 'https';
    actions.appendChild(https);
  }
  if (key === 'deviceFailed' || key === 'loadFailed') {
    const reload = el('button', 'Reload');
    reload.dataset['action'] = 'reload';
    reload.onclick = () => location.reload();
    actions.appendChild(reload);
  }
  if (key === 'deviceFailed') {
    const safe = el('a', 'Start in safe mode', 'b');
    safe.href = safeUrl(link);
    safe.dataset['action'] = 'safe';
    actions.appendChild(safe);
  }
  const reportJson = JSON.stringify(report, null, 2);
  const copyReport = el('button', 'Copy report');
  copyReport.dataset['action'] = 'copy-report';
  copyReport.onclick = () => void copyText(reportJson, copyReport, 'Report copied');
  actions.appendChild(copyReport);
  w.appendChild(actions);

  const live = el('div', '', 'live');
  live.hidden = true;
  live.dataset['role'] = 'players';
  w.appendChild(live);
  void showPlayerCount(urls.status, live);

  const details = el('details');
  details.appendChild(el('summary', 'Technical details'));
  details.appendChild(el('pre', reportJson));
  w.appendChild(details);

  const foot = el('div', undefined, 'f');
  const credits = el('button', 'Credits');
  const creditBox = el('div');
  credits.onclick = () => void showCredits(urls.credits, creditBox);
  foot.appendChild(credits);
  foot.appendChild(creditBox);
  w.appendChild(foot);

  const splash = document.getElementById('boot-splash');
  if (splash) splash.remove();
  document.body.appendChild(root);
  document.title = `Failure to Orbit - ${copy.headline}`;
  return root;
}

/** Replace the boot screen with the block page of the report's reason. */
export function showBlockPage(report: GateReport, urls: BlockPageUrls, insecure: boolean): HTMLElement {
  const reason = report.reason!;
  return showPage(reason, copyFor(reason, report, { os: osOf(navigator.userAgent, navigator.platform), insecure }), report, urls, insecure);
}

/** Replace the boot screen with "the game could not be loaded" and Reload (the gate passed; the main bundle did not arrive). */
export function showLoadFailed(report: GateReport, message: string, urls: BlockPageUrls): HTMLElement {
  return showPage('loadFailed', loadFailedCopy(message), report, urls, false);
}

/** Replace the boot screen with "the game could not be loaded" for a program that arrived and threw as it started. */
export function showStartFailed(report: GateReport, message: string, urls: BlockPageUrls): HTMLElement {
  return showPage('loadFailed', startFailedCopy(message), report, urls, false);
}

/** Replace the boot screen with "the game could not be loaded" for a page whose files the server's limits held back. */
export function showRefused(report: GateReport, words: string, urls: BlockPageUrls): HTMLElement {
  return showPage('loadFailed', refusedCopy(words), report, urls, false);
}

/** The non-blocking findings over the game (a small window, no audio, an untested browser), dismissible. */
export function showBanner(warnings: readonly string[]): HTMLElement | null {
  if (warnings.length === 0) return null;
  addStyle();
  const bar = el('div');
  bar.id = 'fto-banner';
  bar.setAttribute('role', 'status');
  bar.appendChild(el('span', warnings.join(' ')));
  const close = el('button', 'Dismiss');
  close.onclick = () => bar.remove();
  bar.appendChild(close);
  document.body.appendChild(bar);
  return bar;
}
