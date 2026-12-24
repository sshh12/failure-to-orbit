/** What keeps the air of a room good. */
import { fast, type KindOf, SAVED } from './kind';

export const air: KindOf<'air'> = {
  type: 'air',
  create: () => ({ type: 'air', on: true }),
  fields: () => [fast('on', 'bool', SAVED)],
};
