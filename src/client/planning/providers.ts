/**
 * THE THREE PROVIDERS OF PLANNING (brief `netcode-client`): in process (Node, bots, tests),
 * a planning worker (the browser) and the API's endpoint, each a `PlanningProvider` that takes a `PlanRequest`
 * and answers with what `computePlan` makes of it. The worker's two ends and the endpoint's two ends are all
 * here: `workerProvider` / `servePlanning`, `endpointProvider` / `PlanningHandler`.
 *
 * THE ENDPOINT IS BEHIND AN INTERFACE (`PlanningEndpoint`: a JSON text in, a status and parsed JSON out).
 * `httpPlanningEndpoint` is the client's end over the endpoint document's `api` list; `inProcessEndpoint` puts
 * a `PlanningHandler` behind the same interface (the brief's "in-process API handler"), through the same
 * text, so what the suites prove of the handler is what a route of the API serves when it calls `handle`.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { computePlan, requestProblem } from '@/sim/nav/planCompute';
import { encodePlan, planKey, revivePlan, stillAnswers, type PlanRequest, type PlanResult } from '@/sim/nav/planRequest';
import type { Endpoints } from '../endpoints';
import type { WorkerLike } from '../net/keepAlive';

export interface PlanAnswer {
  result: PlanResult;
  /** What the computation took where it ran, ms (0 for an answer out of a cache). */
  computeMs: number;
  /** True when the provider answered out of its own cache (the API's handler). */
  cached: boolean;
}

export interface PlanningProvider {
  readonly name: 'inProcess' | 'worker' | 'endpoint';
  run(request: PlanRequest): Promise<PlanAnswer>;
  dispose(): void;
}

/** The provider could not be reached (the endpoint: no candidate answered, or all were busy): the caller plans locally. */
export class PlanningUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanningUnavailable';
  }
}

/** What the body system reads of a definition library: enough to build one in a worker without cloning parts and vehicles into it. */
export interface PlanBodies {
  bodies: DefLibrary['bodies'];
  rootBodyId: DefLibrary['rootBodyId'];
}

export const planBodiesOf = (defs: DefLibrary): PlanBodies => ({ bodies: defs.bodies, rootBodyId: defs.rootBodyId });

/** The body system of the bodies alone (`createBodySystem` reads `bodies` and `rootBodyId` of the library and nothing else; planning.test.ts holds a system made this way equal to the library's). */
export function systemOfBodies(b: PlanBodies): BodySystem {
  const library: Pick<DefLibrary, 'bodies' | 'rootBodyId'> = { bodies: b.bodies, rootBodyId: b.rootBodyId };
  return createBodySystem(library as DefLibrary);
}

// ------------------------------------------------------------------------------------------ in process

