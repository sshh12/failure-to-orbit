/**
 * HOW LONG THE WAY IN TAKES, over devices and lines, on the production build of the local stack: a link to a place, one press, and the
 * player walks there; a first visit, and the same browser again. `npm run loading` starts it, a line at a time, and prints the table.
 *
 * A device is emulated by its screen, what its browser says of itself and a slower main thread. Its workers and its graphics card are
 * this machine's, so a real phone takes longer to a whole picture than is measured here.
 *
 *   LOADING_LINES, LOADING_DEVICES   some of them, by name, with commas between (all)
 *   LOADING_TIMES                    how often each visit is made; the middle one counts (3)
 *   LOADING_RUN                      the directory under out/loading for what was found (`run`)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { devices, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { v3 } from '../../../src/core/math/vec3';
import { appUrl, assertDiscreteGpu, expect, saveScreenshot, test, withGpuLock } from '../harness';
import { begin, comeIn, LINK, stands, whereabouts } from './arrive';
import { emulate, LINES, type Meter } from './line';

interface Device {
  context: BrowserContextOptions;
  /** How many times slower its main thread is than this machine's. */
  slower: number;
  cores: number;
  memoryGB: number;
  /** The renderer it ends with: the gate's word is taken for it where the page's address says nothing. */
  draws: 'lite' | 'full';
  query: string;
}

const held = (width: number, height: number, deviceScaleFactor: number): BrowserContextOptions => ({ userAgent: devices['Pixel 7'].userAgent, viewport: { width, height }, screen: { width, height }, deviceScaleFactor, isMobile: true, hasTouch: true });
const onDesk = (width: number, height: number): BrowserContextOptions => ({ viewport: { width, height }, deviceScaleFactor: 1 });

const DEVICES: Readonly<Record<string, Device>> = {
  'small phone': { context: held(740, 360, 2), slower: 6, cores: 8, memoryGB: 4, draws: 'lite', query: '' },
  'good phone': { context: held(852, 393, 3), slower: 2.5, cores: 8, memoryGB: 8, draws: 'lite', query: '' },
  laptop: { context: onDesk(1366, 768), slower: 2, cores: 8, memoryGB: 8, draws: 'lite', query: '&graphics=lite' },
  desktop: { context: onDesk(1920, 1080), slower: 1, cores: 16, memoryGB: 8, draws: 'full', query: '' },
};

/** A picture that is not whole by then is not waited for, s. */
const WHOLE_S = 90;
/** Nothing of it has been on its way for so long, ms. */
const QUIET_MS = 3000;
/** Nobody may come in twice within ten seconds. */
const AGAIN_MS = 11_000;

interface Moment {
  seconds: number;
  kilobytes: number;
  requests: number;
}
interface Visit {
  /** The title's key can be pressed. */
  title: Moment;
  /** They walk by hand. */
  walks: Moment;
  /** Nothing of what they see is on its way, whichever renderer draws it; null: not within WHOLE_S, undefined: not waited for. */
  whole?: Moment | null;
  /** The same, drawn by the renderer the device ends with. */
  best?: Moment | null;
  /** What was still on its way when it was no longer waited for. */
  missing: string[];
  /** What had crossed when it was no longer waited for. */
  end: Moment;
  /** Other jobs on the machine's processor then (tools/dev/heavy.mjs). */
  beside: number;
  /** What one and the same piece of work took on the main thread just before, ms: with others at work on the machine it takes longer. */
  pace: number;
  /** The longest time without a new frame, ms: from the title until they walk, and from there on for as long as the visit was watched. */
  stalls: { before: number; after: number };
  files: { url: string; kilobytes: number; asked: number; first: number; done: number }[];
  /** What the page itself measures of its start (`app.boot.<step>`), s. */
  steps: { name: string; from: number; to: number }[];
}

const among = <T>(all: Readonly<Record<string, T>>, names: string | undefined): [string, T][] => {
  const wanted = names?.split(',').map((n) => n.trim()).filter((n) => n !== '');
  for (const n of wanted ?? []) if (!(n in all)) throw new Error(`there is no "${n}" among ${Object.keys(all).join(', ')}`);
  return Object.entries(all).filter(([name]) => !wanted?.length || wanted.includes(name));
};
const TIMES = Number(process.env.LOADING_TIMES ?? 3);
const RUN = process.env.LOADING_RUN ?? 'run';

