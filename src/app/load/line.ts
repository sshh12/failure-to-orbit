/**
 * WHAT THE LINE CARRIES, AND HOW MUCH MAY BE ON ITS WAY. The game's own socket shares the line with everything that is loaded: what
 * waits in front of a narrow place delays the ship's answer to its pilot. So the bytes on their way are cut when the socket's
 * round trip stays long, and come back when it is short again. A line is also late for reasons that are not the loads'; one late answer
 * counts for nothing, loads that arrive as fast as they can are not cut, and a cut that has not helped is taken back.
 */

/** The socket's round trip over its floor, as far as the loads are the cause, ms: beyond the first they stand back, under the second they may have more. */
const EXCESS_MOST_MS = 35;
const EXCESS_CALM_MS = 25;
/** A cut leaves so much of it. */
const EXCESS_LEFT_MS = 15;
/** Under this the line is not felt at all, ms. */
const EXCESS_UNFELT_MS = 15;
/** So many round trips in a row must be long: what waits on the line delays all of them, a line's unrest only some. */
const RECENT = 2;
/** What comes back of the room in a second, as a part of it: little where the line has just been felt, and twice that after every `DOUBLES_S` in which it was not. */
const REGROWTH = 0.25;
const FEELING = 0.02;
const DOUBLES_S = 2;
/** And never so fast that the wait on a full line grows by more than this in a second, ms: the answer to it is some seconds late. */
const FASTEST_MS = 10;
/** A cut after which so much of the lateness is still there was not made at the cause of it. */
const UNHELPED = 0.75;
/** One request of this size is always worth making. */
export const ROOM_LEAST = 32 * 1024;
/** One request takes no more than this part of the room: an answer comes at once, and all of it waits in front of the narrow place. */
export const REQUEST_PART = 1 / 4;
/** The rate is a mean over about so long of loading, s. */
const RATE_SECONDS = 8;
/** And how long the loads themselves are on their way, over so long, s. */
const OWN_SECONDS = 3;
/** What a line is taken for before anything has crossed it, bit/s, and for how long that word counts, s. */
const FIRST_RATE = 5e6;
const FIRST_SECONDS = 1;

/** The socket's newest round trip: its floor, and how much longer this one took, ms. */
export interface RoundTrip {
  floorMs: number;
  excessMs: number;
}

export interface Line {
  /** Smoothed goodput while something was loaded, bit/s. */
  readonly rate: number;
  /** What the loads add to the socket's round trip, ms. */
  readonly excess: number;
  /** Bytes that may be on their way now. */
  readonly room: number;
  /** So many bytes have arrived. */
  carried(bytes: number): void;
  /** Time has passed, s; `onWay`: bytes of requests that are out. */
  step(dt: number, onWay: number): void;
  /** The socket's round trip was measured (null: there is no socket). */
  heard(trip: RoundTrip | null): void;
}

export function createLine(o: { most: number; firstRate?: number | null }): Line {
  let seconds = FIRST_SECONDS;
  let bytes = ((o.firstRate ?? FIRST_RATE) / 8) * FIRST_SECONDS;
  let room = o.most;
  let growth = REGROWTH;
  let excess = 0;
  let recent: number[] = [];
  /** So much of the lateness is there without the loads. */
  let others = 0;
  /** The last cut, until it is known whether it has helped: the room before it, what was on its way, and how late the line was. */
  let cut: { room: number; sent: number; late: number } | null = null;
  /** The next round trip may have begun before the last cut: it says nothing of it. */
  let skip = false;
  /** The socket's shortest round trip, ms. */
  let floor = 0;
  let mostOnWay = 0;
  /** What was on its way (byte seconds) and what came in (bytes), over the last while. */
  let held = 0;
  let came = 0;

  /** `late`: all of the last few round trips were so long over the floor. */
  const judge = (late: number, newest: number): void => {
    // (A byte's mean time on its way is what is on its way over what comes in: loads as quick as the socket wait nowhere.)
    const waitMs = Math.max(0, (1000 * held) / Math.max(1, came) - floor);
    // (What was on its way before the cut still is: nothing can be said of it yet, and it need not be cut twice.)
    if (cut && mostOnWay > room + ROOM_LEAST) return;
    others = mostOnWay === 0 ? late : Math.min(others, late);
    if (cut) {
      const idle = mostOnWay === 0;
      const helped = late <= UNHELPED * cut.late;
      // (Half as much on its way and as late as before: the loads were not it, and they get back what they had.)
      if (!helped && (idle || 2 * room <= cut.sent || room === ROOM_LEAST)) {
        others = late;
        room = Math.max(room, cut.room);
        cut = null;
      } else if (helped) cut = null;
    }
    excess = Math.min(late - others, waitMs);
    if (!cut && excess <= EXCESS_MOST_MS) return;
    // (What is on its way fills the round trip and what waits, so this much of it leaves so much waiting.)
    const before = room;
    const sent = Math.min(room, mostOnWay);
    const left = (sent * (floor + EXCESS_LEFT_MS)) / (floor + excess);
    room = Math.max(ROOM_LEAST, cut ? Math.min(left, cut.sent / 2) : left);
    cut ??= { room: before, sent, late: newest };
    growth = FEELING;
    skip = true;
    recent = [];
  };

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
    carried(n) {
      bytes += n;
      came += n;
    },
    step(dt, onWay) {
      mostOnWay = Math.max(mostOnWay, onWay);
      const fresh = Math.exp(-dt / OWN_SECONDS);
      held = held * fresh + onWay * dt;
      came *= fresh;
      if (onWay > 0) {
        const kept = Math.exp(-dt / RATE_SECONDS);
        bytes *= kept;
        seconds = seconds * kept + dt;
      }
      // (Until a cut is judged the room stays as it is, and one that is not used says nothing of the line.)
      if (cut || 2 * onWay < room) return;
      growth = excess > EXCESS_UNFELT_MS ? Math.max(FEELING, growth / 2 ** dt) : Math.min(REGROWTH, FASTEST_MS / Math.max(1, floor), growth * 2 ** (dt / DOUBLES_S));
      room = Math.min(o.most, room * (1 + growth * Math.max(0, 1 - excess / EXCESS_CALM_MS)) ** dt);
    },
    heard(trip) {
      if (!trip) {
        [excess, others, recent, cut, skip] = [0, 0, [], null, false];
        return;
      }
      floor = trip.floorMs;
      if (skip) {
        skip = false;
      } else {
        recent = [...recent.slice(1 - RECENT), trip.excessMs];
        if (recent.length === RECENT) judge(Math.min(...recent), trip.excessMs);
      }
      mostOnWay = 0;
    },
  };
}
