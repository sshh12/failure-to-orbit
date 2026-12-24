/**
 * THE KINDS OF PART MODULE, IN THE ORDER A STEP CALLS THEM (./kind.ts says what a kind is and what the phases are). A new
 * kind is a file beside this one and its line in `MODULE_KINDS`.
 *
 * The order is part of the numbers of every flight: engines before wheels before thrusters, because torques are summed in it
 * and the thrusters fill in for what comes before them. A new kind goes at the end unless it must act before another.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { VehicleDef } from '@/core/contracts/defs';
import type { ModuleAction, ModuleDef, ModuleState, ModuleType } from '@/core/contracts/modules';
import type { SimEvent } from '@/core/contracts/sim';
import type { Vec3 } from '@/core/math/vec3';
import type { ContactOut } from '../../dynamics/contact';
import type { StateBuffer } from '../state';
import type { Fittings, Probe, Structure } from '../structure';
import type { ModuleRt, PartRuntime, StepContext, Vessel } from '../types';
import { air } from './air';
import { airEngine } from './airEngine';
import { antenna } from './antenna';
import { battery } from './battery';
import { catapult } from './catapult';
import { command } from './command';
import { decoupler } from './decoupler';
import { disc } from './disc';
import { dockingPort } from './dockingPort';
import { drive } from './drive';
import { engine } from './engine';
import { fairing } from './fairing';
import { fender } from './fender';
import { generator } from './generator';
import { heatShield } from './heatShield';
import { hook } from './hook';
import { hull } from './hull';
import type { ActionHook, Authority, Fitted, Force, KindHooks, ModuleAir, ModuleContact, ModuleKind, ModuleStep, PartFit, Wrench } from './kind';
import { latch } from './latch';
import { launchBar } from './launchBar';
import { launchClamp } from './launchClamp';
import { legs } from './legs';
import { les } from './les';
import { light } from './light';
import { line } from './line';
import { load } from './load';
import { parachute } from './parachute';
import { rcs } from './rcs';
import { reactionWheel } from './reactionWheel';
import { rudder } from './rudder';
import { screw } from './screw';
import { stand } from './stand';
import { surface } from './surface';
import { valve } from './valve';
import { wheels } from './wheels';
import { wire } from './wire';

/** The kinds by the `type` of their modules, IN THE STEP'S ORDER. The compiler holds the list against the contract's (`ModuleKinds`). */
const MODULE_KINDS: { readonly [K in ModuleType]: ModuleKind<K> } = {
  command,
  engine,
  reactionWheel,
  rcs,
  decoupler,
  fairing,
  launchClamp,
  les,
  legs,
  parachute,
  heatShield,
  light,
  antenna,
  dockingPort,
  wheels,
  surface,
  airEngine,
  disc,
  hull,
  screw,
  rudder,
  fender,
  line,
  hook,
  wire,
  catapult,
  launchBar,
  drive,
  latch,
  stand,
  battery,
  generator,
  load,
  air,
  valve,
};

/**
 * A kind as the drivers below hold it. Which definition, state and record go together is what the assembler and the decoder
 * make true (`createModuleState`, `createModuleRt`); from there a module's `type` finds its kind.
 */
type AnyKind = KindHooks<never>;

const BY_TYPE = MODULE_KINDS as unknown as Readonly<Record<ModuleType, AnyKind>>;
const IN_ORDER: readonly AnyKind[] = Object.values(BY_TYPE);

const having = <H extends keyof AnyKind>(hook: H): readonly (AnyKind & Required<Pick<AnyKind, H>>)[] => IN_ORDER.filter((k) => k[hook] !== undefined) as never;

const SETTLED = having('settle');
const UPDATED = having('update');
const ACTUATORS = having('authority');
const ACTUATED = having('actuate');
const PUSHING = having('push');
const ACTING = IN_ORDER.filter((k) => k.authority !== undefined || k.actuate !== undefined || k.push !== undefined);
const RESTED = having('rested');
const IN_AIR = having('air');
const STANDING = having('feet');
const TOUCHING = having('contact');
const LEAVING = having('aloft');
const MOVING = having('moving');
const FLOATING = having('afloat');
const WAKING = having('wakes');
const DRIVING = having('drives');

/** Who carries an action out, in the registry's order. */
const DOING = new Map<string, { type: ModuleType; hook: ActionHook<never, never> }[]>();
for (const k of having('actions')) {
  for (const [action, hook] of Object.entries(k.actions as Record<string, ActionHook<never, never>>)) {
    const list = DOING.get(action) ?? [];
    list.push({ type: k.kind, hook });
    DOING.set(action, list);
  }
}

// ------------------------------------------------------------------------------------------ the state

