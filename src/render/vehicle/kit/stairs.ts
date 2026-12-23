/** Stairs, ladders, rails and gratings. */
import { notMade, type PieceDef } from './schema';

export const stairsPieces: readonly PieceDef[] = [
  { id: 'stairs', faces: ['tread', 'rail'], args: { rise: { is: 'number', over: 0 }, run: { is: 'number', over: 0 }, width: { is: 'number', over: 0 } }, make: notMade },
  { id: 'ladder', faces: ['tread', 'rail'], args: { length: { is: 'number', over: 0 }, rung: { is: 'number', over: 0, or: 0.3 } }, make: notMade },
  { id: 'rail', faces: ['tread', 'rail'], args: { path: { is: 'rows', size: 3 }, height: { is: 'number', over: 0, or: 1.1 } }, make: notMade },
  { id: 'grating', faces: ['tread', 'rail'], args: { size: { is: 'numbers', size: 2 } }, make: notMade },
];
