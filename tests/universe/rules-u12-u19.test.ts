/**
 * U12 to U19 (ARCHITECTURE 5.3): passive against passive, fates and the pacing clock, forecast chains,
 * burns, disconnect and logout, the lead cap, overload and holds, the three timer bases.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { UNIVERSE_RULE_TIMERS } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { expiryOf } from '@/universe/expiry';
import { solidWindow, viewOf } from '@/universe/solid';
import { DAY, TPS, at, beside, circular, coast, debris, fly, pick, rig, rulesWith, ship, towardMoon, type Rig } from './fixtures';

const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);
const clockOf = (rg: Rig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;

/** A state on an ellipse from 7,500 km whose periapsis is inside the atmosphere: a horizon within the hour. */
const falling = (rg: Rig, lan = 0): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } => {
  const s = circular(rg.mu, 7_500_000, 0.5, lan);
  return { r: s.r, v: v3.scale(s.v, 0.93) };
};

function selfReport(rg: Rig, vesselId: string, over: Parameters<typeof at>[3] = {}): boolean {
  const island = rg.u.islandOf(vesselId)!;
  const rec = rg.u.vessel(vesselId)!;
  const tick = Math.max(island.tick, rg.u.tickOf(rg.u.clocks.get(island.clockId)!));
  const s = coast(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, tick);
  return rg.u.report(island.id, island.epoch, tick, [at(vesselId, rg.earth, s, over)]);
}

describe('U12: passive against passive is not simulated', () => {
  it('two passive vessels inside each other have no "when" in which to collide: no island, no timer, nothing moves', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const a = ship(rg, 'a', 'ann', s);
    const b = ship(rg, 'b', 'bob', beside(s, { x: 1, y: 0, z: 0 }));
    rg.effects();
    const heads = [a.headTick, b.headTick];
    rg.wait(3600);
    expect(rg.u.islands.size).toBe(0);
    expect(rg.u.nextDueUpMs()).toBeNull();
    expect([a.headTick, b.headTick]).toEqual(heads);
    expect(a.status).toBe('passive');
    expect(pick(rg.effects(), 'islandOpen')).toEqual([]);
  });
});