export const createModuleState = (def: ModuleDef): ModuleState => BY_TYPE[def.type].create(def as never);

export const createModuleRt = (def: ModuleDef): ModuleRt => BY_TYPE[def.type].createRuntime?.(def as never) ?? { type: 'none' };

export const cloneModuleState = (m: ModuleState): ModuleState => BY_TYPE[m.type].copy(m as never);

/** Write what a module's state and run-time record hold into a rollback copy (`ModuleKind.write`); returns where the next number goes. */
export const writeModuleState = (b: StateBuffer, a: Float64Array, n: number, m: ModuleState, rt: ModuleRt): number => BY_TYPE[m.type].write(b, a, n, m as never, rt as never);

export const readModuleState = (b: StateBuffer, a: Float64Array, n: number, m: ModuleState, rt: ModuleRt): number => BY_TYPE[m.type].read(b, a, n, m as never, rt as never);

/** The state of a module as the snapshot states it: a copy. */
export function moduleView(m: ModuleState, inAir: boolean): ModuleState {
  const copy = cloneModuleState(m);
  BY_TYPE[m.type].view?.(copy as never, inAir);
  return copy;
}

// --------------------------------------------------------------------------------- the vessel put together

const fitted = (p: PartRuntime, part: number, mod: number): Fitted<never> => ({ p, part, mod, def: p.def.modules[mod]!, state: p.modules[mod]!, rt: p.rt[mod]! }) as never;

/** The modules of a part newly placed by a vehicle's file. */
export function placeModules(p: PartRuntime, part: number, vehicle: VehicleDef): void {
  for (let m = 0; m < p.def.modules.length; m++) BY_TYPE[p.def.modules[m]!.type].place?.(fitted(p, part, m), vehicle);
}

export function settleModules(vessel: Vessel): void {
  for (const k of SETTLED) k.settle(vessel);
}

/** Whether a module of `p` shields `target` from the air. */
export function shieldedBy(p: PartRuntime, target: PartRuntime): boolean {
  for (let m = 0; m < p.def.modules.length; m++) {
    const def = p.def.modules[m]!;
    if (BY_TYPE[def.type].shields?.(def as never, p.modules[m] as never, target)) return true;
  }
  return false;
}

/** The lists of a new structure, one per kind. */
export const emptyFittings = (): Fittings => Object.fromEntries(IN_ORDER.map((k) => [k.kind, []])) as unknown as Fittings;

/** Give the modules of a part their places in a new structure. */
export function fitModules(s: Structure, p: PartRuntime, part: number, fit: PartFit): void {
  for (let m = 0; m < p.def.modules.length; m++) {
    BY_TYPE[p.def.modules[m]!.type].fit?.(s, fitted(p, part, m), fit);
  }
}

// --------------------------------------------------------------------------------------- the vessel stepped

/** The one step's figures and sums, written anew by each step. */
export const moduleStep: ModuleStep = { dt: 0, ut: 0, events: [], predict: false, altitude: 0, mach: 0, speed: 0, q: 0, hx: 0, hy: 0, hz: 0, pressure: 0, lever: 0 };
const pushed: Wrench = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, thrust: 0 };
const acted: Wrench = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, thrust: 0 };

const clear = (w: Wrench): Wrench => {
  w.fx = w.fy = w.fz = w.tx = w.ty = w.tz = w.thrust = 0;
  return w;
};

export function updateModules(vessel: Vessel, st: Structure, step: ModuleStep): void {
  for (let i = 0; i < UPDATED.length; i++) UPDATED[i]!.update(vessel, st, step);
}

/** What every actuator has, added into `out`. */
export function moduleAuthority(vessel: Vessel, st: Structure, out: Authority): void {
  for (let i = 0; i < ACTUATORS.length; i++) ACTUATORS[i]!.authority(vessel, st, out);
}

/** The force and torque of the actuators under the command; the object is the next call's too. */
export function actuateModules(vessel: Vessel, st: Structure, u: Vec3, translate: Vec3, authority: Authority, step: ModuleStep): Wrench {
  const out = clear(acted);
  for (let i = 0; i < ACTUATED.length; i++) ACTUATED[i]!.actuate(vessel, st, u, translate, authority, step, out);
  return out;
}

/** The force and torque of what burns or drives; the object is the next call's too. */
export function pushModules(vessel: Vessel, st: Structure, step: ModuleStep): Wrench {
  const out = clear(pushed);
  for (let i = 0; i < PUSHING.length; i++) PUSHING[i]!.push(vessel, st, step, out);
  return out;
}

