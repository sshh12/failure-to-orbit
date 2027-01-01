/** Hands on a thing in reach, such as a door, a ladder or a seat: whoever is here as a person does it, on their feet or from a seat. */
import { type ActionHandler, notYet } from './types';

export const use: ActionHandler = {
  ...notYet('use'),
  byHand: (hands, _def, arg) => (arg.kind === 'use' ? hands.use(arg.key, arg.verb, arg.item) : 'Not what this button takes'),
};
