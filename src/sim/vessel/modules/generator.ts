/** What feeds a network. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const generator: ModuleKind<'generator'> = {
  ...flat('generator', () => ({ type: 'generator', on: true })),
};
