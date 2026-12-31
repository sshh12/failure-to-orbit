/**
 * U6 to U11 with U8b: rate, stopping warp, jump / hold / meet, where a pilot resumes,
 * advance for a visitor, nothing tunnels through warp, leaving a clock.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { scheduleTick } from '@/universe/clock';
import { planChainedJump } from '@/universe/timeRules';
import { v3, type Vec3 } from '@/core/math/vec3';
import { DAY, TPS, at, beside, circular, coast, coastIsland, crossing, debris, fly, pick, rig, rulesWith, ship, type Rig, LENT } from './fixtures';

const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);
const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;

/** A pilot alone in a ship on a high circular orbit, on a private clock at 1x. */
async function solo(radius = 30_000_000, rules = undefined as Parameters<typeof rig>[0]): Promise<Rig> {
  const rg = await rig(rules);
  ship(rg, 'a', 'ann', circular(rg.mu, radius));
  fly(rg, 'ann', 'a');
  rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
  rg.u.timeRequest('ann', rg.u.tickOf(clockOf(rg, 'ann')), { kind: 'setRate', warpIndex: 0 });
  rg.effects();
  return rg;
}

function reportSelf(rg: Rig, vesselId: string, over: Parameters<typeof at>[3] = {}): boolean {
  const island = rg.u.islandOf(vesselId)!;
  const rec = rg.u.vessel(vesselId)!;
  const tick = rg.u.tickOf(rg.u.clocks.get(island.clockId)!);
  const s = coast(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, tick);
  return rg.u.report(island.id, island.epoch, tick, [at(vesselId, rg.earth, s, over)]);
}

