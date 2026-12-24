/** A valve between two zones. */
import { fast, type KindOf, SAVED } from './kind';

export const valve: KindOf<'valve'> = {
  type: 'valve',
  create: () => ({ type: 'valve', on: false }),
  fields: () => [fast('on', 'bool', SAVED)],
};
