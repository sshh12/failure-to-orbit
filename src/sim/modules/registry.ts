/**
 * THE KINDS OF PART MODULE AND HOW A VESSEL IS TAKEN THROUGH THEM (./kind.ts says what a kind is and what the phases are;
 * ./index.ts lists them: import from there, so that they are all here).
 *
 * The order of registration is part of the numbers of every flight: engines before wheels before thrusters, because torques are
 * summed in it and the thrusters fill in for what comes before them. A new kind goes at the end unless it must act before another.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { PartDef, SurfaceDef, VehicleDef } from '@/core/contracts/defs';
import type { PartChannels } from '@/core/contracts/form';
import type { ChannelDecl, ModuleAction, ModuleDef, ModuleDefBase, ModuleState, ModuleType } from '@/core/contracts/modules';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { describeModuleKind } from '@/core/defs/moduleKinds';
import { quat, type Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodyState, ContactOut } from '../dynamics/contact';
import type { SupportWorld } from '../support/types';
import type { StateBuffer } from '../vessel/state';
import { OFF_IN_A_LOAD, stowedCrafts } from '../vessel/stowed';
import type { Fittings, Probe, Structure, TankRef } from '../vessel/structure';
import type { ModuleRt, PartRuntime, StepContext, Vessel } from '../vessel/types';
import { copyState, homeOf, layoutOf, NUMBERS, putValue, readCopy, writeCopy, type Layout } from './fields';
import type { ActionHook, AddedMass, Authority, Effect, Fitted, Force, ForceSink, KindSet, ModuleAir, ModuleContact, ModuleContext, ModuleKind, ModuleStep, PartFit, Phase, Stance, Wrench } from './kind';

/**
 * A kind as the drivers below hold it. Which definition, state and record go together is what the assembler and the decoder
 * make true (`createModuleState`, `createModuleRt`); from there a module's `type` finds its kind.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyKind = ModuleKind<any, any, any, any>;

const BY_TYPE = new Map<string, AnyKind>();
const IN_ORDER: AnyKind[] = [];

type SetWith<H extends keyof KindSet> = KindSet & Required<Pick<KindSet, H>>;
const sets = <H extends keyof KindSet>(hook: H): SetWith<H>[] => IN_ORDER.flatMap((k) => (k.set?.[hook] === undefined ? [] : [k.set as SetWith<H>]));

/** Who has which hook, in the registry's order; and who carries an action out. */
const listed = () => {
  const doing = new Map<string, { type: string; hook: ActionHook<unknown, unknown, unknown, ModuleAction> }[]>();
  for (const k of IN_ORDER) {
    for (const [action, hook] of Object.entries(k.actions ?? {})) {
      const list = doing.get(action) ?? [];
      list.push({ type: k.type, hook: hook as never });
      doing.set(action, list);
    }
  }
  return {
    settle: sets('settle'),
    update: sets('update'),
    authority: sets('authority'),
    actuate: sets('actuate'),
    push: sets('push'),
    acting: IN_ORDER.flatMap((k) => (k.set !== undefined && (k.set.authority !== undefined || k.set.actuate !== undefined || k.set.push !== undefined) ? [k.set] : [])),
    rested: sets('rested'),
    air: sets('air'),
    feet: sets('feet'),
    contact: sets('contact'),
    aloft: sets('aloft'),
    moving: sets('moving'),
    afloat: sets('afloat'),
    wakes: sets('wakes'),
    drives: IN_ORDER.filter((k) => k.set?.drives !== undefined),
    busy: IN_ORDER.some((k) => k.busy !== undefined),
    weighed: IN_ORDER.some((k) => k.work !== undefined),
    doing,
  };
};
let having = listed();

/** Make kinds known, in this order after those that are. */
export function registerKinds(kinds: readonly AnyKind[]): void {
  for (const k of kinds) {
    if (BY_TYPE.has(k.type)) throw new Error(`module kind "${k.type}" is registered twice`);
    BY_TYPE.set(k.type, k);
    IN_ORDER.push(k);
    if (k.describes !== undefined) describeModuleKind(k.type, k.describes);
  }
  having = listed();
}

