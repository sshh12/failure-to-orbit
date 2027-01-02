/**
 * THE FIRST START OF AN INSTALLED PAGE that keeps a storage of its own. A pilot who flew in the browser follows without a
 * question (src/client/identity/handover.ts); this is the card for the two times they cannot: their ticket has lapsed, or
 * there is none. It goes by itself when the pilot arrives.
 */
import type { ModalSpec } from '@/shell';
import type { UniverseLink } from '../universeLink';

const NEW_PILOT = 'New pilot';

export function firstRunCard(link: Pick<UniverseLink, 'arrival' | 'arrive'>): ModalSpec | null {
  switch (link.arrival.get()) {
    case 'lapsed':
      return {
        name: 'pilotInBrowser',
        title: 'Your pilot is in the browser',
        body: ['Open the game for a moment in the browser you have flown in, then come back here. Your callsign and your ships follow.'],
        primary: { text: 'Look again', run: async () => ((await link.arrive()) ? null : 'Not here yet. Keep the game open in the browser until your ships are listed, then come back.') },
        secondary: { text: NEW_PILOT },
      };
    case 'absent':
      return {
        name: 'firstRun',
        title: 'Have you flown before?',
        body: ['This page keeps a pilot of its own. The one you have flown in the browser stays there: open the game there to go on with them.', 'Here you begin with a new pilot.'],
        primary: { text: NEW_PILOT, run: () => undefined },
      };
    default:
      return null;
  }
}
