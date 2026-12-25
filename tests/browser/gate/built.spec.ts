/**
 * The BUILT page in real Chrome (review findings 1, 2 and 15; lead decision 1). The production client is
 * built in memory (builtPage.ts: nothing is written) and served to the browser by fulfilling its requests
 * from that build: the page and its chunks from memory, everything else (the definitions, the tiles, the
 * static assets) from the harness's page server.
 *  - a pass: before the gate has decided the page asks for its early requests (the menu, the first type faces) and
 *    nothing else, and the program boots;
 *  - a phone: the block page, and not one request beside those;
 *  - a graphics process that never answers: the deviceFailed page with Reload;
 *  - the program's chunk does not arrive: "the game could not be loaded" with Reload;
 *  - the program arrives and throws as it starts: the same page, with what was thrown (review 2, finding 9d);
 *  - WHAT A CONTENT-SECURITY-POLICY MUST ALLOW (review 2, finding 9c): a session of the app (the scripted
 *    pilot from the loading screen to the lift-off, the map and the menu opened) under the policy stated for
 *    the gate, REPORT-ONLY, with every violation collected (the document's events and the reports of the
 *    workers); the policy the GAME needs is the stated one plus what was violated, and a second session
 *    under THAT policy, ENFORCED, must fly with no violation. Output: out/capability-settings/csp.json.
 * Pictures: out/screens/capability-settings/gate-built-*.png (looked at).
 */
import fs from 'node:fs';
import path from 'node:path';
import { devices, type BrowserContext } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';
import { buildClientInMemory, contentTypeOf, earlyOf, FORBIDDEN, type BuiltClient } from './builtPage';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const ISOLATION = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };

let built: BuiltClient;
test.beforeAll(async () => {
  built = await buildClientInMemory(ROOT);
});

/** Serve the build to this context; `fail` names files of the build that do not arrive; `o.headers` go on every file of the build, `o.body` replaces a file's content. Returns the paths asked for, in order. */
async function serveBuild(context: BrowserContext, fail: (file: string) => boolean = () => false, o: { headers?: Record<string, string>; body?: (file: string) => string | null } = {}): Promise<string[]> {
  const asked: string[] = [];
  const origin = new URL(appUrl('/')).origin;
  await context.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    asked.push(url.pathname);
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = built.files.get(name);
    if (!file) return route.continue();
    if (fail(name)) return route.abort('failed');
    const replaced = o.body ? o.body(name) : null;
    return route.fulfill({ status: 200, headers: { ...ISOLATION, ...o.headers, 'Content-Type': contentTypeOf(name), 'Cache-Control': 'no-store' }, body: replaced !== null ? replaced : typeof file.body === 'string' ? file.body : Buffer.from(file.body) });
  });
  return asked;
}

/** What was asked for beside the page's own early requests. */
const beyondEarly = (asked: string[]): string[] => asked.filter((p) => !earlyOf(built.html).includes(p));
const mainChunk = (): string => /<meta name="fto-main" content="([^"]+)"/.exec(built.html)![1]!;

test('the built page asks for its menu by itself, passes, then loads the program', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const asked = await serveBuild(context);
  const page = await context.newPage();
  await page.goto(appUrl('/?governor=off&mute=1&capturepill=0'));
  await page.waitForFunction(() => window.__test !== undefined, undefined, { timeout: 90_000 });
  const handoff = await page.evaluate(() => window.__ftoGate!);
  expect(handoff.report.pass).toBe(true);
  expect(handoff.ms).toBeLessThan(2000);
  // The document, then what it lists: the gate itself asked for nothing.
  expect(asked[0]).toBe('/');
  expect(new Set(asked.slice(1, 1 + earlyOf(built.html).length))).toEqual(new Set(earlyOf(built.html)));
  expect(asked.filter((p) => p.includes('/src/'))).toEqual([]);
  expect(await page.locator('#fto-gate').count()).toBe(0);
  expect(await page.locator('script[data-fto-gate]').evaluate((s) => [(s as HTMLScriptElement).src, (s as HTMLScriptElement).type, s.textContent!.length > 4000])).toEqual(['', '', true]);
  console.log(`[gate built] build ${built.seconds.toFixed(1)} s; pass in ${handoff.ms.toFixed(0)} ms; first requests: ${asked.slice(0, 4).join(', ')}`);
  await context.close();
});

test('the built page blocks a phone without WebGPU without one request for the program', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  const asked = await serveBuild(context);
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate[data-reason="noWebGpu"]', { timeout: 30_000 });
  await page.waitForLoadState('networkidle');
  expect(beyondEarly(asked).filter((p) => p !== '/' && p !== '/status.json')).toEqual([]);
  await expect(page.locator('#fto-gate h1')).toHaveText(/no WebGPU/i);
  await saveScreenshot(page, 'capability-settings', 'gate-built-mobile');
  await context.close();
});