export function kindOf(type: string): AnyKind {
  const k = BY_TYPE.get(type);
  if (k === undefined) throw new Error(`there is no module kind "${type}"`);
  return k;
}

// ------------------------------------------------------------------------------------------ the state

export const createModuleState = (def: ModuleDef): ModuleState => kindOf(def.type).create(def);

export const createModuleRt = (def: ModuleDef): ModuleRt => kindOf(def.type).createRuntime?.(def) ?? { type: 'none' };

/** What a part's definition says of its modules, worked out once. */
interface PartTables {
  readonly layouts: readonly Layout[];
  /** Its state holds no object: a shallow copy is a copy. */
  readonly flat: readonly boolean[];
  readonly ids: readonly string[];
  /** Of all its modules, one after the other, and their names; and where each module's begin. */
  readonly channels: readonly ChannelDecl[];
  readonly names: readonly string[];
  readonly firstChannel: readonly number[];
}
const TABLES = new WeakMap<PartDef, PartTables>();

function tablesOf(def: PartDef): PartTables {
  let t = TABLES.get(def);
  if (t === undefined) {
    const ids: string[] = [];
    const channels: ChannelDecl[] = [];
    const firstChannel: number[] = [];
    for (const m of def.modules) {
      const own = m.id ?? m.type;
      let id = own;
      for (let n = 2; ids.includes(id); n++) id = `${own}.${n}`;
      ids.push(id);
      const shown = kindOf(m.type).channels?.(m, def.form ?? null) ?? [];
      const had = shown.length === 1 ? channels.findIndex((c) => c.name === shown[0]!.name) : -1;
      firstChannel.push(had >= 0 ? had : channels.length);
      if (had < 0) channels.push(...shown);
    }
    const layouts = def.modules.map((m) => layoutOf(kindOf(m.type), m));
    t = { layouts, flat: layouts.map((l) => l.every((s) => s.form < NUMBERS && s.inside === null)), ids, channels, names: channels.map((c) => c.name), firstChannel };
    TABLES.set(def, t);
  }
  return t;
}

/** The fields of each module of a part. */
export const layoutsOf = (def: PartDef): readonly Layout[] => tablesOf(def).layouts;

/** The name of each module within its part: its id, else its type; the second of a name is `<name>.2`. */
export const moduleIdsOf = (def: PartDef): readonly string[] => tablesOf(def).ids;

/** Write what the modules of a part hold into a rollback copy; returns where the next number goes. */
export function writeModules(b: StateBuffer, a: Float64Array, n: number, p: PartRuntime): number {
  const layouts = layoutsOf(p.def);
  for (let m = 0; m < layouts.length; m++) n = writeCopy(b, a, n, layouts[m]!, p.modules[m]!, p.rt[m]!);
  return n;
}

export function readModules(b: StateBuffer, a: Float64Array, n: number, p: PartRuntime): number {
  const layouts = layoutsOf(p.def);
  for (let m = 0; m < layouts.length; m++) n = readCopy(b, a, n, layouts[m]!, p.modules[m]!, p.rt[m]!);
  return n;
}

/** The vessel stands at another date, `by` ticks later: so does every tick its modules keep (`FieldDef.dated`). */
export function redateModules(vessel: Vessel, by: number): void {
  for (const p of vessel.parts) {
    layoutsOf(p.def).forEach((layout, m) => {
      for (const slot of layout) {
        const at = slot.field.dated === true ? homeOf(slot, p.modules[m]!, p.rt[m]!)?.[slot.key] : 0;
        if (typeof at === 'number' && at !== 0) putValue(slot, p.modules[m]!, p.rt[m]!, at + by);
      }
    });
  }
}

/** The states of a part's modules as the snapshot states them: copies. */
export function moduleViews(p: PartRuntime, inAir: boolean): ModuleState[] {
  const { flat } = tablesOf(p.def);
  return p.modules.map((m, i) => {
    const copy = flat[i] ? { ...m } : copyState(m);
    kindOf(m.type).view?.(copy, inAir);
    return copy;
  });
}

/** What the modules of a part show of themselves, in the order of `publishModules`. */
export const channelDeclsOf = (def: PartDef): readonly ChannelDecl[] => tablesOf(def).channels;

