/** What the crews' panel says, made from what the server has said and nothing else. */
import type { CrewsState } from '@/core/contracts/session';
import type { RosterEntry } from '@/core/contracts/net';

export interface CrewmateView {
  id: string;
  name: string;
  lead: boolean;
  me: boolean;
  /** Where they are; a dash of news that changes while the panel stands. */
  where: string;
  here: boolean;
}

export interface CrewView {
  id: string;
  name: string;
  /** The player leads it, and says who is in it. */
  leads: boolean;
  people: readonly CrewmateView[];
  asked: readonly { id: string; name: string }[];
  /** Who is online and could be asked in with one press. */
  near: readonly { id: string; name: string }[];
}

export interface InvitationView {
  crew: string;
  text: string;
}

export interface CrewsView {
  /** Why nothing can be asked now; null: it can. */
  closed: string | null;
  invitations: readonly InvitationView[];
  crews: readonly CrewView[];
}

/** Pilots offered by name; anybody else is typed. */
const NEAR = 6;
const NOBODY = 'Somebody';

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

export const invitationsOf = (crews: CrewsState | null): InvitationView[] => (crews?.invited ?? []).map((i) => ({ crew: i.crew, text: `${crews!.names.get(i.by) ?? NOBODY} asks you into the crew ${i.name}` }));

export function crewsView(crews: CrewsState | null, online: readonly RosterEntry[], placeOf: (e: RosterEntry) => string, closed: string | null): CrewsView {
  const nameOf = (id: string): string => crews?.names.get(id) ?? NOBODY;
  const pilots = new Map(online.map((e) => [e.accountId, e]));
  return {
    closed,
    invitations: invitationsOf(crews),
    crews: (crews?.mine ?? []).map((c): CrewView => {
      const leads = c.members[crews!.me] === 'lead';
      const people = Object.entries(c.members).map(([id, role]): CrewmateView => {
        const pilot = pilots.get(id);
        const me = id === crews!.me;
        return { id, name: nameOf(id), lead: role === 'lead', me, where: me ? 'you' : pilot ? placeOf(pilot) : 'not online', here: me || pilot !== undefined };
      });
      return {
        id: c.id,
        name: c.name,
        leads,
        people: people.sort((a, b) => Number(b.lead) - Number(a.lead) || Number(b.here) - Number(a.here) || byName(a, b)),
        asked: Object.keys(c.invited).map((id) => ({ id, name: nameOf(id) })).sort(byName),
        near: !leads ? [] : online.filter((e) => !(e.accountId in c.members) && !(e.accountId in c.invited)).map((e) => ({ id: e.accountId, name: e.callsign })).sort(byName).slice(0, NEAR),
      };
    }),
  };
}
