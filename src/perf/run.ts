/**
 * THE RUN OF A PERFORMANCE TEST: the scenes one after the other in the setting the player has, the first once more at the end, and
 * with the player's agreement a few of them in the other settings. What it needs of the game and the page comes in as `PerfHost`.
 *
 * NOTHING HERE WAITS WITHOUT AN END: what a scene still loads is waited for so long and no longer, a device whose first scene is
 * slow gets the short version, and whatever ends the run - the last scene, the player, the clock, a lost graphics card - the game
 * has its own scene and its own setting again before it returns. The report is kept after every step, so that a page that dies has
 * left behind how far it got.
 */
import { emptyScene, plainText, say, tenth, type PerfDevice, type PerfReport, type RoundReport, type SceneReport } from '@/core/perf/report';
import type { Pace, SceneRow, SceneTable } from './scenes';

/** A renderer and how it is set. */
export interface Setting {
  renderer: string;
  setting: string;
}

/** What was measured between `measure` and its end. */
export type Measured = Omit<SceneReport, 'id' | 'cut' | 'loaded' | 'missing' | 'seconds' | 'pipelines'>;

export interface PerfHost {
  /** The page's clock, ms, and how much of it the page was not on the screen. */
  now(): number;
  away(): number;
  /** The next frame was drawn, or a moment without one has passed. */
  frame(): Promise<void>;
  /** The page's own start is over and no renderer is on its way. */
  settled(): boolean;
  device(): PerfDevice;
  load(): Record<string, number>;
  line(): number | null;
  current(): Setting;
  others(): Setting[];
  /** Draw with another setting, without keeping it; null: the player's own. A later call takes the place of one under way. */
  use(setting: Setting | null): Promise<void>;
  /** Put a scene in place of the game's, its ship held; null: the game's own again. A later call takes the place of one under way, which then puts nothing there. */
  place(row: SceneRow | null): Promise<void>;
  /** What of the scene is still on its way, by name; empty: everything is there, its light settled. */
  missing(): string[];
  /** The ship flies. */
  go(): void;
  /** Programs built for the graphics card since the last `place`, or since the change of setting before it. */
  pipelines(): [count: number, ms: number, longest: number];
  measure(): { stop(): Promise<Measured> };
  /** The browser has taken the graphics card; whether the page got over it. */
  lost(): boolean;
  blind(): boolean;
  keep(report: PerfReport): void;
  tell(progress: { done: number; of: number; text: string }): void;
}

/** What a page waits for its own start to be over, s. */
const SETTLE_MOST_S = 120;
/** Frames in a row with nothing on its way: what a frame asks for is asked for a frame later. */
const CALM = 8;
/** Another graphics card is waited for so long, s. */
const REGAIN_S = 15;
/** Another renderer that is not there after so long is left out, s. */
const CHANGE_MOST_S = 120;
/** A renderer that was on its way and is no longer wanted is out of the way after so long, s. */
const OVERTAKE_S = 15;
/** A page out of sight for so long is not coming back for this, s. */
const AWAY_MOST_S = 300;
/** A scene that is to be measured for some seconds is given up after so many times as long. */
const DRAG = 4;

/** Names of what is still on its way that a scene tells. */
const MISSING_MOST = 8;

const words = (e: unknown): string => plainText(e instanceof Error ? e.message : String(e), 180);

