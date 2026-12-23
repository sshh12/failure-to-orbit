/** Reaction wheels: a torque about each axis, whatever the throttle and the tanks. */
import { partDir } from '../geometry';
import type { ModuleKind } from './kind';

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
    const t = partDir(at.p, at.def.torque);
    s.wheel[0] += Math.abs(t.x);
    s.wheel[1] += Math.abs(t.y);
    s.wheel[2] += Math.abs(t.z);
    s.wheels.push({ def: at.def, state: at.state });
  },
  authority(vessel, st, out) {
    if (vessel.hold !== null) return;
    for (let k = 0; k < 3; k++) out.main[k]! += st.wheel[k]!;
  },
  actuate(vessel, st, u, _translate, _authority, _step, out) {
    const free = vessel.hold === null;
    if (free) {
      out.tx += u.x * st.wheel[0];
      out.ty += u.y * st.wheel[1];
      out.tz += u.z * st.wheel[2];
    }
    for (let i = 0; i < st.wheels.length; i++) {
      const { def, state } = st.wheels[i]!;
      state.torque.x = free ? u.x * def.torque[0] : 0;
      state.torque.y = free ? u.y * def.torque[1] : 0;
      state.torque.z = free ? u.z * def.torque[2] : 0;
    }
  },
  turns: () => true,
};
