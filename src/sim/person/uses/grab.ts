/** Hold a rail, where nothing holds the feet. */
import { notYet } from './notYet';

export const grab = notYet({ verb: 'grab', priority: 0.2, hold: 0, say: 'Grab', icon: 'grab', predict: 'now' });
