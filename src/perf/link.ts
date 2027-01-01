/**
 * A LINK THAT TESTS BY ITSELF: `?perftest=<batch>&key=<run key>`, for a round over many devices that nobody sits at. The page signs
 * nobody in, needs no press and no permission, plays the test as soon as the game has loaded, and ends with a mark a script can read
 * (screen.ts). A device that is slow or weak may lose its page long before the test begins, so the report is begun with the page,
 * and what a page that died had written is sent by the next one at the same link, in place of another try.
 */
import { newReport } from './begin';
import { finish } from './finish';
import { createPerfScreen, mark, type PerfScreen } from './screen';
import { keyHolds, readLink, shelf, type Shelf, type TestLink } from './send';
import { say, type PerfReport } from '@/core/perf/report';

export interface LinkedTest {
  link: TestLink;
  report: PerfReport;
  screen: PerfScreen;
  shelf: Shelf;
  api: string | null;
  /** The key holds: the report goes without a press. Null: not asked yet, or the server could not say. */
  unasked: boolean | null;
  over: boolean;
}

let linked: LinkedTest | null = null;
/** The test this page was opened for; null: it is a page like any other, or its test is over. */
export const linkedTest = (): LinkedTest | null => (linked && !linked.over ? linked : null);

/** Whether the report goes by itself. Asked when there is one: nothing of the test waits for the answer. */
export const sendsUnasked = async (test: LinkedTest): Promise<boolean> => (test.unasked ??= await keyHolds(test.api, test.link)) === true;

/** Starts of the link that bring a dead page's report to a server which cannot take it; after them the link tests again. */
const TRIES = 3;

async function apiOf(endpoints: () => Promise<string>, page: string): Promise<{ api: string | null; build: string | null }> {
  try {
    const doc = JSON.parse(await endpoints()) as { api?: unknown; build?: unknown } | null;
    const api: unknown = Array.isArray(doc?.api) ? doc.api[0] : null;
    return { api: typeof api === 'string' ? new URL(api, page).href : null, build: typeof doc?.build === 'string' ? doc.build : null };
  } catch {
    return { api: null, build: null };
  }
}

/** Begins the page's test; false: the last page's report is what this one is for, and the game is not loaded. */
export async function beginLinked(o: { search: string; page: string; endpoints: () => Promise<string>; storage: () => Storage }): Promise<boolean> {
  const link = readLink(o.search);
  if (!link) return true;
  const kept = shelf(o.storage);
  const screen = createPerfScreen(() => document.getElementById('ui-root'));
  const { api, build } = await apiOf(o.endpoints, o.page);
  const before = kept.last();
  // (A page whose test came to its end and was never sent is not this case: that report waits under Settings, or is made anew.)
  const died = before !== null && before.at !== null && before.batch === link.batch;
  const report = died ? { ...before, run: link.run } : newReport('game', { batch: link.batch, run: link.run, build, at: 'loading the game' });
  linked = { link, report, screen, shelf: kept, api, unasked: null, over: false };
  if (died) {
    linked.over = true;
    const later = await finish({ screen, shelf: kept, report, api, name: (id) => id, unasked: await sendsUnasked(linked), close: null });
    // (A server that is away for a moment gets it at the next start; otherwise that one tests again.)
    if (!(later || linked.unasked === null) || kept.missed() >= TRIES) kept.clear();
    return false;
  }
  kept.clear();
  kept.keep(report);
  mark('running', report.id);
  screen.show({ title: 'Performance test', words: ['Loading the game'], quiet: ['Leave this page open and in front.'], buttons: [], running: true });
  return true;
}

/** The page cannot go on: what it had found is all there will be. */
export function linkedBroke(words: string): void {
  const test = linkedTest();
  if (!test) return;
  test.over = true;
  const { report } = test;
  say(report, `${report.at ?? 'afterwards'}: ${words}`);
  report.at = null;
  report.ended = 'broken';
  test.shelf.keep(report);
  void sendsUnasked(test).then((unasked) => finish({ screen: test.screen, shelf: test.shelf, report, api: test.api, name: (id) => id, unasked, close: null }));
}
