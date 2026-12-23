/** A door, a hatch: open, or shut. */
import { notYet } from './notYet';

export const open = notYet({ verb: 'open', priority: 0.2, hold: 0, say: 'Open', icon: 'open', predict: 'now' });
