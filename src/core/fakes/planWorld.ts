import type { PlanWorld } from '../contracts/plan';
import { v3 } from '../math/vec3';

/** A world for plans without a universe: level ground everywhere, nothing taken, nothing flown yet, straight ways. A test gives what it is about. */
export function fakePlanWorld(about: Partial<PlanWorld> = {}): PlanWorld {
  return {
    liveTick: 0,
    system: null,
    ground: () => ({ height: 0, slope: 0, rough: 0 }),
    resolve: () => null,
    near: () => null,
    around: () => [],
    craft: () => null,
    empty: () => true,
    free: () => true,
    record: () => ({ flown: 0, succeeded: 0, dvBias: 0, dvSigma: 0 }),
    route: (_use, _body, from, to) => ({ points: [v3.clone(from), v3.clone(to)], widths: [10, 10], unseen: 0 }),
    room: (_use, _body, places, most) => places.map(() => most),
    ...about,
  };
}
