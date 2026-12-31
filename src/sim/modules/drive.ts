/**
 * A POWERED JOINT: a door, a lift, a jack, the gear of an aircraft. Where it stands is a closed form of what it was last sent to do
 * and of the tick (src/core/form/drive.ts), so whoever asks at the same instant has it at the same place, and nothing is told while it
 * moves. Sent elsewhere on its way it comes to rest first and goes on from there: what stands on it is never thrown.
 *
 * All a drive keeps are whole steps of its fields' quantum: a page that is told of it has it to the bit.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { FormDef, JointDef, PartChannels } from '@/core/contracts/form';
import type { DriveModuleDef, DriveModuleState } from '@/core/contracts/machines';
import { waitsFor } from '@/core/form/air';
import { type DriveState, driveAfter, driveRate, driveTime, haltDrive, newDriveState } from '@/core/form/drive';
import { nearestTick, TICKS_PER_SECOND } from '../clock';
import type { Structure } from '../vessel/structure';
import type { PartRuntime } from '../vessel/types';
import { fast, type KindOf, SAVED } from './kind';

/** A drive of a vessel, and which part it is of. */
export interface DriveRef {
  readonly part: number;
  readonly of: DriveOf;
  readonly state: DriveModuleState;
  /** What its craft stands by goes with it, now or soon: the craft does not come to rest meanwhile. */
  lifts: boolean;
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    drive: DriveRef;
  }
}

/** Of m, degrees or a share: what a drive is told and told of. */
const QUANTUM = 1e-3;
/** One that met somebody tries again after this many ticks. */
const TRY_AGAIN = 2 * TICKS_PER_SECOND;

/** A drive in its part's definition: its place among the modules, the joint it moves and where that rests. */
export interface DriveOf {
  readonly m: number;
  readonly def: DriveModuleDef;
  readonly hung: JointDef;
  readonly rest: number;
  /** Something its craft may stand by hangs from it: the foot of a jack, a wheel. */
  readonly bears: boolean;
}

const jointOf = (form: FormDef | null | undefined, id: string | undefined): JointDef | undefined => form?.joints.find((j) => j.id === id);

/** The joint that what sits at a mark rides on: the one it names, or its mark's. Undefined: the part itself. */
export const jointAtMark = (form: FormDef | null | undefined, m: { at: string; on?: string }): string | undefined => m.on ?? form?.marks.find((k) => k.id === m.at)?.on;

const known = new WeakMap<PartDef, readonly DriveOf[]>();

/** The drives of a part whose joints its form has. */
export function drivesOf(def: PartDef): readonly DriveOf[] {
  let list = known.get(def);
  if (list === undefined) {
    const { form } = def;
    const feet = new Set<string>();
    for (const x of def.modules) {
      const on = x.type === 'pad' ? [jointAtMark(form, x)] : x.type === 'wheels' ? x.wheels.map((w) => w.on) : [];
      // (A foot goes with every joint between it and the part.)
      for (const id of on) for (let j = jointOf(form, id); j !== undefined; j = jointOf(form, j.parent)) feet.add(j.channel);
    }
    list = def.modules.flatMap((x, m) => {
      const hung = x.type === 'drive' ? jointOf(form, x.joint) : undefined;
      return x.type === 'drive' && hung !== undefined ? [{ m, def: x, hung, rest: form!.rest[hung.channel] ?? 0, bears: feet.has(hung.channel) }] : [];
    });
    known.set(def, list);
  }
  return list;
}

export const driveState = (p: PartRuntime, d: DriveOf): DriveModuleState => p.modules[d.m] as DriveModuleState;

/** The drive of a joint of a part; null: nothing moves it. */
export const driveFor = (p: PartRuntime, joint: string): DriveOf | null => drivesOf(p.def).find((d) => d.def.joint === joint) ?? null;

/** Where the channel of a joint may stand: the ends of its curve, or its range. */
function endsOf(j: JointDef): readonly [number, number] | null {
  const { curve } = j;
  if (curve !== undefined && curve.length > 0) return [curve[0]![0], curve[curve.length - 1]![0]];
  return j.range ?? null;
}

const whole = (x: number): number => Math.round(x / QUANTUM) / Math.round(1 / QUANTUM) + 0;

function within(j: JointDef, to: number): number {
  const ends = endsOf(j);
  return whole(ends === null ? to : Math.min(Math.max(to, Math.min(...ends)), Math.max(...ends)));
}

