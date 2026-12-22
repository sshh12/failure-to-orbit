/**
 * AFTER A RESTART A FLIGHT IN PROGRESS WAITS FOR ITS PILOTS, and everybody on its clock with it, for the resume window at most:
 * then all of them fly on together from the recovered tick, on the clock they were on. A pilot who is still away then is
 * away as after any lost link. A flight on a private clock waits as long as its seat is held: nobody waits with it.
 */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { pick, rulesWith } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { wireExact } from './replica';

/** A window long enough to look into while somebody is awaited. */
const RULES = rulesWith({ time: { resumeWindow: 30 } });

const THROTTLE = wireExact({ throttle: 0.2 }).throttle;

/** ann burns in her ferry; the process dies and comes up `down` ms later. Returns the rig and where the island stood. */
async function restartedInABurn(down = 20_000): Promise<{ rg: HostRig; islandId: string; tick: number; speed: number }> {
  const rg = await hostRig(RULES, { padDuties: false });
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
  const { islandId } = rg.seat('ann', 'alpha');
  rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2, pitch: 0.1 }), sasHold: null });
  await rg.fly(5);
  expect(rg.u.vessel('alpha')!.integrated).toBe(true);
  await rg.restore();
  rg.time.down(down);
  expect(rg.u.restarted(false)).toBe(down);
  rg.host.settle();
  const island = rg.host.islands.get(islandId)!.island;
  return { rg, islandId, tick: island.tick, speed: v3.len(island.stateOf('alpha')!.v) };
}

const pitchOf = (rg: HostRig): number | null => rg.host.islandOfMember('alpha')?.island.seatOf('ann')?.controls.pitch ?? null;
const throttleOf = (rg: HostRig): number | null => rg.host.islandOfMember('alpha')?.island.seatOf('ann')?.controls.throttle ?? null;

