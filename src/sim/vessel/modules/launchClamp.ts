/** A launch clamp: a part that stands on the ground and holds the vessel until a stage action opens it (../staging.ts). */
import type { ModuleKind } from './kind';

export const launchClamp: ModuleKind<'launchClamp'> = {
  kind: 'launchClamp',
  create: () => ({ type: 'launchClamp', released: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.released ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.released = a[n++] !== 0;
    return n;
  },
  work: 0,
  fit(_s, _at, part) {
    part.standsOnBase = true;
  },
};
