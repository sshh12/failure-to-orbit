import { describe, expect, it } from 'vitest';
import type { Capabilities, PlanState } from '@/core/contracts/plan';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { LEGS } from '@/plan/legs';

describe('legs of a plan', () => {
  it('each say in one whole sentence why they cannot be flown', () => {
    const world = fakePlanWorld();
    for (const leg of LEGS.values()) {
      const why = leg.applies({} as PlanState, {} as Capabilities, world);
      if (why !== null) expect(why, leg.kind).toMatch(/^[A-Z][^.]*\.$/);
    }
  });
});
