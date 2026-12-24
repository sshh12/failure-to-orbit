/** A mooring or tow rope. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const line: ModuleKind<'line'> = {
  ...flat('line', () => ({ type: 'line', paid: 0, to: null, mark: null })),
};
