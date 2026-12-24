/** An ablative heat shield. What the heat does to it is the thermal step's (../dynamics/thermal.ts). */
import { INITIAL_PART_TEMP } from '../vessel/types';
import { type KindOf, slow } from './kind';

export const heatShield: KindOf<'heatShield'> = {
  type: 'heatShield',
  create: () => ({ type: 'heatShield', ablatorFraction: 1, surfaceTemp: INITIAL_PART_TEMP }),
  fields: () => [slow('ablatorFraction', 'f64', { quantum: 1e-3, save: true }), slow('surfaceTemp', 'f64')],
  place({ p, def, state }) {
    const k = (p.def.resources ?? []).findIndex((r) => r.resource === def.ablatorResource);
    const cap = k >= 0 ? p.def.resources![k]!.capacity : 0;
    state.ablatorFraction = cap > 0 ? p.resources[k]! / cap : 0;
  },
  fit(_s, at, part) {
    part.shield = { def: at.def, state: at.state, res: (at.p.def.resources ?? []).findIndex((r) => r.resource === at.def.ablatorResource) };
  },
};
