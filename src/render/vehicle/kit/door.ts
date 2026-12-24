/** Leaves of doors, hatches and roller doors. */
import { notMade, type PieceDef } from './schema';

export const doorPieces: readonly PieceDef[] = [
  { id: 'door-leaf', faces: ['skin', 'pane'], args: { size: { is: 'numbers', size: 2 }, pane: { is: 'numbers', size: 2, or: [0, 0] } }, make: notMade },
  { id: 'hatch-leaf', faces: ['skin', 'pane'], args: { size: { is: 'numbers', size: 2 }, pane: { is: 'numbers', size: 2, or: [0, 0] } }, make: notMade },
  { id: 'roller-door', faces: ['skin', 'pane'], args: { size: { is: 'numbers', size: 2 }, pane: { is: 'numbers', size: 2, or: [0, 0] } }, make: notMade },
];
