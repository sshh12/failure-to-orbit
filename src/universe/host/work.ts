/** What an island's steps cost, weighed by counts the island reports and never by a clock. */
import type { UniverseRules } from '@/core/contracts/net';
import type { Island } from '@/sim/island';

/** The rules' fields an island's work is weighed by (`workOf`). */
export type WorkWeights = Pick<UniverseRules['contact'], 'subSteps' | 'solverIterations' | 'workPerStep' | 'workPerFreeStep' | 'workPerProbeSubstep' | 'workPerPairSubstep' | 'workPerContactPoint' | 'workPerPairPass'>;

/**
 * The counts an island's work is weighed from, as its counters stand (cumulative, whole numbers). The host weighs the
 * DIFFERENCE of two of them (`workBetween`): exact, whatever the island counted before - an island decoded from bytes
 * begins at nought, and a step costs the same units on a host that restored it as on the one that never stopped.
 */
export type WorkCounts = readonly [steps: number, freeSteps: number, probeSubsteps: number, pairSubsteps: number, contactPoints: number, pieceMeasures: number, heldSteps: number, moduleWork: number];

export const workCounts = (island: Island): WorkCounts => {
  const c = island.counters;
  return [c.steps, c.freeSteps, c.probeSubsteps, c.pairSubsteps, c.contactPoints, c.pieceMeasures, c.heldSteps, c.moduleWork];
};

/**
 * THE WORK OF AN ISLAND BETWEEN TWO OF ITS COUNTS, IN UNITS OF COST: a unit is one microsecond of a step on the development
 * core, and every count is weighed by the rules' weight of it (`UniverseRules.contact`, `workPerStep` and the five after it).
 * A member held on the body is weighed as one on the free path: a base of sixty sleeping landers is not free. What a kind of
 * module costs beside a vessel step the kind states itself, in thousandths of a unit (`ModuleKind.work`; `counters.moduleWork`).
 */
export const workBetween = (from: WorkCounts, to: WorkCounts, w: WorkWeights): number => {
  const [steps, free, probe, pairSub, points, measures] = [to[0] - from[0], to[1] - from[1], to[2] - from[2], to[3] - from[3], to[4] - from[4], to[5] - from[5]];
  const held = to[6] - from[6];
  return steps * w.workPerStep + (free + held) * w.workPerFreeStep + probe * w.workPerProbeSubstep + pairSub * w.workPerPairSubstep + points * w.workPerContactPoint + measures * w.workPerPairPass + (to[7] - from[7]) / 1000;
};

export const NO_WORK: WorkCounts = [0, 0, 0, 0, 0, 0, 0, 0];

/** The work an island has done since it was made (or decoded), in units of cost (`workBetween`): read as differences. */
export const workOf = (island: Island, w: WorkWeights): number => workBetween(NO_WORK, workCounts(island), w);

/**
 * What the host takes an island's first step to cost before it has stepped on its host (`HostedIsland.work.step`): the step and a
 * vessel step of each member on the free path.
 */
export const firstStepWork = (members: number, w: WorkWeights): number => workBetween(NO_WORK, [1, members, 0, 0, 0, 0, 0, 0], w);
