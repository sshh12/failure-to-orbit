/** Take propellant from linked tanks, give it, stop. */
import { notYet } from './notYet';

export const fuel = notYet({ verb: 'fuel', priority: 0.5, hold: 0, say: 'Fuel', icon: 'fuel', predict: 'none' });
