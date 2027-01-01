/**
 * THE KINDS OF MODULE THAT ROLL, SAIL, FLY ON WINGS, MOVE, HOLD AND FEED: what a part's file states of each (`def`) and what of
 * it changes (`state`). They join the others in `ModuleKinds` (./modules.ts), which says how a kind is added.
 *
 * Directions and points are in the part's frame; SI units unless a field says otherwise. A name that ends a joint, a zone or a
 * mark is one of the part's form (./form.ts).
 */
import type { MachTable, ResourceId, TyreDef } from './defs';
import type { ModuleDefBase } from './modules';
import type { Vec3Tuple } from '../math/vec3';

// ---------------------------------------------------------------------------------------------- on wheels

export interface WheelDef {
  id: string;
  /** Joint that carries it (a gear leg): no load while that joint is not at its end. */
  on?: string;
  /** Hub at full droop, and the strut's direction, unit, up. */
  at: Vec3Tuple;
  up: Vec3Tuple;
  /** N/m, m, N s/m each way. */
  spring: number;
  stroke: number;
  compress: number;
  rebound: number;
  /** N that hold the strut out at full droop: less does not press it in. */
  preload?: number;
  /** The other wheel of the axle, and N/m against it. */
  pair?: string;
  antiRoll?: number;
  /** Share of the steering angle, -1..1. */
  steer: number;
  drive: boolean;
  /** N at the tread. */
  brake: number;
  /** Held by the parking brake. */
  park: boolean;
}

/** All wheels of a part. Inputs: throttle -1..1, brake 0..1, steer -1..1, crab (angle), park (flag), aid (flag; bound to nothing, on): no wheel slips more than its best. */
export interface WheelsModuleDef extends ModuleDefBase {
  type: 'wheels';
  /** data/defs/tyres/<id>.json */
  tyre: string;
  /** What `tyre` names: laid in as the definitions are loaded, never stated. */
  tread: TyreDef;
  wheels: WheelDef[];
  /**
   * W, N at the treads, m/s; share that reaches the ground; what it runs on, kg for a joule at the shaft (0 for charge) and of what.
   * open: one motor, the same torque on every wheel it drives. locked: they turn as one. hub: a motor in each.
   */
  drive?: { power: number; force: number; topSpeed: number; eta: number; mode: 'open' | 'locked' | 'hub'; needs: 'oxygen' | 'charge'; burn: number; fuel?: ResourceId };
  /** rad and rad/s; crab: all wheels turn alike as well. */
  steer?: { max: number; rate: number; crab?: boolean };
  /** Sideways acceleration it may be driven at without tipping, g; the law keeps under it. */
  lateral: number;
}

export interface WheelsModuleState {
  type: 'wheels';
  /** Per wheel: compression m and its rate, spin rad/s and how far round it is, rad, bend of the tread along and across. */
  travel: number[];
  travelRate: number[];
  spin: number[];
  turn: number[];
  ux: number[];
  uy: number[];
  steer: number;
  crab: number;
  broken: boolean[];
  /** What the wheel with the most load stands on: 1 more than its place in the surface list, 0 = they hang; its water, and how much of a load it holds sideways. */
  surface: number;
  wet: boolean;
  grip: number;
  /** Of the vessel over that, ahead and to starboard of the part, m/s. */
  ahead: number;
  aside: number;
  /** The worst slip of a wheel; what the motor gives of what it has, and its revolutions a minute. */
  slip: number;
  load: number;
  rpm: number;
  /** What the brakes held with when it last was free, N m; and whether the wheels are about something: their vessel does not sleep. */
  held: number;
  busy: boolean;
  /** Seconds left in which hands turn their vehicle over onto its wheels; 0 = nobody does. */
  righted: number;
}

// ------------------------------------------------------------------------------------------------ afloat

