/**
 * Application entry point: THE SMALL CHUNK the capability gate (src/gate, inlined in index.html) requests when
 * its checks are done. It installs window.__test (error capture starts before anything can fail), reads what
 * the page was asked for (settings.ts: the menu path or the direct path), puts the boot's progress on the page
 * (the first paint's boot screen with a live status line on the menu path; the loading screen on the direct
 * path) and only then asks for the rest, in the order a player needs it:
 *
 *   the menu's chunk, the link's chunk and the menu's file of ships and places (start/): the player signs in and chooses
 *   the program (boot.ts: the renderer, the simulation and everything else, one large chunk) and the definitions
 *
 * A DEVICE THAT CANNOT DRAW THE WORLD is given the first line only: its menu opens and says why.
 *
 * WHY CHUNKS: the first paint after the gate is this module and what it
 * imports statically, a few tens of kilobytes, so the page's first status line does not wait for the megabytes
 * of the program, and what the boot set's budget counts as the first paint is small. Nothing here may import the
 * renderer, the simulation or the shell statically (tests/unit/app/entry.test.ts holds the list).
 */
import { installTestApi } from '@/core/testing/testApi';
import { bundledDefinitions } from '@/core/defs/bundle';
import { refusalWords } from '@/gate/refusal';
import { reasonWords } from '@/gate/report';
import { keepGame, newestWorker } from '@/sw/page';
import { createBootProgress } from './bootProgress';
import { createComeBack, notStartedScreen, type LastScreen } from './comeBack';
import { definitionsAhead } from './defsAhead';
import { deliveryAhead, ENDPOINTS_URL, endpointsOfPage, servedByDevServer } from './deliveryAhead';
import { createVisits } from './device/seen';
import { createLoadingScreen, type LoadingReport, type LoadingScreen } from './loading';
import { openedFromStore, serverAnswers } from './network';
import type { PictureModule } from './picture';
import { isDirectPath, readSettings } from './settings';
import { fitSmallScreen } from './smallScreen';
import type { MenuEntry } from './start/menuEntry';
import { menuFactsOfPage } from './start/menuFacts';
import { pictureChoice } from './tier';

declare global {
  interface Window {
    /** The boot's state, from the first moment of the page (the specs read it before `__app` exists). */
    __boot?: () => LoadingReport;
  }
}

const settings = readSettings(new URLSearchParams(location.search));
const direct = isDirectPath(settings);
const testApi = installTestApi({ kind: 'app', name: 'main', scenarioId: settings.scenarioId });
const bootProgress = direct ? null : createBootProgress();
const loading: LoadingScreen = bootProgress ?? createLoadingScreen(document.body);
window.__boot = () => loading.report();
fitSmallScreen(window);
document.documentElement.dataset['path'] = direct ? 'direct' : 'menu';

let tab: Storage | null = null;
try {
  tab = window.sessionStorage;
} catch {
  // This browser keeps nothing for a tab.
}
const comeBack = createComeBack(tab, () => Date.now());

/** The page's last screen; `leave`: how its button reloads the page. */
function showLast(said: LastScreen, leave: () => void = () => location.reload()): void {
  void testing?.then((test) => test.linkedBroke(said.lines.join(' ')));
  loading.abort();
  document.getElementById('boot-splash')?.remove();
  document.getElementById('fatal-title')!.textContent = said.title;
  document.getElementById('fatal-message')!.replaceChildren(
    ...said.lines.map((line) => {
      const p = document.createElement('p');
      p.textContent = line;
      return p;
    }),
  );
  const button = document.getElementById('fatal-button') as HTMLButtonElement;
  button.textContent = said.button;
  button.onclick = leave;
  document.getElementById('fatal')!.classList.add('visible');
  button.focus();
}

