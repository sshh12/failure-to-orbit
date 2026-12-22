/**
 * REVIEW 1 OF THE PACKAGE (docs/qa/v2/universe-directory.review-1.md), THE PAD FINDINGS, each as the reviewer's
 * scenario through the public surface (`Universe`), failing on the code the review read and passing on the fix,
 * finding 1 (every pad timer is its interval's own), 8 (the queue is served in order),
 * 12 (the estimate never promises less than what is booked, and says why it grew), 15 (a pad is not free while
 * anything rests inside its keep-out), 18 (a rules change and a withdrawn pad), 19 (`spawn` sweeps first).
 */
import { describe, expect, it } from 'vitest';
import type { PadClass } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import { CensusBook } from '@/universe/messages';
import { padsOf, recoverResting, withdrawPad } from '@/universe/pads';
import type { VehicleFacts } from '@/universe/records';
import { TPS, circular, pick, rig, rulesWith, type Rig } from './fixtures';
import { lookAtPads, padFaults, padWatch } from './padView';

const FACTS: Record<PadClass, VehicleFacts> = {
  light: { vehicleId: 'light-test', massKg: 50_000, diameter: 2, radius: 15, command: true },
  medium: { vehicleId: 'medium-test', massKg: 500_000, diameter: 8, radius: 30, command: true },
  heavy: { vehicleId: 'heavy-test', massKg: 2_500_000, diameter: 9.4, radius: 55, command: true },
};

/** The site with the most pads, and its pads by class. */
function siteOf(rg: Rig): { siteId: string; byClass: Record<PadClass, string[]> } {
  const pads = [...padsOf(rg.u).values()];
  const counts = new Map<string, number>();
  for (const p of pads) counts.set(p.siteId, (counts.get(p.siteId) ?? 0) + 1);
  const siteId = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
  const byClass: Record<PadClass, string[]> = { light: [], medium: [], heavy: [] };
  for (const p of pads) if (p.siteId === siteId) byClass[p.class].push(p.padId);
  return { siteId, byClass };
}

let reqId = 0;
function launch(rg: Rig, accountId: string, siteId: string, pad: string, cls: PadClass = 'light', slot: SpawnRequest['slot'] = { kind: 'live' }) {
  rg.u.connect(accountId);
  return rg.u.spawn(accountId, ++reqId, { vehicleId: 'x', site: siteId, pad, slot, name: 'Test' }, FACTS[cls]);
}

/** The vehicles that stand on a pad, by the clock they are on. */
const standingOn = (rg: Rig, padKey: string): string[] => [...rg.u.vessels.values()].filter((r) => r.pad === padKey).map((r) => `${r.id}@${r.clockId}`).sort();

