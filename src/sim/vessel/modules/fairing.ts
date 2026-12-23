/** A payload fairing: closed, it keeps the air off the parts of its craft that it names. */
import type { ModuleKind } from './kind';

export const fairing: ModuleKind<'fairing'> = {
  kind: 'fairing',
  create: () => ({ type: 'fairing', jettisoned: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.jettisoned ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.jettisoned = a[n++] !== 0;
    return n;
  },
  work: 0,
  shields: (def, state, target) => !state.jettisoned && (def.shields.includes(target.instanceId) || def.shields.includes(target.def.id)),
};
