/** A propeller or a rotor. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const disc: ModuleKind<'disc'> = {
  ...flat('disc', () => ({ type: 'disc', omega: 0, azimuth: 0, pitch: 0 })),
};
