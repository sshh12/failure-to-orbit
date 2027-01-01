/**
 * The island: the unit of simulation. `api.ts` is the contract; these are its
 * functions, with the signatures of `IslandFactory`.
 */
import type { Island, IslandDeps, IslandFactory, IslandInit, StepMode } from './api';
import { decodeIslandInto, islandHash as hashOfBytes } from './codec';
import { IslandImpl } from './island';

export * from './api';
export { BodyFrames, comStateOf, setFromCom, IMPACT_PREDICTION_LAMBDA, type GroundOptions } from './frames';
export { bodyEnvBase, groundGate, regimeAltitude, IslandEnv, HAND_OVER_FROM, HAND_OVER_TO, REGIME_GROUND_MARGIN, GROUND_GATE_MARGIN, finalHeight, stableHeight, OrientationCache, type BodyEnvBase, type GroundFacts } from './environment';
export { FarSet, isDebris, type FarObject, type FarSink } from './far';
export { computeRailsEvent, railsEventOf, resolveTerrainEvent, railsStateAt, orbitOf, type RailsEvent, type RailsEventKind } from './rails';
export { TerrainPolicy, refusalText, type TerrainRefusal, type TerrainHoldState } from './terrainPolicy';
export { checksumOfVessel, checksumsAgree, craftListHash, IslandOpError, opOfWire, sameOperation } from './ops';
export { AUTHORITATIVE_ONLY, decodeIslandInput, defsHashOf, encodeIslandInput, ISLAND_CODEC_VERSION, type IslandForm } from './codec';
export { IslandStateError, sameIslandShape } from './state';
export { ArmedAuditError } from './armed';
export { cutStride, followSchedule, joinRuns, landingsBetween, nextControlTick, nextGridTick, ScheduleError, steppedAt, type FollowOptions, type JumpRecord, type RateRecord, type ScheduleLog } from './schedule';
export { inputOfCommandEvent, type SeatWord, type StationWord } from './wire';
export { LAST_STATION } from './inputs';
export { StationsAhead } from './ahead';
export { ROTATION_WARP_LIMIT, SAS_TRACK_ERROR } from './advance';
export { pairReach, reachTime } from './links';
export { actOf, commandOf, handOf, holdOf, leversOf, type SeatCommand } from '../control/words';
export { needsHelm } from '../control/machine';
export { NOT_YET } from '../control/actions';
export type { Seat } from './seats';
export { underThresholdWatch } from './watch';
export { bears } from './supports';
export { frameIn, lastStep, standPerson, stoodAt, walkPerson } from './walks';

/** A new, empty island at a tick about a body. */
export function createIsland(deps: IslandDeps, init: IslandInit): Island {
  return new IslandImpl(deps, init);
}

/** Restore an island from its codec bytes; `mode` may differ from the encoder's (a server checkpoint read by a replica). */
export function decodeIsland(deps: IslandDeps, bytes: Uint8Array, options?: { mode?: StepMode }): Island {
  return decodeIslandInto((init) => new IslandImpl(deps, init), deps, bytes, options?.mode);
}

/** Hash of island codec bytes (16 hex digits): every byte but the header and the names. */
export function islandHash(bytes: Uint8Array): string {
  return hashOfBytes(bytes);
}

/**
 * THE ASSERTION MODE OF THE TESTS: with it on, the island compares every answer of the
 * Armed tier's schedule with the rule evaluated on every pair at every test tick, from what `encode` writes of
 * its members, and throws `ArmedAuditError` on a difference (`ArmedTier.audit` in ./armed.ts says what is
 * compared). Not state, and not for a host: it costs every pair at every test tick.
 */
export function auditArmedTier(island: Island, on: boolean): void {
  if (!(island instanceof IslandImpl)) throw new Error('auditArmedTier: not an island of this module');
  island.armedTier.audit = on;
}

/** The three functions as one value, checked against the contract. */
export const islandFactory: IslandFactory = { createIsland, decodeIsland, islandHash };
