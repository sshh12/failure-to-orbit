/**
 * U1 to U5: forward only, the solid window, interaction, the claim in three steps, and
 * materialising beside a vessel. One test (or more) per rule, each failing when the rule is removed.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICK_FOR_EVER } from '@/sim/orbit/conjunction';
import { relocationDirections } from '@/universe/claims';
import { isSolidFor, mayInteract, solidWindow, viewOf } from '@/universe/solid';
import { DAY, EPOCH, TPS, YEAR, aboutBody, at, beside, circular, coast, craft, debris, fly, pick, rig, rulesWith, ship, towardMoon, type Rig, LENT } from './fixtures';

/** The state of a passive vessel at a tick (Earth frame), shifted by an offset and a velocity difference. */
function near(rg: Rig, vesselId: string, tick: number, offset: Vec3, dv: Vec3 = v3.zero()): { r: Vec3; v: Vec3 } {
  const s = aboutBody(rg, rg.u.vessel(vesselId)!, tick)!;
  return beside({ r: s.r, v: s.v }, offset, dv);
}

/** Report an island at its clock's tick with one vessel at a state. */
function reportAt(rg: Rig, vesselId: string, state: (tick: number) => { r: Vec3; v: Vec3 }, over: Parameters<typeof at>[3] = {}): { ok: boolean; tick: number } {
  const island = rg.u.islandOf(vesselId)!;
  const tick = rg.u.tickOf(rg.u.clocks.get(island.clockId)!);
  const ok = rg.u.report(island.id, island.epoch, tick, [at(vesselId, rg.earth, state(tick), over)]);
  return { ok, tick };
}

/** A station parked on a circular orbit and a ferry of `owner` 3 km from it, its pilot seated (on the live clock). */
async function stationAndFerry(owner = 'ann'): Promise<Rig> {
  const rg = await rig();
  const s = circular(rg.mu, 7_000_000);
  ship(rg, 'station', 'sam', s, rg.u.liveTick(), { station: true }, 10);
  ship(rg, 'ferry', owner, beside(s, { x: 3000, y: 0, z: 0 }));
  rg.u.account('sam');
  fly(rg, owner, 'ferry');
  rg.effects();
  return rg;
}

describe('U1: forward only', () => {
  it('a head never decreases: an island cannot report an earlier tick and a state cannot be set in the past', async () => {
    const rg = await stationAndFerry();
    rg.wait(5);
    const first = reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 3000, y: 0, z: 0 }));
    expect(first.ok).toBe(true);
    const head = rg.u.vessel('ferry')!.headTick;
    expect(head).toBe(first.tick);
    const island = rg.u.islandOf('ferry')!;
    // U1.report: the report of an earlier tick is REFUSED where it comes in (it never reaches the state, which would throw).
    expect(() => rg.u.report(island.id, island.epoch, head - 10, [at('ferry', rg.earth, near(rg, 'station', head, { x: 3000, y: 0, z: 0 }))])).not.toThrow();
    expect(rg.u.report(island.id, island.epoch, head - 10, [at('ferry', rg.earth, near(rg, 'station', head, { x: 3000, y: 0, z: 0 }))])).toBe(false);
    expect(rg.u.vessel('ferry')!.headTick).toBe(head);
    const rec = rg.u.vessel('ferry')!;
    expect(() => rg.u.setState(rec, head - 1, rg.earth, false, { x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })).toThrow(/U1/);
  });

  it('nobody can jump back', async () => {
    const rg = await stationAndFerry();
    const answer = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() - 100 });
    expect(answer.ok).toBe(false);
    expect(answer.reason).toMatch(/forward/);
  });
});

describe('U2: the solid window', () => {
  it('a passive vessel is solid from its head to min(horizon, limit, chainEnd), and an echo outside', async () => {
    const rg = await rig(LENT);
    const live = rg.u.liveTick();
    const parked = ship(rg, 'parked', 'sam', circular(rg.mu, 7_000_000), live + 1000);
    rg.u.account('sam');
    // Before its head: a recorded echo with a jump offer. At and after it: solid, up to the limit.
    expect(isSolidFor(rg.u, parked, rg.u.live, 'ann', live)).toBe(false);
    expect(viewOf(rg.u, parked, rg.u.live, 'ann', live).presence).toBe('recordedEcho');
    expect(viewOf(rg.u, parked, rg.u.live, 'ann', live).offers[0]).toMatchObject({ kind: 'jump', toTick: live + 1000 });
    expect(isSolidFor(rg.u, parked, rg.u.live, 'ann', live + 1000)).toBe(true);
    const limit = live + rg.u.rules.time.advanceLimitDefault * TPS;
    expect(solidWindow(rg.u, parked, 'ann', limit).toTick).toBe(limit);
    expect(solidWindow(rg.u, parked, 'ann', limit).endsBy).toBe('limit');
    expect(isSolidFor(rg.u, parked, rg.u.live, 'ann', limit)).toBe(true);
    expect(isSolidFor(rg.u, parked, rg.u.live, 'ann', limit + 1)).toBe(false);
    expect(viewOf(rg.u, parked, rg.u.live, 'ann', limit + 1)).toMatchObject({ presence: 'projectedEcho', label: 'notAvailable' });
  });

  it('the limit is infinite for the owner, for a linked pilot and for a vessel with no owned craft', async () => {
    const rg = await rig();
    const live = rg.u.liveTick();
    const parked = ship(rg, 'parked', 'sam', circular(rg.mu, 7_000_000));
    const junk = debris(rg, 'junk', circular(rg.mu, 7_100_000, 0.3));
    const far = live + 5 * YEAR;
    expect(solidWindow(rg.u, parked, 'sam', far).toTick).toBe(TICK_FOR_EVER);
    expect(solidWindow(rg.u, junk, 'ann', far).toTick).toBe(TICK_FOR_EVER);
    expect(solidWindow(rg.u, parked, 'ann', far).endsBy).toBe('limit');
    rg.u.account('sam').links.add('ann');
    rg.u.account('ann').links.add('sam');
    expect(solidWindow(rg.u, parked, 'ann', far).toTick).toBe(TICK_FOR_EVER);
    // A link must be mutual.
    rg.u.account('sam').links.delete('ann');
    expect(solidWindow(rg.u, parked, 'ann', far).endsBy).toBe('limit');
  });

  it('the limit is the minimum over the owned craft: a 30-day ferry docked to a 6-year station makes a 30-day assembly', async () => {
    const rg = await rig();
    const live = rg.u.liveTick();
    const t = rg.u.rules.time;
    const station = ship(rg, 'station', 'sam', circular(rg.mu, 7_000_000), live, { station: true });
    expect(solidWindow(rg.u, station, 'ann', live).toTick).toBe(live + t.advanceLimitStation * TPS);
    station.crafts.push(craft('ferry', 'bob'));
    expect(solidWindow(rg.u, station, 'ann', live).toTick).toBe(live + t.advanceLimitDefault * TPS);
    // Until the ferry's owner raises theirs; an unowned craft aboard imposes nothing.
    station.crafts[1]!.advanceLimit = 10 * 365.25 * 86400;
    expect(solidWindow(rg.u, station, 'ann', live).toTick).toBe(live + t.advanceLimitStation * TPS);
    station.crafts[1]!.ownerId = null;
    station.crafts[1]!.advanceLimit = null;
    expect(solidWindow(rg.u, station, 'ann', live).toTick).toBe(live + t.advanceLimitStation * TPS);
  });

  it('the limit is anchored to the live clock, never to the head, and the guard band is a hard bound', async () => {
    const rg = await rig();
    const live = rg.u.liveTick();
    const t = rg.u.rules.time;
    // A ship whose head is already 20 days ahead: its limit for a stranger is still live + 30 days.
    const parked = ship(rg, 'parked', 'sam', circular(rg.mu, 7_000_000), live + 20 * DAY);
    expect(solidWindow(rg.u, parked, 'ann', live).toTick).toBe(live + t.advanceLimitDefault * TPS);
    rg.wait(100);
    expect(solidWindow(rg.u, parked, 'ann', live).toTick).toBe(live + 100 * TPS + t.advanceLimitDefault * TPS);
    // An owner may set any value, but nobody is carried past liveTick + leadCap - guard band.
    parked.crafts[0]!.advanceLimit = 1e12;
    const w = solidWindow(rg.u, parked, 'ann', live);
    expect(w.toTick).toBe(rg.u.liveTick() + Math.round((t.leadCap - t.advanceGuardBand) * TPS));
    expect(w.endsBy).toBe('guard');
  });

  it('the window ends at the horizon (fate pending) and at the end of the computed chain (not computed this far ahead)', async () => {
    const rg = await rig(undefined);
    const live = rg.u.liveTick();
    const s = circular(rg.mu, 6_771_000);
    const falling = debris(rg, 'falling', { r: s.r, v: v3.scale(s.v, 0.97) });
    const w = solidWindow(rg.u, falling, 'ann', live + DAY);
    expect(w.endsBy).toBe('horizon');
    expect(w.toTick).toBeLessThan(live + 3600 * TPS);
    expect(viewOf(rg.u, falling, rg.u.live, 'ann', w.toTick + 1).label).toBe('fatePending');
    expect(viewOf(rg.u, falling, rg.u.live, 'ann', w.toTick).presence).toBe('solid');
    // A coast that leaves its first conic (into the moon's sphere) with a chain capped at one patch: the window
    // ends where the computed chain ends, and past it the vessel is "not computed this far ahead".
    const capped = await rig(rulesWith({ time: { forecastMaxPatches: 1 } }));
    const now = capped.u.liveTick();
    const probe = debris(capped, 'probe', towardMoon(capped));
    const far = solidWindow(capped.u, probe, 'ann', now + 12 * DAY);
    const chain = capped.u.chains.get('probe')!;
    expect(chain.patches).toHaveLength(1);
    expect(chain.endTick).toBeLessThan(now + 12 * DAY);
    expect(far).toMatchObject({ endsBy: 'chainEnd', toTick: chain.endTick });
    expect(viewOf(capped.u, probe, capped.u.live, 'ann', chain.endTick).presence).toBe('solid');
    expect(viewOf(capped.u, probe, capped.u.live, 'ann', chain.endTick + 1)).toMatchObject({ presence: 'projectedEcho', label: 'notComputed' });
  });

  it('a vessel reserved by another clock is an echo, with the offer that depends on who is ahead', async () => {
    const rg = await stationAndFerry();
    const station = rg.u.vessel('station')!;
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 800, y: 0, z: 0 }));
    expect(rg.u.admit(island.id, 'station').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'station').ok).toBe(true);
    const other = rg.u.cohortClock(2);
    expect(isSolidFor(rg.u, station, other, 'cat', rg.u.tickOf(other))).toBe(false);
    expect(isSolidFor(rg.u, station, rg.u.live, 'ann', rg.u.liveTick())).toBe(true);
    // The cohort clock is ahead of the holder: hold or ask to advance. A clock behind it: jump.
    const ahead = viewOf(rg.u, station, other, 'cat', rg.u.tickOf(other));
    expect(ahead.label).toBe('inUse');
    expect(ahead.offers.map((o) => o.kind)).toEqual(['hold', 'askAdvance']);
  });
});

