/**
 * THE KINDS OF PART MODULE: what a part's file states of each (`def`), what of it changes in flight (`state`) and what a
 * stage can make it do (`action`).
 *
 * A NEW KIND IS: its types here and its line in `ModuleKinds`; its line in the table of src/core/defs/moduleKinds.ts
 * (what its file must state, what its actions need); one file of src/sim/vessel/modules and its line in that directory's
 * registry. The unions `ModuleDef`, `ModuleState` and `StageAction`, the vessel codec, the rollback copy, the structure's
 * lists, the step's phases, the allocator and the stages follow. The compiler names a line that is missing.
 *
 * What does not follow: a kind that breaks a vessel apart or is broken (src/sim/vessel/staging.ts, src/sim/dynamics/failure.ts),
 * what a pilot's own command does, and what the near stream sends of a state between two whole vessels (./net.ts).
 */
import type { Vec3, Vec3Tuple } from '../math/vec3';
import type { NozzleDef, ParachuteEnvelope, ResourceId } from './defs';

export interface CommandModuleDef {
  type: 'command';
  crewCapacity: number;
  sas: boolean;
  maxRateDegPerS: number;
  seats: { id: string; pos: Vec3Tuple; lookDir: Vec3Tuple; upDir: Vec3Tuple }[];
  /** Hatch for future EVA: position and outward direction in the part frame. */
  hatch?: { pos: Vec3Tuple; dir: Vec3Tuple };
  /** Command authority with no crew aboard (uncrewed craft). Absent = false. */
  remote?: boolean;
  /**
   * Cockpit interior layout id of THIS command part (src/render/cockpit registry); null or absent = no cabin, the
   * first-person view is the sensor camera. `VehicleDef.cockpit` is an authoring convenience that the assembler copies
   * here; consumers read the command part.
   */
  cockpit?: string | null;
  /** Where the sensor camera sits on a command part without a cabin (part frame). Absent = derived from the part's nose. */
  sensorCamera?: { pos: Vec3Tuple; lookDir: Vec3Tuple; upDir: Vec3Tuple };
}

export interface CommandModuleState {
  type: 'command';
  crew: number;
  crewAlive: boolean;
}

export interface EngineModuleDef {
  type: 'engine';
  thrustVac: number;
  ispVac: number;
  ispSL: number;
  /** Fraction of full thrust at the lowest stable throttle (ignored when throttleable = false). */
  minThrottle: number;
  throttleable: boolean;
  spoolUp: number;
  spoolDown: number;
  maxIgnitions: number | null;
  propellants: { resource: ResourceId; ratio: number }[];
  nozzles: NozzleDef[];
  gimbal?: { rangeDeg: number; rateDegPerS: number };
  /** Solid / fixed-duration motors (LES, separation, ullage). */
  fixedBurn?: { duration: number };
  /** Chamber pressure, Pa (plume shock-cell model). */
  chamberPressure: number;
  /** Plume look id (data/defs/visuals/plumes.json) and sound profile id (data/defs/audio/engines.json). */
  plume: string;
  sound: string;
}

export interface EngineModuleState {
  type: 'engine';
  /** Activated by staging (thrust then follows the shared throttle). */
  active: boolean;
  /** 0..1 after spool lag. */
  throttleActual: number;
  /** Current thrust, N, and mass flow, kg/s. */
  thrust: number;
  massFlow: number;
  /** Ambient pressure at the nozzle, Pa, and exit/ambient pressure ratio (clamped to 1e6 in vacuum). */
  ambientPressure: number;
  pressureRatio: number;
  /** Gimbal deflection about the part's X and Z axes, rad. */
  gimbal: [number, number];
  /** Seconds since the last ignition (-1 when never ignited) and since the last shutdown (-1 when running). */
  ignitionAge: number;
  shutdownAge: number;
  ignitionsLeft: number | null;
  flameout: boolean;
}

export interface RcsModuleDef {
  type: 'rcs';
  /**
   * `dir` = unit EXHAUST direction in the part frame; the thrust (N) acts opposite, at `pos`. Same
   * meaning as `NozzleDef.dir`, so plumes are drawn along `dir` for engines and thrusters alike.
   */
  thrusters: { pos: Vec3Tuple; dir: Vec3Tuple; thrust: number }[];
  isp: number;
  resource: ResourceId;
}

export interface RcsModuleState {
  type: 'rcs';
  enabled: boolean;
  /** 0..1 firing level per thruster. */
  levels: number[];
}

