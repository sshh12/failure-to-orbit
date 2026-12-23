/**
 * A PROTECTED PIECE MUST NOT UN-BOUND A PILE (the lead's decision of 2026-12-08 on review 2's finding 4; `applyNow` of src/sim/island/inputs.ts,
 * 'protect'). A protected piece of debris is never welded and takes no weld, so every pair it is in stands past the weld
 * backstop: the reviewer's `n-protect` (the dense cloud of 200 pieces 8 m apart) held the backstop's budget of 8 pairs in
 * contact a step with 1 or 10 protected, and went to 11-12 pairs and a p99 of 8.0 ms with 20, 35 pairs and 16.6 ms a step
 * with 50, 69 pairs and 24.3 ms with 100. THE RULE: protection is of the piece a pilot targets or sits in - the host
 * protects few; the island protects AT MOST `contactPairBudget` PIECES OF DEBRIS AT ONCE and refuses a protection beyond
 * it, in words. A craft is never counted nor refused (the weld rule never takes one).
 *
 * HELD (counts only; no time): the host asks for every 4th and every 2nd piece of the cloud (50 and 100): the island
 * protects 8 and refuses the rest with the reason; from the second control tick on the pairs in contact a step are never
 * more than the budget. The pilot's own craft is protected beyond the cap. A protection taken back frees a place.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Vessel } from '@/sim/vessel';
import { HOST, input, loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { cloud, shedPieces } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

describe('the protection cap: a protected piece does not un-bound a pile', () => {
  for (const every of [4, 2]) {
    it(`the host asks for every ${every}. piece of the dense cloud: the island protects the budget's number, refuses the rest in words, and the backstop holds`, () => {
      const island = cloud(s.deps, pieces, 8);
      const budget = s.deps.rules.contact.contactPairBudget;
      const ids = island.members.map((m) => m.vessel.id).filter((id) => id.startsWith('wreck-'));
      const said: string[] = [];
      let accepted = 0;
      for (let k = 0; k < ids.length; k += every) {
        const r = island.applyInput(input(island.tick, { kind: 'protect', vesselId: ids[k]!, on: true }, HOST));
        if (r.accepted) accepted++;
        else said.push(r.reason ?? '');
      }
      expect(accepted).toBe(budget);
      expect(said).toHaveLength(ids.length / every - budget);
      expect(said[0]).toMatch(/^Protection cap: 8 pieces of debris protected already/);
      expect(island.members.filter((m) => m.protected)).toHaveLength(budget);
      // The pilot's own craft is no piece of debris: protected beyond the cap.
      expect(island.applyInput(input(island.tick, { kind: 'protect', vesselId: 'alpha', on: true }, HOST)).accepted).toBe(true);
      expect(island.member('alpha')!.protected).toBe(true);
      let most = 0;
      for (let i = 0; i < 124; i++) {
        const p0 = island.counters.contactPairs;
        island.step();
        if (i >= 8) most = Math.max(most, island.counters.contactPairs - p0);
      }
      console.log(`every ${every}. piece asked for: ${accepted} protected, ${said.length} refused; from the second control tick the pairs in contact a step at most ${most} (the budget ${budget})`);
      expect(most).toBeLessThanOrEqual(budget);
      // A protection taken back frees a place.
      const one = island.members.find((m) => m.protected && m.vessel.id.startsWith('wreck-'))!.vessel.id;
      expect(island.applyInput(input(island.tick, { kind: 'protect', vesselId: one, on: false }, HOST)).accepted).toBe(true);
      const free = island.members.find((m) => !m.protected && m.vessel.id.startsWith('wreck-'))!.vessel.id;
      expect(island.applyInput(input(island.tick, { kind: 'protect', vesselId: free, on: true }, HOST)).accepted).toBe(true);
    });
  }
});
