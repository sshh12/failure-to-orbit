/**
 * A HELD CRAFT IS COUNTED IN AN ISLAND's WORK (request lead-26, the lead's second answer, 2, and decision of 2026-12-15;
 * `host.workBetween`). A craft asleep or in its clamps costs some microseconds a step that no count
 * named: the island counts it (`counters.heldSteps`, contact-docking's fb907dd0) and the host weighs it by `workPerFreeStep`
 * until the next protocol step gives it a weight of its own. THE SCENE: contact-docking's craft on its pad in its clamps
 * (tests/unit/docking/roundTrip.ts `padScene`), one second of its island.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { workBetween, workCounts } from '@/universe/host';
import { padScene } from '../unit/docking/roundTrip';
import { loadLibrary, setup } from '../unit/sim-island/helpers';

describe('a held craft is counted in an island\'s work (request lead-26)', () => {
  it('A CRAFT IN ITS CLAMPS ON ITS PAD: a second of its island weighs 120 steps and 120 held steps, a held step as a free step - (8.977 + 1.836) x 120 units by the defaults of 2026-12-15', async () => {
    const s = setup(await loadLibrary());
    const island = padScene(s).flight().island;
    const w = DEFAULT_UNIVERSE_RULES.contact;
    const before = workCounts(island);
    for (let k = 0; k < 120; k++) island.step();
    const after = workCounts(island);
    expect(after[6] - before[6], 'held steps').toBe(120);
    expect(after[1] - before[1], 'free steps').toBe(0);
    expect(workBetween(before, after, w), 'the second\'s work').toBeCloseTo(120 * (w.workPerStep + w.workPerFreeStep), 6);
  }, 120_000);
});
