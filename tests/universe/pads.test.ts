/**
 * Pads and time: the timetable, class limits, the hold of an unflown seat, the
 * stay cap, clearance and safing, the keep-out, the pad's disconnect grace, range safety, cohort slots, THE
 * VISIBLE LAUNCH QUEUE with its honest estimate, and the launch-slot model run (the formula against the data).
 */
import { describe, expect, it } from 'vitest';
import type { PadClass } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import { classOf, earliestCohortSlot, liveWait, padsOf, plannedFree, queuePlan, usablePads, withdrawPad } from '@/universe/pads';
import { recoverResting } from '@/universe/range';
import type { PadRec, VehicleFacts } from '@/universe/records';
import { PadTimetable } from '@/universe/timetable';
import { TPS, pick, rig, rulesWith, type Rig } from './fixtures';

const FACTS: Record<PadClass, VehicleFacts> = {
  light: { vehicleId: 'light-test', massKg: 50_000, diameter: 2, radius: 15, command: true },
  medium: { vehicleId: 'medium-test', massKg: 500_000, diameter: 8, radius: 30, command: true },
  heavy: { vehicleId: 'heavy-test', massKg: 2_500_000, diameter: 9.4, radius: 55, command: true },
};

/** The site with the most pads, and its pads by class. */
function siteOf(rg: Rig): { siteId: string; byClass: Record<PadClass, string[]>; count: number } {
  const pads = [...padsOf(rg.u).values()];
  const counts = new Map<string, number>();
  for (const p of pads) counts.set(p.siteId, (counts.get(p.siteId) ?? 0) + 1);
  const siteId = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
  const byClass: Record<PadClass, string[]> = { light: [], medium: [], heavy: [] };
  for (const p of pads) if (p.siteId === siteId) byClass[p.class].push(p.padId);
  return { siteId, byClass, count: counts.get(siteId)! };
}

const request = (siteId: string, pad: string, slot: SpawnRequest['slot'] = { kind: 'live' }): SpawnRequest => ({ vehicleId: 'x', site: siteId, pad, slot, name: 'Test' });

let reqId = 0;
function launch(rg: Rig, accountId: string, siteId: string, pad: string, cls: PadClass = 'light', slot: SpawnRequest['slot'] = { kind: 'live' }) {
  rg.u.connect(accountId);
  return rg.u.spawn(accountId, ++reqId, request(siteId, pad, slot), FACTS[cls]);
}

describe('the timetable of a pad', () => {
  it('holds non-overlapping tick intervals; an interval grows only into free ticks', () => {
    const t = new PadTimetable();
    const who = { vesselId: null, accountId: null, clockId: 'live' };
    const a = t.book(1000, 100, who);
    expect(t.isFree(1050, 10)).toBe(false);
    expect(t.isFree(900, 100)).toBe(true);
    expect(t.isFree(901, 100)).toBe(false);
    expect(t.isFree(1100, 100)).toBe(true);
    expect(() => t.book(1099, 5, who)).toThrow();
    const b = t.book(1300, 100, who);
    expect(t.firstFree(950, 100)).toBe(1100);
    expect(t.firstFree(950, 250)).toBe(1400);
    // The first interval may stay longer, but never into the second.
    expect(t.setEnd(a, 1250)).toBe(1250);
    expect(t.setEnd(a, 1500)).toBe(1300);
    expect(t.at(1299)).toBe(a);
    expect(t.at(1300)).toBe(b);
    expect(t.nextAfter(1000)).toBe(b);
    expect(t.consistent()).toBe(true);
  });
});

