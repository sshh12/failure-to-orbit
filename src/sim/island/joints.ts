/** WHERE THE JOINTS OF A PART STAND: as its modules say, and those with a drive by the drive's own law, at any tick. */
import type { PartChannels } from '@/core/contracts/form';
import type { Motion, Pose } from '@/core/contracts/frames';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { JointDrive } from '@/core/contracts/settlement';
import { waitsFor } from '@/core/form/air';
import { drivePose } from '@/core/form/drive';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { turnRate } from '../frames/ref';
import { channelsOf, channelsOfJoint } from '../modules';
import { aimOf, driveAt, drivenChannels, driveFor, type DriveOf, drivesOf, driveState, goes, hinderDrive, runDrives, sendDrive, sendOn, underWay } from '../modules/drive';
import type { Driven } from '../person/uses';
import { moveBranches } from '../vessel/branch';
import { structureOf } from '../vessel/structure';
import type { PartRuntime, Vessel } from '../vessel/types';

/** The channels of a part's joints at `tick`, which may lie inside one. `told`: the drives of a settlement, for a part of it. */
export function channelsAt(p: PartRuntime, tick: number, told?: { craft: string; drives: readonly JointDrive[] }): PartChannels | null {
  const said = channelsOf(p, tick);
  if (told === undefined || said === null) return said;
  for (const d of drivesOf(p.def)) {
    const its = told.drives.find((x) => x.joint === d.def.joint && x.key.part === p.instanceId && x.key.craft === told.craft);
    said.values[said.names.indexOf(d.hung.channel)] = its !== undefined ? drivePose(its, d.def.soft, { tick }).q : aimOf(d, driveState(p, d));
  }
  return said;
}

/** A joint of a part (or the part itself), in the axes of what the part is of. */
export function jointAt(p: PartRuntime, at: Pose, joint: string | undefined, channels: PartChannels | null): Pose {
  if (joint === undefined) return at;
  const j = jointPose(p.def.form!, joint, channels, { p: v3.zero(), q: quat.identity() });
  return { p: v3.add(at.p, quat.rotate(at.q, j.p)), q: quat.normalize(quat.mul(at.q, j.q)) };
}

export const hasJoint = (p: PartRuntime, joint: string | undefined): boolean => joint === undefined || p.def.form?.joints.some((j) => j.id === joint) === true;

/** The joints from one to the part it is of. */
function* chainOf(p: PartRuntime, joint: string | undefined): Iterable<NonNullable<PartRuntime['def']['form']>['joints'][number]> {
  for (let id = joint ?? ''; id !== ''; ) {
    const j = p.def.form?.joints.find((x) => x.id === id);
    if (j === undefined) return;
    yield j;
    id = j.parent;
  }
}

/** Whether a joint hangs from another, or is it. */
export function hangsFrom(p: PartRuntime, joint: string | undefined, from: string): boolean {
  for (const j of chainOf(p, joint)) if (j.id === from) return true;
  return false;
}

/** Whether a drive has a joint on its way at `tick`, itself or one that it hangs from. */
export function jointGoes(p: PartRuntime, joint: string | undefined, tick: number): boolean {
  if (joint === undefined) return false;
  for (const d of drivesOf(p.def)) {
    if (!goes(d, driveState(p, d), tick)) continue;
    // (One drive may move several joints: those that go by one channel.)
    for (const j of chainOf(p, joint)) if (j.channel === d.hung.channel) return true;
  }
  return false;
}

/** The drives that move a joint and those it hangs from; null: something else moves one of them too. */
const movers = new WeakMap<PartRuntime['def'], Map<string, readonly DriveOf[] | null>>();
function moversOf(p: PartRuntime, joint: string): readonly DriveOf[] | null {
  let of = movers.get(p.def);
  if (of === undefined) movers.set(p.def, (of = new Map()));
  let its = of.get(joint);
  if (its === undefined) {
    const found = [...chainOf(p, joint)].map((j) => drivesOf(p.def).filter((d) => d.hung.channel === j.channel));
    of.set(joint, (its = found.some((d) => d.length === 0) ? null : found.flat()));
  }
  return its;
}

/** Whether a joint goes by its drives alone. */
export const goesByDrives = (p: PartRuntime, joint: string): boolean => moversOf(p, joint) !== null;

/** All that says, with the time, where a joint is, into `out`; false: it is not its drives alone. */
export function placedBy(p: PartRuntime, joint: string, out: unknown[]): boolean {
  const by = moversOf(p, joint);
  if (by === null) return false;
  let n = 0;
  out[n++] = p.pos;
  out[n++] = p.rot;
  for (let i = 0; i < by.length; i++) {
    const s = driveState(p, by[i]!);
    out[n++] = s.from;
    out[n++] = s.to;
    out[n++] = s.rate;
    out[n++] = s.since;
    out[n++] = s.next;
    out[n++] = s.blocked;
    out[n++] = s.waiting;
  }
  out.length = n;
  return true;
}

/** Whether a joint is on its way, or will be by itself: it is turning. */
export function jointStirs(p: PartRuntime, joint: string | undefined, tick: number): boolean {
  if (joint === undefined) return false;
  for (const d of drivesOf(p.def)) {
    if (!underWay(d, driveState(p, d), tick)) continue;
    for (const j of chainOf(p, joint)) if (j.channel === d.hung.channel) return true;
  }
  return false;
}

