/** An arresting wire: numbers for the hook that takes it. */
import type { ModuleState } from '@/core/contracts/modules';
import type { KindOf } from './kind';

/** Who pulls at a wire or a catapult: its state, and its speed against the deck, m/s. */
export interface Puller {
  state: ModuleState;
  speed: number;
}

/**
 * By the state of what is pulled. It follows from the state of others, for the picture and the sound alone: whoever steps the island
 * says it as a tick begins, and nothing that is stepped goes by it.
 */
export const pulled = new WeakMap<object, Puller>();

export const wire: KindOf<'wire'> = {
  type: 'wire',
  create: () => ({ type: 'wire' }),
  fields: () => [],
  channels: ({ id = 'wire' }) => [{ name: `${id}.speed`, min: 0, max: 100, near: true }, { name: `${id}.load`, min: 0, max: 1, near: true }],
  publish(def, state, out, at) {
    const by = pulled.get(state);
    const force = by?.state.type === 'hook' ? by.state.force : 0;
    out[at] = force > 0 ? by!.speed : 0;
    out[at + 1] = force / def.maxForce;
  },
  device: ({ from, to }) => [from, to],
};
