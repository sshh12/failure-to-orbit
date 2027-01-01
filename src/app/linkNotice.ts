/** What a pilot in flight is told of the link, in one line; null while there is nothing to say. */
import type { LinkState, TimeView } from '@/core/contracts/net';
import type { FlightSession } from '@/core/contracts/session';

/** Seconds a flight stands for ground that is not in before the pilot is told: most of it is in sooner. */
const GROUND_PATIENCE = 2;
/** The link of a practice flight. */
export const NO_LINK: Pick<LinkState, 'state' | 'graceRemaining' | 'reason'> = { state: 'local', graceRemaining: null, reason: null };

/** `groundWait`: seconds the flight has stood for ground that is not in. `aboard`: the player sits in a craft. */
export function linkNotice(link: Pick<LinkState, 'state' | 'graceRemaining' | 'reason'>, time: Pick<TimeView, 'rate' | 'limitedBy'> | null = null, groundWait = 0, aboard = true): string | null {
  switch (link.state) {
    case 'online':
    case 'local':
      // (The link is up and the ship stands all the same: the sentence of what it waits for.)
      if (time !== null && time.rate === 0 && time.limitedBy?.kind === 'held') return time.limitedBy.text.toUpperCase().replace(/(\d) S\b/g, '$1 s');
      return groundWait > GROUND_PATIENCE ? 'WAITING FOR THE GROUND HERE TO LOAD' : null;
    case 'reconnecting': {
      const s = link.graceRemaining === null ? null : Math.ceil(link.graceRemaining);
      if (s === null) return 'CONNECTION LOST · RECONNECTING';
      if (!aboard) return `CONNECTION LOST · EVERYTHING SHOWN AS LAST SEEN${s > 0 ? ` · YOUR PLACE IS HELD ${s} s` : ''}`;
      return s > 0 ? `CONNECTION LOST · SHIP SHOWN AS LAST SEEN · YOUR SEAT IS HELD ${s} s` : 'CONNECTION LOST · SHIP SHOWN AS LAST SEEN · IT FLIES ON UNATTENDED';
    }
    case 'maintenance':
      return `THE SERVER IS RESTARTING${aboard ? ' · YOUR SHIP WAITS WHERE IT IS' : ''}`;
    case 'connecting':
      return 'THE SERVER WAS UPDATED · JOINING IT AGAIN';
    case 'queued':
      return (link.reason ?? 'The universe is full · Waiting for a place').toUpperCase();
    case 'takenOver':
      return 'FLOWN FROM ANOTHER TAB OR DEVICE';
    default:
      return (link.reason ?? 'The universe cannot be reached.').toUpperCase();
  }
}

/** The notice of a flight, asked once a frame: it counts how long the flight has stood for its ground. */
export function createFlightNotice(): (session: Pick<FlightSession, 'held'>, link: Parameters<typeof linkNotice>[0], time: Parameters<typeof linkNotice>[1], realDt: number, aboard?: boolean) => string | null {
  let groundWait = 0;
  return (session, link, time, realDt, aboard) => {
    groundWait = session.held ? groundWait + realDt : 0;
    return linkNotice(link, time, groundWait, aboard);
  };
}