describe('U6: rate', () => {
  it('a private clock runs at what its host asks, at once, up to what the situation allows', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const answer = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(10000) });
    expect(answer).toMatchObject({ ok: true, rate: 10000 });
    expect(clock.rate).toBe(10000);
    const t0 = rg.u.tickOf(clock);
    rg.wait(2);
    expect(scheduleTick(clock, rg.time.upMs()) - t0).toBeGreaterThanOrEqual(10000 * 2 * TPS - 10000 * 0.6 * TPS);
  });

  it('is 1-4x while anything on the clock is integrated (U15: burns run on the vessel\'s own clock at 1-4x)', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    rg.wait(1);
    reportSelf(rg, 'a', { integrated: true, replan: true });
    const answer = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1000) });
    expect(answer.ok).toBe(true);
    expect(answer.rate).toBe(rg.u.rules.time.physicsWarpMax);
    expect(clock.limitedBy?.kind).toBe('physics');
    expect(rg.u.vessel('a')!.status).toBe('attended');
    // The ceiling is a rules field.
    const rg2 = await solo(30_000_000, rulesWith({ time: { physicsWarpMax: 2 } }));
    rg2.wait(1);
    reportSelf(rg2, 'a', { integrated: true, replan: true });
    expect(rg2.u.timeRequest('ann', rg2.u.tickOf(clockOf(rg2, 'ann')), { kind: 'setRate', warpIndex: level(1000) }).rate).toBe(2);
  });

  it('follows the altitude ladder on rails and is 1x inside a launch range', async () => {
    const rg = await solo(6_371_000 + 250_000);
    const clock = clockOf(rg, 'ann');
    const answer = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1e7) });
    expect(answer.ok).toBe(true);
    expect(clock.rate).toBeLessThan(1e7);
    expect(clock.rate).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
    expect(clock.limitedBy?.kind).toBe('altitude');
    // Inside a launch range: within 150 km of a site and below 100 km.
    const site = Object.values(rg.defs.sites).find((s) => s.bodyId === rg.earth)!;
    const lat = (site.location.latDeg * Math.PI) / 180;
    const lon = (site.location.lonDeg * Math.PI) / 180;
    const rg2 = await rig();
    rg2.u.addPassive({ id: 'p', kind: 'ship', crafts: [{ craftId: 'p', parent: null, ownerId: 'ann', vehicleId: 'meridian-lunar', name: 'p', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 }], tick: rg2.u.liveTick(), bodyId: rg2.earth, landed: true, r: { x: lat, y: lon, z: 50 }, v: v3.zero(), radius: 5, massKg: 1e5 });
    fly(rg2, 'ann', 'p');
    const inside = rg2.u.timeRequest('ann', rg2.u.liveTick(), { kind: 'setRate', warpIndex: level(1000) });
    // (Review 3, finding 1; request -55, F1: A TIME REQUEST THAT CHANGES NOTHING MOVES NOBODY - inside the launch range the
    // warp key answers its limit, and she stays on the live clock: no private clock of 1x is forked for her any more.)
    expect(inside).toMatchObject({ ok: true, rate: 1, clockId: 'live', reason: 'Inside the launch range' });
    expect(clockOf(rg2, 'ann').rate).toBe(1);
  });

  it('stops at the horizon of a member and drops to the physics warp there', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_500_000);
    // An ellipse whose periapsis is inside the atmosphere.
    ship(rg, 'a', 'ann', { r: s.r, v: v3.scale(s.v, 0.93) });
    fly(rg, 'ann', 'a');
    const answer = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(50) });
    expect(answer.ok).toBe(true);
    const clock = clockOf(rg, 'ann');
    expect(clock.rate).toBeGreaterThan(4);
    expect(clock.untilTick).not.toBeNull();
    const horizon = rg.u.chains.get('a')!.horizonTick!;
    expect(clock.untilTick!).toBeLessThanOrEqual(horizon);
    for (let i = 0; i < 8000 && clock.rate > 4; i++) rg.wait(0.05);
    // It stopped AT the horizon (the plan was re-made there), and goes on at the physics warp.
    expect(clock.tick0).toBe(horizon);
    expect(rg.u.tickOf(clock)).toBeLessThanOrEqual(horizon + 4 * TPS * 0.05);
    expect(clock.rate).toBeLessThanOrEqual(rg.u.rules.time.physicsWarpMax);
    // Out of rails warp the vessel is in an island before any control input is accepted (6.1).
    expect(rg.u.vessel('a')!.status).toBe('attended');
    expect(rg.u.islandOf('a')).not.toBeNull();
  });

  it('steps down before the selected target\'s closest approach: 50x from 60 s, 1x from 10 s before it', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    const live = rg.u.liveTick();
    const meetTick = live + 2 * 3600 * TPS;
    // The target passes 300 m from the pilot's coast two hours from now, nearly co-moving (inside the join distance).
    const meet = coast(rg, s, live, meetTick);
    const targetAtMeet = beside(meet, v3.scale(v3.normalize(meet.r), 300), v3.scale(v3.normalize(meet.v), 0.5));
    const targetNow = coast(rg, targetAtMeet, meetTick, live);
    ship(rg, 'target', 'tom', targetNow, live, {}, 2);
    ship(rg, 'a', 'ann', s, live, {}, 2);
    fly(rg, 'ann', 'a');
    rg.u.setTarget('ann', 'target');
    rg.u.timeRequest('ann', live, { kind: 'setRate', warpIndex: level(1000) });
    const clock = clockOf(rg, 'ann');
    expect(clock.rate).toBe(1000);
    const rates = new Map<number, number>();
    for (let i = 0; i < 600 && rg.u.tickOf(clock) < meetTick - 5 * TPS; i++) {
      rg.wait(0.25);
      const before = meetTick - rg.u.tickOf(clock);
      if (before < 55 * TPS && before > 15 * TPS) rates.set(50, Math.max(rates.get(50) ?? 0, clock.rate));
      if (before < 9 * TPS) rates.set(1, Math.max(rates.get(1) ?? 0, clock.rate));
    }
    // U6.approach: the clock was SEEN inside both bands (without the step-down it is past the approach before a look falls in either).
    expect([...rates.keys()].sort((a, b) => a - b)).toEqual([1, 50]);
    expect(rates.get(50)).toBeLessThanOrEqual(50);
    expect(rates.get(1)).toBe(1);
  });

  it('steps down for the first of a row of passes that is inside the join distance, not only for the closest', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 8_000_000);
    const live = rg.u.liveTick();
    const period = 2 * Math.PI * Math.sqrt(8_000_000 ** 3 / rg.mu);
    // The target's path crosses the pilot's twice a revolution at 20 m/s, and from one crossing to the next it is 90 m nearer.
    const closestTick = live + Math.round(12.5 * period * TPS);
    const meet = coast(rg, s, live, closestTick);
    const speed = v3.len(meet.v) + 180 / (3 * period);
    const across = v3.scale(v3.normalize(v3.cross(meet.r, meet.v)), 20);
    const v = v3.add(across, v3.scale(v3.normalize(meet.v), Math.sqrt(speed ** 2 - 20 ** 2)));
    const target = coast(rg, { r: meet.r, v }, closestTick, live);
    const apart = (tick: number): number => v3.dist(coast(rg, s, live, tick).r, coast(rg, target, live, tick).r);
    const passes = Array.from({ length: 25 }, (_, i) => closestTick - Math.round(((24 - i) / 2) * period * TPS));
    const first = passes.find((tick) => apart(tick) < 1000)!;
    expect(passes.indexOf(first)).toBeGreaterThan(5);
    expect(apart(first)).toBeGreaterThan(900);
    ship(rg, 'target', 'tom', target, live, {}, 2);
    ship(rg, 'a', 'ann', s, live, {}, 2);
    fly(rg, 'ann', 'a');
    rg.u.setTarget('ann', 'target');
    rg.u.timeRequest('ann', live, { kind: 'setRate', warpIndex: level(1000) });
    const clock = clockOf(rg, 'ann');
    for (let i = 0; i < 4000 && rg.u.tickOf(clock) < first - 5 * TPS; i++) rg.wait(0.25);
    expect(rg.u.tickOf(clock)).toBeLessThan(first);
    expect(clock.rate).toBe(1);
  });

  it('a shared clock changes above 1x by a proposal with a ready-check; one open per clock; one new per account per 30 s', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    ship(rg, 'b', 'bob', circular(rg.mu, 31_000_000, 1.2, 2));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const link = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(1);
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id });
    const clock = clockOf(rg, 'ann');
    expect(clock.kind).toBe('shared');
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    expect(clock.rate).toBe(1);
    rg.effects();
    // Ann proposes 1000x: not applied until Bob accepts.
    const proposal = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1000) });
    expect(proposal.proposalId).toBeDefined();
    expect(clock.rate).toBe(1);
    expect(clock.proposals).toHaveLength(1);
    expect(clock.proposals[0]!.expiresUpMs).toBe(rg.time.upMs() + rg.u.rules.time.readyCheckTime * 1000);
    expect(pick(rg.effects(), 'prompt')).toEqual([{ kind: 'prompt', accountId: 'bob', proposalId: proposal.proposalId, clockId: clock.id }]);
    // A second proposal on the clock is refused while one is open.
    expect(rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100) })).toMatchObject({ ok: false, reason: 'One of you has asked already: that question has to be answered first' });
    // Bob declines: nothing changes. Ann may not propose again inside 30 s.
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'reply', proposalId: proposal.proposalId!, accept: false });
    expect(clock.rate).toBe(1);
    expect(clock.proposals).toHaveLength(0);
    expect(rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1000) })).toMatchObject({ ok: false, reason: expect.stringMatching(/^You asked a moment ago: you can ask again in \d+ s$/) });
    rg.wait(rg.u.rules.time.proposalInterval);
    const again = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1000) });
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'reply', proposalId: again.proposalId!, accept: true });
    expect(clock.rate).toBe(1000);
  });

  it('follow accepts automatically; an idle or disconnected bound member does not block; a ready-check that nobody answers lapses', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    ship(rg, 'b', 'bob', circular(rg.mu, 31_000_000, 1.2, 2));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const link = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(1);
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id });
    const clock = clockOf(rg, 'ann');
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    // Bob is at the keyboard and does not answer: the proposal lapses after the ready-check.
    rg.wait(11);
    rg.u.noteInput('bob', rg.u.tickOf(clock));
    const p1 = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100) });
    expect(p1.proposalId).toBeDefined();
    rg.wait(rg.u.rules.time.readyCheckTime + 0.1);
    expect(clock.rate).toBe(1);
    expect(clock.proposals).toHaveLength(0);
    // Bob follows Ann: her next proposal is accepted at once.
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'follow', accountId: 'ann' });
    rg.wait(rg.u.rules.time.proposalInterval);
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100) });
    expect(clock.rate).toBe(100);
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'follow', accountId: null });
    // Bob gives no input for 120 s with a coasting vessel: he does not block.
    rg.wait(rg.u.rules.time.idleTime + 1);
    expect(rg.u.isIdle('bob')).toBe(true);
    rg.u.noteInput('ann', rg.u.tickOf(clock));
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100) });
    expect(clock.rate).toBe(100);
    // He has not accepted; the link is his word, and his craft does not hold her clock back.
    expect(clock.acceptedBy.has('bob')).toBe(false);
    expect(clock.limitedBy?.kind).not.toBe('carryLimit');
  });
});

