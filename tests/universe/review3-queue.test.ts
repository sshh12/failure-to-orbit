/**
 * The launch queue on the directory's one thread: its cost is linear in what changed, and a pilot who waits is told her
 * place when it changes by a visible step. The growth is held, not a time: the cheapest of the last twenty spawns at 800
 * waiting against the same at 200, which another job on the machine seldom moves: it is measured anew then, and a quadratic plan fails each time. About 4 for a linear plan, 14 for a
 * quadratic one.
 */
import { describe, expect, it } from 'vitest';
import { heavyCrowd, heavyRequest, pick, rig, rulesWith } from './fixtures';

describe('review 3, finding 8: the launch queue on the directory\'s one thread (request -55, F8)', () => {
  it('A CROWD ASKS FOR THE HEAVY PADS OF ONE SITE: a spawn at 800 waiting costs at most 8 times one at 200 (linear: about 4; the quadratic plan: 14)', { timeout: 300_000, retry: 2 }, async () => {
    const rg = await rig();
    const crowd = heavyCrowd(rg, 'first');
    rg.effects();
    const last: number[] = [];
    let n = 0;
    for (const mark of [200, 800]) {
      let cheapest = Infinity;
      for (; n < mark; n++) {
        const t = performance.now();
        expect(heavyRequest(rg, `q${n}`, crowd, 5000 + n).state).toBe('queued');
        if (n >= mark - 20) cheapest = Math.min(cheapest, performance.now() - t);
      }
      rg.effects();
      last.push(cheapest);
    }
    expect(last[1]! / Math.max(last[0]!, 0.05), 'the growth of a spawn\'s cost from 200 to 800 waiting').toBeLessThan(8);
  });

  it('A PLACE IS TOLD WHEN IT MOVES BY A VISIBLE STEP: 300 wait for a heavy pad (a launch a quarter-cycle of 15 s each, under the safing of 20 s); the first withdraws - the 299 behind each move up one place, and only those whose place reads differently are told', async () => {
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
