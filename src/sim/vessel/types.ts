/**
 * Runtime vessel model shared by src/sim/vessel, src/sim/dynamics and src/sim/control.
 *
 * A vessel is one rigid body made of the parts of one or more CRAFT. Each craft keeps its own part tree
 * with its own root (`parent = -1`); docked joints are `links` between port parts, never parent pointers,
 * so a decoupler keeps cutting the same joint, a tree is never re-rooted by docking, and rings are
 * expressible. A vessel that never docked has exactly one craft and no link.
 *
 * Frames: VES (+Y nose, +X starboard, +Z dorsal) has its origin at the origin of `parts[0]`, the root part
 * of the base craft; `q` maps VES to the inertial axes of the central body (BCI, parallel to ROOT); `w` is
 * the angular velocity in VES axes; `r`, `v` are the position and velocity of the VES origin in BCI.
 */
import type { AssemblyLink, Flow, LinkJoin } from '@/core/contracts/assembly';
import type { StationState } from '@/core/contracts/control';
import type { ControlInputs, SasMode } from '@/core/contracts/controls';
import type { PartDef, TimedStageAction, VehicleDef } from '@/core/contracts/defs';
import type { LendPolicy } from '@/core/contracts/net';
import type { ModuleState, SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Hold } from '@/core/contracts/support';
import type { Quat } from '@/core/math/quat';
import type { Vec3, Vec3Tuple } from '@/core/math/vec3';

export type { EngineModuleDef as EngineDef, EngineModuleState as EngineState, HeatShieldModuleDef as HeatShieldDef, HeatShieldModuleState as HeatShieldState, LegsModuleDef as LegsDef, LegsModuleState as LegsState } from '@/core/contracts/modules';
export type { ParachuteModuleDef as ParachuteDef, ParachuteModuleState as ParachuteState, RcsModuleDef as RcsDef, RcsModuleState as RcsState, ReactionWheelModuleDef as ReactionWheelDef, ReactionWheelModuleState as ReactionWheelState } from '@/core/contracts/modules';

/**
 * What a module keeps between steps that is not part of the snapshot contract, by kind. A kind that keeps something adds
 * its record here from its own file (../modules/).
 */
export interface ModuleRuntimes {
  none: { type: 'none' };
}

/** The record of one module; index matches PartDef.modules. */
export type ModuleRt = ModuleRuntimes[keyof ModuleRuntimes];

/**
 * What the vehicle says about one command part, set on it when the part is made (by the assembler, and by
 * the decoder from the same definitions). Of these only WHO SITS WHERE (`crew`, by seat) and the g dose are
 * saved state. The crew's names, the cockpit interior, the camera seat, the sensor camera and the remote
 * flag are read from the definitions each time (`commandRuntime` of ../modules/command.ts): they are held here for the
 * snapshot, are not written by the codec and are not in the state hash, so a name, a
 * cockpit or a camera can change in a definition without touching a save (the tighten step after sub-wave
 * 3.2).
 */
export interface CommandRuntime {
  /** Index of the command module in `def.modules`. */
  module: number;
  /** Who sits in which seat of this part. */
  crew: { seat: string; name: string }[];
  /** Cockpit interior layout id of this part; null = no cabin (the first-person view is the sensor camera). */
  cockpit: string | null;
  /** Seat the cockpit camera sits in; null when the vehicle places none on this part. */
  cameraSeat: string | null;
  /** Where the sensor camera sits on a part without a cabin (part frame); null = derived from the part's nose. */
  sensorCamera: { pos: Vec3Tuple; lookDir: Vec3Tuple; upDir: Vec3Tuple } | null;
  /** Command authority with no crew aboard. */
  remote: boolean;
  /**
   * Accumulated g dose of the crew of THIS part, g s (0 without crew). The dose belongs to the people in the
   * seats: it stays with the part through a dock, an undock and a separation. `Vessel.gDose` is the largest
   * dose among the live crewed command parts aboard.
   */
  gDose: number;
}

/**
 * One craft of a vessel: what was launched as one vehicle, with its own stage stack, abort sequence, owner
 * and lend policy. A piece that separates from a craft (staging debris, a fragment) carries a COPY of the
 * record, so the owner stays known for attribution and expiry; the record with the live stage stack stays
 * with the piece that holds the craft's root part.
 */
