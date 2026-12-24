/** What holds a load. */
import { fast, type KindOf, SAVED } from './kind';

export const latch: KindOf<'latch'> = {
  type: 'latch',
  create: () => ({ type: 'latch', closed: false }),
  fields: () => [fast('closed', 'bool', SAVED)],
};