/** A hull in the water. Its mass is the vessel's; every figure is for that load. */
export interface HullModuleDef extends ModuleDefBase {
  type: 'hull';
  waterline: { length: number; beam: number; draught: number; depth: number; /** Waterplane over its box. */ cwp: number };
  /** Metacentric height, and the centre of mass over the keel, m. */
  gm: number;
  kg: number;
  /** Natural periods, s. */
  period: { heave: number; pitch: number; roll: number };
  /** Shares of critical; the roll's growth with speed and with its own rate. */
  damping: { heave: number; pitch: number; roll: number; rollWithSpeed: number; rollQuadratic: number };
  /** Water that moves with it, over its own mass and yaw inertia. */
  addedMass: { surge: number; sway: number; yaw: number };
  /** Radius of gyration about the upright axis over the length. */
  yawRadius: number;
  /** Side force and turning moment by drift and by turning; drag of the flow straight across. */
  hullForce: { Yb: number; Yr: number; Nb: number; Nr: number; crossFlowCd: number };
  /** Wetted area, m^2, and the wave drag's coefficient by Froude number. */
  wetted: number;
  residuary: MachTable;
  /** m^2 from ahead and from abeam. */
  windArea: { front: number; side: number };
  /** Columns of water it is reckoned in: along and across. */
  columns: [number, number];
}

export interface HullModuleState {
  type: 'hull';
  /**
   * What holds it: its lines at a quay, or its anchor. 'anchor' under way = told to drop it. 'free' = let go of the quay it is still
   * at, which makes it fast again only when it has been clear of it or is asked back on to it.
   */
  moor: 'none' | 'berth' | 'anchor' | 'free';
  /** What its motion differed from the swell's answer when it was moored: heave, roll, pitch and their rates, and the tick then. It dies away by formula. */
  swing: number[];
  swingAt: number;
  /** Force of the harbour's tugs now, sideways and turning, -1..1. */
  assist: number[];
}

/** Inputs: throttle -1..1; steer -1..1 of its swing, positive swings the push to port, which turns a ship driven from the stern to starboard. */
export interface ScrewModuleDef extends ModuleDefBase {
  type: 'screw';
  at: Vec3Tuple;
  diameter: number;
  kt0: number;
  kt1: number;
  /** Revolutions a second, and the seconds to reach them. */
  revsAhead: number;
  revsAstern: number;
  spool: number;
  wake: number;
  deduction: number;
  /** Thrust astern over ahead. */
  astern: number;
  /** W */
  power: number;
  /** A thruster that turns: how far its push swings to either side, and how fast. Absent = a fixed shaft. */
  steer?: { maxDeg: number; rateDeg: number };
}

export interface ScrewModuleState {
  type: 'screw';
  /** Revolutions a second, negative astern. */
  revs: number;
  /** rad its push is swung from ahead, positive to port. */
  angle: number;
}

/** Input: steer -1..1 of its angle, positive to port as the angle itself. */
export interface RudderModuleDef extends ModuleDefBase {
  type: 'rudder';
  at: Vec3Tuple;
  area: number;
  aspect: number;
  /** Share of it in the stream of `screw`, the id of a module of the same part; without one it has the ship's speed alone. */
  inSlipstream: number;
  screw?: string;
  maxDeg: number;
  rateDeg: number;
}

export interface RudderModuleState {
  type: 'rudder';
  /** rad, positive turns to port. */
  angle: number;
}

/** What a hull leans on along a pier. */
export interface FenderModuleDef extends ModuleDefBase {
  type: 'fender';
  /** Marks at its ends, and how many bodies stand between them. */
  from: string;
  to: string;
  count: number;
  /** N/m, share of critical, and the N at which it gives way. */
  k: number;
  damping: number;
  max: number;
}

export interface FenderModuleState {
  type: 'fender';
  /** m, per body. */
  compression: number[];
}

/** A rope: mooring or tow. */
export interface LineModuleDef extends ModuleDefBase {
  type: 'line';
  /** Mark it leaves from. */
  at: string;
  length: number;
  /** N/m and the N at which it parts. */
  k: number;
  max: number;
}