describe('U7: stopping warp', () => {
  it('above the physics warp the committed head trails the schedule by the stop window, and a stop lands at max(stamp, head)', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(10000) });
    rg.wait(3);
    const up = rg.time.upMs();
    const schedule = scheduleTick(clock, up);
    const head = rg.u.tickOf(clock);
    expect(schedule - head).toBe(10000 * TPS * rg.u.rules.time.stopWindow);
    // The pilot pressed stop 200 ms ago, at the tick they saw then: the clock stops THERE, not where it ran on to.
    const seen = scheduleTick(clock, up - 200);
    const answer = rg.u.timeRequest('ann', seen, { kind: 'setRate', warpIndex: 0 });
    expect(answer).toMatchObject({ ok: true, rate: 1 });
    expect(clock.tick0).toBe(seen);
    expect(rg.u.tickOf(clock)).toBe(seen);
    // A stamp older than the committed head lands on the head; one ahead of the clock is dropped.
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(10000) });
    rg.wait(3);
    const head2 = rg.u.tickOf(clock);
    rg.u.timeRequest('ann', head2 - 5_000_000, { kind: 'setRate', warpIndex: 0 });
    expect(clock.tick0).toBe(head2);
    rg.wait(11);
    const far = scheduleTick(clock, rg.time.upMs()) + 10 * TPS;
    expect(rg.u.timeRequest('ann', far, { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: false, reason: 'The request is stamped ahead of the clock' });
  });

  it('when the rate comes to 4x or below the vessel is handed to an island before any control input is accepted', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1000) });
    expect(rg.u.vessel('a')!.status).toBe('cruising');
    expect(rg.u.vessel('a')!.holder).toEqual({ kind: 'directory' });
    expect(rg.u.islandOf('a')).toBeNull();
    rg.wait(2);
    rg.effects();
    const stamp = rg.u.tickOf(clock);
    rg.u.timeRequest('ann', stamp, { kind: 'setRate', warpIndex: 3 });
    const fx = rg.effects();
    const rec = rg.u.vessel('a')!;
    expect(rec.status).toBe('attended');
    expect(rec.holder.kind).toBe('island');
    expect(rec.headTick).toBe(stamp);
    expect(rg.u.islandOf('a')!.tick).toBe(stamp);
    // The island exists (and the hand-over is told) before the clock change that the HUD shows.
    const order = fx.map((e) => e.kind);
    expect(order.indexOf('islandOpen')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('islandOpen')).toBeLessThan(order.lastIndexOf('clock'));
    expect(pick(fx, 'handover').at(-1)).toMatchObject({ vesselId: 'a', to: { kind: 'island' }, tick: stamp });
  });
});