export async function runPerformance(host: PerfHost, table: SceneTable, report: PerfReport, o: { others: boolean; stop: AbortSignal }): Promise<PerfReport> {
  const began = host.now();
  const awayBefore = host.away();
  /** The clock of the run stands while nobody looks. */
  const clock = (): number => (host.now() - began - (host.away() - awayBefore)) / 1000;
  const keep = (at: string | null): void => {
    report.at = at;
    report.took = tenth((host.now() - began) / 1000);
    report.away = tenth((host.away() - awayBefore) / 1000);
    host.keep(report);
  };
  const over = (): boolean => o.stop.aborted || host.lost() || host.away() - awayBefore > AWAY_MOST_S * 1000;
  /** Until it is so, for so many seconds on the screen; whether it came to be. */
  const until = async (so: () => boolean, most: number, goesOn = (): boolean => !over()): Promise<boolean> => {
    for (const end = clock() + most; clock() < end && goesOn(); await host.frame()) if (so()) return true;
    return false;
  };
  /** Whether `work` came to its end within so many seconds; throws what it threw. What comes of it later is for nobody. */
  const within = async (work: Promise<void>, most: number, goesOn?: () => boolean): Promise<boolean> => {
    let end: { threw: unknown } | 'there' | null = null;
    work.then(
      () => (end = 'there'),
      (e: unknown) => (end = { threw: e }),
    );
    await until(() => end !== null, most, goesOn);
    const ended = end as { threw: unknown } | 'there' | null;
    if (ended !== null && ended !== 'there') throw ended.threw;
    return ended !== null;
  };

  let pace: Pace = report.short ? table.short : table.whole;
  let changed = false;
  let done = 0;
  let of = 1;

  const measured = async (row: SceneRow, name = row.name): Promise<SceneReport> => {
    keep(name);
    host.tell({ done: done++, of, text: name });
    const scene = emptyScene(row.id);
    const cut = (): SceneReport['cut'] => (o.stop.aborted ? 'cancelled' : host.lost() ? 'lost' : 'hidden');
    try {
      const from = clock();
      // (The ground under a ship comes over the line: a slow one has the whole time for it, and again for what the picture wants.)
      if (!(await within(host.place(row.scenario === undefined ? null : row), pace.loadS))) return { ...scene, cut: over() ? cut() : 'loading', missing: ['the ship and its ground'], pipelines: host.pipelines() };
      let calm = 0;
      const there = await until(() => (calm = host.missing().length === 0 ? calm + 1 : 0) >= CALM, pace.loadS);
      if (there) scene.loaded = tenth(clock() - from);
      else scene.missing = host.missing().slice(0, MISSING_MOST).map((x) => plainText(x, 48));
      host.go();
      await until(() => false, pace.settleS);
      if (over()) return { ...scene, cut: cut(), pipelines: host.pipelines() };
      const measuring = host.measure();
      const at = clock();
      const wall = host.now();
      const away = host.away();
      await until(() => clock() - at >= pace.measureS, pace.measureS * DRAG);
      const seconds = tenth((host.now() - wall - (host.away() - away)) / 1000);
      Object.assign(scene, await measuring.stop(), { seconds, pipelines: host.pipelines() });
      scene.cut = over() ? cut() : scene.frames === 0 ? 'failed' : there ? null : 'loading';
    } catch (e) {
      scene.cut = over() ? cut() : 'failed';
      say(report, `${row.id}: ${words(e)}`);
    }
    return scene;
  };

  const round = async (setting: Setting, rows: readonly SceneRow[], first: boolean): Promise<void> => {
    const r: RoundReport = { ...setting, own: first, scenes: [], again: null };
    const from = clock();
    report.rounds.push(r);
    let left = [...rows];
    while (left.length > 0 && !over()) {
      if (r.scenes.length > 0 && clock() - from > pace.totalS) {
        // (What the short version plays is played by every device: it is what they are compared by.)
        const stay = left.filter((x) => first && x.short);
        if (stay.length < left.length) report.ended = 'time';
        of -= left.length - stay.length;
        left = stay;
        if (left.length === 0) break;
      }
      const scene = await measured(left.shift()!);
      r.scenes.push(scene);
      keep(report.at);
      if (first && r.scenes.length === 1 && !report.short && scene.frames > 0 && scene.frame[0] > table.slowFrameMs) {
        report.short = true;
        pace = table.short;
        left = left.filter((x) => x.short);
        of = 2 + left.length;
      }
    }
    // (What the heat has done since: the same picture at the start and at the end.)
    if (first && r.scenes.length > 1 && !over()) r.again = await measured(rows[0]!, `${rows[0]!.name}, once more`);
    keep(report.at);
  };

  try {
    keep('waiting for the page to finish loading');
    host.tell({ done: 0, of, text: 'Waiting for the game to finish loading' });
    // (A renderer that is still on its way stays away while the one on the screen is measured.)
    if (!(await until(() => host.settled(), SETTLE_MOST_S)) && !over()) await within(host.use(null), OVERTAKE_S);
    const start = host.current();
    report.device = host.device();
    report.load = host.load();
    report.line = host.line();
    const rows = table.scenes.filter((x) => !report.short || x.short);
    const others = o.others ? host.others() : [];
    const few = table.scenes.filter((x) => x.others);
    of = rows.length + 1 + others.length * few.length;
    await round(start, rows, true);
    // (How often the screen asks for a picture is known once it has been watched.)
    report.device = host.device();
    for (const setting of others) {
      if (over()) break;
      host.tell({ done, of, text: `Changing the graphics to ${setting.setting}` });
      keep(`changing to ${setting.renderer} ${setting.setting}`);
      await host.place(null);
      changed = true;
      let why = 'it took too long to start';
      const there = await within(host.use(setting), CHANGE_MOST_S).catch((e: unknown) => {
        why = words(e);
        return false;
      });
      if (!there) {
        if (!over()) say(report, `${setting.renderer} ${setting.setting}: ${why}`);
        continue;
      }
      pace = { ...pace, totalS: table.short.totalS };
      if (!over()) await round(setting, few, false);
    }
    report.ended = o.stop.aborted ? 'cancelled' : over() ? 'broken' : (report.ended ?? 'whole');
  } catch (e) {
    report.ended = 'broken';
    say(report, words(e));
  }
  host.tell({ done: of, of, text: 'Putting your own settings back' });
  if (host.lost()) {
    say(report, 'The browser lost the graphics card during the test.');
    report.ended = 'broken';
  }
  // (Whatever it was that ended the test: the player's picture is what comes back.)
  await host.place(null).catch((e: unknown) => say(report, words(e)));
  if (host.lost()) await until(() => !host.blind(), REGAIN_S, () => host.blind());
  else if (changed) {
    const back = (why: string): void => say(report, `back to the player's setting: ${why}`);
    await within(host.use(null), CHANGE_MOST_S, () => !host.lost()).then((there) => there || back('it took too long to start'), (e: unknown) => back(words(e)));
  }
  keep(null);
  return report;
}
