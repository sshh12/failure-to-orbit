/** A propeller or a rotor. */
import { fast, type KindOf, slow } from './kind';

export const disc: KindOf<'disc'> = {
  type: 'disc',
  create: () => ({ type: 'disc', omega: 0, azimuth: 0, pitch: 0 }),
  fields: () => [fast('omega', 'f32', { quantum: 0.1 }), slow('azimuth', 'f32', { quantum: 0.01, save: true }), fast('pitch', 'f32', { quantum: 1e-3 })],
};