describe('U13: fate', () => {
  it('up to its horizon a passive vessel is passive and solid; its fate is an unattended run started when its pacing clock reaches the horizon', async () => {
    const rg = await rig();
    const stage = debris(rg, 'stage', falling(rg));
    const horizon = rg.u.chains.get('stage')!.horizonTick!;
    expect(horizon).toBeGreaterThan(rg.u.liveTick());
    expect(stage.status).toBe('passive');
    expect(stage.clockId).toBe('live');
    // One timer for it, on its pacing clock; none of its own before.
    expect(rg.u.isArmed('fate:live')).toBe(true);
    expect(viewOf(rg.u, stage, rg.u.live, 'ann', horizon).presence).toBe('solid');
    expect(viewOf(rg.u, stage, rg.u.live, 'ann', horizon + 1).label).toBe('fatePending');
    const seconds = (horizon - rg.u.liveTick()) / TPS;
    rg.wait(seconds - 1);
    expect(stage.status).toBe('passive');
    rg.effects();
    rg.wait(1.1);
    // Debris meets the air in the REDUCED TIER of its pacing clock (6.2; the lead's decision of 2026-11-24: the
    // Reduced tier is for debris only): the directory holds it, no island is opened for it.
    expect(stage.status).toBe('reduced');
    expect(stage.headTick).toBe(horizon);
    expect(stage.clockId).toBe('live');
    const fx = rg.effects();
    expect(pick(fx, 'reduced')).toEqual([{ kind: 'reduced', vesselId: 'stage', clockId: 'live', tick: horizon, from: null }]);
    expect(pick(fx, 'islandOpen')).toEqual([]);
    expect(stage.holder).toEqual({ kind: 'directory' });
    // It is solid to the islands of its pacing clock: on the live clock, to be absorbed by an island that comes near.
    expect(rg.u.live.vessels.has('stage')).toBe(true);
  });

  it('the fate of a SHIP is an unattended run at full fidelity: an island of its own on its pacing clock, opened at the horizon', async () => {
    const rg = await rig();
    const parked = ship(rg, 'parked', 'pat', falling(rg, 1));
    const horizon = rg.u.chains.get('parked')!.horizonTick!;
    rg.wait((horizon - rg.u.liveTick()) / TPS - 1);
    expect(parked.status).toBe('passive');
    rg.effects();
    rg.wait(1.1);
    expect(parked.status).toBe('unattended');
    expect(parked.headTick).toBe(horizon);
    expect(parked.clockId).toBe('live');
    const fx = rg.effects();
    expect(pick(fx, 'islandOpen')).toEqual([expect.objectContaining({ clockId: 'live', tick: horizon, vesselIds: ['parked'], reason: 'fate' })]);
    expect(pick(fx, 'reduced')).toEqual([]);
    expect(rg.u.live.vessels.has('parked')).toBe(true);
    expect(rg.u.islandOf('parked')).not.toBeNull();
  });

  it('a ship and a piece of debris alike; unless its owner flies it first', async () => {
    const rg = await rig();
    const parked = ship(rg, 'parked', 'pat', falling(rg, 1));
    const horizon = rg.u.chains.get('parked')!.horizonTick!;
    expect(rg.u.fateWatch.get('live')!.has('parked')).toBe(true);
    fly(rg, 'pat', 'parked');
    expect(rg.u.fateWatch.get('live')!.has('parked')).toBe(false);
    rg.wait((horizon - rg.u.liveTick()) / TPS + 5);
    // No fate was started: it is its pilot's.
    expect(parked.status).toBe('attended');
    expect([...rg.u.islands.values()].filter((i) => i.vessels.has('parked'))).toHaveLength(1);
  });

  it('when a private pacing clock ends, the object is resolved un-paced at once if nothing of another owner is within reach of its arc; otherwise the live clock paces it', async () => {
    const rg = await rig();
    // Nothing near: un-paced, on a clock of its own that nobody is on.
    const lonely = rg.u.addPassive({ id: 'lonely', kind: 'debris', crafts: [], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...falling(rg, 2), radius: 2, massKg: 300 }, null);
    expect(lonely.status).toBe('reduced');
    const own = rg.u.clocks.get(lonely.clockId!)!;
    expect(own.unpaced).toBe(true);
    expect(own.members.size).toBe(0);
    // Another owner's ship is within reach of the arc: it waits, paced by the live clock.
    const s = falling(rg, 4);
    ship(rg, 'bystander', 'bea', beside(s, { x: 300, y: 0, z: 0 }));
    const near = rg.u.addPassive({ id: 'near', kind: 'debris', crafts: [], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...s, radius: 2, massKg: 300 }, null);
    expect(near.status).toBe('passive');
    expect(near.clockId).toBe('live');
    expect(rg.u.fateWatch.get('live')!.has('near')).toBe(true);
  });

  // THE CLOCK A SEAT ON A FATE'S CRAFT IS GIVEN (the lead's rule of 2026-12-03; builder F11): "the island leaves the
  // fate's pacing clock for the pilot's clock, the one the seat rules give her": the live clock when the craft's
  // tick is the live clock's, a private clock otherwise, with the rejoin offer when it is behind. (Builder F10 made
  // the fate's clock hers in every case.) Here nothing flies the run (no host): its island stands at its horizon,
  // and up-time is moved until the live clock is short of it, level with it, or past it.
  it('a seat on a craft whose fate has begun on an un-paced clock is given the clock the seat rules give (U8b): THE LIVE CLOCK when the run stands at the live clock\'s tick (the island goes onto it, the fate\'s clock ends); HER OWN PRIVATE CLOCK at the run\'s tick otherwise, BEHIND with the rejoin offer (when her craft is quiescent) where the run stood behind the live clock, and with no offer where it stood ahead', async () => {
    for (const where of ['ahead', 'level', 'behind'] as const) {
      const rg = await rig();
      const craft = ship(rg, 'falls', 'pat', falling(rg, 1), rg.u.liveTick(), {}, 5, null);
      // Nothing paces it and nothing of another owner is near: its fate begins at once, un-paced, at its horizon.
      expect(craft.status).toBe('unattended');
      const run = rg.u.clocks.get(craft.clockId!)!;
      expect(run).toMatchObject({ kind: 'private', unpaced: true });
      const island = rg.u.islandOf('falls')!;
      const horizon = island.tick;
      expect(horizon).toBeGreaterThan(rg.u.liveTick() + 10 * TPS);
      // (Up-time, a millisecond at a time near the end: a tick is 8.3 ms, none is skipped.)
      const until = where === 'ahead' ? rg.u.liveTick() : where === 'level' ? horizon : horizon + 5 * TPS;
      rg.time.advance(Math.max(0, Math.floor(((until - rg.u.liveTick()) * 1000) / TPS) - 20));
      while (rg.u.liveTick() < until) rg.time.advance(1);
      expect(rg.u.liveTick()).toBe(until);
      expect(island.tick, 'nothing flew the run').toBe(horizon);
      const seat = fly(rg, 'pat', 'falls');
      const pilot = rg.u.pilots.get('pat')!;
      expect(craft.status).toBe('attended');
      if (where === 'level') {
        // ON THE LIVE CLOCK, island and craft: no jump was made, the fate's clock paces nothing and is gone.
        expect(seat.clockId).toBe('live');
        expect(pilot.clockId).toBe('live');
        expect(craft.clockId).toBe('live');
        expect(island.clockId).toBe('live');
        expect(rg.u.live.vessels.has('falls')).toBe(true);
        expect(rg.u.live.members.has('pat')).toBe(true);
        expect(rg.u.clocks.has(run.id)).toBe(false);
        expect(island.tick).toBe(rg.u.liveTick());
        expect(rg.u.rejoinOffer('pat')).toBeNull();
        continue;
      }
      // HER OWN CLOCK: the fate's clock made hers, paced at 1x from the run's tick.
      expect(seat.clockId).toBe(run.id);
      expect(pilot.clockId).toBe(run.id);
      expect(run).toMatchObject({ kind: 'private', unpaced: false, rate: 1, hostAccountId: 'pat' });
      expect(rg.u.tickOf(run)).toBe(horizon);
      expect(island.clockId).toBe(run.id);
      // (Her craft is in its fate's run: not quiescent, and U18's key is offered "when it is next quiescent".)
      expect(craft.integrated).toBe(true);
      expect(rg.u.rejoinOffer('pat')).toBeNull();
      expect(selfReport(rg, 'falls', { integrated: false })).toBe(true);
      expect(craft.integrated).toBe(false);
      if (where === 'behind') {
        expect(run).toMatchObject({ behind: true, behindOf: 'live' });
        expect(rg.u.rejoinOffer('pat')).toEqual({ kind: 'rejoin', toTick: rg.u.liveTick(), toClockId: 'live', label: 'REJOIN' });
      } else {
        expect(run).toMatchObject({ behind: false, behindOf: null });
        expect(rg.u.rejoinOffer('pat')).toBeNull();
      }
    }
  });
});

