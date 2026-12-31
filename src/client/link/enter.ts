/** COMING INTO THE WORLD, in the words of the menus and in the wire's: a launch and a seat are both one request to `enter`. */
import type { SeatResult, SpawnRequest } from '@/core/contracts/session';
import type { EnterRequest } from '@/core/contracts/things';
import type { EnteredMessage } from '@/core/contracts/wire';

/** What a launch says of its craft beside where they stand, in both words. */
const saidOf = ({ owner, access, load }: Pick<SpawnRequest, 'owner' | 'access' | 'load'>): Pick<SpawnRequest, 'owner' | 'access' | 'load'> => ({ ...(owner !== undefined ? { owner } : {}), ...(access ? { access } : {}), ...(load ? { load } : {}) });

/** A vehicle from a pad, with the player in it. */
export const launchOf = (r: SpawnRequest): EnterRequest => ({ kind: 'craft', vehicle: r.vehicleId, site: r.site, pad: r.pad === '' ? null : r.pad, slot: r.slot, name: r.name, ...saidOf(r) });

/** The launch a request is, for the queue the menus show; null: it launches nothing. */
export const spawnOf = (r: EnterRequest): SpawnRequest | null => (r.kind === 'craft' ? { vehicleId: r.vehicle, site: r.site, pad: r.pad ?? '', slot: r.slot, name: r.name, ...saidOf(r) } : null);

/** The answer as whoever asked for a seat reads it. `vesselOf`: the vessel a craft is part of now. */
export function seatOf(result: EnteredMessage['result'], vesselOf: (craft: string) => string): SeatResult {
  if (result.ok) return result.craft === null ? { ok: false, reason: 'You are not aboard a craft', alternative: null } : { ok: true, vesselId: vesselOf(result.craft), clockId: result.clockId };
  const instead = result.instead?.kind === 'craft' && result.instead.pad !== null ? result.instead : null;
  return { ok: false, reason: result.reason, alternative: instead === null ? null : { site: instead.site, pad: instead.pad!, slot: instead.slot } };
}
