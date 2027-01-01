/** What a link to the game can name: the pilot who sent it ("Invite friends"), and a place of the world to come in at. */
import { callsignProblem } from './callsign';

export const joinLink = (page: Pick<Location, 'origin' | 'pathname'>, callsign: string): string => `${page.origin}${page.pathname}?join=${encodeURIComponent(callsign)}`;

/** The callsign the page was opened with; null without one, or with something that is none. */
export function joinOf(query: URLSearchParams): string | null {
  const name = query.get('join')?.trim().toUpperCase() ?? '';
  return name !== '' && callsignProblem(name) === null ? name : null;
}

/** The place the page was opened for (`?at=`), by its id; null without one. */
export function placeOf(query: URLSearchParams): string | null {
  const id = query.get('at') ?? '';
  return /^[a-z0-9-]{1,64}$/.test(id) ? id : null;
}