/** The tick from which a drive goes on to `next`: the first it stands still at, or some time later if somebody was in its way. */
const turnsAt = ({ def }: DriveOf, s: DriveModuleState): number => s.since + Math.ceil(driveTime(s, def.soft) * TICKS_PER_SECOND - QUANTUM) + (s.blocked ? TRY_AGAIN : 0);

const second = { from: 0, to: 0, rate: 0 };

/** Where a drive has its joint at a tick, which may lie inside one. */
export function driveAt(d: DriveOf, s: DriveModuleState, tick: number, out: DriveState = newDriveState()): DriveState {
  if (s.rate === 0 || s.waiting) {
    out.q = s.rate === 0 ? d.rest : s.from;
    out.v = out.a = 0;
    out.done = true;
    return out;
  }
  // (What it would wait for before it goes on is looked at when it is there.)
  if (s.next !== null && d.def.waits === undefined) {
    const turn = turnsAt(d, s);
    if (tick > turn) {
      second.from = s.to;
      second.to = s.next;
      second.rate = s.rate;
      return driveAfter(second, d.def.soft, (tick - turn) / TICKS_PER_SECOND, out);
    }
  }
  return driveAfter(s, d.def.soft, (tick - s.since) / TICKS_PER_SECOND, out);
}

/** Where it was sent. */
export const aimOf = (d: DriveOf, s: DriveModuleState): number => (s.rate === 0 ? d.rest : (s.next ?? s.to));

/** Whether it moves from `tick` on. */
export function goes(d: DriveOf, s: DriveModuleState, tick: number): boolean {
  if (s.rate === 0 || s.waiting) return false;
  if (tick < s.since + driveTime(s, d.def.soft) * TICKS_PER_SECOND) return s.from !== s.to;
  if (s.next === null || d.def.waits !== undefined) return false;
  const turn = turnsAt(d, s);
  second.from = s.to;
  second.to = s.next;
  second.rate = s.rate;
  return tick >= turn && tick < turn + driveTime(second, d.def.soft) * TICKS_PER_SECOND;
}

/** It moves, or will by itself: what it does next is its vessel's step to do. */
export const underWay = (d: DriveOf, s: DriveModuleState, tick: number): boolean => s.next !== null || goes(d, s, tick);

function begin(d: DriveOf, s: DriveModuleState, from: number, to: number, tick: number): void {
  s.from = from;
  s.to = to;
  s.rate = whole(driveRate(d.def, d.hung));
  s.since = tick;
  s.next = null;
  s.blocked = false;
  s.waiting = d.def.waits !== undefined && from !== to;
}

/** From where it is at rest again after `halt`, away from where it came from: it may run on a little, never back. */
function halted(d: DriveOf, s: DriveModuleState, tick: number): number {
  const { to } = haltDrive({ from: s.from, to: s.to, rate: s.rate, at: { tick: s.since } }, d.def.soft, { tick });
  const up = s.to > s.from;
  const n = Math.round(1 / QUANTUM);
  const out = (up ? Math.ceil(to * n - QUANTUM) : Math.floor(to * n + QUANTUM)) / n + 0;
  return up ? Math.min(out, s.to) : Math.max(out, s.to);
}

/** What was due to go on has gone on. */
function turnOver(d: DriveOf, s: DriveModuleState, tick: number): void {
  if (s.next === null) return;
  const turn = turnsAt(d, s);
  if (tick >= turn) begin(d, s, s.to, s.next, turn);
}

/** Send a joint to `to` from where it is. False: it is on its way there, or there. */
export function sendDrive(d: DriveOf, s: DriveModuleState, to: number, tick: number): boolean {
  turnOver(d, s, tick);
  const end = within(d.hung, to);
  if (end === aimOf(d, s)) return false;
  if (!goes(d, s, tick)) {
    begin(d, s, whole(driveAt(d, s, tick).q), end, tick);
    return true;
  }
  if (s.next !== null) s.next = end === s.to ? null : end;
  else {
    const stop = halted(d, s, tick);
    // (Still at full speed, and the new end lies ahead: it goes there without a stop.)
    if (stop !== s.to && (s.to > s.from ? end >= stop : end <= stop)) s.to = end;
    else {
      s.to = stop;
      s.next = end;
    }
  }
  s.blocked = false;
  return true;
}

