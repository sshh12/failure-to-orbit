/**
 * THE FIRST START OF AN INSTALLED PAGE that keeps a storage of its own. A pilot who flew in the browser follows without a
 * question (src/client/identity/handover.ts); this is the card for the two times they cannot: their ticket has lapsed, or
 * there is none. It goes by itself when the pilot arrives.
 */
import { recoverCard, type ModalSpec } from '@/shell';
import type { UniverseLink } from '../universeLink';

const NEW_PILOT = 'New pilot';

export function firstRunCard(link: Pick<UniverseLink, 'arrival' | 'arrive' | 'identity'>, showNewCode: (code: string | null) => void): ModalSpec | null {
  switch (link.arrival.get()) {
    case 'lapsed':
      return {
        name: 'pilotInBrowser',
        title: 'Your pilot is in the browser',
        body: ['Open the game for a moment in the browser you have flown in, then come back here. Your callsign and your ships follow.', 'A recovery code brings them too: Settings, under Callsign.'],
        primary: { text: 'Look again', run: async () => ((await link.arrive()) ? null : 'Not here yet. Keep the game open in the browser until your ships are listed, then come back.') },
        secondary: { text: NEW_PILOT },
      };
    case 'absent': {
      const { recover } = link.identity;
      return recover
        ? recoverCard(recover, showNewCode, {
            name: 'firstRun',
            title: 'Have you flown before?',
            body: ['This page keeps its own pilot, apart from the browser. Your recovery code brings yours here. The browser you have flown in shows it: Settings, under Callsign.'],
            notNow: NEW_PILOT,
          })
        : null;
    }
    default:
      return null;
  }
}
