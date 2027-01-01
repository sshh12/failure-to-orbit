/** THE PEOPLE OF AN ISLAND: what comes of their deeds goes into its journal and to its replicas, and where they are into their records. */
import type { AdvanceReport, IslandInput } from '@/sim/island';
import type { HostImpl } from '../host';
import { personId } from '../persons';
import type { HostedIsland, HostListener } from './api';
import { epochOf, giveInput, writeRow } from './journal';
import { absorb } from './absorb';
import { seatsAgree, takeUp } from './walkers';

/** How somebody walks is nowhere written: their record says where they are, once a second. */
export const walked = (h: HostedIsland, input: IslandInput): boolean =>
  input.kind === 'controls' && input.station === 0 && h.island.person(input.accountId) !== null && h.island.seatOf(input.accountId) === null;

/** The deeds of an advance: rows of the journal, and told with the inputs the island took. */
export function deedsDone(host: HostImpl, h: HostedIsland, report: AdvanceReport, taken: Parameters<NonNullable<HostListener['inputTaken']>>[]): void {
  if (report.deeds !== undefined) {
    // (They are done: the island carries nothing for its next advance because of them.)
    const { carries } = h;
    for (const deed of report.deeds) {
      writeRow(host, h, 'input', h.island.tick, deed);
      // (Done inside the advance, before the step that began there: a page that did it after that step would have it a step late.)
      taken.push([h.id, deed, { appliedTick: deed.tick, accepted: true }]);
      const here = deed.kind === 'person' ? h.island.person(deed.account) : null;
      if (here !== null) host.u.holder.personAt(h.id, here.person, h.island.tick, true, epochOf(host, h.id));
    }
    h.carries = carries;
    // (A thing at home has no levers and no doors that move: it is a ship of the island before anybody is at them.)
    for (const { op, account } of report.deeds.flatMap((d) => (d.kind === 'person' ? [d] : []))) {
      if (op.op === 'station' && host.u.carriers.of(op.key.craft) === null) takeUp(host, h, op.key.craft, account, null);
    }
  }
  if (report.atHome !== undefined) {
    for (const joint of report.atHome) {
      takeUp(host, h, joint.key.craft, joint.accountId, () => {
        const receipt = giveInput(host, h, { ...joint, tick: h.island.tick });
        if (receipt.report) absorb(host, h, receipt.report);
      });
    }
  }
  const { persons, tick } = h.island;
  if (persons.length === 0) return;
  seatsAgree(host, h);
  const epoch = epochOf(host, h.id);
  for (const { person } of persons) host.u.holder.personAt(h.id, person, tick, false, epoch);
}

/** An island made again from its journal has its people where their records have them. */
export function peopleBack(host: HostImpl, h: HostedIsland): void {
  host.u.peopleBack(h.id, h.island.persons.map(({ person }) => person.id));
  if (!h.island.replays) return;
  h.island.putPeople(
    h.island.persons.flatMap(({ person }) => {
      const doc = host.u.persons.get(personId(person.account))?.doc;
      return doc === undefined ? [] : [doc];
    }),
  );
}