export interface LineModuleState {
  type: 'line';
  /** m out; the part it is made fast to (its key) and the mark there; null = stowed. */
  paid: number;
  to: string | null;
  mark: string | null;
}

// ------------------------------------------------------------------------------------------------ in the air

/** The servo of one control. The wings themselves are `PartDef.aero`; their flaps name `channel`. */
export interface SurfaceModuleDef extends ModuleDefBase {
  type: 'surface';
  channel: string;
  /** Full throws a second. */
  rate: number;
}

export interface SurfaceModuleState {
  type: 'surface';
  /** -1..1 */
  at: number;
}

/** An engine that breathes, or its electric cousin. A jet pushes; a shaft drives the `disc` of its part that names it. Inputs: throttle 0..1 (below 0: reverse), on (flag). */
export interface AirEngineModuleDef extends ModuleDefBase {
  type: 'airEngine';
  cycle: 'jet' | 'shaft';
  /** jet: where it pushes and which way, unit. */
  at?: Vec3Tuple;
  dir?: Vec3Tuple;
  /** N (jet) or W (shaft): dry, with reheat, at idle; the lever at which dry power is full. */
  mil: number;
  max: number;
  idle: number;
  milAt: number;
  /** Throttle ratio: how hot the air may be before it weakens. */
  TR: number;
  /** Lag of the spool, s. */
  tau: number;
  /** kg/(N s) or kg/J. */
  sfc: number;
  needs: 'oxygen' | 'charge';
  fuel?: ResourceId;
  /** Share of its push that can be turned round. */
  reverse?: number;
  /** jet: where its exhaust leaves. What is seen and heard of it; the push is `mil` and `max`. */
  nozzle?: JetNozzleDef;
}

/** The exhaust of a jet, or of the few alike that one module stands for: each carries an equal share. */
export interface JetNozzleDef {
  /** Marks of the form: where each ends, its `out` the way the gas goes. */
  marks: readonly string[];
  /**
   * Across the narrowest place of each and across its exit, m, at full dry power. With reheat both open so far that the
   * pressure before them stays: their AREA goes with the push, so what is across them with the root of push / `mil`.
   */
  throatDiameter: number;
  exitDiameter: number;
  /** Total pressure before the nozzle over the total pressure at the intake, at full dry power (standing still: over the air's). */
  pressureRatio: number;
  /** How it looks: an id in data/defs/visuals/plumes.json. */
  look: string;
}

export interface AirEngineModuleState {
  type: 'airEngine';
  /** How fast it turns, 0..1: 0.3 at idle. */
  n1: number;
  /** It burns, or has its charge. */
  lit: boolean;
  /** Its push is turned round. */
  turned: boolean;
}

/** A propeller or a rotor. */
export interface DiscModuleDef extends ModuleDefBase {
  type: 'disc';
  at: Vec3Tuple;
  axis: Vec3Tuple;
  radius: number;
  /** Id of the `airEngine` of the same part. */
  driven: string;
  /** Efficiency under way, figure of merit standing, and the thrust coefficient's limit. */
  eta: number;
  fom: number;
  ctMax: number;
  /** Revolutions a second. */
  revs: number;
}

export interface DiscModuleState {
  type: 'disc';
  /** rad/s, rad, rad. */
  omega: number;
  azimuth: number;
  pitch: number;
}

// ------------------------------------------------------------------------------------------------ on a deck

export interface HookModuleDef extends ModuleDefBase {
  type: 'hook';
  /** The point that catches, down; the pivot it swings about. */
  at: Vec3Tuple;
  pivot: Vec3Tuple;
  /** Closing speeds it catches at, m/s, and how far from the wire's middle, m. */
  speed: [number, number];
  offCentre: number;
}

export interface HookModuleState {
  type: 'hook';
  down: boolean;
  /** 0 up .. 1 down. */
  swing: number;
  /** The part whose wire it holds (its key; null = none) and that wire's place among the part's modules. */
  engaged: string | null;
  wire: number;
  /** N; the tick of the catch; m run. */
  force: number;
  since: number;
  run: number;
  /** Tick until which the wire it let go is not ready again. */
  resetUntil: number;
}