/** Write the values of the part's channels at a tick into `out` (`channelDeclsOf`). */
export function publishModules(p: PartRuntime, out: Float64Array, tick: number): void {
  const { channels, firstChannel } = tablesOf(p.def);
  if (channels.length > 0) for (let m = 0; m < p.modules.length; m++) kindOf(p.modules[m]!.type).publish?.(p.def.modules[m], p.modules[m], out, firstChannel[m]!, tick, p.def.form ?? null);
}

const shown = new WeakMap<PartRuntime, Float64Array>();

/** A part that nobody steps here shows these of its channels as somebody else has them, in the order of `channelDeclsOf`; NaN: as its own modules do. */
export function showChannels(p: PartRuntime, values: Float64Array): void {
  shown.set(p, values);
}

/** The channels of a part as its snapshot has them, at a tick, which may lie inside one; null where there are none. Without a tick as they will be when every joint has arrived. */
export function channelsOf(p: PartRuntime, tick = Infinity): PartChannels | null {
  const { names } = tablesOf(p.def);
  if (names.length === 0) return null;
  const values = new Float64Array(names.length);
  publishModules(p, values, tick);
  shown.get(p)?.forEach((x, i) => {
    if (!Number.isNaN(x)) values[i] = x;
  });
  return { names, values };
}

/** By joint the modules that say where it stands, itself or one that it hangs from. */
const MOVERS = new WeakMap<PartDef, Map<string, readonly number[]>>();

function moversOf(def: PartDef, joint: string): readonly number[] {
  let known = MOVERS.get(def);
  if (known === undefined) MOVERS.set(def, (known = new Map()));
  let list = known.get(joint);
  if (list === undefined) {
    const joints = def.form?.joints ?? [];
    const chain = new Set<string>();
    for (let j = joints.find((x) => x.id === joint); j !== undefined; j = joints.find((x) => x.id === j!.parent)) chain.add(j.channel);
    list = def.modules.flatMap((m, i) => ((kindOf(m.type).channels?.(m, def.form ?? null) ?? []).some((c) => chain.has(c.name)) ? [i] : []));
    known.set(joint, list);
  }
  return list;
}

/** As `channelsOf`, for who looks at one joint alone: a ship has dozens of others, and is asked at every sub-step of whoever stands on her. Only its own channels and those of what it hangs from are to be read. */
export function channelsOfJoint(p: PartRuntime, joint: string, tick: number): PartChannels | null {
  const { names, firstChannel } = tablesOf(p.def);
  if (names.length === 0) return null;
  const values = new Float64Array(names.length);
  for (const m of moversOf(p.def, joint)) kindOf(p.modules[m]!.type).publish?.(p.def.modules[m], p.modules[m], values, firstChannel[m]!, tick, p.def.form ?? null);
  return { names, values };
}

// --------------------------------------------------------------------------------- the vessel put together

const fitted = (p: PartRuntime, part: number, mod: number): Fitted<unknown, unknown, unknown> => ({ p, part, mod, def: p.def.modules[mod]!, state: p.modules[mod]!, rt: p.rt[mod]! });

/** The modules of a part newly placed by a vehicle's file. */
export function placeModules(p: PartRuntime, part: number, vehicle: VehicleDef): void {
  for (let m = 0; m < p.def.modules.length; m++) kindOf(p.def.modules[m]!.type).place?.(fitted(p, part, m), vehicle);
}

export function settleModules(vessel: Vessel): void {
  for (const k of having.settle) k.settle(vessel);
}

/** Whether a module of `p` shields `target` from the air. */
export function shieldedBy(p: PartRuntime, target: PartRuntime): boolean {
  for (let m = 0; m < p.def.modules.length; m++) {
    const def = p.def.modules[m]!;
    if (kindOf(def.type).shields?.(def, p.modules[m], p, target)) return true;
  }
  return false;
}

/** The lists of a new structure, one per kind. */
export const emptyFittings = (): Fittings => Object.fromEntries(IN_ORDER.map((k) => [k.type, []])) as unknown as Fittings;

