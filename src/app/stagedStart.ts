/**
 * THE STAGED START OF THE RENDER FEATURES (the cold start's target T1: the title over the live planet; the lead's
 * decision of 2026-12-03 on run c10, where the nine starts one after the other were 5.06 s of the 13.5 s before
 * the first frame and the wait for every pipeline made ahead 3.24 s more).
 *
 *  - THE FIRST STAGE starts before the page's first frame. Side by side (the menu path: the features the title's
 *    picture is drawn with): every start is begun, in the registration order, each in a task of its own, and
 *    none waits for another's - what a start waits for (its data, its pipelines' creation, the reader's boot
 *    pack) it waits for beside the others. Or one after the other (the direct path: every feature, as its
 *    pages were recorded).
 *  - THE SECOND STAGE starts BEHIND the first frame, one feature at a time, with a frame drawn between two
 *    starts: no two starts' work falls into one frame, and a start that holds a frame holds one.
 *
 * WHAT IS NOT DECIDED HERE: the order in which the core runs the features' hooks (featureTiming.ts states the
 * registration order in `order`, whenever a start ends), and what the page offers while a feature has not
 * started (game.ts: a ship waits for every start).
 *
 * A start that fails: in the first stage `first` rejects with its error (the boot fails with that word, as it
 * did); behind the first frame `behind()` rejects and no later start is begun.
 */
export type StartStage = 'first' | 'behind';

export interface StagedStartOptions<F extends { id: string }> {
  /** The features in registration order. */
  features: readonly F[];
  /** Whether a feature starts before the first frame. */
  isFirst(feature: F): boolean;
  /** True: the first stage's starts run side by side; false: one after the other. */
  sideBySide: boolean;
  /** Start one feature (`Renderer.addFeature`): resolves when its start is over. */
  start(feature: F, stage: StartStage): Promise<void>;
  /** A turn of the event loop (taskTurn.ts): between the beginnings of two starts that run side by side. */
  turn(): Promise<void>;
  /** Resolves when the next frame has been drawn: between two starts behind the first frame. */
  frame(): Promise<void>;
  /** A start is about to begin: its place among the starts of its stage (the status line's words). */
  onBegin?(feature: F, stage: StartStage, index: number, of: number): void;
}

export interface StagedStart {
  /** Resolves when every start of the first stage is over; rejects with the first failure. */
  readonly first: Promise<void>;
  /**
   * Begin the starts behind the first frame (once: a second call returns the same promise); resolves when the
   * last is over, at once when the second stage is empty.
   */
  behind(): Promise<void>;
  /** The feature's start is over. */
  started(id: string): boolean;
  /** Ids of the features whose start is not over yet, in registration order. */
  starting(): string[];
  /** Every start is over. */
  readonly complete: boolean;
}

export function stageStarts<F extends { id: string }>(o: StagedStartOptions<F>): StagedStart {
  const done = new Set<string>();
  const firstStage = o.features.filter((f) => o.isFirst(f));
  const secondStage = o.features.filter((f) => !o.isFirst(f));
  const run = async (f: F, stage: StartStage, index: number, of: number): Promise<void> => {
    o.onBegin?.(f, stage, index, of);
    await o.start(f, stage);
    done.add(f.id);
  };
  const first = (async () => {
    if (!o.sideBySide) {
      for (let i = 0; i < firstStage.length; i++) await run(firstStage[i]!, 'first', i, firstStage.length);
      return;
    }
    const starts: Promise<void>[] = [];
    for (let i = 0; i < firstStage.length; i++) {
      const p = run(firstStage[i]!, 'first', i, firstStage.length);
      // (All of them are awaited together below; one that fails before then must not be an unhandled rejection.)
      p.catch(() => undefined);
      starts.push(p);
      if (i < firstStage.length - 1) await o.turn();
    }
    await Promise.all(starts);
  })();
  let behind: Promise<void> | null = null;
  return {
    first,
    behind: () =>
      (behind ??= (async () => {
        for (let i = 0; i < secondStage.length; i++) {
          await o.frame();
          await run(secondStage[i]!, 'behind', i, secondStage.length);
        }
      })()),
    started: (id) => done.has(id),
    starting: () => o.features.filter((f) => !done.has(f.id)).map((f) => f.id),
    get complete() {
      return done.size === o.features.length;
    },
  };
}
