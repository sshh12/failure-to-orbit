/** The bell of a small engine. */
import { notMade, type PieceDef } from './schema';

export const nozzlePieces: readonly PieceDef[] = [
  { id: 'nozzle', faces: ['in', 'out'], args: { throat: { is: 'number', over: 0 }, exit: { is: 'number', over: 0 }, length: { is: 'number', over: 0 } }, make: notMade },
];