describe('a spawn is a pad and a tick', () => {
  it('seats the pilot on the live clock at the live tick, on the pad asked for, and books one planning cycle', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.light[0]!;
    const answer = launch(rg, 'ann', siteId, pad);
    expect(answer).toMatchObject({ state: 'seated', clockId: 'live', siteId, padId: pad });
    if (answer.state !== 'seated') return;
    const rec = rg.u.vessel(answer.vesselId)!;
    expect(rec.status).toBe('attended');
    expect(rec.landed).toBe(true);
    expect(rec.pad).toBe(`${siteId}/${pad}`);
    expect(rec.crafts[0]).toMatchObject({ ownerId: 'ann', name: 'Test' });
    const table = padsOf(rg.u).get(`${siteId}/${pad}`)!.timetable;
    expect(table.intervals).toHaveLength(1);
    expect(table.intervals[0]).toMatchObject({ fromTick: rg.u.liveTick(), toTick: rg.u.liveTick() + rg.u.rules.pads.meanCycle * TPS, accountId: 'ann', phase: 'reserved' });
    expect(rg.u.padStates(siteId).find((p) => p.padId === pad)).toMatchObject({ state: 'reserved', accountId: 'ann', vesselId: answer.vesselId });
    // Inside a launch range the clock is at 1x (U6): on the live clock anyway.
    expect(rg.u.live.members.get('ann')!.bound).toBe(true);
  });

  it('a pad hosts its class and anything smaller; a vehicle no class takes is refused; mass and diameter limits are rules data', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    expect(classOf(rg.u, FACTS.light)).toBe('light');
    expect(classOf(rg.u, FACTS.medium)).toBe('medium');
    expect(classOf(rg.u, FACTS.heavy)).toBe('heavy');
    expect(usablePads(rg.u, siteId, FACTS.heavy).map((p) => p.class)).toEqual(byClass.heavy.map(() => 'heavy'));
    expect(usablePads(rg.u, siteId, FACTS.light)).toHaveLength(byClass.light.length + byClass.medium.length + byClass.heavy.length);
    // A heavy vehicle asked onto a light pad is put on a heavy one.
    const heavy = launch(rg, 'hal', siteId, byClass.light[0]!, 'heavy');
    expect(heavy.state).toBe('seated');
    expect(heavy.state === 'seated' && byClass.heavy.includes(heavy.padId)).toBe(true);
    const tooBig: VehicleFacts = { ...FACTS.heavy, massKg: rg.u.rules.pads.classLimits.heavy.maxLiftoffMass + 1 };
    rg.u.connect('big');
    expect(rg.u.spawn('big', 99, request(siteId, byClass.heavy[0]!), tooBig)).toMatchObject({ state: 'refused', reason: 'No pad class takes this vehicle' });
    // The limits come from the rules document.
    const strict = await rig(rulesWith({ pads: { classLimits: { light: { maxLiftoffMass: 10, maxDiameter: 1 }, medium: { maxLiftoffMass: 20, maxDiameter: 2 }, heavy: { maxLiftoffMass: 30, maxDiameter: 3 } } } }));
    expect(classOf(strict.u, FACTS.light)).toBeNull();
  });

  it('a seat the session has not flown to is held for reservationHold of up-time, then rolled back, the pad freed and the session told', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const answer = launch(rg, 'ann', siteId, byClass.light[0]!);
    if (answer.state !== 'seated') throw new Error('not seated');
    rg.effects();
    rg.wait(rg.u.rules.pads.reservationHold - 1);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    // Up-time: an outage does not count.
    rg.time.down(40_000);
    rg.u.run();
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    rg.wait(1);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(false);
    const fx = rg.effects();
    expect(pick(fx, 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId, padId: byClass.light[0], reason: 'rolledBack' }]);
    expect(pick(fx, 'removed')).toContainEqual(expect.objectContaining({ vesselId: answer.vesselId, reason: 'rolledBack' }));
    expect(rg.u.pilots.get('ann')!.vesselId).toBeNull();
    expect(rg.u.padStates(siteId).find((p) => p.padId === byClass.light[0])!.state).toBe('free');
    // Rolled back, not expired, and no debris: nothing passive was left behind.
    expect(rg.u.passiveCount).toBe(0);
  });

  it('maxStay starts when the session flies to the craft: 300 s of the pad\'s clock, one extension while engines run, an up-time cap that only rolls back', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const answer = launch(rg, 'ann', siteId, byClass.light[0]!);
    if (answer.state !== 'seated') throw new Error('not seated');
    rg.wait(60);
    rg.u.noteInput('ann', rg.u.liveTick());
    expect(rg.u.pilots.get('ann')!.flown).toBe(true);
    expect(rg.u.padStates(siteId).find((p) => p.padId === byClass.light[0])!.state).toBe('occupied');
    // The hold no longer applies; the stay runs from the moment it was flown to.
    rg.wait(rg.u.rules.pads.maxStay - 1);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    // Engines run at the deadline: one extension.
    const island = rg.u.islandOf(answer.vesselId)!;
    const rec = rg.u.vessel(answer.vesselId)!;
    rg.u.report(island.id, island.epoch, rg.u.liveTick(), [{ vesselId: rec.id, bodyId: rec.bodyId, landed: true, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: 0, y: 0, z: 0 }, integrated: true, inContact: true, softCapture: false, replan: false }]);
    rg.wait(2);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    rg.wait(rg.u.rules.pads.stayExtension - 3);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    rg.effects();
    rg.wait(2);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(false);
    expect(pick(rg.effects(), 'padReleased')[0]).toMatchObject({ reason: 'rolledBack' });
    // The up-time cap: while the pad's clock stands (the live clock held in a resume window) the stay of ticks
    // never ends; `maxStayUpTime` of up-time does, and it can only roll back.
    const held = await rig(rulesWith({ pads: { maxStayUpTime: 30 }, time: { resumeWindowBuildChange: 90 } }));
    const there = siteOf(held);
    const seated = launch(held, 'bea', there.siteId, there.byClass.light[0]!);
    if (seated.state !== 'seated') throw new Error('not seated');
    held.u.noteInput('bea', held.u.liveTick());
    held.u.resume(held.u.liveTick(), true);
    const stood = held.u.liveTick();
    held.wait(29);
    expect(held.u.liveTick()).toBe(stood);
    expect(held.u.vessels.has(seated.vesselId)).toBe(true);
    held.effects();
    held.wait(2);
    expect(held.u.liveTick()).toBe(stood);
    expect(held.u.vessels.has(seated.vesselId)).toBe(false);
    expect(pick(held.effects(), 'padReleased')[0]).toMatchObject({ accountId: 'bea', reason: 'rolledBack' });
  });

  it('the pad is free again after clearance and 20 s of safing, and wreckage inside the keep-out radius is removed then', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const padId = byClass.light[0]!;
    const pad = padsOf(rg.u).get(`${siteId}/${padId}`)!;
    const answer = launch(rg, 'ann', siteId, padId);
    if (answer.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    rg.wait(100);
    // A piece of wreckage lies 100 m from the pad.
    rg.u.addPassive({ id: 'wreck', kind: 'wreck', crafts: [], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude + 100 / 6_371_000, y: pad.longitude, z: 0 }, v: { x: 0, y: 0, z: 0 }, radius: 2, massKg: 900 });
    // It lies beside the mount: the pad is not closed by it.
    expect(rg.u.padStates(siteId).find((p) => p.padId === padId)!.state).toBe('occupied');
    const clearTick = rg.u.liveTick();
    expect(rg.u.padCleared(answer.vesselId, clearTick)).toBe(true);
    expect(rg.u.vessel(answer.vesselId)!.pad).toBeNull();
    const table = pad.timetable;
    expect(table.intervals[0]).toMatchObject({ phase: 'safing', toTick: clearTick + rg.u.rules.pads.safingTime * TPS });
    rg.wait(rg.u.rules.pads.safingTime - 1);
    expect(rg.u.vessels.has('wreck')).toBe(true);
    rg.effects();
    rg.wait(1);
    expect(rg.u.vessels.has('wreck')).toBe(false);
    expect(pick(rg.effects(), 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId, padId, reason: 'cleared' }]);
    expect(rg.u.padStates(siteId).find((p) => p.padId === padId)!.state).toBe('free');
    // The interval that was used is exactly dwell + safing, in ticks.
    expect(launch(rg, 'bob', siteId, padId).state).toBe('seated');
    expect(table.consistent()).toBe(true);
  });

  it('pad safing does not act on a reserved wreck: its removal waits for the release (28.2: pad safing arriving during a reservation)', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.light[0]!}`)!;
    const answer = launch(rg, 'bob', siteId, pad.padId);
    if (answer.state !== 'seated') throw new Error('not seated');
    rg.u.noteInput('bob', rg.u.liveTick());
    // A wreck comes to rest inside the keep-out radius, and a recovery craft beside it has reserved it.
    const landed = (id: string, ownerId: string | null, east: number, command: boolean) =>
      rg.u.addPassive({ id, kind: command ? 'ship' : 'wreck', crafts: [{ craftId: id, parent: null, ownerId, vehicleId: 'meridian-lunar', name: id, command, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude, y: pad.longitude + east, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius: 4, massKg: 5000 });
    landed('wreck', null, 2e-6, false);
    landed('crane', 'cat', 6e-6, true);
    rg.u.connect('cat');
    expect(rg.u.attach('cat', 'crane').ok).toBe(true);
    const island = rg.u.islandOf('crane')!;
    expect(rg.u.admit(island.id, 'wreck').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'wreck').ok).toBe(true);
    // The vehicle clears the pad; safing runs and finds the reserved wreck.
    expect(rg.u.padCleared(answer.vesselId, rg.u.liveTick())).toBe(true);
    rg.wait(rg.u.rules.pads.safingTime + 1);
    expect(rg.u.padStates(siteId).find((p) => p.padId === pad.padId)!.state).not.toBe('safing');
    expect(rg.u.vessels.has('wreck')).toBe(true);
    expect(rg.u.vessel('wreck')!.reservation).toMatchObject({ islandId: island.id });
    expect(rg.u.deferred.get('wreck')).toEqual([{ kind: 'safing', reason: 'recovered' }]);
    rg.effects();
    // Released: the wreck is recovered then.
    expect(rg.u.release(island.id, 'wreck')).toBe(true);
    expect(rg.u.vessels.has('wreck')).toBe(false);
    expect(pick(rg.effects(), 'removed')).toContainEqual(expect.objectContaining({ vesselId: 'wreck', reason: 'recovered' }));
  });

  it('wreckage at rest inside a keep-out is cleared after 60 s of ticks; a craft parked there stays', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.medium[0]}`)!;
    const beside = (id: string, crafts: Parameters<Rig['u']['addPassive']>[0]['crafts']) =>
      rg.u.addPassive({ id, kind: crafts.length > 0 ? 'ship' : 'wreck', crafts, tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude, y: pad.longitude + 200 / 6_371_000, z: 0 }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 4000 });
    beside('stage', []);
    beside('jeep', [{ craftId: 'jeep', parent: null, ownerId: 'ann', vehicleId: 'jeep-test', name: 'Jeep', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: 0 }]);
    rg.wait(rg.u.rules.pads.restRecoveryTime - 1);
    expect(recoverResting(rg.u)).toEqual([]);
    rg.wait(1);
    expect(recoverResting(rg.u)).toEqual(['stage']);
    expect(rg.u.vessels.has('stage')).toBe(false);
    expect(rg.u.vessels.has('jeep')).toBe(true);
    expect(rg.u.padStates(siteId).find((p) => p.padId === pad.padId)!.state).toBe('free');
  });

  it('a craft nobody has flown to is rolled back 60 s of up-time after its pilot lost the connection; pad dwell does not expire across a 40 s outage', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const answer = launch(rg, 'ann', siteId, byClass.light[0]!);
    if (answer.state !== 'seated') throw new Error('not seated');
    rg.wait(10);
    rg.u.socketLost('ann');
    rg.wait(rg.u.rules.pads.disconnectGrace - 5);
    // The universe is down for 40 s: neither the grace nor the dwell moves.
    const live = rg.u.liveTick();
    rg.time.down(40_000);
    rg.u.run();
    expect(rg.u.liveTick()).toBe(live);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    rg.wait(4);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(true);
    rg.wait(1);
    expect(rg.u.vessels.has(answer.vesselId)).toBe(false);
    // A pilot who comes back in time keeps the rocket.
    const again = launch(rg, 'bob', siteId, byClass.light[1]!);
    if (again.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('bob');
    rg.u.socketLost('bob');
    rg.wait(30);
    rg.u.socketBack('bob');
    rg.wait(60);
    expect(rg.u.vessels.has(again.vesselId)).toBe(true);
  });

  it('range safety: a failed launch that falls on a pad where another vehicle stands is warned, then destroyed, as a journaled input', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const answer = launch(rg, 'ann', siteId, byClass.light[0]!);
    if (answer.state !== 'seated') throw new Error('not seated');
    const other = padsOf(rg.u).get(`${siteId}/${byClass.light[1]}`)!;
    const own = padsOf(rg.u).get(`${siteId}/${byClass.light[0]}`)!;
    const on = (pad: typeof other) => ({ latitude: pad.latitude, longitude: pad.longitude });
    const look = (altitude: number, falling: boolean, at: typeof other) => rg.u.rangeSafety(answer.vesselId, altitude, falling, on(at));
    const warnings = () => pick(rg.effects(), 'notice').filter((n) => n.notice === 'range');
    rg.effects();
    // Nothing stands on the other pad: there is nothing to protect.
    expect(look(1000, true, other)).toBe(false);
    expect(warnings()).toEqual([]);
    expect(launch(rg, 'bob', siteId, other.padId).state).toBe('seated');
    rg.effects();
    // Its own pad does not count; above the altitude the range does not act.
    expect(look(1000, true, own)).toBe(false);
    expect(look(rg.u.rules.pads.rangeSafetyAltitude + 1, true, other)).toBe(false);
    expect(warnings()).toEqual([]);
    // On its way up its impact point sweeps over the pad: it is left alone and told nothing.
    expect(look(1000, false, other)).toBe(false);
    rg.wait(rg.u.rules.pads.rangeWarning + 1);
    expect(look(1000, false, other)).toBe(false);
    expect(warnings()).toEqual([]);
    expect(look(1000, true, other)).toBe(false);
    expect(warnings()).toEqual([expect.objectContaining({ accountIds: ['ann'] })]);
    // It turns away in time: the next warning is a new one, with its own time.
    expect(look(1000, true, own)).toBe(false);
    expect(look(1000, true, other)).toBe(false);
    expect(warnings()).toHaveLength(1);
    rg.wait(rg.u.rules.pads.rangeWarning);
    const island = rg.u.islandOf(answer.vesselId)!;
    const rec = rg.u.vessel(answer.vesselId)!;
    rg.u.report(island.id, island.epoch, rg.u.liveTick(), [{ vesselId: rec.id, bodyId: rec.bodyId, landed: true, r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: 0, y: 0, z: 0 }, integrated: true, inContact: true, softCapture: false, replan: false }]);
    expect(look(1000, true, other)).toBe(true);
    const fx = rg.effects();
    expect(pick(fx, 'islandInput').map((e) => e.input)).toEqual([expect.objectContaining({ kind: 'destruct', vesselId: answer.vesselId })]);
    expect(pick(fx, 'notice')[0]).toMatchObject({ notice: 'range', accountIds: ['ann'] });
    rg.u.flush();
    expect(rg.storage.writes('journal').some((w) => (w.row.input as { kind: string }).kind === 'destruct')).toBe(true);
  });
});

