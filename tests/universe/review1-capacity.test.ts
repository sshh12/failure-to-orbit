/**
 * What a rate request and a fork cost the directory's one thread when the pilot's orbit spans a shell of thousands of
 * passive objects, and what one account can make it spend. Stated in counts (rows of the shell asked, chains made), which
 * do not depend on the machine, with the answers checked beside them.
 */
import { describe, expect } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { mayLeave } from '@/universe/clockPlan';
import { TPS, aboutBody, circular, craft, crossing, fly, rig, rulesWith, ship, type Rig } from './fixtures';
import { rule } from './mutation';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** `count` pieces of debris in one shell: 7,000 km +- 10 km, every plane, each a little eccentric so that its radial band holds the shell. */
function shell(rg: Rig, count: number, seed = 5): void {
  const next = rng(seed);
  for (let i = 0; i < count; i++) {
    const s = circular(rg.mu, 7_000_000 + (next() - 0.5) * 20_000, next() * Math.PI, next() * 2 * Math.PI, next() * 2 * Math.PI);
    const v = v3.scale(s.v, 1 + (next() - 0.5) * 0.006);
    rg.u.addPassive({ id: `d${i}`, kind: 'debris', crafts: [craft(`d${i}`, null, { command: false })], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, r: s.r, v, radius: 2, massKg: 400 }, null);
  }
}

const X1000 = WARP_LEVELS.indexOf(1000);

