/**
 * THE PLANNING ENDPOINT'S HANDLER (`POST /api/plan`, `./api.ts`): the pure planning
 * functions the client's providers call, cached per vessel and target revision. NO PLANNING IS HERE: this file
 * is the cache around five functions it is handed (`PlanFunctions`: the request revived from JSON, its shape
 * checked, its key, its computation, the answer's JSON), and what it answers is what the client's own in-process
 * handler answers for the same text, to the byte.
 *
 * WHERE THE FUNCTIONS COME FROM. They are pure and live in src/sim/nav (`planRequest.ts`, `planCompute.ts`: the
 * lead's decision on request lead-17; moved there from src/client/planning), which
 * both the client's providers and this file import: `PLAN_FUNCTIONS` below is the six of them, and
 * `createPlanCache` the cache over the body system of a definition library. THE CACHE RUNS ON A THREAD OF ITS OWN
 * (`./planThread.ts`): a computation is the client's worker's work, and the process's main thread holds the
 * gateway and the writer.
 *
 * THE SCOPE (`handle(body, scope)`): the key names REVISIONS and the states arrive in the request, so answers of
 * two callers that must not share them are kept apart by the scope the route passes (the caller's account).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { computePlan, requestProblem } from '@/sim/nav/planCompute';
import { encodePlan, planKey, revivePlan, stillAnswers, type PlanRequest, type PlanResult } from '@/sim/nav/planRequest';

/** The pure half, as src/sim/nav exports it (`planRequest.ts`, `planCompute.ts`). */
export interface PlanFunctions<System, Request, Result> {
  /** The request from parsed JSON (numbers that JSON cannot carry are strings in it). */
  revive(parsed: unknown): Request;
  /** A sentence when what a stranger sent is not a request; null when it is one. */
  problem(system: System, request: unknown): string | null;
  /** The call, the vessel and its revision, the target and its revision, the call's own arguments. */
  key(request: Request): string;
  compute(system: System, request: Request): Result;
  /** Whether an answer that is kept still answers the request (the next approaches, once the first has passed, do not). */
  stillAnswers(result: Result, request: Request): boolean;
  encode(value: unknown): string;
}

export interface PlanCacheStats {
  requests: number;
  hits: number;
  refused: number;
  entries: number;
  /** Milliseconds in the computations that were made, in all, and the longest. */
  computeMs: number;
  computeMaxMs: number;
}

export class PlanCache<System, Request, Result> {
  private readonly kept = new Map<string, Result>();
  private readonly counts = { requests: 0, hits: 0, refused: 0, computeMs: 0, computeMaxMs: 0 };

  constructor(
    private readonly fn: PlanFunctions<System, Request, Result>,
    private readonly system: System,
    private readonly now: () => number,
    /** How many answers are kept (the least recently used goes first). */
    private readonly capacity = 4096,
  ) {}

  /** A plan request's JSON text -> the status and the answer's JSON text. */
  handle(body: string, scope: string): { status: number; body: string } {
    this.counts.requests++;
    try {
      const request = this.fn.revive(JSON.parse(body));
      const problem = this.fn.problem(this.system, request);
      if (problem !== null) {
        const e = new Error(`planning: ${problem}`);
        e.name = 'PlanningRequestError';
        throw e;
      }
      const key = `${scope}|${this.fn.key(request)}`;
      const held = this.kept.get(key);
      if (held !== undefined && this.fn.stillAnswers(held, request)) {
        this.counts.hits++;
        // (Most recently used last: the oldest entry is the first key of the map.)
        this.kept.delete(key);
        this.kept.set(key, held);
        return { status: 200, body: this.fn.encode({ ok: true, result: held, computeMs: 0, cached: true }) };
      }
      const t0 = this.now();
      const result = this.fn.compute(this.system, request);
      const computeMs = this.now() - t0;
      this.counts.computeMs += computeMs;
      if (computeMs > this.counts.computeMaxMs) this.counts.computeMaxMs = computeMs;
      this.kept.delete(key);
      this.kept.set(key, result);
      while (this.kept.size > this.capacity) this.kept.delete(this.kept.keys().next().value!);
      return { status: 200, body: this.fn.encode({ ok: true, result, computeMs, cached: false }) };
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.counts.refused++;
      return { status: 400, body: this.fn.encode({ ok: false, error: { name: err.name, message: err.message } }) };
    }
  }

  stats(): PlanCacheStats {
    return { ...this.counts, entries: this.kept.size };
  }
}

/** THE SIMULATION'S PLANNING FUNCTIONS, as the cache takes them: the same six the client's providers call. */
export const PLAN_FUNCTIONS: PlanFunctions<BodySystem, PlanRequest, PlanResult> = {
  revive: (parsed) => revivePlan<PlanRequest>(parsed),
  problem: requestProblem,
  key: planKey,
  compute: computePlan,
  stillAnswers,
  encode: encodePlan,
};

/** The planning endpoint's cache over the bodies of a definition library (what `POST /api/plan` answers from). */
export function createPlanCache(defs: Pick<DefLibrary, 'bodies' | 'rootBodyId'>, now: () => number, capacity?: number): PlanCache<BodySystem, PlanRequest, PlanResult> {
  return new PlanCache(PLAN_FUNCTIONS, createBodySystem(defs as DefLibrary), now, capacity);
}
