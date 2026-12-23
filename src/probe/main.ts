/**
 * The probe's page (/probe.html): on a phone that nobody of ours can hold, its owner presses Start, puts it down, and sends the
 * text that stands there afterwards. Linked from nowhere, asks for no account and sends nothing.
 */
import { loadDefs } from '@/core/defs/loader';
import { bundledDefinitions } from '@/core/defs/bundle';
import { acquireGpu } from '@/core/gpu/device';
import { definitionsAhead } from '@/app/defsAhead';
import { servedByDevServer } from '@/app/deliveryAhead';
import { holdDevice, whoIs } from './device';
import { codeOf, newReport, shelf, textOf, type Report } from './report';
import { readSwitches } from './switches';

const part = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const page = document.querySelector('main')!;
const canvas = part<HTMLCanvasElement>('picture');
const now = part('now');
const asked = readSwitches(location.search);
const shelves = shelf(() => localStorage);

let hiddenSince: number | null = document.hidden ? performance.now() : null;
let hiddenFor = 0;
let awake: (() => void) | null = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenSince ??= performance.now();
  else if (hiddenSince !== null) {
    hiddenFor += performance.now() - hiddenSince;
    hiddenSince = null;
    // (The browser lets the screen sleep again whenever the page was away.)
    awake?.();
  }
});

function show(report: Report): void {
  page.classList.remove('running');
  const ended = report.at === null;
  part('title').textContent = ended ? 'DONE' : 'The page did not come to its end';
  now.textContent = ended ? '' : `It stopped while ${report.at}. If you did not close it, that is the answer we need.`;
  part('about').textContent = 'Copy the report and send it back. It says what this device is and how it drew, and nothing about you.';
  part('code').textContent = report.code;
  part('code').hidden = false;
  const text = part<HTMLTextAreaElement>('report');
  text.value = textOf(report);
  text.hidden = false;
  part('copy').hidden = false;
  part('copy').textContent = 'Copy report';
  part('start').textContent = 'Start again';
}

async function copy(): Promise<void> {
  const text = part<HTMLTextAreaElement>('report');
  const copied = await (navigator.clipboard?.writeText(text.value) ?? Promise.reject(new Error('no clipboard'))).then(
    () => true,
    () => {
      text.select();
      return document.execCommand('copy');
    },
  );
  part('copy').textContent = copied ? 'Copied' : 'Select the text and copy it';
}

async function start(): Promise<void> {
  page.classList.add('running');
  now.textContent = 'Getting ready';
  awake = () => void navigator.wakeLock?.request('screen').catch(() => undefined);
  awake();
  hiddenFor = 0;
  if (hiddenSince !== null) hiddenSince = performance.now();
  const random = crypto.getRandomValues(new Uint32Array(7));
  const report = newReport(codeOf([...random]), location.search);
  shelves.keep(report);
  const minutes = Math.ceil((asked.step === null || asked.step === 4 ? asked.minutes : 0) + 3);
  const level = navigator.gpu ? holdDevice(navigator.gpu, asked) : () => 'core' as const;
  const { runProbe } = await import('./run');
  const craft = import('@/render/lite/craft');
  craft.catch(() => undefined);
  await runProbe(
    {
      canvas,
      size: () => [Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio)), Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio))],
      async load() {
        const [{ resolveDelivery }, { createTileSource }, defs] = await Promise.all([import('@/app/delivery'), import('@/terrain/tileSource'), loadDefs(bundledDefinitions() ?? definitionsAhead('/defs')), craft]);
        const delivery = await resolveDelivery({ fetch: window.fetch.bind(window), pageUrl: location.href, askEndpoints: !servedByDevServer() });
        return { defs, build: delivery.endpoints?.build ?? null, tileSource: delivery.spec, makeSource: createTileSource, readerReady: delivery.begin() };
      },
      craft: async (renderer, defs) => (await craft).createLiteCraft(renderer, defs, { painter: { pages: ['flight', 'orbit', 'systems'], paint: () => undefined }, groundHeight: () => null }),
      openGpu: (onError) => acquireGpu({ tier: 'lite', onError }),
      who: (gpu, why) => whoIs(gpu, why, level(), part('edges')),
      now: () => performance.now(),
      frame: () => new Promise((resolve) => requestAnimationFrame(resolve)),
      away: () => hiddenFor + (hiddenSince === null ? 0 : performance.now() - hiddenSince),
      tell: (step, text) => (now.textContent = `${step} of 5: ${text}\nLeave this page open. It takes about ${minutes} minutes.`),
      keep: (r) => shelves.keep(r),
    },
    asked,
    report,
    random[6]! / 2 ** 32,
  );
  awake = null;
  show(report);
}

const begin = (): void =>
  void start().catch((e: unknown) => {
    page.classList.remove('running');
    now.textContent = `This page did not load: ${e instanceof Error ? e.message : String(e)}`;
  });
part('start').addEventListener('click', begin);
part('copy').addEventListener('click', () => void copy());
const last = shelves.last();
if (last) show(last);
else part('about').textContent = 'Press Start, put the phone down with its screen on, and leave it alone for a quarter of an hour. At the end there is a report to copy and send back.';
// (Where the last run took the page with it, the next one waits for a hand: a page that is brought back by itself would go round.)
if (asked.auto && (last === null || last.at === null)) begin();