describe('after a restart a flight in progress waits for its pilots', () => {
  it('a pilot who resumes 12 s after the restart, inside the resume window: the island has not moved, the throttle is where it was left, and the flight goes on with the live clock', async () => {
    const { rg, islandId, tick } = await restartedInABurn();
    const rec = rg.u.islands.get(islandId)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha', clockId: 'live' });
    // (The engines of a lost pilot's craft are looked at every few seconds: not those of a craft that is held.)
    await rg.fly(12);
    expect(rg.u.rules.disconnect.engineCheck).toBeLessThan(12);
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
    // The stick is not where she left it: she is not steering yet.
    expect(pitchOf(rg)).toBe(0);
    expect(throttleOf(rg)).toBe(THROTTLE);
    expect(rg.u.pilot('ann')).toMatchObject({ clockId: 'live' });
    rg.host.dispose();
  }, 300_000);

  it('a pilot who resumes 45 s after the restart, past the resume window: the island stood for the window and then flew on with the live clock, her stick released, and she finds it there', async () => {
    const { rg, islandId, tick, speed } = await restartedInABurn();
    const rec = rg.u.islands.get(islandId)!;
    await rg.fly(RULES.time.resumeWindow - 1);
    const held = rg.host.islands.get(islandId)!.island;
    expect(held.tick).toBe(tick);
    expect(v3.len(held.stateOf('alpha')!.v)).toBe(speed);
    expect(throttleOf(rg)).toBe(THROTTLE);
    await rg.fly(16);
    expect([...rec.heldFor]).toEqual([]);
    expect(rec.clockId).toBe('live');
    expect(rg.u.live.behind ?? false).toBe(false);
    expect(rg.host.islands.get(islandId)!.island.tick).toBeGreaterThan(tick + 12 * 120);
    expect(pitchOf(rg)).toBe(0);
    // Nothing brings this craft down: her burn did not go on without her for longer than a look at the engines takes.
    expect(throttleOf(rg)).toBe(0);
    rg.u.socketBack('ann');
    rg.host.settle();
    await rg.fly(2);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, vesselId: 'alpha', clockId: 'live' });
    expect(pick(rg.seen, 'notice').filter((n) => n.notice === 'behind')).toEqual([]);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  it('a pilot who never resumes: her craft flies on when the window is over, its engines shut, and her seat ends with the grace', async () => {
    const { rg } = await restartedInABurn();
    const grace = rg.u.rules.disconnect.reconnectGrace;
    await rg.fly(grace - 1);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha', clockId: 'live' });
    expect(throttleOf(rg) ?? 0).toBe(0);
    await rg.fly(3);
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(['unattended', 'passive', 'reduced']).toContain(rg.u.vessel('alpha')!.status);
    expect(rg.host.vesselOf('alpha')!.vessel.appliedControls.throttle).toBe(0);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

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

  it('ON A PRIVATE CLOCK, a pilot who resumes 12 s after the restart: her clock stands, the island has not moved and the throttle is where it was left; from her resume it steps at 1x from the recovered tick, whatever the live clock does', async () => {
    const { rg, islandId, clockId, tick, speed } = await restartedOnAPrivateClock();
    const rec = rg.u.islands.get(islandId)!;
    expect([...rec.heldFor]).toEqual(['pilots']);
    expect(rec.clockId).toBe(clockId);
    expect(rg.u.clocks.get(clockId)).toMatchObject({ kind: 'private', rate: 0 });
    expect(rg.u.pilot('ann')).toMatchObject({ connected: false, vesselId: 'alpha', clockId });
    await rg.fly(12);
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
    expect(rg.u.clocks.get(clockId)).toMatchObject({ kind: 'private', rate: 1 });
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, clockId });
    rg.host.dispose();
  }, 300_000);

  it('ON A PRIVATE CLOCK, a pilot who never resumes: the island stands until the reconnect grace has ended, then the seat ends there with the throttle closed at the recovered tick; no burn was flown without its pilot', async () => {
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
    expect(after!.vessel.appliedControls.throttle).toBe(0);
    const now = rg.host.islandOfMember('alpha')?.island.stateOf('alpha') ?? null;
    if (now) expect(Math.abs(v3.len(now.v) - speed)).toBeLessThan(0.5);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  it('ON A COHORT CLOCK, a pilot who resumes 45 s after the restart: the cohort stands with the live clock for the resume window and the island with it, and they run on together', async () => {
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
    await rg.fly(12);
    expect(rec.clockId).toBe(cohort.id);
    expect(rg.host.islands.get(hosted.id)!.island.tick).toBe(tick);
    expect(v3.len(hosted.island.stateOf('alpha')!.v)).toBe(speed);
    await rg.fly(33);
    expect([...rec.heldFor]).toEqual([]);
    expect(rec.clockId).toBe(cohort.id);
    rg.u.socketBack('ann');
    rg.host.settle();
    await rg.fly(2);
    expect(rg.u.pilot('ann')).toMatchObject({ connected: true, clockId: cohort.id });
    expect(rg.host.islandOfMember('alpha')!.island.tick).toBeGreaterThan(tick + 10 * 120);
    rg.host.dispose();
  }, 300_000);

  it('ON A SHARED CLOCK, two pilots in one island, one who resumes after 12 s and one after 20 s: the clock stands until the LAST of its pilots is back; then it steps at 1x from the recovered tick with both aboard', async () => {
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
    expect(rec.clockId).toBe(sharedId);
    expect(rg.u.clocks.get(sharedId)!.rate).toBe(0);
    await rg.fly(12);
    expect(rg.host.islands.get(hosted.id)!.island.tick).toBe(tick);
    // ann is back; bob is still awaited, and she is told so.
    rg.u.socketBack('ann');
    rg.host.settle();
    expect([...rec.heldFor]).toEqual(['pilots']);
    expect(rg.u.clocks.get(sharedId)!.limitedBy).toMatchObject({ kind: 'held', text: expect.stringMatching(/^Waiting for the other pilots: \d+ s at most$/) });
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
    for (const name of ['ann', 'bob']) expect(rg.u.pilot(name)).toMatchObject({ connected: true, clockId: sharedId });
    expect(rg.u.clocks.get(sharedId)!.rate).toBe(1);
    expect(rg.fates).toEqual([]);
    rg.host.dispose();
  }, 300_000);

  it('a quiescent island is not held: it goes on with the live clock when the resume window ends', async () => {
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
    const at = rg.u.liveTick();
    await rg.fly(rg.u.rules.time.resumeWindow + 2);
    expect(rg.u.liveTick()).toBeGreaterThan(at);
    expect(rg.u.tickOf(rg.u.clocks.get(rg.u.pilot('ann')!.clockId!)!)).toBe(rg.u.liveTick());
    rg.host.dispose();
  }, 300_000);
});
