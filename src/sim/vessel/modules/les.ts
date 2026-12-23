/** The mark of a launch escape tower: its motors are engine modules, its release a decoupler (../staging.ts). */
import { eventPartId } from '../ids';
import type { ModuleKind } from './kind';

export const les: ModuleKind<'les'> = {
  kind: 'les',
  create: () => ({ type: 'les', fired: false, jettisoned: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.fired ? 1 : 0;
    a[n++] = s.jettisoned ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.fired = a[n++] !== 0;
    s.jettisoned = a[n++] !== 0;
    return n;
  },
  work: 0,
  actions: {
    igniteEngines: {
      run(vessel, at, _action, ctx) {
        for (const { p, state } of at) {
          if (state.fired) continue;
          state.fired = true;
          ctx.events.push({ type: 'lesFired', ut: ctx.ut, vesselId: vessel.id, partId: eventPartId(vessel, p) });
        }
      },
    },
  },
};
