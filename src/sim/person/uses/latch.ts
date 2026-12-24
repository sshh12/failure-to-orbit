/** From the seat: take a load onto the bed or the hook, or set it down. */
import { notYet } from './notYet';

export const latch = notYet({ verb: 'latch', priority: 0.6, hold: 0.3, say: 'Load', icon: 'latch', predict: 'none' });
