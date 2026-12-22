/**
 * THE RATE CHANGE's LEAD ON A SHARED UNIVERSE (request universe-directory-49 B; the lead's answer to request lead-20: "in a
 * shared universe a change of a clock's rate takes effect a stated lead after it is decided"; `UniverseRules.time.
 * rateChangeLead`, 0.25 s; `ClockRec.pending`, the clock's word `ClockState.pending`). Switch `rate.lead`.
 *
 * THE SCENE: Ann seated in her ferry on a host AND a directory of a shared universe (the server's shape: `HostOptions.shared`,
 * `UniverseDeps.shared`), the stream of protocol 11 carrying inputs, her replica fed it alone (./replica.ts, landing by the
 * canonical cut). Flown in passes of a control tick of up-time.
 *
 *   the word and the input   at her request of 2x (decided at up-time u, her clock at tick t, 1x) the clock's record and
 *                            its word state ONE pending change - its tick the old schedule's tick at u + 250 ms, its
 *                            up-time the instant the old schedule first reads that tick, its rate 2 - and the stream
 *                            carries the `rate` input QUEUED at that tick (`ahead` = that tick less the island's)
 *   the change at its tick   until up-time reaches it the clock runs at 1x and the island's rate is 1; the island stands
 *                            at the change's tick with rate 2 applied there, and her replica with it; the schedule is
 *                            anchored again at the change (tick0 the change's tick, the anchor its up-time, rate 2,
 *                            nothing pending) and the word says so
 *   a second decision        3x asked, then 1x before the 3x takes effect: the 3x is REPLACED, and its queued input is
 *                            SUPERSEDED by one of its stamp restating 2x - the island stays at 2 through that tick; the
 *                            1x takes effect at its own decision + lead
 *   withdrawn at once        (F23; the lead's law of 2026-12-15: A DECISION THAT TAKES EFFECT AT ONCE WHILE ANOTHER IS
 *                            PENDING WITHDRAWS THE PENDING ONE) 4x pending, then her flying island falls behind (U18's own
 *                            pace, at once): the word says no pending change and the dilated rate from now; the 4x input
 *                            is superseded at its stamp by one restating the new schedule's rate there, and the island
 *                            never runs at 4; ABOVE THE PHYSICS WARP: 4x pending, then 10x at once - her island is
 *                            dissolved at the decision with the queued input in it; back at 2x a new island, nothing queued
 *   no lead                  the same request on a directory and host that are not shared (a `LocalSession`'s shape):
 *                            nothing pending, the rate in force where it is decided (today's schedule to the bit)
 * Her replica is the island's replicated hash at every pass end throughout.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { clockTickAt, clockUpMsAt } from '@/core/contracts/universe';
import type { IslandInput } from '@/sim/island';
import { decodeIslandInput } from '@/sim/island/codec';
import { clockMessageOf } from '@/universe/messages';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { messagesOver } from './portRig';
import { Replica, wireExact } from './replica';

const PASS_MS = 1000 / 30;

interface Scene {
  rg: HostRig;
  ann: Replica;
  /** The rate inputs carried to Ann's session so far: their stamp, their route and their rate. */
  rates: { tick: number; ahead: number; rate: number }[];
  /** A pass of a control tick of up-time (`workPerTick`: the caller's allowance of the pass, `RunOptions`), then Ann's take; her replica is the island at its end. */
  pass(workPerTick?: number): Promise<void>;
  islandRate(): number;
  islandTick(): number;
}

