/**
 * The forecast chain of a coasting vessel (U14): its coast after a tick as conic
 * patches across sphere-of-influence changes, each valid between two ticks.
 *
 * The chain is LAZY. `createChain` computes nothing; `extendChain` computes up to the tick somebody needs (a
 * viewer, a screening, a horizon search) and stops there, at most `maxPatches` patches. What a longer
 * computation adds never contradicts a shorter one: a patch that was reported valid up to a tick is the
 * same conic up to that tick in every later answer (a later answer may only run further).
 *
 * A closed orbit that cannot reach the air, the ground or the sphere of influence of any child of its body
 * is CLEAR FOR EVER (`terminal: 'clear'`): one patch, no end, no search. That is every piece of debris in a
 * low orbit, and it is why 10,000 of them cost nothing to forecast.
 *
 * Ticks. A patch is valid from the first tick at or after its start to the last tick at or before its end
 * (`fromTick`, `toTick`); the exact event times are kept beside them. Evaluation is the exact Kepler
 * propagation of the patch's own orbit at `tick / 120`.
 */
import { TICKS_PER_SECOND } from '../../../core/contracts/net';
import type { PatchEndReason } from '../../../core/contracts/sim';
import type { Vec3 } from '../../../core/math/vec3';
import type { BodySystem } from '../../bodies/bodySystem';
import { surfaceRadiusRange } from '../../bodies/shape';
import type { CoarseHeightFn } from '../events';
import { makeOrbit, propagate, type Orbit } from '../kepler';
import { predictPatchesWithOrbits, type TrajectoryState } from '../patches';

/** One conic of a chain with its validity in ticks. */
export interface ChainPatch {
  bodyId: string;
  orbit: Orbit;
  fromTick: number;
  toTick: number;
  /** The exact times the patch runs between, s. */
  tStart: number;
  tEnd: number;
  endReason: PatchEndReason;
  /** The body entered or returned to when the patch ends at a sphere of influence. */
  nextBodyId: string | null;
}

/** Why nothing more can be computed after the last patch. */
export type ChainTerminal =
  /** The next atmosphere entry or impact: the horizon. */
  | 'atmosphere'
  | 'impact'
  /** A closed orbit clear of every surface, atmosphere and sphere of influence, for ever. */
  | 'clear';

export interface ForecastChain {
  /** The tick the chain starts at (the vessel's head) and its state there. */
  readonly headTick: number;
  readonly start: TrajectoryState;
  patches: ChainPatch[];
  /** The last tick the chain is computed for. Meaningless (the largest safe integer) when `terminal` is 'clear'. */
  endTick: number;
  terminal: ChainTerminal | null;
  /** The tick of the next atmosphere entry or impact (the last tick before it), once found; null = none found so far. */
  horizonTick: number | null;
  /** The patch cap stopped the chain: it cannot be extended. */
  capped: boolean;
  /** Patch computations spent on this chain (a cost counter; not state). */
  work: number;
  /**
   * The ticks `extendChain` was asked to reach, in order, by the calls that changed the chain (kept by whoever
   * must make the same chain again: `extendChain` is a function of the chain as it stands and of the tick asked
   * for, so a new chain from the same start, extended to these ticks in this order, is this chain).
   */
  asked?: number[];
}

export interface ChainOptions {
  /** Longest chain in patches (`UniverseRules.time.forecastMaxPatches`). */
  maxPatches: number;
  /** Coarse terrain height for the impact search; absent = the reference sphere (and the sea surface). */
  terrainHeight?: CoarseHeightFn | null;
  /**
   * The distance from the root at which a vessel is lost, m (`UniverseRules.expiry.lostDistance`): an open patch
   * about the root ends there ('horizon'), and the chain with it: past it there is nothing to compute, the
   * vessel is removed as lost. Absent: the predictor's span cap alone ends such a patch.
   */
  lostDistance?: number;
}

/** Most revolutions of a closed patch one chain searches for an encounter (decades of any orbit that can reach a child's sphere). */
export const MAX_REVOLUTIONS = 2048;

/** "For ever" as a tick: beyond every tick a clock can reach, and an exact integer. */
export const TICK_FOR_EVER = Number.MAX_SAFE_INTEGER;

const utOf = (tick: number): number => tick / TICKS_PER_SECOND;

/**
 * The tick grid of src/sim/clock.ts (orbital mechanics import src/core and each other only, so the three
 * lines are stated here): an instant within a thousandth of a tick of a whole tick is that tick.
 */