describe('review 1, finding 11: a rate request, a fork and a jump cost the directory little and bounded', () => {
  /** A shell of 2,000, a mover through it with a crosser on its way, the pilot seated. */
  async function crowded(): Promise<{ rg: Rig; crossAt: number }> {
    const rg = await rig(rulesWith({ limits: { timeMessages: 1000 } }));
    shell(rg, 2000);
    // (A circle inside the shell's band: every row shares its radial band, and the altitude ladder does not change on the way.)
    const s = circular(rg.mu, 7_000_000, 0.7, 1.3, 0.4);
    const live = rg.u.liveTick();
    const crossAt = live + 5 * 3600 * TPS;
    rg.u.addPassive({ id: 'crosser', kind: 'debris', crafts: [craft('crosser', null, { command: false })], tick: live, bodyId: rg.earth, landed: false, ...crossing(rg, s, live, crossAt, 4), radius: 2, massKg: 400 }, null);
    ship(rg, 'mover', 'ann', s);
    fly(rg, 'ann', 'mover');
    rg.effects();
    return { rg, crossAt };
  }

  rule(['screen.paths', 'screen.kept'], 'the shell is sorted out before a chain is made, and what is left is KEPT with the trajectory: the first rate request asks every row once and makes chains for a handful; a repeat asks none of them again; a row that enters the shell afterwards is the only one asked; the clock stops before the crosser as it did', async () => {
    const { rg, crossAt } = await crowded();
    const lead = rg.u.rules.time.encounterLeadTime * TPS;
    expect(rg.u.chains.size).toBeLessThanOrEqual(1);
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: X1000 })).toMatchObject({ ok: true });
    const own = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    // THE ANSWER IS THE ANSWER: the clock runs to 10 s before the crosser and no further.
    expect(own.untilWhy).toBe('encounter');
    expect(Math.abs(own.untilTick! - (crossAt - lead))).toBeLessThan(2 * TPS);
    // Every row of the shell (and the crosser) was asked once; chains exist for the mover and for the few rows whose paths come near.
    const asked = rg.u.screenWork.rowsAsked;
    expect(asked).toBeGreaterThanOrEqual(2000);
    expect(asked).toBeLessThanOrEqual(2 * 2001);
    expect(rg.u.chains.size).toBeLessThan(60);
    expect(rg.u.chains.has('crosser')).toBe(true);
    // A REPEAT: down to 1x and up again. Nothing of the shell is asked again.
    rg.wait(1);
    rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: 0 });
    rg.wait(1);
    expect(rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: X1000 })).toMatchObject({ ok: true });
    expect(rg.u.screenWork.rowsAsked - asked).toBe(0);
    expect(own.untilWhy).toBe('encounter');
    expect(Math.abs(own.untilTick! - (crossAt - lead))).toBeLessThan(2 * TPS);
    // A ROW THAT ENTERS THE SHELL SINCE is asked, alone: a second crosser, an hour before the first.
    rg.wait(1);
    rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: 0 });
    const at = rg.u.tickOf(own);
    const mover = rg.u.vessel('mover')!;
    const now = aboutBody(rg, mover, at) ?? aboutBody(rg, mover, mover.headTick)!;
    const sooner = crossAt - 3600 * TPS;
    rg.u.addPassive({ id: 'sooner', kind: 'debris', crafts: [craft('sooner', null, { command: false })], tick: at, bodyId: rg.earth, landed: false, ...crossing(rg, { r: now.r, v: now.v }, Math.max(at, mover.headTick), sooner, 4), radius: 2, massKg: 400 }, null);
    const before = rg.u.screenWork.rowsAsked;
    rg.wait(1);
    expect(rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: X1000 })).toMatchObject({ ok: true });
    expect(rg.u.screenWork.rowsAsked - before).toBeLessThanOrEqual(2);
    expect(own.limitedBy?.vesselIds).toContain('sooner');
    expect(Math.abs(own.untilTick! - (sooner - lead))).toBeLessThan(2 * TPS);
  }, 120_000);

  rule(['screen.plane'], 'a departure (30 s) asks the band and the path only of the rows whose PLANE the vessel can reach in that time: a few in a hundred; a ram on the way is found as before', async () => {
    const { rg } = await crowded();
    const rec = rg.u.vessel('mover')!;
    const live = rg.u.liveTick();
    expect(mayLeave(rg.u, rec, live)).toEqual({ ok: true });
    // 228 km of travel against 7,000 km: the planes within reach are about 3 in 100.
    expect(rg.u.screenWork.rowsAsked).toBeLessThan(2000 * 0.12);
    // A piece on a crossing 12 s ahead, 4 m off: the departure is refused, and names it.
    rg.u.addPassive({ id: 'ram', kind: 'debris', crafts: [craft('ram', null, { command: false })], tick: live, bodyId: rg.earth, landed: false, ...crossing(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, live + 12 * TPS, 4), radius: 2, massKg: 400 }, null);
    expect(mayLeave(rg.u, rec, live)).toMatchObject({ ok: false, vesselIds: ['ram'] });
  }, 120_000);

  rule(['limits.replanCpu'], '26, the CPU budget of an account: time requests that plan are charged what they took; over the budget of the window the next one is answered "Busy: try again in N s" and nothing is queued; a request that slows the clock is never refused; when the window has passed the account plans again', async () => {
    const rg = await rig(rulesWith({ limits: { timeMessages: 1000 } }));
    const budget = rg.u.rules.limits.replanCpuBudget;
    const windowS = rg.u.rules.limits.timeMessageWindow;
    ship(rg, 'mover', 'ann', circular(rg.mu, 8_000_000));
    fly(rg, 'ann', 'mover');
    // Every time request costs 60 ms of the directory's thread (the model's CPU clock).
    rg.time.cpuPerRead(0.6 * budget);
    const up = (): ReturnType<typeof rg.u.timeRequest> => rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(50) });
    const down = (): ReturnType<typeof rg.u.timeRequest> => rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!), { kind: 'setRate', warpIndex: 0 });
    expect(up()).toMatchObject({ ok: true });
    rg.wait(1);
    expect(down()).toMatchObject({ ok: true });
    // 120 ms of 100 are on the books: the next request that would plan is refused, with the time to try again.
    rg.wait(1);
    const busy = up();
    expect(busy.ok).toBe(false);
    expect(busy.reason).toBe(`Busy: try again in ${windowS - 2} s`);
    expect(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!.rate).toBe(1);
    // Nothing was queued: after the time it was told, the account asks again and is answered.
    rg.wait(windowS - 2);
    expect(up()).toMatchObject({ ok: true });
    expect(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!.rate).toBe(50);
    // Over the budget again (60 + 60 ms): SLOWING DOWN IS NEVER REFUSED FOR IT.
    rg.wait(1);
    expect(down()).toMatchObject({ ok: true });
    expect(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!.rate).toBe(1);
    expect(up()).toMatchObject({ ok: false, reason: expect.stringMatching(/^Busy: try again in \d+ s$/) });
    // Another account was never affected.
    ship(rg, 'other', 'bea', circular(rg.mu, 9_000_000));
    fly(rg, 'bea', 'other');
    expect(rg.u.timeRequest('bea', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(50) })).toMatchObject({ ok: true });
  });
});
