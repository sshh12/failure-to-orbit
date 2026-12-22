/** What a pilot in flight is told of the link, in one line; null while there is nothing to say. */
import type { LinkState } from '@/core/contracts/net';

export function linkNotice(link: Pick<LinkState, 'state' | 'graceRemaining' | 'reason'>): string | null {
  switch (link.state) {
    case 'online':
    case 'local':
      return null;
    case 'reconnecting': {
      const s = link.graceRemaining === null ? null : Math.ceil(link.graceRemaining);
      if (s === null) return 'CONNECTION LOST · RECONNECTING';
      return s > 0 ? `CONNECTION LOST · RECONNECTING · YOUR SEAT IS HELD ${s} s` : 'CONNECTION LOST · RECONNECTING · YOUR SHIP FLIES ON UNATTENDED';
    }
    case 'maintenance':
      return 'THE SERVER IS RESTARTING · YOUR SHIP IS SAVED';
    case 'connecting':
      return 'THE SERVER WAS UPDATED · JOINING IT AGAIN';
    case 'queued':
      return 'THE UNIVERSE IS FULL · WAITING FOR A PLACE';
    case 'takenOver':
      return 'FLOWN FROM ANOTHER TAB OR DEVICE';
    default:
      return (link.reason ?? 'The universe cannot be reached.').toUpperCase();
  }
}
