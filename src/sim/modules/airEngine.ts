/** A jet or a shaft engine: it breathes, or runs on charge. */
import { fast, type KindOf, SAVED } from './kind';

export const airEngine: KindOf<'airEngine'> = {
  type: 'airEngine',
  create: () => ({ type: 'airEngine', n1: 0, lit: false }),
  fields: () => [fast('n1', 'f32', { quantum: 1 / 255 }), fast('lit', 'bool', SAVED)],
};