async function scene(shared: boolean): Promise<Scene> {
  const rg = await hostRig(undefined, { recordOps: true, padDuties: false, shared, sharedDirectory: shared });
  const feed = messagesOver(rg.host, rg.u, { carryInputs: true });
  rg.parked('alpha', 'ann', 0, undefined, FERRY);
  rg.seat('ann', 'alpha');
  // (Her first request, 2x, takes her off the live clock onto a private clock of her own - a fork: an island of its own,
  // whose bytes her replica is sent when it is opened - and the case's decisions are made on that clock at 2x, after the
  // first change has taken effect, with her replica holding its island: what is queued in it from then on is carried.)
  expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) }).ok).toBe(true);
  rg.host.settle();
  await rg.fly(2);
  const own = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
  expect([own.kind, own.rate, own.pending ?? null], 'her own clock at 2x, nothing pending').toEqual(['private', 2, null]);
  const ann = new Replica(rg, feed, 'ann');
  ann.cut = 'canonical';
  const rates: Scene['rates'] = [];
  const take = (): void => {
    for (const m of ann.sync()) {
      if (m.type !== 'islandOp' || m.body.op !== 'input') continue;
      const input = decodeIslandInput(m.body.input) as IslandInput;
      if (input.kind === 'rate') rates.push({ tick: m.tick, ahead: m.body.ahead, rate: input.rate });
    }
  };
  take();
  const h = (): NonNullable<ReturnType<typeof rg.host.islandOfMember>> => rg.host.islandOfMember('alpha')!;
  let slice = 0;
  return {
    rg,
    ann,
    rates,
    pass: async (workPerTick?: number) => {
      rg.time.advance(slice++ % 3 === 2 ? 34 : 33);
      await rg.host.runAwaited({ upMs: rg.time.upMs() }, workPerTick !== undefined ? { workPerTick } : undefined);
      take();
      expect(ann.island!.tick, 'Ann\'s replica stands where the island does').toBe(h().island.tick);
      expect(ann.island!.replicatedHash(), `Ann's replica at ${h().island.tick}`).toBe(h().island.replicatedHash());
    },
    islandRate: () => h().island.rate,
    islandTick: () => h().island.tick,
  };
}

const ask = (rg: HostRig, rate: number): void => {
  const answer = rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(rate as (typeof WARP_LEVELS)[number]) });
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  rg.host.settle();
};

const clockOf = (rg: HostRig) => rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;

