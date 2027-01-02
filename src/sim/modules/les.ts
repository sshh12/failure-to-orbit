/** The mark of a launch escape tower: its motors are engine modules, its release a decoupler (../vessel/staging.ts). */
import { eventPartId } from '../vessel/ids';
import { fast, type KindOf, SAVED } from './kind';

export const les: KindOf<'les'> = {
  type: 'les',
  create: () => ({ type: 'les', armed: true, fired: false, jettisoned: false }),
  fields: () => [fast('armed', 'bool', SAVED), fast('fired', 'bool', SAVED), fast('jettisoned', 'bool', SAVED)],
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
