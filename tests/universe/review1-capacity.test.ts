/**
 * REVIEW 1, FINDING 11 (lead decision F11): what a rate request, a fork and a jump cost the directory's one
 * thread when the pilot's orbit spans a shell of 10,000 passive objects, and what one account can make it spend.
 *
 * The reviewer's scenario: 10,000 clear orbits in a 20 km shell (7,000 km +- 10 km, every plane), the pilot on an
 * ellipse through all of it; `setRate 1000x` repeated with `1x` between; then a fork from the live clock and a
 * jump. MEASURED (2026-12-02, this machine while it was shared with other builders' suites; the reviewer's
 * own figures on a quiet one were 160 to 200 ms a request):
 *   before the fix   the fork's departure screening 179 ms (a second pilot's 106 ms); `setRate` the first
 *                    469 ms, the repeats 232 to 331 ms; a jump of a day 358 ms;
 *   after            4.1 ms (2.6 ms); 19 ms, the repeats 0.08 to 0.53 ms; 1.7 ms.
 * The bounds asserted are the lead's: the first request under 50 ms, every repeat under 5 ms, a fork's
 * departure screening under 5 ms. The other tests of this file state the same in COUNTS (rows of the shell
 * asked, chains made), which do not depend on the machine, and that the answers are the answers of before.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { mayLeave } from '@/universe/clockPlan';
import { DAY, TPS, aboutBody, circular, craft, crossing, fly, rig, rulesWith, ship, type Rig } from './fixtures';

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

/** A state on an ellipse about the Earth through the whole shell: periapsis 6,900 km, apoapsis 7,150 km. */
function throughTheShell(rg: Rig, inc: number, lan: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } {
  const rp = 6_900_000;
  const ra = 7_150_000;
  const s = circular(rg.mu, rp, inc, lan, 0.3);
  const a = (rp + ra) / 2;
  return { r: s.r, v: v3.scale(v3.normalize(s.v), Math.sqrt(rg.mu * (2 / rp - 1 / a))) };
}

const X1000 = WARP_LEVELS.indexOf(1000);

/** Wall time of one call, ms. */
function timed<T>(fn: () => T): { ms: number; value: T } {
  const t0 = performance.now();
  const value = fn();
  return { ms: performance.now() - t0, value };
}

describe('review 1, finding 11: a rate request, a fork and a jump cost the directory little and bounded', () => {
  it('MEASURED: one orbit through a shell of 10,000 passive objects: setRate 1000x repeated, then a fork from the live clock and a jump', async () => {
    // (The budget of one account is not what is measured here: it is given room.)
    const rg = await rig(rulesWith({ limits: { timeMessages: 1000, replanCpuBudget: 1e9 } }));
    shell(rg, 10_000);
    ship(rg, 'mover', 'ann', throughTheShell(rg, 0.7, 1.3));
    fly(rg, 'ann', 'mover');
    rg.effects();
    // A pilot on the live clock who asks for a rate is forked onto a clock of her own (U11: `mayLeave`).
    const rec = rg.u.vessel('mover')!;
    // (The first call of a process compiles what it runs; a directory's thread is warm. The median of five.)
    const median = (fn: () => ReturnType<typeof mayLeave>): { ms: number; value: ReturnType<typeof mayLeave> } => {
      const runs = [0, 1, 2, 3, 4].map(() => timed(fn));
      return { ms: runs.map((r) => r.ms).sort((a, b) => a - b)[2]!, value: runs[0]!.value };
    };
    const leave = median(() => mayLeave(rg.u, rec, rg.u.liveTick()));
    expect(leave.value.ok).toBe(true);
    const first = timed(() => rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: X1000 }));
    expect(first.value).toMatchObject({ ok: true });
    const own = rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!;
    expect(own.kind).toBe('private');
    expect(own.rate).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
    const repeats: number[] = [];
    const between: number[] = [];
    for (let i = 0; i < 6; i++) {
      rg.wait(1);
      const down = timed(() => rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: 0 }));
      expect(down.value).toMatchObject({ ok: true });
      between.push(down.ms);
      rg.wait(1);
      const up = timed(() => rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: X1000 }));
      expect(up.value).toMatchObject({ ok: true });
      expect(own.rate).toBeGreaterThan(rg.u.rules.time.physicsWarpMax);
      repeats.push(up.ms);
    }
    // A second pilot of the same clock... is on her own: a fork is a pilot leaving the live clock. Its departure screening, again, with the first one's clearance kept.
    ship(rg, 'second', 'bea', throughTheShell(rg, 1.1, 0.2));
    fly(rg, 'bea', 'second');
    const fork = median(() => mayLeave(rg.u, rg.u.vessel('second')!, rg.u.liveTick()));
    expect(fork.value.ok).toBe(true);
    // A jump of a day from 1x.
    rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'setRate', warpIndex: 0 });
    rg.wait(1);
    const jump = timed(() => rg.u.timeRequest('ann', rg.u.tickOf(own), { kind: 'jumpToTick', tick: rg.u.tickOf(own) + DAY }));
    expect(jump.value.ok === true || typeof jump.value.reason === 'string').toBe(true);
    console.log(
      `finding 11, one orbit through a shell of 10,000 passive objects:\n  the departure screening of the fork (mayLeave) ${leave.ms.toFixed(2)} ms; a second pilot's ${fork.ms.toFixed(2)} ms\n  setRate 1000x: the first ${first.ms.toFixed(1)} ms; the repeats ${repeats.map((x) => x.toFixed(2)).join(', ')} ms (1x between: ${between.map((x) => x.toFixed(2)).join(', ')} ms)\n  a jump of a day: ${jump.ms.toFixed(1)} ms (${jump.value.ok ? 'made' : `refused: ${jump.value.reason}`})`,
    );
    expect(first.ms).toBeLessThan(50);
    for (const ms of repeats) expect(ms).toBeLessThan(5);
    expect(leave.ms).toBeLessThan(5);
    expect(fork.ms).toBeLessThan(5);
  }, 300_000);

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

  it('the shell is sorted out before a chain is made, and what is left is KEPT with the trajectory: the first rate request asks every row once and makes chains for a handful; a repeat asks none of them again; a row that enters the shell afterwards is the only one asked; the clock stops before the crosser as it did', async () => {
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

  it('a departure (30 s) asks the band and the path only of the rows whose PLANE the vessel can reach in that time: a few in a hundred; a ram on the way is found as before', async () => {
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

  it('26, the CPU budget of an account: time requests that plan are charged what they took; over the budget of the window the next one is answered "Busy: try again in N s" and nothing is queued; a request that slows the clock is never refused; when the window has passed the account plans again', async () => {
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