describe('U8: jump, hold, meet', () => {
  it('a coasting vessel jumps to any later tick: its head is there, on its coast; a vessel that is not coasting does not jump', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const from = rg.u.tickOf(clock);
    const to = from + 3 * DAY;
    const before = coast(rg, { r: { x: rg.u.vessel('a')!.x, y: rg.u.vessel('a')!.y, z: rg.u.vessel('a')!.z }, v: { x: rg.u.vessel('a')!.vx, y: rg.u.vessel('a')!.vy, z: rg.u.vessel('a')!.vz } }, rg.u.vessel('a')!.headTick, to);
    expect(rg.u.timeRequest('ann', from, { kind: 'jumpToTick', tick: to })).toMatchObject({ ok: true });
    expect(rg.u.tickOf(clock)).toBe(to);
    const rec = rg.u.vessel('a')!;
    expect(rec.headTick).toBe(to);
    expect(v3.dist({ x: rec.x, y: rec.y, z: rec.z }, before.r)).toBeLessThan(1e-3);
    expect(clock.rate).toBe(1);
    // Under thrust (its island reports it integrated) it is not quiescent: no jump, and the head stays.
    rg.wait(1);
    expect(reportSelf(rg, 'a', { integrated: true, replan: true })).toBe(true);
    const burning = rg.u.tickOf(clock);
    expect(rg.u.timeRequest('ann', burning, { kind: 'jumpToTick', tick: burning + DAY })).toMatchObject({ ok: false, reason: 'Only a coasting vessel can jump' });
    expect(rg.u.vessel('a')!.headTick).toBe(burning);
  });

  it('is refused when the interval contains its horizon, or passes the lead cap, each with the tick that is allowed', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_500_000);
    ship(rg, 'a', 'ann', { r: s.r, v: v3.scale(s.v, 0.93) });
    fly(rg, 'ann', 'a');
    const live = rg.u.liveTick();
    const refused = rg.u.timeRequest('ann', live, { kind: 'jumpToTick', tick: live + DAY });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/atmosphere or the ground/);
    const horizon = rg.u.chains.get('a')!.horizonTick!;
    expect(refused.alternativeTick).toBe(horizon - rg.u.rules.time.jumpAlternativeLead * TPS);
    const rg2 = await solo();
    const t = rg2.u.tickOf(clockOf(rg2, 'ann'));
    const cap = rg2.u.liveTick() + rg2.u.rules.time.leadCap * TPS;
    expect(rg2.u.timeRequest('ann', t, { kind: 'jumpToTick', tick: cap + 1000 })).toMatchObject({ ok: false, reason: 'Past the lead cap', alternativeTick: cap });
  });

  it('is refused for a screened encounter on the way, with the latest clean tick 10 s before it; the chained jump passes it at 1x', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const rec = rg.u.vessel('a')!;
    const now = rg.u.tickOf(clock);
    const s = { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
    const encounter = now + 5 * 3600 * TPS;
    debris(rg, 'crosser', crossing(rg, coast(rg, s, rec.headTick, now), now, encounter, 6), now, 'ann');
    const refused = rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: now + DAY });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/encounter with .*crosser/);
    // The latest clean tick: 10 s before the first tick at which an arrival would be too close (30 s before the pass).
    expect(Math.abs(refused.alternativeTick! - (encounter - (rg.u.rules.time.jumpArrivalLookahead + rg.u.rules.time.jumpAlternativeLead) * TPS))).toBeLessThanOrEqual(2);
    // The planner chains "jump, pass at 1x, jump".
    const legs = planChainedJump(rg.u, rec, ['ann'], now, now + DAY)!;
    expect(legs.map((l) => l.kind)).toEqual(['jump', 'pass', 'jump']);
    expect(legs[0]!.toTick).toBe(refused.alternativeTick);
    expect(legs[1]!.toTick).toBeGreaterThan(encounter);
    expect(legs[2]!.toTick).toBe(now + DAY);
    // The first leg is a jump the directory accepts.
    expect(rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: legs[0]!.toTick }).ok).toBe(true);
  });

  it('is refused when the arrival would pass something inside Ra + Rb + 50 m within 30 s', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const rec = rg.u.vessel('a')!;
    const now = rg.u.tickOf(clock);
    const s = { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
    const pass = now + 3600 * TPS;
    // It passes 40 m away: no encounter (the margin is 10 m), but too close to arrive beside.
    debris(rg, 'near', crossing(rg, coast(rg, s, rec.headTick, now), now, pass, 40), now, 'ann');
    const arrive = pass - 12 * TPS;
    const refused = rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: arrive });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/too closely/);
    expect(refused.alternativeTick!).toBeLessThanOrEqual(pass - (rg.u.rules.time.jumpArrivalLookahead + rg.u.rules.time.jumpAlternativeLead) * TPS + 2);
    // Past it there is nothing in the way.
    expect(rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: pass + 3600 * TPS }).ok).toBe(true);
  });

  // THE ISLAND FUZZER'S SEEDS 2321 AND 2430 (found by the gate's third thousand at builder F6's stop: "s4 is solid
  // for clock c7 and 4.6 m from s3, which was there: 37527.6 s inside it, past the 30 s of U5"). A pilot whose
  // island had CLAIMED a parked ship that stood inside his (a U5 pair open) jumped his clock ahead. The claimed
  // ship is no passive vessel, so the jump's screening did not look at it; it does not jump with the clock
  // either (nobody is aboard): it was left where it was, the pilot landed inside it again, and the 30 s of U5
  // began anew, as often as he jumped.
  // (And, found by seeds 184 and 1001 once the commit order made a ship that was parked inside a pilot's the later
  // arrival: the same with a ship the island has only RESERVED. `jumpRefusal` screens no reserved vessel; the jump
  // releases the reservation, and the clock lands inside the ship it had been holding.)
  it('a jump of a clock is screened against what it LEAVES BEHIND, a ship its island has claimed (nobody aboard) and a ship its island has only reserved: 6 m from the jumper: "an encounter lies on the way"; 40 m: no encounter, but the arrival beside it is too close; 800 m: the jump is made, and the ship stays behind, passive at the tick the clock left, reserved by nobody', async () => {
    for (const [gap, refusal, committed] of [[6, /An encounter with bob's b lies on the way/, true], [40, /The arrival would pass bob's b too closely/, true], [800, null, true], [6, /An encounter with bob's b lies on the way/, false], [40, /The arrival would pass bob's b too closely/, false], [800, null, false]] as const) {
      const rg = await solo(undefined, LENT);
      expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) }).ok).toBe(true);
      const clock = clockOf(rg, 'ann');
      expect(clock).toMatchObject({ kind: 'private', host: 'ann' });
      rg.wait(1);
      expect(reportSelf(rg, 'a')).toBe(true);
      const island = rg.u.islandOf('a')!;
      const rec = rg.u.vessel('a')!;
      // Bob's parked ship, `gap` m from hers; her island admits it, reserves it and commits it (a first touch): it
      // is a vessel of her clock from here, with nobody aboard.
      ship(rg, 'b', 'bob', beside({ r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, { x: gap, y: 0, z: 0 }), island.tick);
      expect(rg.u.admit(island.id, 'b').ok, `admit at ${gap} m`).toBe(true);
      expect(rg.u.reserve(island.id, island.epoch, 'b').ok).toBe(true);
      if (committed) expect(rg.u.commit(island.id, island.epoch, 'b').ok).toBe(true);
      const held = committed ? { status: 'unattended', clockId: clock.id, islandId: island.id } : { status: 'passive', islandId: null, reservation: expect.objectContaining({ islandId: island.id, clockId: clock.id, committed: false }) };
      expect(rg.u.vessel('b')).toMatchObject(held);
      const now = rg.u.tickOf(clock);
      const answer = rg.u.timeRequest('ann', now, { kind: 'jumpToTick', tick: now + 60 * TPS });
      const what = `the jump beside b at ${gap} m, ${committed ? 'claimed' : 'reserved'}`;
      if (refusal) {
        expect(answer.ok, what).toBe(false);
        expect(answer.reason, what).toMatch(refusal);
        expect(rg.u.vessel('b'), what).toMatchObject(held);
        expect(rg.u.tickOf(clock)).toBeLessThan(now + 30 * TPS);
      } else {
        expect(answer.ok, what).toBe(true);
        expect(rg.u.tickOf(clock)).toBeGreaterThanOrEqual(now + 60 * TPS);
        // It did not jump with the clock: it is passive where the clock left it, and nobody's reservation holds it.
        expect(rg.u.vessel('b'), what).toMatchObject({ status: 'passive', islandId: null, reservation: null });
        expect(rg.u.vessel('b')!.headTick).toBeLessThanOrEqual(now);
      }
    }
  });

  it('a jump onto another pilot\'s clock is refused inside the join distance of an attended vessel whose pilot is not linked', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'h', 'host', s);
    ship(rg, 'g', 'guest', beside(s, { x: 400, y: 0, z: 0 }));
    fly(rg, 'host', 'h');
    fly(rg, 'guest', 'g');
    rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(2);
    const host = clockOf(rg, 'host');
    const refused = rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'jumpToClock', clockId: host.id });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/right beside HOST's /);
    // Linked, the same jump is accepted.
    const link = rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'link', accountId: 'host' });
    rg.u.timeRequest('host', rg.u.tickOf(host), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    expect(rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'jumpToClock', clockId: host.id }).ok).toBe(true);
    expect(host.members.get('guest')!.bound).toBe(true);
  });

  // FOUND BY THE SECOND LANE OF THE FUZZER (seed 200: an island "on the live clock" seven hours ahead of it). A
  // pilot who jumped onto another clock took the TICK of the island she left with her: the directory held that
  // island, and with it the vessels she left in it (another pilot's craft, a ship she had touched), at the tick
  // she jumped to, on a clock that was nowhere near it; their heads followed at the island's next report.
  it('a pilot who jumps onto another clock goes alone: the island she leaves stays at its tick on its clock, and the vessels in it are not moved', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'b', 'bob', beside(s, { x: 400, y: 0, z: 0 }));
    ship(rg, 'k', 'kim', circular(rg.mu, 36_000_000, 1.1, 2));
    const ann = fly(rg, 'ann', 'a');
    const bob = fly(rg, 'bob', 'b');
    fly(rg, 'kim', 'k');
    // Kim goes a day ahead on a clock of her own; ann and bob are one island on the live clock.
    expect(rg.u.timeRequest('kim', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + DAY }).ok).toBe(true);
    const live = rg.u.liveTick();
    expect(rg.u.decideMerge(ann.islandId!, bob.islandId!, live)).toBe(true);
    const island = rg.u.completeMerge(ann.islandId!, bob.islandId!)!;
    expect([...island.vessels].sort()).toEqual(['a', 'b']);
    const before = { tick: island.tick, head: rg.u.vessel('b')!.headTick };
    // Ann jumps onto kim's clock.
    const kimClock = clockOf(rg, 'kim');
    expect(rg.u.timeRequest('ann', live, { kind: 'jumpToClock', clockId: kimClock.id })).toMatchObject({ ok: true, clockId: kimClock.id });
    expect(rg.u.vessel('a')!.headTick).toBe(rg.u.tickOf(kimClock));
    expect(rg.u.vessel('a')!.islandId).not.toBe(island.id);
    // The island she left is where it was, on the live clock, with bob in it at his head: it reports the live tick as before.
    expect([...island.vessels]).toEqual(['b']);
    expect(island.clockId).toBe('live');
    expect(island.tick).toBe(before.tick);
    expect(rg.u.vessel('b')!.headTick).toBe(before.head);
    expect(coastIsland(rg, island.id, 5)).toBe(rg.u.liveTick());
    expect(rg.u.vessel('b')!.headTick).toBe(rg.u.liveTick());
    expect(rg.u.vessel('b')!.headTick).toBeLessThan(live + 10 * TPS);
  });

  it('HOLD is rate 0: the pilot stays seated while the vessel is, for every purpose, passive', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const stamp = rg.u.tickOf(clock);
    expect(rg.u.timeRequest('ann', stamp, { kind: 'hold', on: true })).toMatchObject({ ok: true, rate: 0 });
    const rec = rg.u.vessel('a')!;
    expect(rec.status).toBe('passive');
    expect(rec.holder).toEqual({ kind: 'directory' });
    expect(rec.headTick).toBe(stamp);
    expect(rg.u.pilots.get('ann')!.vesselId).toBe('a');
    expect(rg.u.pilots.get('ann')!.holding).toBe(true);
    rg.wait(50);
    expect(rg.u.tickOf(clockOf(rg, 'ann'))).toBe(stamp);
    // Passive for every purpose of the clock - BUT NOT ANOTHER's TO TAKE (review 3, finding 7; request -55, F7: A PILOT AT
    // HOLD HAS NOT LEFT HER SHIP): another island admits it as a copy, and its reservation is refused while she holds.
    ship(rg, 'b', 'bob', beside({ r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, { x: 500, y: 0, z: 0 }), stamp);
    rg.u.connect('bob');
    expect(rg.u.attach('bob', 'b', clock.id).ok).toBe(true);
    const island = rg.u.islandOf('b')!;
    expect(rg.u.admit(island.id, 'a').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'a')).toEqual({ ok: false, reason: 'Its pilot is aboard, at hold' });
    // Leaving hold seats the pilot by U8b: in her vessel, on a clock, attended.
    const back = rg.u.timeRequest('ann', stamp, { kind: 'hold', on: false });
    expect(back.ok).toBe(true);
    expect(rg.u.pilots.get('ann')!.clockId).not.toBeNull();
    expect(rg.u.pilots.get('ann')!.holding).toBe(false);
    expect(rg.u.vessel('a')!.status).toBe('attended');
  });

  it('MEET fixes a tick not earlier than either pilot; each warps there privately and they link on arrival', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    ship(rg, 'b', 'bob', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const live = rg.u.liveTick();
    expect(rg.u.timeRequest('ann', live, { kind: 'meet', accountId: 'bob', atTick: live - 5 })).toMatchObject({ ok: false, alternativeTick: live });
    const meetTick = live + 2 * DAY;
    const ask = rg.u.timeRequest('ann', live, { kind: 'meet', accountId: 'bob', atTick: meetTick });
    expect(rg.u.timeRequest('bob', live, { kind: 'reply', proposalId: ask.proposalId!, accept: true }).ok).toBe(true);
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'warpTo', tick: meetTick }).ok).toBe(true);
    for (let i = 0; i < 60 && rg.u.tickOf(clockOf(rg, 'ann')) < meetTick; i++) rg.wait(1);
    expect(rg.u.tickOf(clockOf(rg, 'ann'))).toBe(meetTick);
    // Ann waits there: her clock does not run past the meeting.
    rg.wait(30);
    expect(rg.u.tickOf(clockOf(rg, 'ann'))).toBe(meetTick);
    expect(rg.u.account('ann').links.has('bob')).toBe(false);
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'warpTo', tick: meetTick });
    for (let i = 0; i < 60 && rg.u.tickOf(clockOf(rg, 'bob')) < meetTick; i++) rg.wait(1);
    expect(rg.u.account('ann').links.has('bob')).toBe(true);
    expect(rg.u.account('bob').links.has('ann')).toBe(true);
    expect(clockOf(rg, 'ann')).toBe(clockOf(rg, 'bob'));
    expect(clockOf(rg, 'ann').kind).toBe('shared');
  });
});