describe('U3: interaction', () => {
  it('exists only on one clock, or between a vessel on a clock and a passive vessel its island has reserved inside its window', async () => {
    const rg = await stationAndFerry();
    const station = rg.u.vessel('station')!;
    const ferry = rg.u.vessel('ferry')!;
    const island = rg.u.islandOf('ferry')!;
    // Passive and unreserved: nothing may act on it, however close.
    expect(mayInteract(rg.u, ferry, station)).toBe(false);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 500, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    expect(mayInteract(rg.u, ferry, station)).toBe(false);
    rg.u.reserve(island.id, island.epoch, 'station');
    expect(mayInteract(rg.u, ferry, station)).toBe(true);
    // Another pilot on another clock at the same place: not with the ferry, not with the station.
    ship(rg, 'other', 'bob', near(rg, 'station', rg.u.liveTick(), { x: -700, y: 0, z: 0 }));
    fly(rg, 'bob', 'other');
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    const other = rg.u.vessel('other')!;
    expect(other.clockId).not.toBe(ferry.clockId);
    expect(mayInteract(rg.u, other, ferry)).toBe(false);
    expect(mayInteract(rg.u, other, station)).toBe(false);
    // Two passive vessels never interact (U12).
    const junk = debris(rg, 'junk', near(rg, 'station', rg.u.liveTick(), { x: 20, y: 0, z: 0 }));
    expect(mayInteract(rg.u, junk, station)).toBe(false);
    // Docking is refused where interaction is.
    expect(rg.u.dock('other', 'ferry')).toBeNull();
  });
});