const TICK_EPSILON = 1e-3;
const ceilTick = (ut: number): number => Math.ceil(ut * TICKS_PER_SECOND - TICK_EPSILON) + 0;
const floorTick = (ut: number): number => Math.floor(ut * TICKS_PER_SECOND + TICK_EPSILON) + 0;

/** A chain with nothing computed yet. `state` is the vessel in BCI of its body at `headTick`. */
export function createChain(state: TrajectoryState, headTick: number): ForecastChain {
  return {
    headTick,
    start: { bodyId: state.bodyId, r: { ...state.r }, v: { ...state.v } },
    patches: [],
    endTick: headTick,
    terminal: null,
    horizonTick: null,
    capped: false,
    work: 0,
  };
}

/**
 * True when a closed orbit about `bodyId` can never meet the air, the ground or a child's sphere of
 * influence: its periapsis is above the atmosphere and the highest ground, and its apoapsis is below the
 * nearest any child's sphere can come and inside the body's own sphere. `inAir`: the air is not asked about,
 * the orbit misses everything else.
 */
export function orbitClearForEver(system: BodySystem, o: Orbit, inAir = false): boolean {
  if (o.period === null || o.radial || o.nearRadial) return false;
  const c = o.conic;
  const rp = c.p / (1 + c.e);
  const ra = c.p / (1 - c.e);
  const body = system.body(o.bodyId);
  const def = body.def;
  const top = surfaceRadiusRange(def).max + Math.max(def.atmosphere && !inAir ? def.atmosphere.simTop : 0, def.terrain ? def.terrain.maxElevation : 0);
  // One part in a thousand of margin on both sides: the ephemerides of the children are not frozen conics.
  if (rp <= top * 1.001) return false;
  if (body.soiRadius !== null && ra >= body.soiRadius * 0.999) return false;
  for (const childId of body.childIds) {
    const child = system.body(childId);
    if (child.soiRadius === null) continue;
    const conic = system.orbitConic(childId, o.t0);
    // A child without a conic about its parent has no nearest distance to state: nothing is proven.
    if (!conic) return false;
    const nearest = conic.p / (1 + conic.e) - child.soiRadius;
    if (ra >= nearest * 0.98) return false;
  }
  return true;
}

function patchOf(bodyId: string, orbit: Orbit, tStart: number, tEnd: number, endReason: PatchEndReason, nextBodyId: string | null): ChainPatch {
  return { bodyId, orbit, fromTick: ceilTick(tStart), toTick: floorTick(tEnd), tStart, tEnd, endReason, nextBodyId };
}

/**
 * Compute the chain up to `toTick` (or as far as it can be computed). Returns the chain it was given.
 * Nothing is done when the chain already reaches `toTick`, is terminal or is capped.
 */
export function extendChain(system: BodySystem, chain: ForecastChain, toTick: number, options: ChainOptions): ForecastChain {
  if (chain.terminal !== null || chain.capped) return chain;
  const t0 = utOf(chain.headTick);
  // The clear orbit is recognised on the first call whatever tick is asked for: it costs one orbit.
  if (chain.patches.length === 0) {
    const body = system.body(chain.start.bodyId);
    const o = makeOrbit(chain.start.bodyId, body.mu, chain.start.r, chain.start.v, t0);
    if (orbitClearForEver(system, o)) {
      chain.patches = [{ bodyId: o.bodyId, orbit: o, fromTick: chain.headTick, toTick: TICK_FOR_EVER, tStart: t0, tEnd: Infinity, endReason: 'closed', nextBodyId: null }];
      chain.endTick = TICK_FOR_EVER;
      chain.terminal = 'clear';
      return chain;
    }
  }
  if (chain.endTick >= toTick) return chain;
  const needed = utOf(toTick);
  let count = Math.max(1, Math.min(options.maxPatches, chain.patches.length));
  let revolutions = 3;
  for (;;) {
    chain.work += count;
    const { current } = predictPatchesWithOrbits(system, chain.start, t0, [], {
      maxPatches: count,
      encounterRevolutions: revolutions,
      // (An open patch about the root runs to the lost distance, or to the predictor's span cap.)
      ...(options.lostDistance !== undefined ? { lostDistance: options.lostDistance } : {}),
      terrainHeight: options.terrainHeight ?? null,
      closestApproachSamples: 8,
    });
    const patches: ChainPatch[] = [];
    for (const item of current) {
      const p = item.patch;
      patches.push(patchOf(p.bodyId, item.orbit, p.tStart, p.tEnd, p.endReason, p.nextBodyId ?? null));
    }
    const last = patches[patches.length - 1];
    if (!last) return chain;
    // The first patch starts at the head whatever the rounding of its start.
    patches[0]!.fromTick = chain.headTick;
    chain.patches = patches;
    if (last.endReason === 'atmosphere' || last.endReason === 'impact') {
      chain.terminal = last.endReason;
      chain.horizonTick = Math.max(chain.headTick, last.toTick);
      chain.endTick = chain.horizonTick;
      last.toTick = chain.horizonTick;
      return chain;
    }
    if (last.endReason === 'closed') {
      const period = last.orbit.period ?? last.tEnd - last.tStart;
      // No event in `revolutions` revolutions from its start: the conic stands for that long.
      const covered = last.tStart + revolutions * period;
      last.tEnd = covered;
      last.toTick = floorTick(covered);
      chain.endTick = last.toTick;
      if (chain.endTick >= toTick) return chain;
      // The encounter search is linear in the revolutions it covers: a chain is never asked for more than
      // MAX_REVOLUTIONS of them. Past that the vessel is "not computed this far ahead" (U2), like past the patch cap.
      if (revolutions >= MAX_REVOLUTIONS) {
        chain.capped = true;
        return chain;
      }
      revolutions = Math.min(MAX_REVOLUTIONS, Math.max(revolutions * 2, Math.ceil((needed - last.tStart) / period) + 1));
      continue;
    }
    chain.endTick = last.toTick;
    if (chain.endTick >= toTick) return chain;
    if (last.endReason === 'horizon') {
      // The open patch about the root ended at the lost distance, or the span cap cut it: nothing further exists.
      chain.capped = true;
      return chain;
    }
    // The chain ended at a sphere of influence because the patch count ran out: more patches.
    if (patches.length < count) {
      // Fewer patches than asked for and no terminal reason: the prediction gave all it has.
      chain.capped = true;
      return chain;
    }
    if (count >= options.maxPatches) {
      chain.capped = true;
      return chain;
    }
    count = Math.min(options.maxPatches, count * 2);
  }
}

