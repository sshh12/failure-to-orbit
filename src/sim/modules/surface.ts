/** The servo of one control surface. */
import { fast, type KindOf } from './kind';

export const surface: KindOf<'surface'> = {
  type: 'surface',
  create: () => ({ type: 'surface', at: 0 }),
  fields: () => [fast('at', 'f32', { quantum: 1 / 127 })],
};
