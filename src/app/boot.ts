/**
 * The program's boot (the large chunk: the renderer and its features, the simulation and the session, the shell,
 * the HUD, the map, audio). `main.ts`, the page's small entry, has installed window.__test and put the boot's
 * progress on the page before this module is requested, so the first paint after the capability gate does not
 * wait for it; `bootGame` does the rest, on either path (settings.ts `isDirectPath`):
 *
 * THE MENU PATH (the game): no loading screen.
 *   1. the menu is on the page before this program is (start/menuEntry.ts), with the link to the shared universe: every
 *      screen of it works, and its status line carries the boot's steps
 *   2. ask for the high-performance WebGPU adapter and device; load the definitions. No device: the menu says so and stays
 *   3. behind the menu build the game (game.ts) on the page's local universe (the scenario whose start enters no craft):
 *      renderer with every feature, the graphics profile of this adapter, input, HUD, cameras, audio
 *   4. the frame loop runs; when the view has come round to the menu orbit and is final there, the status line goes. A
 *      launch chosen meanwhile begins its flight down with the first frame.
 *
 * WHAT IS ASKED FOR WHEN is one table (arrivals.ts, arrivalTable.ts).
 *
 * THE DIRECT PATH (`?scenario=`, `&pilot=1`: the tests, the reference images, the browser mission by URL):
 *   1. as above, behind the loading screen (loading.ts)
 *   2. the game on the scenario asked for (default with `&pilot=1` alone: the definitions' mission)
 *   3. the frame loop runs under the loading screen until the view at the start position is final, then fades.
 *
 * Every subsystem is attached through its contract (src/core/contracts).
 */
import type { DefSource } from '@/core/defs/loader';
import { loadDefs } from '@/core/defs/loader';
import { acquireGpu } from '@/core/gpu/device';
import type { TestApiController } from '@/core/testing/testApi';
import { pageStorage } from '@/shell';
import type { BootProgressTracker } from './bootProgress';
import type { ComeBack, LastScreen } from './comeBack';
import type { PackSourceStats } from '@/terrain/packSource';
import { resolveDelivery, type DeliveryReport } from './delivery';
import { createArrivals } from './arrivals';
import { seenHere } from './device/seen';
import { classify, diedOfItsClass } from './device/tier';
import { browserHost, createPageMemory } from './load';
import { createGame, type Game } from './game';
import type { LoadingScreen } from './loading';
import type { PictureSource } from './picture';
import { menuScenario, resolveScenario, type AppSettings } from './settings';
import { createSoundSettings } from './sound';
import { installGameTestHooks, installMenuTestHooks } from './testHooks';
import type { MenuEntry } from './start/menuEntry';

declare global {
  interface Window {
    /** Where this page reads its baked data from, and what it has read (delivery.ts; the cold-start spec reads it). */
    __delivery?: () => DeliveryReport;
    /** The pack reader's counters asked for now (`Delivery.readStats`: a worker's reads, which `__delivery().packs` states as last heard); null on plain files. */
    __deliveryRead?: () => Promise<PackSourceStats | null>;
  }
}

export interface BootDeps {
  settings: AppSettings;
  /** True: the direct path (a scenario flown at once behind the loading screen); false: the menu path. */
  direct: boolean;
  testApi: TestApiController;
  /** Where the boot's steps are reported: the loading screen (direct path) or the boot's progress without a screen (menu path). */
  loading: LoadingScreen;
  /** What the page can draw with (tier.ts); the first renderer's chunk was asked for by the entry. */
  picture: Omit<PictureSource, 'device' | 'regain'>;
  /** The menu that stands on the page (menu path); null on the direct path. */
  menu: MenuEntry | null;
  /** The menu path's progress (the same object as `loading` there); null on the direct path. */
  bootProgress: BootProgressTracker | null;
  /**
   * The definitions' source, its listing and files ALREADY ASKED FOR by the page's entry beside this program's
   * download (defsAhead.ts `definitionsAhead`): the loader's reads are answered from those requests.
   */
  definitions: DefSource;
  /** Whether this page asks for an endpoint document (a built page always; the dev server's only with `&endpoints=1`). */
  askEndpoints: boolean;
  /**
   * The platform's `fetch` with the endpoint document, the pack list and the boot pack answered from the
   * requests the entry made ahead (deliveryAhead.ts): what the delivery is handed.
   */
  fetch: typeof fetch;
  /** What this tab was flying when its last page stopped (comeBack.ts). */
  comeBack: ComeBack;
  onFatal(said: LastScreen, leave: () => void): void;
}

