/**
 * Clocks: the closed form on up-time, the kinds, sticky membership, bound members and
 * guests, the fork on leave, follow, the carry limit and the live clock with its resume window.
 */
import { describe, expect, it } from 'vitest';
import { clockTickAt, clockUpMsAt } from '@/core/contracts/universe';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { Prng } from '@/core/math/hash';
import { carryLimit } from '@/universe/solid';
import { DAY, EPOCH, TPS, YEAR, circular, fly, pick, rig, ship } from './fixtures';

const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);

describe('the schedule of a clock', () => {
  it('is the closed form: tick0 + floor(rate x 120 x (up - anchor) / 1000), never past untilTick, never before tick0', () => {
    const c = { tick0: 1000, anchorUpMs: 5000, rate: 4, untilTick: null as number | null };
    expect(clockTickAt(c, 5000)).toBe(1000);
    expect(clockTickAt(c, 4000)).toBe(1000);
    expect(clockTickAt(c, 5001)).toBe(1000);
    expect(clockTickAt(c, 5003)).toBe(1001);
    expect(clockTickAt(c, 6000)).toBe(1480);
    c.untilTick = 1200;
    expect(clockTickAt(c, 6000)).toBe(1200);
    expect(clockTickAt({ ...c, rate: 0, untilTick: null }, 9_000_000)).toBe(1000);
    // Ten million times over a day of up-time is exact.
    expect(clockTickAt({ tick0: EPOCH, anchorUpMs: 0, rate: 1e7, untilTick: null }, 86_400_000)).toBe(EPOCH + 1e7 * 120 * 86400);
  });

  it('has an inverse that server and client agree on', () => {
    const c = { tick0: 1000, anchorUpMs: 5000, rate: 50, untilTick: 9000 as number | null };
    for (const tick of [1000, 1001, 4321, 9000]) {
      const up = clockUpMsAt(c, tick)!;
      expect(clockTickAt(c, up)).toBeGreaterThanOrEqual(tick);
      expect(clockTickAt(c, up - 1)).toBeLessThanOrEqual(tick);
    }
    expect(clockUpMsAt(c, 9001)).toBeNull();
    expect(clockUpMsAt({ ...c, rate: 0 }, 2000)).toBeNull();
  });

  it('with a change of rate ahead runs at the old rate up to it and at the new one from it, never back, and its inverse holds', () => {
    const g = new Prng(112_025);
    const int = (from: number, to: number): number => from + Math.floor(g.next() * (to - from + 1));
    const of = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
    let checked = 0;
    for (let i = 0; i < 600; i++) {
      const old = { tick0: int(0, 1) * EPOCH + int(0, 100_000), anchorUpMs: int(0, 4e9), rate: of([0.25, 0.5, 1, 2, 4, 10, 50, 1000]), untilTick: null };
      const lead = int(1, 10_000);
      const tick = clockTickAt(old, old.anchorUpMs + lead);
      const upMs = clockUpMsAt(old, tick)!;
      const next = { tick0: tick, anchorUpMs: upMs, rate: of([0, 0.5, 1, 2, 4, 1000]), untilTick: null };
      const clock = { ...old, pending: { tick, upMs, rate: next.rate } };
      let last = -Infinity;
      for (let up = old.anchorUpMs - 10; up <= upMs + 2000; up += int(1, 97)) {
        const now = clockTickAt(clock, up);
        expect(now).toBe(up < upMs ? Math.min(clockTickAt(old, up), tick) : clockTickAt(next, up));
        expect(now).toBeGreaterThanOrEqual(last);
        last = now;
      }
      for (let k = 0; k < 8; k++) {
        const wanted = old.tick0 + int(1, tick - old.tick0 + 5000);
        const up = clockUpMsAt(clock, wanted);
        if (up === null) {
          expect(wanted > tick && next.rate === 0).toBe(true);
          continue;
        }
        expect(clockTickAt(clock, up)).toBeGreaterThanOrEqual(wanted);
        if (up - 1 >= old.anchorUpMs) expect(clockTickAt(clock, up - 1)).toBeLessThan(wanted);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(2000);
  });
});

describe('the live clock', () => {
  it('runs at 1x from the lobby epoch and is a persisted mapping: held for the resume window after a restart', async () => {
    const rg = await rig();
    expect(rg.u.liveTick()).toBe(EPOCH);
    rg.wait(10);
    expect(rg.u.liveTick()).toBe(EPOCH + 10 * TPS);
    // A restart on the same build: the clock stands for `resumeWindow` of up-time, then runs again.
    rg.u.resume(rg.u.liveTick(), false);
    rg.wait(rg.u.rules.time.resumeWindow - 1);
    expect(rg.u.liveTick()).toBe(EPOCH + 10 * TPS);
    rg.wait(1);
    rg.wait(5);
    expect(rg.u.liveTick()).toBe(EPOCH + 15 * TPS);
    // A build change holds it for the longer window.
    rg.u.resume(rg.u.liveTick(), true);
    rg.wait(rg.u.rules.time.resumeWindow + 1);
    expect(rg.u.liveTick()).toBe(EPOCH + 15 * TPS);
    rg.wait(rg.u.rules.time.resumeWindowBuildChange - rg.u.rules.time.resumeWindow - 1 + 2);
    expect(rg.u.liveTick()).toBe(EPOCH + 17 * TPS);
  });

  it('does not advance while the universe is down: up-time is frozen', async () => {
    const rg = await rig();
    rg.wait(3);
    rg.time.down(3600_000);
    expect(rg.u.liveTick()).toBe(EPOCH + 3 * TPS);
  });

  it('cohort clocks keep a fixed lead of k buckets over it, through a resume window too', async () => {
    const rg = await rig();
    const bucket = rg.u.rules.time.cohortBucket * TPS;
    const c3 = rg.u.cohortClock(3);
    expect(c3.kind).toBe('cohort');
    rg.wait(100);
    expect(rg.u.tickOf(c3) - rg.u.liveTick()).toBe(3 * bucket);
    rg.u.resume(rg.u.liveTick(), false);
    rg.wait(12);
    expect(rg.u.tickOf(c3) - rg.u.liveTick()).toBe(3 * bucket);
    rg.wait(60);
    expect(rg.u.tickOf(c3) - rg.u.liveTick()).toBe(3 * bucket);
    expect(rg.u.cohortClock(0)).toBe(rg.u.live);
  });
});

describe('membership', () => {
  it('everybody on the live clock is bound and the rate is fixed: asking for another rate forks a private clock at the same tick', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 7_000_000));
    const seat = fly(rg, 'ann', 'a');
    expect(seat.clockId).toBe('live');
    expect(rg.u.live.members.get('ann')!.bound).toBe(true);
    const tick = rg.u.liveTick();
    const answer = rg.u.timeRequest('ann', tick, { kind: 'setRate', warpIndex: level(1000) });
    expect(answer.ok).toBe(true);
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    expect(clock.kind).toBe('private');
    expect(clock.host).toBe('ann');
    expect(clock.tick0).toBe(tick);
    expect(clock.rate).toBe(1000);
    expect(rg.u.live.members.has('ann')).toBe(false);
    // The live clock did not notice.
    expect(rg.u.live.rate).toBe(1);
  });

  it('is sticky: an island that splits keeps one clock and its members stay solid to each other', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'b', 'bob', { r: { x: s.r.x + 300, y: s.r.y, z: s.r.z }, v: s.v });
    const a = fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    // Both on the live clock; put them in one island, then split it.
    const ia = rg.u.islandOf('a')!;
    const ib = rg.u.islandOf('b')!;
    expect(rg.u.decideMerge(ia.id, ib.id, ia.tick)).toBe(true);
    const merged = rg.u.completeMerge(ia.id, ib.id)!;
    expect(merged.vessels.size).toBe(2);
    const made = rg.u.split(merged.id, ['b'])!;
    expect(made.clockId).toBe(a.clockId);
    expect(rg.u.vessel('a')!.clockId).toBe(rg.u.vessel('b')!.clockId);
    expect(rg.u.pilots.get('bob')!.clockId).toBe('live');
  });

  it('a guest never binds anyone: a guest who asks for another rate forks, and the host keeps its rate', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 8_000_000);
    ship(rg, 'h', 'host', s);
    ship(rg, 'g', 'guest', circular(rg.mu, 9_000_000, 1.2, 2));
    fly(rg, 'host', 'h');
    fly(rg, 'guest', 'g');
    expect(rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(2) }).ok).toBe(true);
    const hostClock = rg.u.clocks.get(rg.u.pilots.get('host')!.clockId!)!;
    rg.wait(5);
    // The guest jumps onto the host's clock (it is ahead of the live clock by then).
    const jump = rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'jumpToClock', clockId: hostClock.id });
    expect(jump.ok).toBe(true);
    expect(hostClock.members.get('guest')!.bound).toBe(false);
    expect(hostClock.kind).toBe('private');
    // The guest asks for 1x: the guest forks; the host is not slowed.
    const ask = rg.u.timeRequest('guest', rg.u.tickOf(hostClock), { kind: 'setRate', warpIndex: 0 });
    expect(ask.ok).toBe(true);
    expect(hostClock.rate).toBe(2);
    expect(hostClock.members.has('guest')).toBe(false);
    const own = rg.u.clocks.get(rg.u.pilots.get('guest')!.clockId!)!;
    expect(own.host).toBe('guest');
    expect(own.rate).toBe(1);
  });

  it('the warp-pinning guest (28.2): it does not slow the host and cannot join again for a minute; a guest whose host has warped on waits no longer than that', async () => {
    const rg = await rig();
    ship(rg, 'h', 'host', circular(rg.mu, 8_000_000));
    ship(rg, 'g', 'guest', circular(rg.mu, 9_000_000, 1.2, 2));
    fly(rg, 'host', 'h');
    fly(rg, 'guest', 'g');
    const t = rg.u.rules.time;
    rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(2) });
    const hostClock = rg.u.clocks.get(rg.u.pilots.get('host')!.clockId!)!;
    const guestTick = (): number => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('guest')!.clockId!)!);
    const join = (): ReturnType<typeof rg.u.timeRequest> => rg.u.timeRequest('guest', guestTick(), { kind: 'jumpToClock', clockId: hostClock.id });
    rg.wait(5);
    expect(join().ok).toBe(true);
    // The guest asks for 1x and forks: the host runs on at 2x. The guest is behind again and jumps straight back.
    expect(rg.u.timeRequest('guest', rg.u.tickOf(hostClock), { kind: 'setRate', warpIndex: 0 }).ok).toBe(true);
    expect(hostClock.rate).toBe(2);
    rg.wait(5);
    expect(join()).toMatchObject({ ok: false, reason: expect.stringMatching(/^You joined somebody a moment ago: you can join again in \d+ (s|min), or at once if they invite you$/) });
    expect(hostClock.members.has('guest')).toBe(false);
    rg.wait(t.joinCooldown - 5 + 1);
    expect(join().ok).toBe(true);
    // The HOST changes its rate: the guest (who does not follow) forks at the old rate, and is a minute after its last join as free as anybody.
    expect(rg.u.timeRequest('host', rg.u.tickOf(hostClock), { kind: 'setRate', warpIndex: level(3) }).ok).toBe(true);
    expect(hostClock.rate).toBe(3);
    expect(hostClock.members.has('guest')).toBe(false);
    rg.wait(t.joinCooldown + 1);
    expect(join().ok).toBe(true);
    expect(hostClock.rate).toBe(3);
  });

  it('when the host of a private clock changes its rate a guest forks at the old rate; a pilot who is LINKED with the host and follows is bound, and comes along', async () => {
    const rg = await rig();
    ship(rg, 'h', 'host', circular(rg.mu, 8_000_000));
    ship(rg, 'f', 'fan', circular(rg.mu, 9_000_000, 1.2, 2));
    ship(rg, 's', 'stranger', circular(rg.mu, 9_500_000, 0.2, 4));
    fly(rg, 'host', 'h');
    fly(rg, 'fan', 'f');
    fly(rg, 'stranger', 's');
    rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(2) });
    const hostClock = rg.u.clocks.get(rg.u.pilots.get('host')!.clockId!)!;
    rg.wait(4);
    expect(rg.u.timeRequest('stranger', rg.u.liveTick(), { kind: 'jumpToClock', clockId: hostClock.id }).ok).toBe(true);
    // A stranger cannot follow (26; review 1, finding 7): a guest and nothing more.
    expect(rg.u.timeRequest('stranger', rg.u.tickOf(hostClock), { kind: 'follow', accountId: 'host' })).toMatchObject({ ok: false });
    expect(rg.u.timeRequest('host', rg.u.tickOf(hostClock), { kind: 'setRate', warpIndex: level(3) }).ok).toBe(true);
    expect(hostClock.rate).toBe(3);
    expect(hostClock.members.has('stranger')).toBe(false);
    const forked = rg.u.clocks.get(rg.u.pilots.get('stranger')!.clockId!)!;
    expect(forked.rate).toBe(2);
    expect(forked.tick0).toBe(hostClock.tick0);
    // The fan links with the host on purpose, follows, and jumps onto the host's clock: bound, on a shared clock;
    // the host's next request is a proposal the follower has accepted already.
    const ask = rg.u.timeRequest('fan', rg.u.liveTick(), { kind: 'link', accountId: 'host' });
    expect(rg.u.timeRequest('host', rg.u.tickOf(hostClock), { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
    expect(rg.u.timeRequest('fan', rg.u.liveTick(), { kind: 'follow', accountId: 'host' })).toMatchObject({ ok: true });
    expect(rg.u.timeRequest('fan', rg.u.liveTick(), { kind: 'jumpToClock', clockId: hostClock.id }).ok).toBe(true);
    expect(hostClock.kind).toBe('shared');
    expect(hostClock.members.get('fan')!.bound).toBe(true);
    expect(rg.u.timeRequest('host', rg.u.tickOf(hostClock), { kind: 'setRate', warpIndex: level(4) }).ok).toBe(true);
    expect(hostClock.rate).toBe(4);
    expect(hostClock.members.has('fan')).toBe(true);
  });

  it('linked pilots on one clock are bound: the clock is shared and runs at the lowest request', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 8_000_000));
    ship(rg, 'b', 'bob', circular(rg.mu, 9_000_000, 1.2, 2));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const ask = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
    // On the live clock they are bound anyway; they leave it together only by a jump onto one clock.
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(2) });
    const annClock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    rg.wait(3);
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: annClock.id }).ok).toBe(true);
    expect(annClock.kind).toBe('shared');
    expect(annClock.members.get('bob')!.bound).toBe(true);
    expect(annClock.members.get('ann')!.bound).toBe(true);
    // Bob asks for 1x: lower requests take effect at once and the shared clock runs at the lowest.
    rg.u.timeRequest('bob', rg.u.tickOf(annClock), { kind: 'setRate', warpIndex: 0 });
    expect(annClock.rate).toBe(1);
  });
});

