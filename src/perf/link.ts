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
  /** The key holds: the report goes without a press. */
  unasked: boolean;
  over: boolean;
}

let linked: LinkedTest | null = null;
/** The test this page was opened for; null: it is a page like any other, or its test is over. */
export const linkedTest = (): LinkedTest | null => (linked && !linked.over ? linked : null);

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
  const unasked = await keyHolds(api, link);
  const before = kept.last();
  // (A page whose test came to its end and was never sent is not this case: that report waits under Settings, or is made anew.)
  const died = before !== null && before.at !== null && before.batch === link.batch;
  const report = died ? { ...before, run: link.run } : newReport('game', { batch: link.batch, run: link.run, build, at: 'loading the game' });
  linked = { link, report, screen, shelf: kept, api, unasked, over: false };
  if (died) {
    linked.over = true;
    // (The next page at this link tries again.)
    await finish({ screen, shelf: kept, report, api, name: (id) => id, unasked, close: null });
    kept.clear();
    return false;
  }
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
  void finish({ screen: test.screen, shelf: test.shelf, report, api: test.api, name: (id) => id, unasked: test.unasked, close: null });
}