/** A step of the boot as a user-timing measure, `app.boot.<step>` (the cold-start spec reads them into its record: what ran side by side, and for how long). */
function measured<T>(step: string, work: Promise<T>): Promise<T> {
  const from = performance.now();
  const done = (): void => void performance.measure(`app.boot.${step}`, { start: from, end: performance.now() });
  work.then(done, done);
  return work;
}

/** The definitions' source with a count of the files read against the files listed (the boot's numbers). */
function countedDefSource(source: DefSource, onProgress: (read: number, listed: number) => void): DefSource {
  const seen = new Set<string>();
  let listed = 0;
  return {
    async list() {
      const files = await source.list();
      listed = files.length;
      onProgress(seen.size, listed);
      return files;
    },
    async read(path) {
      const value = await source.read(path);
      if (value !== undefined) seen.add(path);
      onProgress(seen.size, listed);
      return value;
    },
  };
}

/** Boot the game; resolves when the view is revealed (the title's picture is final or left behind, or the loading screen has gone). */
export async function bootGame(deps: BootDeps): Promise<Game> {
  const { settings, direct, testApi, loading, bootProgress } = deps;
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const uiRoot = document.getElementById('ui-root') as HTMLElement;
  // WHAT THE BOOT'S FIRST SECONDS RUN SIDE BY SIDE (the cold start's T1; each a measure `app.boot.<step>`): the
  // endpoint document, the boot pack and the definitions are in flight since the page's entry (main.ts:
  // deliveryAhead.ts, defsAhead.ts); here, at once and none behind another: the GPU's adapter and device,
  // and the delivery made of what the entry asked for - THE BOOT PACK IS HANDED TO THE
  // READER AS SOON AS THE DELIVERY EXISTS, not when the title is up (run c10: asked for at 3.15 s, in at 4.55 s,
  // every start waiting for it; the link stood nearly idle from 1.2 s on).
  // What kind of device this is, and how much the page may hold and have on its way on it: less after a page that died of it.
  const { best, visits } = deps.picture;
  const gate = window.__ftoGate?.report;
  const device = classify(seenHere({ best, software: gate?.lacks.includes('software') ?? false, mobile: gate?.mobile ?? false }), visits.before);
  const memory = createPageMemory(device.cls, browserHost());
  if (diedOfItsClass(device.cls, memory.alive.died, memory.alive.level)) visits.note({ fell: device.cls });
  const arrivals = createArrivals(memory.queue, () => performance.now());
  loading.begin('gpu', { detail: 'WebGPU adapter and device' });
  const gpu = measured('the GPU adapter and device', acquireGpu({ onError: testApi.reportError, onLoss: () => undefined, want: best === 'full' ? 'best' : 'lite' })).then((got) => {
    testApi.setAdapter(got.report);
    loading.finish('gpu', { detail: got.report.description || `${got.report.vendor} ${got.report.architecture}`.trim() });
    return got;
  });
  // (Awaited by the game; a failure of what is begun beside it must not leave this one unhandled.)
  gpu.catch(() => undefined);

  const { menu } = deps;
  if (menu) arrivals.add({ what: 'the type faces', moment: 'clickable', bytes: 155e3, ask: () => menu.type });

  // Where the baked data comes from (delivery.ts): the endpoint document, the pack list and the boot pack were
  // asked for by the page's entry (deliveryAhead.ts) and are answered from those requests here.
  const firstData = bootProgress?.extra('Loading the first data');
  const deliveryMade = measured('the delivery (the endpoint document, the pack list: asked for by the entry)', resolveDelivery({
    // (The platform's own `fetch`, bound by the entry before the file-set bridge takes the page's, with the entry's requests in front.)
    fetch: deps.fetch,
    pageUrl: location.href,
    // A built page is served by a deployment's shell role, which has the document; the dev server's has it only inside a stack.
    askEndpoints: deps.askEndpoints,
    bootPack: settings.bootPack,
    cache: settings.packCache,
    // The menu path offers its key before the sky's faces are needed: the bridge holds them back until the game releases them.
    ...(direct ? {} : { queue: memory.queue, kept: 'caches' in window ? caches.open('fto-files').catch(() => null) : Promise.resolve(null) }),
    cacheBytes: memory.limits.disk,
    memoryBytes: memory.limits.reader,
    onBootPack: (received, total, done) => (done ? firstData?.done() : firstData?.progress(received, total)),
  }));
  // (Awaited below the definitions; a failure of theirs must not leave this one unhandled. The pack's own failure
  // is the game's to state: `begin()` there is this same request.)
  arrivals.add({
    what: 'the boot pack',
    moment: 'controllable',
    bytes: 8.2e6,
    ask: () => deliveryMade.then((delivery) => (delivery.boot.done ? undefined : measured('the boot pack (asked for, checked, with the reader)', delivery.begin()))),
  });
  deliveryMade.catch(() => undefined);

  loading.begin('defs', { detail: 'bodies, sites, parts, vehicles, scenarios' });
  const defs = await measured('the definitions (their files asked for by the entry; read and checked here)', loadDefs(countedDefSource(deps.definitions, (read, listed) => loading.update('defs', { detail: 'files read', done: read, total: listed }))));
  document.documentElement.dataset['bodies'] = Object.keys(defs.bodies).sort().join(',');
  const scenarioId = direct ? resolveScenario(defs, settings.scenarioId) : menuScenario(defs, settings.menuScenarioId);
  document.documentElement.dataset['scenario'] = scenarioId;
  const scenario = defs.scenarios[scenarioId]!;
  loading.finish('defs', { detail: `${Object.keys(defs.bodies).length} bodies, ${Object.keys(defs.parts).length} parts, ${Object.keys(defs.vehicles).length} vehicles, ${Object.keys(defs.scenarios).length} scenarios` });
  // The loading screen's heading: the scenario, and where it starts (a pad start: its site; any other: the craft's
  // own name, which the game states from the session's snapshot when the craft is in: game.ts).
  loading.setHeading(scenario.name, scenario.start.kind === 'pad' ? (defs.sites[scenario.site]?.name ?? '') : '');
  const delivery = await deliveryMade;
  // A page that reads plain files has no boot pack to wait for: its step is done.
  if (delivery.boot.done) firstData?.done();
  memory.reader(delivery.keepInMemory);
  window.__delivery = () => delivery.report();
  window.__deliveryRead = () => delivery.readStats();

  // (A device that draws nothing after all leaves the menu standing, which the program would take over.)
  if (menu) {
    const { shell } = menu;
    installMenuTestHooks({ shell, hooks: () => shell.hooks(), endFlight: (end) => shell.flightEnded(end) });
    await gpu;
  }
  const sound = menu?.sound ?? createSoundSettings(pageStorage(), settings.mute);
  const game = await createGame({
    canvas,
    uiRoot,
    gpu,
    arrivals,
    memory,
    picture: { ...deps.picture, device, regain: () => acquireGpu({ onError: testApi.reportError, onLoss: () => undefined, want: 'lite' }) },
    defs,
    scenarioId,
    settings,
    sound,
    delivery,
    loading,
    reportError: testApi.reportError,
    onFrameDone: () => testApi.frameDone(),
    comeBack: deps.comeBack,
    onFatal: deps.onFatal,
    ...(menu ? { menu: { entry: menu, made: installMenuTestHooks } } : {}),
  });
  installGameTestHooks(testApi, game);
  // The session is let go with the page (`FlightSession.dispose`: its terrain holds, timers and workers).
  window.addEventListener('pagehide', (e) => {
    if (!e.persisted) game.stop();
  });
  canvas.focus();
  await game.revealed;
  await testApi.api.waitFrames(3);
  return game;
}