describe('a craft parked by a pad', () => {
  const RADIUS = 6_371_000;
  const park = (rg: Rig, pad: PadRec, id: string, north: number, radius = 3, over: Pick<Partial<Parameters<Rig['u']['addPassive']>[0]>, 'tick' | 'foot'> = {}) =>
    rg.u.addPassive({ id, kind: 'ship', crafts: [{ craftId: id, parent: null, ownerId: 'own', vehicleId: 'jeep-test', name: id, command: true, station: false, advanceLimit: 0, abandonedBy: null, joinedTick: 0 }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude + north / RADIUS, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius, massKg: 900, ...over });
  const apart = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, (a.y - b.y) * Math.cos(a.x)) * RADIUS;

  it('is towed by a launch that counts on the live clock, and stays in its place and its time for one that counts days ahead', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.light[0]}`)!;
    rg.u.connect('own');
    const jeep = park(rg, pad, 'jeep', 30);
    const from = { x: jeep.x, y: jeep.y };
    const ahead = launch(rg, 'ann', siteId, pad.padId, 'light', { kind: 'cohort', tick: rg.u.liveTick() + 10 * 86400 * TPS });
    if (ahead.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    rg.effects();
    const tick = rg.u.tickOf(rg.u.clocks.get(ahead.clockId)!);
    rg.u.padAction(ahead.vesselId, tick, true, false, false);
    rg.u.padAction(ahead.vesselId, tick + TPS, true, false, true);
    expect(apart(jeep, from)).toBe(0);
    expect(jeep.headTick).toBeLessThanOrEqual(rg.u.liveTick());
    expect(rg.u.attach('own', 'jeep')).toMatchObject({ ok: true, clockId: 'live' });
    expect(pick(rg.effects(), 'notice')).toEqual([]);
    rg.u.leave('own');
    const now = launch(rg, 'bob', siteId, pad.padId);
    if (now.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('bob');
    rg.u.padAction(now.vesselId, rg.u.liveTick(), true, false, false);
    expect(apart(jeep, { x: pad.latitude, y: pad.longitude })).toBeGreaterThan(pad.towRadius);
    expect(jeep.headTick).toBeLessThanOrEqual(rg.u.liveTick());
  });

  for (const [how, foot, towed] of [
    ['touches a rocket on its pad from the side is towed', (id: string) => ({ on: [], by: [id] }), true],
    ['stands on a rocket on its pad stays there', (id: string) => ({ on: [id], by: [] }), false],
  ] as const)
    it(`one that ${how}, and the rocket's pilot keeps the seat`, async () => {
      const rg = await rig();
      const { siteId, byClass } = siteOf(rg);
      const pad = padsOf(rg.u).get(`${siteId}/${byClass.light[0]}`)!;
      const rocket = launch(rg, 'ann', siteId, pad.padId);
      if (rocket.state !== 'seated') throw new Error('not seated');
      rg.u.flownTo('ann');
      const jeep = park(rg, pad, 'jeep', 3, 3, { foot: { reach: new Array<number>(8).fill(3), ...foot(rocket.vesselId) } });
      const was = { x: jeep.x, y: jeep.y };
      for (let s = 0; s < rg.u.rules.pads.restRecoveryTime + 3; s++) {
        rg.wait(1);
        rg.u.recoverResting();
      }
      expect(rg.u.pilots.get('ann')!.vesselId).toBe(rocket.vesselId);
      expect(rg.u.vessel(rocket.vesselId)).toMatchObject({ pad: pad.key, landed: true });
      expect(pick(rg.effects(), 'towed').map((e) => e.vesselId)).toEqual(towed ? ['jeep'] : []);
      expect(apart(jeep, was) > 0).toBe(towed);
    });

  it('wide ones are parked clear of each other', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.heavy[0]}`)!;
    const wide = [park(rg, pad, 'a', 10, 20), park(rg, pad, 'b', -35, 20), park(rg, pad, 'c', 30, 3), park(rg, pad, 'd', 35, 31)];
    rg.wait(rg.u.rules.pads.restRecoveryTime + 1);
    expect(rg.u.recoverResting().sort()).toEqual(['a', 'b', 'c', 'd']);
    for (const [i, one] of wide.entries()) {
      expect(apart(one, { x: pad.latitude, y: pad.longitude })).toBeGreaterThan(pad.towRadius);
      for (const other of wide.slice(i + 1)) expect(apart(one, other)).toBeGreaterThan(one.radius + other.radius);
    }
  });

  it('three days ahead it comes home to its place beside a tall vehicle that stands on the pad, and not into the vehicle itself', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.heavy[0]}`)!;
    expect(launch(rg, 'ann', siteId, pad.padId, 'heavy').state).toBe('seated');
    const later = rg.u.liveTick() + 3 * 86400 * TPS;
    const beside = park(rg, pad, 'beside', 45, 3, { tick: later });
    const inside = park(rg, pad, 'inside', 5, 3, { tick: later });
    rg.u.connect('own');
    rg.wait(1);
    expect(beside.headTick).toBeLessThanOrEqual(rg.u.liveTick());
    expect(inside.headTick).toBe(later);
  });

  it('a tall one that was towed takes no more of the parking row than it covers: another comes home right beside it', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.light[0]}`)!;
    const tall = park(rg, pad, 'tall', 5, 20, { foot: { reach: new Array<number>(8).fill(3), on: [], by: [] } });
    rg.wait(rg.u.rules.pads.restRecoveryTime + 1);
    expect(rg.u.recoverResting()).toEqual(['tall']);
    const next = park(rg, pad, 'next', (tall.x - pad.latitude) * RADIUS + 10, 3, { tick: rg.u.liveTick() + 3 * 86400 * TPS });
    next.y = tall.y;
    rg.u.connect('own');
    rg.wait(1);
    expect(next.headTick).toBeLessThanOrEqual(rg.u.liveTick());
  });
});

describe('cohort slots', () => {
  it('a cohort slot seats the pilot on the cohort clock of its bucket; everyone in a bucket shares one clock', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const bucket = rg.u.rules.time.cohortBucket * TPS;
    const a = launch(rg, 'ann', siteId, byClass.light[0]!, 'light', { kind: 'cohort', tick: rg.u.liveTick() + 3 * bucket });
    const b = launch(rg, 'bob', siteId, byClass.light[1]!, 'light', { kind: 'cohort', tick: rg.u.liveTick() + 3 * bucket + 40 });
    expect(a).toMatchObject({ state: 'seated', clockId: 'cohort:3' });
    expect(b).toMatchObject({ state: 'seated', clockId: 'cohort:3' });
    const clock = rg.u.clocks.get('cohort:3')!;
    expect(clock.kind).toBe('cohort');
    expect(clock.members.get('ann')!.bound).toBe(true);
    // The pad's interval is on the pad's own clock, at the cohort's tick: the live clock finds it taken there.
    const table = padsOf(rg.u).get(`${siteId}/${byClass.light[0]}`)!.timetable;
    expect(table.intervals[0]!.fromTick).toBe(rg.u.liveTick() + 3 * bucket);
    expect(table.isFree(rg.u.liveTick(), rg.u.rules.pads.meanCycle * TPS)).toBe(true);
    // Beyond the cohort horizon there is no slot.
    rg.u.connect('cat');
    expect(rg.u.spawn('cat', 77, request(siteId, byClass.light[2]!, { kind: 'cohort', tick: rg.u.liveTick() + rg.u.rules.time.cohortHorizon * TPS + 2 * bucket }), FACTS.light)).toMatchObject({ state: 'refused', reason: 'No such launch slot' });
  });

  it('the earliest cohort slot is the first bucket in which a usable pad is free; none inside the horizon is said so', async () => {
    const rg = await rig(rulesWith({ time: { cohortHorizon: 900 } }));
    const { siteId, byClass } = siteOf(rg);
    const heavy = byClass.heavy.length;
    for (let i = 0; i < heavy; i++) expect(launch(rg, `h${i}`, siteId, byClass.heavy[i]!, 'heavy').state).toBe('seated');
    // Every heavy pad is taken on the live clock: the wait is one cycle, and the first cohort bucket is free.
    expect(liveWait(rg.u, siteId, FACTS.heavy)).toBe(rg.u.rules.pads.meanCycle);
    expect(liveWait(rg.u, siteId, FACTS.light)).toBe(0);
    expect(earliestCohortSlot(rg.u, siteId, FACTS.heavy)).toMatchObject({ k: 1 });
    // Fill every bucket of the (three-bucket) horizon: nothing is offered beyond it.
    const buckets = Math.floor(rg.u.rules.time.cohortHorizon / rg.u.rules.time.cohortBucket);
    let n = 0;
    for (let k = 1; k <= buckets; k++) {
      for (let i = 0; i < heavy; i++) {
        const tick = rg.u.liveTick() + k * rg.u.rules.time.cohortBucket * TPS;
        expect(launch(rg, `c${n++}`, siteId, byClass.heavy[i]!, 'heavy', { kind: 'cohort', tick }).state).toBe('seated');
      }
    }
    expect(earliestCohortSlot(rg.u, siteId, FACTS.heavy)).toBeNull();
    expect(earliestCohortSlot(rg.u, siteId, FACTS.light)).not.toBeNull();
  });
});

describe('the visible launch queue', () => {
  /** Every heavy pad of the site taken on the live clock; returns the accounts seated. */
  async function fullHeavy(): Promise<{ rg: Rig; siteId: string; heavy: string[]; seated: { accountId: string; vesselId: string }[] }> {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const seated: { accountId: string; vesselId: string }[] = [];
    byClass.heavy.forEach((pad, i) => {
      const a = launch(rg, `h${i}`, siteId, pad, 'heavy');
      if (a.state !== 'seated') throw new Error('not seated');
      rg.u.flownTo(`h${i}`);
      seated.push({ accountId: `h${i}`, vesselId: a.vesselId });
    });
    rg.effects();
    return { rg, siteId, heavy: byClass.heavy, seated };
  }

  it('a request whose class has no free pad WAITS: it is neither refused nor moved to another clock; the session is told its place and an estimate', async () => {
    const { rg, siteId, heavy } = await fullHeavy();
    const q1 = launch(rg, 'q1', siteId, heavy[0]!, 'heavy');
    expect(q1).toMatchObject({ state: 'queued', position: 1, padClass: 'heavy' });
    const q2 = launch(rg, 'q2', siteId, heavy[0]!, 'heavy');
    expect(q2).toMatchObject({ state: 'queued', position: 2 });
    const told = pick(rg.effects(), 'spawnQueued');
    expect(told.map((t) => [t.accountId, t.position])).toEqual([['q1', 1], ['q2', 2]]);
    expect(rg.u.pilots.get('q1')!.clockId).toBeNull();
    // A session has one spawn in flight.
    expect(rg.u.spawn('q1', 500, request(siteId, heavy[0]!), FACTS.heavy)).toMatchObject({ state: 'refused', reason: 'A launch request of this session is already waiting' });
    // A light vehicle is not in that queue: it has other pads.
    expect(launch(rg, 'lite', siteId, heavy[0]!, 'light').state).toBe('seated');
  });

  it('the estimate is honest: never less than the timetable allows, and later for a later place', async () => {
    const { rg, siteId, heavy } = await fullHeavy();
    const cycle = rg.u.rules.pads.meanCycle;
    const answers = [];
    for (let i = 0; i < heavy.length * 2 + 1; i++) answers.push(launch(rg, `q${i}`, siteId, heavy[0]!, 'heavy'));
    const live = rg.u.liveTick();
    // The earliest tick the timetable plans a heavy pad free at: one planning cycle from the seats.
    let earliest = Infinity;
    for (const pad of usablePads(rg.u, siteId, FACTS.heavy)) earliest = Math.min(earliest, plannedFree(rg.u, pad, live));
    const floor = (earliest - live) / TPS;
    expect(floor).toBe(cycle);
    expect(liveWait(rg.u, siteId, FACTS.heavy)).toBe(cycle);
    let last = 0;
    answers.forEach((a, i) => {
      if (a.state !== 'queued') throw new Error('not queued');
      expect(a.position).toBe(i + 1);
      expect(a.etaSeconds).toBeGreaterThanOrEqual(floor);
      expect(a.etaSeconds).toBeGreaterThanOrEqual(last);
      // The i-th request waits for the pads to cycle floor(i / pads) more times.
      expect(a.etaSeconds).toBe(cycle * (1 + Math.floor(i / heavy.length)));
      last = a.etaSeconds;
    });
    // The plan the estimate comes from never puts two requests in one slot.
    const plan = [...queuePlan(rg.u, siteId, 'live').values()].map((p) => p.tick).sort((a, b) => a - b);
    for (let i = heavy.length; i < plan.length; i++) expect(plan[i]! - plan[i - heavy.length]!).toBeGreaterThanOrEqual(cycle * TPS);
    // A vehicle that overstays its planning cycle (lead decision F12, which replaces D13's "a safing from now"):
    // the pad is planned free at the END OF WHAT IS BOOKED, the stay cap and the safing after it, and the plan says why.
    rg.effects();
    rg.wait(cycle + 30);
    const lateLive = rg.u.liveTick();
    const first = queuePlan(rg.u, siteId, 'live');
    const soonest = Math.min(...[...first.values()].map((p) => p.tick));
    const p = rg.u.rules.pads;
    expect(soonest - lateLive).toBe((p.maxStay + p.safingTime - (cycle + 30)) * TPS);
    expect([...first.values()][0]!.delay).toEqual({ kind: 'padOccupied', seconds: p.maxStay + p.safingTime - (cycle + 30) - p.safingTime });
    // Every waiting request was told so when its first quote's time came, with the reason.
    const again = pick(rg.effects(), 'spawnQueued');
    expect(again.length).toBeGreaterThanOrEqual(heavy.length);
    expect(again.every((m) => m.reason !== null && m.reason.kind === 'padOccupied')).toBe(true);
  });

  it('a pad that frees seats the first in the queue; the others are told their new place; a cancel ends a request', async () => {
    const { rg, siteId, heavy, seated } = await fullHeavy();
    launch(rg, 'q1', siteId, heavy[0]!, 'heavy');
    launch(rg, 'q2', siteId, heavy[0]!, 'heavy');
    launch(rg, 'q3', siteId, heavy[0]!, 'heavy');
    rg.effects();
    // q2 leaves the queue: q3 moves up.
    expect(rg.u.cancelSpawn('q2')).toBe(true);
    let fx = rg.effects();
    expect(pick(fx, 'seatResult')).toEqual([expect.objectContaining({ accountId: 'q2', ok: false, reason: 'The launch request was withdrawn by the player' })]);
    expect(pick(fx, 'spawnQueued')).toEqual([expect.objectContaining({ accountId: 'q3', position: 2 })]);
    expect(rg.u.cancelSpawn('q2')).toBe(false);
    // The first rocket clears its pad: after safing q1 is seated there, q3 is next.
    rg.wait(100);
    rg.u.padCleared(seated[0]!.vesselId, rg.u.liveTick());
    rg.wait(rg.u.rules.pads.safingTime);
    fx = rg.effects();
    expect(pick(fx, 'seatResult')).toEqual([expect.objectContaining({ accountId: 'q1', ok: true, clockId: 'live' })]);
    expect(rg.u.pilots.get('q1')!.vesselId).not.toBeNull();
    expect(pick(fx, 'spawnQueued').at(-1)).toMatchObject({ accountId: 'q3', position: 1 });
    // A cancel that loses the race against the seat does not undo it.
    expect(rg.u.cancelSpawn('q1')).toBe(false);
    expect(rg.u.pilots.get('q1')!.vesselId).not.toBeNull();
  });

  it('the place belongs to the session: a resume inside the grace keeps it and is told again; lost past the grace, or taken over, it is dropped', async () => {
    const { rg, siteId, heavy } = await fullHeavy();
    launch(rg, 'q1', siteId, heavy[0]!, 'heavy');
    launch(rg, 'q2', siteId, heavy[0]!, 'heavy');
    rg.effects();
    rg.u.socketLost('q1');
    rg.wait(30);
    rg.u.socketBack('q1');
    expect(pick(rg.effects(), 'spawnQueued')).toContainEqual(expect.objectContaining({ accountId: 'q1', position: 1 }));
    // Lost past the grace.
    rg.u.socketLost('q1');
    rg.wait(rg.u.rules.disconnect.reconnectGrace + 1);
    let fx = rg.effects();
    expect(pick(fx, 'seatResult')).toContainEqual(expect.objectContaining({ accountId: 'q1', ok: false, reason: 'The session ended' }));
    expect(pick(fx, 'spawnQueued')).toContainEqual(expect.objectContaining({ accountId: 'q2', position: 1 }));
    // Taken over by a second tab: a new session, which does not inherit the waiting request.
    rg.u.connect('q2', 'Q2', 'another-tab');
    fx = rg.effects();
    expect(pick(fx, 'seatResult')).toContainEqual(expect.objectContaining({ accountId: 'q2', ok: false }));
    expect(rg.u.queue).toHaveLength(0);
  });

  it('a freed heavy pad goes to the heavy queue first, as the requests came; a withdrawn pad refuses what no other pad takes', async () => {
    const rg = await rig();
    const { siteId } = siteOf(rg);
    // Fill every pad of the site with light vehicles, then queue a light and a heavy request (the light one first).
    const all = [...padsOf(rg.u).values()].filter((p) => p.siteId === siteId);
    const seated: string[] = [];
    all.forEach((p, i) => {
      const a = launch(rg, `l${i}`, siteId, p.padId, 'light');
      if (a.state !== 'seated') throw new Error('not seated');
      rg.u.flownTo(`l${i}`);
      seated.push(a.vesselId);
    });
    expect(launch(rg, 'lightQ', siteId, all[0]!.padId, 'light').state).toBe('queued');
    expect(launch(rg, 'heavyQ', siteId, all[0]!.padId, 'heavy').state).toBe('queued');
    rg.effects();
    const heavyIndex = all.findIndex((p) => p.class === 'heavy');
    rg.wait(60);
    rg.u.padCleared(seated[heavyIndex]!, rg.u.liveTick());
    rg.wait(rg.u.rules.pads.safingTime);
    const results = pick(rg.effects(), 'seatResult');
    expect(results).toEqual([expect.objectContaining({ accountId: 'heavyQ', ok: true })]);
    expect(rg.u.queue.map((q) => q.accountId)).toEqual(['lightQ']);
    // Every heavy pad withdrawn: a waiting heavy request has no pad left and is refused with the reason.
    expect(launch(rg, 'heavyQ2', siteId, all[0]!.padId, 'heavy').state).toBe('queued');
    for (const p of all.filter((x) => x.class === 'heavy')) withdrawPad(rg.u, siteId, p.padId);
    expect(pick(rg.effects(), 'seatResult')).toContainEqual(expect.objectContaining({ accountId: 'heavyQ2', ok: false, reason: 'The pad was withdrawn and no other pad of the site takes the vehicle' }));
  });
});

describe('launch slots: the model run (the formula against the data)', () => {
  it('sustained: through the real spawn path a saturated complex seats pads x 3600 / cycle launches per wall hour', async () => {
    const rg = await rig();
    const pads = [...padsOf(rg.u).values()];
    const cycle = rg.u.rules.pads.meanCycle;
    const safing = rg.u.rules.pads.safingTime;
    const expected = (pads.length * 3600) / cycle;
    expect(pads.length).toBe(Object.values(rg.defs.sites).reduce((n, s) => n + s.pads.length, 0));
    let account = 0;
    let seats = 0;
    const flying = new Map<string, { vesselId: string; clearAt: number; accountId: string }>();
    const seat = (accountId: string, vesselId: string): void => {
      rg.u.flownTo(accountId);
      // The model's launch: dwell + lift-off + clearance take the cycle less the safing.
      flying.set(accountId, { vesselId, clearAt: rg.time.upMs() + (cycle - safing) * 1000, accountId });
      seats++;
    };
    const ask = (siteId: string, padId: string): void => {
      const id = `m${account++}`;
      const a = launch(rg, id, siteId, padId, 'light');
      if (a.state === 'seated') seat(id, a.vesselId);
    };
    // Demand above the rate: every site keeps a queue as long as its pads.
    for (const p of pads) ask(p.siteId, p.padId);
    for (const p of pads) ask(p.siteId, p.padId);
    const startSeats = seats;
    const start = rg.time.upMs();
    while (rg.time.upMs() - start < 3600_000) {
      rg.wait(1);
      for (const fx of rg.effects()) {
        if (fx.kind === 'seatResult' && fx.ok && fx.vesselId) {
          seat(fx.accountId, fx.vesselId);
          // Whoever is seated is replaced in the queue.
          const site = rg.u.vessel(fx.vesselId)!.pad!.split('/')[0]!;
          ask(site, rg.u.vessel(fx.vesselId)!.pad!.split('/')[1]!);
        }
      }
      for (const f of [...flying.values()]) {
        if (rg.time.upMs() < f.clearAt) continue;
        flying.delete(f.accountId);
        rg.u.padCleared(f.vesselId, rg.u.liveTick());
        // The craft is away: its pilot leaves and the craft is taken out of the model.
        rg.u.leave(f.accountId);
        rg.u.remove(f.vesselId, 'expired', true);
        rg.u.pilots.delete(f.accountId);
      }
    }
    const perHour = seats - startSeats;
    // One cycle of every pad at each end of the hour is the counting error.
    expect(Math.abs(perHour - expected)).toBeLessThanOrEqual(pads.length);
    for (const p of pads) expect(p.timetable.consistent()).toBe(true);
  }, 120_000);

  it('the reservoir: at the moment the crowd arrives, the cohort clocks hold pads x cohortHorizon / cycle slots, and after that only the sustained rate', async () => {
    const rg = await rig();
    const pads = [...padsOf(rg.u).values()];
    const t = rg.u.rules.time;
    const cycle = rg.u.rules.pads.meanCycle * TPS;
    const bucket = t.cohortBucket * TPS;
    const buckets = Math.floor(t.cohortHorizon / t.cohortBucket);
    const reservoir = (pads.length * t.cohortHorizon) / rg.u.rules.pads.meanCycle;
    const who = { vesselId: null, accountId: null, clockId: '' };
    const live0 = rg.u.liveTick();
    let booked = 0;
    // The crowd: every clock (the live clock and every cohort inside the horizon) takes every slot it finds
    // at its own tick, cycle after cycle. Wall time w: cohort k stands at live0 + w + k x bucket.
    const takeAll = (wallTicks: number): number => {
      let n = 0;
      for (let k = 0; k < buckets; k++) {
        const tick = live0 + wallTicks + k * bucket;
        for (const p of pads) {
          if (!p.timetable.isFree(tick, cycle)) continue;
          p.timetable.book(tick, cycle, who);
          n++;
        }
      }
      return n;
    };
    for (let w = 0; w < bucket; w += cycle) booked += takeAll(w);
    expect(booked).toBe(reservoir);
    // The reservoir is one-time: in the next hour only the far end of the horizon sweeps fresh ticks.
    let later = 0;
    for (let w = bucket; w < bucket + 3600 * TPS; w += cycle) later += takeAll(w);
    expect(later).toBe((pads.length * 3600) / rg.u.rules.pads.meanCycle);
    for (const p of pads) expect(p.timetable.consistent()).toBe(true);
    // Per class: a heavy vehicle has the heavy pads only.
    const heavy = pads.filter((p) => p.class === 'heavy').length;
    expect(usablePads(rg.u, pads[0]!.siteId, FACTS.heavy).length + usablePads(rg.u, pads.find((p) => p.siteId !== pads[0]!.siteId)?.siteId ?? pads[0]!.siteId, FACTS.heavy).length).toBeGreaterThanOrEqual(heavy);
  }, 120_000);
});
