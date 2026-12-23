/** A deck in tiles with its painted lines laid in. */
import { notMade, type PieceDef } from './schema';

export const deckPieces: readonly PieceDef[] = [
  { id: 'deck', faces: ['top', 'side', 'under', 'mark'], args: { outline: { is: 'rows', size: 2 }, holes: { is: 'outlines', or: [] }, thick: { is: 'number', over: 0 }, marks: { is: 'outlines', or: [] } }, make: notMade },
];
