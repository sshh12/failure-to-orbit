/** ONE'S OWN BODY ON FOOT, as the replica carries it along: stepped after its vessels, held against the server's word. */
import type { PersonKeyMessage } from '@/core/contracts/wire';
import type { Island, IslandDeps } from '@/sim/island';

export interface OwnBody {
  /** The island stands at `tick`, a control tick: the body takes its step over what the vessels did. A replay says ticks again. */
  step(tick: number): void;
  /** The server's word on the body at a tick; every input of the player stamped up to there has its answer. */
  judge(key: PersonKeyMessage): void;
}

/** What a body on foot stands in. */
export interface OwnBodyWorld {
  accountId: string;
  deps: IslandDeps;
  /** The island the replica holds now; null: none. */
  island(): Island | null;
}

/** The body of a session's player; null: they are carried by their craft alone. */
export const ownBodyFor = (_world: OwnBodyWorld): OwnBody | null => null;