describe('U8b: where a pilot resumes', () => {
  it('(ii) on the clock asked for when the vessel is already solid to it; (iii) else on the live clock when the way is clean; (iv) else at the head on a private clock', async () => {
    const rg = await rig();
    const live = rg.u.liveTick();
    ship(rg, 'h', 'host', circular(rg.mu, 30_000_000));
    fly(rg, 'host', 'h');
    rg.u.timeRequest('host', live, { kind: 'jumpToTick', tick: live + DAY });
    const host = clockOf(rg, 'host');
    // (ii): a parked ship whose head is behind the host's clock is solid to it: its owner may resume there, as a guest.
    ship(rg, 'p', 'pat', circular(rg.mu, 34_000_000, 0.2, 1), live);
    rg.u.connect('pat');
    const asked = rg.u.attach('pat', 'p', host.id);
    expect(asked).toMatchObject({ ok: true, clockId: host.id });
    expect(host.members.get('pat')!.bound).toBe(false);
    expect(rg.u.vessel('p')!.headTick).toBe(rg.u.tickOf(host));
    // (iii): no clock asked for, head behind the live clock, nothing on the way: the live clock.
    ship(rg, 'q', 'quin', circular(rg.mu, 36_000_000, 0.4, 3), live - 5 * DAY);
    rg.u.connect('quin');
    expect(rg.u.attach('quin', 'q')).toMatchObject({ ok: true, clockId: 'live' });
    expect(rg.u.vessel('q')!.headTick).toBe(rg.u.liveTick());
    // (iv): a head ahead of the live clock: at the head, on a new private clock.
    ship(rg, 'r', 'ria', circular(rg.mu, 38_000_000, 0.6, 5), live + 10 * DAY);
    rg.u.connect('ria');
    const own = rg.u.attach('ria', 'r');
    expect(own.ok).toBe(true);
    const clock = clockOf(rg, 'ria');
    expect(clock.kind).toBe('private');
    expect(rg.u.tickOf(clock)).toBe(live + 10 * DAY);
    // (ii) is refused for a clock that is behind the head: the pilot is seated by the later rules instead.
    ship(rg, 's', 'sue', circular(rg.mu, 39_000_000, 0.7, 5), live + 20 * DAY);
    rg.u.connect('sue');
    const refused = rg.u.attach('sue', 's', host.id);
    expect(refused.ok && refused.clockId).not.toBe(host.id);
    // Only the account's own craft with a command part.
    expect(rg.u.attach('sue', 'r')).toMatchObject({ ok: false });
  });

  it('(iii) is not taken when the interval to the live clock contains a horizon: the pilot resumes at the head', async () => {
    const rg = await rig();
    const live = rg.u.liveTick();
    const s = circular(rg.mu, 7_500_000);
    ship(rg, 'f', 'fay', { r: s.r, v: v3.scale(s.v, 0.93) }, live - DAY);
    rg.u.connect('fay');
    const seat = rg.u.attach('fay', 'f');
    expect(seat.ok).toBe(true);
    expect(clockOf(rg, 'fay').kind).toBe('private');
    expect(rg.u.tickOf(clockOf(rg, 'fay'))).toBe(live - DAY);
  });
});

