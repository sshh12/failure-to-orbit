/**
 * The adversarial cases of docs/ARCHITECTURE.md 28.2 about CLAIMS AND LIMITS, each written whole on real
 * islands behind the directory's effects (`UniverseHost`) and the rules that decide
 * them (builder 3D):
 *
 *   "repeated stranger claims do not move a ship beyond `liveTick + advanceLimit`"
 *       U2: the limit is `liveTick + advanceLimit(vessel)`, "anchored to the live clock (never to the head, so
 *       repeated claims cannot walk a ship forward)".
 *   "carry limit: dock to a parked ship at +0, take the vacant helm, propose the maximum rate: the clock stops
 *    at the ship's limit; ... a merged assembly's limit is the minimum of its craft's limits"
 *       5.2: `carryLimit(clock)` is the minimum over every craft aboard a vessel on the clock whose owner has
 *       not explicitly accepted the request in force; "taking a vacant helm of someone's station ... never
 *       carries their craft further than their own `advanceLimit` allows".
 *
 * The first touch that commits a claim is contact-docking's detection; here it is the call that detection
 * makes (`Universe.commit` with the island's epoch).
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { TICK_FOR_EVER } from '@/sim/orbit/conjunction';
import { replayJournal } from '@/universe/host';
import type { ClockRec, VesselRec } from '@/universe/records';
import { advanceLimitTicks, carryLimit, solidWindow, viewOf } from '@/universe/solid';
import { DAY, EPOCH, beside, circular, craft, fly, pick, rig, ship, TPS, type Rig, LENT } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const copiesOf = (rg: HostRig, islandId: string): [string, string][] => [...(rg.u.islands.get(islandId)?.copies.values() ?? [])].map((c) => [c.vesselId, c.reservation] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const islandOf = (rg: HostRig, vesselId: string): string => rg.u.vessel(vesselId)!.islandId!;
const clockOf = (rg: HostRig, accountId: string) => rg.u.clocks.get(rg.u.pilots.get(accountId)!.clockId!)!;
const rowOf = (rec: VesselRec) => ({ head: rec.headTick, x: rec.x, y: rec.y, z: rec.z, vx: rec.vx, vy: rec.vy, vz: rec.vz });

interface Claims {
  /** Every reservation decision of the run, in order. */
  writes: [string, string, number][];
  /** The stranger's island at the end of its claims, live and replayed from a checkpoint and its journal. */
  hash: string;
  replayed: string;
  tick: number;
}

/**
 * ONE ACCOUNT, craft after craft that are not its own, and the same craft again and again. `mal` sits between
 * three parked ships of three owners on one orbit: p1 150 m ahead and p2 150 m behind (inside the armed
 * margin), and a station module 600 m ahead (inside the join distance only).
 */