/** The patch that is valid at `tick`, or null when the chain is not computed there. */
export function chainPatchAt(chain: ForecastChain, tick: number): ChainPatch | null {
  if (tick < chain.headTick || tick > chain.endTick) return null;
  const ps = chain.patches;
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]!;
    if (tick <= p.toTick) return p;
  }
  return ps[ps.length - 1] ?? null;
}

/** State on the chain at `tick` in BCI of the patch's body; null when the chain is not computed there. */
export function chainStateAt(chain: ForecastChain, tick: number): (TrajectoryState & { patch: ChainPatch | null }) | null {
  if (tick === chain.headTick) return { bodyId: chain.start.bodyId, r: chain.start.r, v: chain.start.v, patch: chain.patches[0] ?? null };
  const p = chainPatchAt(chain, tick);
  if (!p) return null;
  const s = propagate(p.orbit, utOf(tick));
  return { bodyId: p.bodyId, r: s.r, v: s.v, patch: p };
}

/** Position of a chain state in ROOT axes about the root body (to compare vessels in different spheres). */
export function rootPosition(system: BodySystem, bodyId: string, r: Vec3, tick: number): Vec3 {
  if (bodyId === system.rootId) return r;
  const b = system.stateRoot(bodyId, utOf(tick)).r;
  return { x: b.x + r.x, y: b.y + r.y, z: b.z + r.z };
}

/** Velocity of a chain state in ROOT axes about the root body. */
export function rootVelocity(system: BodySystem, bodyId: string, v: Vec3, tick: number): Vec3 {
  if (bodyId === system.rootId) return v;
  const b = system.stateRoot(bodyId, utOf(tick)).v;
  return { x: b.x + v.x, y: b.y + v.y, z: b.z + v.z };
}

/**
 * The horizon of a chain as far as it is known: `tick` of the next atmosphere entry or
 * impact; `none` when the orbit is clear for ever; `unknown` beyond the computed end.
 */
export function chainHorizon(chain: ForecastChain): { kind: 'tick'; tick: number } | { kind: 'none' } | { kind: 'unknown'; computedTo: number } {
  if (chain.horizonTick !== null) return { kind: 'tick', tick: chain.horizonTick };
  if (chain.terminal === 'clear') return { kind: 'none' };
  return { kind: 'unknown', computedTo: chain.endTick };
}

/** The radial band [rp, ra] a patch stays inside (the shell filter's input); `ra` is Infinity for an open conic. */
export function patchBand(p: ChainPatch): { rp: number; ra: number } {
  const c = p.orbit.conic;
  const rp = c.p > 0 ? c.p / (1 + c.e) : 0;
  const ra = c.e < 1 && c.p > 0 ? c.p / (1 - c.e) : Infinity;
  return { rp, ra };
}
