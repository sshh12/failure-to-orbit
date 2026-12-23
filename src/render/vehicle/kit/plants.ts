/** Plants in beds, and small trees. */
import { notMade, type PieceDef } from './schema';

export const plantsPieces: readonly PieceDef[] = [
  { id: 'plants', faces: ['leaf', 'soil', 'stem'], args: { area: { is: 'numbers', size: 2 }, kind: { is: 'text' }, density: { is: 'number', over: 0 }, seed: { is: 'number', or: 1 } }, make: notMade },
];
