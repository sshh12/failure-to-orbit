/** A rudder. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const rudder: ModuleKind<'rudder'> = {
  ...flat('rudder', () => ({ type: 'rudder', angle: 0 })),
};