describe('U4: the claim in three steps', () => {
  it('ADMIT loads a copy inside the join distance and writes nothing: the head does not move, and other clocks may hold copies too', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    const head = rg.u.vessel('station')!.headTick;
    // 3 km away: outside the join distance of 1 km + 2 s x closing speed.
    expect(rg.u.admit(island.id, 'station')).toMatchObject({ ok: false, reason: 'Outside the join distance' });
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 1500, y: 0, z: 0 }, { x: -400, y: 0, z: 0 }));
    // Closing at 400 m/s the join distance is 1,800 m.
    rg.storage.batches.length = 0;
    rg.u.flush();
    const before = rg.storage.writes('reservation').length + rg.storage.writes('holder').length;
    expect(rg.u.admit(island.id, 'station').ok).toBe(true);
    rg.u.flush();
    expect(rg.storage.writes('reservation').length + rg.storage.writes('holder').length).toBe(before);
    expect(rg.u.vessel('station')!.headTick).toBe(head);
    expect(rg.u.vessel('station')!.status).toBe('passive');
    expect(rg.u.vessel('station')!.reservation).toBeNull();
    expect(pick(rg.effects(), 'admit')).toEqual([{ kind: 'admit', islandId: island.id, vesselId: 'station', tick: island.tick, admittedFromHead: head }]);
    // An island of another clock holds a copy of the same vessel at the same wall time.
    ship(rg, 'late', 'bob', near(rg, 'station', rg.u.liveTick(), { x: 0, y: 600, z: 0 }));
    fly(rg, 'bob', 'late');
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    const second = rg.u.islandOf('late')!;
    expect(second.clockId).not.toBe(island.clockId);
    expect(rg.u.admit(second.id, 'station').ok).toBe(true);
    // Only inside its solid window: a vessel whose head is AHEAD of the island is an echo to it, however near.
    ship(rg, 'ahead', 'cat', near(rg, 'station', rg.u.liveTick() + DAY, { x: 0, y: -400, z: 0 }), rg.u.liveTick() + DAY);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 300, y: 0, z: 0 }), { replan: true });
    expect(rg.u.admit(island.id, 'ahead')).toMatchObject({ ok: false, reason: 'The vessel is ahead of the island' });
    expect(island.copies.has('ahead')).toBe(false);
  });

  // THE ISLAND FUZZER'S SEED 2497 (found by the gate's third thousand at builder F6's stop: "island i10 stands at X;
  // the directory holds it at Y ... held for [reservation]", with no copy in it). A parked ship was destroyed while
  // one island held it inside its armed margin, unreserved and waiting: the copy left the record, the hold did
  // not, and a held island reports nothing at a later tick and asks for no copy it does not have.
  it('a copy that holds its island (unreserved, inside the armed margin) is REMOVED from the universe: the hold goes with the copy, and the island steps again', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 900, y: 0, z: 0 }));
    expect(rg.u.admit(island.id, 'station').ok).toBe(true);
    rg.wait(1);
    expect(reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 150 + 15, y: 0, z: 0 })).ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(true);
    const where = aboutBody(rg, rg.u.vessel('ferry')!, island.tick)!;
    // THE EVENT: the station is destroyed (a removal that does not wait).
    rg.effects();
    expect(rg.u.remove('station', 'destroyed', true)).toBe('removed');
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toContainEqual(expect.objectContaining({ kind: 'remove', vesselId: 'station' }));
    expect(island.copies.size).toBe(0);
    expect([...island.heldFor]).toEqual([]);
    // It steps again: its next report, a second later, is taken.
    rg.wait(1);
    const tick = rg.u.liveTick();
    expect(rg.u.report(island.id, island.epoch, tick, [at('ferry', rg.earth, coast(rg, where, island.tick, tick))])).toBe(true);
    expect(island.tick).toBe(tick);
  });

  it('RESERVE: an island never steps a tick with an unreserved copy inside the armed margin; the grant is in memory, epoch-fenced, and does not move the head', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    const head = rg.u.vessel('station')!.headTick;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 900, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    expect(island.heldFor.has('reservation')).toBe(false);
    rg.wait(1);
    // 150 m: inside the armed margin of 200 m. The island is held: its next step is refused.
    expect(reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 150 + 15, y: 0, z: 0 })).ok).toBe(true);
    expect(island.heldFor.has('reservation')).toBe(true);
    rg.wait(1);
    expect(reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 140, y: 0, z: 0 })).ok).toBe(false);
    // An old epoch is refused; the island's own is granted.
    expect(rg.u.reserve(island.id, island.epoch - 1, 'station')).toMatchObject({ ok: false, reason: 'Fenced' });
    rg.effects();
    const writesBefore = rg.storage.batches.length;
    expect(rg.u.reserve(island.id, island.epoch, 'station').ok).toBe(true);
    // No database write is on its path: the grant is a pending write, durable with the next batch.
    expect(rg.storage.batches.length).toBe(writesBefore);
    const inputs = pick(rg.effects(), 'islandInput').map((e) => e.input);
    expect(inputs).toContainEqual(expect.objectContaining({ kind: 'reservation', vesselId: 'station', state: 'granted', tick: island.tick }));
    rg.u.flush();
    expect(rg.storage.writes('reservation').at(-1)).toMatchObject({ vesselId: 'station', islandId: island.id, result: 'granted' });
    expect(rg.u.vessel('station')!.reservation).toMatchObject({ islandId: island.id, clockId: 'live', epoch: island.epoch, committed: false });
    expect(rg.u.vessel('station')!.headTick).toBe(head);
    expect(island.heldFor.has('reservation')).toBe(false);
    expect(reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 140, y: 0, z: 0 })).ok).toBe(true);
  });

  it('RESERVE is refused outside the solid window (the limit of the craft\'s owner, anchored to the live clock: no claim past a carry limit)', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'station', 'sam', s);
    ship(rg, 'ferry', 'ann', beside(s, { x: 600, y: 0, z: 0 }));
    rg.u.account('sam');
    fly(rg, 'ann', 'ferry');
    const island = rg.u.islandOf('ferry')!;
    expect(rg.u.admit(island.id, 'station').ok).toBe(true);
    // The station's owner allows nothing ahead: the island's tick is past the limit.
    rg.u.vessel('station')!.crafts[0]!.advanceLimit = -10;
    expect(rg.u.reserve(island.id, island.epoch, 'station')).toMatchObject({ ok: false, reason: 'Outside the solid window' });
    expect(rg.u.vessel('station')!.reservation).toBeNull();
    expect(island.copies.has('station')).toBe(false);
  });

  it('COMMIT sets the head to the island tick and hands the vessel to the island; it is unconditional for the holder', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    const head = rg.u.vessel('station')!.headTick;
    rg.wait(20);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 300, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    // Without a reservation there is nothing to commit.
    expect(rg.u.commit(island.id, island.epoch, 'station')).toMatchObject({ ok: false, reason: 'No reservation' });
    rg.u.reserve(island.id, island.epoch, 'station');
    const epoch = rg.u.vessel('station')!.epoch;
    expect(rg.u.commit(island.id, island.epoch, 'station').ok).toBe(true);
    const station = rg.u.vessel('station')!;
    expect(station.headTick).toBe(island.tick);
    expect(station.headTick).toBeGreaterThan(head);
    expect(station.status).toBe('unattended');
    expect(station.holder).toEqual({ kind: 'island', islandId: island.id });
    expect(station.epoch).toBe(epoch + 1);
    expect(station.clockId).toBe('live');
    expect(island.vessels.has('station')).toBe(true);
    expect(island.copies.has('station')).toBe(false);
    // The committed state is where its coast put it at the island's tick.
    const now = aboutBody(rg, station, station.headTick)!;
    expect(v3.len(now.r)).toBeCloseTo(7_000_000, -1);
  });

  it('RELEASE: a fly-by within 1 km without contact leaves the head unchanged and releases the reservation after 10 s outside the armed margin', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    const station = rg.u.vessel('station')!;
    const head = station.headTick;
    const state = { x: station.x, v: station.vx };
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    rg.u.reserve(island.id, island.epoch, 'station');
    expect(station.reservation).not.toBeNull();
    // Passing by at 600 m: outside the armed margin. Nine seconds: still reserved. Ten: released.
    rg.wait(1);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 600, y: 0, z: 0 }));
    rg.wait(9);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 620, y: 0, z: 0 }));
    expect(station.reservation).not.toBeNull();
    rg.effects();
    rg.wait(1);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 640, y: 0, z: 0 }));
    expect(station.reservation).toBeNull();
    // Exactly as it was.
    expect(station.headTick).toBe(head);
    expect(station.status).toBe('passive');
    expect({ x: station.x, v: station.vx }).toEqual(state);
    expect(pick(rg.effects(), 'islandInput').map((e) => e.input)).toContainEqual(expect.objectContaining({ kind: 'reservation', vesselId: 'station', state: 'none' }));
    rg.u.flush();
    expect(rg.storage.writes('reservation').at(-1)).toMatchObject({ vesselId: 'station', result: 'released' });
  });

  it('RELEASE when the island dissolves and when its epoch is fenced', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    const station = rg.u.vessel('station')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    rg.u.reserve(island.id, island.epoch, 'station');
    const old = island.epoch;
    expect(rg.u.fence(island.id)).toBe(old + 1);
    expect(station.reservation).toBeNull();
    // What still carries the old epoch is refused.
    expect(rg.u.report(island.id, old, island.tick, [])).toBe(false);
    expect(rg.u.commit(island.id, old, 'station')).toMatchObject({ ok: false });
    // Again, and this time the pilot leaves: the island dissolves.
    rg.u.admit(island.id, 'station');
    expect(rg.u.reserve(island.id, island.epoch, 'station').ok).toBe(true);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 800, y: 0, z: 0 }));
    expect(station.reservation).not.toBeNull();
    rg.u.leave('ann');
    expect(rg.u.islands.has(island.id)).toBe(false);
    expect(station.reservation).toBeNull();
    expect(station.status).toBe('passive');
  });

  // FOUND BY BUILDER 3D (the repeated stranger claim of 28.2, written whole): reserve at +0, jump on a clock of
  // one's own, commit where the jump lands. Before the fix the copy and its grant travelled with the island: the
  // commit put the head of another owner's ship 40 days ahead, past `liveTick + advanceLimit` (30 days).
  it('RELEASE at a jump: a reservation does not travel through a jump of its island, so a stranger cannot reserve a parked ship at +0, jump 40 days on a clock of its own and commit it there', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    const parked = ship(rg, 'parked', 'sam', s);
    ship(rg, 'tug', 'mal', beside(s, { x: 150, y: 0, z: 0 }));
    rg.u.account('sam');
    fly(rg, 'mal', 'tug');
    // A clock of the stranger's own, at 1x.
    rg.u.timeRequest('mal', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    const clock = rg.u.clocks.get(rg.u.pilots.get('mal')!.clockId!)!;
    rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    const island = rg.u.islandOf('tug')!;
    expect(rg.u.admit(island.id, 'parked').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'parked').ok).toBe(true);
    const live = rg.u.liveTick();
    const limit = live + rg.u.rules.time.advanceLimitDefault * TPS;
    const head = parked.headTick;
    const left = island.tick;
    rg.effects();
    // The jump is the stranger's own to make (its craft is its own): 40 days, past the parked ship's 30.
    const to = live + 40 * DAY;
    expect(to).toBeGreaterThan(limit);
    expect(rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'jumpToTick', tick: to })).toMatchObject({ ok: true });
    expect(island.tick).toBe(to);
    // The island parted from its copy at the tick it left: the grant ended there, journaled, and the ship is as it was.
    expect(island.copies.size).toBe(0);
    expect(parked.reservation).toBeNull();
    expect(parked.headTick).toBe(head);
    expect(parked.status).toBe('passive');
    const inputs = pick(rg.effects(), 'islandInput').filter((e) => e.islandId === island.id).map((e) => e.input);
    expect(inputs.filter((i) => i.kind === 'remove' || i.kind === 'reservation')).toMatchObject([
      { kind: 'remove', vesselId: 'parked', reason: 'left', tick: left },
      { kind: 'reservation', vesselId: 'parked', state: 'none', tick: left },
    ]);
    rg.u.flush();
    expect(rg.storage.writes('reservation').map((w) => [w.result, w.tick])).toEqual([['granted', left], ['released', left]]);
    // Where it landed there is nothing to commit, and nothing to admit: the ship is not available this far ahead.
    expect(rg.u.commit(island.id, island.epoch, 'parked')).toMatchObject({ ok: false, reason: 'No reservation' });
    expect(rg.u.admit(island.id, 'parked')).toMatchObject({ ok: false, reason: 'Not available this far ahead' });
    expect(parked.headTick).toBe(head);
    expect(parked.headTick).toBeLessThanOrEqual(rg.u.liveTick() + rg.u.rules.time.advanceLimitDefault * TPS);
    // Nothing the stranger did moved the owner's limit for anybody else.
    expect(solidWindow(rg.u, parked, 'zed', live).toTick).toBe(rg.u.liveTick() + rg.u.rules.time.advanceLimitDefault * TPS);
    expect(solidWindow(rg.u, parked, 'sam', live).toTick).toBe(TICK_FOR_EVER);
  });

  it('LOSING: the denied island loses its copy at the stamped tick and its pilot is offered a jump (behind) or hold and ask-to-advance (ahead)', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    rg.u.reserve(island.id, island.epoch, 'station');
    // A second pilot ahead of the holder (two seconds of physics warp), at the station.
    ship(rg, 'late', 'bob', near(rg, 'station', rg.u.liveTick(), { x: 0, y: 400, z: 0 }));
    fly(rg, 'bob', 'late');
    rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'setRate', warpIndex: 3 });
    rg.wait(2);
    const ahead = rg.u.islandOf('late')!;
    reportAt(rg, 'late', (t) => near(rg, 'station', t, { x: 0, y: 180, z: 0 }));
    // Reserved by another clock: not even admitted.
    expect(rg.u.admit(ahead.id, 'station')).toMatchObject({ ok: false, reason: 'Reserved by another clock' });
    // Had it held a copy from before, the request is denied and the copy removed at its tick.
    ahead.copies.set('station', { vesselId: 'station', admittedFromHead: rg.u.vessel('station')!.headTick, reservation: 'none', outsideSinceTick: null });
    rg.effects();
    expect(rg.u.reserve(ahead.id, ahead.epoch, 'station')).toMatchObject({ ok: false, reason: 'Reserved' });
    expect(ahead.copies.has('station')).toBe(false);
    const fx = rg.effects();
    const inputs = pick(fx, 'islandInput').filter((e) => e.islandId === ahead.id).map((e) => e.input);
    expect(inputs).toEqual([expect.objectContaining({ kind: 'reservation', state: 'denied', tick: ahead.tick }), expect.objectContaining({ kind: 'remove', vesselId: 'station', tick: ahead.tick })]);
    // U4.losing.offer: the loser IS offered something.
    expect(pick(fx, 'offer').map((o) => o.accountId)).toEqual(['bob']);
    const offer = pick(fx, 'offer').find((o) => o.accountId === 'bob')!;
    expect(offer.offers.map((o) => o.kind)).toEqual(['hold', 'askAdvance']);
    expect(ahead.heldFor.has('reservation')).toBe(false);
  });

  it('ORDER: a removal waits for the release of a reserved vessel, or enters the holding island as a remove input when it must act now', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    rg.u.reserve(island.id, island.epoch, 'station');
    expect(rg.u.remove('station', 'expired')).toBe('deferred');
    expect(rg.u.vessels.has('station')).toBe(true);
    // Released: what waited is applied.
    rg.wait(1);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 900, y: 0, z: 0 }));
    rg.wait(10);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 950, y: 0, z: 0 }));
    expect(rg.u.vessels.has('station')).toBe(false);
    // Must act now: through the holder, stamped.
    const rg2 = await stationAndFerry();
    const island2 = rg2.u.islandOf('ferry')!;
    reportAt(rg2, 'ferry', (t) => near(rg2, 'station', t, { x: 190, y: 0, z: 0 }));
    rg2.u.admit(island2.id, 'station');
    rg2.u.reserve(island2.id, island2.epoch, 'station');
    rg2.effects();
    expect(rg2.u.remove('station', 'recovered', true)).toBe('removed');
    expect(pick(rg2.effects(), 'islandInput').map((e) => e.input)).toContainEqual(expect.objectContaining({ kind: 'remove', vesselId: 'station', tick: island2.tick }));
    expect(rg2.u.vessels.has('station')).toBe(false);
  });

  it('ORDER: the fate of a reserved vessel waits for the release (28.2: a fate arriving during a reservation)', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_500_000);
    const falling = { r: s.r, v: v3.scale(s.v, 0.93) };
    const stage = debris(rg, 'stage', falling);
    const horizon = rg.u.chains.get('stage')!.horizonTick!;
    ship(rg, 'tug', 'ann', beside(falling, { x: 400, y: 0, z: 0 }));
    fly(rg, 'ann', 'tug');
    const island = rg.u.islandOf('tug')!;
    expect(rg.u.admit(island.id, 'stage').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'stage').ok).toBe(true);
    rg.effects();
    // The pacing clock passes the horizon: the fate is due, and it does not act on the reserved row.
    rg.wait((horizon - rg.u.liveTick()) / TPS + 2);
    expect(rg.u.liveTick()).toBeGreaterThan(horizon);
    expect(stage.status).toBe('passive');
    expect(stage.reservation).toMatchObject({ islandId: island.id });
    expect(rg.u.deferred.get('stage')).toEqual([{ kind: 'fate' }]);
    expect(pick(rg.effects(), 'reduced')).toEqual([]);
    // Released: the fate begins, paced by the clock that watched it.
    expect(rg.u.release(island.id, 'stage')).toBe(true);
    expect(stage.reservation).toBeNull();
    expect(stage.status).toBe('reduced');
    expect(stage.clockId).toBe('live');
    expect(pick(rg.effects(), 'reduced')).toEqual([expect.objectContaining({ vesselId: 'stage', clockId: 'live' })]);
  });

  it('ORDER: an owner who attaches to a reserved vessel is seated on the holder\'s clock, in the holder\'s island (28.2: the owner\'s attach arriving during a reservation)', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    expect(rg.u.reserve(island.id, island.epoch, 'station').ok).toBe(true);
    const station = rg.u.vessel('station')!;
    rg.u.connect('sam');
    const seat = rg.u.attach('sam', 'station');
    expect(seat).toMatchObject({ ok: true, vesselId: 'station', clockId: island.clockId });
    // The attach is the first command on the reserved vessel: it commits. The station is the holder island's from here.
    expect(station.status).toBe('attended');
    expect(station.islandId).toBe(island.id);
    expect(station.headTick).toBe(island.tick);
    expect(station.reservation).toBeNull();
    expect(island.vessels.has('station')).toBe(true);
    expect(island.copies.has('station')).toBe(false);
    expect([...rg.u.islands.values()].filter((i) => i.vessels.has('station'))).toHaveLength(1);
  });

  it('grant, denial and release are journaled inputs of the island', async () => {
    const rg = await stationAndFerry();
    const island = rg.u.islandOf('ferry')!;
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 190, y: 0, z: 0 }));
    rg.u.admit(island.id, 'station');
    rg.u.reserve(island.id, island.epoch, 'station');
    rg.wait(1);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 5000, y: 0, z: 0 }));
    rg.wait(10);
    reportAt(rg, 'ferry', (t) => near(rg, 'station', t, { x: 5000, y: 0, z: 0 }));
    rg.u.flush();
    const journal = rg.storage.writes('journal').map((w) => w.row).filter((r) => r.islandId === island.id && (r.input as { kind: string }).kind === 'reservation');
    expect(journal.map((r) => (r.input as { state: string }).state)).toEqual(['granted', 'none']);
    expect(journal.every((r) => r.epoch === island.epoch)).toBe(true);
    expect(journal[0]!.tick).toBeGreaterThanOrEqual(EPOCH);
    expect(journal[1]!.tick).toBe(journal[0]!.tick + 11 * TPS);
  });
});

