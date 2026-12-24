/** A ship's screw. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const screw: ModuleKind<'screw'> = {
  ...flat('screw', () => ({ type: 'screw', revs: 0 })),
};
