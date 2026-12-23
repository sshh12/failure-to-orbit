/** Tanks and spheres with domes and straps. */
import { notMade, type PieceDef } from './schema';

export const tankPieces: readonly PieceDef[] = [
  { id: 'tank', faces: ['skin', 'strap'], args: { radius: { is: 'number', over: 0 }, length: { is: 'number', over: 0 }, dome: { is: 'number', or: 0.7 } }, make: notMade },
  { id: 'sphere', faces: ['skin', 'strap'], args: { radius: { is: 'number', over: 0 } }, make: notMade },
];
