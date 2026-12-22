/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDINGS 5 AND 9, BY THE LEAD's LAWS OF REQUEST
 * universe-directory-55. The review's probes A2, F2 (out/scratch/universe-directory-review-3/a-directory.test.ts,
 * f-directory.test.ts) and C (b-host.test.ts) made cases.
 *
 * F5. A PILOT's CLOCK MOVES ONLY BY HER OWN WORD (decided against the letter of 5.2 / U6 / U8b as built):
 *   (a) IDLENESS IS NOT CONSENT AMONG STRANGERS: an ask-to-advance to a pilot not linked with the asker waits for her answer,
 *       idle or not, and unanswered at its timeout it is refused, the asker told his way on; idleness passes it only among
 *       pilots who linked their clocks by their own word, and never inside a reconnect grace;
 *   (c) AN OWNER's ATTACH TO HER OWN SHIP THAT A STRANGER's ISLAND HOLDS RESERVED AND UNTOUCHED RELEASES THE RESERVATION and
 *       seats her at her ship's own time (U8b iii / iv); a seat ahead of the live clock is told with the distance.
 * F9. EVERY "GONE" FENCES: a host declared gone again before it said `restored` gets a new epoch, and a `restored` of the
 *     older epoch is refused.
 */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { controls } from '../unit/sim-island/helpers';
import { DAY, TPS, beside, circular, fly, pick, rig, ship, type Rig } from './fixtures';
import { FERRY, hostRig } from './hostRig';

/** Vic (who warped 2x once and is back at 1x on a private clock) and Vis, 20 days ahead; Vic away from her keys for 121 s. */
async function strangers(link: boolean): Promise<{ rg: Rig; visClock: string; vicClock: string; before: number }> {
  const rg = await rig();
  ship(rg, 'vic', 'vic', circular(rg.mu, 7_000_000));
  ship(rg, 'vis', 'vis', circular(rg.mu, 9_000_000, 1.0, 1.0, 2.0));
  fly(rg, 'vic', 'vic');
  fly(rg, 'vis', 'vis');
  if (link) {
    const asked = rg.u.timeRequest('vis', 0, { kind: 'link', accountId: 'vic' });
    expect(rg.u.timeRequest('vic', 0, { kind: 'reply', proposalId: asked.proposalId!, accept: true })).toMatchObject({ ok: true });
  }
  expect(rg.u.timeRequest('vic', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: true, rate: 2 });
  rg.wait(2);
  const vicClock = rg.u.pilots.get('vic')!.clockId!;
  expect(rg.u.timeRequest('vic', rg.u.tickOf(rg.u.clocks.get(vicClock)!), { kind: 'setRate', warpIndex: 0 })).toMatchObject({ ok: true, rate: 1 });
  expect(rg.u.timeRequest('vis', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 20 * DAY })).toMatchObject({ ok: true });
  const visClock = rg.u.pilots.get('vis')!.clockId!;
  rg.wait(121);
  rg.effects();
  return { rg, visClock, vicClock, before: rg.u.tickOf(rg.u.clocks.get(vicClock)!) - rg.u.liveTick() };
}

