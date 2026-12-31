/**
 * THE FOOT OF A JACK. It stands where its joint has it and meets the ground as a hull does: it has no stroke and does not give way.
 * A craft is lifted by its jacks because their feet go down. One that is drawn in bears nothing: the hull it is drawn into does.
 */
import type { PartChannels } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { PadModuleDef } from '@/core/contracts/machines';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { nearestTick } from '../clock';
import { newProbe, partPoint } from '../vessel/geometry';
import type { Probe, Structure } from '../vessel/structure';
import type { PartRuntime } from '../vessel/types';
import { drivenChannels, jointAtMark } from './drive';
import type { KindOf } from './kind';

declare module '../vessel/structure' {
  interface ModuleRefs {
    pad: PadRef;
  }
}

interface PadRef {
  readonly probe: Probe;
  /** Its joint has it anywhere but where it rests. */
  out: boolean;
}

const pose: Pose = { p: v3.zero(), q: quat.identity() };

/** The sole of a pad in the axes of its part, where the channels of the part have its joint. */
export function soleOf(p: PartRuntime, def: Pick<PadModuleDef, 'at' | 'on'>, channels: PartChannels): [number, number, number] {
  const { form } = p.def;
  const mark = form?.marks.find((m) => m.id === def.at);
  if (!form || mark === undefined) return [0, 0, 0];
  const on = jointAtMark(form, def);
  if (on === undefined) return mark.at;
  const at = jointPose(form, on, channels, pose);
  return v3.toTuple(v3.add(at.p, quat.rotate(at.q, v3.fromTuple(mark.at))));
}

function isOut(p: PartRuntime, def: Pick<PadModuleDef, 'at' | 'on'>, { names, values }: PartChannels): boolean {
  const { form } = p.def;
  const on = jointAtMark(form, def);
  const channel = form?.joints.find((j) => j.id === on)?.channel;
  const i = channel === undefined ? -1 : names.indexOf(channel);
  return i < 0 || values[i] !== (form!.rest[channel!] ?? 0);
}

const pads = (st: Structure, visit: (pr: Probe, crushed: number) => void): void => st.fitted.pad.forEach((f) => f.out && visit(f.probe, -1));

export const pad: KindOf<'pad'> = {
  type: 'pad',
  create: () => ({ type: 'pad' }),
  fields: () => [],
  // (Where it is sent: the first step of the vessel has it where it is.)
  fit(s, { p, part, def }) {
    const at = drivenChannels(p, Infinity);
    const probe = newProbe(part, partPoint(p, soleOf(p, def, at)), 0, NaN, NaN, NaN, def.crash, def.crash);
    const ref: PadRef = { probe, out: isOut(p, def, at) };
    s.fitted.pad.push(ref);
    s.feet.push(probe);
    return ref;
  },
  // Before anything of the step reads it, from what the vessel keeps and the tick alone.
  update(c, def) {
    const ref = c.fit as PadRef;
    const { probe: pr } = ref;
    const now = drivenChannels(c.part, nearestTick(c.step.ut));
    const at = partPoint(c.part, soleOf(c.part, def, now));
    pr.x = at.x;
    pr.y = at.y;
    pr.z = at.z;
    ref.out = isOut(c.part, def, now);
    if (!ref.out) pr.s.inContact = pr.s.hasAnchor = false;
  },
  set: {
    feet: pads,
    contact: (_vessel, st, at) => pads(st, at.touch),
  },
};
