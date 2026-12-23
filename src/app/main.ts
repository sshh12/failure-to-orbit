/**
 * Application entry point: THE SMALL CHUNK the capability gate (src/gate, inlined in index.html) requests when
 * its checks have passed. It installs window.__test (error capture starts before anything can fail), reads what
 * the page was asked for (settings.ts: the menu path or the direct path), puts the boot's progress on the page
 * (the first paint's boot screen with a live status line on the menu path; the loading screen on the direct
 * path) and only then asks for the program (boot.ts: the renderer, the simulation, the shell and everything
 * else, one large chunk).
 *
 * WHY TWO CHUNKS: the first paint after the gate is this module and what it
 * imports statically, a few tens of kilobytes, so the page's first status line does not wait for the megabytes
 * of the program, and what the boot set's budget counts as the first paint is small. Nothing here may import the
 * renderer, the simulation or the shell statically (tests/unit/app/entry.test.ts holds the list).
 */
import { installTestApi } from '@/core/testing/testApi';
import { refusalWords } from '@/gate/refusal';
import { createBootProgress } from './bootProgress';
import { createComeBack, notStartedScreen, type LastScreen } from './comeBack';
import { definitionsAhead } from './defsAhead';
import { deliveryAhead, servedByDevServer } from './deliveryAhead';
import { createLoadingScreen, type LoadingReport, type LoadingScreen } from './loading';
import type { PictureModule } from './picture';
import { isDirectPath, readSettings } from './settings';
import { fitSmallScreen } from './smallScreen';
import { graphicsTier } from './tier';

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

// WHAT THE ENTRY ASKS FOR BESIDE THE PROGRAM'S DOWNLOAD (the cold start's first seconds: nothing waits for the
// megabytes of the program that does not need them).
// FIRST, where the data comes from (deliveryAhead.ts): the endpoint document, and when it answers the pack list.
// Asked for by the program they were queued behind the definitions' files (run c12: the document answered a
// second late, the boot pack was asked for at 2.33 s, the terrain's start stood 1.58 s for it). THE BOOT PACK
// ITSELF IS ASKED FOR WHEN THE PROGRAM HAS ARRIVED (below): beside the program its megabytes delayed the
// program's start and the title on black (run c14).
// THEN THE DEFINITIONS (defsAhead.ts): their listing now, their 235 files - a round trip each, less than a
// megabyte in all - behind those two requests; asked for by the program they were 1.9 s of the cold start in
// which the link stood nearly idle (run c10).
const entryAt = performance.now();
const askEndpoints = settings.endpoints ?? !servedByDevServer();
const ahead = deliveryAhead(window.fetch.bind(window), location.href, { askEndpoints, bootPack: settings.bootPack });
const definitions = definitionsAhead('/defs', ahead.issued);
// THE RENDERER beside the program: the one of the two this page draws with.
let kept: Storage | null = null;
try {
  kept = window.localStorage;
} catch {
  // This browser keeps nothing.
}
const tier = graphicsTier(settings.graphics, window.__ftoGate?.report.tier ?? null, kept);
document.documentElement.dataset['graphics'] = tier;
const picture: Promise<PictureModule> = tier === 'lite' ? import('./litePicture') : import('./fullPicture');
// (Awaited by the game; a program that does not arrive must not leave this one unhandled.)
picture.catch(() => undefined);
import('./boot')
  .then((program) => {
    // THE PROGRAM HAS ARRIVED: the boot pack's megabytes cross the link from here on, not beside the program's.
    ahead.programArrived();
    // (The boot's steps as user-timing measures, `app.boot.<step>`: the cold-start spec reads them into its record.)
    performance.measure('app.boot.program (requested by the entry, loaded and run)', { start: entryAt, end: performance.now() });
    return program.bootGame({ settings, direct, testApi, loading, bootProgress, tier, picture, definitions, askEndpoints, fetch: ahead.fetch, comeBack, onFatal: showLast });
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
