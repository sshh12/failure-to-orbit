/** A lamp, on or off by its pilot's switch (../vessel/staging.ts). */
import { fast, type KindOf, SAVED } from './kind';

export const light: KindOf<'light'> = {
  type: 'light',
  create: () => ({ type: 'light', on: false }),
  fields: () => [fast('on', 'bool', SAVED)],
};
