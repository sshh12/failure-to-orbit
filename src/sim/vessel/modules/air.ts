/** What keeps the air of a room good. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const air: ModuleKind<'air'> = {
  ...flat('air', () => ({ type: 'air', on: true })),
};
