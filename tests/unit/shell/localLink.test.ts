/**
 * Request shell-menu-10 (app-integration-1, on the lead's word of 2026-12-03): the menu on a LOCAL universe.
 * On the app the shell's lobby is the page's own universe, whose link is 'local'. Each test here fails on the
 * shell as it stood before the request:
 *  (a) a local universe is reachable: My Ships resumes, renames and abandons (`linkUp` was `state === 'online'`);
 *  (b) the top bar's dot for 'local' is the neutral one, not the red dot of a link that is down;
 *  (c) the flight menu's "If you leave now" on the pad followed the seat's state: a craft that was flown stayed on
 *      its pad and was kept in My Ships; one that was never flown went back to the hangar.
 * (c) IS RESTATED BY REQUEST session-switch-14 (the lead's decisions of 2026-12-08: one rule in every universe - a
 * craft that has not cleared its pad when its pilot leaves it goes back to the hangar and the pad is released, flown or
 * not; the line is the pad's clearance): for such a craft there is one sentence, the one request shell-menu-13 wrote,
 * in its clamps and off them short of the clearance (the pads store says it still stands on its pad: request
 * shell-menu-15 replaced `seatFlown` by `standsOnItsPad`), and "<name> stays on its pad" is gone.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LinkState, PadState } from '@/core/contracts/net';
import { createFakeSession } from '@/core/fakes/fakeSession';
import { leaveOutcome, standingReady, standsOnItsPad } from '@/shell/leaveOutcome';
import { LINK_DOT_CLASS, linkReachable, linkTone, linkWords } from '@/shell/link';
import { formatSpan, retentionSentence } from '@/shell/rulesView';
import { formatApsis, formatDuration, formatNumber } from '@/ui/format';
import { loadLibrary } from '../../../tools/sim/realWorld';

const STATES: LinkState['state'][] = ['local', 'offline', 'connecting', 'online', 'reconnecting', 'queued', 'takenOver', 'incompatible', 'maintenance'];
const fmt = { apsis: formatApsis, duration: formatDuration, number: formatNumber };
const link = (state: LinkState['state'], rttMs: number | null = null): Pick<LinkState, 'state' | 'rttMs'> => ({ state, rttMs });

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

describe('a local universe is reachable (a)', () => {
  it("carries the live flow for 'online' and for 'local', and for no other state", () => {
    expect(STATES.filter(linkReachable)).toEqual(['local', 'online']);
  });
});

describe("the top bar for a local universe is a neutral state (b)", () => {
  it("has the neutral dot for 'local' and for Practice; red stays for a link that is down", () => {
    expect(linkTone('local', false)).toBe('neutral');
    expect(LINK_DOT_CLASS[linkTone('local', false)]).toBe('sh-off');
    expect(linkTone('online', true)).toBe('neutral');
    expect(linkTone('online', false)).toBe('up');
    for (const s of ['offline', 'takenOver', 'incompatible', 'maintenance'] as const) expect(LINK_DOT_CLASS[linkTone(s, false)], s).toBe('sh-down');
    for (const s of ['reconnecting', 'connecting', 'queued'] as const) expect(LINK_DOT_CLASS[linkTone(s, false)], s).toBe('sh-stale');
  });

  it('says what the link is: a round trip only while it is known, Offline for a universe on this machine', () => {
    expect(linkWords(link('local'), false, formatNumber)).toBe('Offline');
    expect(linkWords(link('offline'), false, formatNumber)).toBe('Offline');
    expect(linkWords(link('online', 42), false, formatNumber)).toBe('Link 42 ms');
    expect(linkWords(link('online'), false, formatNumber)).toBe('Online');
    expect(linkWords(link('local'), true, formatNumber)).toBe('Practice · offline');
    // Every state has words.
    for (const s of STATES) expect(linkWords(link(s), false, formatNumber).length, s).toBeGreaterThan(0);
  });
});

describe('leaving on the pad says what will happen, by the craft\'s state (c)', () => {
  const pad = (vesselId: string | null, state: PadState['state']): Pick<PadState, 'vesselId' | 'state'> => ({ vesselId, state });

  it('reads from the pads store whether the craft still stands on its pad: a pad reserved or occupied by it = yes; a pad in its safing, none or no craft = not stated (request shell-menu-15: it read flown or not)', () => {
    expect(standsOnItsPad([pad('a', 'reserved'), pad('b', 'occupied'), pad(null, 'free')], 'a')).toBe(true);
    expect(standsOnItsPad([pad('a', 'reserved'), pad('b', 'occupied')], 'b')).toBe(true);
    // (A shared universe's pad in its safing has been cleared by the craft it names.)
    expect(standsOnItsPad([pad('a', 'safing')], 'a')).toBeNull();
    expect(standsOnItsPad([pad('a', 'reserved')], 'c')).toBeNull();
    expect(standsOnItsPad([pad('a', 'reserved')], null)).toBeNull();
  });

  it('on the page\'s own universe a craft in its clamps goes back to the hangar, whatever the store says, and nothing is added to My Ships', () => {
    const rules = defs.rules!['local']!;
    const snap = createFakeSession(defs, { scene: 'pad' }).snapshot();
    const said = leaveOutcome(snap, rules, fmt, false, true, true)!;
    expect(said.status).toContain('ON THE PAD');
    expect(said.lines.join(' ')).toContain('goes back to the hangar');
    expect(said.lines.join(' ')).toContain('nothing is added to My Ships');
    // Not stated by the store: the same lines (in its clamps it cannot have cleared its pad).
    expect(leaveOutcome(snap, rules, fmt, false, null, true)).toEqual(said);
    expect(said.lines.join(' ')).not.toContain('stays on its pad');
    // No retention sentence: nothing of it is kept, on the local rules as on a server's.
    expect(said.lines.join(' ')).not.toContain(retentionSentence(rules, fmt));
    const shared = defs.rules!['default']!;
    expect(leaveOutcome(snap, shared, fmt, false, true)!.lines.join(' ')).not.toContain(formatSpan(shared.expiry.craftRetention, formatNumber));
    expect(said.tone).toBe('calm');
    // Practice keeps nothing.
    expect(leaveOutcome(snap, rules, fmt, true, true)!.lines.join(' ')).toContain('Practice keeps nothing');
  });

  it('on a shared universe a craft in its clamps with its engines out stands ready for its pilot; under power, or at another time than everybody\'s, it goes back to the hangar', () => {
    const rules = defs.rules!['default']!;
    const snap = createFakeSession(defs, { scene: 'pad' }).snapshot();
    const live = { ...snap, time: { ...snap.time, relation: 'live' as const } };
    const lines = (s: typeof snap): string => leaveOutcome(s, rules, fmt, false, true)!.lines.join(' ');
    expect(lines(live)).toMatch(/stands ready on its pad: come back to it within 2\sh\./);
    expect(lines(live)).not.toContain('nothing is added to My Ships');
    expect(leaveOutcome(live, rules, fmt, false, true)!.tone).toBe('calm');
    // Another vehicle of the player's stands ready already: the server keeps no second one.
    const ship = (vesselId: string, rule: string, sessionState: 'idle' | 'flownHere' = 'idle') => ({ vesselId, sessionState, expiry: { atWallMs: null, rule, reasonText: '', protectedBy: null } });
    const beside = (ships: ReturnType<typeof ship>[]): string => leaveOutcome(live, rules, fmt, false, true, false, standingReady(ships, live.activeVesselId))!.lines.join(' ');
    expect(beside([ship('other', 'pads'), ship(live.activeVesselId!, 'attended', 'flownHere')])).toContain('goes back to the hangar and the pad is released');
    expect(beside([ship('parked', 'craftRetention'), ship(live.activeVesselId!, 'attended', 'flownHere')])).toContain('stands ready on its pad');
    expect(lines({ ...live, readouts: { ...live.readouts, throttle: 1, thrust: 3.4e7 } })).toContain('goes back to the hangar and the pad is released');
    expect(lines({ ...live, time: { ...live.time, relation: 'ahead' } })).toContain('goes back to the hangar and the pad is released');
  });

  it('OFF ITS CLAMPS AND NOT YET CLEAR - 50 m up under power, or hopped and down on its pad again - the same sentence, true there too; once clear, the sentences of where it is (the lead\'s ruling (b))', () => {
    const rules = defs.rules!['local']!;
    const snap = createFakeSession(defs, { scene: 'pad' }).snapshot();
    const name = snap.vessels.find((v) => v.id === snap.activeVesselId)!.name;
    const as = (situation: 'flying' | 'landed', powered: boolean) => ({
      ...snap,
      vessels: snap.vessels.map((v) => (v.id === snap.activeVesselId ? { ...v, situation } : v)),
      readouts: powered ? { ...snap.readouts, throttle: 1, thrust: 3.4e7 } : snap.readouts,
    });
    const sentence = `${name} goes back to the hangar and the pad is released. Nothing is lost, and nothing is added to My Ships.`;
    // 50 m up, engines at full: the status says what it does; leaving rolls it back, and that is all the lines say.
    const climbing = leaveOutcome(as('flying', true), rules, fmt, false, true)!;
    expect(climbing.status.startsWith('IN THE ATMOSPHERE · ENGINES FIRING 100 %')).toBe(true);
    expect(climbing.lines).toEqual([sentence]);
    expect(climbing.tone).toBe('calm');
    // Hopped and down on its pad again.
    const hopped = leaveOutcome(as('landed', false), rules, fmt, false, true)!;
    expect(hopped.status.startsWith('LANDED')).toBe(true);
    expect(hopped.lines).toEqual([sentence]);
    // Cleared (the store names it on no pad): where it is.
    const clear = leaveOutcome(as('flying', true), rules, fmt, false, null)!;
    expect(clear.lines[0]).toBe('The throttle closes the moment you leave (it is at 100 %).');
    expect(clear.lines[1]).toContain(`${name} `);
    expect(clear.lines.join(' ')).not.toContain('goes back to the hangar');
    expect(clear.tone).toBe('caution');
    const landed = leaveOutcome(as('landed', false), rules, fmt, false, null)!;
    expect(landed.lines[0]).toBe(`${name} stays where it is.`);
    expect(landed.lines[landed.lines.length - 1]).toBe(`It is saved in My Ships. ${retentionSentence(rules, fmt)}`);
  });
});
