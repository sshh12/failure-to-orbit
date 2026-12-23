/** A valve between two zones. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const valve: ModuleKind<'valve'> = {
  ...flat('valve', () => ({ type: 'valve', on: false })),
};
