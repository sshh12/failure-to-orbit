/**
 * WHEN THE PICTURE CANNOT GO ON: the browser lost the graphics card, or a frame threw. A new page puts either right,
 * and the server still flies the ship: the page is loaded anew into the flight it was in, by itself when the card was
 * lost, else at the press of the last screen's button. What fails again soon after such a return is not walked into once
 * more: the button then leads to the menu.
 */

import type { InUniverse } from './universeLink';

/** What the page was flying when it stopped: a ship of the shared universe, or nothing but the player on their feet there (`vesselId` null), a practice flight, or nothing. */
export type FlightBefore = InUniverse | 'practice' | null;

/** The last screen of a page: what happened, what became of the flight, and the one button that helps. */
export interface LastScreen {
  title: string;
  lines: string[];
  button: string;
}

export interface ComeBack {
  /** The flight the page was loaded anew under, until it is taken up. */
  readonly flight: FlightBefore;
  taken(): void;
  /** False when the page has only just come back from a stop: the same would happen again. */
  readonly allowed: boolean;
  /** The next page of this tab takes this up. False: this browser remembers nothing. */
  remember(flight: FlightBefore): boolean;
}

const KEY = 'fto.comeBack';
/** A second stop within this time of the last return is the same fault, ms. */
const SOON_MS = 5 * 60_000;

export function createComeBack(tab: Pick<Storage, 'getItem' | 'setItem'> | null, now: () => number): ComeBack {
  let stored: { atMs: number; flight: FlightBefore } | null = null;
  try {
    stored = JSON.parse(tab?.getItem(KEY) ?? 'null') as typeof stored;
  } catch {
    // Nothing to come back to.
  }
  const keep = (next: NonNullable<typeof stored>): boolean => {
    stored = next;
    try {
      tab?.setItem(KEY, JSON.stringify(next));
      return tab !== null;
    } catch {
      return false;
    }
  };
  return {
    get flight() {
      return stored?.flight ?? null;
    },
    taken() {
      if (stored?.flight) keep({ ...stored, flight: null });
    },
    get allowed() {
      return stored === null || now() - stored.atMs > SOON_MS;
    },
    remember: (flight) => keep({ atMs: now(), flight }),
  };
}

const kept = (flight: FlightBefore, seatFor: string | null): string[] => {
  if (flight === 'practice') return ['A practice flight is not kept.'];
  if (flight === null) return [];
  const { name, vesselId } = flight;
  if (vesselId === null) return [];
  if (seatFor === null) return [`${name} is not lost: the server flies it on. You find it under My Ships.`];
  return [`${name} is not lost: the server flies it on as you left it. Your seat is kept for ${seatFor}; after that its engines are shut down and it flies on without you.`];
};

/** The game stopped under the player. `allowed`: the button leads straight back into the flight. `seatFor`: how long the server keeps her seat. `limit`: what the server says when one of its limits was the reason. */
export function stoppedScreen(why: 'graphics' | 'fault', flight: FlightBefore, allowed: boolean, seatFor: string, limit: string | null = null): LastScreen {
  const ship = flight !== null && flight !== 'practice' ? flight : null;
  return {
    title: why === 'graphics' ? 'The graphics card stopped answering' : 'The game stopped',
    lines: [
      why === 'graphics'
        ? 'The browser lost the graphics card. If loading the page again does not help, close every window of the browser and open it again.'
        : (limit ?? 'Something in the game went wrong. Loading the page again puts it right most of the time.'),
      ...kept(flight, seatFor),
      ...(ship && ship.vesselId !== null && !allowed ? [`The page opens in the menu this time: you find ${ship.name} under My Ships.`] : []),
    ],
    button: ship && allowed ? `Go back to ${ship.name}` : 'Reload the page',
  };
}

/** The game never got as far as its first picture. `limit`: as above. */
export function notStartedScreen(error: unknown, flight: FlightBefore, limit: string | null = null): LastScreen {
  const card = error instanceof Error && error.name === 'GpuUnavailableError';
  return {
    title: 'The game could not start',
    lines: [
      card
        ? 'The browser gives the game no graphics card it can use. Restart the browser. If that does not help, update the driver of the graphics card.'
        : (limit ?? 'Something the game needs did not load. Check your connection and try again.'),
      ...kept(flight === 'practice' ? null : flight, null),
    ],
    button: 'Try again',
  };
}
