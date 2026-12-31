/** WHERE THE JOINTS OF A PART STAND: as its modules say, and those with a drive by the drive's own law, at any tick. */
import type { PartChannels } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { JointDrive } from '@/core/contracts/settlement';
import { driveAfter, drivePose, driveTime } from '@/core/form/drive';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { channelsOf } from '../modules';
import type { Driven } from '../person/uses';
import type { PartRuntime } from '../vessel/types';

const placeOf = (s: DriveModuleState, soft: number, tick: number): number => driveAfter(s, soft, (tick - s.since) / TICKS_PER_SECOND).q;

/** The channels of a part's joints at `tick`, which may lie inside one. `told`: the drives of a settlement, for a part of it. */
export function channelsAt(p: PartRuntime, tick: number, told?: { craft: string; drives: readonly JointDrive[] }): PartChannels | null {
  const said = channelsOf(p);
  const names = said === null ? [] : [...said.names];
  const values = said === null ? [] : [...said.values];
  p.def.modules.forEach((m, i) => {
    const s = p.modules[i];
    const joint = m.type === 'drive' ? p.def.form?.joints.find((j) => j.id === m.joint) : undefined;
    if (m.type !== 'drive' || s?.type !== 'drive' || joint === undefined) return;
    const d = told?.drives.find((x) => x.joint === m.joint && x.key.part === p.instanceId && x.key.craft === told.craft);
    const q = d !== undefined ? drivePose(d, m.soft, { tick }).q : told !== undefined ? s.to : placeOf(s, m.soft, tick);
    const at = names.indexOf(joint.channel);
    if (at >= 0) values[at] = q;
    else {
      names.push(joint.channel);
      values.push(q);
    }
  });
  return names.length === 0 ? null : { names, values: Float64Array.from(values) };
}

/** A joint of a part (or the part itself), in the axes of what the part is of. */
export function jointAt(p: PartRuntime, at: Pose, joint: string | undefined, channels: PartChannels | null): Pose {
  if (joint === undefined) return at;
  const j = jointPose(p.def.form!, joint, channels, { p: v3.zero(), q: quat.identity() });
  return { p: v3.add(at.p, quat.rotate(at.q, j.p)), q: quat.normalize(quat.mul(at.q, j.q)) };
}

export const hasJoint = (p: PartRuntime, joint: string | undefined): boolean => joint === undefined || p.def.form?.joints.some((j) => j.id === joint) === true;

/** Whether a drive of the part is on its way at `tick`. */
export const underWay = (p: PartRuntime, tick: number): boolean =>
  p.def.modules.some((m, i) => {
    const s = p.modules[i];
    return m.type === 'drive' && s?.type === 'drive' && s.from !== s.to && tick < s.since + driveTime(s, m.soft) * TICKS_PER_SECOND;
  });

/** This share of its way opens a door for a person. */
const WIDE = 0.9;

/** A door of a part: the joint that shuts it, where that stands when open, whether it is open or on its way there, and whether it opens to whoever goes through. */
export function doorOf(p: PartRuntime, id: string, told?: { craft: string; drives: readonly JointDrive[] }): { joint: string; open: number; wide: boolean; opens: boolean } | null {
  const form = p.def.form ?? null;
  const joint = form?.joints.find((j) => j.id === form.doors.find((d) => d.id === id)?.joint);
  if (form === null || joint === undefined) return null;
  const i = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === joint.id);
  const [def, s] = [p.def.modules[i], p.modules[i]];
  const shut = form.rest[joint.channel] ?? 0;
  const { curve } = joint;
  const ends = curve !== undefined && curve.length > 0 ? [curve[0]![0], curve[curve.length - 1]![0]] as const : (joint.range ?? [shut, shut]);
  const far = Math.abs(ends[0] - shut) > Math.abs(ends[1] - shut) ? ends[0] : ends[1];
  if (def?.type !== 'drive' || s?.type !== 'drive') return { joint: joint.id, open: far, wide: false, opens: false };
  const open = def.presets?.['open'] ?? far;
  const from = def.presets?.['shut'] ?? shut;
  const to = told?.drives.find((x) => x.joint === joint.id && x.key.part === p.instanceId && x.key.craft === told.craft)?.to ?? s.to;
  // (What waits for something, an airlock's hatch, is opened by a hand on its own lever, which is told what it waits for.)
  return { joint: joint.id, open, wide: Math.abs(to - from) >= WIDE * Math.abs(open - from), opens: told === undefined && def.waits === undefined };
}

/** The drive of a joint of a part: where the joint is at `tick` and where it was last sent. Null: nothing moves it. */
export function drivenAt(p: PartRuntime, joint: string, tick: number, told?: { craft: string; drives: readonly JointDrive[] }): Driven | null {
  const form = p.def.form ?? null;
  const hung = form?.joints.find((j) => j.id === joint);
  const i = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === joint);
  const [def, s] = [p.def.modules[i], p.modules[i]];
  if (form === null || hung === undefined || def?.type !== 'drive' || s?.type !== 'drive') return null;
  const d = told?.drives.find((x) => x.joint === joint && x.key.part === p.instanceId && x.key.craft === told.craft);
  const q = d !== undefined ? drivePose(d, def.soft, { tick }).q : told !== undefined ? s.to : placeOf(s, def.soft, tick);
  const shut = def.presets?.['shut'] ?? form.rest[hung.channel] ?? 0;
  const [a, b] = hung.range ?? [shut, shut];
  return { def, q, to: d?.to ?? s.to, shut, open: def.presets?.['open'] ?? (Math.abs(a - shut) > Math.abs(b - shut) ? a : b) };
}

/** Send a joint of a part of a craft on its way from where it is. Null, or why not. */
export function driveJoint(p: PartRuntime, joint: string, to: number, tick: number): string | null {
  const i = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === joint);
  const def = p.def.modules[i];
  const s = p.modules[i];
  if (def?.type !== 'drive' || s?.type !== 'drive' || !Number.isFinite(to)) return 'Nothing moves that';
  const hung = p.def.form?.joints.find((j) => j.id === joint);
  const range = hung?.range;
  const end = range === undefined ? to : clamp(to, range[0], range[1]);
  if (end === s.to) return null;
  s.from = placeOf(s, def.soft, tick);
  s.to = end;
  // (A drive turns by radians a second, a joint stands at degrees; one with a curve is driven along that.)
  s.rate = hung === undefined || hung.type === 'slide' || hung.curve !== undefined ? def.rate : def.rate / DEG;
  s.since = tick;
  return null;
}