export interface ReactionWheelModuleDef {
  type: 'reactionWheel';
  torque: Vec3Tuple;
}

export interface ReactionWheelModuleState {
  type: 'reactionWheel';
  torque: Vec3;
}

export interface DecouplerModuleDef {
  type: 'decoupler';
  /**
   * Separation impulse, N s. When the part is decoupled (`StageAction` 'decouple' / 'jettisonLES') the
   * joint between this part and its PARENT is cut; the impulse acts along this part's Y axis, equal and
   * opposite on the two sides.
   */
  impulse: number;
  /** Height (y in this part's frame, m) of the plane the two sides part at. */
  separationPlaneY: number;
}

export interface DecouplerModuleState {
  type: 'decoupler';
  fired: boolean;
}

export interface FairingModuleDef {
  type: 'fairing';
  panels: number;
  /** Separation impulse per panel, N s. */
  impulse: number;
  /** Parts the closed fairing shields from the airflow: each entry matches a part's instance id OR its def id. */
  shields: string[];
}

export interface FairingModuleState {
  type: 'fairing';
  jettisoned: boolean;
}

export interface LaunchClampModuleDef {
  type: 'launchClamp';
}

export interface LaunchClampModuleState {
  type: 'launchClamp';
  released: boolean;
}

export interface LesModuleDef {
  type: 'les';
}

export interface LesModuleState {
  type: 'les';
  fired: boolean;
  jettisoned: boolean;
}

export interface LegsModuleDef {
  type: 'legs';
  /**
   * Pad radius, friction and crash tolerance of leg `i` are `PartDef.contactPoints[i]` (see
   * `ContactPointDef`); `stroke` (m), `k` (N/m), `c` (N s/m) and `preload` (N) describe the strut.
   */
  legs: { hinge: Vec3Tuple; footDeployed: Vec3Tuple; footStowed: Vec3Tuple; stroke: number; k: number; c: number; preload: number }[];
  deployTime: number;
}

export interface LegsModuleState {
  type: 'legs';
  /** 0 stowed .. 1 deployed. */
  deploy: number;
  /** Stroke compression per leg, m. */
  compression: number[];
  broken: boolean[];
  contact: boolean[];
}

export interface ParachuteModuleDef {
  type: 'parachute';
  mode: 'drogue' | 'main';
  count: number;
  /** Drag area Cd*A of ONE canopy fully open, m^2. */
  cdAFull: number;
  reefStages: { fraction: number; duration: number }[];
  fullInflateTime: number;
  safe: ParachuteEnvelope;
  destroy: ParachuteEnvelope;
  attach: Vec3Tuple;
  lineLength: number;
  canopyDiameter: number;
}

export type ChuteState = 'stowed' | 'reefed' | 'full' | 'cut' | 'failed';
export type ChuteEnvelope = 'safe' | 'risky' | 'unsafe';

export interface ParachuteModuleState {
  type: 'parachute';
  state: ChuteState;
  /** Current drag area as a fraction of the fully open canopy, 0..1. */
  inflation: number;
  /** Seconds since deployment (-1 when stowed). */
  deployAge: number;
  /**
   * The envelope light of THIS chute at the vessel's present altitude, Mach number and dynamic pressure;
   * null where there is no atmosphere at the vessel (on the Moon, above the air: a parachute needs air,
   * and nothing is judged there), as `Readouts.chuteEnvelope` is. A consumer shows no light for null.
   */
  envelope: ChuteEnvelope | null;
  /** Unit direction from the attach point to the canopy in the VES frame (trails the airflow). */
  lineDir: Vec3;
}

export interface HeatShieldModuleDef {
  type: 'heatShield';
  ablatorResource: ResourceId;
  area: number;
  qThreshold: number;
  heff: number;
  conductFraction: number;
}

export interface HeatShieldModuleState {
  type: 'heatShield';
  ablatorFraction: number;
  surfaceTemp: number;
}

export interface LightModuleDef {
  type: 'light';
  params: Record<string, number>;
}

export interface LightModuleState {
  type: 'light';
  on: boolean;
}

export interface AntennaModuleDef {
  type: 'antenna';
  params: Record<string, number>;
}

export interface AntennaModuleState {
  type: 'antenna';
  deployed: boolean;
}

