/** The servo of one control surface. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const surface: ModuleKind<'surface'> = {
  ...flat('surface', () => ({ type: 'surface', at: 0 })),
};