/** A module that acts by itself, in its place in a structure. */
export interface ModuleRun {
  readonly part: number;
  readonly index: number;
  readonly p: PartRuntime;
  readonly kind: AnyKind;
  readonly def: ModuleDefBase;
  readonly state: object;
  readonly fit: unknown;
  readonly tanks: (resource: string) => readonly TankRef[];
}

/** The modules of a structure that act one by one, each list in part order, then module order. */
export interface ModuleRuns {
  update: ModuleRun[];
  control: ModuleRun[];
  medium: ModuleRun[];
  contact: ModuleRun[];
  busy: ModuleRun[];
  /** Those a law can ask what they would give. */
  effect: ModuleRun[];
  feet: ModuleRun[];
  /** Those that hang when no surface is near. */
  aloft: ModuleRun[];
  /** Those a law can ask what the vessel stands on. */
  stance: ModuleRun[];
  /** Water that moves with the vessel; null = it is stepped as a body in the open. */
  added: AddedMass | null;
  /** How much of the hull is in the water, 0..1, as the step found it; 0 = there is none, or it is not afloat. */
  afloat: number;
}

export const emptyRuns = (): ModuleRuns => ({ update: [], control: [], medium: [], contact: [], busy: [], effect: [], feet: [], aloft: [], stance: [], added: null, afloat: 0 });

/** Give the modules of a part their places in a new structure; those that are off in a load have none in one. */
export function fitModules(s: Structure, p: PartRuntime, part: number, fit: PartFit, stowed: boolean): void {
  const { runs } = s;
  for (let m = 0; m < p.def.modules.length; m++) {
    const def = p.def.modules[m]!;
    const kind = kindOf(def.type);
    if (stowed && OFF_IN_A_LOAD.has(def.type)) continue;
    const derived = kind.fit?.(s, fitted(p, part, m), fit);
    const added = kind.added?.(def) ?? null;
    if (added !== null) {
      runs.added ??= { linear: { x: 0, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } };
      for (const a of ['linear', 'angular'] as const) for (const k of ['x', 'y', 'z'] as const) runs.added[a][k] += added[a][k];
    }
    if (kind.update === undefined && kind.forces === undefined && kind.busy === undefined && kind.effect === undefined && kind.feet === undefined) continue;
    const known = new Map<string, TankRef[]>();
    const tanks = (resource: string): readonly TankRef[] => {
      let list = known.get(resource);
      if (list === undefined) known.set(resource, (list = fit.tanks(resource)));
      return list;
    };
    const run: ModuleRun = { part, index: m, p, kind, def, state: p.modules[m]!, fit: derived, tanks };
    if (kind.update !== undefined) runs.update.push(run);
    if (kind.forces !== undefined) for (const phase of kind.phases ?? []) runs[phase].push(run);
    if (kind.busy !== undefined) runs.busy.push(run);
    if (kind.effect !== undefined) runs.effect.push(run);
    if (kind.feet !== undefined) runs.feet.push(run);
    if (kind.aloft !== undefined) runs.aloft.push(run);
    if (kind.stance !== undefined) runs.stance.push(run);
  }
}

// ------------------------------------------------------------------------------ the vessel stepped, kind by kind

/** The one step's figures and sums, written anew by each step. */
export const moduleStep: ModuleStep = { dt: 0, ut: 0, events: [], predict: false, altitude: 0, mach: 0, speed: 0, q: 0, hx: 0, hy: 0, hz: 0, pressure: 0, density: 0, oxygen: 0, lever: 0 };
const pushed: Wrench = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, thrust: 0 };
const acted: Wrench = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, thrust: 0 };

const clear = (w: Wrench): Wrench => {
  w.fx = w.fy = w.fz = w.tx = w.ty = w.tz = w.thrust = 0;
  return w;
};

export function updateModules(vessel: Vessel, st: Structure, step: ModuleStep): void {
  const list = having.update;
  for (let i = 0; i < list.length; i++) list[i]!.update(vessel, st, step);
}

/** What every actuator has, added into `out`. */
export function moduleAuthority(vessel: Vessel, st: Structure, out: Authority): void {
  const list = having.authority;
  for (let i = 0; i < list.length; i++) list[i]!.authority(vessel, st, out);
}

