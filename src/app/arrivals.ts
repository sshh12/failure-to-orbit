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
   * report, and counts as an answer here. `of`: the features of another renderer than the one on the screen; `behind`: nobody waits
   * for it there yet.
   */
  ask(of?: PictureFeatures, behind?: boolean): Promise<unknown>;
  /** It is asked of the render features, which have to have started. */
  needsScene?: boolean;
  /**
   * The features of a renderer that takes the place of another are asked for it too: 'before' it is seen, or 'behind' that, for until
   * then both are held. What is of the place the player is at comes before, whatever it says here.
   */
  ofPicture?: 'before' | 'behind';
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
  /** The player goes to a place, or is there: these rows are its. */
  goTo(...rows: Arrival[]): void;
  /** Another renderer is about to take the place of the one on the screen (null: no longer), or is `seen` from now on. Its features are asked for what the page has asked of the other's: for what is due before at once, and for the rest in a calm moment. */
  nextPicture(of: PictureFeatures | null, seen?: boolean): void;
  /** It has what it is asked for now. */
  nextPictureReady(): boolean;
  /** Its answer is here. */
  isIn(what: string): boolean;
  report(): ArrivalReport[];
}

const laneOf = (row: Arrival): Lane => (row.moment === 'clickable' ? 'now' : row.moment === 'controllable' ? 'place' : row.moment === 'ahead' ? 'ahead' : row.bytes < LARGE_BYTES ? 'better' : 'idle');

export function createArrivals(queue: LoadQueue, now: () => number): Arrivals {
  const rows: (Arrival & ArrivalReport & { lane: Lane | null })[] = [];
  let scene = false;
  /** The rows of the place the player is at. */
  let here: ReadonlySet<string> = new Set();
  let next: { of: PictureFeatures; seen: boolean; asked: Set<string>; out: number } | null = null;
  /** What it has not been asked for yet. */
  const due = (to: NonNullable<typeof next>) => rows.filter((r) => r.ofPicture && r.askedAt !== null && !to.asked.has(r.what) && (to.seen || r.ofPicture === 'before' || here.has(r.what)));
  const askNext = (calm: boolean): void => {
    const to = next;
    if (!to || (to.seen && !calm)) return;
    const list = due(to).sort((a, b) => Number(here.has(b.what)) - Number(here.has(a.what)) || MOMENTS.indexOf(a.moment) - MOMENTS.indexOf(b.moment));
    const over = (): void => void to.out--;
    for (const row of list) {
      to.asked.add(row.what);
      to.out++;
      row.ask(to.of, to.seen).then(over, over);
    }
  };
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
          // (Of the one that is seen: a row that is asked for from now on goes to no other.)
          if (next?.seen) next.asked.add(row.what);
          return row.ask();
        },
      });
      if (!first) return;
      const answered = (): void => void (row.inAt = now());
      answer.then(answered, answered);
    });
  };
  const add = (...more: Arrival[]): void => {
    for (const row of more) {
      const known = rows.find((r) => r.what === row.what);
      if (!known) rows.push({ ...row, askedAt: null, inAt: null, lane: null });
      else if (MOMENTS.indexOf(row.moment) < MOMENTS.indexOf(known.moment)) known.moment = row.moment;
    }
    hand();
  };
  return {
    add,
    goTo(...place) {
      here = new Set(place.map((r) => r.what));
      add(...place);
    },
    step(state) {
      scene = state.scene;
      hand();
      queue.step({ calm: state.calm, line: state.line ?? null });
      askNext(state.calm);
    },
    forget(...what) {
      for (const w of what) {
        const i = rows.findIndex((r) => r.what === w && r.moment === 'ahead' && r.askedAt === null);
        if (i < 0) continue;
        rows.splice(i, 1);
        queue.forget(w);
      }
    },
    nextPicture(of, seen = false) {
      if (of === null) next = null;
      else if (next?.of === of) next.seen = seen;
      else next = { of, seen, asked: new Set(), out: 0 };
    },
    nextPictureReady: () => next === null || (next.out === 0 && due(next).length === 0),
    isIn: (what) => rows.some((r) => r.what === what && r.inAt !== null),
    report: () => rows.map(({ what, moment, bytes, askedAt, inAt }) => ({ what, moment, bytes, askedAt, inAt })),
  };
}