/** The same at an instant, s. */
export const sendDriveAt = (d: DriveOf, s: DriveModuleState, to: number, ut: number): boolean => sendDrive(d, s, to, nearestTick(ut));

/** How far a drive that is stopped now runs on: where it comes to rest. */
export const restsAt = (d: DriveOf, s: DriveModuleState, tick: number): number => (s.next !== null ? s.to : halted(d, s, tick));

/** Something is in its way: it stops, `dead` where it is or as it can, and tries again. */
export function hinderDrive(d: DriveOf, s: DriveModuleState, tick: number, dead: boolean): void {
  turnOver(d, s, tick);
  const aim = aimOf(d, s);
  if (dead) {
    s.from = s.to = whole(driveAt(d, s, tick).q);
    s.rate = whole(driveRate(d.def, d.hung));
    s.since = tick;
  } else if (s.next === null) s.to = halted(d, s, tick);
  s.next = aim;
  s.blocked = true;
  s.waiting = false;
}

/** The channels of the joints a part drives, at a tick; `aims`: where they are sent. */
export function drivenChannels(p: PartRuntime, tick: number, aims = false): PartChannels {
  const list = drivesOf(p.def);
  return { names: list.map((d) => d.hung.channel), values: Float64Array.from(list, (d) => (aims ? aimOf(d, driveState(p, d)) : driveAt(d, driveState(p, d), tick).q)) };
}

/** What a drive does by itself at a tick: it turns back, and begins when what it waits for is so. `outside`: the air about the craft, Pa. */
export function runDrive(p: PartRuntime, d: DriveOf, tick: number, outside: number): void {
  const s = driveState(p, d);
  turnOver(d, s, tick);
  if (!s.waiting || waitsFor(d.def, p.def.form!, drivenChannels(p, tick), outside, drivenChannels(p, tick, true)) !== null) return;
  s.waiting = false;
  s.since = tick;
}

/** The drives of a vessel do what they do by themselves, for one that is not stepped. */
export function runDrives(st: Structure, parts: readonly PartRuntime[], tick: number, outside: number): void {
  for (const { part, of } of st.fitted.drive) runDrive(parts[part]!, of, tick, outside);
}

/** Some joint of the vessel is under way at a tick, or will be. */
export function drivesGo(st: Structure, tick: number): boolean {
  const { drive: list } = st.fitted;
  for (let i = 0; i < list.length; i++) if (underWay(list[i]!.of, list[i]!.state, tick)) return true;
  return false;
}

export const drive: KindOf<'drive'> = {
  type: 'drive',
  create: () => ({ type: 'drive', from: 0, to: 0, rate: 0, since: 0, next: null, blocked: false, waiting: false }),
  fields: () => [
    fast('from', 'f64', { quantum: QUANTUM, save: true }),
    fast('to', 'f64', { quantum: QUANTUM, save: true }),
    fast('rate', 'f64', { quantum: QUANTUM, save: true }),
    fast('since', 'f64', { dated: true, save: true }),
    fast('next', 'f64', { none: true, quantum: QUANTUM, save: true }),
    fast('blocked', 'bool', SAVED),
    fast('waiting', 'bool', SAVED),
  ],
  channels(def, form) {
    const j = jointOf(form, def.joint);
    if (j === undefined) return [];
    const [min, max] = endsOf(j) ?? [-180, 180];
    return [{ name: j.channel, min, max }];
  },
  publish(def, state, out, at, tick, form) {
    const j = jointOf(form, def.joint);
    if (j !== undefined) out[at] = driveAt({ m: -1, def, hung: j, rest: form!.rest[j.channel] ?? 0, bears: false }, state, tick).q;
  },
  fit(s, { p, part, mod, state }) {
    const of = drivesOf(p.def).find((d) => d.m === mod);
    if (of === undefined) return null;
    const ref: DriveRef = { part, of, state, lifts: false };
    s.fitted.drive.push(ref);
    return ref;
  },
  update(c, def, state) {
    const ref = c.fit as DriveRef | null;
    if (ref === null) return;
    const d = ref.of;
    const tick = nearestTick(c.step.ut);
    if (def.bind?.['to'] !== undefined) sendDrive(d, state, c.input('to'), tick);
    if (state.next !== null || state.waiting) runDrive(c.part, d, tick, c.step.pressure);
    ref.lifts = d.bears && underWay(d, state, tick);
  },
  set: {
    moving: (st) => st.fitted.drive.some((d) => d.lifts),
  },
};
