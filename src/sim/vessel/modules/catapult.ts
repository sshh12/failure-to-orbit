/** A catapult: numbers for the launch bar that is on it. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const catapult: ModuleKind<'catapult'> = {
  ...flat('catapult', () => ({ type: 'catapult' })),
};
