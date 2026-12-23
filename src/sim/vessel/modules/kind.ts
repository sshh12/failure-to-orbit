/**
 * WHAT A KIND OF PART MODULE IS TO THE SIMULATION: one object of this shape per kind, in a file of its own, listed in
 * ./registry.ts. Everything but its state and its weight is optional: a kind has the hooks of what it does.
 *
 * A STEP (`stepVessel`) calls the kinds IN THE REGISTRY'S ORDER within each phase:
 *   1 `update`      what moves by itself (a leg's swing, a canopy's filling)
 *   2 `authority`   the torque each actuator has now; then the SAS turns levers and attitude into a torque command
 *   3 `actuate`     the command shared out: gimbal targets, wheel torques, thruster levels
 *   4 `push`        what burns or drives, as a force and a torque about the centre of mass, held over the step
 *   5 `air`         the force of the air, for each motion the integration tries (four to six times a step)
 *   6 `contact`     the force of the ground and of the water, at each sub-step of a vessel near them
 * The order within a phase is part of the numbers (forces are summed in it).
 *
 * What a kind needs of its modules at a step it works out once, when the structure is built (`fit`), and keeps in the
 * structure's list of the kind (`Structure.fitted`, its record declared in the kind's file: `ModuleRefs`).
 *
 * This file and the kinds' own import nothing at run time that imports the registry.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { VehicleDef } from '@/core/contracts/defs';
import type { ActionOf, ModuleAction, ModuleKinds, ModuleType } from '@/core/contracts/modules';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodyState, ContactOut } from '../../dynamics/contact';
import type { StateBuffer } from '../state';
import type { Probe, Structure, TankRef, ThermalRef } from '../structure';
import type { ModuleRuntimes, PartRuntime, StepContext, Vessel } from '../types';

export type DefOf<K extends ModuleType> = ModuleKinds[K]['def'];
export type StateOf<K extends ModuleType> = ModuleKinds[K]['state'];
/** The run-time record of a kind that has one (`ModuleRuntimes`), else the empty one. */
export type RuntimeOf<K extends ModuleType> = K extends keyof ModuleRuntimes ? ModuleRuntimes[K] : { type: 'none' };

/** A module where it is: part `part` of the vessel, module `mod` of the part. */
export interface Fitted<K extends ModuleType> {
  readonly p: PartRuntime;
  readonly part: number;
  readonly mod: number;
  readonly def: DefOf<K>;
  readonly state: StateOf<K>;
  readonly rt: RuntimeOf<K>;
}

/** What a kind says of its PART while the structure is built (`ModuleKind.fit`). */
export interface PartFit {
  /** Tanks of the part's flow group (its craft's stage group) that hold `resource`. */
  tanks(resource: string): TankRef[];
  /** The part's contact points describe something of the module's: no probes are made of them. */
  ownProbes: boolean;
  /** The part stands on the ground by its base, whatever probes it has. */
  standsOnBase: boolean;
  shield: ThermalRef['shield'];
}

/** What a step hands the kinds: the air at the centre of mass, the levers, the time. */
export interface ModuleStep {
  dt: number;
  ut: number;
  events: SimEvent[];
  /** Threshold transitions are suppressed: they are the server's to say. */
  predict: boolean;
  /** Altitude over the reference radius, m; speed through the air, m/s, its unit direction in VES (zero in still air). */
  altitude: number;
  mach: number;
  speed: number;
  q: number;
  hx: number;
  hy: number;
  hz: number;
  /** Ambient pressure, Pa. */
  pressure: number;
  /** The throttle, 0..1. */
  lever: number;
}

/** The torque the actuators have about the centre of mass now, N m per VES axis. */
export interface Authority {
  /** Of the actuators that always answer (gimbals, wheels), summed. */
  main: [number, number, number];
  /** Of those that join an axis only where the others are weak (thrusters). */
  reserve: [number, number, number];
  /** Whether the reserve joins the axis in this step (decided when every kind has said what it has). */
  useReserve: [boolean, boolean, boolean];
}

/** Force (VES, N) and torque about the centre of mass (VES, N m). */
export interface Force {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
}

