/** The bar a catapult pulls. The catapult it is on is known by it alone. */
import { fast, inner, type KindOf, SAVED, slow } from './kind';

export const launchBar: KindOf<'launchBar'> = {
  type: 'launchBar',
  create: () => ({ type: 'launchBar', engaged: null, catapult: -1, phase: 'off', s: 0, vEnd: 0, resetUntil: 0 }),
  fields: () => [
    inner('engaged', 'text', { none: true, save: true }),
    inner('catapult', 'i32', SAVED),
    fast('phase', 'text', { words: ['off', 'on', 'stroke'], save: true }),
    fast('s', 'f32', { quantum: 0.01 }),
    slow('vEnd', 'f32', { quantum: 0.1 }),
    inner('resetUntil', 'f64', { dated: true }),
  ],
};
