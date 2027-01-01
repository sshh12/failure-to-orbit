/**
 * Vessel dynamics package: everything the world orchestrator (src/sim/world) integrates.
 * Call order and semantics are documented in docs/handoff/sim-vessel.md.
 */
export type { MassProps, PartRuntime, PendingAction, SasState, StepContext, StepResult, SurfaceState, Vessel, AeroRuntime, CraftRuntime, CommandRuntime, CarriedState, ProbeState } from './types';
export { canonIdent, defaultRooted, identStated, originOf, parseSoloId, rootedOf, setRooted, soloIdFor, soloIdOf, type PartOrigin } from './ident';
export { G_DOSE_LIMIT, STAGE_LOCKOUT } from './types';
export { assembleVessel, vesselPartSnapshots, setModuleStateForLab, splitForStage } from './public';
export { cloneVessel, cloneCraft, createCraft, defaultControlPart, linkRoll, VesselAssemblyError, type CraftIdentity } from './assemble';
export { assemblyId, assertIssuedId, assertLaunchName, craftIdOfPiece, craftRootInstanceId, eventPartId, findCraftPart, findPartByKey, ID_SEPARATORS, isAssemblyId, launchedCraftId, partKey, partKeyOf, pieceCraftId, seededCraftIds, singleCraftVesselId, type CraftIdSource } from './ids';
export { crewAliveOf, gDoseOf } from './split';
export { addLink, applyImpulseAt, combinedMomentum, dockBase, dockFace, dockMerge, momentumOf, snapPose, undock, type Momentum } from './dock';
export { mergeVessels, separateVessel } from './split';
export {
  canonicalJson,
  CODEC_VERSION,
  contentHash,
  decodeVessel,
  encodeVessel,
  hashBytes,
  libraryResolver,
  partFingerprint,
  readHeader,
  REFS_BY_CONTENT,
  stateHash,
  vehicleHash,
  VesselDecodeError,
  type DecodeOptions,
  type DecodeReport,
  type DefResolver,
  type EncodeOptions,
  type VehicleRef,
  type VehicleRefSource,
} from './codec';
export { captureVessel, restoreVessel, type VesselCapture } from './capture';
export { hasVesselShape, readVesselState, sameVesselShape, StateBuffer, vesselShapeOf, VesselStateError, writeVesselState, type VesselShape } from './state';
export { computeMassProps, vesselMass, partMass } from './massProps';
export { structureOf, rebuildStructure, invalidateStructure, settleStored, vesselBaseY, panelAzimuth, legFootLocal } from './structure';
export type { Structure } from './structure';
export {
  fireNextStage,
  abort,
  anyPending,
  helmCraft,
  nextLiveStage,
  toggleLegs,
  setLegsDeployed,
  legsDeployed,
  setLights,
  toggleLights,
  setRcsEnabled,
  switchedThrusters,
  thrustersAnswer,
  setFineControl,
  type StagingResult,
} from './staging';
export {
  stagingInfo,
  toVesselSnapshot,
  shownGLoad,
  shownRadarAltitude,
  craftSnapshots,
  vesselReadouts,
  nextChuteEnvelope,
  reportedMach,
  radarAltitude,
  needsIntegration,
  integrationCause,
  type VesselIntegrationCause,
  vesselStateHash,
  surfaceSituation,
  isControllable,
  type VesselReadouts,
  type WorldSideSnapshotFields,
} from './facade';
export { vesselClearance, vesselClearanceDetail, type ClearanceResult } from './clearance';
export { drivingWords } from '../modules';
export { engineByThrust, ispAt, thrustAt, throttleTarget } from '../modules/engine';
export { chuteEnvelope, inflationAt } from '../modules/parachute';
export { putHeld, stepVessel, holdOnGround } from '../dynamics/integrator';
export { beside, fallAsleep, holdHere, holdOn, landed, letGo, rideBody, standsAt, type HoldKind } from '../support/hold';
export { stepVesselReduced, throughAir, type ReducedStepResult } from '../dynamics/reduced';
export { convectiveFlux, radiativeFlux, stagnationFlux } from '../dynamics/thermal';
export { setSasEnabled, setSasMode, setSasHoldDirection } from '../control/sas';
