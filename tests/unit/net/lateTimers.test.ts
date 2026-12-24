/** What late timers do to a pilot's stream: nothing, while the link has room. */
import { expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { DownstreamBudget } from '@/net/session/budget';

const LIMITS = DEFAULT_UNIVERSE_RULES.limits;
const SECONDS = 20;

/** A pilot's own craft in every pass of the server and the ships around it at `nearRate`: how often a second the latter were sent. The passes come `gaps` ms apart, in turn. */
function nearTierRate(deltaBytes: number, gaps: readonly number[]): number {
  const budget = new DownstreamBudget({ burstSeconds: 0 });
  const neighbours = new Uint8Array(400);
  let sent = 0;
  let due = 0;
  for (let now = 0, k = 0; now < SECONDS * 1000; now += gaps[k++ % gaps.length]!) {
    budget.offer(new Uint8Array(deltaBytes), 1, 'islandDelta:1', now);
    if (now >= due) {
      budget.offer(neighbours, 2, 'near:near', now);
      due += 1000 / LIMITS.nearRate;
    }
    for (const r of budget.take(now)) if (r.record === neighbours) sent++;
  }
  return sent / SECONDS;
}

const EVEN = [1000 / 30];
/** The timers of a machine that wakes 64 times a second: no pass is ever a control tick after the last one. */
const COARSE = [31.25, 46.875];

it('the ships around a pilot are sent at the rate of the rules, however late the server\'s timers are', () => {
  for (const gaps of [EVEN, COARSE]) expect(nearTierRate(200, gaps)).toBeGreaterThan(LIMITS.nearRate * 0.95);
});

it('minutes of quiet flight leave the burst allowance to the break-up that may follow', () => {
  const budget = new DownstreamBudget();
  let now = 0;
  for (let k = 0; now < 300_000; now += COARSE[k++ % COARSE.length]!) {
    budget.offer(new Uint8Array(200), 1, 'islandDelta:1', now);
    budget.take(now);
  }
  expect(budget.burstLeft(now)).toBeCloseTo(LIMITS.downstreamBurstSeconds * (1 - LIMITS.downstreamBurstStructureShare), 3);
});

it('they give way to the pilot\'s own craft where the link has no room for both, and keep the rate that is guaranteed', () => {
  // (What the pilot's own craft is guaranteed, `deltaRateFloor`, is most of the link.)
  const own = Math.ceil((0.9 * LIMITS.downstreamBytesPerSecond) / LIMITS.deltaRateFloor);
  for (const gaps of [EVEN, COARSE]) {
    const rate = nearTierRate(own, gaps);
    expect(rate).toBeGreaterThan(LIMITS.deltaFarRateFloor * 0.9);
    expect(rate).toBeLessThan(LIMITS.nearRate / 2);
  }
});
