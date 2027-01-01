/**
 * WHAT A KIND OF PART MODULE IS TO THE SIMULATION: one object of this shape per kind, in a file of its own, listed in ./index.ts.
 * Everything but its state is optional: a kind has the hooks of what it does.
 *
 * TWO WAYS TO ACT, and a kind may use both:
 *   one by one   `update`, `forces`, `busy`: a call per module, with its own state and a context. The way of anything that
 *                minds only itself: a wheel set, a jet, a drive, a hook.
 *   as a set     `set`: a call per vessel with all modules of the kind. The way of actuators that share one command among them
 *                (gimbals, reaction wheels, thrusters), and of what is asked of the vessel as a whole.
 *
 * A STEP (`stepVessel`) goes through the phases; sets in the registry's order, then single modules by part and module:
 *   control    `set.update`, `update`   what moves by itself (a leg's swing, a drive's run)
 *              `set.authority`          the torque each actuator has now; then the SAS turns levers and attitude into a torque command
 *              `set.actuate`            the command shared out: gimbal targets, wheel torques, thruster levels
 *              `forces` 'control'       what an order makes a module push with
 *   medium     `set.push`, `forces` 'medium'   one force and torque, held over the step
 *              `set.air`                the force of the air, for each motion the integration tries (four to six times a step)
 *   contact    `set.contact`, `forces` 'contact'   ground, decks and water, at each sub-step of a vessel near them
 * The order within a phase is part of the numbers (forces are summed in it).
 *
 * STATE IS WHAT `fields` NAMES. The island's bytes, the rollback copy, the wire and the stored documents all go by that table; a
 * member of the state that no field names is refused when the first such module is made. What a kind works out of its
 * definition and its place in the vessel is no state: `fit` returns it, or keeps it in the structure's list of the kind
 * (`Structure.fitted`, its record declared in the kind's file: `ModuleRefs`).
 *
 * This file and the kinds' own import nothing at run time that imports the registry.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { SurfaceDef, VehicleDef } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import type { ActionOf, ChannelDecl, FieldDef, ModuleAction, ModuleDefBase, ModuleKinds, ModuleType } from '@/core/contracts/modules';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { ModuleDescription } from '@/core/defs/moduleKinds';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodyState, ContactOut } from '../dynamics/contact';
import type { SupportWorld } from '../support/types';
import type { Probe, Structure, TankRef, ThermalRef } from '../vessel/structure';
import type { ModuleRuntimes, PartRuntime, StepContext, Vessel } from '../vessel/types';

export type DefOf<K extends ModuleType> = ModuleKinds[K]['def'];
export type StateOf<K extends ModuleType> = ModuleKinds[K]['state'];
/** The run-time record of a kind that has one (`ModuleRuntimes`), else the empty one. */
export type RuntimeOf<K extends ModuleType> = K extends keyof ModuleRuntimes ? ModuleRuntimes[K] : NoRecord;
export type NoRecord = { type: 'none' };

/** A module where it is: part `part` of the vessel, module `mod` of the part. */
export interface Fitted<D, S, R = NoRecord> {
  readonly p: PartRuntime;
  readonly part: number;
  readonly mod: number;
  readonly def: D;
  readonly state: S;
  readonly rt: R;
}
export type FittedOf<K extends ModuleType> = Fitted<DefOf<K>, StateOf<K>, RuntimeOf<K>>;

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
  /** Ambient pressure, Pa, density, kg/m^3, and what of the pressure is oxygen's. */
  pressure: number;
  density: number;
  oxygen: number;
  /** The throttle, 0..1. */
  lever: number;
}

