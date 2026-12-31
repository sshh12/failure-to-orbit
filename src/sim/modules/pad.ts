/**
 * THE FOOT OF A JACK. It stands where its joint has it and meets the ground as a hull does: it has no stroke and does not give way.
 * A craft is lifted by its jacks because their feet go down.
 */
import type { PartChannels } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { PadModuleDef } from '@/core/contracts/machines';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { nearestTick } from '../clock';
import { newProbe, partPoint } from '../vessel/geometry';
import type { Probe } from '../vessel/structure';
import type { PartRuntime } from '../vessel/types';
import { drivenChannels, jointAtMark } from './drive';
import type { KindOf } from './kind';

declare module '../vessel/structure' {
  interface ModuleRefs {
    pad: Probe;
  }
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

export const pad: KindOf<'pad'> = {
  type: 'pad',
  create: () => ({ type: 'pad' }),
  fields: () => [],
  // (Where it is sent: the first step of the vessel has it where it is.)
  fit(s, at) {
    const pr = newProbe(at.part, partPoint(at.p, soleOf(at.p, at.def, drivenChannels(at.p, Infinity))), 0, NaN, NaN, NaN, at.def.crash, at.def.crash);
    s.fitted.pad.push(pr);
    s.feet.push(pr);
    return pr;
  },
  // Before anything of the step reads it, from what the vessel keeps and the tick alone.
  update(c, def) {
    const pr = c.fit as Probe;
    const at = partPoint(c.part, soleOf(c.part, def, drivenChannels(c.part, nearestTick(c.step.ut))));
    pr.x = at.x;
    pr.y = at.y;
    pr.z = at.z;
  },
  set: {
    feet: (st, visit) => st.fitted.pad.forEach((pr) => visit(pr, -1)),
    contact: (_vessel, st, at) => st.fitted.pad.forEach((pr) => at.touch(pr, -1)),
  },
};
