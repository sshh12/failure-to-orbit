/** THE PEOPLE OF AN ISLAND: what comes of their deeds goes into its journal and to its replicas, and where they are into their records. */
import type { AdvanceReport, IslandInput } from '@/sim/island';
import type { HostImpl } from '../host';
import { personId } from '../persons';
import type { HostedIsland, HostListener } from './api';
import { epochOf, writeRow } from './journal';

/** How somebody walks is nowhere written: their record says where they are, once a second. */
export const walked = (h: HostedIsland, input: IslandInput): boolean =>
  input.kind === 'controls' && input.station === 0 && h.island.person(input.accountId) !== null && h.island.seatOf(input.accountId) === null;

/** The deeds of an advance: rows of the journal, and told with the inputs the island took. */
export function deedsDone(host: HostImpl, h: HostedIsland, report: AdvanceReport, taken: Parameters<NonNullable<HostListener['inputTaken']>>[]): void {
  // (They are done: the island carries nothing for its next advance because of them.)
  const { carries } = h;
  for (const deed of report.deeds ?? []) {
    writeRow(host, h, 'input', h.island.tick, deed);
    taken.push([h.id, deed, { appliedTick: h.island.tick, accepted: true }]);
    const here = deed.kind === 'person' ? h.island.person(deed.account) : null;
    if (here !== null) host.u.holder.personAt(h.id, here.person, h.island.tick, true, epochOf(host, h.id));
  }
  h.carries = carries;
  for (const { person } of h.island.persons) host.u.holder.personAt(h.id, person, h.island.tick, false, epochOf(host, h.id));
}

/** An island made again from its journal has its people where their records have them. */
export function peopleBack(host: HostImpl, h: HostedIsland): void {
  if (!h.island.replays) return;
  h.island.putPeople(
    h.island.persons.flatMap(({ person }) => {
      const doc = host.u.persons.get(personId(person.account))?.doc;
      return doc === undefined ? [] : [doc];
    }),
  );
}
