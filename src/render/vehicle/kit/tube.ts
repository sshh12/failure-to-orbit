/** Cages, rails, pipes, handwheels. */
import { notMade, type PieceDef } from './schema';

export const tubePieces: readonly PieceDef[] = [
  { id: 'tube', faces: ['body'], args: { path: { is: 'rows', size: 3 }, radius: { is: 'number', over: 0 }, bend: { is: 'number', or: 0 } }, make: notMade },
  { id: 'ring-tube', faces: ['body'], args: { radius: { is: 'number', over: 0 }, tube: { is: 'number', over: 0 }, axis: { is: 'numbers', size: 3, or: [0, 1, 0] } }, make: notMade },
  { id: 'rod', faces: ['body'], args: { from: { is: 'numbers', size: 3 }, to: { is: 'numbers', size: 3 }, radius: { is: 'number', over: 0 } }, make: notMade },
];
