/** Trusses of square or triangular section. */
import { notMade, type PieceDef } from './schema';

export const trussPieces: readonly PieceDef[] = [
  { id: 'truss', faces: ['body'], args: { length: { is: 'number', over: 0 }, side: { is: 'number', over: 0 }, bays: { is: 'number', over: 0 }, section: { is: 'word', of: ['square', 'triangle'], or: 'square' } }, make: notMade },
];
