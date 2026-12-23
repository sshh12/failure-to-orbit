/** An antenna: it unfolds by itself once its part is out in the open, not inside a closed fairing nor on the pad's clamps. */
import type { ModuleKind } from './kind';

export const antenna: ModuleKind<'antenna'> = {
  kind: 'antenna',
  create: () => ({ type: 'antenna', deployed: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.deployed ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.deployed = a[n++] !== 0;
    return n;
  },
  work: 0,
  settle(vessel) {
    for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'antenna') m.deployed = !p.shielded && vessel.hold !== 'clamps';
  },
};
