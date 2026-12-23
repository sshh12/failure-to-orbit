/** A lamp, on or off by its pilot's switch (../staging.ts). */
import type { ModuleKind } from './kind';

export const light: ModuleKind<'light'> = {
  kind: 'light',
  create: () => ({ type: 'light', on: false }),
  copy: (s) => ({ ...s }),
  write(_b, a, n, s) {
    a[n++] = s.on ? 1 : 0;
    return n;
  },
  read(_b, a, n, s) {
    s.on = a[n++] !== 0;
    return n;
  },
  work: 0,
};