describe('review 1, finding 1: every timer of a pad is its interval\'s own', () => {
  it('a live seat and a cohort seat of ONE pad, neither flown to: each is rolled back after its own hold, and a later live spawn is the only vehicle on the pad', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.light[0]!;
    const key = `${siteId}/${pad}`;
    const hold = rg.u.rules.pads.reservationHold;
    const watch = padWatch();
    const look = (): void => lookAtPads(rg.u, watch, 'finding 1');
    const ann = launch(rg, 'ann', siteId, pad);
    look();
    rg.wait(5);
    // bob takes THE SAME pad on the next cohort clock: one timetable, two clocks, both intervals alive now.
    const bob = launch(rg, 'bob', siteId, pad, 'light', { kind: 'cohort', tick: rg.u.liveTick() + rg.u.rules.time.cohortBucket * TPS });
    if (ann.state !== 'seated' || bob.state !== 'seated') throw new Error('not seated');
    expect(bob.padId).toBe(pad);
    expect(bob.clockId).not.toBe('live');
    look();
    rg.effects();
    rg.wait(hold - 5 - 1);
    look();
    expect(rg.u.vessels.has(ann.vesselId)).toBe(true);
    expect(rg.u.vessels.has(bob.vesselId)).toBe(true);
    // ann's hold ends 90 s after HER seat: she is rolled back and told; bob's seat stands for five seconds more.
    rg.wait(2);
    look();
    expect(rg.u.vessels.has(ann.vesselId)).toBe(false);
    expect(rg.u.vessels.has(bob.vesselId)).toBe(true);
    expect(pick(rg.effects(), 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId, padId: pad, reason: 'rolledBack' }]);
    rg.wait(5);
    look();
    expect(rg.u.vessels.has(bob.vesselId)).toBe(false);
    expect(pick(rg.effects(), 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'bob', siteId, padId: pad, reason: 'rolledBack' }]);
    expect(standingOn(rg, key)).toEqual([]);
    // The reviewer's 425 s: the pad is free on the live clock and carl's live spawn is the only vehicle on it.
    rg.wait(425 - hold - 6);
    look();
    expect(rg.u.padStates(siteId).find((p) => p.padId === pad)!.state).toBe('free');
    const carl = launch(rg, 'carl', siteId, pad);
    look();
    if (carl.state !== 'seated') throw new Error('carl not seated');
    expect(standingOn(rg, key)).toEqual([`${carl.vesselId}@live`]);
    expect([padFaults(watch, 'twoOnPad'), padFaults(watch, 'unflownPastHold'), padFaults(watch, 'stayPastCap')]).toEqual([0, 0, 0]);
  });

  it('two flown seats of one pad on two clocks: each stay ends by its own deadline and its own up-time cap, and a grace of one is not the other\'s', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.light[0]!;
    const p = rg.u.rules.pads;
    const ann = launch(rg, 'ann', siteId, pad);
    rg.u.flownTo('ann');
    rg.wait(5);
    const bucket = rg.u.rules.time.cohortBucket * TPS;
    // Two buckets ahead: ann's whole stay (maxStay + safing) lies before bob's interval.
    const bob = launch(rg, 'bob', siteId, pad, 'light', { kind: 'cohort', tick: rg.u.liveTick() + 2 * bucket });
    if (ann.state !== 'seated' || bob.state !== 'seated') throw new Error('not seated');
    expect(bob.padId).toBe(pad);
    rg.u.flownTo('bob');
    // bob's socket drops: HIS grace runs; ann's seat has none.
    rg.u.socketLost('bob');
    rg.effects();
    rg.wait(p.disconnectGrace + 1);
    expect(rg.u.vessels.has(bob.vesselId)).toBe(false);
    expect(rg.u.vessels.has(ann.vesselId)).toBe(true);
    expect(pick(rg.effects(), 'padReleased')).toEqual([expect.objectContaining({ accountId: 'bob', reason: 'rolledBack' })]);
    // ann's stay ends at HER deadline (she flew to the craft at her seat): maxStay of the pad's clock.
    rg.wait(p.maxStay - p.disconnectGrace - 5 - 3);
    expect(rg.u.vessels.has(ann.vesselId)).toBe(true);
    rg.wait(3);
    expect(rg.u.vessels.has(ann.vesselId)).toBe(false);
    expect(pick(rg.effects(), 'padReleased')).toEqual([expect.objectContaining({ accountId: 'ann', reason: 'rolledBack' })]);
  });
});

