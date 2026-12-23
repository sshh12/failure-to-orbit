/** Telescopic legs, scissors, braces. */
import { notMade, type PieceDef } from './schema';

export const strutPieces: readonly PieceDef[] = [
  { id: 'strut', faces: ['cylinder', 'rod'], args: { length: { is: 'number', over: 0 }, radius: { is: 'number', over: 0 }, stroke: { is: 'number', or: 0 } }, make: notMade },
];