test('the built page ends on deviceFailed with Reload when the graphics process never answers', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    navigator.gpu.requestAdapter = () => new Promise<GPUAdapter | null>(() => {});
  });
  const asked = await serveBuild(context);
  const page = await context.newPage();
  const t0 = Date.now();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate[data-reason="deviceFailed"]', { timeout: 30_000 });
  const waited = (Date.now() - t0) / 1000;
  expect(waited).toBeGreaterThan(7.5);
  expect(waited).toBeLessThan(14);
  await expect(page.locator('#fto-gate')).toContainText('did not answer the request for a graphics adapter within 8 seconds');
  await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(beyondEarly(asked).filter((p) => FORBIDDEN.test(p))).toEqual([]);
  await saveScreenshot(page, 'capability-settings', 'gate-built-deviceFailed');
  await context.close();
});

test('the built page says the game could not be loaded when the program chunk does not arrive', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const asked = await serveBuild(context, (file) => `/${file}` === mainChunk());
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate[data-reason="loadFailed"]', { timeout: 30_000 });
  await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
  await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
  expect(asked).toContain(mainChunk());
  expect(await page.evaluate(() => window.__test === undefined)).toBe(true);
  await saveScreenshot(page, 'capability-settings', 'gate-built-loadFailed');
  await context.close();
});

test('the built page says the game could not be loaded when the program arrives and throws as it starts', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await serveBuild(context, () => false, { body: (file) => (`/${file}` === mainChunk() ? 'throw new Error("boom as it starts");' : null) });
  const page = await context.newPage();
  const t0 = Date.now();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate[data-reason="loadFailed"]', { timeout: 30_000 });
  // WAS: the boot screen with "Still loading. If nothing happens, reload the page" after 12 s.
  expect((Date.now() - t0) / 1000).toBeLessThan(10);
  await expect(page.locator('#fto-gate h1')).toHaveText(/could not be loaded/i);
  await expect(page.locator('#fto-gate')).toContainText('the game stopped as it started: boom as it starts.');
  await expect(page.locator('#fto-gate button[data-action="reload"]')).toBeVisible();
  expect(await page.locator('#boot-splash').count()).toBe(0);
  await saveScreenshot(page, 'capability-settings', 'gate-built-startFailed');
  await context.close();
});

interface Violation {
  directive: string;
  blocked: string;
  source: string;
  sample: string;
  /** 'document': an event of the page; 'worker': a report whose document is a worker's script. */
  from: 'document' | 'worker';
}

/** A policy as directives, and as the header's text. */
type Policy = Map<string, Set<string>>;
const policyText = (p: Policy): string => [...p].map(([d, v]) => `${d} ${[...v].join(' ')}`).join('; ');

