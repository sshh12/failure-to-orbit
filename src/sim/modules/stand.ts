/** Where suits and tools hang. */
import { fast, type KindOf, SAVED } from './kind';

export const stand: KindOf<'stand'> = {
  type: 'stand',
  create: () => ({ type: 'stand', taken: 0 }),
  fields: () => [fast('taken', 'u8', SAVED)],
};