describe('U9: advance for a visitor', () => {
  async function visitorAhead(): Promise<Rig> {
    const rg = await rig(LENT);
    ship(rg, 'st', 'sam', circular(rg.mu, 30_000_000));
    ship(rg, 'v', 'vic', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'sam', 'st');
    fly(rg, 'vic', 'v');
    rg.u.timeRequest('sam', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.u.timeRequest('sam', rg.u.tickOf(clockOf(rg, 'sam')), { kind: 'setRate', warpIndex: 0 });
    rg.u.timeRequest('vic', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 2 * DAY });
    rg.effects();
    return rg;
  }

  it('is granted when the group is coasting, the way is clean, the target is inside its carry limit and its pilot accepts; the visitor joins as a guest', async () => {
    const rg = await visitorAhead();
    const group = clockOf(rg, 'sam');
    const visitorTick = rg.u.tickOf(clockOf(rg, 'vic'));
    const ask = rg.u.timeRequest('vic', visitorTick, { kind: 'askAdvance', vesselId: 'st' });
    expect(ask.proposalId).toBeDefined();
    expect(group.proposals[0]).toMatchObject({ kind: 'advance', fromAccountId: 'vic', toTick: visitorTick });
    expect(pick(rg.effects(), 'prompt')).toContainEqual({ kind: 'prompt', accountId: 'sam', proposalId: ask.proposalId, clockId: group.id });
    expect(rg.u.tickOf(group)).toBeLessThan(visitorTick);
    rg.u.timeRequest('sam', rg.u.tickOf(group), { kind: 'reply', proposalId: ask.proposalId!, accept: true });
    expect(rg.u.tickOf(group)).toBe(rg.u.tickOf(clockOf(rg, 'vic')));
    expect(clockOf(rg, 'vic')).toBe(group);
    expect(group.members.get('vic')!.bound).toBe(false);
    expect(rg.u.vessel('st')!.headTick).toBeGreaterThanOrEqual(visitorTick);
  });

  it('while a request is open the group accepts no further visitors; after a refusal the same account waits 5 minutes', async () => {
    const rg = await visitorAhead();
    const group = clockOf(rg, 'sam');
    ship(rg, 'w', 'wes', circular(rg.mu, 35_000_000, 0.3, 4));
    fly(rg, 'wes', 'w');
    rg.u.timeRequest('wes', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 3 * DAY });
    const ask = rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' });
    expect(rg.u.timeRequest('wes', rg.u.tickOf(clockOf(rg, 'wes')), { kind: 'askAdvance', vesselId: 'st' })).toMatchObject({ ok: false, reason: 'That group is answering another request' });
    expect(rg.u.timeRequest('wes', rg.u.tickOf(clockOf(rg, 'wes')), { kind: 'jumpToClock', clockId: group.id }).ok).toBe(false);
    rg.u.timeRequest('sam', rg.u.tickOf(group), { kind: 'reply', proposalId: ask.proposalId!, accept: false });
    expect(clockOf(rg, 'vic')).not.toBe(group);
    expect(rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' })).toMatchObject({ ok: false, reason: 'That group refused a moment ago: ask again later' });
    rg.wait(rg.u.rules.time.advanceRetryInterval);
    expect(rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' }).ok).toBe(true);
  });

  it('an idle occupied group is not advanced past its carry limit: refused with the tick the limit allows; its owner at the keys may accept it', async () => {
    const rg = await rig(LENT);
    ship(rg, 'st', 'sam', circular(rg.mu, 30_000_000));
    ship(rg, 'v', 'vic', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'sam', 'st');
    fly(rg, 'vic', 'v');
    rg.u.timeRequest('sam', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.u.timeRequest('sam', rg.u.tickOf(clockOf(rg, 'sam')), { kind: 'setRate', warpIndex: 0 });
    // The visitor goes 40 days ahead; the station's owner allows 30 (the default advance limit).
    const ahead = rg.u.liveTick() + 40 * DAY;
    expect(rg.u.timeRequest('vic', rg.u.liveTick(), { kind: 'jumpToTick', tick: ahead }).ok).toBe(true);
    expect(rg.u.rules.time.advanceLimitDefault).toBeLessThan(40 * 86400);
    // The owner has given no input for idleTime and its vessel coasts: idle. Idleness is no acceptance past the limit.
    rg.wait(rg.u.rules.time.idleTime + 1);
    expect(rg.u.isIdle('sam')).toBe(true);
    const group = clockOf(rg, 'sam');
    const limit = rg.u.liveTick() + rg.u.rules.time.advanceLimitDefault * TPS;
    const refused = rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' });
    expect(refused).toMatchObject({ ok: false, reason: 'Past the carry limit of that group: its owners have not agreed', alternativeTick: limit });
    expect(group.proposals).toHaveLength(0);
    expect(rg.u.tickOf(group)).toBeLessThan(limit);
    expect(rg.u.vessel('st')!.headTick).toBeLessThan(limit);
    // At the keys again, the owner can be asked: the request becomes a prompt for it (after the retry interval).
    rg.wait(rg.u.rules.time.advanceRetryInterval);
    rg.u.noteInput('sam', rg.u.tickOf(group));
    expect(rg.u.isIdle('sam')).toBe(false);
    const asked = rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' });
    expect(asked.ok).toBe(true);
    expect(group.proposals[0]).toMatchObject({ kind: 'advance', fromAccountId: 'vic' });
  });

  it('is refused when a vessel of the group is not coasting', async () => {
    const rg = await visitorAhead();
    const island = rg.u.islandOf('st')!;
    const rec = rg.u.vessel('st')!;
    rg.u.report(island.id, island.epoch, island.tick, [at('st', rg.earth, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, { integrated: true })]);
    expect(rg.u.timeRequest('vic', rg.u.tickOf(clockOf(rg, 'vic')), { kind: 'askAdvance', vesselId: 'st' })).toMatchObject({ ok: false, reason: 'st is not coasting' });
  });
});

describe('U10: nothing tunnels through warp', () => {
  it('before a rate above 4x the whole interval is screened: the clock is at 1x from 10 s before an encounter', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const rec = rg.u.vessel('a')!;
    const now = rg.u.tickOf(clock);
    const s = { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } };
    const encounter = now + 3 * 3600 * TPS;
    debris(rg, 'crosser', crossing(rg, coast(rg, s, rec.headTick, now), now, encounter, 5), now, 'ann');
    rg.u.timeRequest('ann', now, { kind: 'setRate', warpIndex: level(1000) });
    expect(clock.rate).toBe(1000);
    const stop = encounter - rg.u.rules.time.encounterLeadTime * TPS;
    expect(Math.abs(clock.untilTick! - stop)).toBeLessThanOrEqual(2);
    expect(clock.limitedBy).toMatchObject({ kind: 'encounter', vesselIds: ['a', 'crosser'] });
    for (let i = 0; i < 30; i++) rg.wait(1);
    expect(Math.abs(rg.u.tickOf(clock) - (stop + (30 - 10.8) * TPS))).toBeLessThan(3 * TPS);
    expect(clock.rate).toBe(1);
    expect(rg.u.vessel('a')!.status).toBe('attended');
    // A miss of 30 m is not an encounter: the margin is 10 m over the two radii (5 m and 2 m).
    const rg2 = await solo();
    const c2 = clockOf(rg2, 'ann');
    const r2 = rg2.u.vessel('a')!;
    const n2 = rg2.u.tickOf(c2);
    debris(rg2, 'wide', crossing(rg2, coast(rg2, { r: { x: r2.x, y: r2.y, z: r2.z }, v: { x: r2.vx, y: r2.vy, z: r2.vz } }, r2.headTick, n2), n2, n2 + 3 * 3600 * TPS, 30), n2);
    rg2.u.timeRequest('ann', n2, { kind: 'setRate', warpIndex: level(1000) });
    expect(c2.limitedBy?.kind).not.toBe('encounter');
  });

  // ADVERSARIAL CASE of 28.2: "linked pilots on crossing orbits at 100,000x stopped by screening".
  it('two linked pilots on crossing orbits who agree on 100,000x: the members of the clock are screened against each other and the clock is at 1x from 10 s before they meet, both still flying', async () => {
    const rg = await rig();
    const from = rg.u.liveTick();
    // High enough for the ladder to allow 100,000x. They meet three hours from now, 5 m apart, on planes 63 degrees apart: about 1.5 km/s of closing speed.
    const sa = circular(rg.mu, 200_000_000);
    const encounter = from + 3 * 3600 * TPS;
    ship(rg, 'a', 'ann', sa);
    ship(rg, 'b', 'bob', crossing(rg, sa, from, encounter, 5));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const link = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(1);
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id });
    const clock = clockOf(rg, 'ann');
    expect(clock.kind).toBe('shared');
    expect(clockOf(rg, 'bob')).toBe(clock);
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    expect(clock.rate).toBe(1);
    // Both agree on 100,000x: the three hours would pass in a tenth of a second.
    const proposal = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100_000) });
    rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'reply', proposalId: proposal.proposalId!, accept: true });
    expect(clock.rate).toBe(100_000);
    const stop = encounter - rg.u.rules.time.encounterLeadTime * TPS;
    expect(Math.abs(clock.untilTick! - stop)).toBeLessThanOrEqual(2);
    expect(clock.limitedBy).toMatchObject({ kind: 'encounter', vesselIds: ['a', 'b'] });
    for (let i = 0; i < 3; i++) rg.wait(1);
    // The clock ran to the stop and has been at 1x since: it is short of the encounter, and the two have not passed each other.
    expect(clock.rate).toBe(1);
    const now = rg.u.tickOf(clock);
    expect(now).toBeGreaterThan(stop);
    expect(now).toBeLessThan(stop + 3 * TPS);
    expect(now).toBeLessThan(encounter);
    expect(rg.u.vessel('a')!.status).toBe('attended');
    expect(rg.u.vessel('b')!.status).toBe('attended');
    expect(clockOf(rg, 'bob')).toBe(clock);
    const gap = v3.len(v3.sub(coast(rg, sa, from, now).r, coast(rg, crossing(rg, sa, from, encounter, 5), from, now).r));
    expect(gap).toBeGreaterThan(5_000);
  });

  it('a later commit is re-screened against a clearance already granted: untilTick is shortened, but never to a tick the client has displayed', async () => {
    const rg = await solo();
    const clock = clockOf(rg, 'ann');
    const rec = rg.u.vessel('a')!;
    const now = rg.u.tickOf(clock);
    const s = coast(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, now);
    rg.u.timeRequest('ann', now, { kind: 'setRate', warpIndex: level(100) });
    const cleared = clock.untilTick!;
    expect(clock.untilWhy).toBe('cleared');
    // Somebody goes passive on a crossing path inside the cleared interval, an hour ahead.
    const encounter = now + 3600 * TPS;
    expect(encounter).toBeLessThan(cleared);
    rg.effects();
    debris(rg, 'late', crossing(rg, s, now, encounter, 4), now, 'ann');
    expect(Math.abs(clock.untilTick! - (encounter - rg.u.rules.time.encounterLeadTime * TPS))).toBeLessThanOrEqual(2);
    expect(clock.limitedBy?.kind).toBe('encounter');
    expect(pick(rg.effects(), 'clock').some((e) => e.clockId === clock.id)).toBe(true);
    // The schedule itself was not re-anchored: nothing the client displayed moved.
    expect(clock.tick0).toBe(now);
    // One that appears 0.3 s of up-time ahead (30 s of ticks at 100x): the stop cannot be put before the
    // displayed tick (now + stop window + one round trip); the case is logged as inconsistency (a).
    const rg2 = await solo();
    const c2 = clockOf(rg2, 'ann');
    const r2 = rg2.u.vessel('a')!;
    const n2 = rg2.u.tickOf(c2);
    const s2 = coast(rg2, { r: { x: r2.x, y: r2.y, z: r2.z }, v: { x: r2.vx, y: r2.vy, z: r2.vz } }, r2.headTick, n2);
    rg2.u.timeRequest('ann', n2, { kind: 'setRate', warpIndex: level(100) });
    rg2.effects();
    const soon = n2 + 30 * TPS;
    debris(rg2, 'sudden', crossing(rg2, s2, n2, soon, 4), n2, 'ann');
    const displayed = scheduleTick(c2, rg2.time.upMs() + (rg2.u.rules.time.stopWindow + rg2.u.rules.time.roundTripAllowance) * 1000);
    expect(c2.untilTick).toBe(displayed);
    expect(displayed).toBeGreaterThan(soon);
    expect(pick(rg2.effects(), 'log').some((l) => l.what === 'inconsistency-a')).toBe(true);
  });
});

