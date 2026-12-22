/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDINGS 1 AND 2, BY THE LEAD's LAWS OF REQUEST
 * universe-directory-55 - what a player meets first. The review's probes E and F1 (out/scratch/universe-directory-review-3/
 * e-pad.test.ts, f-directory.test.ts) made cases.
 *
 * F1. A TIME REQUEST THAT IS REFUSED OR CHANGES NOTHING MOVES NOBODY: a warp key on the pad or inside the launch range answers
 *     its limit and leaves the pilot on the clock she was on. AND A PILOT ON A CLOCK OF HER OWN THAT IS NOT AHEAD OF THE LIVE
 *     CLOCK CAN ALWAYS REJOIN IT, from the pad included.
 * F2. WHAT SLOWS OR STOPS TIME IS NEVER REFUSED FOR RATE; the request limit counts only what raises a rate, jumps, or asks
 *     another pilot something, and stepping the warp ladder key by key from 1x to its top is ordinary play and passes.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { forkVessel } from '@/universe/clockPlan';
import { padsOf } from '@/universe/pads';
import { LIGHT_FACTS, at, circular, fly, pick, rig, ship, type Rig } from './fixtures';

/** Ann and Bob seated on two light pads of one site, on the live clock (probe E). */
async function twoOnPads(): Promise<{ rg: Rig; ann: string; bob: string }> {
  const rg = await rig();
  const light = [...padsOf(rg.u).values()].filter((p) => p.class === 'light').sort((a, b) => (a.key < b.key ? -1 : 1));
  const site = light[0]!.siteId;
  const pads = light.filter((p) => p.siteId === site).slice(0, 2);
  const seats: string[] = [];
  for (const [i, name] of ['ann', 'bob'].entries()) {
    rg.u.connect(name);
    const a = rg.u.spawn(name, i + 1, { vehicleId: LIGHT_FACTS.vehicleId, name: `craft of ${name}`, site, pad: pads[i]!.padId, slot: { kind: 'live' } }, LIGHT_FACTS);
    if (a.state !== 'seated') throw new Error(`fixture: ${name} was ${JSON.stringify(a)}`);
    seats.push(a.vesselId);
    rg.u.noteInput(name, rg.u.liveTick());
  }
  rg.wait(5);
  rg.effects();
  return { rg, ann: seats[0]!, bob: seats[1]! };
}

describe('review 3, finding 1: a warp key on the pad (request -55, F1)', () => {
  it('A WARP KEY ON THE PAD ANSWERS ITS LIMIT AND MOVES NOBODY: Ann asks 2x on her pad on the live clock - "1x, Inside the launch range", and she, her craft and its pad interval stay on the live clock; Bob on the next pad is told nothing', async () => {
    const { rg, ann } = await twoOnPads();
    const answer = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: 1 });
    const effects = rg.effects();
    expect(answer).toEqual({ ok: true, rate: 1, clockId: 'live', reason: 'Inside the launch range' });
    expect(rg.u.pilots.get('ann')!.clockId, 'the clock Ann is on after her warp key on the pad').toBe('live');
    expect(rg.u.row(ann)!.clockId).toBe('live');
    expect(pick(effects, 'notice').filter((n) => n.notice === 'departure'), 'a departure told to anybody').toEqual([]);
    // Every key of the ladder alike, and the clock she is on stands as it stood.
    for (let index = 2; index < WARP_LEVELS.length; index++) expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: index })).toMatchObject({ ok: true, rate: 1, clockId: 'live' });
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
  });

  it('FROM THE PAD SHE CAN ALWAYS GO BACK: Ann on a clock of her own level with the live clock on her pad (as the fault left a pilot) has the REJOIN key to the live clock, and her join of it is granted - she, her craft and its interval are the live clock\'s again', async () => {
    const { rg, ann } = await twoOnPads();
    const forked = forkVessel(rg.u, rg.u.vessel(ann)!, rg.u.liveTick(), 1, 'ann');
    expect(forked.ok).toBe(true);
    const own = rg.u.pilots.get('ann')!.clockId!;
    expect(own).not.toBe('live');
    rg.wait(1);
    rg.effects();
    expect(rg.u.rejoinOffer('ann'), 'the REJOIN key of a pilot on her own clock level with the live clock, on her pad').toMatchObject({ kind: 'rejoin', toClockId: 'live' });
    const back = rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(own)!), { kind: 'jumpToClock', clockId: 'live' });
    expect(back, 'her join of the live clock from her pad').toEqual({ ok: true, clockId: 'live' });
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
    expect(rg.u.row(ann)!.clockId).toBe('live');
    expect(rg.u.rejoinOffer('ann')).toBeNull();
    // (Bob on the next pad is still on the live clock, and the pad's rule against jumps stands: a jump to a tick from the pad is refused.)
    expect(rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'jumpToTick', tick: rg.u.liveTick() + 120 * 60 })).toMatchObject({ ok: false });
  });

  it('A JOIN AT THE TICK SHE STANDS AT IS NO JUMP: Ann under thrust on a clock of her own level with the live clock joins the live clock', async () => {
    const rg = await rig();
    const s = circular(rg.mu, 7_000_000);
    ship(rg, 'a', 'ann', s);
    const seat = fly(rg, 'ann', 'a');
    // Under thrust: her island says so.
    const island = rg.u.islands.get(seat.islandId!)!;
    expect(rg.u.report(island.id, island.epoch, rg.u.liveTick(), [at('a', rg.earth, s, { integrated: true })])).toBe(true);
    const forked = forkVessel(rg.u, rg.u.vessel('a')!, rg.u.liveTick(), 1, 'ann');
    expect(forked.ok).toBe(true);
    const own = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    expect(rg.u.vessel('a')!.integrated).toBe(true);
    const back = rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'jumpToClock', clockId: 'live' });
    expect(back, 'her join of the live clock, level with her own, under thrust').toEqual({ ok: true, clockId: 'live' });
    expect(rg.u.pilots.get('ann')!.clockId).toBe('live');
  });
});

