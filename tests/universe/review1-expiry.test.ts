/**
 * REVIEW 1 OF THE PACKAGE, THE EXPIRY FINDINGS, each as the
 * reviewer's run through `Universe`.
 *
 * FINDING 2 (blocker): AN ACCOUNT WITH A SESSION IS IN SESSION. 15.5: "14 days after the owner's last session
 * ... any session of the owner renews all of the owner's craft." The code renewed at `connect` and at a seat
 * only, so the date counted from the START of a session: a parked ship was removed on day 16 while its owner
 * was online and flying, and every ship of a long session lapsed at logout. The four runs of the review: the
 * default rules (a session of 16 days; a logout on day 15) and the staging rules (a session of 20 minutes; its
 * logout).
 */
import { describe, expect, it } from 'vitest';
import { WIRE_CONSTANTS, type UniverseRules } from '@/core/contracts/net';
import { expiryOf } from '@/universe/expiry';
import { censusEntryOf, shipsOf } from '@/universe/messages';
import { circular, debris, fly, pick, rig, ship, world, type Rig } from './fixtures';
import { hostRig } from './hostRig';

const DAY_S = 86400;

/** ann with a session, flying `flown`, and a second ship of hers, `parked`, passive on a clear orbit. */
async function annWithTwoShips(rules?: UniverseRules): Promise<Rig> {
  const rg = await rig(rules);
  ship(rg, 'flown', 'ann', circular(rg.mu, 7_200_000, 0.5, 0, 0));
  ship(rg, 'parked', 'ann', circular(rg.mu, 9_000_000, 0.2, 1, 2));
  fly(rg, 'ann', 'flown');
  rg.effects();
  return rg;
}

/** Let `seconds` of wall and up-time pass in steps, the sweep running whenever it is due (as a host with an open session runs it). */
function pass(rg: Rig, seconds: number, step: number): { removed: string[]; lapsed: string[] } {
  const removed: string[] = [];
  const lapsed: string[] = [];
  for (let t = 0; t < seconds; t += step) {
    rg.wait(Math.min(step, seconds - t));
    const report = rg.u.sweepIfDue();
    if (!report) continue;
    removed.push(...report.removed.map((r) => `${r.vesselId}:${r.reason}`));
    lapsed.push(...report.lapsed);
  }
  return { removed, lapsed };
}

const owners = (rg: Rig, id: string): (string | null)[] => rg.u.vessels.get(id)?.crafts.map((c) => c.ownerId) ?? ['<removed>'];

