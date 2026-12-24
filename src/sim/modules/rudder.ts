/** A rudder. */
import { fast, type KindOf } from './kind';

export const rudder: KindOf<'rudder'> = {
  type: 'rudder',
  create: () => ({ type: 'rudder', angle: 0 }),
  fields: () => [fast('angle', 'f32', { quantum: 1e-3, save: true })],
};
