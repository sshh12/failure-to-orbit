/**
 * "Fly with MIRA": the page was opened with a friend's link. Where that friend is now, and the launch that brings the
 * player next to them: a pad at the site they stand at or fly nearest to, at the time they are at.
 */
import type { LaunchSiteDef } from '@/core/contracts/defs';
import type { PadClass, PadState, RosterEntry } from '@/core/contracts/net';
import type { SpawnSlot } from '@/core/contracts/session';
import { placeText } from '@/core/pilots';
import { whenText } from '@/core/spans';
import type { MenuLibrary } from './library';
import { recommendedPad, type VehicleFit } from './pads';

/** The friend among the pilots online; null while they are not. */
export const findFriend = (roster: readonly RosterEntry[], callsign: string): RosterEntry | null => roster.find((e) => e.callsign === callsign) ?? null;

/** The time a launch next to them starts at: theirs while they fly, else the live clock's. */
export const friendSlot = (friend: RosterEntry | null): SpawnSlot => (friend === null || friend.clockId === null || friend.timeOffset <= 0 ? { kind: 'live' } : { kind: 'clock', clockId: friend.clockId });

/** The pad: a free one at the friend's site, else the one any launch of this craft is offered. */
export function friendPad(defs: Pick<MenuLibrary, 'sites'>, friend: RosterEntry | null, states: readonly PadState[], cls: PadClass, liveTick: number, fit?: VehicleFit): ReturnType<typeof recommendedPad> {
  const site = friend && friend.siteId !== null ? defs.sites[friend.siteId] : undefined;
  const near = site ? recommendedPad([site], states, cls, liveTick, fit) : null;
  return near?.free ? near : (recommendedPad(sitesIn(defs), states, cls, liveTick, fit) ?? near);
}

/** The launch sites in the order the menu lists them (by name). */
export const sitesIn = (defs: Pick<MenuLibrary, 'sites'>): LaunchSiteDef[] => Object.values(defs.sites).sort((a, b) => a.name.localeCompare(b.name));

/** The card's two lines: where the friend is, and what flying with them means now. `linked`: the server can say who is online. */
export function friendWords(callsign: string, friend: RosterEntry | null, defs: Pick<MenuLibrary, 'bodies' | 'sites'>, linked = true): { where: string; what: string } {
  if (!linked) return { where: `Looking for ${callsign}`, what: 'The game is connecting to the universe.' };
  if (friend === null) return { where: 'Not online now', what: `You can launch all the same. ${callsign} appears in your list of pilots when they are back.` };
  if (friend.clockId === null) return { where: 'Online, in the menu', what: 'Launch now: they can join you when they fly.' };
  const place = placeText(friend, defs);
  const ahead = friend.timeOffset > 0;
  return { where: `${place.charAt(0).toUpperCase()}${place.slice(1)}${ahead ? ` · ${whenText(false, friend.timeOffset)} of live` : ''}`, what: ahead ? 'Launch at the nearest pad, at their time.' : 'Launch at the nearest pad, now.' };
}

/** The briefing's "When" for such a launch. */
export function friendWhen(callsign: string, friend: RosterEntry | null, linked = true): string {
  if (!linked) return `Looking for ${callsign}. One moment.`;
  if (friend === null) return `${callsign} is not online now. You start with everyone else, on the live clock.`;
  if (friend.clockId === null) return `Now. ${callsign} is in the menu and can join you when they fly.`;
  return friend.timeOffset > 0 ? `With ${callsign}, ${whenText(false, friend.timeOffset)} of the live clock.` : `Now, with ${callsign}.`;
}
