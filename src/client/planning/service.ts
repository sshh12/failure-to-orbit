/**
 * `PlanningService` OF A NETWORK SESSION (session.ts; brief `netcode-client`). Every call
 * states its request from what the session holds (`PlanningSource`), looks for the key in its cache, asks the
 * chooser where the request runs and hands it to that provider. The call returns at once; nothing of the
 * computation is on the caller's thread unless the session was given the in-process provider (Node, bots).
 *
 * KEYED BY REVISIONS: a call whose key names another revision of the vessel or of the target than the session
 * holds rejects with 'PlanningSuperseded' before anything is computed; a result is cached under its key
 * (`planKey`), and two calls with one key while the first is on its way share one computation.
 *
 * WHEN THE ENDPOINT DOES NOT ANSWER (no candidate reached, 429, 5xx) the request is computed locally, which is
 * the chooser's own row for a link that is down, and `stats.endpointFailures` counts it: the map is not left
 * without its markers because the API is busy.
 *
 * WHAT THE CALLER'S THREAD PAYS is measured (`stats.mainThread`): the stating of the request and the taking
 * of the answer (the frame conversion of the patches), each one synchronous piece; a provider's own time is
 * not in it unless it is the in-process one (`stats.inProcessMs`).
 */
import type { SiteId } from '@/core/contracts/defs';
import type { TargetRef, UniverseRules } from '@/core/contracts/net';
import type { ClosestApproach, LaunchWindow, PlanningKey, PlanningService, ProximityPlot } from '@/core/contracts/session';
import type { ManeuverNode, Marker, Patch } from '@/core/contracts/sim';
import type { ConicElements } from '@/core/math/conic';
import type { Vec3 } from '@/core/math/vec3';
import { planKey, stillAnswers, type PlanRequest, type PlanResult, type PlanTarget, type PlanVessel } from '@/sim/nav/planRequest';
import { choosePlanning, PlanEstimator, type PlanningChoice } from './chooser';
import { PlanningUnavailable, type PlanningProvider } from './providers';

/** The error a superseded key rejects with (session.ts: an `Error` whose `name` is 'PlanningSuperseded'). */
export function superseded(what: string): Error {
  const e = new Error(`planning: ${what}`);
  e.name = 'PlanningSuperseded';
  return e;
}

/** What the planning service reads of its session. */
export interface PlanningSource {
  /** The session's time, s. */
  ut(): number;
  rules(): UniverseRules;
  /** True while the link to the universe is up (the endpoint is asked only then). */
  linkUp(): boolean;
  /** A vessel in view by id: its centre-of-mass state now, its revision and the nodes planned for it; null when it is not in view. */
  vessel(vesselId: string): { bodyId: string; r: Vec3; v: Vec3; revision: number; nodes: readonly ManeuverNode[] } | null;
  /** A target as a request states it, with its revision (`CensusEntry.revision`; 0 for a body); null when the session does not know it. */
  target(target: TargetRef): { plan: PlanTarget; revision: number } | null;
  /** Where a pad stands on its body; null for a pad the library does not have. */
  pad(site: SiteId, pad: string): { bodyId: string; latitude: number; longitude: number; elevation: number } | null;
  hasBody(bodyId: string): boolean;
  /** Patches in the session's render root (`RenderRoot.patchesInFrame`). */
  inFrame(patches: { current: Patch[]; planned: Patch[] }): { current: Patch[]; planned: Patch[] };
}

export interface PlanningStats {
  calls: number;
  byChoice: Record<PlanningChoice, number>;
  /** By the chooser's row (`choosePlanning`). */
  byRow: Record<string, number>;
  /** Calls that joined a computation of the same key that was on its way. */
  joined: number;
  superseded: number;
  /** Requests the endpoint did not answer, computed locally instead. */
  endpointFailures: number;
  /** The synchronous pieces of this service on the caller's thread: how many, the longest and their sum, ms. */
  mainThread: { tasks: number; maxMs: number; totalMs: number };
  /** Time from a request's hand-over to its answer, ms, per provider (the last 512 each). */
  latencyMs: { local: number[]; endpoint: number[] };
  /** Compute time of the in-process provider, ms (it runs on the caller's thread; empty with a worker). */
  inProcessMs: number[];
}

