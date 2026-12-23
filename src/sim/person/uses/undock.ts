/** From the seat: let go of what the craft is docked to. */
import { notYet } from './notYet';

export const undock = notYet({ verb: 'undock', priority: 0.1, hold: 0.6, say: 'Undock', icon: 'undock', predict: 'none' });
