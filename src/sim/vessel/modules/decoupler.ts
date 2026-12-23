/** A decoupler: it is fired once, by a stage action (../staging.ts). */
import type { ModuleKind } from './kind';

export const decoupler: ModuleKind<'decoupler'> = {
  kind: 'decoupler',
  create: () => ({ type: 'decoupler', fired: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.fired ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.fired = a[n++] !== 0;
    return n;
  },
  work: 0,
};
