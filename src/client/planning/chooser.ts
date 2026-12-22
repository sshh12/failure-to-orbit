/**
 * THE CHOOSER ("a table in `UniverseRules`, not an optimiser"): where one planning request
 * runs. The rows, first match wins:
 *
 *   | the key is in the cache                                                  | the cache    |
 *   | the link is down, or the session was given no endpoint                   | local        |
 *   | the client is weak (`cpuScore` below `planning.weakClientCpuScore`)      | the endpoint |
 *   | the estimate is above `planning.workerMaxEstimateMs`                     | the endpoint |
 *   | otherwise                                                                | local        |
 *
 * "Local" is the planning worker in a browser and the in-process provider in Node and for bots: the session
 * is given the one its platform has. A client with no calibration score (`cpuScore` null: a bot) is not weak.
 */
import type { UniverseRules } from '@/core/contracts/net';
import type { PlanRequest } from '@/sim/nav/planRequest';

export type PlanningChoice = 'cache' | 'local' | 'endpoint';

export interface ChooserInput {
  cached: boolean;
  linkUp: boolean;
  /** The session has an endpoint provider. */
  endpoint: boolean;
  /** The calibration score of the client (capability-settings), null when it has none. */
  cpuScore: number | null;
  /** What the request is expected to take locally, ms (`PlanEstimator`). */
  estimateMs: number;
}

export function isWeak(cpuScore: number | null, weakClientCpuScore: number | null): boolean {
  return cpuScore !== null && weakClientCpuScore !== null && cpuScore < weakClientCpuScore;
}

export function choosePlanning(table: UniverseRules['planning'], x: ChooserInput): { choice: PlanningChoice; row: 'cached' | 'linkDown' | 'noEndpoint' | 'weakClient' | 'aboveEstimate' | 'underEstimate' } {
  if (x.cached) return { choice: 'cache', row: 'cached' };
  if (!x.endpoint) return { choice: 'local', row: 'noEndpoint' };
  if (!x.linkUp) return { choice: 'local', row: 'linkDown' };
  if (isWeak(x.cpuScore, table.weakClientCpuScore)) return { choice: 'endpoint', row: 'weakClient' };
  if (x.estimateMs > table.workerMaxEstimateMs) return { choice: 'endpoint', row: 'aboveEstimate' };
  return { choice: 'local', row: 'underEstimate' };
}

/** How many local computations of a kind the estimate looks back on, and after how many answers of the endpoint for a kind the local provider is tried again. */
const ESTIMATE_SAMPLES = 8;
const ESTIMATE_RETRY_AFTER = 64;

/**
 * THE ESTIMATE of what a request costs locally: the slowest of the last eight local computations of its kind
 * (0 before the first: the local provider is tried). It is a measurement of this client, not a model: a kind
 * that ran above the threshold goes to the endpoint, and after 64 answers from there the estimate is
 * forgotten and the local provider is tried once more (a target that left, a shorter horizon).
 */
export class PlanEstimator {
  private readonly samples = new Map<PlanRequest['kind'], number[]>();
  private readonly away = new Map<PlanRequest['kind'], number>();

  estimate(kind: PlanRequest['kind']): number {
    let worst = 0;
    for (const ms of this.samples.get(kind) ?? []) if (ms > worst) worst = ms;
    return worst;
  }

  /** A local computation of `kind` took `ms`. */
  local(kind: PlanRequest['kind'], ms: number): void {
    const list = this.samples.get(kind) ?? [];
    list.push(ms);
    if (list.length > ESTIMATE_SAMPLES) list.shift();
    this.samples.set(kind, list);
    this.away.set(kind, 0);
  }

  /** The endpoint answered a request of `kind`. */
  remote(kind: PlanRequest['kind']): void {
    const n = (this.away.get(kind) ?? 0) + 1;
    if (n >= ESTIMATE_RETRY_AFTER) {
      this.samples.delete(kind);
      this.away.set(kind, 0);
    } else this.away.set(kind, n);
  }
}
