/** A hull in the water. */
import { fast, type KindOf, SAVED, slow } from './kind';

export const hull: KindOf<'hull'> = {
  type: 'hull',
  create: () => ({ type: 'hull', moor: 'none', swing: [0, 0, 0, 0, 0, 0], swingAt: 0, assist: [0, 0] }),
  fields: () => [
    fast('moor', 'text', { words: ['none', 'berth', 'anchor'], save: true }),
    slow('swing', 'f32', { length: 6, quantum: 1e-3, save: true }),
    slow('swingAt', 'f64', { dated: true, save: true }),
    fast('assist', 'f32', { length: 2, quantum: 1 / 127 }),
  ],
};
