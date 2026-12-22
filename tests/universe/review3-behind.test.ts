/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDINGS 6 AND 10, BY THE LEAD's LAWS OF REQUEST
 * universe-directory-55. The review's probes A8 and A4 (out/scratch/universe-directory-review-3/a-directory.test.ts) made cases.
 *
 * F6. THE ALLOWANCE STAYS ONE PER ISLAND; what changes is the truth told and the way out:
 *   (a) THE REJOIN KEY FOLLOWS EVERY PILOT: a fork off a clock that is behind keeps `behind` and `behindOf`;
 *   (b) AFTER A SPLIT EACH ISLAND IS ON ITS OWN: an island that parts from the weight holds real time by its own bucket and its
 *       pilots are offered the rejoin at once;
 *   (c) THE NOTICE SAYS WHY AND WHAT TO DO: whose craft weigh most in the island, and that parting from them returns her to
 *       real time;
 *   (d) AN ISLAND THAT IS BEHIND DOES NOT MERGE WITH A LIVE ONE (a stated rule).
 * F10. A NOTICE GOES TO THOSE IT CONCERNS: a pilot's leaving or joining a clock is told to the pilots in her island and to those
 *      linked with her (U11), never to every member of the live clock.
 */
import { describe, expect, it } from 'vitest';
import { TPS, beside, circular, fly, pick, rig, ship, type Rig } from './fixtures';

/** Ann and Bob, strangers 300 m apart, in one island of the live clock; the island falls behind at half speed for 20 s (probe A8). */
async function behindPair(holds: boolean): Promise<{ rg: Rig; islandId: string; own: string }> {
  const rg = await rig();
  const s = circular(rg.mu, 7_000_000);
  ship(rg, 'a', 'ann', s);
  ship(rg, 'b', 'bob', beside(s, { x: 300, y: 0, z: 0 }));
  const ia = fly(rg, 'ann', 'a').islandId!;
  const ib = fly(rg, 'bob', 'b').islandId!;
  expect(rg.u.decideMerge(ia, ib, rg.u.liveTick())).toBe(true);
  expect(rg.u.completeMerge(ia, ib)).not.toBeNull();
  const islandId = rg.u.vessel('a')!.islandId!;
  const own = rg.u.fallBehind(islandId, 0.5, 'overload')!;
  rg.wait(20);
  if (holds) rg.u.holdsAgain(islandId);
  return { rg, islandId, own: own.id };
}

