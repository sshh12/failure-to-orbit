/** What people sit at, lie on and put things in. */
import { notMade, type PieceDef } from './schema';

export const furniturePieces: readonly PieceDef[] = [
  { id: 'seat', faces: ['pad', 'frame'], args: { width: { is: 'number', over: 0 }, back: { is: 'number', over: 0 } }, make: notMade },
  { id: 'console', faces: ['frame', 'top', 'screen'], args: { size: { is: 'numbers', size: 3 }, screens: { is: 'number', or: 1 } }, make: notMade },
  { id: 'stick', faces: ['frame', 'pad'], args: { length: { is: 'number', over: 0 } }, make: notMade },
  { id: 'bunk', faces: ['pad', 'frame'], args: { size: { is: 'numbers', size: 2 } }, make: notMade },
  { id: 'table', faces: ['top', 'frame'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'locker', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'rack', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 }, shelves: { is: 'number', over: 0, or: 4 } }, make: notMade },
  { id: 'sink', faces: ['frame', 'top'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'suit-stand', faces: ['frame', 'pad'], args: { height: { is: 'number', over: 0 } }, make: notMade },
];
