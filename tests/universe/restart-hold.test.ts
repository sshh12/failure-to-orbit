/**
 * AFTER A RESTART A FLIGHT IN PROGRESS IS HELD FOR ITS PILOT (ARCHITECTURE 15.4, "Flights in progress"; requests
 * universe-directory-14 and universe-directory-12 item 3, the lead's decision of 2026-12-02):
 *
 *   a non-quiescent island starts HELD ON ITS OWN CLOCK until every pilot attached before the outage has resumed
 *   or the reconnect grace has ended, then steps at 1x from the recovered tick; if that is after the resume
 *   window it is `behind` and rejoins by the one-key jump when quiescent; U16's timers start at the pilot's
 *   resume or at the end of the grace. No burn is flown without its pilot.
 *
 * Before: nothing held an island for its pilots (`heldFor: 'pilots'` was a type and no line added it). The island
 * stood with the live clock for the resume window and then stepped on with its pilot's socket gone; the solo
 * latch of U16 ran from the restart's up-time and closed the throttle ten seconds after it, at the held tick.
 *
 * Three pilots: one who resumes 12 s after the restart, one at 45 s, one never.
 */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { pick, rulesWith } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { wireExact } from './replica';

/** A window longer than the latch of a solo flight (10 s), so that the two are told apart. */
const RULES = rulesWith({ time: { resumeWindow: 30 } });

const THROTTLE = wireExact({ throttle: 0.2 }).throttle;

/** ann burns in her ferry; the process dies and comes up `down` ms later. Returns the rig and where the island stood. */
async function restartedInABurn(down = 20_000): Promise<{ rg: HostRig; islandId: string; tick: number; speed: number }> {
  const rg = await hostRig(RULES, { padDuties: false });
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
  const { islandId } = rg.seat('ann', 'alpha');
  rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
  await rg.fly(5);
  expect(rg.u.vessel('alpha')!.integrated).toBe(true);
  await rg.restore();
  rg.time.down(down);
  expect(rg.u.restarted(false)).toBe(down);
  rg.host.settle();
  const island = rg.host.islands.get(islandId)!.island;
  return { rg, islandId, tick: island.tick, speed: v3.len(island.stateOf('alpha')!.v) };
}

const throttleOf = (rg: HostRig): number | null => rg.host.islandOfMember('alpha')?.island.seatOf('ann')?.controls.throttle ?? null;