/** Numbers only: a wire is taken while some hook holds it. */
export interface WireModuleDef extends ModuleDefBase {
  type: 'wire';
  /** Marks. */
  from: string;
  to: string;
  runout: number;
  maxForce: number;
  maxEnergy: number;
  /** Seconds before it stands ready again. */
  reset: number;
  /** m over the deck. */
  height: number;
}

export interface WireModuleState {
  type: 'wire';
}

/** Numbers only: a catapult is taken while some launch bar is on it. */
export interface CatapultModuleDef extends ModuleDefBase {
  type: 'catapult';
  from: string;
  to: string;
  maxAccel: number;
  /** Least and greatest speed at its end, m/s. */
  endSpeed: [number, number];
  maxEnergy: number;
  jerkTime: number;
  capture: { distance: number; angleDeg: number };
  reset: number;
  /** The joint that stands up behind whoever is on it and lies down when they are gone. */
  shield?: string;
}

export interface CatapultModuleState {
  type: 'catapult';
}

export interface LaunchBarModuleDef extends ModuleDefBase {
  type: 'launchBar';
  at: Vec3Tuple;
}

export interface LaunchBarModuleState {
  type: 'launchBar';
  /** The part whose catapult holds it (its key; null = none) and that catapult's place among the part's modules. */
  engaged: string | null;
  catapult: number;
  phase: 'off' | 'on' | 'stroke';
  /** m along the stroke; the speed it ends at, m/s. */
  s: number;
  vEnd: number;
  resetUntil: number;
}

// ------------------------------------------------------------------------------------------------ what moves and holds

/** A powered joint: door, ramp, lift, jack, hoist, gear leg. */
export interface DriveModuleDef extends ModuleDefBase {
  type: 'drive';
  joint: string;
  /** rad/s or m/s; seconds to reach it. */
  rate: number;
  soft: number;
  /** N or N m it can move; absent = whatever hangs on it. */
  load?: number;
  /** Stops when somebody is in the way. */
  stop?: 'person';
  needs?: 'charge';
  power?: number;
  /** Positions by name: 'open', 'deck-2'. */
  presets?: Record<string, number>;
  /** It moves only when all hold: two zones at one pressure, both sides of it under a pressure (Pa), other joints shut. So an airlock is data. */
  waits?: { equal?: [string, string]; below?: number; shut?: string[] };
}

export interface DriveModuleState {
  type: 'drive';
  /** One move by the smooth law (src/core/form/drive.ts): from, to, at which rate, since which tick. Rate 0: it was never sent anywhere, and stands as the form rests. */
  from: number;
  to: number;
  rate: number;
  since: number;
  /** Where it goes on to once it has stopped at `to`: it was sent elsewhere on its way, or somebody was in it. */
  next: number | null;
  /** Somebody or something is in its way, or too much is on it: it comes to rest, and stands there until the server sends it on. */
  blocked: boolean;
  /** It stands at `from` until what it waits for is so (`waits`) and the server sends it off. */
  waiting: boolean;
}

/** What holds a load: a bed, a bay, the end of a hoist. */
export interface LatchModuleDef extends ModuleDefBase {
  type: 'latch';
  /** Mark it holds at, and the joint that mark rides on. */
  at: string;
  on?: string;
  /** Socket class it takes (`SocketDef.cls`). */
  cls: string;
  reach: { distance: number; angleDeg: number; speed: number };
  /** kg */
  load: number;
}

export interface LatchModuleState {
  type: 'latch';
  closed: boolean;
  /** The part it holds, `craftId/instanceId`; null while it is open. */
  load: string | null;
  /** Where that part stands in the axes of the joint `on` (of its own part without one): place and turn, x y z, x y z w. */
  held: number[];
}