/** The force and torque of the actuators under the command; the object is the next call's too. */
export function actuateModules(vessel: Vessel, st: Structure, u: Vec3, translate: Vec3, authority: Authority, step: ModuleStep): Wrench {
  const out = clear(acted);
  const list = having.actuate;
  for (let i = 0; i < list.length; i++) list[i]!.actuate(vessel, st, u, translate, authority, step, out);
  return out;
}

/** The force and torque of what burns or drives; the object is the next call's too. */
export function pushModules(vessel: Vessel, st: Structure, step: ModuleStep): Wrench {
  const out = clear(pushed);
  const list = having.push;
  for (let i = 0; i < list.length; i++) list[i]!.push(vessel, st, step, out);
  return out;
}

/** Whether a held vessel's step may leave out authority, actuators and thrust (`KindSet.idle`); what counts time then goes on by `restModules`. */
export function modulesIdle(vessel: Vessel, st: Structure, step: ModuleStep): boolean {
  const list = having.acting;
  for (let i = 0; i < list.length; i++) if (list[i]!.idle?.(vessel, st, step) !== true) return false;
  return true;
}

export function restModules(st: Structure, dt: number, pressure: number): void {
  for (const k of having.rested) k.rested(st, dt, pressure);
}

/** Add the force of the air on the modules for the motion `air`. */
export function airModules(vessel: Vessel, st: Structure, air: ModuleAir, out: Force): void {
  const list = having.air;
  for (let i = 0; i < list.length; i++) list[i]!.air(vessel, st, air, out);
}

/** Every point the vessel stands on by a module (`feet` of a kind or of its set). */
export function moduleFeet(st: Structure, visit: (probe: Probe, crushed: number) => void): void {
  const list = having.feet;
  for (let i = 0; i < list.length; i++) list[i]!.feet(st, visit);
  const own = st.runs.feet;
  for (let i = 0; i < own.length; i++) own[i]!.kind.feet!(own[i]!.fit, visit);
}

/** Add the forces of the ground and the water on the modules at a sub-step. */
export function touchModules(vessel: Vessel, st: Structure, at: ModuleContact, out: ContactOut): void {
  const list = having.contact;
  for (let i = 0; i < list.length; i++) list[i]!.contact(vessel, st, at, out);
}

export function modulesAloft(st: Structure): void {
  for (const k of having.aloft) k.aloft(st);
}

export function modulesAfloat(vessel: Vessel, st: Structure, ut: number, events: SimEvent[]): void {
  for (const k of having.afloat) k.afloat(vessel, st, ut, events);
}

export const modulesMoving = (st: Structure): boolean => having.moving.some((k) => k.moving(st)) || runsBusy(st);

/** The kind whose modules move by themselves now, the first there is; null = none. */
export function moduleMoving(st: Structure): ModuleType | null {
  const kind = IN_ORDER.find((k) => k.set?.moving?.(st)) ?? st.runs.busy.find((r) => r.kind.busy!.now(r.def, r.state))?.kind;
  return (kind?.type as ModuleType | undefined) ?? null;
}

// -------------------------------------------------------------------------- the vessel stepped, module by module

/** Where a control channel of a part stands: what the station that moves it says. */
export type ChannelSource = (part: PartRuntime, channel: string) => number;

/** Of a vessel without stations: the levers of its helm as they were last applied; undefined = the helm has no such lever. */
export function leverOf(vessel: Vessel, channel: string): number | undefined {
  const c = vessel.appliedControls;
  switch (channel) {
    case 'throttle':
      return vessel.throttle;
    case 'pitch':
    case 'yaw':
    case 'roll':
      return c[channel];
    case 'slideX':
      return c.translate.x;
    case 'slideY':
      return c.translate.y;
    case 'slideZ':
      return c.translate.z;
    default:
      return undefined;
  }
}

/** What the modules that act one by one gave in a phase: about the centre of mass, VES; `d*`: the torque's part that is `-d w`. */
export interface RunSum extends Wrench {
  dx: number;
  dy: number;
  dz: number;
  /** The largest single force of the contact phase, N; 0 = nothing was touched. */
  touch: number;
}
const sum: RunSum = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, thrust: 0, dx: 0, dy: 0, dz: 0, touch: 0 };

