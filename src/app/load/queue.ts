/**
 * THE QUEUE OF WHAT THE PAGE LOADS, in five lanes:
 *
 *   now      what the title's key needs
 *   place    what one needs to see and to move where one stands
 *   ahead    the next place of the journey, before one gets there (./ahead.ts)
 *   better   what makes picture and sound better and holds nobody up
 *   idle     what is large, or for another day: never in the page's first minute
 *
 * A lower lane sends nothing while a higher one has something that waits, and the last two nothing while a higher one has anything
 * unfinished or a player waits for something. The bytes on their way are bounded by the line (./line.ts), whoever carries them.
 */
import { createLine, type Line } from './line';

export type Lane = 'now' | 'place' | 'ahead' | 'better' | 'idle';
const LANES: readonly Lane[] = ['now', 'place', 'ahead', 'better', 'idle'];
const BETTER = LANES.indexOf('better');
export const FIRST_MINUTE_MS = 60_000;
/** What the last two lanes may cost a player who pays for each byte, a session. */
export const METERED_BYTES = 15e6;
const URGENT_PART = 0.85;
/** How often who carries for the queue is asked what has arrived, ms. */
const ASK_CARRIERS_MS = 1000;

export interface Want<T = unknown> {
  key: string;
  lane: Lane;
  /** Estimated bytes, for the lead time and the room on the line; asked for when its turn comes, where the want fits itself to the room. */
  bytes: number | (() => number);
  /** Seconds until it will be missed; sorts inside a lane. */
  by: number;
  /** `got`: so many bytes more are in (without it, all of them are when it resolves). */
  run(signal: AbortSignal, got: (bytes: number) => void): Promise<T>;
  /** Memory it holds when it is in, bytes: the last two lanes begin nothing that would not fit. */
  holds?: number;
  /** Its bytes are asked for elsewhere, as wants of their own or by a carrier: it has its turn here, and takes no room on the line. Of these the last two lanes have one at a time. */
  elsewhere?: boolean;
  /** It belongs to a want that is under way, which has been counted. */
  part?: boolean;
}

/** Somebody who loads with requests of their own, in a worker. */
export interface Carrier {
  allow(bytes: number): void;
  /** All that has arrived so far, and what is on its way now, bytes. */
  read(): Promise<{ received: number; onWay: number }>;
}

export interface LoadQueue {
  /** The same key is the same thing: a second asking gets the first one's answer, in the earlier of the two lanes. */
  ask<T>(w: Want<T>): Promise<T>;
  /** No longer near: what waits is dropped, and a request that is under way is aborted when less than half of it is in. Its promise rejects. */
  forget(key: string): void;
  /** A frame of the page. `calm`: no player waits for anything. `line`: the newest round trip of the game's socket (`LinkState.line`, null without one); each object is heard once. */
  step(s: { calm: boolean; line: { excessMs: number } | null }): void;
  carrier(c: Carrier): void;
  /** Told of each want of the last two lanes and of `ahead` as it begins: the page is about to grow. */
  onGrowth(told: (key: string) => void): void;
  /** The player pays for this line and wants all of it anyway. */
  everything(): void;
  readonly line: Pick<Line, 'rate' | 'excess' | 'room'> & { readonly metered: boolean };
}

export interface LoadQueueOptions {
  /** The page's clock, ms. */
  now(): number;
  /** Most requests and bytes on their way. */
  requests: number;
  onWay: number;
  /** What the carriers may have on their way while the game has no socket that would wait for it (default: `onWay`). */
  onWayAlone?: number;
  metered?: boolean;
  /** What the browser says of the line, bit/s. */
  firstRate?: number | null;
  /** Nothing of the last two lanes on this page. */
  plain?: boolean;
  /** Does so much memory fit? */
  fits?(bytes: number): boolean;
}

interface Row extends Want<any> {
  bytes: number;
  fit: (() => number) | null;
  place: number;
  answer: Promise<any>;
  resolve(v: any): void;
  reject(e: unknown): void;
  /** Null: it waits. */
  out: { at: number; got: number; stop: AbortController } | null;
}

const forgotten = (key: string): Error => new DOMException(`${key} is no longer wanted`, 'AbortError');

