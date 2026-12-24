/** What a hull leans on along a pier. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const fender: ModuleKind<'fender'> = {
  ...flat('fender', ({ count }) => ({ type: 'fender', compression: new Array<number>(count).fill(0) })),
};
