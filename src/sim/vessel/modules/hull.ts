/** A hull in the water. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const hull: ModuleKind<'hull'> = {
  ...flat('hull', () => ({ type: 'hull', moor: 'none', swing: [0, 0, 0, 0, 0, 0], swingAt: 0, assist: [0, 0] })),
};