let now: ModuleRun;
let source: ChannelSource | null = null;
let inPhase: Phase = 'control';

const held = (vessel: Vessel, tanks: readonly TankRef[]): number => {
  let kg = 0;
  for (let i = 0; i < tanks.length; i++) kg += vessel.parts[tanks[i]!.part]!.resources[tanks[i]!.res]!;
  return kg;
};

const context: ModuleContext = {
  vessel: null as never,
  part: null as never,
  fit: null,
  env: null as never,
  step: moduleStep,
  support: null,
  surfaces: null,
  body: null,
  qf: { x: 0, y: 0, z: 0, w: 1 },
  sub: 0,
  dt: 0,
  input(name) {
    const b = now.def.bind?.[name];
    if (b === undefined) return 0;
    return (source === null ? (leverOf(context.vessel, b.channel) ?? 0) : source(now.p, b.channel)) * (b.gain ?? 1) + (b.offset ?? 0);
  },
  amount: (resource) => held(context.vessel, now.tanks(resource)),
  predict: false,
  emit: (event) => void context.step.events.push(event),
};

const sink: ForceSink = {
  force(at, f) {
    const com = context.vessel.mp.com;
    const lx = at.x - com.x;
    const ly = at.y - com.y;
    const lz = at.z - com.z;
    sum.fx += f.x;
    sum.fy += f.y;
    sum.fz += f.z;
    sum.tx += ly * f.z - lz * f.y;
    sum.ty += lz * f.x - lx * f.z;
    sum.tz += lx * f.y - ly * f.x;
    if (inPhase === 'medium') return;
    const size = Math.sqrt(f.x * f.x + f.y * f.y + f.z * f.z);
    if (inPhase === 'control') sum.thrust += size;
    else if (size > sum.touch) sum.touch = size;
  },
  torque(t) {
    sum.tx += t.x;
    sum.ty += t.y;
    sum.tz += t.z;
  },
  damping(d) {
    sum.dx += d.x;
    sum.dy += d.y;
    sum.dz += d.z;
  },
  drain(resource, rate) {
    const { vessel, dt } = context;
    const tanks = now.tanks(resource);
    const kg = held(vessel, tanks);
    if (!(rate > 0) || !(kg > 0)) return;
    const keep = Math.max(0, 1 - (rate * dt) / kg);
    for (let i = 0; i < tanks.length; i++) {
      const res = vessel.parts[tanks[i]!.part]!.resources;
      res[tanks[i]!.res] = res[tanks[i]!.res]! * keep;
    }
  },
};

function at(run: ModuleRun, vessel: Vessel): void {
  now = run;
  context.vessel = vessel;
  context.part = run.p;
  context.fit = run.fit;
}

/** The step's own figures for the calls that follow. */
function within(env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null): void {
  source = channels;
  context.env = env;
  context.step = step;
  context.predict = step.predict;
  context.support = null;
  context.surfaces = null;
  context.body = null;
  context.qf = env.qFixedToInertial;
  context.sub = 0;
  context.dt = step.dt;
}

function each(list: readonly ModuleRun[], hook: 'update' | 'aloft', vessel: Vessel, env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null): void {
  if (list.length === 0) return;
  within(env, step, channels);
  for (let i = 0; i < list.length; i++) {
    const run = list[i]!;
    at(run, vessel);
    run.kind[hook]!(context, run.def, run.state);
  }
}

export const updateRuns = (vessel: Vessel, st: Structure, env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null): void => each(st.runs.update, 'update', vessel, env, step, channels);

/** The step had no surface near (`ModuleKind.aloft`). */
export const hangRuns = (vessel: Vessel, st: Structure, env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null): void => each(st.runs.aloft, 'aloft', vessel, env, step, channels);

const cleared = (): void => {
  clear(sum);
  sum.dx = sum.dy = sum.dz = sum.touch = 0;
};