/** With the magnitude sum of the thrusts, N. */
export interface Wrench extends Force {
  thrust: number;
}

/**
 * THE AIR a force is asked for: its density (kg/m^3, above 0) and a motion through it, the centre of mass's velocity and the
 * body rate in VES. The motion is one the integration or the SAS tries, not the vessel's own: a point `l` from the centre of
 * mass goes at `v + w x l`.
 */
export interface ModuleAir {
  density: number;
  vx: number;
  vy: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
}

/**
 * THE GROUND AND THE WATER at one sub-step of a vessel near them. `body` is the vessel's state in the sub-step (not
 * `vessel.r` and the rest: those are the step's start), `qf` turns the body-fixed frame into the inertial one then, `h` is
 * how long the forces act, s. What `env` is asked for is the ground under a direction in the body-fixed frame.
 *
 * `touch` is the contact every probe has: its spring and damper, friction that holds, the crash law. `crushed` as in `feet`.
 */
export interface ModuleContact {
  env: VesselEnvironment;
  body: BodyState;
  qf: Quat;
  ut: number;
  h: number;
  events: SimEvent[];
  touch: (probe: Probe, crushed: number) => void;
}

/** What a kind does for a stage, an abort sequence or an action group. */
export interface ActionHook<K extends ModuleType, A> {
  /** Do it with `at`, the modules of the kind on the parts the action names, in its order. */
  readonly run: (vessel: Vessel, at: readonly Fitted<K>[], action: A, ctx: StepContext) => void;
  /** Whether it would still change something of the module; absent = it always may. A stage with nothing left to do is passed over. */
  readonly live?: (at: Fitted<K>, action: A) => boolean;
}

/** What a kind can do. `ModuleKind` adds that a kind with actions of its own carries out every one of them. */
export interface KindHooks<K extends ModuleType> {
  readonly kind: K;
  /** What of the module changes and is told (`ModuleState`), as a new module has it. */
  readonly create: (def: DefOf<K>) => StateOf<K>;
  /** What of it changes and is the simulation's own. Absent: nothing. */
  readonly createRuntime?: (def: DefOf<K>) => RuntimeOf<K>;
  /** A state that shares no object with `state`. */
  readonly copy: (state: StateOf<K>) => StateOf<K>;
  /**
   * EVERY FIELD of the state and the run-time record into a rollback copy (../state.ts) and back, in one order: numbers and flags
   * into `a` from `n` on, strings into the references of `b`; returns where the next number goes. A replica makes a copy at
   * every tick, so a kind writes its fields itself. (The vessel codec needs nothing of a kind: it writes a state by its field names and
   * holds what it reads against a new one.)
   */
  readonly write: (b: StateBuffer, a: Float64Array, n: number, state: StateOf<K>, rt: RuntimeOf<K>) => number;
  readonly read: (b: StateBuffer, a: Float64Array, n: number, state: StateOf<K>, rt: RuntimeOf<K>) => number;
  /**
   * What ONE module of the kind adds to the cost of a vessel's step, in thousandths of the rules' unit of work
   * (`contact.workPerStep`), a whole number. 0: it is in the rules' weight of a vessel step already.
   */
  readonly work: number;

  // ---- the vessel is put together
  /** The module of a part newly placed by a vehicle's file, its tanks filled. */
  readonly place?: (at: Fitted<K>, vehicle: VehicleDef) => void;
  /** The stored state that follows from the part set, made true after every change of it (`settleStored`). */
  readonly settle?: (vessel: Vessel) => void;
  /** Whether the module shields `target`, another part of its craft, from the air. */
  readonly shields?: (def: DefOf<K>, state: StateOf<K>, target: PartRuntime) => boolean;
  /** Take the module's place in a new structure: its record in the kind's list, its probes, what it says of its part. */
  readonly fit?: (s: Structure, at: Fitted<K>, part: PartFit) => void;

