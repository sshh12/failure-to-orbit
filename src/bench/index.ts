/**
 * Calibration and graphics settings (docs/handoff/capability-settings.md is the manual):
 * the quality table, the cost model and the solver, the one-second probe and the calibration over a host
 * page, the CPU score, the settings on this device and the graphics model the settings screen renders.
 */
export { CalibrationAborted, CalibrationNotReady, cpuFrameProfile, measureCpu, measuredResult, probeDecision, progressLine, runCalibration, runProbe, sameProfile, whenCanvasSettled, type CalibrationHost, type CalibrationOptions, type CalibrationProgress, type CalibrationResult, type ProbeResult, type ShotRun, type ShotStage } from './calibration';
export { declaredModel, FIXED_GROUP, frameExponent, measureShot, passAssigner, predictGroups, predictShot, profilePixels, refitModel, validMeasurement, type CostModel, type FrameSample, type ShotMeasurement } from './costModel';
export { bestProbe, cpuScoreOf, type CpuReference } from './cpuScore';
export { announceDrawing, busyLine, CALIBRATION_LEASE_KEY, CALIBRATION_LEASE_MS, CALIBRATION_LOCK, CalibrationBusy, DRAWING_LOCK, exclusively, whenCalibrationFree, type CalibrationExclusive, type LockManagerLike } from './exclusive';
export { GraphicsSettings, type GraphicsChange, type GraphicsModel, type GraphicsRow } from './settings';
export { capsFor, capStep, presetOf, scoreOf, solve, stepDown, worstPrediction, type SolveInput, type SolveResult } from './solver';
export {
  applyOverrides,
  FLOOR_SESSIONS,
  FLOOR_SHARE,
  FloorMeter,
  GRAPHICS_STORE_KEY,
  GRAPHICS_STORE_MAX,
  overridesOf,
  readGraphics,
  staleNow,
  staleReasons,
  okMeasurement,
  validRecord,
  wantsFloorPrompt,
  withFloorShare,
  writeGraphics,
  type ContextStaleReason,
  type GraphicsOverrides,
  type KeyValueStore,
  type StaleReason,
  type StoredContext,
  type StoredGraphics,
} from './store';
export { governorRule, parseQualityTable, PRESET_NAMES, presetProfile, profileOf, seedPreset, type AdapterClass, type PresetName, type QualityTable, type ShotDef } from './table';
export { loadNeeds, missingFor, prefetchNeeds, residentFor, type BenchNeeds, type ShotNeeds } from './resident';
export { fitToCanvas, probeDrift, startGraphics, storeCalibration, storeManual, storeProbe, storeProbeCheck, type GraphicsBoot, type GraphicsBootInput } from './boot';
