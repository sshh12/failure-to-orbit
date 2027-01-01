/**
 * Public API of src/camera: the rigs of flight (cockpit, chase, port, map), of people (walk, follow, station) and of whoever
 * only looks on (free, orbit), the view manager with blended switching, LOD observers and the audio listener.
 *  */
export { followedVessel, lookRotation, smoothBlend, vesselComRoot, viewForward, viewUp, type FlightCameraRig } from './cameraMath';
export { COCKPIT_REST_PITCH, cockpitDefaultSeatId, cockpitHost, cockpitSeatOrder, createCockpitRig, findCockpitSeat, resolveSeatPose, type CockpitHost, type CockpitRig, type CockpitRigOptions, type CockpitSeat, type SeatPose } from './cockpitRig';
export {
  CHASE_AUTO_SECONDS,
  CHASE_BODY_BLEND_SECONDS,
  CHASE_DISC_ROLL,
  CHASE_DISTANCE_PER_RADIUS,
  CHASE_ENTRY_ANGLE,
  CHASE_ENTRY_RISE,
  CHASE_ENTRY_SECONDS,
  CHASE_FRAME_BLEND_SECONDS,
  CHASE_FREE_SECONDS,
  CHASE_PAD_RANGE,
  CHASE_SUN_OFFSET,
  CHASE_TOWER_CLEAR,
  CHASE_TRENCH_MODELS,
  CHASE_TRENCH_OFFSET,
  chaseAutoDistance,
  chaseDistanceLimits,
  chaseReferenceElevation,
  chaseReferenceFrame,
  chaseReferenceRoll,
  chaseTrenchHeading,
  createChaseRig,
  vesselRadiusAboutCom,
  type ChaseCinema,
  type ChaseRig,
  type ChaseRigOptions,
} from './chaseRig';
export {
  CANOPY_FLUTTER,
  CHASE_ENTRY_FROM,
  CHASE_ENTRY_FULL,
  CHASE_FREE_MARGIN,
  CHASE_GROUND_FAR,
  CHASE_GROUND_NEAR,
  CHASE_GROUND_PATCH,
  CHASE_PLUME_DIAMETERS,
  CHASE_PLUME_SPREAD,
  CHASE_SUBJECT_OMEGA,
  CHASE_TRAIL_SIZES,
  canopySpheres,
  chaseEntryTarget,
  chaseExtent,
  chaseFit,
  chaseFitDistance,
  chaseFreeFrame,
  chaseFreeRect,
  chaseFreeWeight,
  chaseSubject,
  craftBoxOf,
  SubjectSpring,
  type ChaseExtent,
  type ChaseExtentContext,
  type ChaseFreeArea,
  type ChaseFreeRect,
  type ChaseSubject,
} from './chaseSubject';
export { createMapRig, MAP_FILL_LIGHT, MAP_FOCUS_SECONDS, MAP_MAX_DISTANCE, MAP_MIN_DISTANCE, MAP_MIN_EV100, sphereKey, type MapCinema, type MapFocus, type MapOwnChoice, type MapRigOptions } from './mapRig';
export { FRAME_FACTOR, mapFraming, MIN_REACH_RADII, ORBIT_VIEW_ELEVATION, type MapFraming } from './mapFraming';
export { createFollowRig, createWalkRig, HEAD_SHARE, type FollowRigOptions, type FootRigOptions, type WalkRigOptions } from './walkRig';
export { DECK_SHARE } from './onFoot';
export { createStationRig, type StationRigOptions } from './stationRig';
export { sightOf, sightsIn, type Aim, type Sight } from './aims';
export { createFreeRig, looksOn, type FreeRig, type FreeRigOptions } from './freeRig';
export { createOrbitRig, type OrbitRig, type OrbitRigOptions } from './orbitRig';
export { createPortRig, portPose, type PortPose } from './portRig';
export { createViewManager, VIEW_BLEND_SECONDS, type ViewFrame, type ViewManager, type ViewManagerOptions } from './viewManager';
export { buildAudioListener, buildLodObservers, OBSERVER_CAMERA_RANGE, OBSERVER_FOOTPRINT_MARGIN, OBSERVER_SURFACE_DISTANCE, pressureAtCamera, vesselGroundObserver, type AirOfBody } from './listener';
export { belowHoldExposure, fixedToRoot, holdPointFixed, holdProgress, lookAt, MENU_EXPOSURE, MENU_ORBIT, menuExposureHint, menuEye, menuFraming, padFrameFixed, padSunlitEv, rootToFixed, TRANSIT_DARK_PACE, TRANSIT_S, TRANSIT_TURN_IN_S, transitExposure, transitMayWait, transitPace, transitPathLength, transitPose, transitSample, transitTurnIn, type ExposureAsk, type EyePose, type MenuExposure, type MenuEyeOptions, type MenuOrbit, type TransitPlan, type TransitSample } from './menuRigs';
