/** Boxes with broken edges, plates, extruded outlines. */
import { notMade, type PieceDef } from './schema';

export const boxPieces: readonly PieceDef[] = [
  { id: 'box', faces: ['side', 'top'], args: { size: { is: 'numbers', size: 3 }, chamfer: { is: 'number', or: 0 } }, make: notMade },
  { id: 'plate', faces: ['side', 'top'], args: { outline: { is: 'rows', size: 2 }, height: { is: 'number', over: 0 } }, make: notMade },
  { id: 'prism', faces: ['side', 'top'], args: { outline: { is: 'rows', size: 2 }, height: { is: 'number', over: 0 }, chamfer: { is: 'number', or: 0 } }, make: notMade },
];
