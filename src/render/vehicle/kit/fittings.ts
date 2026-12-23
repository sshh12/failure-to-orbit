/** Dishes, masts, lamps and what lines are made fast to. */
import { notMade, type PieceDef } from './schema';

export const fittingsPieces: readonly PieceDef[] = [
  { id: 'dish', faces: ['body'], args: { radius: { is: 'number', over: 0 } }, make: notMade },
  { id: 'mast', faces: ['body'], args: { height: { is: 'number', over: 0 }, radius: { is: 'number', over: 0 } }, make: notMade },
  { id: 'lamp-body', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'cleat', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'bollard', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'fender', faces: ['body'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
];
