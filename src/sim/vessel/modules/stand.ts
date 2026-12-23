/** Where suits and tools hang. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const stand: ModuleKind<'stand'> = {
  ...flat('stand', () => ({ type: 'stand', taken: 0 })),
};