const beside = (): number => execFileSync(process.execPath, ['tools/dev/heavy.mjs', '--status'], { encoding: 'utf8' }).split('\n').filter((l) => /^cpu\[\d+\] pid/.test(l)).length;

/** The page as the device has it, over the line. */
async function open(browser: Browser, device: Device, line: (typeof LINES)[keyof typeof LINES], context = browser.newContext({ ...device.context, serviceWorkers: 'allow' })): Promise<{ page: Page; meter: Meter }> {
  const page = await (await context).newPage();
  await page.addInitScript(({ cores, memoryGB }) => {
    Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => cores });
    Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => memoryGB });
    const frames: [at: number, ms: number][] = [];
    Object.assign(window, { __gaps: frames });
    let last = performance.now();
    const look = (now: number): void => {
      if (now - last > 50) frames.push([performance.timeOrigin + now, now - last]);
      last = now;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, device);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: device.slower });
  return { page, meter: await emulate(page, line) };
}

const paceOf = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const from = performance.now();
    let x = 1;
    for (let i = 0; i < 5e6; i++) x = (x * 48271) % 2147483647;
    return Math.round(performance.now() - from) + (x === 0 ? 1 : 0);
  });

async function visit({ page, meter }: { page: Page; meter: Meter }, device: Device, callsign: string | null, toWhole: boolean, shots: string | null): Promise<Visit> {
  const pace = await paceOf(page);
  const from = Date.now();
  const now = (): Moment => ({ seconds: (Date.now() - from) / 1000, kilobytes: meter.kilobytes(), requests: meter.files.length });
  await page.goto(appUrl(LINK + device.query), { waitUntil: 'commit' });
  await begin(page).waitFor({ state: 'visible', timeout: 120_000 });
  const title = now();
  if (shots) await saveScreenshot(page, 'loading', `${shots}-1-title`);
  await comeIn(page, callsign);
  await stands(page);
  const stood = await whereabouts(page);
  await page.keyboard.down('KeyW');
  await expect.poll(async () => v3.dist(await whereabouts(page), stood), { intervals: [30], timeout: 30_000 }).toBeGreaterThan(0.2);
  const walks = now();
  const walksAt = Date.now();
  await page.keyboard.up('KeyW');
  const files = meter.files.map((f) => ({ url: f.url, kilobytes: f.bytes / 1000, asked: (f.asked - from) / 1000, first: f.first && (f.first - from) / 1000, done: f.done && (f.done - from) / 1000 }));
  if (shots) await saveScreenshot(page, 'loading', `${shots}-2-walks`);
  let whole: Moment | null | undefined;
  let best: Moment | null | undefined;
  let missing: string[] = [];
  if (toWhole) {
    whole = best = null;
    let quiet = null as { at: Moment; drawn: string | undefined } | null;
    while (best === null && (Date.now() - from) / 1000 < WHOLE_S) {
      const { drawn, arriving } = await page.evaluate(() => ({
        drawn: document.documentElement.dataset['graphics'],
        arriving: [...window.__app!.arriving().filter((what) => !what.startsWith('ground heights')), ...(window.__test!.isIdle() ? [] : ['the renderer works'])],
      }));
      missing = [...arriving, ...(drawn === device.draws ? [] : [`the ${device.draws} renderer`])];
      if (arriving.length > 0) quiet = null;
      else if (quiet === null || quiet.drawn !== drawn) quiet = { at: now(), drawn };
      else if ((Date.now() - from) / 1000 - quiet.at.seconds > QUIET_MS / 1000) {
        if (shots && whole === null) await saveScreenshot(page, 'loading', `${shots}-3-whole`);
        whole ??= quiet.at;
        if (drawn === device.draws) best = quiet.at;
      }
      await page.waitForTimeout(100);
    }
    if (shots && (whole === null || device.draws === 'full')) await saveScreenshot(page, 'loading', `${shots}-4-after-${Math.round((Date.now() - from) / 1000)}-s`);
  }
  const gaps = await page.evaluate(() => (window as unknown as { __gaps: [number, number][] }).__gaps);
  const longest = (since: number, until: number): number => Math.round(Math.max(0, ...gaps.filter(([at]) => at > since && at <= until).map(([, ms]) => ms)));
  const steps = await page.evaluate(() => performance.getEntriesByType('measure').filter((m) => m.name.startsWith('app.boot.')).map((m) => ({ name: m.name.slice('app.boot.'.length), at: performance.timeOrigin + m.startTime, ms: m.duration })));
  return { title, walks, whole, best, missing, stalls: { before: longest(from + title.seconds * 1000, walksAt), after: longest(walksAt, Infinity) }, end: now(), beside: beside(), pace, files, steps: steps.map(({ name, at, ms }) => ({ name, from: (at - from) / 1000, to: (at + ms - from) / 1000 })) };
}

