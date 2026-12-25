/**
 * WHAT THE LINE CARRIES, AND HOW MUCH MAY BE ON ITS WAY. The game's own socket shares the line with everything that is loaded: what
 * waits in front of a narrow place delays the ship's answer to its pilot. So the bytes on their way are cut when the socket's
 * round trip grows, and come back slowly when it is short again.
 */

/** The socket's round trip over its floor, ms: beyond the first the loads stand back, under the second they may have more. */
export const EXCESS_MOST_MS = 50;
export const EXCESS_CALM_MS = 25;
/** What comes back of the room in a second, as a factor; near the room that was too much the last time it feels its way. */
const REGROWTH = 1.25;
const FEELING = 1.02;
const NEAR_FULL = 0.5;
const RECENT = 3;
/** One request of this size is always worth making. */
export const ROOM_LEAST = 32 * 1024;
/** The rate is a mean over about so long of loading, s. */
const RATE_SECONDS = 8;
/** What a line is taken for before anything has crossed it, bit/s, and for how long that word counts, s. */
const FIRST_RATE = 5e6;
const FIRST_SECONDS = 1;

export interface Line {
  /** Smoothed goodput while something was loaded, bit/s. */
  readonly rate: number;
  /** Round trip of the socket over its floor, ms. */
  readonly excess: number;
  /** Bytes that may be on their way now. */
  readonly room: number;
  /** So many bytes have arrived. */
  carried(bytes: number): void;
  /** Time has passed, s; `onWay`: bytes of requests that are out. */
  step(dt: number, onWay: number): void;
  /** The socket's round trip over its floor was measured (null: there is no socket). */
  heard(excessMs: number | null): void;
}

export function createLine(o: { most: number; firstRate?: number | null }): Line {
  let seconds = FIRST_SECONDS;
  let bytes = ((o.firstRate ?? FIRST_RATE) / 8) * FIRST_SECONDS;
  let room = o.most;
  let excess = 0;
  /** The last few round trips over the floor: the room grows while all of them were short. */
  let recent: number[] = [];
  /** The next round trip may have begun before the last cut: it says nothing of it. */
  let cut = false;
  let mostOnWay = 0;
  /** What was on its way when the line was last too full. */
  let full = Infinity;
  return {
    get rate() {
      return (8 * bytes) / seconds;
    },
    get excess() {
      return excess;
    },
    get room() {
      return room;
    },
    carried: (n) => void (bytes += n),
    step(dt, onWay) {
      mostOnWay = Math.max(mostOnWay, onWay);
      if (onWay > 0) {
        const kept = Math.exp(-dt / RATE_SECONDS);
        bytes *= kept;
        seconds = seconds * kept + dt;
      }
      if (Math.max(excess, ...recent) <= EXCESS_CALM_MS) room = Math.min(o.most, room * (room < NEAR_FULL * full ? REGROWTH : FEELING) ** dt);
    },
    heard(ms) {
      if (ms === null || cut) {
        cut = false;
        recent = [];
        if (ms === null) excess = 0;
        return;
      }
      recent = [...recent.slice(1 - RECENT), ms];
      // (The middle one: a single late answer is a long frame of the page, not a full line.)
      excess = [0, 0, ...recent].slice(-RECENT).sort((x, y) => x - y)[RECENT >> 1]!;
      if (excess > EXCESS_MOST_MS) {
        // (What waits is in proportion to what was sent: a long queue is not halved seven times.)
        const sent = Math.min(room, mostOnWay || room);
        full = sent;
        room = Math.max(ROOM_LEAST, sent * Math.min(1 / 2, EXCESS_MOST_MS / excess));
        cut = true;
      }
      mostOnWay = 0;
    },
  };
}