/** A session of the app under a policy (report-only or enforced): to the lift-off, then the map and the menu. */
async function session(browser: import('@playwright/test').Browser, policy: Policy, enforce: boolean): Promise<{ violations: Violation[]; flew: boolean; seconds: number }> {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const reports: (Violation & { document: string })[] = [];
  const origin = new URL(appUrl('/')).origin;
  const header = enforce ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
  await serveBuild(context, () => false, { headers: { [header]: `${policyText(policy)}; report-uri /__csp-report` } });
  // The reports of the workers (and of the document) arrive here; the document's own events are read at the end.
  await context.route(`${origin}/__csp-report`, async (route) => {
    try {
      const r = (JSON.parse(route.request().postData() ?? '{}') as { 'csp-report'?: Record<string, string> })['csp-report'];
      if (r) reports.push({ directive: r['effective-directive'] ?? r['violated-directive'] ?? '', blocked: r['blocked-uri'] ?? '', source: r['source-file'] ?? r['document-uri'] ?? '', sample: r['script-sample'] ?? '', from: 'worker', document: r['document-uri'] ?? '' });
    } catch {
      // A report that is not JSON is not counted.
    }
    await route.fulfill({ status: 204, body: '' });
  });
  await context.addInitScript(() => {
    const w = window as unknown as { __csp: { directive: string; blocked: string; source: string; sample: string }[] };
    w.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => w.__csp.push({ directive: e.effectiveDirective, blocked: e.blockedURI, source: `${e.sourceFile}:${e.lineNumber}`, sample: e.sample }));
  });
  const page = await context.newPage();
  const t0 = Date.now();
  let flew = false;
  try {
    await page.goto(appUrl('/?scenario=lunar-direct&pilot=1&governor=off&mute=1&capturepill=0&pilotlabel=0'));
    await page.waitForFunction(() => window.__app !== undefined && window.__app.brief().throttle > 0.5 && window.__app.brief().verticalSpeed > 1, undefined, { timeout: 300_000 });
    flew = true;
    await page.waitForTimeout(5000);
    // The map and the menu: the rest of the interface the session can reach by itself.
    await page.keyboard.press('m');
    await page.waitForTimeout(2000);
    await page.keyboard.press('m');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(3000);
  } catch (e) {
    console.log(`[csp] the session under the ${enforce ? 'enforced' : 'report-only'} policy stopped: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  }
  const own = await page.evaluate(() => (window as unknown as { __csp?: { directive: string; blocked: string; source: string; sample: string }[] }).__csp ?? []).catch(() => []);
  // A violation of the page is reported to the report address as well: the page's events are its count, and the
  // reports add those whose document is not the page (a worker's script).
  const pagePath = new URL(page.url()).pathname;
  const pathOf = (u: string): string => {
    try {
      return new URL(u).pathname;
    } catch {
      return u;
    }
  };
  const fromWorkers = reports.filter((v) => pathOf(v.document) !== pagePath).map(({ document: _d, ...v }): Violation => v);
  await context.close();
  return { violations: [...own.map((v): Violation => ({ ...v, from: 'document' })), ...fromWorkers], flew, seconds: (Date.now() - t0) / 1000 };
}

const tally = (vs: Violation[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of vs) {
    const key = `${v.directive} ${/^(inline|eval|wasm-eval|blob|data)$/.test(v.blocked) ? v.blocked : v.blocked.startsWith('blob:') ? 'blob:' : v.blocked.startsWith('data:') ? 'data:' : v.blocked} (${v.from})`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
};

test('what a Content-Security-Policy must allow for the GAME: a session under the stated policy (report-only), and one under the policy it needs (enforced)', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const csp = JSON.parse(String(built.files.get('gate-csp.json')!.body)) as { 'script-src': string[]; 'style-src': string[] };
  const quoted = (hashes: string[]): string[] => hashes.map((h) => `'${h}'`);
  // The policy the hand-off stated: right for the gate and its pages.
  const stated: Policy = new Map([
    ['default-src', new Set(["'none'"])],
    ['script-src', new Set(["'self'", ...quoted(csp['script-src'])])],
    ['style-src', new Set(quoted(csp['style-src']))],
    ['img-src', new Set(['data:'])],
    ['connect-src', new Set(["'self'"])],
  ]);
  const first = await session(browser, stated, false);
  console.log(`[csp] under the STATED policy (report-only), ${first.seconds.toFixed(0)} s, flew ${first.flew}: ${first.violations.length} violation(s): ${JSON.stringify(tally(first.violations))}`);
  for (const v of first.violations.slice(0, 40)) console.log(`[csp]   ${v.directive} ${v.blocked.slice(0, 80)} at ${v.source.slice(-90)} ${v.sample ? JSON.stringify(v.sample.slice(0, 60)) : ''}`);
  expect(first.flew).toBe(true);
  // No script of the game is refused under the stated policy: only what the tally names.
  expect(first.violations.filter((v) => /^script-src/.test(v.directive) && v.blocked === 'inline')).toEqual([]);

  // What the game needs: the stated policy, plus a source for everything that was violated.
  const origin = new URL(appUrl('/')).origin;
  const needs: Policy = new Map([...stated].map(([d, v]) => [d, new Set(v)]));
  const foreign: string[] = [];
  for (const v of first.violations) {
    const d = v.directive.replace(/-(elem|attr)$/, '');
    // A directive the stated policy does not have (it fell back to default-src 'none', or to script-src for a worker) begins with the page's own origin.
    const set = needs.get(d) ?? needs.set(d, new Set(["'self'"])).get(d)!;
    if (v.blocked === 'inline') {
      // With a hash in the list 'unsafe-inline' is ignored: the hashes go (the game's styles are made at run time and have none).
      for (const s of [...set]) if (/^'sha\d+-/.test(s)) set.delete(s);
      set.add("'unsafe-inline'");
      set.add("'self'");
    } else if (v.blocked === 'wasm-eval') set.add("'wasm-unsafe-eval'");
    else if (v.blocked === 'eval') foreign.push(`${v.directive} eval at ${v.source}`);
    else if (v.blocked === 'blob' || v.blocked.startsWith('blob:')) set.add('blob:');
    else if (v.blocked === 'data' || v.blocked.startsWith('data:')) set.add('data:');
    else if (v.blocked.startsWith(origin) || v.blocked === 'self') set.add("'self'");
    else foreign.push(`${v.directive} ${v.blocked}`);
  }
  // Nothing of the game comes from another origin or needs eval.
  expect(foreign).toEqual([]);
  const second = await session(browser, needs, true);
  console.log(`[csp] the policy the GAME needs: ${policyText(needs)}`);
  console.log(`[csp] under THAT policy (enforced), ${second.seconds.toFixed(0)} s, flew ${second.flew}: ${second.violations.length} violation(s): ${JSON.stringify(tally(second.violations))}`);
  for (const v of second.violations.slice(0, 40)) console.log(`[csp]   ${v.directive} ${v.blocked.slice(0, 80)} at ${v.source.slice(-90)}`);
  const out = path.join(ROOT, 'out', 'capability-settings');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'csp.json'), JSON.stringify({ at: new Date().toISOString(), stated: policyText(stated), statedSession: { seconds: first.seconds, flew: first.flew, tally: tally(first.violations), violations: first.violations }, needs: policyText(needs), needsSession: { seconds: second.seconds, flew: second.flew, tally: tally(second.violations), violations: second.violations } }, null, 2));
  expect(second.flew).toBe(true);
  expect(second.violations).toEqual([]);
});
