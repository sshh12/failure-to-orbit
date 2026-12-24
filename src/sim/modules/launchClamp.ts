/** A launch clamp: a part that stands on the ground and holds the vessel until a stage action opens it (../vessel/staging.ts). */
import { fast, type KindOf, SAVED } from './kind';

export const launchClamp: KindOf<'launchClamp'> = {
  type: 'launchClamp',
  create: () => ({ type: 'launchClamp', released: false }),
  fields: () => [fast('released', 'bool', SAVED)],
  fit(_s, _at, part) {
    part.standsOnBase = true;
  },
};