function forcesOf(list: readonly ModuleRun[], vessel: Vessel, phase: Phase): void {
  inPhase = phase;
  for (let i = 0; i < list.length; i++) {
    const run = list[i]!;
    at(run, vessel);
    run.kind.forces!(context, run.def, run.state, phase, sink);
  }
}

/** What the single modules give through this step (phases control and medium); null = there are none. The object is the next call's too. */
export function pushRuns(vessel: Vessel, st: Structure, env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null, support: SupportWorld | null = null): RunSum | null {
  const { control, medium } = st.runs;
  if (control.length === 0 && medium.length === 0) return null;
  cleared();
  within(env, step, channels);
  context.support = support;
  forcesOf(control, vessel, 'control');
  forcesOf(medium, vessel, 'medium');
  return sum;
}

/** What the single modules give at a sub-step of a vessel near a surface (phase contact); null = there are none. The object is the next call's too. */
export function touchRuns(vessel: Vessel, st: Structure, env: VesselEnvironment, step: ModuleStep, channels: ChannelSource | null, support: SupportWorld | null, surfaces: readonly SurfaceDef[] | null, body: BodyState, qf: Quat, sub: number, h: number): RunSum | null {
  const list = st.runs.contact;
  if (list.length === 0) return null;
  cleared();
  within(env, step, channels);
  context.support = support;
  context.surfaces = surfaces;
  context.body = body;
  context.qf = qf;
  context.sub = sub;
  context.dt = h;
  forcesOf(list, vessel, 'contact');
  return sum;
}

/** Whether a single module does something that keeps its vessel awake (`ModuleKind.busy`). */
export function runsBusy(st: Structure): boolean {
  const list = st.runs.busy;
  for (let i = 0; i < list.length; i++) if (list[i]!.kind.busy!.now(list[i]!.def, list[i]!.state)) return true;
  return false;
}

/** What a full throw of a control channel gives a craft's vessel now, into `out`; false = nothing listens to it. The slowest of those that answer says how long it takes. */
export function channelEffect(vessel: Vessel, st: Structure, craft: number, channel: string, out: Effect): boolean {
  const { force, torque } = out;
  force.x = force.y = force.z = torque.x = torque.y = torque.z = 0;
  out.lag = 0;
  out.min = 0;
  let any = false;
  for (const run of st.runs.effect) {
    if (run.p.craft !== craft) continue;
    for (const [input, b] of Object.entries(run.def.bind ?? {})) {
      if (b.channel !== channel) continue;
      const one: Effect = { force: { x: 0, y: 0, z: 0 }, torque: { x: 0, y: 0, z: 0 }, lag: 0, min: 0 };
      run.kind.effect!(vessel, run.fit, run.def, run.state, input, one);
      const gain = b.gain ?? 1;
      for (const k of ['x', 'y', 'z'] as const) {
        force[k] += gain * one.force[k];
        torque[k] += gain * one.torque[k];
      }
      out.lag = Math.max(out.lag, one.lag);
      out.min = Math.max(out.min, one.min);
      any = true;
    }
  }
  return any;
}

/** What a craft's vessel stood on by the first of its modules that did, `over` in the vessel's axes; null = on nothing they know of. */
export function stanceOf(vessel: Vessel, st: Structure, craft: number): Stance | null {
  const out: Stance = { grip: 0, over: { x: 0, y: 0, z: 0 }, way: 0, tips: { side: 0, ahead: 0, astern: 0 } };
  for (const run of st.runs.stance) if (run.p.craft === craft && run.kind.stance!(vessel, run.fit, run.def, run.state, out)) return { ...out, over: quat.rotate(run.p.rot, out.over) };
  return null;
}

const builds = new WeakMap<PartDef, Readonly<Record<string, number>>>();
/** What the modules of a part say of their build to a law (`ModuleKind.handling`). */
export function buildOf(def: PartDef): Readonly<Record<string, number>> {
  let b = builds.get(def);
  if (b === undefined) builds.set(def, (b = Object.assign({}, ...def.modules.map((m) => kindOf(m.type).handling?.(m) ?? {})) as Record<string, number>));
  return b;
}

// --------------------------------------------------------------------------------------------- the stages