describe('review 1, finding 2: an account with a session is in session', () => {
  it('default rules, a session of 16 days: the parked ship of a pilot who is online and flying is not removed, and its entry says "kept while its owner is online"', async () => {
    const rg = await annWithTwoShips();
    const e = rg.u.rules.expiry;
    expect(e.craftRetention + e.unownedCraftRetention).toBe(16 * DAY_S);
    const seen = pass(rg, 16 * DAY_S + 3600, 3600);
    // The reviewer's day 16: removed, reason `expired`, with ann connected and seated.
    expect(seen.removed).toEqual([]);
    expect(seen.lapsed).toEqual([]);
    expect(owners(rg, 'parked')).toEqual(['ann']);
    const parked = rg.u.vessels.get('parked')!;
    expect(expiryOf(rg.u, parked)).toMatchObject({ atWallMs: null, rule: 'craftRetention', reasonText: 'Kept while its owner is online' });
    expect(parked.expiresWallMs).toBeNull();
    expect(censusEntryOf(rg.u, parked).expiresWallMs).toBeNull();
    // The census was told when the date went (the session opened), not at every sweep.
    expect(pick(rg.effects(), 'census').filter((c) => c.vesselId === 'parked').length).toBeLessThanOrEqual(1);
    expect(rg.u.pilots.get('ann')).toMatchObject({ vesselId: 'flown', connected: true });
  });

  it('default rules, a logout on day 15: both ships stay hers and count their 14 days from the END of the session', async () => {
    const rg = await annWithTwoShips();
    const e = rg.u.rules.expiry;
    pass(rg, 15 * DAY_S, 3600);
    rg.u.socketLost('ann');
    const ended = pass(rg, rg.u.rules.disconnect.reconnectGrace + e.sweepInterval + 1, 10);
    expect(rg.u.pilots.has('ann')).toBe(false);
    // The reviewer's run: the first sweep after the grace made BOTH ships unowned, the one flown two minutes before too.
    expect(ended.lapsed).toEqual([]);
    expect(owners(rg, 'flown')).toEqual(['ann']);
    expect(owners(rg, 'parked')).toEqual(['ann']);
    const sessionEnd = rg.u.accounts.get('ann')!.lastSessionWallMs;
    expect(rg.time.wallMs() - sessionEnd).toBeLessThanOrEqual((e.sweepInterval + 1) * 1000);
    for (const id of ['flown', 'parked']) {
      const view = expiryOf(rg.u, rg.u.vessels.get(id)!);
      expect(view.atWallMs).toBe(sessionEnd + (e.craftRetention + e.unownedCraftRetention) * 1000);
      expect(view.reasonText).toBe('Kept after its owner was last seen');
    }
    // Row one of 15.5 from there: owned for 14 days after the session, unowned for 48 h, then removed.
    const kept = pass(rg, e.craftRetention - 2 * 3600, 3600);
    expect(kept.lapsed).toEqual([]);
    const lapsing = pass(rg, 3 * 3600, 600);
    expect(lapsing.lapsed.sort()).toEqual(['flown', 'parked']);
    expect(lapsing.removed).toEqual([]);
    const going = pass(rg, e.unownedCraftRetention + 3600, 3600);
    expect(going.removed.sort()).toEqual(['flown:expired', 'parked:expired']);
  });

  it('staging rules, a session of 20 minutes: the parked ship is not removed at minute 16 while its owner flies; at logout the ship she flew is neither lapsed nor removed', async () => {
    const staging = (await world()).defs.rules!.staging!;
    const e = staging.expiry;
    // The stage's numbers: every flight longer than its retention was deleted at logout.
    expect(e.craftRetention + e.unownedCraftRetention).toBeLessThan(20 * 60);
    const rg = await annWithTwoShips(staging);
    const session = pass(rg, 20 * 60, 5);
    expect(session.removed).toEqual([]);
    expect(session.lapsed).toEqual([]);
    expect(owners(rg, 'parked')).toEqual(['ann']);
    expect(expiryOf(rg.u, rg.u.vessels.get('parked')!).atWallMs).toBeNull();
    // She leaves her craft and the session is lost past its grace.
    rg.u.leave('ann');
    rg.u.socketLost('ann');
    const ended = pass(rg, staging.disconnect.reconnectGrace + e.sweepInterval + 1, 1);
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(ended.removed).toEqual([]);
    expect(ended.lapsed).toEqual([]);
    expect(owners(rg, 'flown')).toEqual(['ann']);
    expect(owners(rg, 'parked')).toEqual(['ann']);
    const sessionEnd = rg.u.accounts.get('ann')!.lastSessionWallMs;
    expect(expiryOf(rg.u, rg.u.vessels.get('flown')!).atWallMs).toBe(sessionEnd + (e.craftRetention + e.unownedCraftRetention) * 1000);
    // And the stage's own retention runs from there: gone a retention and an unowned retention after the session.
    const after = pass(rg, e.craftRetention + e.unownedCraftRetention + 2 * e.sweepInterval, 5);
    expect(after.removed.sort()).toEqual(['flown:expired', 'parked:expired']);
  });

  it('the renewal of an open session is written ahead: the store holds a session time no older than one sweep', async () => {
    const rg = await annWithTwoShips();
    pass(rg, 2 * 3600, 600);
    rg.u.flush();
    const written = rg.storage.writes('account').filter((w) => w.accountId === 'ann');
    expect(written.length).toBeGreaterThan(1);
    expect(rg.time.wallMs() - written.at(-1)!.lastSessionWallMs).toBeLessThanOrEqual(600_000);
  });
});

/**
 * REVIEW 1, FINDING 17: an owner who comes back is not told what was removed while away, or why. Expiry by its
 * nature removes the ships of owners WITHOUT a session; `vesselRemoved` reaches owners with one; `ships` listed
 * live craft only. 15.5: removal "is shown as such, with its reason".
 */