describe('the carry limit', () => {
  it('is the minimum over craft whose owner has not accepted, anchored to the live clock; an owner who makes the request imposes none', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 8_000_000));
    fly(rg, 'ann', 'a');
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(1000) });
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    expect(carryLimit(rg.u, clock)).toBeNull();
    // A craft of an owner who has not accepted: 30 days over the live clock by default.
    const accepting = new Set<string>();
    const limit = carryLimit(rg.u, clock, accepting)!;
    expect(limit.tick).toBe(rg.u.liveTick() + rg.u.rules.time.advanceLimitDefault * TPS);
    expect(limit.vesselIds).toEqual(['a']);
    expect(limit.accountIds).toEqual(['ann']);
    // A station module's owner allows more; an owner's own value is used; never past the guard band.
    rg.u.vessel('a')!.crafts[0]!.station = true;
    expect(carryLimit(rg.u, clock, accepting)!.tick).toBe(rg.u.liveTick() + rg.u.rules.time.advanceLimitStation * TPS);
    rg.u.vessel('a')!.crafts[0]!.advanceLimit = 3 * 86400;
    expect(carryLimit(rg.u, clock, accepting)!.tick).toBe(rg.u.liveTick() + 3 * DAY);
    rg.u.vessel('a')!.crafts[0]!.advanceLimit = 1e12;
    expect(carryLimit(rg.u, clock, accepting)!.tick).toBe(rg.u.liveTick() + Math.round((rg.u.rules.time.leadCap - rg.u.rules.time.advanceGuardBand) * TPS));
    expect(YEAR).toBeGreaterThan(0);
  });

  it('caps untilTick: a clock that carries a craft whose owner has not agreed stops at that craft\'s limit', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 20_000_000));
    fly(rg, 'ann', 'a');
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(100000) });
    const clock = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    // Somebody else's craft is aboard (docked): its owner has not accepted.
    rg.u.vessel('a')!.crafts.push({ craftId: 'ferry', parent: null, ownerId: 'bob', vehicleId: 'meridian-lunar', name: 'ferry', command: true, station: false, advanceLimit: 2 * 86400, abandonedBy: null, joinedTick: EPOCH });
    rg.u.account('bob');
    // (A craft put aboard behind the directory's back: the row is said to have changed and its owners are indexed, as docking does.)
    rg.u.indexOwners(rg.u.vessel('a')!);
    rg.u.touchRow(rg.u.vessel('a')!);
    const tick = rg.u.tickOf(clock);
    rg.u.timeRequest('ann', tick, { kind: 'setRate', warpIndex: level(100000) });
    expect(clock.untilTick).not.toBeNull();
    expect(clock.untilTick!).toBeLessThanOrEqual(rg.u.liveTick() + 2 * DAY);
    expect(clock.limitedBy === null || clock.limitedBy.kind === 'carryLimit' || clock.untilWhy === 'cleared' || clock.untilWhy === 'carryLimit').toBe(true);
    // Run until it stops: it never passes liveTick + the ferry's limit, and says why.
    for (let i = 0; i < 40; i++) rg.wait(1);
    expect(rg.u.tickOf(clock)).toBeLessThanOrEqual(rg.u.liveTick() + 2 * DAY);
    expect(rg.u.tickOf(clock)).toBeGreaterThan(rg.u.liveTick() + 2 * DAY - 60 * TPS);
    expect(clock.limitedBy?.kind).toBe('carryLimit');
    expect(clock.limitedBy?.accountIds).toEqual(['bob']);
    expect(clock.rate).toBe(1);
    expect(pick(rg.effects(), 'clock').length).toBeGreaterThan(0);
  });

  it('keeps a ship that anyone may fly in the present, and tells its pilot so: nothing is docked to them', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 8_000_000));
    rg.u.connect('ann', 'ANN');
    rg.u.connect('bob', 'BOB');
    const { craftId } = rg.u.vessel('a')!.crafts[0]!;
    expect(rg.u.manage('ann', { kind: 'thing', craft: craftId, access: { use: 'anyone', take: 'anyone', edit: 'owner' } })).toEqual({ ok: true });
    rg.u.vessels.get('a')!.crafts[0]!.advanceLimit = 0;
    fly(rg, 'bob', 'a');
    const words = /^ANN's .+ stays in the present, whoever flies it, unless the owner agrees$/;
    const now = rg.u.liveTick();
    expect(rg.u.timeRequest('bob', now, { kind: 'jumpToTick', tick: now + 600 * TPS })).toMatchObject({ ok: false, reason: expect.stringMatching(words) });
    rg.u.timeRequest('bob', now, { kind: 'setRate', warpIndex: level(10) });
    const clock = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
    rg.wait(10);
    expect(clock).toMatchObject({ rate: 1, limitedBy: { kind: 'carryLimit', text: expect.stringMatching(words) } });
  });
});
