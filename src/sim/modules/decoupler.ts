/** A decoupler: it is fired once, by a stage action (../vessel/staging.ts). */
import { fast, type KindOf, SAVED } from './kind';

export const decoupler: KindOf<'decoupler'> = {
  type: 'decoupler',
  create: () => ({ type: 'decoupler', fired: false }),
  fields: () => [fast('fired', 'bool', SAVED)],
};
