/** A ship's screw. */
import { fast, type KindOf } from './kind';

export const screw: KindOf<'screw'> = {
  type: 'screw',
  create: () => ({ type: 'screw', revs: 0 }),
  fields: () => [fast('revs', 'f32', { quantum: 0.01 })],
};