describe('after a restart a flight in progress is held for its pilot (15.4; requests universe-directory-14 and -12 item 3)', () => {
  rule('restart.latch', 'a pilot who resumes 12 s after the restart, inside the resume window: the island has not moved, the throttle is where it was left, and the flight goes on with the live clock', async () => {
    const { rg, islandId, tick } = await restartedInABurn();
    const rec = rg.u.islands.get(islandId)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha', clockId: 'live' });
    // Twelve seconds: past the solo latch of U16 (10 s), had it run from the restart.
    await rg.fly(12);
    expect(rg.u.rules.disconnect.soloLatchTime).toBeLessThan(12);
    expect(rg.host.islands.get(islandId)!.island.tick).toBe(tick);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.fates).toEqual([]);
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual([]);
    expect(throttleOf(rg)).toBe(THROTTLE);
    // Nobody else is awaited: the live clock runs again at once, and the burn goes on with it from the recovered tick.
    expect(rg.u.liveHeldUntilUpMs).toBeNull();
    expect(rg.u.live.behind ?? false).toBe(false);
    await rg.fly(4);
    const island = rg.host.islands.get(islandId)!.island;
    expect(island.tick).toBe(rg.u.liveTick());
    expect(island.tick).toBeGreaterThan(tick + 3 * 120);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.pilot('ann')).toMatchObject({ clockId: 'live' });
    rg.host.dispose();
  }, 300_000);

  rule('restart.pilotHold', 'a pilot who resumes 45 s after the restart, past the resume window: the island stood for all of it, the throttle is where it was left, and it steps at 1x from the recovered tick on its own clock, behind, with the one key to rejoin when it is quiescent', async () => {
    const { rg, islandId, tick, speed } = await restartedInABurn();
    const rec = rg.u.islands.get(islandId)!;
    await rg.fly(45);
    // NOT A TICK WITHOUT ITS PILOT: past the resume window (30 s) the live clock has run on and the island has not.
    expect(rg.u.liveTick()).toBeGreaterThan(tick + 10 * 120);
    const held = rg.host.islands.get(islandId)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect([...rec.heldFor]).toEqual(['pilots']);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.fates).toEqual([]);
    // Held on a clock of its own from the window's end, behind the live clock (U18).
    const own = rg.u.clocks.get(rec.clockId)!;
    expect(own).toMatchObject({ kind: 'private', behind: true, behindOf: 'live', behindRate: 0 });
    expect(pick(rg.seen, 'notice').filter((n) => n.notice === 'behind').map((n) => n.text)).toEqual(['Behind: held for its pilots']);
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual([]);
    expect(throttleOf(rg)).toBe(THROTTLE);
    // AT 1x FROM THE RECOVERED TICK, the burn with its pilot at the helm.
    await rg.fly(5);
    const island = rg.host.islands.get(islandId)!.island;
    expect(Math.abs(island.tick - (tick + 5 * 120))).toBeLessThanOrEqual(12);
    expect(v3.len(island.stateOf('alpha')!.v)).not.toBe(speed);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, clockId: own.id });
    expect(rg.u.clocks.get(own.id)).toMatchObject({ behind: true, behindOf: 'live', behindRate: null });
    // Under thrust there is no rejoin; with the engine shut and the craft coasting, the one key is offered.
    expect(rg.u.rejoinOffer('ann')).toBeNull();
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0 }), sasHold: null });
    await rg.fly(3);
    expect(rg.u.rejoinOffer('ann')).toMatchObject({ kind: 'rejoin' });
    rg.host.dispose();
  }, 300_000);

  rule('restart.pilotHold', 'a pilot who never resumes: the island stands until the reconnect grace has ended, then the seat ends there, the throttle is closed at the recovered tick and the craft is flown on by the unattended rules', async () => {
    const { rg, islandId, tick, speed } = await restartedInABurn();
    const grace = rg.u.rules.disconnect.reconnectGrace;
    await rg.fly(grace - 1);
    const held = rg.host.islands.get(islandId)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha' });
    // THE GRACE ENDS: the session is gone with its seat, the engine is shut where the island stood.
    await rg.fly(3);
    expect(rg.u.pilots.has('ann')).toBe(false);
    const rec = rg.u.vessel('alpha')!;
    expect(['unattended', 'passive', 'reduced']).toContain(rec.status);
    expect(rg.u.islands.get(islandId)?.heldFor.has('pilots') ?? false).toBe(false);
    const after = rg.host.vesselOf('alpha');
    expect(after).not.toBeNull();
    expect(after!.vessel.thrust).toBe(0);
    // No burn was flown without its pilot: the craft has the speed it had when the process died (it coasts).
    const now = rg.host.islandOfMember('alpha')?.island.stateOf('alpha') ?? null;
    if (now) expect(Math.abs(v3.len(now.v) - speed)).toBeLessThan(0.5);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  // THE HOLD WHERE THE ISLAND'S CLOCK IS NOT THE LIVE CLOCK (builder F9; F8 left these untested): a PRIVATE clock
  // and a SHARED clock run on through a restart (the resume window holds the live clock and the cohorts alone), so
  // an island held for its pilots is behind there AT ONCE, not at the window's end; a COHORT clock stands with the
  // live clock for the window, and the island on it is behind when the window ends, as on the live clock.

  /** ann on a private clock of her own at 1x (she warped and came back to 1x: U6), burning; the process dies and comes up `down` ms later. */
  async function restartedOnAPrivateClock(down = 20_000) {
    const rg = await hostRig(RULES, { padDuties: false });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: true });
    rg.host.settle();
    const clockId = rg.u.pilot('ann')!.clockId!;
    expect(rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(clockId)!), { kind: 'setRate', warpIndex: 0 })).toMatchObject({ ok: true, rate: 1 });
    rg.host.settle();
    expect(rg.u.clocks.get(clockId)).toMatchObject({ kind: 'private', rate: 1 });
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
    await rg.fly(5);
    expect(rg.u.vessel('alpha')!.integrated).toBe(true);
    await rg.restore();
    rg.time.down(down);
    expect(rg.u.restarted(false)).toBe(down);
    rg.host.settle();
    const hosted = rg.host.islandOfMember('alpha')!;
    return { rg, islandId: hosted.id, clockId, tick: hosted.island.tick, speed: v3.len(hosted.island.stateOf('alpha')!.v) };
  }

  rule('restart.pilotHold', 'ON A PRIVATE CLOCK, a pilot who resumes 12 s after the restart: her clock is behind and held AT ONCE (it is not the live clock: no resume window holds it), the island has not moved and the throttle is where it was left; from her resume it steps at 1x from the recovered tick, inside the resume window of the live clock', async () => {
    const { rg, islandId, clockId, tick, speed } = await restartedOnAPrivateClock();
    const rec = rg.u.islands.get(islandId)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    // Her own clock, the same one, held where the island stands (U18 in place: the clock is this island's alone).
    expect(rec.clockId).toBe(clockId);
    expect(rg.u.clocks.get(clockId)).toMatchObject({ kind: 'private', behind: true, behindRate: 0, behindOf: null });
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha', clockId });
    await rg.fly(12);
    expect(rg.u.rules.disconnect.soloLatchTime).toBeLessThan(12);
    const held = rg.host.islands.get(islandId)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.fates).toEqual([]);
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual([]);
    expect(throttleOf(rg)).toBe(THROTTLE);
    // AT 1x FROM THE RECOVERED TICK, AT ONCE. (The live clock never waited: she was not on it.)
    expect(rg.u.liveHeldUntilUpMs).toBeNull();
    await rg.fly(5);
    const island = rg.host.islands.get(islandId)!.island;
    expect(Math.abs(island.tick - (tick + 5 * 120))).toBeLessThanOrEqual(12);
    expect(v3.len(island.stateOf('alpha')!.v)).not.toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    // The clock holds real time again and was never behind another: nothing to rejoin.
    expect(rg.u.clocks.get(clockId)).toMatchObject({ kind: 'private', behind: false, behindRate: null, behindOf: null, rate: 1 });
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, clockId });
    expect(rg.u.rejoinOffer('ann')).toBeNull();
    rg.host.dispose();
  }, 300_000);

  rule('restart.pilotHold', 'ON A PRIVATE CLOCK, a pilot who never resumes: the island stands until the reconnect grace has ended, then the seat ends there with the throttle closed at the recovered tick; no burn was flown without its pilot', async () => {
    const { rg, islandId, tick, speed } = await restartedOnAPrivateClock();
    const grace = rg.u.rules.disconnect.reconnectGrace;
    await rg.fly(grace - 1);
    const held = rg.host.islands.get(islandId)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    await rg.fly(3);
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(rg.u.islands.get(islandId)?.heldFor.has('pilots') ?? false).toBe(false);
    const after = rg.host.vesselOf('alpha');
    expect(after).not.toBeNull();
    expect(after!.vessel.thrust).toBe(0);
    const now = rg.host.islandOfMember('alpha')?.island.stateOf('alpha') ?? null;
    if (now) expect(Math.abs(v3.len(now.v) - speed)).toBeLessThan(0.5);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  rule('restart.pilotHold', 'ON A COHORT CLOCK, a pilot who resumes 45 s after the restart: the cohort stands with the live clock for the resume window and the island with it; when the window ends the island is behind on a clock of its own, held; from her resume it steps at 1x from the recovered tick, and the one key rejoins the cohort', async () => {
    const rg = await hostRig(RULES, { padDuties: false });
    const cohort = rg.u.cohortClock(1);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.u.connect('ann', 'ANN');
    // (A seat on the cohort's clock: the ship is flown there from where its row stands, U8b.)
    expect(rg.u.attach('ann', 'alpha', cohort.id)).toMatchObject({ ok: true, clockId: cohort.id });
    rg.host.settle();
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
    await rg.fly(5);
    expect(rg.u.vessel('alpha')!.integrated).toBe(true);
    expect(rg.u.pilot('ann')).toMatchObject({ clockId: cohort.id });
    await rg.restore();
    rg.time.down(20_000);
    rg.u.restarted(false);
    rg.host.settle();
    const hosted = rg.host.islandOfMember('alpha')!;
    const tick = hosted.island.tick;
    const speed = v3.len(hosted.island.stateOf('alpha')!.v);
    const rec = rg.u.islands.get(hosted.id)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    // INSIDE THE RESUME WINDOW the cohort is held with the live clock, and the island stands on it: not behind.
    await rg.fly(12);
    expect(rec.clockId).toBe(cohort.id);
    expect(rg.u.clocks.get(cohort.id)!.behind ?? false).toBe(false);
    expect(rg.host.islands.get(hosted.id)!.island.tick).toBe(tick);
    // THE WINDOW ENDS (30 s): the cohort runs on with the live clock, the island does not.
    await rg.fly(33);
    const held = rg.host.islands.get(hosted.id)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.tickOf(rg.u.clocks.get(cohort.id)!)).toBeGreaterThan(tick + 10 * 120);
    const own = rg.u.clocks.get(rec.clockId)!;
    expect(own).toMatchObject({ kind: 'private', behind: true, behindOf: cohort.id, behindRate: 0 });
    expect(pick(rg.seen, 'notice').filter((n) => n.notice === 'behind').map((n) => n.text)).toEqual(['Behind: held for its pilots']);
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual([]);
    await rg.fly(5);
    const island = rg.host.islands.get(hosted.id)!.island;
    expect(Math.abs(island.tick - (tick + 5 * 120))).toBeLessThanOrEqual(12);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, clockId: own.id });
    expect(rg.u.clocks.get(own.id)).toMatchObject({ behind: true, behindOf: cohort.id, behindRate: null });
    // The engine shut and the craft coasting: the one key is offered, and it goes back to the cohort.
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0 }), sasHold: null });
    await rg.fly(3);
    expect(rg.u.rejoinOffer('ann')).toEqual({ kind: 'rejoin', toTick: rg.u.tickOf(rg.u.clocks.get(cohort.id)!), toClockId: cohort.id, label: 'REJOIN' });
    rg.host.dispose();
  }, 300_000);

  rule('restart.pilotHold', 'ON A SHARED CLOCK, two pilots in one island, one who resumes after 12 s and one after 20 s: the shared clock runs on through the restart, the island is behind on a clock of its own AT ONCE, held, and does not move until the LAST of its pilots is back; then it steps at 1x from the recovered tick with both aboard', async () => {
    const rg = await hostRig(RULES, { padDuties: false });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    // (BESIDE alpha, not ahead of it: request universe-directory-22, contact-docking's builder 2. +Y is the ferry's
    // thrust axis; 150 m ahead on it, alpha's burn of ten seconds flew it INTO beta, and since vessel-to-vessel
    // contact is real (the pair pass, c6404a10) that is a crash: twelve `impact` fates where this case expects none.)
    rg.ship('beta', 'bob', { x: 150, y: 0, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    await rg.fly(2);
    // ann and bob link, ann leaves the live clock and bob follows her: one shared clock, back at 1x (U6, U9).
    const link = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 })).toMatchObject({ ok: true });
    rg.host.settle();
    const sharedId = rg.u.pilot('ann')!.clockId!;
    await rg.fly(1);
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: sharedId })).toMatchObject({ ok: true });
    rg.host.settle();
    const shared = rg.u.clocks.get(sharedId)!;
    expect(shared.kind).toBe('shared');
    expect(rg.u.pilot('bob')).toMatchObject({ clockId: sharedId });
    rg.u.timeRequest('bob', rg.u.tickOf(shared), { kind: 'setRate', warpIndex: 0 });
    rg.u.timeRequest('ann', rg.u.tickOf(shared), { kind: 'setRate', warpIndex: 0 });
    rg.host.settle();
    expect(shared.rate).toBe(1);
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
    await rg.fly(5);
    expect(rg.u.vessel('alpha')!.integrated).toBe(true);
    expect(rg.host.islandOfMember('alpha')!.id).toBe(rg.host.islandOfMember('beta')!.id);
    await rg.restore();
    rg.time.down(20_000);
    rg.u.restarted(false);
    rg.host.settle();
    const hosted = rg.host.islandOfMember('alpha')!;
    const tick = hosted.island.tick;
    const speed = v3.len(hosted.island.stateOf('alpha')!.v);
    const rec = rg.u.islands.get(hosted.id)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    // AT ONCE: the shared clock is not held by the resume window; the island left it for a clock of its own, held.
    const own = rg.u.clocks.get(rec.clockId)!;
    expect(own.id).not.toBe(sharedId);
    // (The island's own clock holds its two pilots: a shared clock of the two, behind the one they left.)
    expect(own).toMatchObject({ kind: 'shared', behind: true, behindOf: sharedId, behindRate: 0 });
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, clockId: own.id });
    expect(rg.u.pilot('bob')).toMatchObject({ connected: false, clockId: own.id });
    await rg.fly(12);
    expect(rg.host.islands.get(hosted.id)!.island.tick).toBe(tick);
    // ann is back; bob is still awaited: the island of several pilots stays held until the last of them.
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual(['pilots']);
    await rg.fly(8);
    const held = rg.host.islands.get(hosted.id)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    rg.u.socketBack('bob');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual([]);
    // AT 1x FROM THE RECOVERED TICK, 20 s after the restart: the live clock's resume window (30 s) is not over, and it does not matter.
    await rg.fly(5);
    const island = rg.host.islands.get(hosted.id)!.island;
    expect(Math.abs(island.tick - (tick + 5 * 120))).toBeLessThanOrEqual(12);
    expect(v3.len(island.stateOf('alpha')!.v)).not.toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.clocks.get(own.id)).toMatchObject({ behind: true, behindOf: sharedId, behindRate: null });
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  it('a quiescent island is not held: it goes on with the live clock when the resume window ends, and its pilot\'s latch of U16 runs from the restart as after any lost socket', async () => {
    const rg = await hostRig(RULES, { padDuties: false });
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    const { islandId } = rg.seat('ann', 'alpha');
    await rg.fly(3);
    expect(rg.u.vessel('alpha')!.integrated).toBe(false);
    await rg.restore();
    rg.time.down(20_000);
    rg.u.restarted(false);
    rg.host.settle();
    expect([...rg.u.islands.get(islandId)!.heldFor]).toEqual([]);
    await rg.fly(rg.u.rules.disconnect.soloLatchTime + 1);
    const timers = rg.journal(islandId).filter((row) => row.kind === 'input').map((row) => row.input as { kind: string; timer?: string }).filter((input) => input.kind === 'timer').map((input) => input.timer);
    expect(timers).toContain('latchEnd');
    rg.host.dispose();
  }, 300_000);
});