export function inProcessProvider(system: BodySystem, now: () => number): PlanningProvider {
  return {
    name: 'inProcess',
    run(request) {
      try {
        const t0 = now();
        const result = computePlan(system, request);
        return Promise.resolve({ result, computeMs: now() - t0, cached: false });
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
    dispose() {},
  };
}

// ---------------------------------------------------------------------------------------------- worker

export type PlanWorkerIn = { type: 'init'; bodies: PlanBodies } | { type: 'plan'; id: number; request: PlanRequest };
export type PlanWorkerOut = { type: 'done'; id: number; result: PlanResult; computeMs: number } | { type: 'failed'; id: number; name: string; message: string };

/** The scope of a dedicated worker as the planning worker uses it. */
export interface PlanWorkerScope {
  postMessage(message: PlanWorkerOut): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** THE WORKER'S SIDE: builds its body system from the first message and answers every request with `computePlan`. */
export function servePlanning(scope: PlanWorkerScope, now: () => number): void {
  let system: BodySystem | null = null;
  scope.onmessage = (event) => {
    const m = event.data as PlanWorkerIn;
    if (m.type === 'init') {
      system = systemOfBodies(m.bodies);
      return;
    }
    try {
      if (!system) throw new Error('planning: the worker was given no bodies');
      const t0 = now();
      const result = computePlan(system, m.request);
      scope.postMessage({ type: 'done', id: m.id, result, computeMs: now() - t0 });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      scope.postMessage({ type: 'failed', id: m.id, name: err.name, message: err.message });
    }
  };
}

/** THE PAGE'S SIDE of a planning worker (worker.ts, or a pair in process for a test). */
export function workerProvider(worker: WorkerLike, bodies: PlanBodies): PlanningProvider {
  const waiting = new Map<number, { resolve: (a: PlanAnswer) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let ended = false;
  worker.onmessage = (event: { data: unknown }) => {
    const m = event.data as PlanWorkerOut;
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.type === 'done') w.resolve({ result: m.result, computeMs: m.computeMs, cached: false });
    else {
      const e = new Error(m.message);
      e.name = m.name;
      w.reject(e);
    }
  };
  // (An error of a request comes as its answer: here one hears that there will be none.)
  worker.onerror = (event: { message: string }) => {
    for (const w of waiting.values()) w.reject(new Error(`planning: the worker failed: ${event.message}`));
    waiting.clear();
  };
  const init: PlanWorkerIn = { type: 'init', bodies };
  worker.postMessage(init);
  return {
    name: 'worker',
    run(request) {
      if (ended) return Promise.reject(new PlanningUnavailable('planning: the worker was ended'));
      return new Promise<PlanAnswer>((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        const m: PlanWorkerIn = { type: 'plan', id, request };
        worker.postMessage(m);
      });
    },
    dispose() {
      ended = true;
      for (const w of waiting.values()) w.reject(new PlanningUnavailable('planning: the worker was ended'));
      waiting.clear();
      worker.onmessage = null;
      worker.terminate();
    },
  };
}

// -------------------------------------------------------------------------------------------- endpoint

/** Path of the planning route under an `api` candidate of the endpoint document. */
export const PLANNING_PATH = '/api/plan';

/** One exchange with the API's planning route: the request's JSON text in; the status (null: nobody answered) and the parsed JSON out. */
export interface PlanningEndpoint {
  plan(body: string): Promise<{ status: number | null; json: unknown }>;
}

type PlanReply = { ok: true; result: PlanResult; computeMs: number; cached: boolean } | { ok: false; error: { name: string; message: string } };

export interface PlanningHandlerStats {
  requests: number;
  /** Answers out of the cache, and their share of the valid requests. */
  hits: number;
  hitRate: number;
  refused: number;
  /** The handler's own time per request (parse, check, cache or compute, encode), ms. */
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** The same for the requests that were computed, and for those answered out of the cache. */
  computedP95Ms: number;
  cachedP95Ms: number;
  entries: number;
}

const percentile = (sorted: readonly number[], q: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);

/**
 * THE API'S HANDLER, in process: the same `computePlan`, cached per key (vessel revision, target revision and
 * the call's arguments). `scope` separates callers that must not share answers: the key
 * names revisions, and the STATES arrive in the request, so a route that serves strangers passes the account
 * (an answer computed from one account's request is then never handed to another's); a deployment that
 * derives the states from its own universe may share them and pass none.
 */
export class PlanningHandler {
  private readonly cache = new Map<string, PlanResult>();
  private readonly times: { ms: number; hit: boolean }[] = [];
  private requests = 0;
  private hits = 0;
  private refused = 0;

  constructor(
    private readonly system: BodySystem,
    private readonly now: () => number,
    private readonly capacity = 4096,
  ) {}

  handle(body: string, scope = ''): { status: number; body: string } {
    const t0 = this.now();
    this.requests++;
    let reply: PlanReply;
    let status = 200;
    let hit = false;
    try {
      const request = revivePlan<PlanRequest>(JSON.parse(body));
      const problem = requestProblem(this.system, request);
      if (problem !== null) {
        const e = new Error(`planning: ${problem}`);
        e.name = 'PlanningRequestError';
        throw e;
      }
      const key = `${scope}|${planKey(request)}`;
      const held = this.cache.get(key);
      if (held !== undefined && stillAnswers(held, request)) {
        hit = true;
        this.hits++;
        // (Most recently used last: the oldest entry is the first key of the map.)
        this.cache.delete(key);
        this.cache.set(key, held);
        reply = { ok: true, result: held, computeMs: 0, cached: true };
      } else {
        const c0 = this.now();
        const result = computePlan(this.system, request);
        const computeMs = this.now() - c0;
        this.cache.delete(key);
        this.cache.set(key, result);
        while (this.cache.size > this.capacity) this.cache.delete(this.cache.keys().next().value!);
        reply = { ok: true, result, computeMs, cached: false };
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.refused++;
      status = 400;
      reply = { ok: false, error: { name: err.name, message: err.message } };
    }
    const text = encodePlan(reply);
    if (status === 200) {
      this.times.push({ ms: this.now() - t0, hit });
      if (this.times.length > 20_000) this.times.splice(0, 10_000);
    }
    return { status, body: text };
  }

  stats(): PlanningHandlerStats {
    const all = this.times.map((t) => t.ms).sort((a, b) => a - b);
    const computed = this.times.filter((t) => !t.hit).map((t) => t.ms).sort((a, b) => a - b);
    const cached = this.times.filter((t) => t.hit).map((t) => t.ms).sort((a, b) => a - b);
    const valid = this.requests - this.refused;
    return { requests: this.requests, hits: this.hits, hitRate: valid > 0 ? this.hits / valid : 0, refused: this.refused, p50Ms: percentile(all, 0.5), p95Ms: percentile(all, 0.95), maxMs: all[all.length - 1] ?? 0, computedP95Ms: percentile(computed, 0.95), cachedP95Ms: percentile(cached, 0.95), entries: this.cache.size };
  }
}

/** A handler behind the endpoint's interface: the text goes in and comes out as it would over HTTP. `later` delivers the answer (a link's latency in a test); absent: at once. */
export function inProcessEndpoint(handler: PlanningHandler, opts: { scope?: string; later?: (deliver: () => void) => void; down?: () => boolean } = {}): PlanningEndpoint {
  return {
    plan(body) {
      return new Promise((resolve) => {
        const deliver = (): void => {
          if (opts.down?.()) {
            resolve({ status: null, json: null });
            return;
          }
          const a = handler.handle(body, opts.scope ?? '');
          resolve({ status: a.status, json: JSON.parse(a.body) as unknown });
        };
        if (opts.later) opts.later(deliver);
        else deliver();
      });
    },
  };
}

/** The API's route through the endpoint reader: the candidates of `api` in order, the document read again on 429, 5xx and a network failure (`Endpoints.request`). */
export function httpPlanningEndpoint(endpoints: Endpoints, path: string = PLANNING_PATH): PlanningEndpoint {
  return {
    async plan(body) {
      const out = await endpoints.request('api', path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (!out.ok) return { status: out.status, json: null };
      return { status: out.response.status, json: await out.response.json() };
    },
  };
}

export function endpointProvider(endpoint: PlanningEndpoint): PlanningProvider {
  let ended = false;
  return {
    name: 'endpoint',
    async run(request) {
      if (ended) throw new PlanningUnavailable('planning: the session ended');
      const answer = await endpoint.plan(encodePlan(request));
      if (answer.status === null || answer.status === 429 || answer.status >= 500) throw new PlanningUnavailable(`planning: the endpoint ${answer.status === null ? 'could not be reached' : `answered ${answer.status}`}`);
      const reply = revivePlan<PlanReply>(answer.json);
      if (reply === null || typeof reply !== 'object') throw new PlanningUnavailable(`planning: the endpoint answered ${answer.status} without a reply`);
      if (!reply.ok) {
        const e = new Error(reply.error.message);
        e.name = reply.error.name;
        throw e;
      }
      return { result: reply.result, computeMs: reply.computeMs, cached: reply.cached };
    },
    dispose() {
      ended = true;
    },
  };
}