/**
 * Where a part of a vessel, or a joint of the part, is in the vessel's axes at a tick, which may lie inside one. One that is under way
 * says how it goes from there to where it is `ahead` ticks later: what stands on it is carried from the one place to the other with
 * nothing left over.
 */
export function partMotion(p: PartRuntime, joint: string | undefined, tick: number, ahead: number): Pose & Partial<Pick<Motion, 'v' | 'w'>> {
  const own = { p: p.pos, q: p.rot };
  if (joint === undefined || !p.def.form) return own;
  const now = jointAt(p, own, joint, channelsOfJoint(p, joint, tick));
  if (!jointGoes(p, joint, tick)) return now;
  const then = jointAt(p, own, joint, channelsOfJoint(p, joint, tick + ahead));
  const dt = ahead / TICKS_PER_SECOND;
  const w = turnRate(now.q, then.q, dt);
  const d = v3.scale(v3.sub(then.p, now.p), 1 / dt);
  return { ...now, v: v3.addScaled(d, v3.cross(quat.rotate(now.q, w), d), -dt / 2), w };
}

/** This share of its way opens a door for a person. */
const WIDE = 0.9;

/** A door of a part: the joint that shuts it, where that stands when open, whether it is open or on its way there, and whether it opens to whoever goes through. */
export function doorOf(p: PartRuntime, id: string, told?: { craft: string; drives: readonly JointDrive[] }): { joint: string; open: number; wide: boolean; opens: boolean } | null {
  const form = p.def.form ?? null;
  const joint = form?.joints.find((j) => j.id === form.doors.find((d) => d.id === id)?.joint);
  if (form === null || joint === undefined) return null;
  const d = driveFor(p, joint.id);
  const shut = form.rest[joint.channel] ?? 0;
  const { curve } = joint;
  const ends = curve !== undefined && curve.length > 0 ? [curve[0]![0], curve[curve.length - 1]![0]] as const : (joint.range ?? [shut, shut]);
  const far = Math.abs(ends[0] - shut) > Math.abs(ends[1] - shut) ? ends[0] : ends[1];
  if (d === null) return { joint: joint.id, open: far, wide: false, opens: false };
  const { def } = d;
  const open = def.presets?.['open'] ?? far;
  const from = def.presets?.['shut'] ?? shut;
  const to = told?.drives.find((x) => x.joint === joint.id && x.key.part === p.instanceId && x.key.craft === told.craft)?.to ?? aimOf(d, driveState(p, d));
  // (What waits for something, an airlock's hatch, is opened by a hand on its own lever, which is told what it waits for.)
  return { joint: joint.id, open, wide: Math.abs(to - from) >= WIDE * Math.abs(open - from), opens: told === undefined && def.waits === undefined };
}

/** The drive of a joint of a part: where the joint is at `tick` and where it was last sent. Null: nothing moves it. */
export function drivenAt(p: PartRuntime, joint: string, tick: number, told?: { craft: string; drives: readonly JointDrive[] }): Driven | null {
  const d = driveFor(p, joint);
  if (d === null) return null;
  const { def, hung, rest } = d;
  const s = driveState(p, d);
  const its = told?.drives.find((x) => x.joint === joint && x.key.part === p.instanceId && x.key.craft === told.craft);
  const to = its?.to ?? aimOf(d, s);
  const q = its !== undefined ? drivePose(its, def.soft, { tick }).q : told !== undefined ? to : driveAt(d, s, tick).q;
  const shut = def.presets?.['shut'] ?? rest;
  const [a, b] = hung.range ?? [shut, shut];
  return { def, q, to, shut, open: def.presets?.['open'] ?? (Math.abs(a - shut) > Math.abs(b - shut) ? a : b) };
}

/** Why a drive of a vessel does not set out yet; null: it waits for nothing, or that is so. */
export const waitsYet = (v: Vessel, p: PartRuntime, d: DriveOf, tick: number): string | null =>
  d.def.waits === undefined ? null : waitsFor(d.def, p.def.form!, drivenChannels(p, tick), v.aero.pressure, drivenChannels(p, tick, true));

/** A drive of a vessel, whose state is `s`, is sent on its way from where it is; `met`: something is in its way, and it stops as it can, or dead, or it goes on. */
export function driveJoint(v: Vessel, p: PartRuntime, d: DriveOf, s: DriveModuleState, to: number, tick: number, met?: 'halt' | 'stop' | 'go'): void {
  if (met === undefined) {
    if (sendDrive(d, s, to, tick) && s.waiting && waitsYet(v, p, d, tick) === null) sendOn(d, s, tick);
  } else if (met === 'go') sendOn(d, s, tick);
  else hinderDrive(d, s, tick, met === 'stop');
}

/** The joints of a vessel that is not stepped: what its drives do by themselves, and what hangs from them. */
export function keepJoints(v: Vessel, tick: number): void {
  if (v.parts.length === 0) return;
  runDrives(structureOf(v), tick);
  moveBranches(v, structureOf(v), tick);
}
