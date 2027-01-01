/** What a player reads of what is shared: whose a thing is, who it can be given to, and which ships they can fly. */
import type { Owned, Use } from './contracts/assembly';
import type { OwnerId } from './contracts/ids';
import type { ShipRecord } from './contracts/net';
import type { ClientStores, CrewsState } from './contracts/session';
import { crewView, mayUse } from './rights';

/** The ships an account can take the seat of: its own, then what it shares. */
export const flyableShips = (stores: Pick<ClientStores, 'ships' | 'sharedShips'>): ShipRecord[] => [...stores.ships.get(), ...(stores.sharedShips?.get() ?? []).map((s) => s.ship)];

/** The ships that are the account's or belong to a crew of its own: what it left waiting, whoever of them flew it last. */
export function ownShips(stores: Pick<ClientStores, 'ships' | 'sharedShips' | 'crews'>): ShipRecord[] {
  const crews = stores.crews?.get()?.mine ?? [];
  return [...stores.ships.get(), ...(stores.sharedShips?.get() ?? []).filter((s) => crews.some((c) => c.id === s.ownerId)).map((s) => s.ship)];
}

/** "Yours", "ANN's", or the name of a crew of the player's. */
export function whose(owner: OwnerId, crews: CrewsState): string {
  if (owner === crews.me) return 'Yours';
  const crew = crews.mine.find((c) => c.id === owner);
  if (crew) return crew.name;
  const name = crews.names.get(owner);
  return name === undefined ? 'Somebody else\'s' : `${name}'s`;
}

/** The player may do it, as the server judges it; a button that cannot be pressed says `whose` the thing is instead. */
export const mayDo = (thing: Owned, act: Use, crews: CrewsState): boolean => mayUse(crews.me, thing, act, crewView(crews.mine));

/** Who the player can make the owner of something: themselves, or a crew of theirs. */
export const ownerChoices = (crews: CrewsState): { owner: OwnerId; name: string }[] => [{ owner: crews.me, name: 'Me' }, ...crews.mine.map((c) => ({ owner: c.id, name: c.name }))];