describe('U5: materialise', () => {
  // THE LEAD'S DECISION ON THE SECOND REVIEW'S FINDING N2 (2026-12-02; it corrects decision F4, which had replaced
  // D9): THE LATER ARRIVAL IS DECIDED BY THE COMMIT ORDER ALONE, attended or not; "the attended one moves" is the
  // tie-break when the two commits cannot be ordered.
  // LEAD DECISION D-U5 of 2026-12-02: "recovered" at the timeout is a RELOCATION. The later arrival is moved along
  // the line of centres to Ra + Rb + jumpArrivalClearance, the relative velocity along that line taken out; a
  // pilot aboard keeps the ship and is told how far it was moved, an owner who is away is told when she is back.
  it('a ship that becomes solid inside a piloted one that was there before it: contact off for the pair, THE SHIP THAT CAME LATER is the later arrival, pilot aboard or not: pushed clear, and when 30 s do not clear it the island claims it (U4) and it is MOVED TO CLEARANCE along the line of centres (60 m between the centres: 6 + 4 + 50); the pilot who was there first is neither inhibited, moved nor told of a move; the absent owner keeps her ship and is told when she is back', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'victim', 'vic', s, rg.u.liveTick(), {}, 6);
    fly(rg, 'vic', 'victim');
    const island = rg.u.islandOf('victim')!;
    rg.wait(1);
    reportAt(rg, 'victim', (t) => ({ r: aboutBody(rg, rg.u.vessel('victim')!, t)!.r, v: aboutBody(rg, rg.u.vessel('victim')!, t)!.v }));
    // The intruder goes passive 3 m from the victim's centre (a hold, a logout): it has just appeared.
    rg.wait(1);
    const tick = rg.u.liveTick();
    const vicNow = aboutBody(rg, rg.u.vessel('victim')!, tick)!;
    reportAt(rg, 'victim', () => ({ r: vicNow.r, v: vicNow.v }));
    ship(rg, 'intruder', 'ivy', beside({ r: vicNow.r, v: vicNow.v }, { x: 3, y: 0, z: 0 }), tick, {}, 4);
    expect(rg.u.vessel('intruder')!.committedUpMs).toBeGreaterThan(rg.u.vessel('victim')!.committedUpMs);
    rg.effects();
    expect(rg.u.admit(island.id, 'intruder').ok).toBe(true);
    const fx = rg.effects();
    const clearing = pick(fx, 'clearing');
    expect(clearing).toHaveLength(1);
    expect(clearing[0]).toMatchObject({ a: 'intruder', b: 'victim', later: 'intruder', on: true });
    expect(island.clearing.get('intruder|victim')).toMatchObject({ later: 'intruder', laterByCommit: 'intruder' });
    expect(island.clearing.get('intruder|victim')!.tied).toBeUndefined();
    // Sized to reach clearance in 15 s, capped at 0.5 m/s^2: (6 + 4 + 5 - 3) m in 15 s is 0.107 m/s^2.
    expect(clearing[0]!.accel).toBeCloseTo((2 * 12) / (15 * 15), 6);
    expect(clearing[0]!.accel).toBeLessThanOrEqual(rg.u.rules.claim.clearingAccelMax);
    expect(pick(fx, 'notice').some((n) => n.text === 'RANGE: CLEARING' && n.accountIds.includes('vic'))).toBe(true);
    expect(island.clearing.size).toBe(1);
    // Inside the armed margin the island holds until it has the reservation (U4), as for any copy.
    expect(island.heldFor.has('reservation')).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'intruder').ok).toBe(true);
    // It does not clear (nothing in this model moves either): after 30 s the later vessel is MOVED, not removed.
    const victimAt = (): { r: Vec3; v: Vec3 } => aboutBody(rg, rg.u.vessel('victim')!, rg.u.liveTick())!;
    for (let i = 0; i < 29; i++) {
      rg.wait(1);
      expect(reportAt(rg, 'victim', (t) => ({ r: aboutBody(rg, rg.u.vessel('victim')!, t)!.r, v: aboutBody(rg, rg.u.vessel('victim')!, t)!.v })).ok).toBe(true);
    }
    expect(pick(rg.effects(), 'relocate')).toEqual([]);
    expect(rg.u.movedWhileAway('ivy')).toEqual([]);
    rg.wait(1);
    const before = victimAt();
    const intruderBefore = aboutBody(rg, rg.u.vessel('intruder')!, rg.u.liveTick())!;
    reportAt(rg, 'victim', () => ({ r: before.r, v: before.v }));
    const done = rg.effects();
    expect(pick(done, 'removed')).toEqual([]);
    const moved = pick(done, 'relocate');
    expect(moved).toEqual([expect.objectContaining({ islandId: island.id, vesselId: 'intruder', awayFrom: 'victim', tick: island.tick })]);
    // Along the line of centres, away from the ship that was there first: from 3 m to 60 m between the centres.
    expect(moved[0]!.distance).toBeCloseTo(57, 1);
    expect(rg.u.separation(rg.u.vessel('victim')!, rg.u.vessel('intruder')!, island.tick)!.distance).toBeCloseTo(6 + 4 + rg.u.rules.time.jumpArrivalClearance, 6);
    const line = v3.normalize(v3.sub(intruderBefore.r, before.r));
    expect(v3.len(v3.sub(v3.normalize(moved[0]!.dr), line))).toBeLessThan(1e-6);
    // The pair ended. THE PILOT WHO WAS THERE FIRST is where he was, aboard, and is told of no move.
    expect(pick(done, 'clearing').at(-1)).toMatchObject({ a: 'intruder', b: 'victim', on: false });
    expect(island.clearing.size).toBe(0);
    expect(rg.u.pilots.get('vic')).toMatchObject({ vesselId: 'victim' });
    expect(rg.u.vessel('victim')).toMatchObject({ status: 'attended', islandId: island.id, x: before.r.x, y: before.r.y, z: before.r.z });
    expect(pick(done, 'notice').filter((n) => n.notice === 'range')).toEqual([]);
    // THE SHIP THAT CAME LATER was claimed by the island for the move (U4: the range's move is a force on it) and
    // flies on as its unattended member, its owner's still; she has no session and is told when she is back.
    expect(rg.u.vessels.get('intruder')).toMatchObject({ status: 'unattended', islandId: island.id, headTick: island.tick });
    expect(rg.u.vessels.get('intruder')!.crafts[0]!.ownerId).toBe('ivy');
    expect(rg.u.movedWhileAway('ivy')).toEqual([expect.objectContaining({ craftId: rg.u.vessels.get('intruder')!.crafts[0]!.craftId, vesselId: 'intruder', awayFromVesselId: 'victim' })]);
    expect(rg.u.movedWhileAway('ivy')[0]!.distance).toBeCloseTo(57, 1);
    expect(rg.u.movedWhileAway('vic')).toEqual([]);
  });

  it('THE TIE-BREAK: two ships whose presence was committed at the same up-time, one with its pilot aboard: the commits cannot be ordered, and the ATTENDED one is the later arrival (it can move, and its owner is there to be told), whatever the ids', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    // Both are entered in the same instant; the piloted one has the SMALLER id.
    ship(rg, 'alpha', 'ann', s, rg.u.liveTick(), {}, 6);
    ship(rg, 'zulu', 'zoe', beside(s, { x: 3, y: 0, z: 0 }), rg.u.liveTick(), {}, 4);
    expect(rg.u.vessel('zulu')!.committedUpMs).toBe(rg.u.vessel('alpha')!.committedUpMs);
    fly(rg, 'ann', 'alpha');
    const island = rg.u.islandOf('alpha')!;
    rg.effects();
    expect(rg.u.admit(island.id, 'zulu').ok).toBe(true);
    expect(pick(rg.effects(), 'clearing')).toEqual([expect.objectContaining({ a: 'alpha', b: 'zulu', later: 'alpha', on: true })]);
    expect(island.clearing.get('alpha|zulu')).toMatchObject({ later: 'alpha', laterByCommit: 'zulu', tied: true });
  });

  // THE SECOND REVIEW'S FINDING N2, THE REVIEWER'S RUN: the owner's ship parked; a stranger's ship parked LATER in
  // up-time, 3 m from its centre, its pilot gone; the owner comes back three times. Under F4 ("an unattended vessel
  // is never cleared in favour of an attended one", as the first rule) she was the later arrival at every
  // seating: inhibited for 30 s and moved 57 m, and the stranger's ship never moved. By the commit order she is
  // where she was all along: taking the seat commits nothing anew, and neither does leaving it.
  it('N2, the returning owner, three seatings: (1) her clock has not reached the head of the ship a stranger parked inside hers AFTER her: nothing of his is there; (2) the pair opens with HIS ship as the later arrival, she leaves 20 s into it and nothing was moved; (3) the pair opens in the first second and at 30 s THE STRANGER\'S SHIP is moved 57 m: hers is where it was, she is told of no move, and he is told when he is back', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
    const home = ship(rg, 'home', 'olga', s, t0, {}, 6);
    const committed = home.committedUpMs;
    // The stranger parks LATER in up-time, with the head of his ship 40 s ahead of the live clock, and is gone.
    rg.wait(5);
    const head = rg.u.liveTick() + 40 * TPS;
    const squat = ship(rg, 'squat', 'stan', beside(where(head), { x: 3, y: 0, z: 0 }), head, {}, 4);
    expect(squat.committedUpMs).toBeGreaterThan(committed);
    const look = (): { ok: boolean; tick: number } => reportAt(rg, 'home', where);

    // (1) Her clock has not reached his head: his ship is not there for it (U2), and there is no pair.
    fly(rg, 'olga', 'home');
    let island = rg.u.islandOf('home')!;
    for (let i = 0; i < 10; i++) {
      rg.wait(1);
      expect(look().tick).toBeLessThan(head);
      expect(rg.u.admit(island.id, 'squat').ok).toBe(false);
    }
    expect(pick(rg.effects(), 'clearing')).toEqual([]);
    expect(rg.u.leave('olga').ok).toBe(true);
    expect(home).toMatchObject({ status: 'passive', committedUpMs: committed });

    // (2) She takes her seat again (U8b seats her at the head of her own ship, on a clock of her own: his ship is
    // on her way to the live clock) and her clock reaches his head: the pair opens, HIS ship is the later arrival.
    rg.wait(40);
    fly(rg, 'olga', 'home');
    island = rg.u.islandOf('home')!;
    for (let i = 0; i < 80 && look().tick <= head; i++) rg.wait(1);
    expect(look().tick).toBeGreaterThan(head);
    rg.effects();
    expect(rg.u.admit(island.id, 'squat').ok).toBe(true);
    expect(pick(rg.effects(), 'clearing')).toEqual([expect.objectContaining({ a: 'home', b: 'squat', later: 'squat', on: true })]);
    expect(rg.u.reserve(island.id, island.epoch, 'squat').ok).toBe(true);
    for (let i = 0; i < 20; i++) {
      rg.wait(1);
      expect(look().ok).toBe(true);
    }
    // She leaves 20 s into it: nothing was moved, his ship is as he parked it, and she has committed nothing anew.
    expect(rg.u.leave('olga').ok).toBe(true);
    const second = rg.effects();
    expect(pick(second, 'relocate')).toEqual([]);
    expect(pick(second, 'removed')).toEqual([]);
    expect(squat).toMatchObject({ status: 'passive', headTick: head, reservation: null });
    expect(home).toMatchObject({ status: 'passive', committedUpMs: committed });

    // (3) She is back: the pair opens in the first second, and 30 s later the range moves THE STRANGER'S SHIP.
    fly(rg, 'olga', 'home');
    island = rg.u.islandOf('home')!;
    rg.wait(1);
    look();
    rg.effects();
    expect(rg.u.admit(island.id, 'squat').ok).toBe(true);
    const begun = pick(rg.effects(), 'clearing');
    expect(begun).toEqual([expect.objectContaining({ a: 'home', b: 'squat', later: 'squat', on: true })]);
    expect(rg.u.reserve(island.id, island.epoch, 'squat').ok).toBe(true);
    const done: ReturnType<typeof rg.effects> = [];
    for (let i = 0; i < 31 && pick(done, 'relocate').length === 0; i++) {
      rg.wait(1);
      expect(look().ok).toBe(true);
      done.push(...rg.effects());
    }
    const moved = pick(done, 'relocate');
    expect(moved).toEqual([expect.objectContaining({ islandId: island.id, vesselId: 'squat', awayFrom: 'home' })]);
    expect(moved[0]!.distance).toBeCloseTo(57, 1);
    expect(moved[0]!.tick - begun[0]!.tick).toBeGreaterThanOrEqual(rg.u.rules.claim.clearingTimeout * TPS);
    expect(pick(done, 'removed')).toEqual([]);
    // HER SHIP IS WHERE HER COAST PUTS IT, she is aboard, and no notice of a move is hers.
    const hers = where(island.tick);
    expect(home).toMatchObject({ status: 'attended', islandId: island.id, x: hers.r.x, y: hers.r.y, z: hers.r.z });
    expect(rg.u.pilots.get('olga')).toMatchObject({ vesselId: 'home' });
    expect(pick(done, 'notice').filter((n) => n.notice === 'range')).toEqual([]);
    // (To 0.05 mm: the directory measures two rows in the ROOT frame, an astronomical unit from the origin on the Sun-rooted library, where a metre is known to some 0.03 mm. It was 0.5 um while the root was the Earth.)
    expect(rg.u.separation(home, squat, island.tick)!.distance).toBeCloseTo(6 + 4 + rg.u.rules.time.jumpArrivalClearance, 4);
    // THE STRANGER KEEPS HIS SHIP, 57 m from where he parked it, and is told when he is back (no session of his is open).
    expect(squat.crafts[0]!.ownerId).toBe('stan');
    expect(rg.u.movedWhileAway('stan')).toEqual([expect.objectContaining({ vesselId: 'squat', awayFromVesselId: 'home', name: squat.crafts[0]!.name })]);
    expect(rg.u.movedWhileAway('stan')[0]!.distance).toBeCloseTo(57, 1);
    expect(rg.u.movedWhileAway('olga')).toEqual([]);
  });

  it('F4\'s case as it was (kept for the timeout\'s move of a PILOTED later arrival): a pilot who flies into a parked ship: the piloted ship came later, is pushed clear, and when 30 s do not clear it MOVED TO CLEARANCE along the line of centres (60 m between the centres: 6 + 4 + 50), its idle pilot still aboard and told; the parked ship is exactly as it was', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'victim', 'vic', s, rg.u.liveTick(), {}, 6);
    fly(rg, 'vic', 'victim');
    const island = rg.u.islandOf('victim')!;
    rg.wait(1);
    reportAt(rg, 'victim', (t) => ({ r: aboutBody(rg, rg.u.vessel('victim')!, t)!.r, v: aboutBody(rg, rg.u.vessel('victim')!, t)!.v }));
    // The intruder goes passive 3 m from the victim's centre (a hold, a logout): it has just appeared.
    rg.wait(1);
    const tick = rg.u.liveTick();
    const vicNow = aboutBody(rg, rg.u.vessel('victim')!, tick)!;
    reportAt(rg, 'victim', () => ({ r: vicNow.r, v: vicNow.v }));
    ship(rg, 'intruder', 'ivy', beside({ r: vicNow.r, v: vicNow.v }, { x: 3, y: 0, z: 0 }), tick, {}, 4);
    // THE PILOT MANOEUVRES AFTER IT APPEARED (his island reports a trajectory that changed, at the place he stands
    // at): his presence there is committed now, later than the parked ship's.
    rg.wait(1);
    const burnt = rg.u.liveTick();
    const vicThen = aboutBody(rg, rg.u.vessel('victim')!, burnt)!;
    expect(rg.u.report(island.id, island.epoch, burnt, [at('victim', rg.earth, { r: vicThen.r, v: vicThen.v }, { replan: true })])).toBe(true);
    expect(rg.u.vessel('victim')!.committedUpMs).toBeGreaterThan(rg.u.vessel('intruder')!.committedUpMs);
    rg.effects();
    expect(rg.u.admit(island.id, 'intruder').ok).toBe(true);
    const fx = rg.effects();
    const clearing = pick(fx, 'clearing');
    expect(clearing).toHaveLength(1);
    expect(clearing[0]).toMatchObject({ a: 'intruder', b: 'victim', later: 'victim', on: true });
    // Sized to reach clearance in 15 s, capped at 0.5 m/s^2: (6 + 4 + 5 - 3) m in 15 s is 0.107 m/s^2.
    expect(clearing[0]!.accel).toBeCloseTo((2 * 12) / (15 * 15), 6);
    expect(clearing[0]!.accel).toBeLessThanOrEqual(rg.u.rules.claim.clearingAccelMax);
    expect(pick(fx, 'notice').some((n) => n.text === 'RANGE: CLEARING' && n.accountIds.includes('vic'))).toBe(true);
    expect(island.clearing.size).toBe(1);
    // Inside the armed margin the island holds until it has the reservation (U4), as for any copy.
    expect(island.heldFor.has('reservation')).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'intruder').ok).toBe(true);
    // It does not clear (nothing in this model moves the piloted ship, and its pilot touches nothing): after 30 s
    // the later vessel is MOVED, not removed.
    const parkedHead = rg.u.vessel('intruder')!.headTick;
    const parkedAt = { x: rg.u.vessel('intruder')!.x, y: rg.u.vessel('intruder')!.y, z: rg.u.vessel('intruder')!.z };
    for (let i = 0; i < 29; i++) {
      rg.wait(1);
      expect(reportAt(rg, 'victim', (t) => ({ r: aboutBody(rg, rg.u.vessel('victim')!, t)!.r, v: aboutBody(rg, rg.u.vessel('victim')!, t)!.v })).ok).toBe(true);
    }
    expect(pick(rg.effects(), 'relocate')).toEqual([]);
    rg.wait(1);
    const before = aboutBody(rg, rg.u.vessel('victim')!, rg.u.liveTick())!;
    reportAt(rg, 'victim', () => ({ r: before.r, v: before.v }));
    const done = rg.effects();
    expect(pick(done, 'removed')).toEqual([]);
    expect(rg.u.vessels.has('victim')).toBe(true);
    const moved = pick(done, 'relocate');
    expect(moved).toEqual([expect.objectContaining({ islandId: island.id, vesselId: 'victim', awayFrom: 'intruder', tick: island.tick })]);
    // Along the line of centres, away from the parked ship: from 3 m to 60 m between the centres.
    expect(moved[0]!.distance).toBeCloseTo(57, 1);
    expect(rg.u.separation(rg.u.vessel('victim')!, rg.u.vessel('intruder')!, island.tick)!.distance).toBeCloseTo(6 + 4 + rg.u.rules.time.jumpArrivalClearance, 6);
    const line = v3.normalize(v3.sub(before.r, aboutBody(rg, rg.u.vessel('intruder')!, island.tick)!.r));
    expect(v3.len(v3.sub(v3.normalize(moved[0]!.dr), line))).toBeLessThan(1e-6);
    // The pair ended; the pilot, who gave no input in all that time, is still aboard and is told how far.
    expect(pick(done, 'clearing').at(-1)).toMatchObject({ a: 'intruder', b: 'victim', on: false });
    expect(island.clearing.size).toBe(0);
    expect(rg.u.pilots.get('vic')).toMatchObject({ vesselId: 'victim' });
    expect(rg.u.vessel('victim')).toMatchObject({ status: 'attended', islandId: island.id });
    expect(pick(done, 'notice').filter((n) => n.accountIds.includes('vic')).map((n) => n.text)).toEqual(['RANGE: moved 57 m to clear another craft']);
    // The ship whose owner is away is exactly as it was: there, its head where it was parked, its owner's.
    expect(rg.u.vessels.get('intruder')).toMatchObject({ status: 'passive', headTick: parkedHead, reservation: expect.objectContaining({ islandId: island.id, committed: false }), ...parkedAt });
    expect(rg.u.vessels.get('intruder')!.crafts[0]!.ownerId).toBe('ivy');
  });

  // REVIEW 1, FINDING 4, the reviewer's scenario: an owner jumps ahead, parks and logs out; a second pilot comes
  // later in up-time, on the live clock, and stands where the ship is at its head. Under D9 the absent owner's ship
  // "arrived now" when the live clock reached its head and was recovered 30 s later; the pilot's ship was untouched.
  // (Both halves of the decision name the pilot here: he is attended, and he committed his presence there later.
  // The twins of `U5.attendedMoves` and `U5.byCommit` are carried by the tests in which the two halves differ.)
  it('review 1, finding 4: a pilot who comes to stand where a ship parked AHEAD of the live clock will be is the later arrival, whatever clock reaches the tick first: the absent owner\'s ship is neither removed nor moved, and the pilot who only sits there keeps his ship too: 30 s later it stands 60 m off', async () => {
    const rg = await rig(LENT);
    const s = circular(rg.mu, 30_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
    // The owner left it 180 s ahead, and is away.
    const head = t0 + 180 * TPS;
    ship(rg, 'parked', 'owen', where(head), head, {}, 6);
    ship(rg, 'grief', 'gus', circular(rg.mu, 31_000_000, 1.2, 2), t0, {}, 4);
    const parked = rg.u.vessel('parked')!;
    expect(parked).toMatchObject({ status: 'passive', headTick: head });
    // The second pilot arrives later in up-time, on the live clock, and flies to 3 m from where the ship is at its head.
    fly(rg, 'gus', 'grief');
    const island = rg.u.islandOf('grief')!;
    const beside3 = (tick: number): { r: Vec3; v: Vec3 } => beside(where(tick), { x: 3, y: 0, z: 0 });
    expect(reportAt(rg, 'grief', beside3, { replan: true }).ok).toBe(true);
    rg.effects();
    let admitted = false;
    for (let i = 0; i < 200 && !admitted; i++) {
      rg.wait(1);
      const { tick } = reportAt(rg, 'grief', beside3);
      const answer = rg.u.admit(island.id, 'parked');
      // Before its head the live clock cannot touch it (U2).
      if (tick < head) expect(answer).toMatchObject({ ok: false, reason: 'The vessel is ahead of the island' });
      else admitted = answer.ok;
    }
    expect(admitted).toBe(true);
    const begun = pick(rg.effects(), 'clearing');
    expect(begun).toEqual([expect.objectContaining({ islandId: island.id, a: 'grief', b: 'parked', later: 'grief', on: true })]);
    expect(begun[0]!.accel).toBeCloseTo((2 * (6 + 4 + 5 - 3)) / (15 * 15), 3);
    expect(rg.u.reserve(island.id, island.epoch, 'parked').ok).toBe(true);
    // He only has to sit there (the reviewer's words): 30 s later it is HIS ship the range moves, 57 m along the
    // line of centres. BOTH SHIPS ARE THERE, 60 m apart; the parked one is where its owner left it.
    const parkedState = { x: parked.x, y: parked.y, z: parked.z, vx: parked.vx, vy: parked.vy, vz: parked.vz };
    let moved: ReturnType<typeof pick<'relocate'>> = [];
    const fx: ReturnType<typeof rg.effects> = [];
    for (let i = 0; i < 31 && moved.length === 0 && rg.u.vessels.has('grief'); i++) {
      rg.wait(1);
      reportAt(rg, 'grief', beside3);
      fx.push(...rg.effects());
      moved = pick(fx, 'relocate');
    }
    expect(moved).toEqual([expect.objectContaining({ islandId: island.id, vesselId: 'grief', awayFrom: 'parked' })]);
    expect(moved[0]!.distance).toBeCloseTo(57, 2);
    expect(pick(fx, 'removed')).toEqual([]);
    expect(rg.u.vessels.has('grief')).toBe(true);
    expect(rg.u.separation(rg.u.vessel('grief')!, parked, island.tick)!.distance).toBeGreaterThanOrEqual(60 - 1e-6);
    expect(rg.u.vessels.get('parked')).toMatchObject({ status: 'passive', headTick: head, ...parkedState });
    expect(rg.u.vessels.get('parked')!.crafts[0]!.ownerId).toBe('owen');
    expect(rg.u.pilots.get('gus')).toMatchObject({ vesselId: 'grief' });
    expect(pick(fx, 'notice').some((n) => n.accountIds.includes('gus') && n.text === 'RANGE: moved 57 m to clear another craft')).toBe(true);
    // The island applies the move (the `relocate` effect is its pose correction) and flies on: no pair opens again.
    const row = rg.u.vessel('grief')!;
    const placed = { r: { x: row.x, y: row.y, z: row.z }, v: { x: row.vx, y: row.vy, z: row.vz } };
    const after = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, placed, moved[0]!.tick, tick);
    for (let i = 0; i < 5; i++) {
      rg.wait(1);
      reportAt(rg, 'grief', after);
    }
    expect(pick(rg.effects(), 'clearing')).toEqual([]);
    expect(island.clearing.size).toBe(0);
  });

  it('a claimed ship that overlaps another parked one is a pair like any other: of two ships parked inside each other the one that was parked second is the later arrival, whichever is touched', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const t0 = rg.u.liveTick();
    // Two parked ships whose bounding spheres overlap (U12: passive against passive is not simulated). The one
    // with the LATER name was parked first; `b-first`'s neighbour was parked a minute after it.
    ship(rg, 'z-first', 'zoe', s, t0, {}, 6);
    rg.wait(60);
    ship(rg, 'a-second', 'abe', beside(coast(rg, s, t0, rg.u.liveTick()), { x: 4, y: 0, z: 0 }), rg.u.liveTick(), {}, 4);
    // A tug 400 m off (no pair with the tug: it reaches neither) admits both and touches the FIRST one.
    const tugAt = (tick: number): { r: Vec3; v: Vec3 } => beside(coast(rg, s, t0, tick), { x: -400, y: 0, z: 0 });
    ship(rg, 'tug', 'tom', tugAt(rg.u.liveTick()), rg.u.liveTick(), {}, 3);
    fly(rg, 'tom', 'tug');
    const island = rg.u.islandOf('tug')!;
    rg.wait(1);
    reportAt(rg, 'tug', tugAt);
    expect(rg.u.admit(island.id, 'z-first').ok).toBe(true);
    expect(rg.u.admit(island.id, 'a-second').ok).toBe(true);
    expect(island.clearing.size).toBe(0);
    expect(rg.u.reserve(island.id, island.epoch, 'z-first').ok).toBe(true);
    rg.effects();
    expect(rg.u.commit(island.id, island.epoch, 'z-first').ok).toBe(true);
    const begun = pick(rg.effects(), 'clearing');
    expect(begun).toEqual([expect.objectContaining({ islandId: island.id, a: 'a-second', b: 'z-first', later: 'a-second', on: true })]);
    // Not cleared in 30 s: the one that was parked second is MOVED (lead decision D-U5: "both vessels unattended:
    // the later by commit is moved the same way"). The range's move is a force on a parked ship: the island
    // commits it (U4: its head is the island's tick) and it goes on as an unattended member, 60 m from the other.
    expect(rg.u.reserve(island.id, island.epoch, 'a-second').ok).toBe(true);
    const fx: ReturnType<typeof rg.effects> = [];
    for (let i = 0; i < 31 && pick(fx, 'relocate').length === 0; i++) {
      rg.wait(1);
      const tick = rg.u.tickOf(rg.u.clocks.get(island.clockId)!);
      rg.u.report(island.id, island.epoch, tick, [at('tug', rg.earth, tugAt(tick)), at('z-first', rg.earth, coast(rg, s, t0, tick))]);
      fx.push(...rg.effects());
    }
    expect(pick(fx, 'removed')).toEqual([]);
    expect(pick(fx, 'relocate')).toEqual([expect.objectContaining({ islandId: island.id, vesselId: 'a-second', awayFrom: 'z-first' })]);
    expect(pick(fx, 'relocate')[0]!.distance).toBeCloseTo(6 + 4 + 50 - 4, 2);
    expect(rg.u.vessels.get('a-second')).toMatchObject({ status: 'unattended', islandId: island.id, headTick: island.tick, reservation: null });
    expect(rg.u.vessels.get('a-second')!.crafts[0]!.ownerId).toBe('abe');
    expect(rg.u.separation(rg.u.vessel('a-second')!, rg.u.vessel('z-first')!, island.tick)!.distance).toBeCloseTo(60, 2);
    expect(rg.u.vessels.get('z-first')).toMatchObject({ status: 'unattended', islandId: island.id });
    expect(island.clearing.size).toBe(0);
  });

  // LEAD DECISION D-U5, the search: "if that place is itself inside another solid vessel's clearance, try the
  // next clean place by a stated, deterministic search". A triple overlap: the piloted ship inside one parked
  // ship, and a second parked ship exactly where the line of centres would put it.
  it('a place inside another solid vessel\'s clearance is not taken: the search goes on to the next clean one of its stated places (here the first across the line of centres), and two directories filled in different orders decide the same place', async () => {
    const run = async (order: readonly string[]): Promise<{ dr: Vec3; distance: number; gaps: number[]; line: Vec3; between: Vec3 }> => {
      const rg = await rig();
      const s = circular(rg.mu, 7_000_000);
      const t0 = rg.u.liveTick();
      const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
      const make: Record<string, () => void> = {
        flown: () => void ship(rg, 'flown', 'gus', s, t0, {}, 6),
        // 3 m from the flown ship's centre, and one more parked ship 60 m along the same line: where the move would end.
        inside: () => void ship(rg, 'inside', 'ivy', beside(s, { x: -3, y: 0, z: 0 }), t0, {}, 4),
        blocker: () => void ship(rg, 'blocker', 'bo', beside(s, { x: 57, y: 0, z: 0 }), t0, {}, 4),
      };
      for (const id of order) make[id]!();
      fly(rg, 'gus', 'flown');
      const island = rg.u.islandOf('flown')!;
      rg.wait(1);
      reportAt(rg, 'flown', where);
      rg.wait(1);
      reportAt(rg, 'flown', where);
      for (const id of order) if (id !== 'flown') expect(rg.u.admit(island.id, id).ok).toBe(true);
      for (const id of order) if (id !== 'flown') expect(rg.u.reserve(island.id, island.epoch, id).ok).toBe(true);
      // One pair only: the blocker is 57 m off and nothing reaches it.
      expect([...island.clearing.keys()]).toEqual(['flown|inside']);
      rg.effects();
      const fx: ReturnType<typeof rg.effects> = [];
      for (let i = 0; i < 31 && pick(fx, 'relocate').length === 0; i++) {
        rg.wait(1);
        reportAt(rg, 'flown', where);
        fx.push(...rg.effects());
      }
      const moved = pick(fx, 'relocate');
      expect(moved).toHaveLength(1);
      expect(pick(fx, 'removed')).toEqual([]);
      const flown = rg.u.vessel('flown')!;
      const gaps = ['inside', 'blocker'].map((id) => rg.u.separation(flown, rg.u.vessel(id)!, island.tick)!.distance);
      // The line of centres the search stood on: from `inside` to where the flown ship was at that tick.
      const between = v3.sub(where(island.tick).r, aboutBody(rg, rg.u.vessel('inside')!, island.tick)!.r);
      return { dr: moved[0]!.dr, distance: moved[0]!.distance, gaps, line: v3.normalize(between), between };
    };
    const first = await run(['flown', 'inside', 'blocker']);
    // Clear of BOTH by the arrival clearance: 60 m from the one it was inside, 6 + 4 + 50 or more from the other.
    expect(first.gaps[0]).toBeCloseTo(60, 3);
    expect(first.gaps[1]).toBeGreaterThanOrEqual(60 - 1e-6);
    // Not the line of centres (that place is the blocker's), and none of the four diagonals that lean along it
    // (each is 55 m from the blocker, inside 6 + 4 + 50): the FIRST PLACE ACROSS THE LINE, 60 m from the centre of `inside`.
    expect(first.line.x).toBeCloseTo(1, 6);
    const directions = relocationDirections(first.line);
    expect(directions).toHaveLength(14);
    expect(v3.dot(directions[1]!, first.line)).toBeCloseTo(1 / Math.sqrt(3), 9);
    const expected = directions[5]!;
    expect(Math.abs(v3.dot(expected, first.line))).toBeLessThan(1e-9);
    expect(v3.len(first.between)).toBeCloseTo(3, 1);
    // (To 0.1 mm: root-frame positions an astronomical unit from the origin; it was a micrometre while the root was the Earth.)
    expect(v3.len(v3.sub(first.dr, v3.sub(v3.scale(expected, 60), first.between)))).toBeLessThan(1e-4);
    const second = await run(['blocker', 'inside', 'flown']);
    expect(second.dr).toEqual(first.dr);
    expect(second.distance).toBe(first.distance);
  });

  it('the relocated vessel does not keep closing: the relative velocity of the pair along the line of centres is taken out, and what it has across that line is kept', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
    ship(rg, 'parked', 'ivy', s, t0, {}, 4);
    ship(rg, 'flown', 'gus', beside(s, { x: 3, y: 0, z: 0 }), t0, {}, 6);
    fly(rg, 'gus', 'flown');
    const island = rg.u.islandOf('flown')!;
    // The flown ship holds 3 m from the parked one's centre (thrusters against a drift): its velocity against the
    // parked ship is 0.4 m/s toward it and 0.3 m/s across.
    const held = (tick: number): { r: Vec3; v: Vec3 } => beside(where(tick), { x: 3, y: 0, z: 0 }, { x: -0.4, y: 0.3, z: 0 });
    rg.wait(1);
    reportAt(rg, 'flown', held, { replan: true });
    rg.wait(1);
    reportAt(rg, 'flown', held, { replan: true });
    // (The parked ship is released and comes back: it becomes solid for this clock inside the flown one.)
    const again = rg.u.addPassive({ id: 'appears', kind: 'ship', crafts: [craft('appears', 'ivy')], tick: island.tick, bodyId: rg.earth, landed: false, r: where(island.tick).r, v: where(island.tick).v, radius: 4, massKg: 10_000 }, 'live');
    expect(rg.u.admit(island.id, 'appears').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'appears').ok).toBe(true);
    expect([...island.clearing.keys()]).toEqual(['appears|flown']);
    const fx: ReturnType<typeof rg.effects> = [];
    for (let i = 0; i < 31 && pick(fx, 'relocate').length === 0; i++) {
      rg.wait(1);
      reportAt(rg, 'flown', held, { replan: true });
      fx.push(...rg.effects());
    }
    const moved = pick(fx, 'relocate');
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ vesselId: 'flown', awayFrom: 'appears' });
    expect(moved[0]!.dv.x).toBeCloseTo(0.4, 6);
    expect(moved[0]!.dv.y).toBeCloseTo(0, 6);
    expect(moved[0]!.dv.z).toBeCloseTo(0, 6);
    // In the directory's row: no closing speed left, the 0.3 m/s across the line kept.
    const sep = rg.u.separation(again, rg.u.vessel('flown')!, island.tick)!;
    expect(Math.abs(sep.closingSpeed)).toBeLessThan(1e-6);
    const rel = v3.sub({ x: rg.u.vessel('flown')!.vx, y: rg.u.vessel('flown')!.vy, z: rg.u.vessel('flown')!.vz }, where(island.tick).v);
    expect(rel.y).toBeCloseTo(0.3, 6);
  });

  it('no clean place (two craft ON THE GROUND: the directory has no ground to put one on): an attended vessel whose pilot is giving control inputs is NEVER removed: the pair stands and is judged again 30 s later; a pilot who has given none for the idle time loses the ship, reason recovered', async () => {
    const rg = await rig();
    const ground = { x: 0.3, y: 1.1, z: 120 };
    // A craft whose owner is away rests on the spot; the piloted one comes to stand on it AFTER it (the commit order: he is the later arrival).
    rg.u.addPassive({ id: 'lander', kind: 'ship', crafts: [craft('lander', 'ivy')], tick: rg.u.liveTick(), bodyId: rg.earth, landed: true, r: ground, v: v3.zero(), radius: 4, massKg: 10_000 }, 'live');
    rg.wait(1);
    rg.u.addPassive({ id: 'flown', kind: 'ship', crafts: [craft('flown', 'gus')], tick: rg.u.liveTick(), bodyId: rg.earth, landed: true, r: ground, v: v3.zero(), radius: 6, massKg: 10_000 }, 'live');
    fly(rg, 'gus', 'flown');
    const island = rg.u.islandOf('flown')!;
    const rest = (): void => {
      const tick = rg.u.tickOf(rg.u.clocks.get(island.clockId)!);
      expect(rg.u.report(island.id, island.epoch, tick, [at('flown', rg.earth, { r: ground, v: v3.zero() }, { landed: true })])).toBe(true);
    };
    rg.wait(1);
    rest();
    rg.wait(1);
    rest();
    // The craft that was there first comes into his island.
    expect(rg.u.admit(island.id, 'lander').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'lander').ok).toBe(true);
    expect(island.clearing.get('flown|lander')).toMatchObject({ later: 'flown' });
    rg.effects();
    const idleTime = rg.u.rules.time.idleTime;
    const timeout = rg.u.rules.claim.clearingTimeout;
    // The pilot works the controls every ten seconds for two minutes: four timeouts pass, the pair stands.
    for (let i = 1; i <= 4 * timeout; i++) {
      rg.wait(1);
      if (i % 10 === 0) rg.u.noteInput('gus', island.tick);
      rest();
    }
    let fx = rg.effects();
    expect(pick(fx, 'removed')).toEqual([]);
    expect(pick(fx, 'relocate')).toEqual([]);
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(island.clearing.get('flown|lander')).toMatchObject({ later: 'flown' });
    expect(pick(fx, 'clearing').filter((e) => !e.on)).toEqual([]);
    // He lets go: once no input has come for the idle time, the next judgement recovers the ship.
    for (let i = 0; i < idleTime + timeout && rg.u.vessels.has('flown'); i++) {
      rg.wait(1);
      rest();
    }
    fx = rg.effects();
    expect(pick(fx, 'removed').map((r) => [r.vesselId, r.reason])).toEqual([['flown', 'recovered']]);
    expect(rg.u.vessels.get('lander')).toMatchObject({ status: 'passive' });
  });

  // ADVERSARIAL CASE of 28.2: "echo parking cleared or recovered", as one scenario with the logout. THE MIRROR OF
  // REVIEW 1'S FINDING 4 (the same mechanism with the roles named the other way round). THE COMMIT ORDER TELLS THEM
  // APART (the lead's decision on the second review's finding N2): the pilot was there first, the ship was parked
  // where he will be AFTERWARDS: the echo-parked ship is the later arrival, the one that is inhibited and pushed.
  // Here the pilot moves aside by his own hand before the 30 s are over, and the pair ends by clearance.
  it('echo parking: a pilot a minute ahead on a clock of her own parks where another pilot\'s ship WILL be and leaves; the live clock cannot touch the parked ship before its head, and when it reaches it THE ECHO-PARKED SHIP IS THE LATER ARRIVAL (it was committed there after him); the pilot moves aside, the pair ends by clearance, nobody is recovered and the parked ship is as it was', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 30_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
    ship(rg, 'victim', 'vic', s, t0, {}, 6);
    ship(rg, 'echo', 'eve', circular(rg.mu, 31_000_000, 1.2, 2), t0, {}, 4);
    fly(rg, 'vic', 'victim');
    fly(rg, 'eve', 'echo');
    const island = rg.u.islandOf('victim')!;
    // Eve goes a minute ahead on a clock of her own ...
    rg.u.timeRequest('eve', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(100) });
    rg.wait(1.2);
    const own = rg.u.clocks.get(rg.u.pilots.get('eve')!.clockId!)!;
    expect(own.kind).toBe('private');
    rg.u.timeRequest('eve', rg.u.tickOf(own), { kind: 'setRate', warpIndex: 0 });
    const ahead = rg.u.tickOf(own);
    expect(ahead - rg.u.liveTick()).toBeGreaterThan(50 * TPS);
    // ... flies to where the victim will be at that tick, 3 m from its centre (her island reports it), and leaves.
    const hers = rg.u.islandOf('echo')!;
    expect(rg.u.report(hers.id, hers.epoch, ahead, [at('echo', rg.earth, beside(where(ahead), { x: 3, y: 0, z: 0 }), { replan: true })])).toBe(true);
    expect(rg.u.leave('eve').ok).toBe(true);
    const echo = rg.u.vessel('echo')!;
    expect(echo.status).toBe('passive');
    expect(echo.headTick).toBe(ahead);
    rg.effects();
    // For the live clock the parked ship is not there yet: it cannot be admitted, claimed or pushed before its head (U2).
    let admitted = false;
    let refusals = 0;
    for (let i = 0; i < 80 && !admitted; i++) {
      rg.wait(1);
      const { tick } = reportAt(rg, 'victim', where);
      const answer = rg.u.admit(island.id, 'echo');
      if (tick < ahead) {
        expect(answer).toMatchObject({ ok: false, reason: 'The vessel is ahead of the island' });
        expect(pick(rg.effects(), 'clearing')).toEqual([]);
        refusals++;
      } else {
        // The live clock has reached its head: it has only now become solid, inside the victim.
        expect(answer.ok).toBe(true);
        admitted = true;
      }
    }
    expect(refusals).toBeGreaterThan(40);
    expect(admitted).toBe(true);
    const fx = rg.effects();
    expect(pick(fx, 'clearing')).toEqual([expect.objectContaining({ islandId: island.id, a: 'echo', b: 'victim', later: 'echo', on: true })]);
    expect(island.clearing.get('echo|victim')).toMatchObject({ later: 'echo', laterByCommit: 'echo' });
    expect(pick(fx, 'clearing')[0]!.accel).toBeCloseTo((2 * (6 + 4 + 5 - 3)) / (15 * 15), 3);
    expect(pick(fx, 'notice').some((n) => n.text === 'RANGE: CLEARING' && n.accountIds.includes('vic'))).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'echo').ok).toBe(true);
    // THE PILOT MOVES ASIDE BY HIS OWN HAND: 12 m along the line of centres in 15 s. The pair ends by clearance;
    // nobody is recovered or moved by the range; her parked ship is as it was.
    const accel = pick(fx, 'clearing')[0]!.accel;
    const t1 = island.tick;
    const pushed = (tick: number): { r: Vec3; v: Vec3 } => {
      const dt = Math.min((tick - t1) / TPS, 15);
      return beside(where(tick), { x: -0.5 * accel * dt * dt, y: 0, z: 0 }, { x: -accel * dt, y: 0, z: 0 });
    };
    for (let i = 0; i < 16; i++) {
      rg.wait(1);
      reportAt(rg, 'victim', pushed, { replan: true });
    }
    const after = rg.effects();
    expect(pick(after, 'clearing').at(-1)).toMatchObject({ a: 'echo', b: 'victim', on: false });
    expect(pick(after, 'removed')).toEqual([]);
    expect(island.clearing.size).toBe(0);
    expect(rg.u.vessel('victim')!.status).toBe('attended');
    expect(rg.u.islandOf('victim')).toBe(island);
    expect(rg.u.vessels.get('echo')).toMatchObject({ status: 'passive', headTick: ahead });
    expect(rg.u.vessels.get('echo')!.crafts[0]!.ownerId).toBe('eve');
  });

  // THE ISLAND FUZZER'S SEED 294: U5 opens a pair for a vessel the newcomer "would reach ballistically within 30 s"
  // as well as for one it overlaps. Those two are apart when the pair begins: read at the next report, "until the
  // two have first been Ra + Rb + 5 m apart" ended the pair before they met, and contact was live for the meeting.
  it('a ship that becomes solid 35 m ahead of a piloted one that closes on it at 4.4 m/s: the pair is opened (it will be reached within 30 s) and STANDS while the two close and pass through each other; it ends when they are clear AND no longer reach each other', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    const t0 = rg.u.liveTick();
    const where = (tick: number): { r: Vec3; v: Vec3 } => coast(rg, s, t0, tick);
    ship(rg, 'flown', 'gus', s, t0, {}, 6);
    fly(rg, 'gus', 'flown');
    const island = rg.u.islandOf('flown')!;
    // The piloted ship moves along +x at 4.4 m/s against the orbit's own motion (it was flown so: `replan`).
    const from = t0 + 2 * TPS;
    const flownAt = (tick: number): { r: Vec3; v: Vec3 } => beside(where(tick), { x: (4.4 * (tick - from)) / TPS, y: 0, z: 0 }, { x: 4.4, y: 0, z: 0 });
    rg.wait(1);
    reportAt(rg, 'flown', flownAt, { replan: true });
    rg.wait(1);
    reportAt(rg, 'flown', flownAt, { replan: true });
    expect(island.tick).toBe(from);
    // A ship becomes solid 45 m ahead of its centre (35 m between the spheres), at rest on the orbit.
    ship(rg, 'appears', 'ivy', beside(where(from), { x: 45, y: 0, z: 0 }), from, {}, 4);
    expect(rg.u.admit(island.id, 'appears').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'appears').ok).toBe(true);
    expect([...island.clearing.keys()]).toEqual(['appears|flown']);
    rg.effects();
    // They close: 35 m at 4.4 m/s is 8 s to the first touch of the spheres. THE PAIR STANDS at every report on the way in.
    const gaps: number[] = [];
    for (let i = 0; i < 12; i++) {
      rg.wait(1);
      reportAt(rg, 'flown', flownAt, { replan: true });
      gaps.push(rg.u.separation(rg.u.vessel('flown')!, rg.u.vessel('appears')!, island.tick)!.distance);
      expect(island.clearing.size, `after ${i + 1} s, ${gaps.at(-1)!.toFixed(1)} m between the centres`).toBe(1);
    }
    // (Apart by more than Ra + Rb + 5 m at the first reports, inside each other at the last: contact was off all the way.)
    expect(gaps[0]).toBeGreaterThan(6 + 4 + rg.u.rules.claim.materialiseClearance);
    expect(gaps.at(-1)).toBeLessThan(6 + 4);
    expect(pick(rg.effects(), 'clearing')).toEqual([]);
    // It flies on through and out: the pair ends when the two are clear on the far side and part.
    let ended = -1;
    for (let i = 0; i < 20 && ended < 0; i++) {
      rg.wait(1);
      reportAt(rg, 'flown', flownAt, { replan: true });
      if (island.clearing.size === 0) ended = rg.u.separation(rg.u.vessel('flown')!, rg.u.vessel('appears')!, island.tick)!.distance;
    }
    expect(ended).toBeGreaterThanOrEqual(6 + 4 + rg.u.rules.claim.materialiseClearance);
    expect(pick(rg.effects(), 'clearing').at(-1)).toMatchObject({ a: 'appears', b: 'flown', on: false });
    expect(rg.u.vessels.has('flown')).toBe(true);
    expect(rg.u.vessels.has('appears')).toBe(true);
  });

  it('a ship boarded inside two others that stood there before it, its pilot gone from the controls: it is recovered once, the two stay, and the clock goes on', async () => {
    const rg = await rig();
    const ground = { x: 0.1, y: 0.2, z: 3 };
    for (const [id, owner] of [['a-first', 'abe'], ['b-second', 'ivy'], ['c-last', 'gus']] as const) {
      rg.u.addPassive({ id, kind: 'ship', crafts: [craft(id, owner)], tick: rg.u.liveTick(), bodyId: rg.earth, landed: true, r: ground, v: v3.zero(), radius: 5, massKg: 10_000 }, 'live');
      rg.wait(1);
    }
    fly(rg, 'gus', 'c-last');
    const island = rg.u.islandOf('c-last')!;
    for (const id of ['a-first', 'b-second']) expect(rg.u.admit(island.id, id).ok).toBe(true);
    for (const id of ['a-first', 'b-second']) expect(rg.u.reserve(island.id, island.epoch, id).ok).toBe(true);
    expect([...island.clearing.keys()].sort()).toEqual(['a-first|c-last', 'b-second|c-last']);
    const fx: ReturnType<typeof rg.effects> = [];
    for (let i = 0; i < rg.u.rules.time.idleTime + 2 * rg.u.rules.claim.clearingTimeout && rg.u.vessels.has('c-last'); i++) {
      rg.wait(1);
      rg.u.report(island.id, island.epoch, rg.u.tickOf(rg.u.clocks.get(island.clockId)!), [at('c-last', rg.earth, { r: ground, v: v3.zero() }, { landed: true })]);
      fx.push(...rg.effects());
    }
    expect(pick(fx, 'removed').map((e) => [e.vesselId, e.reason])).toEqual([['c-last', 'recovered']]);
    for (const id of ['a-first', 'b-second']) expect(rg.u.vessels.get(id), id).toMatchObject({ landed: true });
    const was = rg.u.liveTick();
    rg.wait(1);
    expect(rg.u.liveTick()).toBe(was + TPS);
  });

  it('ends when the two have first been Ra + Rb + 5 m apart, and a vessel approached from afar is not a U5 pair', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'victim', 'vic', s, rg.u.liveTick(), {}, 6);
    fly(rg, 'vic', 'victim');
    const island = rg.u.islandOf('victim')!;
    const self = (t: number): { r: Vec3; v: Vec3 } => ({ r: aboutBody(rg, rg.u.vessel('victim')!, t)!.r, v: aboutBody(rg, rg.u.vessel('victim')!, t)!.v });
    rg.wait(1);
    reportAt(rg, 'victim', self);
    rg.wait(1);
    const tick = rg.u.liveTick();
    reportAt(rg, 'victim', self);
    // It appears overlapping, drifting away at 1 m/s.
    ship(rg, 'intruder', 'ivy', beside(self(tick), { x: 8, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }), tick, {}, 4);
    rg.u.admit(island.id, 'intruder');
    expect(island.clearing.size).toBe(1);
    expect(rg.u.reserve(island.id, island.epoch, 'intruder').ok).toBe(true);
    rg.effects();
    for (let i = 0; i < 6; i++) {
      rg.wait(1);
      reportAt(rg, 'victim', self);
    }
    expect(island.clearing.size).toBe(1);
    rg.wait(2);
    reportAt(rg, 'victim', self);
    // 8 m + 8 s x 1 m/s = 16 m > 6 + 4 + 5.
    expect(island.clearing.size).toBe(0);
    expect(pick(rg.effects(), 'clearing').at(-1)).toMatchObject({ on: false });
    expect(rg.u.vessels.has('intruder')).toBe(true);
    // A parked ship that the island comes up to from afar was solid all along: no exemption.
    const parked = ship(rg, 'parked', 'pat', beside(self(rg.u.liveTick()), { x: 2500, y: 0, z: 0 }), rg.u.liveTick() - 5000, {}, 4);
    rg.wait(1);
    // (It is on a collision course: 1.5 km off, closing at 300 m/s. `replan`: the island's vessel was flown there.)
    reportAt(rg, 'victim', (t) => beside({ r: aboutBody(rg, parked, t)!.r, v: aboutBody(rg, parked, t)!.v }, { x: -1500, y: 0, z: 0 }, { x: 300, y: 0, z: 0 }), { replan: true });
    expect(rg.u.separation(rg.u.vessel('victim')!, parked, island.tick + 5 * TPS)!.distance).toBeLessThan(10);
    expect(rg.u.admit(island.id, 'parked').ok).toBe(true);
    expect(island.clearing.size).toBe(0);
  });
});