/** The visit whose player walks neither first nor last. */
const middle = (visits: readonly Visit[]): Visit => [...visits].sort((a, b) => a.walks.seconds - b.walks.seconds)[visits.length >> 1]!;
/** The middle visit to the first step; what comes after it is the last one's, which alone was watched further. */
const summed = (visits: readonly Visit[]): Visit => {
  const counts = middle(visits);
  const { whole, best, missing, end, stalls } = visits.at(-1)!;
  return { ...counts, whole, best, missing, end, stalls: { before: counts.stalls.before, after: stalls.after } };
};

for (const [lineName, line] of among(LINES, process.env.LOADING_LINES)) {
  for (const [name, device] of among(DEVICES, process.env.LOADING_DEVICES)) {
    test(`a ${name} on a line like ${lineName}`, async ({ playwright, launchOptions, channel, headless }) => {
      test.skip(!process.env.STACK_URL, 'the way in is measured on the production build that the local stack serves');
      test.setTimeout(12 * 60_000);
      const key = `${lineName}-${name}`.replace(/ /g, '-');
      const first: Visit[] = [];
      const again: Visit[] = [];
      await withGpuLock(async () => {
        for (let i = 0; i < TIMES; i++) {
          // (A browser of its own each time: what another has made on the graphics card is there for the next page too.)
          const browser = await playwright.chromium.launch({ ...launchOptions, channel, headless });
          try {
            const last = i === TIMES - 1;
            const callsign = `GRID-${name.slice(0, 1).toUpperCase()}${Date.now() % 1e5}`;
            const at = await open(browser, device, line);
            first.push(await visit(at, device, callsign, last, last ? `${RUN}-${key}-first` : null));
            await assertDiscreteGpu(at.page);
            if (!last) continue;
            // (The browser keeps the game once it stands.)
            await at.page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.active != null, undefined, { timeout: 120_000, polling: 500 });
            let before = at.page;
            for (let n = 0; n < TIMES; n++) {
              await before.close({ runBeforeUnload: false });
              await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
              const back = await open(browser, device, line, Promise.resolve(before.context()));
              again.push(await visit(back, device, null, n === TIMES - 1, n === TIMES - 1 ? `${RUN}-${key}-again` : null));
              before = back.page;
            }
          } finally {
            await browser.close();
          }
        }
      });
      const record = { line: lineName, device: name, draws: device.draws, first: summed(first), again: summed(again), all: { first: first.map(({ files: _, steps: __, ...v }) => v), again: again.map(({ files: _, steps: __, ...v }) => v) } };
      const dir = path.resolve('out', 'loading', RUN);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(record, null, 1));
      for (const [what, v] of [['first visit', record.first], ['again', record.again]] as const) {
        console.log(`${name}, ${lineName}, ${what}: title ${v.title.seconds.toFixed(1)} s, walks ${v.walks.seconds.toFixed(1)} s (${v.walks.kilobytes.toFixed(0)} kB, ${v.walks.requests} requests), whole ${v.whole ? `${v.whole.seconds.toFixed(0)} s` : 'not yet'}`);
      }
    });
  }
}
