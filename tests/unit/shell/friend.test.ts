/** Opening the game with a friend's link: the launch goes to the pad nearest to them, at their time. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type PadState, type RosterEntry } from '@/core/contracts/net';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import { findFriend, friendPad, friendSlot, friendWhen, friendWords } from '@/shell/friend';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

const MINUTES = 60 * TICKS_PER_SECOND;
const friend = (change: Partial<RosterEntry> = {}): RosterEntry => ({ accountId: 'a1', callsign: 'MIRA', place: 'pad', vesselId: 'v1', shipName: 'Curlew', vehicleId: 'x', bodyId: 'earth', siteId: Object.keys(defs.sites)[0]!, clockId: 'live', timeOffset: 0, aboard: false, ...change });
const pads = (state: (siteId: string) => PadState['state']): PadState[] => Object.values(defs.sites).flatMap((site) => padsOf(site).map((p) => ({ siteId: site.id, padId: p.id, state: state(site.id), vesselId: null, nextLiveTick: 0, nextCohortTick: null }) as unknown as PadState));

describe('flying with a friend', () => {
  it('launches from the site they are nearest to, whichever that is', () => {
    for (const siteId of Object.keys(defs.sites)) expect(friendPad(defs, friend({ siteId }), pads(() => 'free'), 'light', 0)!.site).toBe(siteId);
  });

  it('goes to another site when theirs has no free pad', () => {
    const siteId = Object.keys(defs.sites)[0]!;
    const to = friendPad(defs, friend({ siteId }), pads((s) => (s === siteId ? 'occupied' : 'free')), 'light', 0)!;
    expect(to.site).not.toBe(siteId);
    expect(to.free).toBe(true);
  });

  it('starts at their time when they are ahead, and on the live clock when they are on it, in the menu or away', () => {
    expect(friendSlot(friend({ clockId: 'c7', timeOffset: 12 * MINUTES }))).toEqual({ kind: 'clock', clockId: 'c7' });
    expect(friendSlot(friend())).toEqual({ kind: 'live' });
    expect(friendSlot(friend({ place: 'menu', clockId: null }))).toEqual({ kind: 'live' });
    expect(friendSlot(null)).toEqual({ kind: 'live' });
  });

  it('says where and when they are, and plainly when they are not online', () => {
    const roster = [friend({ place: 'orbit', clockId: 'c7', timeOffset: 12 * MINUTES })];
    expect(friendWords('MIRA', findFriend(roster, 'MIRA'), defs).where).toBe(`In orbit around ${defs.bodies['earth']!.name} · 12 min ahead of live`);
    expect(friendWhen('MIRA', findFriend(roster, 'MIRA'))).toBe('With MIRA, 12 min ahead of the live clock.');
    expect(findFriend(roster, 'TOMAS')).toBeNull();
    expect(friendWords('TOMAS', null, defs)).toMatchObject({ where: 'Not online now' });
    expect(friendWhen('TOMAS', null)).toContain('TOMAS is not online now');
    // Before the page is connected nobody has said where they are.
    for (const said of [friendWords('TOMAS', null, defs, false).where, friendWhen('TOMAS', null, false)]) {
      expect(said).toContain('Looking for TOMAS');
      expect(said).not.toContain('not online');
    }
  });
});
