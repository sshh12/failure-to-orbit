/** The pieces of a suit or of clothes. */
import { notMade, type PieceDef } from './schema';

export const personPieces: readonly PieceDef[] = [
  { id: 'person-part', faces: ['cloth', 'hard', 'visor'], args: { part: { is: 'text' }, build: { is: 'text' } }, make: notMade },
];
