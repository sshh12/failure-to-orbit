/** What a network feeds. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const load: ModuleKind<'load'> = {
  ...flat('load', () => ({ type: 'load', on: true })),
};