/** The torque the actuators have about the centre of mass now, N m per VES axis. */
export interface Authority {
  /** Of the actuators that always answer (gimbals, wheels), summed. */
  main: [number, number, number];
  /** Of the engines with their gimbals in the middle: what they push the craft round by when nobody asks for anything. */
  push: [number, number, number];
  /** Seconds the slowest of them takes to swing from the middle to its stop: a craft it turns answers that much later. */
  swing: number;
  /** Of those that join an axis only where the others are weak (thrusters). */
  reserve: [number, number, number];
  /** The least command that moves any of those: they answer a weaker one with nothing. */
  least: [number, number, number];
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
export interface ActionHook<D, S, R, A> {
  /** Do it with `at`, the modules of the kind on the parts the action names, in its order. */
  readonly run: (vessel: Vessel, at: readonly Fitted<D, S, R>[], action: A, ctx: StepContext) => void;
  /** Whether it would still change something of the module; absent = it always may. A stage with nothing left to do is passed over. */
  readonly live?: (at: Fitted<D, S, R>, action: A) => boolean;
}

/** `control` and `medium`: once a step, held constant through it. `contact`: at each sub-step of a vessel near a surface. */
export type Phase = 'control' | 'medium' | 'contact';

/** What a module is handed in a step. One object, written anew for each call. */
export interface ModuleContext<F = unknown> {
  vessel: Vessel;
  part: PartRuntime;
  /** What the kind's `fit` returned for this module. */
  fit: F;
  env: VesselEnvironment;
  /** The step's own figures: the air at its start, the throttle. */
  step: ModuleStep;
  /** What wheels, feet, hooks and hulls ask for a surface or a device. Null where nothing is near that could be touched, and in `update`. */
  support: SupportWorld | null;
  /** The surfaces by the number `support` gives them; null with it. */
  surfaces: readonly SurfaceDef[] | null;
  /** In the contact phase the vessel's state in the sub-step, and the turn from the body-fixed frame to the inertial one then. */
  body: BodyState | null;
  qf: Quat;
  /** Sub-step 0..3, and how long the forces asked for act, s. */
  sub: number;
  dt: number;
  /** The input `name` of the module: what its channel (`ModuleDefBase.bind`) stands at, times gain, plus offset. 0 when it is bound to nothing. */
  input(name: string): number;
  /** kg of a resource in the tanks it draws from (`ForceSink.drain`). */
  amount(resource: string): number;
  /** A replica: nothing breaks, nothing is lost for good. */
  predict: boolean;
  emit(event: SimEvent): void;
}

/** Forces are laid down in vessel axes at a point of the vessel; the integrator adds them up. */
export interface ForceSink {
  /** In the contact phase a force is a touch: the vessel stands on something, and rests when it is still. */
  force(at: Vec3, f: Vec3): void;
  torque(t: Vec3): void;
  /**
   * The part of a torque that is `-d w`, N m s about the vessel's axes. It is taken implicitly, so a light craft in fast air is
   * slowed and never thrown about by it, however large it is.
   */
  damping(d: Vec3): void;
  /** kg/s out of the tanks of the part's flow group, each by what it holds. A tank is never overdrawn. */
  drain(resource: string, rate: number): void;
}

/** Mass of the water or air that moves with a body, kg and kg m^2 along the vessel's axes. */
export interface AddedMass {
  linear: Vec3;
  angular: Vec3;
}

/** What one full throw of an input gives now: force and torque about the centre of mass in vessel axes, the seconds it takes to come, and the least of it that can be given (0..1). */
export interface Effect {
  force: Vec3;
  torque: Vec3;
  lag: number;
  min: number;
}

/** How far the weight a vessel feels may lean until it goes over what it stands on, as tangents of the angle. */
export interface Tips {
  side: number;
  ahead: number;
  astern: number;
}

/** What a module's vessel stands on by it. */
export interface Stance {
  /** The share of a load that holds sideways there. */
  grip: number;
  /** How its part goes over the surface, level with the vessel's centre of mass, in the axes of the part, m/s. */
  over: Vec3;
  /** Which way it goes when nobody steers, rad to starboard of the nose; and `Tips` to either side of that way, along it and against it. */
  way: number;
  tips: Tips;
}

/** All modules of a kind on a vessel at once. */
export interface KindSet {
  /** The stored state that follows from the part set, made true after every change of it (`settleStored`). */
  readonly settle?: (vessel: Vessel) => void;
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
  /** The step that was left out: what counts the time in the modules' state and states the air. `dt` 0: the vessel is only put there. */
  readonly rested?: (st: Structure, dt: number, pressure: number) => void;
  /** Adds the force of the air to `out`. Asked for motions that are only tried: nothing of the vessel is written here. */
  readonly air?: (vessel: Vessel, st: Structure, air: ModuleAir, out: Force) => void;
  /**
   * The points by which the modules stand on the ground as they are now, probes of `Structure.feet`: a vessel takes sub-steps
   * when one comes near a surface, is placed on the lowest, and measures its clearance from it. `crushed` >= 0: a leg's pad moved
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
  /** Whether a module moves by itself now: its vessel does not fall asleep. */
  readonly moving?: (st: Structure) => boolean;
  /** The vessel has come to rest in water (the server's to say). */
  readonly afloat?: (vessel: Vessel, st: Structure, ut: number, events: SimEvent[]) => void;
  /** Whether the levers move a vessel that sleeps on the ground. */
  readonly wakes?: (vessel: Vessel, st: Structure, controls: ControlInputs) => boolean;
  /** What the modules do that keeps their vessel from coasting on a conic. */
  readonly drives?: {
    /** What the vessel is doing then, as a pilot whose clock it holds reads it after the vessel's name. */
    readonly words: string;
    /** When it is asked: 'always'; 'free' of a hold on the ground; or 'last', when nothing else keeps the vessel from coasting. */
    readonly asked: 'always' | 'free' | 'last';
    readonly now: (vessel: Vessel) => boolean;
    /** Whether the levers `controls` would start it on a vessel that coasts. */
    readonly answers?: (vessel: Vessel, controls: ControlInputs) => boolean;
  };
}

/** What a module has hold of: the module with number `module` of the part with the key `part`. */
export interface Grip {
  part: string;
  module: number;
}

/** A kind by what its definition `D`, its state `S`, what `fit` returns `F` and its run-time record `R` are. */
export interface ModuleKind<D extends ModuleDefBase, S extends { type: string }, F = unknown, R = NoRecord> {
  readonly type: string;
  /**
   * What a part's file must state of it, for a kind the table of src/core/defs/moduleKinds.ts does not have. (The kinds of the
   * game stand in that table: definitions are also read where no simulation is loaded.)
   */
  readonly describes?: ModuleDescription<D>;