describe('review 1, finding 9: a vehicle on its pad does not leave the clock its pad is booked on', () => {
  it('seated and flown to: a jump to a tick, a jump onto a cohort clock, a hold and an ask-to-advance are refused on the pad; a rate request is answered 1x; a later cohort spawn is alone on the pad', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.light[0]!;
    const key = `${siteId}/${pad}`;
    const ann = launch(rg, 'ann', siteId, pad);
    if (ann.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    const cohort = rg.u.cohortClock(2);
    const live = rg.u.liveTick();
    // The reviewer's requests, each refused with the reason a player can read.
    const day = rg.u.timeRequest('ann', live, { kind: 'jumpToTick', tick: live + 86400 * TPS });
    expect(day).toMatchObject({ ok: false });
    expect(day.reason).toMatch(/On the pad/);
    const onto = rg.u.timeRequest('ann', live, { kind: 'jumpToClock', clockId: cohort.id });
    expect(onto).toMatchObject({ ok: false });
    expect(onto.reason).toMatch(/On the pad/);
    expect(rg.u.timeRequest('ann', live, { kind: 'hold', on: true })).toMatchObject({ ok: false });
    const rec = rg.u.vessel(ann.vesselId)!;
    expect(rec.clockId).toBe('live');
    expect(rec.pad).toBe(key);
    expect(rec.headTick).toBeLessThanOrEqual(rg.u.liveTick());
    // A rate request is not a way off the pad: 1x inside the launch range, the vehicle where it stood.
    const rate = rg.u.timeRequest('ann', live, { kind: 'setRate', warpIndex: 6 });
    expect(rate).toMatchObject({ ok: true, rate: 1 });
    expect(rg.u.vessel(ann.vesselId)!.pad).toBe(key);
    // bob's spawn on that cohort clock, asked onto the same pad, is seated there alone on its clock.
    const bob = launch(rg, 'bob', siteId, pad, 'light', { kind: 'cohort', tick: rg.u.tickOf(cohort) });
    if (bob.state !== 'seated') throw new Error('bob not seated');
    expect(bob.clockId).toBe(cohort.id);
    const onCohort = [...rg.u.vessels.values()].filter((r) => r.pad !== null && r.clockId === cohort.id).map((r) => `${r.id}@${r.pad}`);
    expect(onCohort).toEqual([`${bob.vesselId}@${siteId}/${bob.padId}`]);
  });

  it('a pilot who leaves the craft on its pad gives the pad up: rolled back to the hangar at once, no debris, the pad free, the session told', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.light[0]!;
    const ann = launch(rg, 'ann', siteId, pad);
    if (ann.state !== 'seated') throw new Error('not seated');
    rg.u.flownTo('ann');
    rg.effects();
    expect(rg.u.leave('ann')).toMatchObject({ ok: true });
    const fx = rg.effects();
    expect(rg.u.vessels.has(ann.vesselId)).toBe(false);
    expect([...rg.u.vessels.values()].filter((r) => r.pad !== null).map((r) => r.id)).toEqual([]);
    expect(pick(fx, 'padReleased')).toEqual([{ kind: 'padReleased', accountId: 'ann', siteId, padId: pad, reason: 'rolledBack' }]);
    expect(pick(fx, 'removed')).toContainEqual(expect.objectContaining({ vesselId: ann.vesselId, reason: 'rolledBack' }));
    expect(rg.u.passiveCount).toBe(0);
    expect(rg.u.padStates(siteId).find((p) => p.padId === pad)!.state).toBe('free');
    expect(rg.u.pilots.get('ann')).toMatchObject({ vesselId: null, clockId: null });
  });
});

describe('review 1, finding 8: the visible queue is served in order', () => {
  /** One usable heavy pad at the site (the others withdrawn), and a cohort seat on it that was never flown to: rolled back, it leaves a finished interval at ticks AHEAD of the live clock. Returns the rig 5 s of live time before those ticks end. */
  async function finishedAhead(): Promise<{ rg: Rig; siteId: string; pad: string }> {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = byClass.heavy[0]!;
    for (const other of byClass.heavy.slice(1)) withdrawPad(rg.u, siteId, other);
    const bucket = rg.u.rules.time.cohortBucket;
    const hold = rg.u.rules.pads.reservationHold;
    const bob = launch(rg, 'bob', siteId, pad, 'heavy', { kind: 'cohort', tick: rg.u.liveTick() + bucket * TPS });
    if (bob.state !== 'seated') throw new Error('bob not seated');
    // The hold runs out: the cohort interval ends at the cohort's tick then, `bucket + hold` s ahead of where the live clock began.
    rg.wait(hold);
    expect(rg.u.vessels.has(bob.vesselId)).toBe(false);
    rg.wait(bucket - 5);
    rg.effects();
    return { rg, siteId, pad };
  }

  it('a finished interval is read by its end: a live request 5 s before those ticks end is told 5 s, and is seated when they have passed', async () => {
    const { rg, siteId, pad } = await finishedAhead();
    const ann = launch(rg, 'ann', siteId, pad, 'heavy');
    // The reviewer's run: "65 s" (one planning cycle from the finished interval's start, and a safing from now).
    expect(ann).toMatchObject({ state: 'queued', position: 1, etaSeconds: 5 });
    rg.wait(5);
    expect(pick(rg.effects(), 'seatResult')).toEqual([expect.objectContaining({ accountId: 'ann', ok: true, clockId: 'live' })]);
    expect(rg.u.pilots.get('ann')!.vesselId).not.toBeNull();
  });

  it('a request that arrives when the pad has become free by the passing of ticks does not go ahead of the one that waits: the first in the queue is seated, the newcomer queued behind', async () => {
    const { rg, siteId, pad } = await finishedAhead();
    expect(launch(rg, 'ann', siteId, pad, 'heavy')).toMatchObject({ state: 'queued', position: 1 });
    rg.effects();
    // Five seconds pass with nobody running the directory's timers (the host is busy, or nothing was due): carl asks.
    rg.time.advance(5000);
    const carl = launch(rg, 'carl', siteId, pad, 'heavy');
    // The reviewer's run: carl was seated at once on that pad, and ann after his unflown seat was rolled back, 95 s later.
    expect(carl).toMatchObject({ state: 'queued', position: 1 });
    expect(pick(rg.effects(), 'seatResult')).toEqual([expect.objectContaining({ accountId: 'ann', ok: true })]);
    expect(rg.u.pilots.get('ann')!.vesselId).not.toBeNull();
    expect(rg.u.pilots.get('carl')!.vesselId).toBeNull();
  });
});