export interface ClientPlanningOptions {
  source: PlanningSource;
  /** The planning worker (a browser) or the in-process provider (Node, bots). */
  local: PlanningProvider;
  /** The API's endpoint; null: the session has none (every request runs locally). */
  endpoint: PlanningProvider | null;
  /** The client's calibration score, null when it has none. */
  cpuScore: number | null;
  now: () => number;
  /** Results kept (least recently used out first). Default 256. */
  cacheEntries?: number;
}

export interface ClientPlanning extends PlanningService {
  readonly stats: PlanningStats;
  /** Forgets every cached result (the definition library or the render root changed). */
  clear(): void;
  dispose(): void;
}

const keep = (list: number[], value: number): void => {
  list.push(value);
  if (list.length > 512) list.shift();
};

export function createClientPlanning(o: ClientPlanningOptions): ClientPlanning {
  const s = o.source;
  const capacity = o.cacheEntries ?? 256;
  const cache = new Map<string, PlanResult>();
  const flying = new Map<string, Promise<PlanResult>>();
  const estimator = new PlanEstimator();
  const stats: PlanningStats = { calls: 0, byChoice: { cache: 0, local: 0, endpoint: 0 }, byRow: {}, joined: 0, superseded: 0, endpointFailures: 0, mainThread: { tasks: 0, maxMs: 0, totalMs: 0 }, latencyMs: { local: [], endpoint: [] }, inProcessMs: [] };
  let ended = false;

  /** One synchronous piece on the caller's thread, timed. `minus`: time inside it that was the in-process provider's own. */
  const timed = <T>(work: () => T, minus: () => number = () => 0): T => {
    const t0 = o.now();
    try {
      return work();
    } finally {
      const ms = Math.max(0, o.now() - t0 - minus());
      stats.mainThread.tasks++;
      stats.mainThread.totalMs += ms;
      if (ms > stats.mainThread.maxMs) stats.mainThread.maxMs = ms;
    }
  };

  const fail = (what: string): never => {
    throw new Error(`planning: ${what}`);
  };

  const vesselOf = (key: PlanningKey): PlanVessel => {
    const v = s.vessel(key.vesselId);
    if (!v) return fail(`no vessel "${key.vesselId}" in view`);
    if (v.revision !== key.vesselRevision) {
      stats.superseded++;
      throw superseded(`the vessel ${key.vesselId} is at revision ${v.revision}, the key at ${key.vesselRevision}`);
    }
    return { id: key.vesselId, revision: v.revision, bodyId: v.bodyId, r: { ...v.r }, v: { ...v.v }, nodes: v.nodes.map((n) => ({ ...n, dv: { ...n.dv } })) };
  };

  const targetOf = (target: TargetRef | null, revision: number): PlanTarget | null => {
    if (target === null) return null;
    const t = s.target(target);
    if (!t) return fail('the target is not in view');
    if (t.revision !== revision) {
      stats.superseded++;
      throw superseded(`the target is at revision ${t.revision}, the call at ${revision}`);
    }
    return t.plan;
  };

  const remember = (key: string, result: PlanResult): void => {
    cache.delete(key);
    cache.set(key, result);
    while (cache.size > capacity) cache.delete(cache.keys().next().value!);
  };

  /** The request's result: out of the cache, or from the provider the table names. */
  const run = (request: PlanRequest): Promise<PlanResult> => {
    const key = planKey(request);
    const held = cache.get(key);
    const cached = held !== undefined && stillAnswers(held, request);
    const pick = choosePlanning(s.rules().planning, { cached, linkUp: s.linkUp(), endpoint: o.endpoint !== null, cpuScore: o.cpuScore, estimateMs: estimator.estimate(request.kind) });
    stats.calls++;
    stats.byRow[pick.row] = (stats.byRow[pick.row] ?? 0) + 1;
    if (pick.choice === 'cache') {
      stats.byChoice.cache++;
      remember(key, held!);
      return Promise.resolve(held!);
    }
    const joined = flying.get(key);
    if (joined) {
      stats.joined++;
      return joined;
    }
    stats.byChoice[pick.choice]++;
    const locally = (): Promise<PlanResult> => {
      const t0 = o.now();
      const running = o.local.run(request);
      // (The in-process provider computes inside `run`: that time is the computation's, on this thread, and is stated apart.)
      if (o.local.name === 'inProcess') {
        const ms = o.now() - t0;
        keep(stats.inProcessMs, ms);
        inProcessMs += ms;
      }
      return running.then((a) => {
        keep(stats.latencyMs.local, o.now() - t0);
        estimator.local(request.kind, a.computeMs);
        return a.result;
      });
    };
    let work: Promise<PlanResult>;
    if (pick.choice === 'endpoint') {
      const t0 = o.now();
      work = o.endpoint!.run(request).then(
        (a) => {
          keep(stats.latencyMs.endpoint, o.now() - t0);
          estimator.remote(request.kind);
          return a.result;
        },
        (e: unknown) => {
          if (!(e instanceof PlanningUnavailable) || ended) throw e;
          stats.endpointFailures++;
          return locally();
        },
      );
    } else work = locally();
    const done = work.then(
      (result) => {
        flying.delete(key);
        remember(key, result);
        return result;
      },
      (e: unknown) => {
        flying.delete(key);
        throw e;
      },
    );
    flying.set(key, done);
    return done;
  };

  /** Time the in-process provider computed inside the synchronous piece being timed (it answers inside `run`). */
  let inProcessMs = 0;
  const ask = (state: () => PlanRequest): Promise<PlanResult> => {
    if (ended) return Promise.reject(new Error('planning: the session was disposed'));
    try {
      inProcessMs = 0;
      return timed(() => run(state()), () => inProcessMs);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };

  const keyed = (key: PlanningKey): { ut: number; lostDistance: number; vessel: PlanVessel; target: PlanTarget | null; targetRevision: number } => ({ ut: s.ut(), lostDistance: s.rules().expiry.lostDistance, vessel: vesselOf(key), target: targetOf(key.target, key.targetRevision), targetRevision: key.targetRevision });

  return {
    stats,
    predictPatches: (key, opts) =>
      ask(() => ({ kind: 'patches', ...keyed(key), maxPatches: opts?.maxPatches ?? null, includeNodes: opts?.includeNodes !== false })).then((r) => {
        if (r.kind !== 'patches') return fail('the provider answered another call');
        return timed(() => s.inFrame({ current: r.current, planned: r.planned }));
      }),

    closestApproaches: (key, opts): Promise<ClosestApproach[]> => {
      if (key.target === null) return Promise.resolve([]);
      return ask(() => ({ kind: 'approaches', ...keyed(key), count: opts?.count ?? 3, horizon: opts?.horizon ?? null })).then((r) => (r.kind === 'approaches' ? r.approaches : fail('the provider answered another call')));
    },

    proximityPlot: (key, fromUt, duration, samples): Promise<ProximityPlot> => ask(() => ({ kind: 'proximity', ...keyed(key), fromUt, duration, samples })).then((r) => (r.kind === 'proximity' ? r.plot : fail('the provider answered another call'))),

    launchWindows: (site: SiteId, pad: string, target: TargetRef, targetRevision: number, fromUt: number, toUt: number): Promise<LaunchWindow[]> =>
      ask(() => {
        const at = s.pad(site, pad);
        if (!at) return fail(`no pad "${pad}" at the site "${site}"`);
        return { kind: 'windows', ut: s.ut(), lostDistance: s.rules().expiry.lostDistance, target: targetOf(target, targetRevision), targetRevision, pad: { siteId: site, padId: pad, ...at }, fromUt, toUt };
      }).then((r) => (r.kind === 'windows' ? r.windows : fail('the provider answered another call'))),

    describeConic: (bodyId: string, conic: ConicElements, fromUt: number, toUt: number, target: TargetRef | null, targetRevision: number): Promise<Marker[]> =>
      ask(() => {
        if (!s.hasBody(bodyId)) return fail(`unknown body "${bodyId}"`);
        return { kind: 'conic', ut: s.ut(), lostDistance: s.rules().expiry.lostDistance, target: targetOf(target, targetRevision), targetRevision, bodyId, conic, fromUt, toUt };
      }).then((r) => {
        if (r.kind !== 'conic') return fail('the provider answered another call');
        return timed(() => {
          const out: Marker[] = [];
          for (const patch of s.inFrame({ current: r.current, planned: [] }).current) for (const m of patch.markers) if (m.ut >= fromUt && m.ut <= toUt) out.push(m);
          return out;
        });
      }),

    clear(): void {
      cache.clear();
    },

    dispose(): void {
      ended = true;
      cache.clear();
      flying.clear();
      o.local.dispose();
      o.endpoint?.dispose();
    },
  };
}