export interface CraftRuntime {
  /** Issued by the universe (an injected CraftIdSource); never changes, never reused, never names a vessel of several craft. */
  craftId: string;
  vehicleId: string;
  vehicle: VehicleDef;
  /** Owner account; null = nobody. */
  ownerId: string | null;
  name: string;
  /** Tick at which the craft became part of this vessel (seniority inside an assembly). */
  joinedTick: number;
  /**
   * Lineage: the craft this one separated from. null = it was launched (assembled) as a craft. A piece that
   * leaves a craft is a craft of its own from that tick on (ids.ts), so no two vessels ever carry one craft.
   */
  parent: string | null;
  /** Instance id of the craft's root part: the part its identity goes with (the piece that holds it keeps the craft). */
  root: string;
  /**
   * THE ID A VESSEL OF THIS CRAFT ALONE BEARS (its SOLO id; contact-docking-14; ./ident.ts has the rule):
   * `<origin craft>~<origin name>[~<count>]` of the part it was made with as root, at that count. ABSENT where it is the
   * old rule's (`singleCraftVesselId`: a launched craft's own id; `<launched craft>~<root>` for a piece) - every craft of a
   * world without welds. Kept for the craft's life, also when its root part is gone.
   */
  solo?: string;
  /** Next stage-stack entry to fire, lockout seconds left, queued delayed actions, seconds since the last staging action. */
  nextStage: number;
  stageLockout: number;
  pending: PendingAction[];
  sinceStaging: number;
  /** What the helm may use of this craft while it is docked. */
  policy: LendPolicy;
}

/** How links join, in the order they are numbered in bytes and copies. */
export const JOINS: readonly LinkJoin[] = ['mated', 'flex', 'latch', 'stowed'];

/**
 * A station's state with what taking over by hand needs besides. It is kept with its part, so it stays with the seat it is of
 * through every dock, undock and break; only stations somebody holds, or that hold something, have one.
 */
export interface StationRuntime extends StationState {
  /** The person's last sample, which waits here while a plan has the group. */
  hand: number[];
  /** Where a latched channel stood when the hand was last off it: to move it is to leave this. */
  still: number[];
  /** Seconds left in which a second press takes over from a plan that asks for one. */
  warned: number;
}

export interface PartRuntime {
  instanceId: string;
  def: PartDef;
  /** Index into `Vessel.crafts` of the craft this part belongs to. `instanceId` is unique within the craft. */
  craft: number;
  /** Index of the parent part in Vessel.parts; -1 for a root (every craft has its own; a pre-mated dock makes one more). */
  parent: number;
  /** Propellant-flow group within the craft: a flow group is (craft, stageGroup). */
  stageGroup: string;
  /** Pose of the part frame in VES: v_VES = rotate(rot, v_part) + pos. */
  pos: Vec3;
  rot: Quat;
  /** Remaining resources in kg, parallel to def.resources. */
  resources: number[];
  modules: ModuleState[];
  rt: ModuleRt[];
  /** Temperature of each thermal surface, K (parallel to def.thermal.surfaces). */
  temps: number[];
  shielded: boolean;
  /** Set on the debris part of one jettisoned fairing panel: sector `index` of `count`. */
  panel: { index: number; count: number } | null;
  /** Seconds the joint to the parent has been over its acceleration / q-alpha limit. */
  stress: number;
  /** How far sliding on the ground has worn the part: 0 = whole, 1 = worn through (dynamics/crush.ts). */
  wear: number;
  /** Set on a part with a command module: crew, cockpit, cameras and the remote flag of this part. */
  command: CommandRuntime | null;
  /** The stations of the part that are held or hold something, by name. Absent = none. */
  stations?: StationRuntime[];
  /**
   * THE PART'S ORIGIN (contact-docking-14; ./ident.ts has the rules): the craft it was launched in and its
   * name there, which no other part of the universe shares; set when the part comes into being and never written again.
   * BOTH ABSENT where it is what the part's place says (`originOf`: the launched craft of its craft's id, its instance id) -
   * every part that never passed through a weld. Both present or both absent.
   */
  originCraft?: string;
  originName?: string;
  /**
   * THE COUNT OF THE PIECE CRAFT THIS PART HAS ROOTED (contact-docking-14; ./ident.ts): raised by one each time a division
   * makes a new craft with the part as its root. ABSENT where it is what the part's place says (`rootedOf`: 1 for the root
   * part of a piece craft, 0 otherwise).
   */
  rooted?: number;
}

/** Contact state of one probe that outlives a step: touching, under water, and the friction anchor in the body-fixed frame. */
export interface ProbeState {
  inContact: boolean;
  wet: boolean;
  hasAnchor: boolean;
  ax: number;
  ay: number;
  az: number;
}

/**
 * State that lives between steps and belongs to the vessel, not to its structure cache
 * ("State is whole"): the contact flags and friction anchors of the probes, which buoyancy spheres are
 * under water, and the thermal wake factors. Each list is in the order of the structure it belongs to
 * (`probes`: the structural probes, then the feet of each leg set; `buoyWet`: the buoyancy spheres;
 * `wake`: the thermal entries) and has exactly that structure's lengths. A change of the part set starts
 * it afresh (`invalidateStructure`); a copy and the codec carry it.
 */