describe('review 3, finding 5: a pilot\'s clock moves only by her own word (request -55, F5)', () => {
  it('IDLENESS IS NOT CONSENT AMONG STRANGERS: Vis, 20 days ahead, asks Vic to advance while Vic has been away from her keys for 121 s - Vic is asked and the request waits; unanswered at its ready-check it is refused, Vic\'s clock has not moved, and Vis is told who did not answer and his way on', async () => {
    const { rg, visClock, vicClock, before } = await strangers(false);
    expect(rg.u.isIdle('vic')).toBe(true);
    const ask = rg.u.timeRequest('vis', rg.u.tickOf(rg.u.clocks.get(visClock)!), { kind: 'askAdvance', vesselId: 'vic' });
    expect(ask).toMatchObject({ ok: true });
    const asked = rg.effects();
    expect(pick(asked, 'prompt').filter((p) => p.accountId === 'vic'), 'Vic is asked').toHaveLength(1);
    const now = () => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('vic')!.clockId!)!) - rg.u.liveTick();
    expect(now() - before, "Vic's clock moved by a stranger's request she has not answered, ticks").toBeLessThan(TPS);
    rg.wait(rg.u.rules.time.readyCheckTime + 1);
    const lapsed = rg.effects();
    expect(rg.u.pilots.get('vic')!.clockId).toBe(vicClock);
    expect(now() - before, "Vic's clock after the request lapsed unanswered, ticks").toBeLessThan(TPS);
    expect(pick(lapsed, 'notice').filter((n) => n.accountIds.includes('vis')).map((n) => n.text).join(' | '), 'what Vis is told').toMatch(/Not answered by VIC: a pilot's clock moves only by her own word\. Your way on: part from them/);
  });

  it('A STANDING PERMISSION: Vic and Vis LINKED their clocks by their own word; Vic away from her keys for 121 s - Vis\'s ask-to-advance passes at once (the link is her word)', async () => {
    const { rg, visClock, before } = await strangers(true);
    const ask = rg.u.timeRequest('vis', rg.u.tickOf(rg.u.clocks.get(visClock)!), { kind: 'askAdvance', vesselId: 'vic' });
    expect(ask).toMatchObject({ ok: true });
    const now = rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('vic')!.clockId!)!) - rg.u.liveTick();
    expect((now - before) / DAY, 'days Vic\'s clock was advanced by her linked friend\'s request').toBeGreaterThan(19);
  });

  it("BOB's PARKED SHIP RESERVED, UNTOUCHED, BY A STRANGER's ISLAND 20 DAYS AHEAD: his attach releases the reservation and seats him at his ship's own time - on the live clock, his ship's head where he left it", async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const along = { x: 0, y: 150 * Math.cos(0.5), z: 150 * Math.sin(0.5) };
    ship(rg, 'bob-ship', 'bob', s);
    ship(rg, 'vis-ship', 'vis', beside(s, along));
    fly(rg, 'vis', 'vis-ship');
    expect(rg.u.timeRequest('vis', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 20 * DAY })).toMatchObject({ ok: true });
    const island = rg.u.islands.get(rg.u.vessel('vis-ship')!.islandId!)!;
    expect(rg.u.admit(island.id, 'bob-ship')).toMatchObject({ ok: true });
    expect(rg.u.reserve(island.id, island.epoch, 'bob-ship')).toMatchObject({ ok: true });
    rg.effects();
    rg.u.connect('bob', 'BOB');
    const seat = rg.u.attach('bob', 'bob-ship');
    expect(seat, "Bob's attach to his own parked ship").toMatchObject({ ok: true, clockId: 'live' });
    expect((rg.u.row('bob-ship')!.headTick - rg.u.liveTick()) / DAY, "his ship's head, days ahead of the live clock").toBeLessThan(1 / 86400);
    expect(rg.u.row('bob-ship')!.reservation).toBeNull();
    expect(island.copies.has('bob-ship'), "the stranger's island holds no copy of it").toBe(false);
  });

  it('A SEAT AHEAD OF THE LIVE CLOCK IS TOLD WITH THE DISTANCE: Ann left her ship a day ahead of the live clock; her attach seats her there (U8b iv) and says so', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    fly(rg, 'ann', 'a');
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + DAY })).toMatchObject({ ok: true });
    expect(rg.u.leave('ann')).toMatchObject({ ok: true });
    rg.effects();
    const seat = rg.u.attach('ann', 'a');
    expect(seat).toMatchObject({ ok: true });
    const told = pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes('ann')).map((n) => n.text);
    expect(told, 'what Ann is told with her seat').toContain('You are seated 24.0 hours ahead of the live clock: nobody on it can meet you until it gets there, and nobody can go back');
  });
});

describe('review 3, finding 9: a host declared gone twice (request -55, F9)', () => {
  it('THE HOST THAT RESTORES AN ISLAND IS DECLARED GONE BEFORE IT HAS SAID `restored`: the island gets a new epoch, and what that restorer says afterwards is refused - the island stays held for the host that will restore it', async () => {
    const rg = await hostRig(undefined, { recordOps: true, padDuties: false });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    const seat = rg.seat('ann', 'alpha');
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null });
    rg.run(3);
    rg.u.flush();
    const epochOf = (): number => rg.u.islands.get(seat.islandId)!.epoch;
    const one = rg.hostDies();
    rg.hostGone();
    const e1 = epochOf();
    rg.time.advance(2000);
    rg.u.run();
    await rg.restoreIslands(one.held);
    const second = rg.host;
    // The restorer hangs before its first look: the server declares IT gone.
    const two = rg.hostDies();
    rg.u.hostGone(two.held);
    expect(epochOf(), 'the second `hostGone` gives the island a new epoch').toBeGreaterThan(e1);
    // ... and what it had under way arrives after all: its first look (`restored`), with the epoch it was given.
    second.settle();
    expect([...rg.u.islands.get(seat.islandId)!.heldFor], 'the island after the dead restorer spoke').toContain('host');
  });
});
