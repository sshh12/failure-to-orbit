/** Panes, canopies and domes with their frames. */
import { notMade, type PieceDef } from './schema';

export const glassPieces: readonly PieceDef[] = [
  { id: 'pane', faces: ['glass', 'frame'], args: { size: { is: 'numbers', size: 3 } }, make: notMade },
  { id: 'canopy', faces: ['glass', 'frame'], args: { sections: { is: 'rows', size: 5 } }, make: notMade },
  { id: 'dome', faces: ['glass', 'frame'], args: { radius: { is: 'number', over: 0 }, ribs: { is: 'number', or: 0 } }, make: notMade },
];