describe('review 3, finding 6: one allowance an island - the truth told and the way out (request -55, F6)', () => {
  it('THE REJOIN KEY FOLLOWS EVERY PILOT: the island of two strangers fell behind and holds real time again; the guest of its clock asks 2x - his fork keeps the key, and REJOIN takes him back to the live clock', async () => {
    const { rg, own } = await behindPair(true);
    const guest = ['ann', 'bob'].find((id) => id !== rg.u.clocks.get(own)!.hostAccountId)!;
    expect(rg.u.timeRequest(guest, rg.u.tickOf(rg.u.clocks.get(own)!), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: true });
    const clock = rg.u.clocks.get(rg.u.pilots.get(guest)!.clockId!)!;
    expect(clock.id).not.toBe(own);
    expect(rg.u.liveTick() - rg.u.tickOf(clock)).toBeGreaterThan(TPS);
    expect(rg.u.rejoinOffer(guest), `the REJOIN key of ${guest} after one rate request`).toMatchObject({ kind: 'rejoin', toClockId: 'live' });
    expect(rg.u.rejoin(guest)).toMatchObject({ ok: true, clockId: 'live' });
  });

  it("AFTER A SPLIT EACH ISLAND IS ON ITS OWN: Bob's craft parts from the island that is behind - his island is on a clock of its own at 1x, keeping the key, and he is offered REJOIN at once; Ann's stays on the clock that is behind", async () => {
    const { rg, islandId, own } = await behindPair(false);
    expect(rg.u.split(islandId, ['b'])).not.toBeNull();
    const bob = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
    expect(bob.id, "Bob's clock after he parted").not.toBe(own);
    expect({ behind: bob.behind, behindOf: bob.behindOf, behindRate: bob.behindRate, rate: bob.rate }).toEqual({ behind: true, behindOf: 'live', behindRate: null, rate: 1 });
    expect(rg.u.rejoinOffer('bob')).toMatchObject({ kind: 'rejoin', toClockId: 'live' });
    expect(rg.u.pilots.get('ann')!.clockId).toBe(own);
    expect(rg.u.clocks.get(own)!.behindRate).toBe(0.5);
  });

  it('THE NOTICE SAYS WHY AND WHAT TO DO: the pilots of an island that falls behind are told whose craft weigh most in it, and that parting from them returns them to real time', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'b', 'bob', beside(s, { x: 300, y: 0, z: 0 }));
    for (let i = 0; i < 2; i++) ship(rg, `d${i}`, 'bob', beside(s, { x: 400 + 40 * i, y: 0, z: 0 }));
    const ia = fly(rg, 'ann', 'a').islandId!;
    const ib = fly(rg, 'bob', 'b').islandId!;
    expect(rg.u.decideMerge(ia, ib, rg.u.liveTick())).toBe(true);
    expect(rg.u.completeMerge(ia, ib)).not.toBeNull();
    const islandId = rg.u.vessel('a')!.islandId!;
    // (Two more craft of Bob's in the island: he left them flying beside it - admitted, reserved and committed by it.)
    for (let i = 0; i < 2; i++) {
      const isl = rg.u.islands.get(islandId)!;
      expect(rg.u.admit(isl.id, `d${i}`)).toMatchObject({ ok: true });
      expect(rg.u.reserve(isl.id, isl.epoch, `d${i}`)).toMatchObject({ ok: true });
      expect(rg.u.commit(isl.id, isl.epoch, `d${i}`)).toMatchObject({ ok: true });
    }
    rg.effects();
    expect(rg.u.fallBehind(islandId, 0.5, 'overload')).not.toBeNull();
    const told = pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes('ann')).map((n) => n.text);
    expect(told).toContain('Behind: this island cannot hold real time');
    expect(told, 'what Ann is told').toContain("Why: this island carries more than a server steps in real time, most of it BOB's craft (3 of its 4 vessels). Part from them - undock, leave their reach - and REJOIN returns you to real time.");
  });

  it("AN ISLAND THAT IS BEHIND DOES NOT MERGE WITH A LIVE ONE: Ann's island fell behind; Cat flies on the live clock 300 m from her - the two islands are never one", async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'c', 'cat', beside(s, { x: 300, y: 0, z: 0 }));
    const ia = fly(rg, 'ann', 'a').islandId!;
    expect(rg.u.fallBehind(ia, 0.5, 'overload')).not.toBeNull();
    const ic = fly(rg, 'cat', 'c').islandId!;
    expect(rg.u.pilots.get('cat')!.clockId).toBe('live');
    expect(rg.u.decideMerge(ia, ic, Math.max(rg.u.islands.get(ia)!.tick, rg.u.islands.get(ic)!.tick)), 'a merge of the island behind with the live one').toBe(false);
  });
});

describe('review 3, finding 10: who is told that a pilot left the live clock (request -55, F10)', () => {
  it("A NOTICE GOES TO THOSE IT CONCERNS: 30 pilots on the live clock, each in a ship of her own thousands of km apart, Bob in Ann's island and P7 linked with her; Ann presses 2x - only those two are told she left", async () => {
    const rg = await rig();
    for (let i = 0; i < 30; i++) {
      ship(rg, `s${i}`, `p${i}`, circular(rg.mu, 8_000_000 + 400_000 * i, 0.5, 0.1 * i));
      fly(rg, `p${i}`, `s${i}`);
    }
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'b', 'bob', beside(s, { x: 300, y: 0, z: 0 }));
    const ia = fly(rg, 'ann', 'a').islandId!;
    const ib = fly(rg, 'bob', 'b').islandId!;
    expect(rg.u.decideMerge(ia, ib, rg.u.liveTick())).toBe(true);
    expect(rg.u.completeMerge(ia, ib)).not.toBeNull();
    const asked = rg.u.timeRequest('p7', 0, { kind: 'link', accountId: 'ann' });
    expect(rg.u.timeRequest('ann', 0, { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
    rg.effects();
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: true, rate: 2 });
    const told = pick(rg.effects(), 'notice').filter((n) => n.notice === 'departure').flatMap((n) => n.accountIds);
    expect(told.sort(), 'who is told Ann left the live clock').toEqual(['bob', 'p7']);
  });
});
