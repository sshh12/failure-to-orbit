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
import { createBootProgress } from './bootProgress';
import { createComeBack, notStartedScreen, type LastScreen } from './comeBack';
import { definitionsAhead } from './defsAhead';
import { deliveryAhead, ENDPOINTS_URL, servedByDevServer } from './deliveryAhead';
import { createVisits } from './device/seen';
import { createLoadingScreen, type LoadingReport, type LoadingScreen } from './loading';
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

// WHAT THE ENTRY ASKS FOR, AND WHEN. First where the data comes from (deliveryAhead.ts): the endpoint document, and when
// it answers the pack list and the server's status. With it on the menu path the menu, the link and the file of ships and
// places: a player who wants to fly holds a pad before the program is here.
// THE BOOT PACK ITSELF IS ASKED FOR WHEN THE PROGRAM HAS ARRIVED (below): beside the program its megabytes delayed the
// program's start.
const entryAt = performance.now();
const askEndpoints = settings.endpoints ?? !servedByDevServer();
const ahead = deliveryAhead(window.fetch.bind(window), location.href, { askEndpoints, bootPack: settings.bootPack });
const gate = window.__ftoGate?.report ?? null;
const withoutPicture = (why: string): string => `${why} Your ships and your friends are here all the same.`;
/** Why this device draws no picture; null: it can try. */
const trouble = gate?.result === 'none' && gate.reasonText !== null ? withoutPicture(gate.reasonText) : null;

async function putMenu(progress: NonNullable<typeof bootProgress>): Promise<{ menu: MenuEntry; game: AskedGame | null }> {
  const [{ openMenu }, link, facts] = await Promise.all([import('./start/menuEntry'), import('./start/linkEntry'), menuFactsOfPage()]);
  const menu = openMenu({
    canvas: document.getElementById('viewport')!,
    uiRoot: document.getElementById('ui-root')!,
    facts,
    link,
    // (A page that asks for an endpoint document has a game server; the dev server's page alone has none, and offers Practice.)
    platform: askEndpoints ? (reload) => link.browserPlatform(ahead.fetch, new URL(ENDPOINTS_URL, location.href).href, reload) : null,
    invitedBy: settings.join,
    progress: () => ({ steps: progress.steps(), pictureFinal: !progress.active }),
    trouble,
    comeBack,
    silent: settings.mute,
    mounting: () => progress.mounting(),
    reportError: testApi.reportError,
    reducedMotion: settings.reducedMotion,
    uiScale: settings.uiScale,
  });
  // (Beside the menu's type faces, not behind them: the line is free from here on.)
  const game = trouble === null ? askForGame() : null;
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
  const load = (tier: typeof choice.first): Promise<PictureModule> => (tier === 'lite' ? import('./litePicture') : import('./fullPicture'));
  const first = load(choice.first);
  // (Awaited by the game; a program that does not arrive must not leave this one unhandled.)
  first.catch(() => undefined);
  const picture = { first, load, best: choice.best, goesOn: choice.goesOn, changes: !fixed && settings.graphics === null, visits };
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
async function play(menu: MenuEntry | null, { program, ...game }: AskedGame): Promise<void> {
  const { bootGame } = await program;
  try {
    await bootGame({ ...game, settings, direct, testApi, loading, menu, bootProgress, fetch: ahead.fetch, askEndpoints, comeBack, onFatal: showLast });
  } catch (e) {
    if (!(e instanceof Error) || e.name !== 'GpuUnavailableError' || !menu?.cannotDraw(withoutPicture(reasonWords('noAdapter', gate?.browser ?? '', '', gate?.mobile === true)))) throw e;
    console.warn(`[app] no picture: ${e.message}`);
    loading.abort();
  }
}

(bootProgress ? putMenu(bootProgress) : Promise.resolve().then(() => ({ menu: null, game: askForGame() })))
  .then(({ menu, game }) => (game ? play(menu, game) : undefined))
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