describe('U14: forecast chains', () => {
  it('the directory alone extends a chain, lazily, at most forecastMaxPatches, as forecast worldline segments; a commit discards it', async () => {
    const rg = await rig(rulesWith({ time: { forecastMaxPatches: 3 } }));
    const stage = debris(rg, 'stage', falling(rg));
    rg.u.flush();
    const rows = rg.storage.writes('worldline').filter((w) => w.row.vesselId === 'stage' && w.row.kind === 'forecast');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.row.fromTick).toBe(stage.headTick);
    expect(rows.at(-1)!.row.toTick).toBe(rg.u.chains.get('stage')!.endTick);
    expect(rg.u.chains.get('stage')!.patches.length).toBeLessThanOrEqual(3);
    // At most forecastMaxPatches: a coast into the moon's sphere needs two patches for 12 days; with a cap of
    // one it gets one, and says that it was cut there ("not computed this far ahead" past its end).
    const capped = await rig(rulesWith({ time: { forecastMaxPatches: 1 } }));
    const probe = debris(capped, 'probe', towardMoon(capped));
    const chain = capped.u.chainOf(probe, capped.u.liveTick() + 12 * DAY)!;
    expect(chain.patches).toHaveLength(1);
    expect(chain.capped).toBe(true);
    expect(chain.endTick).toBeLessThan(capped.u.liveTick() + 12 * DAY);
    // Lazily: a viewer who needs an hour gets one patch.
    const lazy = await rig();
    const one = debris(lazy, 'probe', towardMoon(lazy));
    expect(lazy.u.chainOf(one, lazy.u.liveTick() + 3600 * TPS)!.patches).toHaveLength(1);
    expect(lazy.u.chainOf(one, lazy.u.liveTick() + 12 * DAY)!.patches.length).toBeGreaterThanOrEqual(2);
    // A parked ship on a clear orbit needs no forecast row at all: it is its own state for ever.
    ship(rg, 'parked', 'pat', circular(rg.mu, 7_200_000));
    solidWindow(rg.u, rg.u.vessel('parked')!, 'ann', rg.u.liveTick() + 10 * DAY);
    rg.u.flush();
    expect(rg.storage.writes('worldline').filter((w) => w.row.vesselId === 'parked' && w.row.kind === 'forecast')).toHaveLength(0);
    // A commit that changes the orbit discards the forecast.
    ship(rg, 'tug', 'ann', beside(falling(rg), { x: 400, y: 0, z: 0 }));
    fly(rg, 'ann', 'tug');
    const island = rg.u.islandOf('tug')!;
    expect(rg.u.admit(island.id, 'stage').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'stage').ok).toBe(true);
    expect(rg.u.chains.has('stage')).toBe(true);
    expect(rg.u.commit(island.id, island.epoch, 'stage').ok).toBe(true);
    expect(rg.u.chains.has('stage')).toBe(false);
  });

  it('a clock clamps to the earliest event of any member', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    ship(rg, 'b', 'bob', falling(rg, 3));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const link = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(1);
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToClock', clockId: clockOf(rg, 'ann').id });
    const clock = clockOf(rg, 'ann');
    // Both are bound and both hold the rate: bob answers ann's proposal himself. (A member who FOLLOWS does not
    // hold the clock to his own events: he forks before one of them, review 1 finding 7.)
    const proposal = rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(50) });
    expect(rg.u.timeRequest('bob', rg.u.tickOf(clock), { kind: 'reply', proposalId: proposal.proposalId!, accept: true })).toMatchObject({ ok: true });
    expect(clock.rate).toBe(50);
    const horizon = rg.u.chains.get('b')!.horizonTick!;
    expect(clock.untilTick!).toBeLessThanOrEqual(horizon);
    expect(clock.limitedBy === null || clock.limitedBy.vesselIds.includes('b') || clock.untilWhy === 'cleared' || clock.untilWhy === 'horizon').toBe(true);
    // A sphere-of-influence crossing is such an event: a clock at warp clamps to it (the first tick after the
    // crossing), then continues in the next sphere.
    const rg2 = await rig();
    ship(rg2, 'p', 'pat', towardMoon(rg2));
    fly(rg2, 'pat', 'p');
    const crossing = rg2.u.chainOf(rg2.u.vessel('p')!, rg2.u.liveTick() + 12 * DAY)!.patches[0]!.toTick;
    rg2.u.timeRequest('pat', rg2.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.length - 1 });
    const own = clockOf(rg2, 'pat');
    for (let i = 0; i < 4000 && rg2.u.tickOf(own) <= crossing + 1; i++) rg2.wait(0.05);
    expect(rg2.u.tickOf(own)).toBeGreaterThan(crossing);
    // Every plan of the clock is written ahead: one of them stops AT the crossing, and the next begins there.
    rg2.u.flush();
    const plans = rg2.storage.writes('clock').filter((w) => w.clockId === own.id && w.clock !== null).map((w) => w.clock!);
    const stop = plans.findIndex((p) => p.untilTick === crossing + 1);
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(plans[stop + 1]!.tick0).toBe(crossing + 1);
  });
});

