import type { ShipRecord } from './contracts/net';
import type { ClientStores } from './contracts/session';

/** The ships an account can go to from its menu: its own, then the one of another owner it still sits in. */
export function shipsToFly(stores: Pick<ClientStores, 'ships' | 'borrowed'>): readonly ShipRecord[] {
  const borrowed = stores.borrowed?.get() ?? null;
  return borrowed === null ? stores.ships.get() : [...stores.ships.get(), borrowed];
}
