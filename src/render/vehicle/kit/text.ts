/** Letters and numbers laid into a surface. */
import { notMade, type PieceDef } from './schema';

export const textPieces: readonly PieceDef[] = [
  { id: 'text', faces: ['mark'], args: { text: { is: 'text' }, height: { is: 'number', over: 0 } }, make: notMade },
];
