/** The servo of one control surface. What the air does with it is the airframe's: the wings are not of one module, nor always of one part. */
import { clamp } from '@/core/math/scalar';
import { fast, type KindOf } from './kind';

export const surface: KindOf<'surface'> = {
  type: 'surface',
  create: () => ({ type: 'surface', at: 0 }),
  fields: () => [fast('at', 'f32', { quantum: 1 / 127 })],
  channels: (def) => [{ name: `${def.id ?? def.channel}.at`, min: -1, max: 1, near: true }],
  publish: (_def, state, out, at) => void (out[at] = state.at),
  update(c, def, state) {
    const way = clamp(c.input('to'), -1, 1) - state.at;
    const most = def.rate * c.dt;
    state.at = Math.fround(state.at + clamp(way, -most, most));
  },
};
