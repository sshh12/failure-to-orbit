/** Take a seat, a helm, a bed. The word on the button comes from what the station steers. */
import { notYet } from './notYet';

export const sit = notYet({ verb: 'sit', priority: 0.3, hold: 0, say: 'Sit', icon: 'sit', predict: 'now' });
