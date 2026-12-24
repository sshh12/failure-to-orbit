/** Walls cut to the same cells as their solids: outside, inside, and the reveals of the openings. */
import { notMade, type PieceDef } from './schema';

export const wallPieces: readonly PieceDef[] = [
  { id: 'wall', faces: ['out', 'in', 'reveal'], args: {}, make: notMade },
];
