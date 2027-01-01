/**
 * WHAT ARRIVES WHEN: the one table of what a page with a menu asks for, in the order the player needs it.
 *
 *   clickable     what the title's key needs. Asked for the moment it is named.
 *   controllable  what a ship that answers its pilot needs, in the table's order. Asked for at once, or as soon as the
 *                 scene can take it (`needsScene`).
 *   ahead         a place the player is on the way to, before they can see it.
 *   better        what makes the picture and the sound better and holds nobody up. One thing after another, only while
 *                 nothing else is on its way and no player waits for a ship. What is LARGE comes last and never
 *                 in the page's first minute.
 *
 * A row is data: what it is, its moment, its size, how it is asked for. A place (a pad and the craft on it, and any later
 * kind of place) adds its rows when the page learns that the player is going there, and a row that is known already is
 * the same row, with the earlier of its two moments. The table says what there is; the queue (load/queue.ts) says whose turn it is.
 */
import type { RoundTrip } from './load/line';
import type { Lane, LoadQueue } from './load/queue';
import type { PictureFeatures } from './picture';

export type Moment = 'clickable' | 'controllable' | 'ahead' | 'better';
const MOMENTS: readonly Moment[] = ['clickable', 'controllable', 'ahead', 'better'];

export interface Arrival {
  /** Its name; the same name is the same thing. */
  what: string;
  moment: Moment;
  /** About how many bytes cross the link for it. */
  bytes: number;
  /**
   * Ask for it. Resolves when it is IN, not when it is asked for: what comes behind it waits for that. A refusal is the asker's to
   * report, and counts as an answer here. `of`: the features of another renderer than the one on the screen.
   */
  ask(of?: PictureFeatures): Promise<unknown>;
  /** It is asked of the render features, which have to have started. */
  needsScene?: boolean;
  /** Memory it holds when it is in, bytes: what only makes things better is left out where that does not fit. */
  holds?: number;
}

export const LARGE_BYTES = 20e6;

export interface ArrivalReport {
  what: string;
  moment: Moment;
  bytes: number;
  /** The page's clock when it was asked for and when it was in, ms; null: not yet. */
  askedAt: number | null;
  inAt: number | null;
}

export interface Arrivals {
  add(...rows: Arrival[]): void;
  /** A frame of the page: `scene`, the features have started; `calm`, no player waits for a ship; `line`, the newest round trip of the game's socket (null: there is none). */
  step(state: { scene: boolean; calm: boolean; line?: RoundTrip | null }): void;
  /** The player no longer goes there: what is only `ahead` and has not been asked for is taken off the table. */
  forget(...what: string[]): void;
  /** Another renderer is to take the place of this one: what the page has asked of the scene is asked of its features too, one thing after another. */
  askAgain(of: PictureFeatures, wanted: () => boolean): Promise<void>;
  /** Its answer is here. */
  isIn(what: string): boolean;
  report(): ArrivalReport[];
}

const laneOf = (row: Arrival): Lane => (row.moment === 'clickable' ? 'now' : row.moment === 'controllable' ? 'place' : row.moment === 'ahead' ? 'ahead' : row.bytes < LARGE_BYTES ? 'better' : 'idle');

export function createArrivals(queue: LoadQueue, now: () => number): Arrivals {
  const rows: (Arrival & ArrivalReport & { lane: Lane | null })[] = [];
  let scene = false;
  /** Hand the queue what can be asked for, and what has become more pressing. */
  const hand = (): void => {
    rows.forEach((row, by) => {
      const lane = laneOf(row);
      if (row.inAt !== null || row.lane === lane || (row.needsScene && !scene)) return;
      const first = row.lane === null;
      row.lane = lane;
      const answer = queue.ask({
        key: row.what,
        lane,
        bytes: row.bytes,
        by,
        elsewhere: true,
        ...(row.holds !== undefined ? { holds: row.holds } : {}),
        run: () => {
          row.askedAt = now();
          return row.ask();
        },
      });
      if (!first) return;
      const answered = (): void => void (row.inAt = now());
      answer.then(answered, answered);
    });
  };
  return {
    add(...more) {
      for (const row of more) {
        const known = rows.find((r) => r.what === row.what);
        if (!known) rows.push({ ...row, askedAt: null, inAt: null, lane: null });
        else if (MOMENTS.indexOf(row.moment) < MOMENTS.indexOf(known.moment)) known.moment = row.moment;
      }
      hand();
    },
    step(state) {
      scene = state.scene;
      hand();
      queue.step({ calm: state.calm, line: state.line ?? null });
    },
    forget(...what) {
      for (const w of what) {
        const i = rows.findIndex((r) => r.what === w && r.moment === 'ahead' && r.askedAt === null);
        if (i < 0) continue;
        rows.splice(i, 1);
        queue.forget(w);
      }
    },
    async askAgain(of, wanted) {
      const asked = rows.filter((r) => r.needsScene && r.askedAt !== null).sort((a, b) => MOMENTS.indexOf(a.moment) - MOMENTS.indexOf(b.moment));
      for (const row of asked) {
        if (!wanted()) return;
        await row.ask(of).catch(() => undefined);
      }
    },
    isIn: (what) => rows.some((r) => r.what === what && r.inAt !== null),
    report: () => rows.map(({ what, moment, bytes, askedAt, inAt }) => ({ what, moment, bytes, askedAt, inAt })),
  };
}