describe('U11: leaving a clock', () => {
  async function pair(offset: Vec3, dv: Vec3): Promise<Rig> {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'a', 'ann', s);
    ship(rg, 'b', 'bob', beside(s, offset, dv));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const ia = rg.u.islandOf('a')!;
    const ib = rg.u.islandOf('b')!;
    rg.u.decideMerge(ia.id, ib.id, ia.tick);
    rg.u.completeMerge(ia.id, ib.id);
    rg.effects();
    return rg;
  }

  it('a station-keeping neighbour at 100 m does not block a departure; the others see a notice for 10 s; it takes effect at the stamped tick', async () => {
    const rg = await pair({ x: 100, y: 0, z: 0 }, v3.zero());
    const stamp = rg.u.liveTick();
    const answer = rg.u.timeRequest('ann', stamp, { kind: 'setRate', warpIndex: 1 });
    expect(answer.ok).toBe(true);
    const clock = clockOf(rg, 'ann');
    expect(clock.kind).toBe('private');
    expect(clock.tick0).toBe(stamp);
    // U11.notice: the others ARE told of the departure.
    const notices = pick(rg.effects(), 'notice').filter((n) => n.notice === 'departure');
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice.accountIds).toEqual(['bob']);
    expect(notice.untilUpMs).toBe(rg.time.upMs() + rg.u.rules.time.departureNoticeTime * 1000);
    // Bob is not affected: still on the live clock, at 1x.
    expect(rg.u.pilots.get('bob')!.clockId).toBe('live');
    expect(rg.u.vessel('a')!.islandId).not.toBe(rg.u.vessel('b')!.islandId);
  });

  it('a ram inside 30 s does block it, and so does contact', async () => {
    // 400 m away, closing at 20 m/s: contact in 20 s.
    const rg = await pair({ x: 400, y: 0, z: 0 }, { x: -20, y: 0, z: 0 });
    const refused = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/^Too close to BOB's b: the two would touch within 30 s$/);
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
    // The same closing speed from 2 km is 100 s away: proximity alone never blocks.
    const rg2 = await pair({ x: 2000, y: 0, z: 0 }, { x: -20, y: 0, z: 0 });
    expect(rg2.u.timeRequest('ann', rg2.u.liveTick(), { kind: 'setRate', warpIndex: 1 }).ok).toBe(true);
    // In contact: nobody leaves alone.
    const rg3 = await pair({ x: 100, y: 0, z: 0 }, v3.zero());
    const island = rg3.u.islandOf('a')!;
    const a = rg3.u.vessel('a')!;
    rg3.u.report(island.id, island.epoch, island.tick, [at('a', rg3.earth, { r: { x: a.x, y: a.y, z: a.z }, v: { x: a.vx, y: a.vy, z: a.vz } }, { inContact: true })]);
    expect(rg3.u.timeRequest('ann', rg3.u.liveTick(), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: false, reason: 'Cannot leave while in contact' });
    expect(rg3.u.timeRequest('ann', rg3.u.liveTick(), { kind: 'hold', on: true }).ok).toBe(false);
  });
});