  // ---- its state
  /** The state a new module has. All of it is told to whoever looks at the vessel. */
  readonly create: (def: D) => S;
  /** What of it changes and is the simulation's own. Absent: nothing. */
  readonly createRuntime?: (def: D) => R;
  /** Every member of the state and of the record, and where each goes. */
  readonly fields: (def: D) => readonly FieldDef[];
  /**
   * What it shows of itself to form, look, sound and the near tier; `publish` writes the values from `at` on, in this order, as they are
   * at a tick (Infinity: when what is under way has come to its end). Two kinds may move one joint: of a kind with one channel that
   * another has named already, the value is the one that counts.
   */
  readonly channels?: (def: D, form: FormDef | null) => readonly ChannelDecl[];
  readonly publish?: (def: D, state: S, out: Float64Array, at: number, tick: number, form: FormDef | null) => void;
  /** The state as the snapshot states it, changed in place on the copy; absent = as it is. */
  readonly view?: (copy: S, inAir: boolean) => void;

  // ---- the vessel is put together
  /** The module of a part newly placed by a vehicle's file, its tanks filled. */
  readonly place?: (at: Fitted<D, S, R>, vehicle: VehicleDef) => void;
  /** Whether the module, which is of the part `own`, shields `target`, another part of its vessel, from the air. */
  readonly shields?: (def: D, state: S, own: PartRuntime, target: PartRuntime) => boolean;
  /** Take the module's place in a new structure: its record in the kind's list, its probes, what it says of its part. What it returns is the context's `fit`. */
  readonly fit?: (s: Structure, at: Fitted<D, S, R>, part: PartFit) => F | void;

