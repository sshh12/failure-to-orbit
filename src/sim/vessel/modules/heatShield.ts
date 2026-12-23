/** An ablative heat shield. What the heat does to it is the thermal step's (../../dynamics/thermal.ts). */
import { INITIAL_PART_TEMP } from '../types';
import type { ModuleKind } from './kind';

export const heatShield: ModuleKind<'heatShield'> = {
  kind: 'heatShield',
  create: () => ({ type: 'heatShield', ablatorFraction: 1, surfaceTemp: INITIAL_PART_TEMP }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.ablatorFraction;
    a[n++] = s.surfaceTemp;
    return n;
  },
  read(_b, a, n, s) {
    s.ablatorFraction = a[n++]!;
    s.surfaceTemp = a[n++]!;
    return n;
  },
  work: 0,
  place({ p, def, state }) {
    const k = (p.def.resources ?? []).findIndex((r) => r.resource === def.ablatorResource);
    const cap = k >= 0 ? p.def.resources![k]!.capacity : 0;
    state.ablatorFraction = cap > 0 ? p.resources[k]! / cap : 0;
  },
  fit(_s, at, part) {
    part.shield = { def: at.def, state: at.state, res: (at.p.def.resources ?? []).findIndex((r) => r.resource === at.def.ablatorResource) };
  },
};
