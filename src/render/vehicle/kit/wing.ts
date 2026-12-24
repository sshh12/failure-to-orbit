/** Wings, tails, control surfaces, blades. */
import { notMade, type PieceDef } from './schema';

export const wingPieces: readonly PieceDef[] = [
  { id: 'wing', faces: ['skin', 'edge'], args: { root: { is: 'numbers', size: 3 }, tip: { is: 'numbers', size: 3 }, cr: { is: 'number', over: 0 }, ct: { is: 'number', over: 0 }, tc: { is: 'number', over: 0 }, sweep: { is: 'number', or: 0 }, cut: { is: 'numbers', size: 2, or: [0, 1] } }, make: notMade },
];