describe('review 3, finding 2: the seventh time request of ten seconds (request -55, F2)', () => {
  it('THE LADDER KEY BY KEY, THEN STOP AND HOLD: Ann steps her warp from 1x to the top of the ladder a key every 0.3 s - every key granted; the stop and the hold after them are taken; a raise back to a rate she reached is counted, and past the limit refused, while the stop after it is still taken', async () => {
    const rg = await rig();
    ship(rg, 'a', 'ann', circular(rg.mu, 60_000_000));
    fly(rg, 'ann', 'a');
    const clockOf = () => rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    const keys: string[] = [];
    for (let index = 1; index < WARP_LEVELS.length; index++) {
      const a = rg.u.timeRequest('ann', rg.u.tickOf(clockOf()), { kind: 'setRate', warpIndex: index });
      if (!a.ok) keys.push(`${WARP_LEVELS[index]}x refused: ${a.reason}`);
      rg.wait(0.3);
    }
    expect(keys, 'keys of the ladder refused').toEqual([]);
    expect(clockOf().rate).toBeGreaterThan(1);
    const stop = rg.u.timeRequest('ann', rg.u.tickOf(clockOf()), { kind: 'setRate', warpIndex: 0 });
    expect(stop, 'a stop after the ladder').toMatchObject({ ok: true, rate: 1 });
    expect(rg.u.timeRequest('ann', rg.u.tickOf(clockOf()), { kind: 'hold', on: true }), 'a hold after the stop').toMatchObject({ ok: true, rate: 0 });
    expect(rg.u.timeRequest('ann', 0, { kind: 'hold', on: false }), 'leaving the hold').toMatchObject({ ok: true });
    // The flood the limit is for: a raise to a rate already reached in the window, and down again, over and over.
    const answers: boolean[] = [];
    for (let i = 0; i < 8; i++) {
      answers.push(rg.u.timeRequest('ann', rg.u.tickOf(clockOf()), { kind: 'setRate', warpIndex: 3 }).ok);
      expect(rg.u.timeRequest('ann', rg.u.tickOf(clockOf()), { kind: 'setRate', warpIndex: 0 }), 'every stop of the flood').toMatchObject({ ok: true, rate: 1 });
    }
    expect(answers.filter((ok) => !ok).length, 'raises of the flood refused by the limit').toBeGreaterThan(0);
    expect(answers.slice(0, 5).every((ok) => ok)).toBe(true);
  });
});
