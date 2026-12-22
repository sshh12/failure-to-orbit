/**
 * A PLANNING REQUEST AS DATA ("planning is a service with three providers ... all running
 * the same functions of src/sim/orbit and src/sim/nav"). One call of `PlanningService` (session.ts) is one
 * `PlanRequest`: everything the computation reads, and nothing else, so the same request can be computed in
 * process, posted to a worker (structured clone) or sent to the API's endpoint (`encodePlan`), and gives the
 * same answer in all three. The body system is not in it: every provider builds its own from the definition
 * library both sides load (the handshake holds the two libraries equal by hash).
 *
 * The vessel is stated by its centre-of-mass state at `ut`, the target as a body, as a vessel in view (its
 * state at `ut`: the planner forecasts it) or as the SERVER'S CHAIN of a vessel the session knows from the
 * census only (a solid vessel is never chained on the client: brief `netcode-client`).
 */
import type { ClosestApproach, LaunchWindow, ProximityPlot } from '@/core/contracts/session';
import type { ManeuverNode, Patch } from '@/core/contracts/sim';
import type { ConicElements } from '@/core/math/conic';
import type { Vec3 } from '@/core/math/vec3';

export interface PlanVessel {
  id: string;
  /** `VesselSnapshot.revision` the request was made at (the key). */
  revision: number;
  bodyId: string;
  r: Vec3;
  v: Vec3;
  nodes: ManeuverNode[];
}

/** One conic of a chain the server computed (`CensusPatch` in seconds). */
export interface PlanChainPatch {
  bodyId: string;
  conic: ConicElements;
  tStart: number;
  tEnd: number;
}

export type PlanTarget =
  | { kind: 'body'; id: string }
  /** A vessel in view (the pilot's island, the near tier): its state at the request's `ut`. */
  | { kind: 'state'; id: string; bodyId: string; r: Vec3; v: Vec3 }
  /** A vessel of the census: its committed coast and forecast chain as the server states them; `headUt` is where the forecast begins. */
  | { kind: 'chain'; id: string; headUt: number; patches: PlanChainPatch[] };

interface Keyed {
  /** The session's time the states are of, s. */
  ut: number;
  /** `UniverseRules.expiry.lostDistance` (where a prediction about the root body ends). */
  lostDistance: number;
  target: PlanTarget | null;
  /** `CensusEntry.revision` of the target (0 for a body). */
  targetRevision: number;
}

export type PlanRequest =
  | (Keyed & { kind: 'patches'; vessel: PlanVessel; maxPatches: number | null; includeNodes: boolean })
  | (Keyed & { kind: 'approaches'; vessel: PlanVessel; count: number; horizon: number | null })
  | (Keyed & { kind: 'proximity'; vessel: PlanVessel; fromUt: number; duration: number; samples: number })
  | (Keyed & { kind: 'windows'; pad: { siteId: string; padId: string; bodyId: string; latitude: number; longitude: number; elevation: number }; fromUt: number; toUt: number })
  | (Keyed & { kind: 'conic'; bodyId: string; conic: ConicElements; fromUt: number; toUt: number });

/** Patches and markers are about their bodies, `Patch.bodyPosAtEnd` about the system's root: the session puts them into its render root. */
export type PlanResult =
  | { kind: 'patches'; current: Patch[]; planned: Patch[] }
  | { kind: 'approaches'; approaches: ClosestApproach[] }
  | { kind: 'proximity'; plot: ProximityPlot }
  | { kind: 'windows'; windows: LaunchWindow[] }
  | { kind: 'conic'; current: Patch[] };

const targetKey = (t: PlanTarget | null): string => (t === null ? '-' : t.kind === 'body' ? `b:${t.id}` : `v:${t.id}`);

/**
 * THE KEY OF A RESULT (session.ts, `PlanningService`: "the same arguments always give the same answer, which
 * is what lets a provider cache and the API endpoint share results"): the call, the vessel and its revision,
 * the target and its revision, and the call's own arguments. The states are NOT in it: a revision names them.
 */
export function planKey(q: PlanRequest): string {
  const tail = `${targetKey(q.target)}@${q.targetRevision}`;
  switch (q.kind) {
    case 'patches':
      return `patches|${q.vessel.id}@${q.vessel.revision}|${tail}|${q.maxPatches ?? '-'}|${q.includeNodes ? 1 : 0}`;
    case 'approaches':
      return `approaches|${q.vessel.id}@${q.vessel.revision}|${tail}|${q.count}|${q.horizon ?? '-'}`;
    case 'proximity':
      return `proximity|${q.vessel.id}@${q.vessel.revision}|${tail}|${q.fromUt}|${q.duration}|${q.samples}`;
    case 'windows':
      return `windows|${q.pad.siteId}/${q.pad.padId}|${tail}|${q.fromUt}|${q.toUt}`;
    case 'conic': {
      const c = q.conic;
      return `conic|${q.bodyId}|${c.p}|${c.e}|${c.tPeriapsis}|${c.P.x},${c.P.y},${c.P.z}|${c.W.x},${c.W.y},${c.W.z}|${tail}|${q.fromUt}|${q.toUt}`;
    }
  }
}

/**
 * JSON that keeps every number: a non-finite number and a negative zero travel as strings ("$Infinity",
 * "$-Infinity", "$NaN", "$-0"), which plain JSON would turn into null and 0 (a parabola's semi-major axis is
 * Infinity; a result that differs in the sign of a zero is not the same result to the bit).
 */
export function encodePlan(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v !== 'number') return v;
    if (Number.isFinite(v)) return Object.is(v, -0) ? '$-0' : v;
    return Number.isNaN(v) ? '$NaN' : v > 0 ? '$Infinity' : '$-Infinity';
  });
}

/** The value `encodePlan` wrote, from parsed JSON (changed in place and returned). */
export function revivePlan<T>(parsed: unknown): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v === '$Infinity' ? Infinity : v === '$-Infinity' ? -Infinity : v === '$NaN' ? NaN : v === '$-0' ? -0 : v;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = walk(v[i]);
      return v;
    }
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) o[k] = walk(o[k]);
    }
    return v;
  };
  return walk(parsed) as T;
}

export const decodePlan = <T>(text: string): T => revivePlan<T>(JSON.parse(text));

/**
 * WHETHER A RESULT HELD UNDER ITS KEY STILL ANSWERS A REQUEST OF THAT KEY: a call that asks for "the next"
 * approaches is answered by a held result while its first one has not passed. A fact about a result and a
 * request: every cache of planning results (the client's service, the client's in-process handler, the API's
 * endpoint) asks it here, so they agree.
 */
export function stillAnswers(result: PlanResult, request: PlanRequest): boolean {
  if (result.kind !== 'approaches') return true;
  const first = result.approaches[0];
  return first === undefined || first.ut >= request.ut;
}
