/** A catapult: numbers for the launch bar that is on it. */
import type { KindOf } from './kind';
import { pulled } from './wire';

export const catapult: KindOf<'catapult'> = {
  type: 'catapult',
  create: () => ({ type: 'catapult' }),
  fields: () => [],
  // `shuttle`: m from where it begins.
  channels: ({ id = 'catapult' }) => [{ name: `${id}.shuttle`, min: 0, max: 200, near: true }, { name: `${id}.speed`, min: 0, max: 100, near: true }, { name: `${id}.load`, min: 0, max: 1, near: true }],
  publish(def, state, out, at) {
    const by = pulled.get(state);
    const bar = by?.state.type === 'launchBar' ? by.state : null;
    const fired = bar?.phase === 'stroke';
    out[at] = bar === null ? 0 : Math.max(0, bar.s);
    out[at + 1] = fired ? by!.speed : 0;
    out[at + 2] = fired ? bar!.vEnd / def.endSpeed[1] : 0;
  },
  device: ({ from, to }) => [from, to],
};
