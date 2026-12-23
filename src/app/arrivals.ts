/**
 * WHAT ARRIVES WHEN: the one table of what a page with a menu asks for, in the order the player needs it.
 *
 *   clickable     what the title's key needs. Asked for the moment it is named.
 *   controllable  what a ship that answers its pilot needs, in the table's order. Asked for at once, or as soon as the
 *                 scene can take it (`needsScene`).
 *   better        what makes the picture and the sound better and holds nobody up. One thing after another, only while
 *                 nothing controllable is on its way and no player waits for a ship. What is LARGE comes last and never
 *                 in the page's first minute.
 *
 * A row is data: what it is, its moment, its size, how it is asked for. A place (a pad and the craft on it, and any later
 * kind of place) adds its rows when the page learns that the player is going there, and a row that is known already is
 * the same row, with the earlier of its two moments.
 */
export type Moment = 'clickable' | 'controllable' | 'better';

export interface Arrival {
  /** Its name; the same name is the same thing. */
  what: string;
  moment: Moment;
  /** About how many bytes cross the link for it. */
  bytes: number;
  /** Ask for it. Resolves when it is IN, not when it is asked for: what comes behind it waits for that. A refusal is the asker's to report, and counts as an answer here. */
  ask(): Promise<unknown>;
  /** It is asked of the render features, which have to have started. */
  needsScene?: boolean;
  /** Something that is on its way in pieces may take the link, or must leave it to a player who waits. */
  may?(have: boolean): void;
}

export const LARGE_BYTES = 20e6;
export const FIRST_MINUTE_MS = 60_000;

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
  /** A frame of the page: `scene`, the features have started; `calm`, no player waits for a ship. */
  step(state: { scene: boolean; calm: boolean }): void;
  /** Its answer is here. */
  isIn(what: string): boolean;
  report(): ArrivalReport[];
}

export function createArrivals(now: () => number): Arrivals {
  const rows: (Arrival & ArrivalReport & { mayHave: boolean })[] = [];
  let scene = false;
  const ask = (row: (typeof rows)[number]): void => {
    row.askedAt = now();
    const answered = (): void => void (row.inAt = now());
    try {
      row.ask().then(answered, answered);
    } catch {
      answered();
    }
  };
  const askWhatIsDue = (): void => {
    for (const row of rows) if (row.askedAt === null && row.moment !== 'better' && (scene || !row.needsScene)) ask(row);
  };
  return {
    add(...more) {
      for (const row of more) {
        const known = rows.find((r) => r.what === row.what);
        if (!known) rows.push({ ...row, askedAt: null, inAt: null, mayHave: true });
        else if (known.moment === 'better') known.moment = row.moment;
      }
      askWhatIsDue();
    },
    step(state) {
      scene = state.scene;
      askWhatIsDue();
      const free = state.calm && !rows.some((r) => r.moment !== 'better' && r.inAt === null);
      let busy = false;
      for (const row of rows) {
        if (row.moment !== 'better' || row.askedAt === null) continue;
        if (row.inAt === null) busy = true;
        // (Also of a row that is in: more of it may be asked for later.)
        if (row.may && row.mayHave !== free) row.may((row.mayHave = free));
      }
      if (!free || busy) return;
      const due = (row: Arrival & ArrivalReport): boolean => row.moment === 'better' && row.askedAt === null && (scene || !row.needsScene);
      const next = rows.find((r) => due(r) && r.bytes < LARGE_BYTES) ?? (now() >= FIRST_MINUTE_MS ? rows.find(due) : undefined);
      if (next) ask(next);
    },
    isIn: (what) => rows.some((r) => r.what === what && r.inAt !== null),
    report: () => rows.map(({ what, moment, bytes, askedAt, inAt }) => ({ what, moment, bytes, askedAt, inAt })),
  };
}
