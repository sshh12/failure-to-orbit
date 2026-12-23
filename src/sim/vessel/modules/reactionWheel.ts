/** Reaction wheels: a torque about each axis, whatever the throttle and the tanks. */
import type { Vec3 } from '@/core/math/vec3';
import { partDir } from '../geometry';
import type { Structure } from '../structure';
import type { ReactionWheelDef, ReactionWheelState } from '../types';
import type { ModuleKind } from './kind';

declare module '../structure' {
  interface ModuleRefs {
    /** `axes`: the torque about each axis of the vessel, N m. */
    reactionWheel: { def: ReactionWheelDef; state: ReactionWheelState; axes: Vec3 };
  }
}

/** Summed |torque| of all reaction wheels per VES axis, N m. */
const sum = { x: 0, y: 0, z: 0 };
function sumTorque(st: Structure): Vec3 {
  sum.x = sum.y = sum.z = 0;
  for (const { axes } of st.fitted.reactionWheel) {
    sum.x += Math.abs(axes.x);
    sum.y += Math.abs(axes.y);
    sum.z += Math.abs(axes.z);
  }
  return sum;
}

export const reactionWheel: ModuleKind<'reactionWheel'> = {
  kind: 'reactionWheel',
  create: () => ({ type: 'reactionWheel', torque: { x: 0, y: 0, z: 0 } }),
  copy: (s) => ({ ...s, torque: { ...s.torque } }),
  write(_b, a, n, s) {
    a[n++] = s.torque.x;
    a[n++] = s.torque.y;
    a[n++] = s.torque.z;
    return n;
  },
  read(_b, a, n, s) {
    s.torque.x = a[n++]!;
    s.torque.y = a[n++]!;
    s.torque.z = a[n++]!;
    return n;
  },
  work: 0,
  fit(s, at) {
    s.fitted.reactionWheel.push({ def: at.def, state: at.state, axes: partDir(at.p, at.def.torque) });
  },
  authority(vessel, st, out) {
    if (vessel.hold !== null) return;
    const t = sumTorque(st);
    out.main[0] += t.x;
    out.main[1] += t.y;
    out.main[2] += t.z;
  },
  actuate(vessel, st, u, _translate, _authority, _step, out) {
    const free = vessel.hold === null;
    if (free) {
      const t = sumTorque(st);
      out.tx += u.x * t.x;
      out.ty += u.y * t.y;
      out.tz += u.z * t.z;
    }
    for (const { def, state } of st.fitted.reactionWheel) {
      state.torque.x = free ? u.x * def.torque[0] : 0;
      state.torque.y = free ? u.y * def.torque[1] : 0;
      state.torque.z = free ? u.z * def.torque[2] : 0;
    }
  },
  idle(_vessel, st) {
    for (const { state } of st.fitted.reactionWheel) if (state.torque.x !== 0 || state.torque.y !== 0 || state.torque.z !== 0) return false;
    return true;
  },
  turns: () => true,
};