export function createLoadQueue(o: LoadQueueOptions): LoadQueue {
  const line = createLine({ most: o.onWay, firstRate: o.firstRate });
  const rows = new Map<string, Row>();
  const carriers: { c: Carrier; received: number | null; onWay: number; busy: boolean; allowed: number; asked: boolean }[] = [];
  let told: (key: string) => void = () => undefined;
  let next = 0;
  let calm = false;
  let metered = o.metered ?? false;
  let spent = 0;
  let heard: { excessMs: number } | null = null;
  let steppedAt = o.now();
  let askedCarriersAt = -Infinity;

  const own = (): Row[] => [...rows.values()].filter((r) => r.out && !r.elsewhere);
  const onOwnWay = (): number => own().reduce((n, r) => n + Math.max(0, r.bytes - r.out!.got), 0);
  const rank = (r: Row): number => LANES.indexOf(r.lane);

  /** Something a player needs, or is on the way to, is being loaded by the page itself. */
  const urgent = (): boolean => [...rows.values()].some((r) => !r.elsewhere && rank(r) < BETTER);
  /** What the page's own requests have of the room: beside a busy carrier half of it, or nearly all when they are urgent. */
  const ownRoom = (): number => line.room * (!carriers.some((k) => k.busy) ? 1 : urgent() ? URGENT_PART : 1 / 2);
  const carriersRoom = (): number => (heard === null && o.onWayAlone ? o.onWayAlone - onOwnWay() : urgent() ? line.room * (1 - URGENT_PART) : line.room - onOwnWay());

  const send = (r: Row): void => {
    const out = (r.out = { at: o.now(), got: 0, stop: new AbortController() });
    if (rank(r) >= BETTER && !r.part) spent += r.bytes;
    if (rank(r) >= LANES.indexOf('ahead') && !r.part) told(r.key);
    const done = (): void => {
      if (rows.get(r.key) === r) rows.delete(r.key);
    };
    const got = (bytes: number): void => {
      out.got += bytes;
      if (!r.elsewhere) line.carried(bytes);
    };
    let run: Promise<unknown>;
    try {
      run = r.run(out.stop.signal, got);
    } catch (e) {
      run = Promise.reject(e);
    }
    run.then(
      (v) => {
        if (out.got === 0) got(r.bytes);
        done();
        r.resolve(v);
        pump();
      },
      (e: unknown) => {
        done();
        r.reject(e);
        pump();
      },
    );
  };

  const fits = (r: Row): boolean => !(r.holds && o.fits && !o.fits(r.holds));
  const affordable = (r: Row): boolean => !(metered && spent + r.bytes > METERED_BYTES);
  /** Nothing keeps the last two lanes from loading at all. */
  const mayBetter = (): boolean => calm && !o.plain && [...rows.values()].every((x) => rank(x) >= BETTER);
  /** May this want of theirs begin now? One behind it may all the same. */
  const begins = (r: Row, waiting: readonly Row[]): boolean => {
    if (r.part) return true;
    if (!inFrame || !fits(r) || !affordable(r)) return false;
    if (r.elsewhere && [...rows.values()].some((x) => x.out && x.elsewhere && !x.part && rank(x) >= BETTER)) return false;
    return r.lane !== 'idle' || (o.now() >= FIRST_MINUTE_MS && !waiting.some((x) => x.lane === 'better' && !x.part && fits(x) && affordable(x)));
  };

  let pumping = false;
  /** The page has just said whether a player waits: only then is something new of the last two lanes begun. */
  let inFrame = false;
  function pump(): void {
    // (What is begun may ask for more in the same breath.)
    if (pumping) return;
    pumping = true;
    try {
      for (let again = true; again; ) {
        again = false;
        const waiting = [...rows.values()].filter((r) => !r.out).sort((a, b) => rank(a) - rank(b) || a.by - b.by || a.place - b.place);
        for (const r of waiting) {
          if (rank(r) >= BETTER) {
            if (!mayBetter()) break;
            if (!begins(r, waiting)) continue;
          }
          if (r.fit) r.bytes = r.fit();
          if (!r.elsewhere) {
            const out = own();
            if (out.length > 0 && (out.length >= o.requests || onOwnWay() + r.bytes > ownRoom())) break;
          }
          send(r);
          again = true;
          break;
        }
      }
    } finally {
      pumping = false;
    }
  }

  const allow = (): void => {
    for (const k of carriers) {
      const room = Math.max(1, Math.round(carriersRoom()));
      if (Math.abs(room - k.allowed) < 0.1 * k.allowed) continue;
      k.allowed = room;
      k.c.allow(room);
    }
  };
  const askCarriers = (): void => {
    for (const k of carriers) {
      if (k.asked) continue;
      k.asked = true;
      k.c.read().then(
        ({ received, onWay }) => {
          k.asked = false;
          if (k.received !== null) line.carried(Math.max(0, received - k.received));
          k.busy = onWay > 0 || (k.received !== null && received > k.received);
          k.received = received;
          k.onWay = onWay;
        },
        () => (k.asked = false),
      );
    }
  };

  return {
    ask<T>(w: Want<T>): Promise<T> {
      const known = rows.get(w.key);
      if (known) {
        if (LANES.indexOf(w.lane) < rank(known)) known.lane = w.lane;
        known.by = Math.min(known.by, w.by);
        pump();
        return known.answer as Promise<T>;
      }
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const answer = new Promise<T>((yes, no) => ([resolve, reject] = [yes, no]));
      rows.set(w.key, { ...w, bytes: typeof w.bytes === 'number' ? w.bytes : 0, fit: typeof w.bytes === 'number' ? null : w.bytes, place: next++, answer, resolve, reject, out: null });
      pump();
      return answer;
    },
    forget(key) {
      const r = rows.get(key);
      if (!r) return;
      if (r.out) {
        const since = (o.now() - r.out.at) / 1000;
        if (Math.max(r.out.got, (since * line.rate) / 8) * 2 >= r.bytes) return;
        r.out.stop.abort(forgotten(key));
      }
      rows.delete(key);
      r.reject(forgotten(key));
      pump();
    },
    step(s) {
      const now = o.now();
      // (A page that was not drawn for a while has measured nothing meanwhile.)
      const dt = Math.min(1, (now - steppedAt) / 1000);
      steppedAt = now;
      calm = s.calm;
      line.step(dt, onOwnWay() + carriers.reduce((n, k) => n + k.onWay, 0));
      if (s.line !== heard) line.heard((heard = s.line)?.excessMs ?? null);
      if (now - askedCarriersAt >= ASK_CARRIERS_MS) {
        askedCarriersAt = now;
        askCarriers();
      }
      inFrame = true;
      pump();
      inFrame = false;
      allow();
    },
    carrier: (c) => void carriers.push({ c, received: null, onWay: 0, busy: false, allowed: 0, asked: false }),
    onGrowth: (f) => void (told = f),
    everything() {
      metered = false;
      pump();
    },
    line: {
      get rate() {
        return line.rate;
      },
      get excess() {
        return line.excess;
      },
      get room() {
        return line.room;
      },
      get metered() {
        return metered;
      },
    },
  };
}