  // ---- the vessel is stepped, module by module
  /** Lags, state machines, drives. Also on a vessel held on the ground. */
  readonly update?: (c: ModuleContext<F>, def: D, state: S) => void;
  /** The phases `forces` is asked in. */
  readonly phases?: readonly Phase[];
  readonly forces?: (c: ModuleContext<F>, def: D, state: S, phase: Phase, out: ForceSink) => void;
  /** The points of `fit` the module stands on, whatever it asks of them itself: see `KindSet.feet`. */
  readonly feet?: (fit: F, visit: (probe: Probe, crushed: number) => void) => void;
  /** The step had no surface near: what is left to do of the contact phase, for all of it at once. */
  readonly aloft?: (c: ModuleContext<F>, def: D, state: S) => void;
  /** For the laws: what the vessel stood on by this module at the end of its last step; false = on nothing that it knows of. */
  readonly stance?: (vessel: Vessel, fit: F, def: D, state: S, out: Stance) => boolean;
  /** For the laws: numbers of its build, by name (`AssistView.handling`). */
  readonly handling?: (def: D) => Readonly<Record<string, number>>;
  /**
   * For the laws that fly the vessel: adds to `out` what a full throw of the module's input `input` would give. Asked between
   * steps, so it goes by the vessel as the last step left it (`vessel.aero`).
   */
  readonly effect?: (vessel: Vessel, fit: F, def: D, state: S, input: string, out: Effect) => void;
  /** What keeps its vessel from coasting and from sleeping while `now` holds; `words`: what the vessel is doing then, after its name. */
  readonly busy?: { readonly words: string; readonly now: (def: D, state: S) => boolean };
  /** Such a vessel is stepped by Kirchhoff's equations. Null = none for this one. */
  readonly added?: (def: D) => AddedMass | null;
  /**
   * What a step of one module costs beside that of its vessel, in the rules' unit of work (`contact.workPerStep`). Absent = it is
   * in the rules' weight of a vessel's step already.
   */
  readonly work?: (def: D, state: S) => number;

  // ---- others take hold of it, or it of others (../support/devices.ts)
  /** The two marks of its part between which others find it. */
  readonly device?: (def: D) => readonly [from: string, to: string];
  /** What it has hold of, so that nobody else takes that; null = nothing. `lose`: somebody else had it first. */
  readonly grip?: { readonly on: (state: S) => Grip | null; readonly lose: (state: S) => void };

  // ---- the vessel is stepped, all modules of the kind at once
  readonly set?: KindSet;

  // ---- the vessel is asked
  /** The stages' actions its modules carry out: the kind's own, and those of another kind that they take part in. */
  readonly actions?: { readonly [A in ModuleAction as A['kind']]?: ActionHook<D, S, R, A> };
  /** Whether the module can turn a vessel whose engines are off. */
  readonly turns?: (vessel: Vessel, state: S) => boolean;
}

/** A kind of `ModuleKinds`: one that has actions of its own carries out every one of them. */
export type KindOf<K extends ModuleType, F = unknown> = ModuleKind<DefOf<K>, StateOf<K>, F, RuntimeOf<K>> & { readonly type: K } & ([ActionOf<K>] extends [never]
    ? unknown
    : { readonly actions: { readonly [A in ActionOf<K> as A['kind']]: ActionHook<DefOf<K>, StateOf<K>, RuntimeOf<K>, A> } });

// ------------------------------------------------------------------------------------------ writing a table of fields

type More = Partial<Omit<FieldDef, 'name' | 'as' | 'wire'>>;
const going =
  (wire: FieldDef['wire']) =>
  (name: string, as: FieldDef['as'], more?: More): FieldDef => ({ name, as, wire, save: false, ...more });

/** A field that others are told in deltas, in the slow round, or never. */
export const fast = going('fast');
export const slow = going('slow');
export const inner = going('never');
/** It is in the document of a parked craft. */
export const SAVED: More = { save: true };
