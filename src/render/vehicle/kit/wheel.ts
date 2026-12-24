/** Tyre and rim, or a wheel of wire mesh. */
import { notMade, type PieceDef } from './schema';

export const wheelPieces: readonly PieceDef[] = [
  { id: 'wheel', faces: ['tyre', 'rim'], args: { radius: { is: 'number', over: 0 }, width: { is: 'number', over: 0 }, tread: { is: 'word', of: ['road', 'mud', 'mesh', 'slick'], or: 'road' } }, make: notMade },
];
