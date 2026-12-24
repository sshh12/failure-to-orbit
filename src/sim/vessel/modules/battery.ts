/** A battery of a network. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const battery: ModuleKind<'battery'> = {
  ...flat('battery', () => ({ type: 'battery', on: true })),
};
