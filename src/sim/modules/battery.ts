/** A battery of a network. */
import { fast, type KindOf, SAVED } from './kind';

export const battery: KindOf<'battery'> = {
  type: 'battery',
  create: () => ({ type: 'battery', on: true }),
  fields: () => [fast('on', 'bool', SAVED)],
};