// WHAT THE ENTRY ASKS FOR, AND WHEN. Nothing but the menu before there is a server to ask (network.ts). First where the data comes from (deliveryAhead.ts): the endpoint document, and when
// it answers the pack list and the server's status. With it on the menu path the menu, the link and the file of ships and
// places: a player who wants to fly holds a pad before the program is here.
// THE BOOT PACK ITSELF IS ASKED FOR WHEN THE PROGRAM HAS ARRIVED (below): beside the program its megabytes delayed the
// program's start.
const entryAt = performance.now();
const askEndpoints = settings.endpoints ?? !servedByDevServer();
/** A link that plays the performance test by itself (src/perf/link.ts): the page signs nobody in. */
const testing = !direct && new URLSearchParams(location.search).has('perftest') ? import('@/perf/link') : null;
const kept = openedFromStore();
/** Not there yet: the game is not asked for. */
let away = kept;
const serverHere: Promise<void> = kept ? serverAnswers().then(() => void (away = false)) : Promise.resolve();
const ahead = deliveryAhead(window.fetch.bind(window), location.href, { askEndpoints: askEndpoints && !kept, bootPack: settings.bootPack, inPage: endpointsOfPage() });
const gate = window.__ftoGate?.report ?? null;
const withoutPicture = (why: string): string => `${why} Your ships and your friends are here all the same.`;
/** Why this device draws no picture; null: it can try. */
const trouble = gate?.result === 'none' && gate.reasonText !== null ? withoutPicture(gate.reasonText) : null;

async function putMenu(progress: NonNullable<typeof bootProgress>): Promise<{ menu: MenuEntry; game: Promise<AskedGame> | null }> {
  const [{ openMenu }, link, facts] = await Promise.all([import('./start/menuEntry'), import('./start/linkEntry'), menuFactsOfPage()]);
  const menu = openMenu({
    canvas: document.getElementById('viewport')!,
    uiRoot: document.getElementById('ui-root')!,
    facts,
    link,
    // (A page that asks for an endpoint document has a game server; the dev server's page alone has none, and offers Practice.)
    platform: askEndpoints && !testing ? (reload) => link.browserPlatform(ahead.fetch, new URL(ENDPOINTS_URL, location.href).href, reload) : null,
    invitedBy: settings.join,
    opensAt: settings.at,
    progress: () => ({ steps: progress.steps(), pictureFinal: !progress.active }),
    trouble,
    waiting: () => (away ? 'No connection. The game loads as soon as there is one.' : null),
    // (The next page is the new version's: the worker that has it takes over first.)
    loadAnew: () => void newestWorker().finally(() => location.reload()),
    comeBack,
    silent: settings.mute,
    mounting: () => progress.mounting(),
    reportError: testApi.reportError,
    reducedMotion: settings.reducedMotion,
    uiScale: settings.uiScale,
  });
  // (Beside the menu's type faces, not behind them: the line is free from here on.)
  const game = trouble === null ? serverHere.then(askForGame) : null;
  if (trouble !== null) void testing?.then((test) => test.linkedBroke(trouble));
  return { menu: await menu, game };
}