export interface CarriedState {
  probes: ProbeState[];
  buoyWet: boolean[];
  wake: number[];
}

export interface PendingAction {
  action: TimedStageAction;
  /** Seconds until it executes. */
  timeLeft: number;
  /** Stage index it belongs to (-1 for the abort sequence). */
  stageIndex: number;
}

export interface SasState {
  enabled: boolean;
  mode: SasMode;
  /** Unit direction to hold, BCI/ROOT axes; supplied by the orchestrator for every non-stability mode. */
  holdDir: Vec3 | null;
  /** How fast that direction goes round, rad/s: given with it for one step, and taken out by that step. */
  holdTurn: Vec3 | null;
  /** Stability target (VES -> BCI) and whether one is captured. */
  target: Quat;
  hasTarget: boolean;
  /** Per VES torque axis (x pitch, y roll, z -yaw): input was active, seconds since release (-1 = idle). */
  inputActive: [boolean, boolean, boolean];
  releaseTimer: [number, number, number];
  /** Hold weight per axis, 1 = full direction hold, 0 = rate damping only (authority-aware anti-windup). */
  hold: [number, number, number];
  /** Integrated attitude error per axis, rad s (removes steady offsets under full hold). */
  integral: [number, number, number];
  /** External torque that holding the target attitude would have to oppose, N m (VES axes, diagnostic). */
  externalTorque: [number, number, number];
}

export interface MassProps {
  mass: number;
  /** Centre of mass in VES. */
  com: Vec3;
  /** Inertia tensor about the CoM in VES axes (symmetric) and its inverse: xx, yy, zz, xy, xz, yz. */
  i: [number, number, number, number, number, number];
  inv: [number, number, number, number, number, number];
}

export interface AeroRuntime {
  /** Dynamic pressure Pa, Mach, angle of attack (nose vs air-relative velocity) rad. */
  q: number;
  /**
   * The MODEL's Mach number: air-relative speed over the speed of sound of the atmosphere sample, which the
   * sample also carries where there is no air (VACUUM). The parachute envelopes are evaluated with it in
   * every regime. What a vessel REPORTS (VesselSnapshot.aero.mach, Readouts.mach, milestone data) is
   * `reportedMach`: 0 where the density is 0.
   */
  mach: number;
  aoa: number;
  density: number;
  pressure: number;
  temperature: number;
  /** Velocity of the CoM relative to the co-rotating air, BCI axes, m/s. */
  airVelocity: Vec3;
  heatFlux: number;
  plasmaIntensity: number;
  /** Unit direction of the aerodynamic lift (force component normal to the airflow) in VES, null when negligible. */
  liftDirVes: Vec3 | null;
  /** Aerodynamic force and torque about the CoM in VES axes at the start of the last step. */
  force: Vec3;
  torque: Vec3;
}

export type SurfaceState = 'none' | 'prelaunch' | 'landed' | 'splashed';

export interface Vessel {
  /**
   * Runtime id: for a vessel of one craft its craft's SOLO id (`CraftRuntime.solo`: the craft id
   * of a launched craft, `<origin craft>~<origin name>[~<count>]` of a piece's root part, ./ident.ts),
   * `a~<lowest id>~<tick>` for a vessel of two or more craft.
   */
  id: string;
  name: string;
  /** The craft of this vessel, the base craft first; length 1 for anything that never docked. */
  crafts: CraftRuntime[];
  /** What joins its crafts; empty for anything that never docked. */
  links: AssemblyLink[];
  /** The pumps that run between its crafts, all settled at one tick (./pump.ts). */
  flows: Flow[];
  /**
   * Where the vessel is flown from: the craft whose stage stack the helm's stage and abort presses act on, and the part whose
   * axes are the control frame. WHO is at the helm is the island's (`IslandMember.pilot`, in the island's bytes), not the
   * vessel's: until review 4's finding N4 the vessel also held an `accountId` that nothing set but a `helm` input and nothing
   * read but the vessel snapshot - a second record of one fact, stale with a pilot seated. Gone from the state; its byte stays
   * in the vessel codec's layout, written as none, until the codec's next version (codec.ts `writeVesselCore`).
   */
  helm: { craft: number; controlPart: number };
  /** Every part of every craft: each craft's parents precede its children; `parts[0]` is the root of the base craft. */
  parts: PartRuntime[];
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
  /** Seconds this vessel has existed and number of steps taken. */
  age: number;
  stepCount: number;