/** The modules of the parts `parts` (indices) that an action is carried out with, of one kind. */
const doing = (vessel: Vessel, parts: readonly number[], type: string): Fitted<unknown, unknown, unknown>[] => {
  const list: Fitted<unknown, unknown, unknown>[] = [];
  for (const i of parts) {
    const p = vessel.parts[i]!;
    for (let m = 0; m < p.def.modules.length; m++) if (p.def.modules[m]!.type === type) list.push(fitted(p, i, m));
  }
  return list;
};

/** Carry out a stage's action with the modules of the parts it names that are aboard. */
export function operateModules(vessel: Vessel, parts: readonly number[], action: ModuleAction, ctx: StepContext): void {
  for (const { type, hook } of having.doing.get(action.kind) ?? []) hook.run(vessel, doing(vessel, parts, type), action, ctx);
}

/** Whether the action would still change something of these parts. */
export const canOperate = (vessel: Vessel, parts: readonly number[], action: ModuleAction): boolean =>
  (having.doing.get(action.kind) ?? []).some(({ type, hook }) => doing(vessel, parts, type).some((m) => hook.live?.(m, action) ?? true));

// ---------------------------------------------------------------------------------------- the vessel asked

/** Whether the levers, or a module that has begun to do something, move a vessel that sleeps on the ground. */
export const leversWake = (vessel: Vessel, st: Structure, controls: ControlInputs): boolean => having.wakes.some((k) => k.wakes(vessel, st, controls)) || runsBusy(st);

/** The kind whose modules would act on a coasting vessel by these levers; null = none. */
export function leversAnswered(vessel: Vessel, controls: ControlInputs): ModuleType | null {
  for (const k of having.drives) if (k.set!.drives!.answers?.(vessel, controls)) return k.type as ModuleType;
  return null;
}

/** The kind whose modules act now, of those asked at this point (`KindSet.drives`); a busy module is asked always. Null = none. */
export function moduleActing(vessel: Vessel, asked: 'always' | 'free' | 'last'): ModuleType | null {
  for (const k of having.drives) if (k.set!.drives!.asked === asked && k.set!.drives!.now(vessel)) return k.type as ModuleType;
  if (asked === 'always' && having.busy) for (const p of vessel.parts) for (let m = 0; m < p.modules.length; m++) if (kindOf(p.modules[m]!.type).busy?.now(p.def.modules[m], p.modules[m])) return p.modules[m]!.type;
  return null;
}

/** What a vessel is doing whose modules of `kind` act (`moduleActing`, `leversAnswered`), after its name. */
export function drivingWords(kind: ModuleType): string {
  const k = kindOf(kind);
  return k.set?.drives?.words ?? k.busy!.words;
}

/** Whether the vessel can turn itself in a vacuum with the engines off. */
export function canTurnCoasting(vessel: Vessel): boolean {
  const stowed = stowedCrafts(vessel);
  for (const p of vessel.parts) if (!stowed.has(p.craft)) for (const m of p.modules) if (kindOf(m.type).turns?.(vessel, m)) return true;
  return false;
}

/** What the vessel's modules add to the cost of a step of it, in thousandths of the rules' unit of work: a whole number, so that sums do not depend on their order. */
export function moduleWork(vessel: Vessel): number {
  let thousandths = 0;
  if (!having.weighed) return thousandths;
  for (const [part, m] of weighedOf(vessel)) {
    const p = vessel.parts[part]!;
    thousandths += Math.round(1000 * kindOf(p.modules[m]!.type).work!(p.def.modules[m], p.modules[m]));
  }
  return thousandths;
}

const weighed = new WeakMap<object, readonly (readonly [part: number, mod: number])[]>();
/** The modules of a vessel that cost anything of their own. Kept by its structure: it has another as soon as a part is not where it was. */
function weighedOf({ struct, parts }: Vessel): readonly (readonly [part: number, mod: number])[] {
  const known = struct === null ? undefined : weighed.get(struct as object);
  if (known !== undefined) return known;
  const list = parts.flatMap((p, part) => p.modules.flatMap((s, m) => (kindOf(s.type).work === undefined ? [] : [[part, m] as const])));
  if (struct !== null) weighed.set(struct as object, list);
  return list;
}