/** The foot of a jack: what a craft is set down on. It has no stroke, so it does not give way; what it comes down on too fast breaks its part. */
export interface PadModuleDef extends ModuleDefBase {
  type: 'pad';
  /** Mark in the middle of its sole, and the joint that mark rides on. */
  at: string;
  on?: string;
  /** How far the craft's keel may be over the sole, which is what the channel of that joint says, while the craft stands on it; absent = as far as the joint goes, m. */
  out?: [number, number];
  /** m/s */
  crash: number;
}

export interface PadModuleState {
  type: 'pad';
}

/** Where suits and tools hang: how many it is built with. */
export interface StandModuleDef extends ModuleDefBase {
  type: 'stand';
  /** Id in data/defs/gear. */
  gear: string;
  count: number;
}

export interface StandModuleState {
  type: 'stand';
  taken: number;
}

// ------------------------------------------------------------------------------------------------ power and air

/** The amounts of the four below are kept by the networks they belong to (./assembly.ts); a module only says whether it is on. */
export interface BatteryModuleDef extends ModuleDefBase {
  type: 'battery';
  kWh: number;
}
export interface GeneratorModuleDef extends ModuleDefBase {
  type: 'generator';
  /** sun: by the light that falls on it. */
  source: 'sun' | 'steady';
  kW: number;
  /** Joined to the settlement's other cabled modules without a port. */
  cable?: boolean;
}
export interface LoadModuleDef extends ModuleDefBase {
  type: 'load';
  kW: number;
  /** When power runs out loads go in this order: garden, work, comfort, locks, light. */
  shed: 'garden' | 'work' | 'comfort' | 'locks' | 'light';
  cable?: boolean;
}
export interface AirModuleDef extends ModuleDefBase {
  type: 'air';
  /** Zone it feeds. */
  zone: string;
  /** kg/s, and kW of its own that no network can take. */
  supply: number;
  own: number;
}
/** Lets the air of two zones become equal. */
export interface ValveModuleDef extends ModuleDefBase {
  type: 'valve';
  joint: string;
}

export interface BatteryModuleState {
  type: 'battery';
  on: boolean;
}
export interface GeneratorModuleState {
  type: 'generator';
  on: boolean;
}
export interface LoadModuleState {
  type: 'load';
  on: boolean;
}
export interface AirModuleState {
  type: 'air';
  on: boolean;
}
export interface ValveModuleState {
  type: 'valve';
  on: boolean;
}

/** The lines of these kinds in `ModuleKinds`. */
export interface MachineKinds {
  wheels: { def: WheelsModuleDef; state: WheelsModuleState };
  surface: { def: SurfaceModuleDef; state: SurfaceModuleState };
  airEngine: { def: AirEngineModuleDef; state: AirEngineModuleState };
  disc: { def: DiscModuleDef; state: DiscModuleState };
  hull: { def: HullModuleDef; state: HullModuleState };
  screw: { def: ScrewModuleDef; state: ScrewModuleState };
  rudder: { def: RudderModuleDef; state: RudderModuleState };
  fender: { def: FenderModuleDef; state: FenderModuleState };
  line: { def: LineModuleDef; state: LineModuleState };
  hook: { def: HookModuleDef; state: HookModuleState };
  wire: { def: WireModuleDef; state: WireModuleState };
  catapult: { def: CatapultModuleDef; state: CatapultModuleState };
  launchBar: { def: LaunchBarModuleDef; state: LaunchBarModuleState };
  drive: { def: DriveModuleDef; state: DriveModuleState };
  latch: { def: LatchModuleDef; state: LatchModuleState };
  pad: { def: PadModuleDef; state: PadModuleState };
  stand: { def: StandModuleDef; state: StandModuleState };
  battery: { def: BatteryModuleDef; state: BatteryModuleState };
  generator: { def: GeneratorModuleDef; state: GeneratorModuleState };
  load: { def: LoadModuleDef; state: LoadModuleState };
  air: { def: AirModuleDef; state: AirModuleState };
  valve: { def: ValveModuleDef; state: ValveModuleState };
}
