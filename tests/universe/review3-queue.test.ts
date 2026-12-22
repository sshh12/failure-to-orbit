/**
 * REVIEW 3 OF THE PACKAGE (docs/qa/v2/universe-directory.review-3.md), FINDING 8, BY THE LEAD's LAW F8 OF REQUEST
 * universe-directory-55: THE QUEUE's COST IS LINEAR IN WHAT CHANGED, and a pilot waiting is told her place when it changes by a
 * visible step. The review's probe A6 (out/scratch/universe-directory-review-3/a-directory.test.ts) made a case.
 * (The time of one spawn is measured on a machine that runs other jobs: the case holds the GROWTH - the last spawn at 800
 * waiting against the last at 200 - which is about 4 for a linear plan and was 14 for the quadratic one; the milliseconds are
 * written to the hand-off as measured, provisional by rule 16.)
 */
import { describe, expect, it } from 'vitest';
import { heavyCrowd, heavyRequest, pick, rig, rulesWith } from './fixtures';
import { rule } from './mutation';

describe('review 3, finding 8: the launch queue on the directory\'s one thread (request -55, F8)', () => {
  it('A CROWD ASKS FOR THE HEAVY PADS OF ONE SITE: the last spawn at 800 waiting costs at most 8 times the last at 200 (linear: about 4; the quadratic plan: 14)', async () => {
    const rg = await rig();
    const crowd = heavyCrowd(rg, 'first');
    rg.effects();
    const last: number[] = [];
    let n = 0;
    for (const mark of [200, 800]) {
      let worst = 0;
      for (; n < mark; n++) {
        const t = performance.now();
        expect(heavyRequest(rg, `q${n}`, crowd, 5000 + n).state).toBe('queued');
        if (n >= mark - 5) worst = Math.max(worst, performance.now() - t);
      }
      rg.effects();
      last.push(worst);
    }
    const freedAt = performance.now();
    const seated = [...rg.u.pilots.values()].find((p) => p.vesselId !== null && rg.u.row(p.vesselId)?.pad !== null)!;
    rg.u.leave(seated.accountId);
    const freed = performance.now() - freedAt;
    process.stdout.write(`F8 queue: the dearest of the last five spawns at 200 waiting ${last[0]!.toFixed(2)} ms, at 800 ${last[1]!.toFixed(2)} ms; one pad freed at 800 ${freed.toFixed(2)} ms\n`);
    expect(last[1]! / Math.max(last[0]!, 0.05), 'the growth of a spawn\'s cost from 200 to 800 waiting').toBeLessThan(8);
  }, 300_000);

  rule('queue.visibleStep', 'A PLACE IS TOLD WHEN IT MOVES BY A VISIBLE STEP: 300 wait for a heavy pad (a launch a quarter-cycle of 15 s each, under the safing of 20 s); the first withdraws - the 299 behind each move up one place, and only those whose place reads differently are told', async () => {
    const rg = await rig(rulesWith({ pads: { meanCycle: 60 } }));
    const crowd = heavyCrowd(rg, 'first');
    for (let n = 0; n < 300; n++) expect(heavyRequest(rg, `q${n}`, crowd, 5000 + n).state).toBe('queued');
    rg.effects();
    expect(rg.u.cancelSpawn('q0')).toBe(true);
    const told = pick(rg.effects(), 'spawnQueued');
    // (169 of the 299 on the tree of F26: the ten at the head, every place of two figures, the places of three whose first two
    // figures change - and those whose quote moved by more than a safing. Told at every change of place: 299.)
    expect(told.length, 'requests told their place after one withdrew').toBeLessThan(200);
    expect(told.length, 'the ten at the head are told each step').toBeGreaterThanOrEqual(9);
  });
});
