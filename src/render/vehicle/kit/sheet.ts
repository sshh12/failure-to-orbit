/** Solar sheets, radiators, fabric between ribs. */
import { notMade, type PieceDef } from './schema';

export const sheetPieces: readonly PieceDef[] = [
  { id: 'sheet', faces: ['front', 'back', 'frame'], args: { size: { is: 'numbers', size: 2 }, folds: { is: 'number', or: 0 }, sag: { is: 'number', or: 0 } }, make: notMade },
];
