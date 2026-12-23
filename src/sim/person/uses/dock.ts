/** From the seat: aim at the port that is near. */
import { notYet } from './notYet';

export const dock = notYet({ verb: 'dock', priority: 0.6, hold: 0, say: 'Dock', icon: 'dock', predict: 'now' });