async function strangerClaims(): Promise<Claims> {
  const rg = await hostRig(LENT);
  const t = rg.u.rules.time;
  rg.parked('mal-1', 'mal', 0);
  const parked = { p1: rg.parked('p1', 'own1', 150), p2: rg.parked('p2', 'own2', -150), hub: rg.parked('hub', 'own3', 600) };
  parked.hub.rec.crafts[0]!.station = true;
  // (A craft changed in place, behind the directory's back: the row is said to have changed, as a rule that did it would say.)
  rg.u.touchRow(parked.hub.rec);
  const policy = { p1: t.advanceLimitDefault * TPS, p2: t.advanceLimitDefault * TPS, hub: t.advanceLimitStation * TPS };
  const start = { p1: rowOf(parked.p1.rec), p2: rowOf(parked.p2.rec), hub: rowOf(parked.hub.rec) };
  /** NOTHING THE STRANGER DOES SHORTENS OR LENGTHENS ANOTHER OWNER'S LIMITS, and no head is past `liveTick + advanceLimit`. */
  const limitsStand = (): void => {
    const live = rg.u.liveTick();
    for (const id of ['p1', 'p2', 'hub'] as const) {
      const rec = rg.u.vessel(id)!;
      expect(rec.crafts.map((c) => [c.ownerId, c.advanceLimit])).toEqual([[parked[id].rec.crafts[0]!.ownerId, null]]);
      expect(rg.u.advancePolicyTicks(rec.crafts[0]!)).toBe(policy[id]);
      expect(rec.headTick, `${id} was moved past liveTick + advanceLimit`).toBeLessThanOrEqual(live + policy[id]);
      if (rec.status !== 'passive') continue;
      expect(solidWindow(rg.u, rec, 'zed', live).toTick).toBe(live + policy[id]);
      expect(solidWindow(rg.u, rec, 'mal', live).toTick).toBe(live + policy[id]);
      expect(solidWindow(rg.u, rec, rec.crafts[0]!.ownerId, live).toTick).toBe(TICK_FOR_EVER);
    }
  };

  // ---- +0, the live clock: craft after craft. Everything inside the join distance is admitted, what is inside
  // the armed margin is reserved; nothing is written to a row and no head moves.
  const first = rg.seat('mal', 'mal-1');
  rg.run(1);
  expect(copiesOf(rg, first.islandId).filter((c) => c[0] !== 'hub')).toEqual([['p1', 'granted'], ['p2', 'granted']]);
  // (The station module, 450 m from the nearest member, was asked for in the same breath: the host asks for every
  // copy without a grant when its island is held for one. The directory lets that grant go after
  // `reservationReleaseDelay` outside the armed margin; the copy stays admitted. Hand-off 0.0, "for the lead".)
  expect(copiesOf(rg, first.islandId).map((c) => c[0])).toContain('hub');
  rg.run(rg.u.rules.claim.reservationReleaseDelay + 1);
  expect(copiesOf(rg, first.islandId)).toEqual([['hub', 'none'], ['p1', 'granted'], ['p2', 'granted']]);
  for (const id of ['p1', 'p2', 'hub'] as const) expect(rowOf(rg.u.vessel(id)!)).toEqual(start[id]);
  limitsStand();
  // A touch without the reservation is refused; the first touch of a reserved ship sets its head to the island's tick.
  const epoch0 = rg.u.islands.get(first.islandId)!.epoch;
  expect(rg.u.commit(first.islandId, epoch0, 'hub')).toMatchObject({ ok: false, reason: 'No reservation' });
  expect(rg.u.commit(first.islandId, epoch0, 'p1')).toMatchObject({ ok: true });
  rg.host.settle();
  expect(parked.p1.rec).toMatchObject({ status: 'unattended', headTick: first.island.tick, islandId: first.islandId });
  expect(first.island.tick).toBe(rg.u.liveTick());
  limitsStand();

  // ---- The stranger goes 29 days ahead on a clock of its own. What it touched stays where it touched it (a
  // coasting craft nobody attends goes passive there); what it had only reserved is released on parting.
  const at29 = EPOCH + 29 * DAY;
  expect(rg.u.timeRequest('mal', first.island.tick, { kind: 'jumpToTick', tick: at29 })).toMatchObject({ ok: true });
  rg.host.settle();
  const islandId = islandOf(rg, 'mal-1');
  const checkpoint = rg.host.checkpoint(islandId)!;
  rg.run(1);
  expect(rg.host.islands.has(first.islandId)).toBe(false);
  expect(parked.p1.rec.status).toBe('passive');
  expect(parked.p1.rec.headTick).toBeGreaterThanOrEqual(first.island.tick);
  expect(parked.p1.rec.headTick).toBeLessThan(EPOCH + 20 * TPS);
  expect(rowOf(parked.p2.rec)).toEqual(start.p2);
  const hosted = rg.host.islands.get(islandId)!;
  expect(hosted.island.tick).toBe(at29 + TPS);
  // 29 days ahead all three are inside their owners' limits still (30 days by default): admitted, and the two
  // inside the armed margin reserved again.
  expect(copiesOf(rg, islandId).filter((c) => c[0] !== 'hub')).toEqual([['p1', 'granted'], ['p2', 'granted']]);
  expect(copiesOf(rg, islandId).map((c) => c[0])).toContain('hub');
  expect(parked.p1.rec.reservation).toMatchObject({ islandId, tick: at29, committed: false });
  limitsStand();

  // ---- THE LOSER'S OFFER BY RELATION, while the stranger holds p2: a pilot who is BEHIND the holder is offered
  // the jump to its clock, one who is AHEAD is offered hold or ask-to-advance. Neither island ever held a copy.
  rg.parked('ned-1', 'ned', -300, EPOCH + 10 * DAY);
  rg.parked('zoe-1', 'zoe', -450, at29 + DAY / 2);
  const ned = rg.seat('ned', 'ned-1');
  const zoe = rg.seat('zoe', 'zoe-1');
  rg.run(1);
  for (const [who, seat, offers] of [['ned', ned, ['jump']], ['zoe', zoe, ['hold', 'askAdvance']]] as const) {
    expect(copiesOf(rg, seat.islandId).map((c) => c[0])).not.toContain('p2');
    expect(rg.u.admit(seat.islandId, 'p2')).toMatchObject({ ok: false, reason: 'Reserved by another clock' });
    expect(rg.u.reserve(seat.islandId, rg.u.islands.get(seat.islandId)!.epoch, 'p2')).toMatchObject({ ok: false, reason: 'Not admitted' });
    const view = viewOf(rg.u, parked.p2.rec, clockOf(rg, who), who, seat.island.tick);
    expect(view).toMatchObject({ presence: 'projectedEcho', label: 'inUse' });
    expect(view.offers.map((o) => o.kind)).toEqual(offers);
    expect(rg.journal(seat.islandId).some((r) => r.kind === 'add' && (r.input as { vesselId: string }).vesselId === 'p2')).toBe(false);
  }
  expect(viewOf(rg.u, parked.p2.rec, clockOf(rg, 'ned'), 'ned', ned.island.tick).offers[0]).toMatchObject({ kind: 'jump', toClockId: clockOf(rg, 'mal').id });
  rg.u.leave('ned');
  rg.u.leave('zoe');
  rg.host.settle();
  expect(parked.p2.rec.reservation).toMatchObject({ islandId, committed: false });

  // ---- THE EPOCH FENCE: the stranger's island is fenced (its shard presumed dead). What it had reserved is free
  // at once; whatever still carries the old epoch is refused; the island asks again under the new one.
  const old = rg.u.islands.get(islandId)!.epoch;
  expect(rg.u.fence(islandId)).toBe(old + 1);
  expect(parked.p1.rec.reservation).toBeNull();
  expect(parked.p2.rec.reservation).toBeNull();
  expect(rg.u.reserve(islandId, old, 'p1')).toMatchObject({ ok: false, reason: 'Fenced' });
  expect(rg.u.commit(islandId, old, 'p1')).toMatchObject({ ok: false, reason: 'Fenced' });
  expect(rowOf(parked.p2.rec)).toEqual(start.p2);
  rg.run(1);
  expect(copiesOf(rg, islandId).filter((c) => c[0] !== 'hub')).toEqual([['p1', 'granted'], ['p2', 'granted']]);
  expect(parked.p1.rec.reservation).toMatchObject({ islandId, epoch: old + 1 });

  // ---- THE SAME CRAFT AGAIN. The second touch of p1, 29 days ahead: allowed (it is inside its owner's 30 days),
  // and its head is now there. The clock that carries it is bounded by its owner's limit, anchored to the live clock.
  expect(rg.u.commit(islandId, old + 1, 'p1')).toMatchObject({ ok: true });
  rg.host.settle();
  const touched = hosted.island.tick;
  expect(parked.p1.rec).toMatchObject({ status: 'unattended', headTick: touched });
  expect(carryLimit(rg.u, clockOf(rg, 'mal'), new Set(['mal']))).toMatchObject({ tick: rg.u.liveTick() + policy.p1, vesselIds: ['p1', 'p2'], accountIds: ['own1', 'own2'] });
  limitsStand();
  // AND AGAIN, 29 days further: the stranger jumps to +58 days. The ship it touched does not come, what it had reserved is released where the island leaves, and 58 days ahead neither is
  // there to be claimed: their limits are anchored to the live clock, not to the heads the stranger gave them.
  const at58 = EPOCH + 58 * DAY;
  expect(rg.u.timeRequest('mal', hosted.island.tick, { kind: 'jumpToTick', tick: at58 })).toMatchObject({ ok: true });
  // (Decided with the jump, before the island has moved: it parted from its copies at the tick it left.)
  expect(copiesOf(rg, islandId)).toEqual([]);
  expect(parked.p2.rec.reservation).toBeNull();
  rg.run(1);
  expect(hosted.island.tick).toBe(at58 + TPS);
  // (Its owner has no part in this and nobody flies it: let go of, it is back in the present at once.)
  const home = parked.p1.rec.headTick;
  expect(Math.abs(home - rg.u.liveTick())).toBeLessThanOrEqual(2 * TPS);
  expect(parked.p1.rec).toMatchObject({ status: 'passive', reservation: null });
  expect(rowOf(parked.p2.rec)).toEqual(start.p2);
  expect(parked.p2.rec.reservation).toBeNull();
  // (The station module's owner allows six years: it is solid there, admitted, and outside the armed margin.)
  expect(copiesOf(rg, islandId)).toEqual([['hub', 'none']]);
  expect(hosted.island.members.map((m) => m.vessel.id)).toEqual(['hub', 'mal-1']);
  const epoch = rg.u.islands.get(islandId)!.epoch;
  for (let again = 0; again < 3; again++) {
    for (const id of ['p1', 'p2'] as const) {
      expect(rg.u.admit(islandId, id)).toMatchObject({ ok: false, reason: 'Not available this far ahead' });
      expect(rg.u.reserve(islandId, epoch, id)).toMatchObject({ ok: false, reason: 'Not admitted' });
      expect(rg.u.commit(islandId, epoch, id)).toMatchObject({ ok: false, reason: 'No reservation' });
    }
    rg.run(1);
  }
  expect(viewOf(rg.u, parked.p1.rec, clockOf(rg, 'mal'), 'mal', hosted.island.tick)).toMatchObject({ presence: 'projectedEcho', label: 'notAvailable' });
  expect(parked.p1.rec.headTick).toBe(home);
  limitsStand();
  // The vessel that was only ever reserved is THE vessel it was, where the directory keeps it: it never left.
  expect(rg.host.farObject('p2')?.object.vessel).toBe(parked.p2.vessel);

  // ---- PER-ACCOUNT LIMITS (26): time requests are counted per account and window. The stranger's jumps beyond
  // the count are refused and move nothing.
  rg.run(rg.u.rules.limits.timeMessageWindow + 1);
  const clock = clockOf(rg, 'mal');
  let stood = rg.u.tickOf(clock);
  for (let k = 0; k < rg.u.rules.limits.timeMessages; k++) {
    expect(rg.u.timeRequest('mal', stood, { kind: 'jumpToTick', tick: stood + DAY })).toMatchObject({ ok: true });
    stood += DAY;
  }
  for (let k = 0; k < 3; k++) expect(rg.u.timeRequest('mal', stood, { kind: 'jumpToTick', tick: stood + DAY })).toMatchObject({ ok: false, reason: 'Too many time requests: wait a moment' });
  expect(rg.u.tickOf(clock)).toBe(stood);
  rg.run(1);
  expect(hosted.island.tick).toBe(stood + TPS);
  expect(hosted.island.member('mal-1')).toMatchObject({ attended: true, pilot: 'mal' });
  limitsStand();

  // ---- IDENTICAL IN REPLAY: the stranger's island from the checkpoint taken when it opened and its journal
  // (the landings, the copies by value, every grant and release, the fence's removals) has the live hash.
  const live = { hash: hosted.island.hash(), tick: hosted.island.tick };
  const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(islandId, checkpoint.journalIndex));
  expect(replayed.tick).toBe(live.tick);

  // ---- THE JOIN COOLDOWN (5.2): a stranger cannot go from one owner's clock to the next faster than the
  // cooldown. Two pilots further ahead, each on a clock of her own, kilometres away on the orbit.
  rg.parked('kim-1', 'kim', -6000, EPOCH + 80 * DAY);
  rg.parked('lee-1', 'lee', -12_000, EPOCH + 90 * DAY);
  const kim = rg.seat('kim', 'kim-1');
  const lee = rg.seat('lee', 'lee-1');
  rg.run(rg.u.rules.limits.timeMessageWindow + 1);
  expect(rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'jumpToClock', clockId: kim.clockId })).toMatchObject({ ok: true, clockId: kim.clockId });
  rg.run(1);
  expect(rg.host.islandOfMember('mal-1')).toMatchObject({ clockId: kim.clockId });
  expect(rg.u.clocks.get(kim.clockId)!.members.get('mal')).toMatchObject({ bound: false });
  const joined = rg.u.tickOf(clockOf(rg, 'mal'));
  expect(rg.u.timeRequest('mal', joined, { kind: 'jumpToClock', clockId: lee.clockId })).toMatchObject({ ok: false, reason: expect.stringMatching(/^You joined somebody a moment ago: you can join again in \d+ (s|min), or at once if they invite you$/) });
  expect(clockOf(rg, 'mal').id).toBe(kim.clockId);
  rg.run(t.joinCooldown);
  expect(rg.u.timeRequest('mal', rg.u.tickOf(clockOf(rg, 'mal')), { kind: 'jumpToClock', clockId: lee.clockId })).toMatchObject({ ok: true, clockId: lee.clockId });
  rg.run(1);
  limitsStand();

  // ---- RELEASE ON PARTING, the last: the stranger leaves. Nothing is reserved by anybody, and the two ships it
  // never touched are exactly what they were.
  rg.u.leave('mal');
  rg.host.settle();
  for (const id of ['p1', 'p2', 'hub'] as const) expect(rg.u.vessel(id)!).toMatchObject({ status: 'passive', reservation: null });
  expect(rowOf(parked.p2.rec)).toEqual(start.p2);
  expect(rowOf(parked.hub.rec)).toEqual(start.hub);
  expect(parked.p1.rec.headTick).toBe(home);
  limitsStand();
  rg.u.flush();
  // Every grant has its release, and every one was the stranger's island's own.
  const writes = rg.storage.writes('reservation').map((w) => [w.vesselId, w.result, w.tick] as [string, string, number]);
  for (const id of ['p1', 'p2', 'hub']) {
    const mine = writes.filter((w) => w[0] === id).map((w) => w[1]);
    expect(mine.filter((r) => r === 'granted').length).toBe(mine.filter((r) => r === 'released' || r === 'committed').length);
  }
  expect(writes.filter((w) => w[1] === 'denied')).toEqual([]);
  expect(pick(rg.seen, 'removed')).toEqual([]);
  return { writes, hash: live.hash, replayed: replayed.hash(), tick: live.tick };
}

