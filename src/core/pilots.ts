/** Where another pilot is, in words: the pilot list in flight and the menu's card of a friend say it alike. */
import type { RosterEntry } from './contracts/net';

/** "in orbit around Earth", "on the pad at Cape Meridian". */
export function placeText(e: Pick<RosterEntry, 'place' | 'bodyId' | 'siteId'>, defs: { readonly bodies: Readonly<Record<string, { readonly name: string }>>; readonly sites: Readonly<Record<string, { readonly name: string }>> }): string {
  const body = e.bodyId === null ? 'space' : (defs.bodies[e.bodyId]?.name ?? e.bodyId);
  const site = e.siteId === null ? null : (defs.sites[e.siteId]?.name ?? null);
  switch (e.place) {
    case 'menu':
      return 'in the menu';
    case 'pad':
      return site ? `on the pad at ${site}` : `on the pad on ${body}`;
    case 'landed':
      return site ? `landed on ${body}, nearest to ${site}` : `landed on ${body}`;
    case 'atmosphere':
      return `in the atmosphere of ${body}`;
    case 'suborbital':
      return `on a suborbital path above ${body}`;
    case 'orbit':
      return `in orbit around ${body}`;
    case 'escape':
      return `leaving ${body}`;
  }
}
