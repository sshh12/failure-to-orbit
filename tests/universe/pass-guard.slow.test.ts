/**
 * THE MOST LANDINGS OF ONE ISLAND IN ONE PASS (`PASS_LANDINGS`, `RunOptions.maxLandings`; F18). Switch
 * `host.pass.guard`.
 *
 * Why: F17's case of request universe-directory-40 (out/scratch/universe-directory/f17/probe/canonical-cut.test.ts,
 * line 70) took the live tick, which counts from the epoch (`EPOCH`, 112,588,900,000 ticks), for a tick of up-time, and
 * its first pass asked a two-member island for about 1.1e11 ticks in ONE call of the executor. An island that holds
 * two vessels never rests: the executor lands it at every formation horizon (at most `claim.neighbourRefresh`, 1,200
 * ticks) and looks at every landing - 9.4e7 landings, or 2.8e10 at the canonical cut's control ticks - and its loop
 * had no bound: the pass never ended, and every island after it in the pass waited.
 *
 * THE SCENE: Ann's and Bob's ferries 600 m apart on one orbit (inside the join distance, 1 km, outside the armed margin,
 * 200 m: one island of two, on rails), a host of a shared universe.
 *
 *   the bound      a pass of 1,000 s with `maxLandings` 40: the pass ends at its fortieth landing where the island
 *                  stands, short of its due tick; the island is behind (U18) and its pilots are told; the host counts
 *                  it and says so in words. With the switch off the same pass lands the island at its due tick.
 *   F17's pass     the pass F17's line asked (1.1e11 ticks) ends at `PASS_LANDINGS` landings, said and counted.
 */
import { describe, expect, it } from 'vitest';
import { PASS_LANDINGS } from '@/universe/host';
import { TPS } from '@/universe/records';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';

/** Ann and Bob seated in their ferries 600 m apart, flown 2 s: one island of two members, on rails. */
async function pair(): Promise<{ rg: HostRig; islandId: string }> {
  const rg = await hostRig(undefined, { padDuties: false, shared: true });
  rg.parked('alpha', 'ann', 0, undefined, FERRY);
  rg.parked('beta', 'bob', 600, undefined, FERRY);
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  // (Past the rules' `coastTimeToRails`, 0.5 s: both ferries coast on rails.)
  await rg.fly(2);
  const islandId = rg.u.vessels.get('alpha')!.islandId!;
  expect(rg.u.vessels.get('beta')!.islandId, 'one island').toBe(islandId);
  const h = rg.host.islands.get(islandId)!;
  expect(h.island.members.length).toBe(2);
  expect(h.island.mustIntegrate(), 'on rails').toBe(false);
  return { rg, islandId };
}

const toldBehind = (rg: HostRig, accountId: string): boolean =>
  (rg.seen as readonly { kind: string; notice?: string; accountIds?: readonly string[] }[]).some((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds?.includes(accountId) === true);

describe('the most landings of one island in one pass (PASS_LANDINGS)', () => {
  rule('host.pass.guard', 'A PASS OF 1,000 s WITH maxLandings 40: it ends at the fortieth landing, short of its due tick; the island is behind, Ann is told, the host counts it and says so', async () => {
    const { rg, islandId } = await pair();
    const h = rg.host.islands.get(islandId)!;
    const from = h.island.tick;
    rg.time.advance(1_000_000);
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() }, { maxLandings: 40 });
    const plan = plans.find((p) => p.islandId === islandId)!;
    const due = plan.dueTick;
    expect(due - from, 'asked: 1,000 s').toBeGreaterThanOrEqual(1000 * TPS);
    expect(h.island.tick, 'it moved').toBeGreaterThan(from);
    expect(h.island.tick, 'the pass ended short of its due tick').toBeLessThan(due);
    expect(h.guarded, 'counted on the island').toBe(1);
    expect(rg.host.guardedPasses, 'counted by the host').toBe(1);
    expect(rg.host.guardedLast).toBe(`universe host: island "${islandId}" made 40 landings in one pass, from tick ${from} to ${h.island.tick} of the ${plan.limitTick} it was asked: the most one pass makes; it goes on in the next pass`);
    expect(h.behind, 'behind (U18)').toBe(true);
    expect(toldBehind(rg, 'ann'), 'Ann is told').toBe(true);
    rg.host.dispose();
  }, 120_000);

  it('F17\'S PASS (an absolute tick taken for up-time: 1.1e11 ticks asked) ENDS AT PASS_LANDINGS LANDINGS, said and counted', async () => {
    const { rg, islandId } = await pair();
    const h = rg.host.islands.get(islandId)!;
    const from = h.island.tick;
    // F17's line 70: `const base = (start * 1000) / TPS + 0.001`, then up-time advanced to `base + ticksAPass * 1000 / TPS`.
    const start = rg.u.liveTick();
    rg.time.advance((start * 1000) / TPS + 0.001 + 1000 / TPS - rg.time.upMs());
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const plan = plans.find((p) => p.islandId === islandId)!;
    const due = plan.dueTick;
    expect(due - from, 'asked of one pass').toBeGreaterThan(1e11);
    expect(h.island.tick).toBeGreaterThan(from);
    expect(h.island.tick).toBeLessThan(due);
    expect(rg.host.guardedLast).toBe(`universe host: island "${islandId}" made ${PASS_LANDINGS} landings in one pass, from tick ${from} to ${h.island.tick} of the ${plan.limitTick} it was asked: the most one pass makes; it goes on in the next pass`);
    expect(rg.host.guardedPasses).toBe(1);
    expect(h.behind).toBe(true);
    rg.host.dispose();
  }, 120_000);
});
