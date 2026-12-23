import type { LegModel } from '@/core/contracts/plan';

/** A leg the autopilot cannot fly yet: no plan is made with it, and the player reads why. */
export function notYet(kind: string, what: string): LegModel {
  const reason = `The autopilot cannot ${what} yet.`;
  const refuse = (): never => {
    throw new Error(`leg "${kind}" was planned although it does not apply: ${reason}`);
  };
  return { kind, applies: () => reason, predict: refuse, fly: refuse };
}
