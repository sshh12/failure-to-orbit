/**
 * The page for a program that did not load or did not start, and the warnings over the game. One static template: what
 * happened, what to do, Reload, a copy-report control (the CapabilityReport as JSON, for bug reports), the live player
 * count from the public status document (`GET /status.json`, `online`), and Credits rendered from the credits section when
 * it is served. No WebGPU, no image, nothing of the main bundle.
 */
import type { GateReport } from './report';

export interface Copy {
  headline: string;
  body: string;
  steps: string[];
}

/** What the device has to do with it: nothing, or the reason why it would have drawn nothing anyway. */
const deviceWords = (report: GateReport): string => (report.reasonText === null ? '' : ` ${report.reasonText}`);

/** The program did not arrive. */
export function loadFailedCopy(report: GateReport, message: string): Copy {
  return {
    headline: 'The game could not be loaded',
    body: `The program did not arrive (${message}).${deviceWords(report)}`,
    steps: ['Check the connection and reload the page.', 'If it keeps failing, the game may be in the middle of an update: try again in a minute.'],
  };
}

/** The program arrived and threw as it started. */
export function startFailedCopy(report: GateReport, message: string): Copy {
  return {
    headline: 'The game could not be loaded',
    body: `The game stopped as it started: ${message}.${deviceWords(report)}`,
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
#fto-gate button{display:inline-block;margin:.4rem .6rem .4rem 0;padding:.45rem 1rem;border:1px solid #55d4ff;background:transparent;color:#eef4fb;font:inherit;letter-spacing:.08em;text-transform:uppercase;cursor:pointer}
#fto-gate button:focus-visible{outline:2px solid #fff;outline-offset:2px}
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

/** Every string of the credits document, as lines (its layout is the menu's; this page lists what it holds). */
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

export interface PageUrls {
  status: string;
  credits: string;
}

/** The one template. */
function showPage(copy: Copy, report: GateReport, urls: PageUrls): HTMLElement {
  addStyle();
  const root = el('div');
  root.id = 'fto-gate';
  root.setAttribute('role', 'alert');
  const w = el('div', undefined, 'w');
  root.appendChild(w);
  w.appendChild(el('div', 'FAILURE TO ORBIT', 'k'));
  w.appendChild(el('h1', copy.headline));
  if (copy.body) w.appendChild(el('p', copy.body));
  const list = el('ol');
  for (const s of copy.steps) list.appendChild(el('li', s));
  w.appendChild(list);

  const actions = el('div');
  const reload = el('button', 'Reload');
  reload.dataset['action'] = 'reload';
  reload.onclick = () => location.reload();
  actions.appendChild(reload);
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

/** Replace the boot screen: the program did not arrive. */
export function showLoadFailed(report: GateReport, message: string, urls: PageUrls): HTMLElement {
  return showPage(loadFailedCopy(report, message), report, urls);
}

/** Replace the boot screen: the program arrived and threw as it started. */
export function showStartFailed(report: GateReport, message: string, urls: PageUrls): HTMLElement {
  return showPage(startFailedCopy(report, message), report, urls);
}

/** Replace the boot screen: the server's limits held back the page's files. */
export function showRefused(report: GateReport, words: string, urls: PageUrls): HTMLElement {
  return showPage(refusedCopy(words), report, urls);
}

/** The warnings over the game, dismissible. */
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