describe('U16: disconnect and logout', () => {
  it('solo island: latched 10 s, then the latch ends as a stamped input; the timers run on up-time and do not run while the universe is down; the socket lost and back are told to no island (they change no state of it since its codec 9: request universe-directory-50)', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    fly(rg, 'ann', 'a');
    rg.effects();
    rg.u.socketLost('ann');
    const island = rg.u.islandOf('a')!;
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input), 'the socket lost: no input of the island').toEqual([]);
    rg.wait(rg.u.rules.disconnect.soloLatchTime - 0.5);
    expect(pick(rg.effects(), 'islandInput')).toEqual([]);
    // An outage: the wall clock moves, up-time does not; nothing fires.
    rg.time.down(3600_000);
    rg.u.run();
    expect(pick(rg.effects(), 'islandInput')).toEqual([]);
    rg.wait(0.5);
    const latch = pick(rg.effects(), 'islandInput').map((e) => e.input);
    expect(latch).toEqual([expect.objectContaining({ kind: 'timer', timer: 'latchEnd', tick: rg.u.liveTick(), accountId: 'ann' })]);
    expect(island.vessels.has('a')).toBe(true);
    // Back inside the grace: the open timers close.
    rg.u.socketBack('ann');
    expect(rg.u.isArmed('grace:ann')).toBe(false);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input), 'the socket back: no input of the island').toEqual([]);
  });

  it('a socket lost at 10,000,000x holds the private clock at max(last stamped tick, committed head): nothing runs on for years', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 200_000_000, 0.4));
    fly(rg, 'ann', 'a');
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(1e7) });
    const clock = clockOf(rg, 'ann');
    expect(clock.rate).toBe(1e7);
    rg.wait(2);
    expect(clock.rate).toBe(1e7);
    const head = rg.u.tickOf(clock);
    rg.u.socketLost('ann');
    expect(clock.rate).toBe(0);
    expect(rg.u.tickOf(clock)).toBe(head);
    rg.wait(100);
    expect(rg.u.tickOf(clock)).toBe(head);
    // With a stamp newer than the committed head, it holds at the stamp.
    rg.u.socketBack('ann');
    rg.u.timeRequest('ann', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(1e7) });
    rg.wait(2);
    expect(clock.rate).toBe(1e7);
    const seen = rg.u.tickOf(clock) + 0.3 * 1e7 * TPS;
    rg.u.noteInput('ann', seen);
    rg.u.socketLost('ann');
    expect(rg.u.tickOf(clock)).toBe(seen);
  });

  it('island with another owner\'s vessel: rotation zero after 250 ms, throttle closed after 2 s; the member counts as asking 1x and is forked when the others run on', async () => {
    const rg = await rig();
    ship(rg, 'h', 'host', circular(rg.mu, 30_000_000));
    ship(rg, 'g', 'guest', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'host', 'h');
    fly(rg, 'guest', 'g');
    const link = rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'link', accountId: 'guest' });
    rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: true });
    rg.u.timeRequest('host', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    rg.wait(1);
    rg.u.timeRequest('guest', rg.u.liveTick(), { kind: 'jumpToClock', clockId: clockOf(rg, 'host').id });
    const clock = clockOf(rg, 'host');
    expect(clock.kind).toBe('shared');
    // The host asks for 1x (the lowest request rules a shared clock); the guest still asks for what the clock ran at.
    rg.u.timeRequest('host', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    expect(clock.rate).toBe(1);
    expect(clock.members.get('guest')!.requestedRate).toBeGreaterThan(1);
    // Put the two in one island so that the lost pilot's island holds another owner's vessel.
    const ih = rg.u.islandOf('h')!;
    const ig = rg.u.islandOf('g')!;
    const tick = Math.max(ih.tick, ig.tick);
    rg.u.report(ih.id, ih.epoch, tick, []);
    rg.u.report(ig.id, ig.epoch, tick, []);
    rg.u.decideMerge(ih.id, ig.id, tick);
    rg.u.completeMerge(ih.id, ig.id);
    rg.effects();
    rg.u.socketLost('guest');
    rg.effects();
    rg.wait(rg.u.rules.disconnect.sharedRotationLatch);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toEqual([expect.objectContaining({ kind: 'timer', timer: 'deadManRotation', accountId: 'guest' })]);
    rg.wait(rg.u.rules.disconnect.sharedThrottleLatch - rg.u.rules.disconnect.sharedRotationLatch);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toContainEqual(expect.objectContaining({ kind: 'timer', timer: 'deadManThrottle', accountId: 'guest' }));
    expect(clock.members.get('guest')!.requestedRate).toBe(1);
    // The host runs on: the lost member does not block the proposal and is forked.
    const p = rg.u.timeRequest('host', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100) });
    expect(p.ok).toBe(true);
    expect(clockOf(rg, 'host').rate).toBe(100);
    expect(rg.u.pilots.get('guest')!.clockId).not.toBe(rg.u.pilots.get('host')!.clockId);
    expect(clockOf(rg, 'guest').rate).toBe(1);
  });

  it('after the reconnect grace a coasting vessel becomes passive at its head; an explicit leave during a burn closes the throttle at the leave tick and the vessel flies on unattended', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    fly(rg, 'ann', 'a');
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.disconnect.reconnectGrace - 1);
    expect(rg.u.vessel('a')!.status).toBe('attended');
    rg.effects();
    rg.wait(1);
    const a = rg.u.vessel('a')!;
    expect(a.status).toBe('passive');
    expect(a.holder).toEqual({ kind: 'directory' });
    expect(a.headTick).toBe(rg.u.liveTick());
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toContainEqual(expect.objectContaining({ kind: 'timer', timer: 'graceEnd', vesselId: 'a' }));
    // A returning pilot is seated by U8b.
    rg.wait(50);
    fly(rg, 'ann', 'a');
    expect(rg.u.vessel('a')!.status).toBe('attended');
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
    // Bob leaves in the middle of a burn.
    ship(rg, 'b', 'bob', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'bob', 'b');
    rg.wait(2);
    selfReport(rg, 'b', { integrated: true, replan: true });
    rg.effects();
    const leaveTick = rg.u.liveTick();
    expect(rg.u.leave('bob').ok).toBe(true);
    const inputs = pick(rg.effects(), 'islandInput').map((e) => e.input);
    expect(inputs).toEqual([
      expect.objectContaining({ kind: 'timer', timer: 'deadManThrottle', tick: leaveTick, accountId: 'bob', vesselId: 'b' }),
      expect.objectContaining({ kind: 'seat', aboard: false, tick: leaveTick, accountId: 'bob' }),
    ]);
    const b = rg.u.vessel('b')!;
    expect(b.status).toBe('unattended');
    expect(b.clockId).toBe('live');
    expect(rg.u.islandOf('b')).not.toBeNull();
    // Flown to rest: when it coasts it goes passive, and not before.
    rg.wait(5);
    selfReport(rg, 'b', { integrated: false, replan: true });
    expect(rg.u.toPassive('b')).toBe(true);
    expect(b.status).toBe('passive');
  });

  // ADVERSARIAL CASE of 28.2: "logout 130 s before a live-clock impact".
  it('logging out 130 s before the ship meets the air on the live clock does not save it: after a lost socket it is flown for the grace, passive for the 10 s that are left, and its fate begins at its horizon; an explicit leave makes it passive at once, with the same fate at the same tick', async () => {
    const rg = await rig();
    const grace = rg.u.rules.disconnect.reconnectGrace;
    const lead = grace + 10;
    const a = ship(rg, 'a', 'ann', falling(rg));
    const horizon = rg.u.chains.get('a')!.horizonTick!;
    rg.wait((horizon - rg.u.liveTick()) / TPS - lead);
    fly(rg, 'ann', 'a');
    expect(a.status).toBe('attended');
    expect((horizon - rg.u.liveTick()) / TPS).toBeCloseTo(lead, 1);
    // The socket is lost 130 s before the horizon: the ship is the pilot's for the grace, on the live clock.
    rg.u.socketLost('ann');
    rg.wait(grace - 1);
    expect(a.status).toBe('attended');
    expect(a.clockId).toBe('live');
    rg.wait(1);
    // The grace is over ten seconds before the horizon: passive where it is, nobody's seat, and its fate is watched.
    expect(a.status).toBe('passive');
    expect(a.headTick).toBe(rg.u.liveTick());
    expect(rg.u.pilots.has('ann')).toBe(false);
    expect(rg.u.chains.get('a')!.horizonTick).toBe(horizon);
    expect(viewOf(rg.u, a, rg.u.live, 'bob', horizon).presence).toBe('solid');
    expect(viewOf(rg.u, a, rg.u.live, 'bob', horizon + 1).label).toBe('fatePending');
    rg.effects();
    rg.wait((horizon - rg.u.liveTick()) / TPS + 0.1);
    // At the horizon it is flown, unattended, at full fidelity: it was not removed, not frozen, and not carried past the air on its conic.
    expect(a.status).toBe('unattended');
    expect(a.headTick).toBe(horizon);
    expect(a.clockId).toBe('live');
    expect(pick(rg.effects(), 'islandOpen')).toEqual([expect.objectContaining({ clockId: 'live', tick: horizon, vesselIds: ['a'], reason: 'fate' })]);
    expect(rg.u.vessels.has('a')).toBe(true);
    // The explicit leave: no grace. The coasting ship is passive at the leave tick and its fate is the same.
    const rg2 = await rig();
    const b = ship(rg2, 'b', 'bob', falling(rg2));
    const horizon2 = rg2.u.chains.get('b')!.horizonTick!;
    expect(horizon2).toBe(horizon);
    rg2.wait((horizon2 - rg2.u.liveTick()) / TPS - lead);
    fly(rg2, 'bob', 'b');
    const leaveTick = rg2.u.liveTick();
    expect(rg2.u.leave('bob').ok).toBe(true);
    expect(b.status).toBe('passive');
    expect(b.headTick).toBe(leaveTick);
    // (The pilot is at the menu: connected, without a seat.)
    expect(rg2.u.pilots.get('bob')!.vesselId).toBeNull();
    rg2.effects();
    rg2.wait((horizon2 - rg2.u.liveTick()) / TPS + 0.1);
    expect(b.status).toBe('unattended');
    expect(b.headTick).toBe(horizon2);
    expect(pick(rg2.effects(), 'islandOpen')).toEqual([expect.objectContaining({ clockId: 'live', tick: horizon2, vesselIds: ['b'], reason: 'fate' })]);
  });

  it('a vessel is never taken from an island during contact', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    fly(rg, 'ann', 'a');
    selfReport(rg, 'a', { inContact: true });
    rg.u.leave('ann');
    const a = rg.u.vessel('a')!;
    expect(a.status).toBe('unattended');
    expect(rg.u.toPassive('a')).toBe(false);
    expect(rg.u.islandOf('a')).not.toBeNull();
  });
});

