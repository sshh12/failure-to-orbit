import type { PersonId } from './ids';

/** Back to the live clock. It names nothing: who comes home is worked out by the server. */
export type HomeRequest = { kind: 'home' };

/** people: somebody walks where it would stand; it is tried again every 3 s as long as they wait. notYours: no `take` on the carrier. */
export type HomeRefusal = 'moving' | 'notClosedOrbit' | 'inAir' | 'busy' | 'othersAboard' | 'notYours' | 'blocked' | 'people' | 'soon';

/** What the directory tells the host (an effect of its own, ordered between the closing of the old island and the opening of the new). */
export interface HomeEffect {
  kind: 'home';
  /** Everything that must go together: all, or none. */
  vesselIds: string[];
  personIds: PersonId[];
  /** Head before, live tick after; every tick kept with the vessel moves by the difference. */
  from: number;
  to: number;
}
