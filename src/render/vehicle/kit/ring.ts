/** The ring of a port with the frame of its door. */
import { notMade, type PieceDef } from './schema';

export const ringPieces: readonly PieceDef[] = [
  { id: 'ring', faces: ['body', 'seal', 'mark'], args: { radius: { is: 'number', over: 0 }, depth: { is: 'number', over: 0 }, door: { is: 'numbers', size: 2 } }, make: notMade },
];