describe('repeated stranger claims do not move a ship beyond liveTick + advanceLimit (28.2; U2, U4, 5.2, 26)', () => {
  it('one account claims craft after craft that are not its own, and the same craft again and again, 0, 29 and 58 days ahead: the epoch fence, the join cooldown, the per-account limit, the loser\'s offer by relation, release on parting; no head is ever past liveTick + advanceLimit and no owner\'s limit moves; identical in a replay',
    async () => {
      const a = await strangerClaims();
      // The island replayed from its checkpoint and journal is the live one, and a second run decides the same.
      expect(a.replayed).toBe(a.hash);
      const b = await strangerClaims();
      expect(b.writes).toEqual(a.writes);
      expect(b.hash).toBe(a.hash);
      expect(b.tick).toBe(a.tick);
      // What was decided, in short: six grants of p1 and p2 at +0 and +29 days (twice there: the fence), two touches of p1.
      expect(a.writes.filter((w) => w[1] === 'committed').map((w) => [w[0], w[2] < EPOCH + DAY ? 0 : 29])).toEqual([['p1', 0], ['p1', 29]]);
      expect(a.writes.filter((w) => w[1] === 'granted' && w[2] > EPOCH + 30 * DAY)).toEqual([]);
      void v3;
    },
    120_000,
  );
});

