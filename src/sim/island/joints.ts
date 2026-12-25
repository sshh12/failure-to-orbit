/** WHERE THE JOINTS OF A PART STAND: as its modules say, and those with a drive by the drive's own law, at any tick. */
import type { PartChannels } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { JointDrive } from '@/core/contracts/settlement';
import { driveAfter, drivePose, driveTime } from '@/core/form/drive';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { clamp } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { channelsOf } from '../modules';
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

/** Send a joint of a part of a craft on its way from where it is. Null, or why not. */
export function driveJoint(p: PartRuntime, joint: string, to: number, tick: number): string | null {
  const i = p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === joint);
  const def = p.def.modules[i];
  const s = p.modules[i];
  if (def?.type !== 'drive' || s?.type !== 'drive' || !Number.isFinite(to)) return 'Nothing moves that';
  const range = p.def.form?.joints.find((j) => j.id === joint)?.range;
  const end = range === undefined ? to : clamp(to, range[0], range[1]);
  if (end === s.to) return null;
  s.from = placeOf(s, def.soft, tick);
  s.to = end;
  s.rate = def.rate;
  s.since = tick;
  return null;
}
