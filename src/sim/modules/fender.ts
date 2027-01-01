/** What a hull leans on along a pier. */
import { fast, type KindOf } from './kind';

export const fender: KindOf<'fender'> = {
  type: 'fender',
  create: ({ count }) => ({ type: 'fender', compression: new Array<number>(count).fill(0) }),
  device: ({ from, to }) => [from, to],
  fields: () => [fast('compression', 'f32', { length: -1, quantum: 1e-3, save: true })],
};