  // ---- the vessel is stepped
  readonly update?: (vessel: Vessel, st: Structure, step: ModuleStep) => void;
  readonly authority?: (vessel: Vessel, st: Structure, out: Authority) => void;
  /** `u`: the torque command per VES axis, -1..1; `translate`: the translation command. Adds what acts by it to `out`. */
  readonly actuate?: (vessel: Vessel, st: Structure, u: Vec3, translate: Vec3, authority: Authority, step: ModuleStep, out: Wrench) => void;
  readonly push?: (vessel: Vessel, st: Structure, step: ModuleStep, out: Wrench) => void;
  /**
   * ON A VESSEL HELD ON THE BODY: whether `authority`, `actuate` and `push` would leave the modules as they are (but for what
   * `rested` counts) and give nothing. When every kind says so the step leaves the three out. A function of the state and the
   * levers alone, so that a server and a replica leave out the same steps. A kind that has one of the three and not this is
   * never left out.
   */
  readonly idle?: (vessel: Vessel, st: Structure, step: ModuleStep) => boolean;
  /** The step that was left out: what counts the time in the modules' state. */
  readonly rested?: (st: Structure, dt: number) => void;
  /** Adds the force of the air to `out`. Asked for motions that are only tried: nothing of the vessel is written here. */
  readonly air?: (vessel: Vessel, st: Structure, air: ModuleAir, out: Force) => void;
  /**
   * The points by which the module stands on the ground as it is now, probes of `Structure.feet`: a vessel takes sub-steps when
   * one comes near a surface, is placed on the lowest, and measures its clearance from it. `crushed` >= 0: a leg's pad moved
   * up its strut by that length; -1 = the probe where it is. (A point outside the bounds of its part widens `Structure.boundingRadius` in `fit`.)
   */
  readonly feet?: (st: Structure, visit: (probe: Probe, crushed: number) => void) => void;
  /**
   * Adds the force of the ground or the water to `out` (the force in the frame of `at.body`, the torque in VES) and what else it
   * says: contact, the largest load, a part that is crushed. It may write the module's state. What a replica may not decide (a
   * break) it leaves to the step: events and crushed parts of a predicted step are dropped.
   */
  readonly contact?: (vessel: Vessel, st: Structure, at: ModuleContact, out: ContactOut) => void;
  /** No surface is near: what a contact left in the module's state is over. */
  readonly aloft?: (st: Structure) => void;
  /** Whether the module moves by itself now: its vessel does not fall asleep. */
  readonly moving?: (st: Structure) => boolean;
  /** The vessel has come to rest in water (the server's to say). */
  readonly afloat?: (vessel: Vessel, st: Structure, ut: number, events: SimEvent[]) => void;
  /** The stages' actions its modules carry out: the kind's own, and those of another kind that they take part in. */
  readonly actions?: { readonly [A in ModuleAction as A['kind']]?: ActionHook<K, A> };

  // ---- the vessel is asked
  /** Whether the levers move a vessel that sleeps on the ground. */
  readonly wakes?: (vessel: Vessel, st: Structure, controls: ControlInputs) => boolean;
  /** What the module does that keeps its vessel from coasting on a conic. */
  readonly drives?: {
    /** What the vessel is doing then, as a pilot whose clock it holds reads it after the vessel's name. */
    readonly words: string;
    /** When it is asked: 'always'; 'free' of a hold on the ground; or 'last', when nothing else keeps the vessel from coasting. */
    readonly asked: 'always' | 'free' | 'last';
    readonly now: (vessel: Vessel) => boolean;
    /** Whether the levers `controls` would start it on a vessel that coasts. */
    readonly answers?: (vessel: Vessel, controls: ControlInputs) => boolean;
  };
  /** Whether the module can turn a vessel whose engines are off. */
  readonly turns?: (vessel: Vessel, state: StateOf<K>) => boolean;
  /** The state as the snapshot states it, changed in place on the copy; absent = as it is. */
  readonly view?: (copy: StateOf<K>, inAir: boolean) => void;
}

export type ModuleKind<K extends ModuleType> = KindHooks<K> & ([ActionOf<K>] extends [never] ? unknown : { readonly actions: { readonly [A in ActionOf<K> as A['kind']]: ActionHook<K, A> } });
