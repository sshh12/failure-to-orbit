/** What feeds a network. */
import { fast, type KindOf, SAVED } from './kind';

export const generator: KindOf<'generator'> = {
  type: 'generator',
  create: () => ({ type: 'generator', on: true }),
  fields: () => [fast('on', 'bool', SAVED)],
};
