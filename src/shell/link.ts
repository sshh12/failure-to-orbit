/**
 * What the menu makes of the lobby's link state (`LinkState.state` of the wire contract), in one place.
 *
 * A link is REACHABLE when what the player does in the menu reaches the universe: 'online' (a server answers)
 * and 'local' (the universe is this page's own: a `LocalSession`, on the app until the network client hands a
 * `NetSession` in, and Practice always). Launch, resume, rename and abandon need a reachable universe. A local
 * universe is NOT A FAULT: the top bar says what it is in the neutral tone, without the red dot of a link that
 * is down and without a head count (the lead's decision of 2026-12-03: the menu took
 * 'local' for down, so a ship left a minute ago in the page's own universe could not be gone back to).
 */
import type { LinkState } from '@/core/contracts/net';

/** True when the menu's commands reach the universe: a server that answers, or the page's own universe. */
export const linkReachable = (state: LinkState['state']): boolean => state === 'online' || state === 'local';

/** How the top bar's dot stands: 'up' a server answers; 'neutral' an offline universe on this machine (and Practice); 'stale' on its way; 'down' a fault. */
export type LinkTone = 'up' | 'neutral' | 'stale' | 'down';

export function linkTone(state: LinkState['state'], practice: boolean): LinkTone {
  if (practice || state === 'local') return 'neutral';
  if (state === 'online') return 'up';
  return state === 'reconnecting' || state === 'connecting' || state === 'queued' ? 'stale' : 'down';
}

/** The top bar's words for the link. `number` is the menu's number rule (a round trip in ms is stated only while it is known). */
export function linkWords(link: Pick<LinkState, 'state' | 'rttMs'>, practice: boolean, number: (n: number) => string): string {
  if (practice) return 'Practice · offline';
  switch (link.state) {
    case 'online':
      return link.rttMs !== null ? `Link ${number(link.rttMs)} ms` : 'Online';
    case 'reconnecting':
      return 'Reconnecting';
    case 'connecting':
      return 'Connecting';
    case 'queued':
      return 'Waiting for a place';
    case 'takenOver':
      return 'Flown elsewhere';
    case 'maintenance':
      return 'Maintenance';
    case 'incompatible':
      return 'New version';
    default:
      // 'offline' (the universe cannot be reached) and 'local' (the universe is on this machine): the same word,
      // told apart by the dot (`linkTone`: down against neutral).
      return 'Offline';
  }
}

/** The dot's class for a tone (dom/kit.ts: none = the live dot). */
export const LINK_DOT_CLASS: Readonly<Record<LinkTone, string>> = { up: '', neutral: 'sh-off', stale: 'sh-stale', down: 'sh-down' };