describe('review 1, finding 17: an owner who returns is told what was removed while away, when and why', () => {
  it('two ships of an owner who logs out: one is removed by its date 14 days later, one is recovered by the range; the owner comes back after 20 days and the `ships` message of her session states both, newest first, with the reason and the wall time; a resume states them again; the session after that one states nothing', async () => {
    const hosted = await hostRig(undefined, { padDuties: false });
    const rg = hosted;
    const e = rg.u.rules.expiry;
    ship(rg, 'ferry', 'ann', circular(rg.mu, 7_200_000, 0.5, 0, 0));
    ship(rg, 'tug', 'ann', circular(rg.mu, 9_000_000, 0.2, 1, 2));
    rg.u.connect('ann');
    expect(shipsOf(rg.host, 'ann')).toMatchObject({ removed: [] });
    // She logs out; the session ends after its grace.
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    expect(rg.u.pilots.has('ann')).toBe(false);
    // Day 3: the range recovers the tug (a removal by a rule other than the date).
    rg.wait(3 * DAY_S);
    const tugGone = rg.time.wallMs();
    rg.u.remove('tug', 'recovered');
    // Day 14 and a little: the ferry is past its date and the sweep takes it.
    const loggedOut = rg.time.wallMs() - 3 * DAY_S * 1000;
    // The ferry's ownership lapses 14 days after the session ended (15.5): it is not hers from that sweep on,
    // whatever time the unowned craft is kept after it. A sweep a day.
    let ferryGone = 0;
    for (let day = 0; day < 60 && rg.u.vessel('ferry')?.crafts[0]?.ownerId === 'ann'; day++) {
      rg.wait(DAY_S);
      rg.u.sweep();
      ferryGone = rg.time.wallMs();
    }
    expect(rg.u.vessel('ferry')?.crafts[0]?.ownerId ?? null).toBeNull();
    expect(ferryGone - loggedOut).toBeGreaterThanOrEqual(e.craftRetention * 1000);
    expect(ferryGone - loggedOut).toBeLessThanOrEqual((e.craftRetention + 2 * DAY_S) * 1000);
    // Day 20: she comes back. Nothing of hers is left; the message says what went, when and why.
    rg.wait(6 * DAY_S);
    rg.u.connect('ann');
    const told = shipsOf(rg.host, 'ann');
    expect(told.ships).toEqual([]);
    expect(told.removed).toEqual([
      { craftId: 'ferry', vesselId: 'ferry', name: 'ferry', vehicleId: 'meridian-lunar', reason: 'expired', removedWallMs: ferryGone },
      { craftId: 'tug', vesselId: 'tug', name: 'tug', vehicleId: 'meridian-lunar', reason: 'recovered', removedWallMs: tugGone },
    ]);
    // A resume inside the grace states it again: the list is the session's until the session ends.
    rg.u.socketLost('ann');
    rg.wait(5);
    rg.u.socketBack('ann');
    expect(shipsOf(rg.host, 'ann').removed).toHaveLength(2);
    // The session ends; the one after it is told nothing old.
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    rg.u.connect('ann');
    expect(shipsOf(rg.host, 'ann').removed).toEqual([]);
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
  });

  it('a ship that ends while its owner is in the menu is in her list, now and in her next session; one that ends with her aboard is not: she saw it', async () => {
    const rg = await rig();
    ship(rg, 'left', 'ann', circular(rg.mu, 7_200_000));
    ship(rg, 'flown', 'ann', circular(rg.mu, 7_400_000));
    fly(rg, 'ann', 'flown');
    rg.u.remove('left', 'burnedUp', true);
    rg.u.remove('flown', 'impact', true);
    const hers = (): [string, string][] => rg.u.removedWhileAway('ann').map((r) => [r.craftId, r.reason]);
    expect(hers()).toEqual([['left', 'burnedUp']]);
    // She may have closed the page before she looked: the next session says it once more, the one after no longer.
    for (const expected of [[['left', 'burnedUp']], []]) {
      rg.u.socketLost('ann');
      rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
      rg.u.connect('ann');
      expect(hers()).toEqual(expected);
    }
  });

  it('what a ship left behind is no ship: the stage it dropped goes by its date, and its owner is told of no loss', async () => {
    const rg = await rig();
    ship(rg, 'kept', 'ann', circular(rg.mu, 7_200_000));
    debris(rg, 'kept~stage', circular(rg.mu, 7_300_000), rg.u.liveTick(), 'ann');
    rg.wait(rg.u.rules.expiry.debrisRetention + 3600);
    expect(rg.u.sweep().removed.map((r) => r.vesselId)).toEqual(['kept~stage']);
    rg.u.connect('ann');
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
    expect(rg.u.vessel('kept')!.crafts[0]!.ownerId).toBe('ann');
  });

  it('a ship that breaks up goes on in the piece that can be flown: its owner is told of one end, the end of that piece', async () => {
    const rg = await rig();
    const at = circular(rg.mu, 7_200_000);
    ship(rg, 'whole', 'ann', at);
    const { islandId } = fly(rg, 'ann', 'whole');
    const part = { craftId: 'whole~cabin', parent: 'whole', ownerId: 'ann', vehicleId: 'x', name: 'whole', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 };
    const cabin = rg.u.born(islandId!, { id: 'whole~cabin', kind: 'ship', crafts: [part], bodyId: rg.earth, landed: false, r: at.r, v: at.v, radius: 2, massKg: 900, hulk: 'whole' });
    expect(cabin).not.toBeNull();
    rg.u.leave('ann');
    rg.u.remove('whole', 'burnedUp', true);
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
    rg.u.remove('whole~cabin', 'impact', true);
    expect(rg.u.removedWhileAway('ann').map((r) => [r.vesselId, r.reason])).toEqual([['whole~cabin', 'impact']]);
  });

  it('another owner\'s loss is not hers, and the list is bounded: the newest 64 of an account', async () => {
    const rg = await rig();
    ship(rg, 'his', 'bob', circular(rg.mu, 7_400_000));
    rg.u.connect('ann');
    rg.u.account('bob');
    rg.u.remove('his', 'lost');
    expect(rg.u.removedWhileAway('ann')).toEqual([]);
    expect(rg.u.removedWhileAway('bob').map((r) => [r.craftId, r.reason])).toEqual([['his', 'lost']]);
    // 70 craft of an absent owner go (a model: no account holds that many): the newest 64 are kept, newest first.
    for (let i = 0; i < 70; i++) {
      ship(rg, `c${i}`, 'cy', circular(rg.mu, 7_500_000 + i * 1000));
      rg.wait(1);
      rg.u.remove(`c${i}`, 'expired');
    }
    const list = rg.u.removedWhileAway('cy');
    expect(list).toHaveLength(WIRE_CONSTANTS.removedShipsMax);
    expect(list[0]!.craftId).toBe('c69');
    expect(list.at(-1)!.craftId).toBe('c6');
    expect(list.every((r, i) => i === 0 || r.removedWallMs <= list[i - 1]!.removedWallMs)).toBe(true);
  });
});

