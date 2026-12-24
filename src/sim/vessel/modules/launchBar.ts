/** The bar a catapult pulls. The catapult it is on is known by it alone. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const launchBar: ModuleKind<'launchBar'> = {
  ...flat('launchBar', () => ({ type: 'launchBar', engaged: null, catapult: -1, phase: 'off', s: 0, vEnd: 0, resetUntil: 0 })),
};