/** A docking port. The part carries an attach node of kind 'dock'. */
export interface DockingPortModuleDef {
  type: 'dockingPort';
  /** Id of the attach node (kind 'dock') that is the mating face. */
  node: string;
  /** Ports mate only with the same type (an adapter part joins two types). */
  portType: string;
  gender: 'androgynous' | 'active' | 'passive';
  /**
   * Capture envelope, measured between the two port frames when the faces come within `range` (m):
   * lateral offset (m), misalignment and roll to the nearest step (deg; `rollStepDeg` 0 = any roll),
   * closing speed band (m/s), lateral speed (m/s), relative rate (deg/s).
   */
  capture: { range: number; maxLateral: number; maxAngleDeg: number; maxRollDeg: number; rollStepDeg: number; minClosing: number; maxClosing: number; maxLateralSpeed: number; maxRateDegPerS: number };
  /** Soft capture: a compliant six-axis constraint (natural frequency Hz, damping ratio), clamped at these loads (N, N m), retracting at `retractRate` m/s, given up after `timeout` s. */
  soft: { frequencyHz: number; damping: number; maxForce: number; maxTorque: number; retractRate: number; timeout: number };
  /** Strength of the docked joint, N and N m. */
  hard: { maxForce: number; maxTorque: number };
  /** Spring impulse at undock, N s, equal and opposite on the two sides. */
  undockImpulse: number;
  /** What may pass through the docked port: crew, the listed resources, at most `maxRate` kg/s. */
  transfer: { crew: boolean; resources: ResourceId[]; maxRate: number };
}

export interface DockingPortState {
  type: 'dockingPort';
  /**
   * 'disabled' (not armed or shielded), 'ready' (armed and free), 'occupied' (a stacked part or a docked
   * craft is on the face), 'soft' (soft capture in progress), 'hard' (docked), 'cooldown' (just released).
   */
  state: 'disabled' | 'ready' | 'occupied' | 'soft' | 'hard' | 'cooldown';
  /** Armed by its owner's command; persists offline. */
  armed: boolean;
  /** The port it is captured by or docked to: vessel id and part key `craftId/instanceId`; null otherwise. */
  peer: { vesselId: string; partKey: string } | null;
  /** 0..1 progress of the soft capture toward the hard dock (0 when not in soft capture). */
  progress: number;
}

export type EngineAction = { kind: 'igniteEngines'; parts: string[] } | { kind: 'shutdownEngines'; parts: string[] } | { kind: 'fireSeparationMotors'; parts: string[] };
export type RcsAction = { kind: 'enableRcs'; parts: string[] };
export type LegsAction = { kind: 'deployLegs'; parts: string[] };
export type ParachuteAction = { kind: 'deployParachute'; parts: string[]; mode: 'drogue' | 'main' } | { kind: 'cutParachute'; parts: string[] };

/**
 * Every kind of module, by the `type` its definition and its state carry. `action`: what a stage, an abort sequence or an
 * action group can make modules of the kind do on the parts it names (instance ids), where it needs nothing but the modules.
 */
export interface ModuleKinds {
  command: { def: CommandModuleDef; state: CommandModuleState };
  engine: { def: EngineModuleDef; state: EngineModuleState; action: EngineAction };
  rcs: { def: RcsModuleDef; state: RcsModuleState; action: RcsAction };
  reactionWheel: { def: ReactionWheelModuleDef; state: ReactionWheelModuleState };
  decoupler: { def: DecouplerModuleDef; state: DecouplerModuleState };
  fairing: { def: FairingModuleDef; state: FairingModuleState };
  launchClamp: { def: LaunchClampModuleDef; state: LaunchClampModuleState };
  les: { def: LesModuleDef; state: LesModuleState };
  legs: { def: LegsModuleDef; state: LegsModuleState; action: LegsAction };
  parachute: { def: ParachuteModuleDef; state: ParachuteModuleState; action: ParachuteAction };
  heatShield: { def: HeatShieldModuleDef; state: HeatShieldModuleState };
  light: { def: LightModuleDef; state: LightModuleState };
  antenna: { def: AntennaModuleDef; state: AntennaModuleState };
  dockingPort: { def: DockingPortModuleDef; state: DockingPortState };
}

export type ModuleType = keyof ModuleKinds;

/** A module as a part's file states it. */
export type ModuleDef = ModuleKinds[ModuleType]['def'];

/** Per-module runtime state; array index matches PartDef.modules. */
export type ModuleState = ModuleKinds[ModuleType]['state'];

/** The actions of a kind; never for one that has none. */
export type ActionOf<K extends ModuleType> = ModuleKinds[K] extends { action: infer A extends { kind: string; parts: string[] } } ? A : never;

/** Every action that is a module's own. */
export type ModuleAction = { [K in ModuleType]: ActionOf<K> }[ModuleType];