describe('the rate change\'s lead on a shared universe (request universe-directory-49 B, lead-20)', () => {
  it('A CHANGE OF RATE ON A SHARED UNIVERSE: the word\'s pending change and the carried input name one tick a lead after the decision; the change at that tick, the schedule anchored again after it; a second decision replaces the first and supersedes its input; Ann\'s replica the island at every pass end', async () => {
    const s = await scene(true);
    const { rg } = s;
    const lead = rg.u.rules.time.rateChangeLead;
    // THE DECISION: 4x (the physics warp's top), at up-time u, her clock at 2x.
    const u = rg.time.upMs();
    ask(rg, 4);
    const c = clockOf(rg);
    expect(c.rate, 'the rate in force until the change').toBe(2);
    const p = c.pending!;
    expect(p, 'a pending change').toBeTruthy();
    const old = { tick0: c.tick0, anchorUpMs: c.anchorUpMs, rate: 2, untilTick: null };
    expect(p.tick, 'its tick: the old schedule\'s at u + lead').toBe(clockTickAt(old, u + lead * 1000));
    expect(p.upMs, 'its up-time: the instant the old schedule first reads that tick').toBe(clockUpMsAt(old, p.tick));
    expect(p.upMs).toBeLessThanOrEqual(u + lead * 1000);
    expect(p.rate).toBe(4);
    expect(clockTickAt(c, p.upMs), 'one instant').toBe(p.tick);
    // THE WORD SAYS IT, and the stream carries the rate input queued at its tick.
    expect(clockMessageOf(rg.u, 'ann', 'own')!.clock.pending).toEqual(p);
    await s.pass();
    const carried = s.rates.filter((r) => r.rate === 4);
    expect([...new Set(carried.map((r) => r.tick))], 'the carried rate input stamped at the change\'s tick').toEqual([p.tick]);
    expect(carried[0]!.ahead, 'queued: the island stood short of the change').toBeGreaterThan(0);
    // THE CHANGE AT ITS TICK: 2x up to it, 4 from it; then the schedule anchored again there.
    while (rg.time.upMs() < p.upMs) {
      expect(s.islandRate(), `the island's rate before the change (at ${s.islandTick()})`).toBe(s.islandTick() >= p.tick ? 4 : 2);
      expect(clockTickAt(clockOf(rg), rg.time.upMs())).toBeLessThan(p.tick);
      await s.pass();
    }
    for (let k = 0; k < 6; k++) await s.pass();
    const after = clockOf(rg);
    expect([after.tick0, after.anchorUpMs, after.rate, after.pending ?? null], 'anchored again at the change').toEqual([p.tick, p.upMs, 4, null]);
    expect(clockMessageOf(rg.u, 'ann', 'own')!.clock.pending).toBeNull();
    expect(s.islandRate()).toBe(4);
    expect(s.ann.island!.rate, 'her replica took the change at its tick').toBe(4);
    // A SECOND DECISION BEFORE THE FIRST TAKES EFFECT: 3x, then 1x a few passes later.
    ask(rg, 3);
    const first = clockOf(rg).pending!;
    expect(first.rate).toBe(3);
    await s.pass();
    await s.pass();
    ask(rg, 1);
    const second = clockOf(rg).pending!;
    expect(second.rate, 'the second replaces the first').toBe(1);
    expect(second.tick).toBeGreaterThan(first.tick);
    await s.pass();
    // THE FIRST's INPUT SUPERSEDED: a second rate input of its stamp restating 4x, carried after it.
    const atFirst = s.rates.filter((r) => r.tick === first.tick).map((r) => r.rate);
    expect([atFirst[0], atFirst.at(-1)], `the inputs stamped at the first change's tick (${atFirst.join(', ')}): its own, and last the one restating the rate in force`).toEqual([3, 4]);
    while (s.islandTick() < second.tick + 8) {
      if (s.islandTick() >= first.tick && s.islandTick() < second.tick) expect(s.islandRate(), `at ${s.islandTick()}: the replaced change never took effect`).toBe(4);
      await s.pass();
    }
    expect(s.islandRate()).toBe(1);
    expect(clockOf(rg).rate).toBe(1);
    expect(clockOf(rg).pending ?? null).toBeNull();
    rg.host.dispose();
  }, 120_000);

  it('A DECISION THAT TAKES EFFECT AT ONCE WHILE ANOTHER IS PENDING WITHDRAWS IT (U18\'s own pace): the word says no pending change and the new rate from now; the queued input of the withdrawn change is superseded at its stamp by one restating the rate the new schedule has there - again by every later plan before the stamp - and the island\'s rate is its clock\'s at every pass end, the withdrawn stamp passed; Ann\'s replica the island at every pass end', async () => {
    const s = await scene(true);
    const { rg } = s;
    // SHE FLIES (her island steps at every tick, so a pass that gives it less work than its steps leaves it behind).
    s.ann.press({ kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 0.2 }), sasHold: null });
    await s.pass();
    ask(rg, 4);
    const p = clockOf(rg).pending!;
    expect(p.rate).toBe(4);
    await s.pass();
    expect(s.rates.filter((r) => r.tick === p.tick).map((r) => r.rate), 'the change\'s input carried, queued').toEqual([4]);
    // HER ISLAND FALLS BEHIND BEFORE THE CHANGE (passes that give it 8 units a tick: her ferry's step weighs more than that at
    // 2x): U18 plans her clock at once at the pace her island holds (behind.ts, `lead` false). (Two such passes: one pass short
    // for its bucket is LATE, not behind, since F25 - `UniverseHost.run`; the second short pass puts it behind.)
    await s.pass(8);
    await s.pass(8);
    const c = clockOf(rg);
    expect(c.behind, 'her clock is behind').toBe(true);
    expect([c.pending ?? null, clockMessageOf(rg.u, 'ann', 'own')!.clock.pending], 'the word: no pending change').toEqual([null, null]);
    expect(c.rate, 'the new rate from now: the pace her island holds').toBeLessThan(1);
    // THE WITHDRAWN CHANGE's INPUT SUPERSEDED AT ITS STAMP, carried after it: the last of that stamp restates the new schedule's rate there.
    const atStamp = s.rates.filter((r) => r.tick === p.tick).map((r) => r.rate);
    expect(atStamp[0], 'the withdrawn change\'s own input').toBe(4);
    expect(atStamp.length, `the inputs stamped at the withdrawn change's tick (${atStamp.join(', ')})`).toBeGreaterThan(1);
    expect(atStamp.at(-1), 'the last: the rate the new schedule has there').toBeLessThan(1);
    // ... AND AT EVERY PASS END UNTIL THE STAMP IS PASSED THE ISLAND RUNS AT ITS CLOCK's RATE: kept on the work it is given, it
    // falls behind and holds its clock again pass after pass (U18 planning at once each time: the dilated pace, the 4x she
    // asked), and each of those plans restates the stamp - the restatement of an earlier one never acts against the clock.
    // (THE STEP THAT LEAVES THE STAMP, inside its pass - plans are made between passes, so the clock's rate is the pass's: the
    // island's rate there is what its queue left it at, the withdrawn input and every restatement of it applied.)
    let crossed: { island: number; clock: number } | null = null;
    rg.host.taps.push({
      advanced: (id) => {
        const h = rg.host.islandOfMember('alpha');
        if (crossed !== null || !h || id !== h.id || h.island.tick <= p.tick) return;
        crossed = { island: h.island.rate, clock: clockOf(rg).rate };
      },
    });
    let passed = false;
    for (let k = 0; k < 120 && !passed; k++) {
      await s.pass(8);
      expect(s.islandRate(), `at ${s.islandTick()}: the island's rate, its clock's`).toBe(clockOf(rg).rate);
      passed = s.islandTick() > p.tick;
    }
    expect(passed, 'her island passed the withdrawn change\'s tick').toBe(true);
    const at = crossed as { island: number; clock: number } | null;
    expect(at, 'the step that left the stamp').not.toBeNull();
    expect(at!.island, `past the withdrawn change's tick: the island at its clock's rate (${at!.clock})`).toBe(at!.clock);
    rg.host.dispose();
  }, 120_000);

  it('ABOVE THE PHYSICS WARP NO ISLAND IS STEPPED: a change to 10x decided at once while 4x is pending withdraws it - the word says no pending change and 10x from now, her island is dissolved at the decision with the queued input in it, and back at 2x her island is opened at the rate in force with nothing queued; her replica the island at every pass end', async () => {
    const s = await scene(true);
    const { rg } = s;
    ask(rg, 4);
    expect(clockOf(rg).pending?.rate).toBe(4);
    await s.pass();
    const before = rg.host.islandOfMember('alpha')!.id;
    ask(rg, 10);
    const c = clockOf(rg);
    expect([c.rate, c.pending ?? null, clockMessageOf(rg.u, 'ann', 'own')!.clock.pending], 'the word: 10x from now, nothing pending').toEqual([10, null, null]);
    expect(rg.host.islandOfMember('alpha') ?? null, 'her vessel is the directory\'s: no island holds it').toBeNull();
    expect([...rg.u.islands.values()].filter((i) => i.clockId === c.id), 'no island on her clock').toEqual([]);
    expect(rg.host.islands.has(before), 'her island, with the queued input, is gone').toBe(false);
    for (let k = 0; k < 6; k++) {
      rg.time.advance(33);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      s.ann.sync('none');
    }
    ask(rg, 2);
    const back = clockOf(rg);
    expect([back.rate, back.pending ?? null], 'back under the physics warp: at once, nothing pending').toEqual([2, null]);
    expect(s.islandRate(), 'her new island at the rate in force').toBe(2);
    for (let k = 0; k < 30; k++) {
      await s.pass();
      expect(s.islandRate()).toBe(2);
    }
    rg.host.dispose();
  }, 120_000);

  it('NO LEAD WHERE THE UNIVERSE IS NOT SHARED (a LocalSession\'s shape): the rate in force where it is decided, nothing pending; and on a shared one the lead is there', async () => {
    const local = await scene(false);
    ask(local.rg, 4);
    const c = clockOf(local.rg);
    expect([c.rate, c.pending ?? null]).toEqual([4, null]);
    expect(clockMessageOf(local.rg.u, 'ann', 'own')!.clock.pending).toBeNull();
    local.rg.host.dispose();
    const shared = await scene(true);
    ask(shared.rg, 4);
    expect(clockOf(shared.rg).pending?.rate ?? null, 'a shared universe states the change pending').toBe(4);
    shared.rg.host.dispose();
  }, 60_000);
});
