/** Get up from the own station. */
import { notYet } from './notYet';

export const leave = notYet({ verb: 'leave', priority: 0, hold: 0, say: 'Leave', icon: 'leave', predict: 'now' });