describe('U17: the lead cap', () => {
  it('no clock runs further ahead of the live clock than the cap; hold is always available', async () => {
    const rg = await rig(rulesWith({ time: { leadCap: 2 * 86400, advanceGuardBand: 3600 } }));
    ship(rg, 'a', 'ann', circular(rg.mu, 200_000_000, 0.4));
    fly(rg, 'ann', 'a');
    rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: level(100000) });
    const clock = clockOf(rg, 'ann');
    for (let i = 0; i < 20; i++) {
      rg.wait(1);
      expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeLessThanOrEqual(2 * DAY);
    }
    expect(rg.u.tickOf(clock) - rg.u.liveTick()).toBeGreaterThan(2 * DAY - 60 * TPS);
    expect(clock.rate).toBe(1);
    expect(clock.limitedBy?.kind).toBe('leadCap');
    // A jump past it is refused with the cap as the alternative; hold is still granted.
    const t = rg.u.tickOf(clock);
    expect(rg.u.timeRequest('ann', t, { kind: 'jumpToTick', tick: t + DAY })).toMatchObject({ ok: false, reason: 'Past the lead cap' });
    expect(rg.u.timeRequest('ann', t, { kind: 'hold', on: true }).ok).toBe(true);
  });
});

describe('U18: overload and holds', () => {
  it('an island that cannot hold real time leaves onto its own clock below 1x and is shown as behind; nobody else is affected; it rejoins by a jump when quiescent', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    ship(rg, 'b', 'bob', circular(rg.mu, 33_000_000, 1.2, 2));
    fly(rg, 'ann', 'a');
    fly(rg, 'bob', 'b');
    const island = rg.u.islandOf('a')!;
    rg.effects();
    // U18.behind: the island DOES leave onto a clock of its own.
    expect(rg.u.fallBehind(island.id, 0.5)).not.toBeNull();
    const own = rg.u.clocks.get(island.clockId)!;
    expect(own.behind).toBe(true);
    expect(own.rate).toBe(0.5);
    expect(own.limitedBy?.kind).toBe('held');
    expect(rg.u.pilots.get('ann')!.clockId).toBe(own.id);
    // Bob and the live clock are untouched.
    expect(rg.u.pilots.get('bob')!.clockId).toBe('live');
    expect(rg.u.live.rate).toBe(1);
    expect(pick(rg.effects(), 'notice').some((n) => n.notice === 'behind' && n.accountIds.includes('ann'))).toBe(true);
    rg.wait(10);
    expect(rg.u.liveTick() - rg.u.tickOf(own)).toBe(5 * TPS);
    // Held: the clock stands.
    rg.u.fallBehind(island.id, 0, 'terrain');
    const stood = rg.u.tickOf(own);
    rg.wait(5);
    expect(rg.u.tickOf(own)).toBe(stood);
    // It holds again, and rejoins by the one key: a jump onto the clock it left.
    rg.u.holdsAgain(island.id);
    expect(own.rate).toBe(1);
    // Offered when it is next quiescent: not while its island reports it under thrust.
    expect(selfReport(rg, 'a', { integrated: true, replan: true })).toBe(true);
    expect(rg.u.rejoinOffer('ann')).toBeNull();
    expect(selfReport(rg, 'a', { replan: true })).toBe(true);
    const offer = rg.u.rejoinOffer('ann')!;
    // (It names the clock it rejoins, request universe-directory-16: the client's request is a jump onto that clock.)
    expect(offer).toEqual({ kind: 'rejoin', toTick: rg.u.liveTick(), toClockId: 'live', label: 'REJOIN' });
    rg.u.report(island.id, island.epoch, rg.u.tickOf(own), []);
    expect(rg.u.rejoin('ann').ok).toBe(true);
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
    expect(rg.u.vessel('a')!.headTick).toBe(rg.u.liveTick());
  });
});

