/**
 * WHAT A KIND OF PART MODULE IS TO THE SIMULATION: one object of this shape per kind, in a file of its own, listed in
 * ./registry.ts. Everything but its state and its weight is optional: a kind has the hooks of what it does.
 *
 * A STEP (`stepVessel`) calls the kinds IN THE REGISTRY'S ORDER within each phase:
 *   1 `update`      what moves by itself (a leg's swing, a canopy's filling)
 *   2 `authority`   the torque each actuator has now; then the SAS turns levers and attitude into a torque command
 *   3 `actuate`     the command shared out: gimbal targets, wheel torques, thruster levels
 *   4 `push`        what burns or drives, as a force and a torque about the centre of mass, held over the step
 * The order within a phase is part of the numbers (forces are summed in it).
 *
 * This file and the kinds' own import nothing that imports the registry.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { VehicleDef } from '@/core/contracts/defs';
import type { ModuleKinds, ModuleType } from '@/core/contracts/modules';
import type { SimEvent } from '@/core/contracts/sim';
import type { Vec3 } from '@/core/math/vec3';
import type { StateBuffer } from '../state';
import type { Structure, TankRef, ThermalRef } from '../structure';
import type { ModuleRuntimes, PartRuntime, Vessel } from '../types';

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

/** Force (VES, N), torque about the centre of mass (N m) and the magnitude sum of the thrusts (N). */
export interface Wrench {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
  thrust: number;
}

/** Why a vessel must be integrated (`integrationCause`). */
export type ModuleCause = 'engine' | 'thrusters' | 'chute';

export interface ModuleKind<K extends ModuleType = ModuleType> {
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
  /** Take the module's place in a new structure: its lists, its probes, what it says of its part. */
  readonly fit?: (s: Structure, at: Fitted<K>, part: PartFit) => void;

  // ---- the vessel is stepped
  readonly update?: (vessel: Vessel, st: Structure, step: ModuleStep) => void;
  readonly authority?: (vessel: Vessel, st: Structure, out: Authority) => void;
  /** `u`: the torque command per VES axis, -1..1; `translate`: the translation command. Adds what acts by it to `out`. */
  readonly actuate?: (vessel: Vessel, st: Structure, u: Vec3, translate: Vec3, authority: Authority, step: ModuleStep, out: Wrench) => void;
  readonly push?: (vessel: Vessel, st: Structure, step: ModuleStep, out: Wrench) => void;

  // ---- the vessel is asked
  /** Whether the levers move a vessel that sleeps on the ground. */
  readonly wakes?: (vessel: Vessel, st: Structure, controls: ControlInputs) => boolean;
  /** What the levers `controls` would make the module do to a vessel that coasts now; null = nothing. */
  readonly answers?: (vessel: Vessel, controls: ControlInputs) => ModuleCause | null;
  /**
   * Whether the module acts now, so that the vessel may not coast on a conic. `asked`: 'always'; 'free' of a hold on the
   * ground; or 'last', when nothing else keeps the vessel from it.
   */
  readonly acts?: { readonly cause: ModuleCause; readonly asked: 'always' | 'free' | 'last'; readonly now: (vessel: Vessel) => boolean };
  /** Whether the module can turn a vessel whose engines are off. */
  readonly turns?: (vessel: Vessel, state: StateOf<K>) => boolean;
  /** The state as the snapshot states it, changed in place on the copy; absent = as it is. */
  readonly view?: (copy: StateOf<K>, inAir: boolean) => void;
}
