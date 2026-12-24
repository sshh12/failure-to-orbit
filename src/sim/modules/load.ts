/** What a network feeds. */
import { fast, type KindOf, SAVED } from './kind';

export const load: KindOf<'load'> = {
  type: 'load',
  create: () => ({ type: 'load', on: true }),
  fields: () => [fast('on', 'bool', SAVED)],
};