/**
 * THE VACANT HELM (28.2: "dock to a parked ship at +0, take the vacant helm, propose the maximum rate: the clock
 * stops at the ship's limit"; "a merged assembly's limit is the minimum of its craft's limits"). ON DIRECTORY
 * RECORDS: a docked assembly on a real island needs contact-docking's capture (no operation joins two real
 * vessels yet); the directory's part (`Universe.dock`: one vessel of several owners' craft, the stranger at
 * its helm) is all the carry limit reads.
 */
describe('the vacant helm of a docked parked ship is no way round the carry limit (28.2; 5.2, U2, U6, U8)', () => {
  const level = (factor: number): number => WARP_LEVELS.indexOf(factor as (typeof WARP_LEVELS)[number]);

  /** A parked station of sam's (a station module: six years) with bob's ferry docked to it (thirty days), nobody aboard; mal docks to it at +0 and has the helm. */
  async function dockedAtTheHelm(): Promise<{ rg: Rig; clock: ClockRec; assembly: VesselRec }> {
    const rg = await rig(LENT);
    const s = circular(rg.mu, 20_000_000);
    const station = ship(rg, 'station', 'sam', s, rg.u.liveTick(), { station: true }, 10);
    station.crafts.push(craft('ferry', 'bob'));
    rg.u.account('sam');
    rg.u.account('bob');
    ship(rg, 'tug', 'mal', beside(s, { x: 150, y: 0, z: 0 }));
    fly(rg, 'mal', 'tug');
    rg.u.timeRequest('mal', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    const clock = rg.u.clocks.get(rg.u.pilots.get('mal')!.clockId!)!;
    rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    const island = rg.u.islandOf('tug')!;
    expect(rg.u.admit(island.id, 'station').ok).toBe(true);
    expect(rg.u.reserve(island.id, island.epoch, 'station').ok).toBe(true);
    // The first touch is the docking: the station is the island's, and the two are one vessel of three owners' craft.
    expect(rg.u.commit(island.id, island.epoch, 'station').ok).toBe(true);
    const assembly = rg.u.dock('station', 'tug')!;
    expect(assembly.crafts.map((c) => c.ownerId)).toEqual(['sam', 'bob', 'mal']);
    // The stranger is the only pilot aboard: the helm of the parked ship was vacant, and is his.
    expect(rg.u.pilotsAboard(assembly.id).map((p) => p.accountId)).toEqual(['mal']);
    expect(rg.u.pilots.get('mal')!.vesselId).toBe(assembly.id);
    rg.effects();
    return { rg, clock: rg.u.clocks.get(rg.u.pilots.get('mal')!.clockId!)!, assembly };
  }

  it('docked to a parked ship at +0 with its helm vacant, the stranger asks the maximum rate, a warp-to and a jump: the clock stops at liveTick + the SMALLEST limit of the craft aboard whose owners have not agreed, and says whose', async () => {
    const { rg, clock, assembly } = await dockedAtTheHelm();
    const t = rg.u.rules.time;
    // THE MINIMUM: sam's station module allows six years, bob's ferry thirty days, and mal's own craft imposes nothing on mal.
    const limit = carryLimit(rg.u, clock)!;
    expect(limit).toMatchObject({ tick: rg.u.liveTick() + t.advanceLimitDefault * TPS, vesselIds: [assembly.id], accountIds: ['bob'] });
    expect(advanceLimitTicks(rg.u, assembly, new Set(['mal']))).toBe(t.advanceLimitDefault * TPS);
    // A JUMP past it is refused with the tick the limit allows, and nothing moves.
    const at = rg.u.tickOf(clock);
    expect(rg.u.timeRequest('mal', at, { kind: 'jumpToTick', tick: rg.u.liveTick() + 40 * DAY })).toMatchObject({ ok: false, reason: expect.stringMatching(/^bob's ferry is docked to you and stays in the present unless the owner agrees: undock first$/), alternativeTick: rg.u.liveTick() + t.advanceLimitDefault * TPS });
    expect(rg.u.tickOf(clock)).toBe(at);
    expect(assembly.headTick).toBeLessThanOrEqual(at);
    // THE MAXIMUM RATE: granted (the craft is the stranger's to fly), and the clock is planned to stop at the limit.
    expect(rg.u.timeRequest('mal', at, { kind: 'setRate', warpIndex: level(100_000) }).ok).toBe(true);
    expect(clock.rate).toBeGreaterThan(t.physicsWarpMax);
    expect(clock.untilTick!).toBeLessThanOrEqual(rg.u.liveTick() + t.advanceLimitDefault * TPS);
    for (let i = 0; i < 600 && clock.rate > 1; i++) rg.wait(1);
    const stopped = rg.u.tickOf(clock);
    expect(stopped).toBeLessThanOrEqual(rg.u.liveTick() + t.advanceLimitDefault * TPS);
    expect(stopped).toBeGreaterThan(rg.u.liveTick() + t.advanceLimitDefault * TPS - 120 * TPS);
    expect(clock.rate).toBe(1);
    expect(clock.limitedBy).toMatchObject({ kind: 'carryLimit', accountIds: ['bob'], vesselIds: [assembly.id] });
    // A WARP-TO beyond it stops there as well, and so does asking again and again: the limit is the live clock's.
    for (let again = 0; again < 3; again++) {
      rg.u.timeRequest('mal', rg.u.tickOf(clock), again === 0 ? { kind: 'warpTo', tick: rg.u.liveTick() + 60 * DAY } : { kind: 'setRate', warpIndex: level(100_000) });
      for (let i = 0; i < 5; i++) rg.wait(1);
      expect(rg.u.tickOf(clock)).toBeLessThanOrEqual(rg.u.liveTick() + t.advanceLimitDefault * TPS);
      expect(clock.limitedBy?.kind).toBe('carryLimit');
    }
    expect(rg.u.headOf(assembly)).toBeLessThanOrEqual(rg.u.liveTick() + t.advanceLimitDefault * TPS);
    // Bob raises his ferry's limit (an owner's own act): the assembly's limit is then the next smallest, sam's six years.
    assembly.crafts[1]!.advanceLimit = 10 * 365.25 * 86400;
    expect(carryLimit(rg.u, clock)).toMatchObject({ tick: rg.u.liveTick() + t.advanceLimitStation * TPS, accountIds: ['sam'] });
    // An unowned craft aboard imposes nothing: with the station module unowned the limit is bob's own ten years.
    assembly.crafts[0]!.ownerId = null;
    expect(carryLimit(rg.u, clock)).toMatchObject({ tick: rg.u.liveTick() + Math.round(10 * 365.25 * 86400 * TPS), accountIds: ['bob'] });
  });

  it('parted again, the assembly the stranger leaves is solid for a third pilot up to the minimum of its craft\'s limits and no further, wherever the stranger took it', async () => {
    const { rg, clock, assembly } = await dockedAtTheHelm();
    const t = rg.u.rules.time;
    // As far as the stranger can take it: the limit of bob's ferry.
    rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: level(100_000) });
    for (let i = 0; i < 600 && clock.rate > 1; i++) rg.wait(1);
    expect(rg.u.tickOf(clock)).toBeGreaterThan(rg.u.liveTick() + 29 * DAY);
    rg.u.timeRequest('mal', rg.u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    rg.u.leave('mal');
    expect(assembly.status).toBe('passive');
    const live = rg.u.liveTick();
    expect(assembly.headTick).toBeLessThanOrEqual(live + t.advanceLimitDefault * TPS);
    // For anybody else it is where it is (an echo until the live clock, or a jump, reaches its head) and its window
    // ends at the SMALLEST limit of the three craft: thirty days over the live clock, not sam's six years.
    const window = solidWindow(rg.u, assembly, 'zed', live);
    expect(window).toMatchObject({ toTick: live + t.advanceLimitDefault * TPS, endsBy: 'limit' });
    expect(viewOf(rg.u, assembly, rg.u.live, 'zed', live).presence).toBe('recordedEcho');
    expect(viewOf(rg.u, assembly, rg.u.live, 'zed', live + t.advanceLimitDefault * TPS + 1)).toMatchObject({ presence: 'projectedEcho', label: 'notAvailable' });
    // The owners themselves are not limited by each other's craft less than by a stranger's: sam sees bob's and mal's thirty days.
    expect(solidWindow(rg.u, assembly, 'sam', live).toTick).toBe(live + t.advanceLimitDefault * TPS);
  });
});
