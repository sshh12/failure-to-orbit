/** A mooring or tow rope. */
import { fast, inner, type KindOf } from './kind';

export const line: KindOf<'line'> = {
  type: 'line',
  create: () => ({ type: 'line', paid: 0, to: null, mark: null }),
  fields: () => [
    fast('paid', 'f32', { quantum: 0.01, save: true }),
    inner('to', 'text', { none: true, save: true }),
    inner('mark', 'text', { none: true, save: true }),
  ],
};
