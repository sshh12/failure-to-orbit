/** Bodies from sections: hulls, fuselages, car bodies, limbs, helmets. */
import { notMade, type PieceDef } from './schema';

export const loftPieces: readonly PieceDef[] = [
  { id: 'loft', faces: ['side', 'top', 'cap'], args: { sections: { is: 'rows', size: 5 }, axis: { is: 'word', of: ['x', 'y', 'z'], or: 'y' }, caps: { is: 'flag', or: true }, smooth: { is: 'number', or: 0 } }, make: notMade },
];
