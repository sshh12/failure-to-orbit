/** What a pilot in flight is told of the link, in one line; null while there is nothing to say. */
import type { LinkState, TimeView } from '@/core/contracts/net';

export function linkNotice(link: Pick<LinkState, 'state' | 'graceRemaining' | 'reason'>, time: Pick<TimeView, 'rate' | 'limitedBy'> | null = null): string | null {
  switch (link.state) {
    case 'online':
    case 'local':
      // (The link is up and the ship stands all the same: the sentence of what it waits for.)
      return time !== null && time.rate === 0 && time.limitedBy?.kind === 'held' ? time.limitedBy.text.toUpperCase().replace(/(\d) S\b/g, '$1 s') : null;
    case 'reconnecting': {
      const s = link.graceRemaining === null ? null : Math.ceil(link.graceRemaining);
      if (s === null) return 'CONNECTION LOST · RECONNECTING';
      return s > 0 ? `CONNECTION LOST · SHIP SHOWN AS LAST SEEN · YOUR SEAT IS HELD ${s} s` : 'CONNECTION LOST · SHIP SHOWN AS LAST SEEN · IT FLIES ON UNATTENDED';
    }
    case 'maintenance':
      return 'THE SERVER IS RESTARTING · YOUR SHIP WAITS WHERE IT IS';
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