/** The program, what it draws with and the definitions, all on their way. */
function askForGame() {
  // The definitions: the one file a built page names (src/core/defs/bundle.ts), or on a page that names none their
  // listing and files (defsAhead.ts).
  const definitions = bundledDefinitions() ?? definitionsAhead('/defs', ahead.issued);
  let kept: Storage | null = null;
  try {
    kept = window.localStorage;
  } catch {
    // This browser keeps nothing.
  }
  // THE RENDERER beside the program: the one of the two this page's first picture is drawn with.
  const visits = createVisits(kept);
  const fixed = direct || settings.governorOff || settings.renderScale !== null || settings.deterministic;
  const choice = pictureChoice({ asked: settings.graphics, best: gate?.result === 'lite' ? 'lite' : 'full', fixed, fullFell: visits.before.fell === 'desk-full', store: kept });
  document.documentElement.dataset['graphics'] = choice.first;
  // (Each in a function of its own: of two in one expression the build asks for the files of the last, whichever is wanted.)
  const pictures: Record<typeof choice.first, () => Promise<PictureModule>> = { lite: () => import('./litePicture'), full: () => import('./fullPicture') };
  const load = (tier: typeof choice.first): Promise<PictureModule> => pictures[tier]();
  const first = load(choice.first);
  // (Awaited by the game; a program that does not arrive must not leave this one unhandled.)
  first.catch(() => undefined);
  const picture = { first, load, best: choice.best, goesOn: choice.goesOn, heldBack: choice.heldBack, changes: !fixed && settings.graphics === null, visits };
  const program = import('./boot').then((arrived) => {
    // THE PROGRAM HAS ARRIVED: the boot pack's megabytes cross the link from here on, not beside the program's.
    ahead.programArrived();
    // (The boot's steps as user-timing measures, `app.boot.<step>`: the cold-start spec reads them into its record.)
    performance.measure('app.boot.program (requested by the entry, loaded and run)', { start: entryAt, end: performance.now() });
    return arrived;
  });
  program.catch(() => undefined);
  return { definitions, picture, program };
}
type AskedGame = ReturnType<typeof askForGame>;

/** Boots the game. A graphics card that gives no device after all leaves the menu as it stands on a device without one. */
async function play(menu: MenuEntry | null, asked: Promise<AskedGame>): Promise<void> {
  const { program, ...game } = await asked;
  const { bootGame } = await program;
  try {
    await bootGame({ ...game, settings, direct, testApi, loading, menu, bootProgress, fetch: ahead.fetch, askEndpoints, comeBack, onFatal: showLast });
  } catch (e) {
    if (!(e instanceof Error) || e.name !== 'GpuUnavailableError' || !menu?.cannotDraw(withoutPicture(reasonWords('noAdapter', gate?.browser ?? '', '', gate?.mobile === true)))) throw e;
    console.warn(`[app] no picture: ${e.message}`);
    void testing?.then((test) => test.linkedBroke(e.message));
    loading.abort();
  }
}

/** The game's files are kept for the next visit this long after the player has it, ms: until then the line has the ground to carry. */
const KEEP_AFTER_MS = 5000;

/** Whether the game is asked for: a test link whose last page died sends what that one left, and loads nothing. */
const wanted = testing?.then((test) =>
  test.beginLinked({
    search: location.search,
    page: location.href,
    endpoints: async () => (askEndpoints ? (endpointsOfPage() ?? (await fetch(ENDPOINTS_URL, { cache: 'no-cache' })).text()) : Promise.reject(new Error('no server'))),
    storage: () => window.localStorage,
  }),
);
async function begin(progress: NonNullable<typeof bootProgress>): Promise<{ menu: MenuEntry | null; game: Promise<AskedGame> | null }> {
  return wanted === undefined || (await wanted) ? putMenu(progress) : { menu: null, game: null };
}

(bootProgress ? begin(bootProgress) : serverHere.then(() => ({ menu: null, game: Promise.resolve(askForGame()) })))
  .then(async ({ menu, game }) => {
    if (game) await play(menu, game);
    if (menu && !servedByDevServer()) {
      const flying = (): boolean => ['transit', 'flight'].includes(menu.shell.machine.state().main);
      // (A browser that keeps nothing plays all the same.)
      setTimeout(() => keepGame(() => !flying()).catch((e: unknown) => console.info(`[app] nothing is kept for the next visit: ${e instanceof Error ? e.message : String(e)}`)), KEEP_AFTER_MS);
    }
  })
  .then(
    () => testApi.markReady(testApi.api.errors.length === 0),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      testApi.reportError(message);
      showLast(notStartedScreen(err, comeBack.flight));
      // (A start that fails at what the server's limits held back: their sentence is the player's.)
      void refusalWords().then((limit) => {
        if (limit !== null) showLast(notStartedScreen(err, comeBack.flight, limit));
      });
      testApi.markReady(false);
    },
  );
