/** A catapult: numbers for the launch bar that is on it. */
import type { KindOf } from './kind';

export const catapult: KindOf<'catapult'> = {
  type: 'catapult',
  create: () => ({ type: 'catapult' }),
  fields: () => [],
};
