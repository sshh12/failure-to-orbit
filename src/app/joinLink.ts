/** The link one pilot sends another ("Invite friends"): the game's address with the sender's callsign. */
import { callsignProblem } from './callsign';

export const joinLink = (page: Pick<Location, 'origin' | 'pathname'>, callsign: string): string => `${page.origin}${page.pathname}?join=${encodeURIComponent(callsign)}`;

/** The callsign the page was opened with; null without one, or with something that is none. */
export function joinOf(query: URLSearchParams): string | null {
  const name = query.get('join')?.trim().toUpperCase() ?? '';
  return name !== '' && callsignProblem(name) === null ? name : null;
}