/**
 * REVIEW 1, FINDING 19, THE REST: a sweep at `connect` "lapsed every craft whose owner had no account record"
 * (builder F1). WHY SUCH CRAFT EXISTED: `lapseWallMs` read an owner the directory had never heard of as lapsed
 * at 0, and a row can be made before its owner's first session (a vessel entered by a host, `addPassive`, a
 * restore that loads rows before accounts): the first sweep of ANY kind took those craft at once. That was the
 * fault, and not only at `connect`.
 */
describe('review 1, finding 19 (the rest): an owner has an account record from the moment a craft is its own', () => {
  it('a ship of an owner the directory never heard of (no session yet) is not lapsed by the first sweep: the owner is on record, last seen when the craft became its own, and the ship is kept the owner\'s retention from then', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    expect(rg.u.accounts.has('nan')).toBe(false);
    ship(rg, 'hers', 'nan', circular(rg.mu, 7_300_000));
    expect(rg.u.accounts.get('nan')).toMatchObject({ sessions: 0, lastSessionWallMs: rg.time.wallMs() });
    const first = rg.u.sweep();
    expect(first.lapsed).toEqual([]);
    expect(rg.u.vessel('hers')!.crafts[0]!.ownerId).toBe('nan');
    expect(expiryOf(rg.u, rg.u.vessel('hers')!).atWallMs).toBeGreaterThan(rg.time.wallMs() + (e.craftRetention - 1) * 1000);
    // A day before the retention is over it is still hers; a day after, it has lapsed.
    rg.wait(e.craftRetention - DAY_S);
    expect(rg.u.sweep().lapsed).toEqual([]);
    rg.wait(2 * DAY_S);
    expect(rg.u.sweep().lapsed).toEqual(['hers']);
  });

  it('a session that opens sweeps first when a sweep is due: debris that is past its date while nobody swept is gone before the session is told of anything, and a sweep that is not due is not made', async () => {
    const rg = await rig();
    const e = rg.u.rules.expiry;
    debris(rg, 'old', circular(rg.mu, 7_300_000), rg.u.liveTick(), null, null);
    // Nobody is here and nobody sweeps for longer than a piece of debris is kept.
    rg.time.advance((e.debrisRetention + 60) * 1000);
    expect(rg.u.vessels.has('old')).toBe(true);
    rg.u.connect('ann');
    expect(rg.u.vessels.has('old')).toBe(false);
    expect(pick(rg.effects(), 'removed')).toEqual([expect.objectContaining({ vesselId: 'old', reason: 'expired' })]);
    // A second session inside the sweep interval: no sweep is due, none is made.
    debris(rg, 'young', circular(rg.mu, 7_400_000), rg.u.liveTick(), null, null);
    const swept = rg.u.lastSweepWallMs;
    rg.time.advance(Math.floor((e.sweepInterval * 1000) / 2));
    rg.u.connect('bob');
    expect(rg.u.lastSweepWallMs).toBe(swept);
  });
});
