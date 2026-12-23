/** What holds a load. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const latch: ModuleKind<'latch'> = {
  ...flat('latch', () => ({ type: 'latch', closed: false })),
};