describe('U19: the three timer bases', () => {
  it('every duration of the rules names one base; up-time timers do not expire while the universe is down; expiry runs on the wall clock', async () => {
    for (const [path, base] of Object.entries(UNIVERSE_RULE_TIMERS)) expect(['ticks', 'upTime', 'wall'], path).toContain(base);
    expect(UNIVERSE_RULE_TIMERS['disconnect.reconnectGrace']).toBe('upTime');
    expect(UNIVERSE_RULE_TIMERS['time.readyCheckTime']).toBe('upTime');
    expect(UNIVERSE_RULE_TIMERS['pads.maxStay']).toBe('ticks');
    expect(UNIVERSE_RULE_TIMERS['expiry.craftRetention']).toBe('wall');
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 30_000_000));
    const junk = debris(rg, 'junk', circular(rg.mu, 7_300_000));
    fly(rg, 'ann', 'a');
    rg.u.socketLost('ann');
    // Two hours of outage (and a second): the reconnect grace (up-time) has not moved.
    rg.time.down(2 * 3600_000 + 1000);
    rg.u.run();
    expect(rg.u.pilots.has('ann')).toBe(true);
    // Expiry counts on the WALL clock: the debris' retention has passed while the universe was down (an outage
    // nobody has told the directory about extends nothing).
    expect(rg.u.rules.expiry.debrisRetention * 1000).toBeLessThanOrEqual(2 * 3600_000);
    expect(expiryOf(rg.u, junk).atWallMs!).toBeLessThan(rg.time.wallMs());
    rg.u.sweep();
    expect(rg.u.vessels.has('junk')).toBe(false);
    expect(rg.u.vessel('a')!.status).toBe('attended');
    rg.wait(rg.u.rules.disconnect.reconnectGrace);
    expect(rg.u.pilots.has('ann')).toBe(false);
  });

  it('an outage longer than one hour extends every expiry deadline by its length; a shorter one extends nothing', async () => {
    const rg = await rig();
    const junk = debris(rg, 'junk', circular(rg.mu, 7_300_000));
    const before = expiryOf(rg.u, junk).atWallMs!;
    expect(before).toBe(rg.time.wallMs() + rg.u.rules.expiry.debrisRetention * 1000);
    const from = rg.time.wallMs();
    rg.time.down(30 * 60_000);
    expect(rg.u.noteOutage(from, rg.time.wallMs())).toBe(false);
    expect(expiryOf(rg.u, junk).atWallMs).toBe(before);
    const from2 = rg.time.wallMs();
    rg.time.down(3 * 3600_000);
    expect(rg.u.noteOutage(from2, rg.time.wallMs())).toBe(true);
    expect(expiryOf(rg.u, junk).atWallMs).toBe(before + 3 * 3600_000);
    // The sweep after the outage does not remove what the outage alone would have aged out.
    rg.u.sweep();
    expect(rg.u.vessels.has('junk')).toBe(true);
    rg.time.down(rg.u.rules.expiry.debrisRetention * 1000);
    rg.u.sweep();
    expect(rg.u.vessels.has('junk')).toBe(false);
  });
});