  sas: SasState;
  rcsEnabled: boolean;
  fineControl: boolean;
  lightsOn: boolean;
  /** Throttle lever of the last step (kept for needsIntegration and readouts). */
  throttle: number;
  /** Controls actually applied in the last step (after SAS, fine control and clamping). */
  appliedControls: ControlInputs;

  /** Why it is not integrated, and what it is held on; null = it is free. Replaced whole, never written into (../support/hold.ts). */
  hold: Hold | null;
  surface: SurfaceState;

  mp: MassProps;
  aero: AeroRuntime;
  /** Total engine + RCS thrust magnitude of the last step, N. */
  thrust: number;
  /** Available control torque per VES axis in the last step, N m. */
  authority: [number, number, number];
  /** Filtered g-load, unfiltered proper acceleration (VES, m/s^2), accumulated crew dose (g s). */
  gLoad: number;
  properAccel: Vec3;
  gDose: number;
  crewAlive: boolean;
  /**
   * The sun sample the vessel flies with: direction to the star (ROOT axes) and the visible fraction of
   * its disc at the vessel. The orchestrator takes it when the tick is a multiple of the sample period and
   * at a rails landing; it is state, so that a vessel restored between two samples goes on with the one it had.
   */
  sun: { dir: Vec3; visibility: number };
  contact: { anyContact: boolean; maxForce: number; waterSubmersion: number };
  /** Height of the lowest contact probe above terrain or water at the last step, m (Infinity when not evaluated). */
  groundClearance: number;
  /** Seconds the sleep / splashdown conditions have held, seconds since last ground contact. */
  restTimer: number;
  splashTimer: number;
  airborneTime: number;
  inWater: boolean;
  /** True once every part is gone (the orchestrator removes the vessel). */
  destroyed: boolean;
  /**
   * Contact, wetness and wake state between steps, in the order of the structure; null until the first
   * structure of this part set is built (every probe free, every sphere dry, every surface exposed).
   */
  carried: CarriedState | null;
  /** Derived, rebuilt after every structural change (a Structure, see structure.ts; null = stale). Holds no state of its own. */
  struct: unknown;
}

/**
 * A structural change as the code made it, in the terms of the wire's operations (`IslandOpBody`): parts by
 * their index in `Vessel.parts` BEFORE the change, the vessel by the id it had before. `split` is one call
 * of `separateVessel` that removed no part (`cut`: the child part of each cut joint); `destroy` is one call
 * of `destroyParts` (the separation of what the parts held together is part of it).
 */
export type StructuralRecord =
  | { op: 'split'; vesselId: string; cut: number[]; newVesselIds: string[] }
  | { op: 'destroy'; vesselId: string; parts: number[]; cause: 'impact' | 'overheat' | 'overstress' | 'explosion' | 'collision'; newVesselIds: string[] };

/** Which path the integrator took for a vessel in one step. */
export type StepPath = 'none' | 'held' | 'free' | 'substep';

export interface StepResult {
  events: SimEvent[];
  /** The vessels that came of it, in the order they were made. */
  spawned: Vessel[];
  /** Of a step: how many of `spawned`, the first ones, left before the vessel moved and have the step still to take. The rest left it where the step had brought it. */
  early?: number;
  /** The structural changes of the step, in the order they were made (the island reports them as operations). */
  records?: StructuralRecord[];
  /** The path of the step: 'free' = RK4, 'substep' = the sub-stepped path, 'held' = riding the body, 'none' = nothing integrated. */
  path?: StepPath;
  /** The vessel's own probes asked for the sub-stepped path (a ground or water probe in range). */
  probeNear?: boolean;
  /** The step came to numbers no ship can have: nothing was judged by them, and the vessel is as the step left it (`flyOver` of ../island). */
  broken?: true;
}

/** Collector handed through staging and failure code during one call. */
export interface StepContext extends StepResult {
  /** The instant of what is made now. */
  ut: number;
  /** Null when no environment is available (structural, dynamics-free use through the public facade). */
  env: VesselEnvironment | null;
  /** Structural mode: actions take their settled end state at once (no thrust checks, motors spent, chutes open). */
  instant: boolean;
  events: SimEvent[];
  spawned: Vessel[];
  /**
   * Predict mode: threshold transitions are suppressed. A joint's stress and a crew's dose
   * stop at their limits, nothing is destroyed, no canopy fails, no touchdown is confirmed.
   */
  predict?: boolean;
}

export const GIMBAL_MIN_THRUST_FRACTION = 0.05;
export const STAGE_LOCKOUT = 0.5;
export const INITIAL_PART_TEMP = 290;
export const G_DOSE_LIMIT = 15;