describe('review 1, finding 19: the sweep runs first, before the answer', () => {
  it('with every pilot in the menu and no island, a census document and a spawn do not show or keep what is past its removal time', async () => {
    const e = rulesWith({ expiry: { debrisRetention: 600 } });
    for (const ask of ['census', 'spawn'] as const) {
      const rg = await rig(e);
      const { siteId, byClass } = siteOf(rg);
      rg.u.addPassive({ id: 'old', kind: 'debris', crafts: [{ craftId: 'old', parent: null, ownerId: null, vehicleId: 'x', name: 'old', command: false, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, r: circular(rg.mu, 8_000_000).r, v: circular(rg.mu, 8_000_000).v, radius: 2, massKg: 500 });
      rg.u.connect('zed');
      rg.u.sweep();
      // Nobody asks for twenty minutes (no host upkeep, no timer): the debris is past its 600 s.
      rg.time.advance(1_200_000);
      expect(rg.u.vessels.has('old')).toBe(true);
      if (ask === 'census') {
        const doc = new CensusBook(rg.u, 2, 16).snapshot(rg.earth);
        expect(doc.entries.map((x) => x.vesselId)).not.toContain('old');
      } else launch(rg, 'zed', siteId, byClass.light[0]!);
      expect(rg.u.vessels.has('old')).toBe(false);
    }
  });
});

/**
 * REVIEW 1, FINDING 12 (lead decision F12; D13 replaced): the reviewer's run. Every heavy pad of the site taken
 * and flown to; one more request at 10 s. Under D13 it was told "140 s", nothing for 150 s, then "20 s" every
 * 40 s until it was seated after 290 s. What a waiting player is promised now: NO QUOTE IS EVER PASSED WITHOUT A
 * LATER ONE, WITH ITS REASON, HAVING BEEN SENT FIRST.
 */
describe('review 1, finding 12: the estimate of the queue never promises less than what is booked', () => {
  type Told = { atWallMs: number; readyWallMs: number; etaSeconds: number; reason: { kind: string; seconds: number } | null };

  /** The reviewer's run, second by second, until the request is seated: every message it was sent, and the checks of the promise at every second. */
  async function run(enginesRun: boolean, othersAt: readonly number[] = []): Promise<{ told: Told[]; seatedAfter: number; rg: Rig; start: number }> {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const start = rg.time.wallMs();
    const occupants: string[] = [];
    for (const [i, pad] of byClass.heavy.entries()) {
      const a = launch(rg, `h${i}`, siteId, pad, 'heavy');
      if (a.state !== 'seated') throw new Error('not seated');
      rg.u.flownTo(`h${i}`);
      occupants.push(a.vesselId);
    }
    rg.wait(10);
    rg.effects();
    const first = launch(rg, 'late', siteId, byClass.heavy[0]!, 'heavy');
    expect(first).toMatchObject({ state: 'queued', position: 1, etaSeconds: rg.u.rules.pads.meanCycle - 10, reason: null });
    const told: Told[] = [];
    let seatedAfter = -1;
    const take = (): void => {
      for (const e of rg.effects()) {
        if (e.kind === 'spawnQueued' && e.accountId === 'late') told.push({ atWallMs: rg.time.wallMs(), readyWallMs: rg.time.wallMs() + e.etaSeconds * 1000, etaSeconds: e.etaSeconds, reason: e.reason });
        if (e.kind === 'seatResult' && e.accountId === 'late' && e.ok && seatedAfter < 0) seatedAfter = (rg.time.wallMs() - start) / 1000;
      }
    };
    take();
    expect(told).toHaveLength(1);
    for (let s = 0; s < 900 && seatedAfter < 0; s++) {
      rg.wait(1);
      // (Engines that run on every pad: each island reports its vehicle as integrated, and each stay is extended once.)
      if (enginesRun) for (const id of occupants) if (rg.u.vessels.has(id)) rg.u.vessel(id)!.integrated = true;
      // (More requests, behind the first.)
      const at = othersAt.indexOf((rg.time.wallMs() - start) / 1000);
      if (at >= 0) expect(launch(rg, `later${at}`, siteId, byClass.heavy[0]!, 'heavy')).toMatchObject({ state: 'queued', position: 2 + at });
      take();
      if (seatedAfter >= 0) break;
      // THE PROMISE: the quote in force has not been passed. When its time came, a later one had replaced it.
      const quote = told.at(-1)!;
      expect(rg.time.wallMs(), `at ${(rg.time.wallMs() - start) / 1000} s the request still waits and the last quote, made at ${(quote.atWallMs - start) / 1000} s, was ${quote.etaSeconds} s`).toBeLessThanOrEqual(quote.readyWallMs + 1000 / TPS);
    }
    return { told, seatedAfter, rg, start };
  }

  it('the reviewer\'s run: the fifth request is told 140 s; when that time comes it is told the end of what is BOOKED (the stay cap and the safing: 170 s more) and WHY (padOccupied), and it is seated inside that quote; every quote that grew carried its reason and the seconds it added', async () => {
    const { told, seatedAfter, rg, start } = await run(false);
    const p = rg.u.rules.pads;
    // Seated when the stay cap rolled the first pad back: 300 s after the seats (D13 told "20 s" four times on the way).
    expect(seatedAfter).toBe(p.maxStay);
    expect(told.map((t) => [Math.round(t.etaSeconds), t.reason?.kind ?? null, t.reason ? Math.round(t.reason.seconds) : null])).toEqual([
      [p.meanCycle - 10, null, null],
      // At 150 s, the moment the first quote names: the booked end is 300 + 20 s after the seats.
      [p.maxStay + p.safingTime - p.meanCycle, 'padOccupied', p.maxStay + p.safingTime - p.meanCycle],
    ]);
    // The second quote was made when the first one's time came, not after it.
    expect(told[1]!.atWallMs).toBeLessThanOrEqual(told[0]!.readyWallMs + 1000 / TPS);
    for (let i = 1; i < told.length; i++) {
      const grown = told[i]!.readyWallMs - told[i - 1]!.readyWallMs;
      if (grown > 1000 / TPS) {
        expect(told[i]!.reason, `the quote of ${told[i]!.etaSeconds} s grew by ${grown / 1000} s`).not.toBeNull();
        expect(told[i]!.reason!.seconds).toBeCloseTo(grown / 1000, 1);
      }
    }
    // Never seated later than the quote in force.
    expect(start + seatedAfter * 1000).toBeLessThanOrEqual(told.at(-1)!.readyWallMs + 1000 / TPS);
  });

  it('requests that arrive inside the last safing of the planning cycle move the plan by seconds: the first growth is told at once with its reason; a further one of 5 s is not worth a message, and the request is STILL told the booked end, and why, AT THE TIME ITS OWN QUOTE NAMES, not when the plan next looks', async () => {
    // (At 140 s the plan of the pad is "a safing from now", 160 s: ten seconds later than the first request was
    // told. At 145 s it is 165 s: five seconds more, under the safing that makes a message. The plan's own timer
    // would look again at 165 s.)
    const { told, seatedAfter, rg, start } = await run(false, [140, 145]);
    const p = rg.u.rules.pads;
    expect(seatedAfter).toBe(p.maxStay);
    expect(told.map((t) => [(t.atWallMs - start) / 1000, Math.round(t.etaSeconds), t.reason?.kind ?? null, t.reason ? Math.round(t.reason.seconds) : null])).toEqual([
      [10, p.meanCycle - 10, null, null],
      [140, p.safingTime, 'padOccupied', 10],
      // At 160 s, the time the quote in force names: the booked end, 160 s more.
      [140 + p.safingTime, p.maxStay + p.safingTime - (140 + p.safingTime), 'padOccupied', p.maxStay + p.safingTime - (140 + p.safingTime)],
    ]);
  });

  it('with engines running on every pad each stay is extended once: the request is told at once that the wait grew by the extension, and why (stayExtended); it is seated inside the last quote', async () => {
    const { told, seatedAfter, rg } = await run(true);
    const p = rg.u.rules.pads;
    expect(seatedAfter).toBe(p.maxStay + p.stayExtension);
    expect(told.map((t) => [Math.round(t.etaSeconds), t.reason?.kind ?? null, t.reason ? Math.round(t.reason.seconds) : null])).toEqual([
      [p.meanCycle - 10, null, null],
      [p.maxStay + p.safingTime - p.meanCycle, 'padOccupied', p.maxStay + p.safingTime - p.meanCycle],
      // At 300 s the first stay is extended by 120 s: 140 s to the new booked end, 120 s more than was told.
      [p.stayExtension + p.safingTime, 'stayExtended', p.stayExtension],
    ]);
    expect(told[2]!.atWallMs).toBeLessThan(told[1]!.readyWallMs);
  });
});

/**
 * REVIEW 1, FINDING 18: no public entry for a rules change or a withdrawn pad. `UniverseCore.rules` was set at
 * construction only, `withdrawPad` was an export of pads.ts, and the `seatResult` reasons "the rules changed"
 * and "the vehicle no longer fits" had no producer. What a queued player is told is the test.
 */
describe('review 1, finding 18: a rules change and a withdrawn pad through Universe, and what a queued player is told', () => {
  /** Every heavy pad taken and flown to, each 30 s after the one before; two heavy requests wait. */
  async function queued(): Promise<{ rg: Rig; siteId: string; heavy: string[] }> {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    for (const [i, pad] of byClass.heavy.entries()) {
      if (i > 0) rg.wait(30);
      expect(launch(rg, `h${i}`, siteId, pad, 'heavy').state).toBe('seated');
      rg.u.flownTo(`h${i}`);
    }
    expect(launch(rg, 'q1', siteId, byClass.heavy[0]!, 'heavy')).toMatchObject({ state: 'queued', position: 1 });
    expect(launch(rg, 'q2', siteId, byClass.heavy[0]!, 'heavy')).toMatchObject({ state: 'queued', position: 2 });
    rg.effects();
    return { rg, siteId, heavy: byClass.heavy };
  }

  it('Universe.withdrawPad: the pad the first request was planned on is taken out of use: both requests are told the later estimate, and why (padWithdrawn, with the seconds it adds); with every heavy pad withdrawn they are refused with the reason', async () => {
    const { rg, siteId, heavy } = await queued();
    // The first heavy pad frees first (it was taken 30 s before the next): the requests are planned on it and on the second.
    expect(rg.u.withdrawPad(siteId, heavy[0]!)).toBe(true);
    const told = pick(rg.effects(), 'spawnQueued');
    expect(told.map((t) => [t.accountId, t.position, t.reason?.kind ?? null, t.reason ? Math.round(t.reason.seconds) : null])).toEqual([
      ['q1', 1, 'padWithdrawn', 30],
      ['q2', 2, 'padWithdrawn', 30],
    ]);
    expect(rg.u.padStates(siteId).find((s) => s.padId === heavy[0])).toMatchObject({ state: 'closed', nextLiveTick: null });
    expect(rg.u.withdrawPad(siteId, 'no-such-pad')).toBe(false);
    for (const pad of heavy.slice(1)) rg.u.withdrawPad(siteId, pad);
    const results = pick(rg.effects(), 'seatResult');
    expect(results.map((r) => [r.accountId, r.ok, r.reason])).toEqual([
      ['q1', false, 'The pad was withdrawn and no other pad of the site takes the vehicle'],
      ['q2', false, 'The pad was withdrawn and no other pad of the site takes the vehicle'],
    ]);
    expect(rg.u.queue).toEqual([]);
  });

  it('Universe.setRules: with class limits under which no pad class takes the vehicle the waiting requests are refused "the vehicle no longer fits"; with fewer ship slots than an account uses its request is refused "the rules changed"; a request the new rules still allow keeps its place and is told again', async () => {
    const { rg, siteId, heavy } = await queued();
    const base = rg.u.rules;
    // (1) The heaviest class takes 2,000 t from now on: the 2,500 t vehicle of both requests fits no class.
    rg.u.setRules(rulesWith({ pads: { classLimits: { ...base.pads.classLimits, heavy: { ...base.pads.classLimits.heavy, maxLiftoffMass: 2_000_000 } } } }));
    expect(pick(rg.effects(), 'seatResult').map((r) => [r.accountId, r.ok, r.reason])).toEqual([
      ['q1', false, 'The vehicle no longer fits a pad of this site (the rules changed)'],
      ['q2', false, 'The vehicle no longer fits a pad of this site (the rules changed)'],
    ]);
    expect(rg.u.queue).toEqual([]);
    // (2) Back to the rules of before; two requests wait again, one of an account that owns two parked ships.
    rg.u.setRules(base);
    rg.u.addPassive({ id: 's1', kind: 'ship', crafts: [{ craftId: 's1', parent: null, ownerId: 'q3', vehicleId: 'x', name: 's1', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...circular(rg.mu, 7_000_000), radius: 5, massKg: 1000 });
    rg.u.addPassive({ id: 's2', kind: 'ship', crafts: [{ craftId: 's2', parent: null, ownerId: 'q3', vehicleId: 'x', name: 's2', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...circular(rg.mu, 7_100_000), radius: 5, massKg: 1000 });
    expect(launch(rg, 'q3', siteId, heavy[0]!, 'heavy')).toMatchObject({ state: 'queued', position: 1 });
    expect(launch(rg, 'q4', siteId, heavy[0]!, 'heavy')).toMatchObject({ state: 'queued', position: 2 });
    rg.effects();
    rg.u.setRules(rulesWith({ expiry: { shipSlots: 2 } }));
    const fx = rg.effects();
    expect(pick(fx, 'seatResult').map((r) => [r.accountId, r.ok, r.reason])).toEqual([['q3', false, 'The rules changed: all 2 ship slots are in use']]);
    // The other one is first now, and is told so.
    expect(pick(fx, 'spawnQueued').at(-1)).toMatchObject({ accountId: 'q4', position: 1 });
    expect(rg.u.queue.map((q) => q.accountId)).toEqual(['q4']);
    // The rules in force are the new ones: the next request of an account at the limit is refused at once.
    expect(rg.u.rules.expiry.shipSlots).toBe(2);
  });
});

/**
 * REVIEW 1, FINDING 15 (lead decision F15): a craft with its pilot aboard at rest inside a pad's keep-out. The
 * reviewer's evidence: a landed, attended craft on a pad's centre for 200 s: not recovered, the pad `free`, a
 * spawn seated on it.
 */
describe('review 1, finding 15: a pad is not free while ANY vessel is at rest inside its keep-out', () => {
  it('a landed craft with its pilot aboard on a pad\'s centre: the pad is closed (not offered, a launch that asks for it is seated on another pad), a queue behind it is told the wait and why, the pilot gets the range\'s notice, and after restRecoveryTime the craft is recovered by the range and the pad is free again', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const padId = byClass.medium[0]!;
    const pad = padsOf(rg.u).get(`${siteId}/${padId}`)!;
    const p = rg.u.rules.pads;
    // A craft that has landed on the pad's centre, its pilot aboard (its island reports it landed).
    rg.u.addPassive({ id: 'lander', kind: 'ship', crafts: [{ craftId: 'lander', parent: null, ownerId: 'lou', vehicleId: 'x', name: 'lander', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 9000 }, 'live');
    rg.u.connect('lou');
    expect(rg.u.attach('lou', 'lander', null).ok).toBe(true);
    const island = rg.u.islandOf('lander')!;
    const rest = (): boolean => rg.u.report(island.id, island.epoch, rg.u.liveTick(), [{ vesselId: 'lander', bodyId: pad.bodyId, landed: true, r: { x: pad.latitude, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, integrated: false, inContact: true, softCapture: false, replan: false }]);
    rg.wait(1);
    expect(rest()).toBe(true);
    expect(rg.u.vessel('lander')).toMatchObject({ status: 'attended', landed: true });
    rg.effects();
    // THE PAD IS CLOSED: not offered, and a launch that asks for it is seated on another pad of the class.
    expect(rg.u.padStates(siteId).find((s) => s.padId === padId)).toMatchObject({ state: 'closed' });
    const other = launch(rg, 'mia', siteId, padId, 'medium');
    expect(other.state).toBe('seated');
    if (other.state === 'seated') expect(other.padId).not.toBe(padId);
    // The range finds it (its pass of every second), tells the pilot and counts from there.
    expect(recoverResting(rg.u)).toEqual([]);
    expect(pick(rg.effects(), 'notice').filter((n) => n.accountIds.includes('lou')).map((n) => n.text)).toEqual([`RANGE: inside the keep-out of pad ${padId}: move clear, or the craft is recovered in ${p.restRecoveryTime} s`]);
    // Every other medium pad is taken: the next request waits, and is told for how long and why.
    for (const id of byClass.medium) if (id !== padId && (other.state !== 'seated' || id !== other.padId)) expect(launch(rg, `m-${id}`, siteId, id, 'medium').state).toBe('seated');
    for (const id of byClass.heavy) expect(launch(rg, `h-${id}`, siteId, id, 'medium').state).toBe('seated');
    const waits = launch(rg, 'zoe', siteId, padId, 'medium');
    expect(waits).toMatchObject({ state: 'queued', position: 1, etaSeconds: p.restRecoveryTime, reason: { kind: 'padOccupied', seconds: p.restRecoveryTime } });
    // The reviewer's 200 s are not needed: after restRecoveryTime of rest the craft is recovered, told once.
    for (let s = 1; s < p.restRecoveryTime; s++) {
      rg.wait(1);
      rest();
      expect(recoverResting(rg.u)).toEqual([]);
    }
    expect(rg.u.vessels.has('lander')).toBe(true);
    rg.wait(1);
    rest();
    rg.effects();
    expect(recoverResting(rg.u)).toEqual(['lander']);
    const fx = rg.effects();
    expect(pick(fx, 'removed').map((r) => [r.vesselId, r.reason])).toEqual([['lander', 'recovered']]);
    expect(rg.u.pilots.get('lou')).toMatchObject({ vesselId: null });
    // The pad is free again and the request that waited is seated on it.
    expect(pick(fx, 'seatResult')).toEqual([expect.objectContaining({ accountId: 'zoe', ok: true })]);
    expect(rg.u.vessel(rg.u.pilots.get('zoe')!.vesselId!)!.pad).toBe(`${siteId}/${padId}`);
  });

  it('a craft that lifts off again before the time is over is not recovered, and one that comes back to rest there is given the whole time anew', async () => {
    const rg = await rig();
    const { siteId, byClass } = siteOf(rg);
    const pad = padsOf(rg.u).get(`${siteId}/${byClass.medium[0]}`)!;
    const p = rg.u.rules.pads;
    rg.u.addPassive({ id: 'lander', kind: 'ship', crafts: [{ craftId: 'lander', parent: null, ownerId: 'lou', vehicleId: 'x', name: 'lander', command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: rg.u.liveTick() }], tick: rg.u.liveTick(), bodyId: pad.bodyId, landed: true, r: { x: pad.latitude, y: pad.longitude, z: pad.altitude }, v: { x: 0, y: 0, z: 0 }, radius: 3, massKg: 9000 }, 'live');
    rg.u.connect('lou');
    expect(rg.u.attach('lou', 'lander', null).ok).toBe(true);
    const island = rg.u.islandOf('lander')!;
    const say = (landed: boolean): void => {
      const up = { x: 6_400_000, y: 0, z: 0 };
      expect(rg.u.report(island.id, island.epoch, rg.u.liveTick(), [{ vesselId: 'lander', bodyId: pad.bodyId, landed, r: landed ? { x: pad.latitude, y: pad.longitude, z: pad.altitude } : up, v: { x: 0, y: 0, z: 0 }, integrated: !landed, inContact: landed, softCapture: false, replan: !landed }])).toBe(true);
    };
    for (let s = 0; s < p.restRecoveryTime - 5; s++) {
      rg.wait(1);
      say(true);
      expect(recoverResting(rg.u)).toEqual([]);
    }
    // It hops: off the ground for two seconds, then down on the same spot.
    rg.wait(1);
    say(false);
    recoverResting(rg.u);
    rg.wait(1);
    say(true);
    for (let s = 0; s < p.restRecoveryTime - 1; s++) {
      expect(recoverResting(rg.u)).toEqual([]);
      rg.wait(1);
      say(true);
    }
    expect(rg.u.vessels.has('lander')).toBe(true);
    rg.wait(1);
    say(true);
    expect(recoverResting(rg.u)).toEqual(['lander']);
  });
});
