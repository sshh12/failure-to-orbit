/**
 * SETTLEMENTS NEAR THE ISLAND. They stand on the body and feel nothing: a craft is held up and stopped by them on the server and
 * on its pilot's page alike, and what a blow does to one is reported, not decided here.
 */
import type { StepOptions } from '../dynamics/integrator';
import type { IslandEnv } from './environment';
import type { IslandImpl } from './island';
import type { Rec } from './members';

/** At control ticks: which settlements are within reach of a member, taken up and let go. */
export function fixturesNear(_island: IslandImpl): void {}

/** What of a settlement a member may touch in this step, as the options that make it take sub-steps against it; undefined = nothing. */
export function meetFixtures(_island: IslandImpl, _rec: Rec, _env: IslandEnv): Partial<StepOptions> | undefined {
  return undefined;
}