/** Whether a held vessel's step may leave out authority, actuators and thrust (`KindHooks.idle`); what counts time then goes on by `restModules`. */
export function modulesIdle(vessel: Vessel, st: Structure, step: ModuleStep): boolean {
  for (let i = 0; i < ACTING.length; i++) if (ACTING[i]!.idle?.(vessel, st, step) !== true) return false;
  return true;
}

export function restModules(st: Structure, dt: number): void {
  for (let i = 0; i < RESTED.length; i++) RESTED[i]!.rested(st, dt);
}

/** Add the force of the air on the modules for the motion `air`. */
export function airModules(vessel: Vessel, st: Structure, air: ModuleAir, out: Force): void {
  for (let i = 0; i < IN_AIR.length; i++) IN_AIR[i]!.air(vessel, st, air, out);
}

/** Every point the vessel stands on by a module (`KindHooks.feet`). */
export function moduleFeet(st: Structure, visit: (probe: Probe, crushed: number) => void): void {
  for (let i = 0; i < STANDING.length; i++) STANDING[i]!.feet(st, visit);
}

/** Add the forces of the ground and the water on the modules at a sub-step. */
export function touchModules(vessel: Vessel, st: Structure, at: ModuleContact, out: ContactOut): void {
  for (let i = 0; i < TOUCHING.length; i++) TOUCHING[i]!.contact(vessel, st, at, out);
}

export function modulesAloft(st: Structure): void {
  for (let i = 0; i < LEAVING.length; i++) LEAVING[i]!.aloft(st);
}

export function modulesAfloat(vessel: Vessel, st: Structure, ut: number, events: SimEvent[]): void {
  for (const k of FLOATING) k.afloat(vessel, st, ut, events);
}

export const modulesMoving = (st: Structure): boolean => MOVING.some((k) => k.moving(st));

// --------------------------------------------------------------------------------------------- the stages

/** The modules of the parts `parts` (indices) that an action is carried out with, per kind. */
const doing = (vessel: Vessel, parts: readonly number[], type: ModuleType): Fitted<never>[] => {
  const at: Fitted<never>[] = [];
  for (const i of parts) {
    const p = vessel.parts[i]!;
    for (let m = 0; m < p.def.modules.length; m++) if (p.def.modules[m]!.type === type) at.push(fitted(p, i, m));
  }
  return at;
};

/** Carry out a stage's action with the modules of the parts it names that are aboard. */
export function operateModules(vessel: Vessel, parts: readonly number[], action: ModuleAction, ctx: StepContext): void {
  for (const { type, hook } of DOING.get(action.kind) ?? []) hook.run(vessel, doing(vessel, parts, type), action as never, ctx);
}

/** Whether the action would still change something of these parts. */
export const canOperate = (vessel: Vessel, parts: readonly number[], action: ModuleAction): boolean =>
  (DOING.get(action.kind) ?? []).some(({ type, hook }) => doing(vessel, parts, type).some((at) => hook.live?.(at, action as never) ?? true));

// ---------------------------------------------------------------------------------------- the vessel asked

/** Whether the levers move a vessel that sleeps on the ground. */
export const leversWake = (vessel: Vessel, st: Structure, controls: ControlInputs): boolean => WAKING.some((k) => k.wakes(vessel, st, controls));

/** The kind whose modules would act on a coasting vessel by these levers; null = none. */
export function leversAnswered(vessel: Vessel, controls: ControlInputs): ModuleType | null {
  for (const k of DRIVING) if (k.drives.answers?.(vessel, controls)) return k.kind;
  return null;
}

/** The kind whose modules act now, of those asked at this point (`KindHooks.drives`); null = none. */
export function moduleActing(vessel: Vessel, asked: 'always' | 'free' | 'last'): ModuleType | null {
  for (const k of DRIVING) if (k.drives.asked === asked && k.drives.now(vessel)) return k.kind;
  return null;
}

/** What a vessel is doing whose modules of `kind` act (`moduleActing`, `leversAnswered`), after its name. */
export const drivingWords = (kind: ModuleType): string => BY_TYPE[kind].drives!.words;

/** Whether the vessel can turn itself in a vacuum with the engines off. */
export function canTurnCoasting(vessel: Vessel): boolean {
  for (const p of vessel.parts) for (const m of p.modules) if (BY_TYPE[m.type].turns?.(vessel, m as never)) return true;
  return false;
}

const WEIGHED = IN_ORDER.some((k) => k.work > 0);

/** What the vessel's modules add to the cost of a step of it, in thousandths of the rules' unit of work. */
export function moduleWork(vessel: Vessel): number {
  let sum = 0;
  if (WEIGHED) for (const p of vessel.parts) for (const m of p.modules) sum += BY_TYPE[m.type].work;
  return sum;
}
