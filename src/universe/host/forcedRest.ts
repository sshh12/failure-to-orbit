/**
 * NOBODY IS THERE AND SOMETHING STILL MOVES. A universe with nobody in it comes to rest by itself: what flies ends on the
 * ground, what coasts is a row, what stands falls asleep. A module that never settles, or a wreck that rocks on a stone for
 * ever, keeps its island stepping and the server up with it, all night, for nobody. Whoever paces a host calls this when
 * nobody has been connected for longer than any of that takes: such a vessel is put to rest where it is, as if it had
 * fallen asleep there. What still flies is left to end its flight, unless `everything` is said.
 */
import type { Island, IslandMember } from '@/sim/island';
import { structureOf, type Vessel } from '@/sim/vessel';
import { anyEngineBurning } from '@/sim/vessel/modules/engine';
import { moduleMoving } from '@/sim/vessel/modules/registry';
import type { HostedIsland, UniverseHost } from '../host';

/** A vessel that was put to rest, and what had kept it moving: for the operator. */
export interface ForcedRest {
  vesselId: string;
  name: string;
  /** Why its island stepped it (`Island.integrationCause`), or that nothing of its own did. */
  cause: string;
  /** The kind of module that acts or moves by itself, and the parts that carry one; null when it is none's doing. */
  module: string | null;
  parts: string[];
  /** Where it is now: held on its body, on its orbit, or, a piece that would not come down, gone. */
  now: 'held' | 'coasting' | 'removed';
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const carriers = (v: Vessel, kind: string): string[] => v.parts.filter((p) => p.modules.some((m) => m.type === kind)).map((p) => p.instanceId);

/** What keeps a member from resting. */
export function restlessBy(island: Island, v: Vessel): Pick<ForcedRest, 'cause' | 'module' | 'parts'> {
  const cause = island.integrationCause(v.id);
  const module = cause !== null && carriers(v, cause).length > 0 ? cause : moduleMoving(structureOf(v));
  return { cause: cause ?? 'none of its own', module, parts: module === null ? [] : carriers(v, module) };
}

const onGround = (v: Vessel): boolean => v.hold !== null || v.contact.anyContact || v.contact.waterSubmersion > 0;

const isInAir = (host: UniverseHost, h: HostedIsland, v: Vessel): boolean => host.inAir(h.island.bodyId, h.island.stateOf(v.id)!.r, h.island.ut);

/** Its flight ends by itself: it burns, or it is on its way through the air or down to the ground. */
function inFlight(host: UniverseHost, h: HostedIsland, v: Vessel): boolean {
  if (v.thrust > 0 || anyEngineBurning(v)) return true;
  if (onGround(v)) return false;
  const cause = h.island.integrationCause(v.id);
  return cause === 'terrain' || cause === 'entry' || isInAir(host, h, v);
}

function putToRest(host: UniverseHost, h: HostedIsland, m: IslandMember): ForcedRest | null {
  const v = m.vessel;
  const why = { vesselId: v.id, name: v.name, ...restlessBy(h.island, v) };
  if (!onGround(v) && !isInAir(host, h, v) && host.park(h, v.id, false)) return { ...why, now: 'coasting' };
  // (On the ground; or in the air, or at the end of a conic the directory lets nobody coast on: it is held there.)
  return host.park(h, v.id, true) ? { ...why, now: 'held' } : null;
}

export function forceRest(host: UniverseHost, everything = false): ForcedRest[] {
  const { u } = host;
  const out: ForcedRest[] = [];
  for (const h of [...host.islands.values()].sort((a, b) => byId(a.id, b.id))) {
    for (const m of h.island.members.slice()) {
      const id = m.vessel.id;
      // (A copy stands elsewhere and goes back there with its island. A pilot whose link is lost still has their grace.)
      if (!u.islands.get(h.id)?.vessels.has(id) || u.pilotsAboard(id).length > 0) continue;
      if (!everything && inFlight(host, h, m.vessel)) continue;
      const rested = putToRest(host, h, m);
      if (rested) out.push(rested);
    }
  }
  if (everything) {
    for (const rec of [...u.vessels.values()].filter((r) => r.status === 'reduced').sort((a, b) => byId(a.id, b.id))) {
      u.remove(rec.id, 'lost', true);
      out.push({ vesselId: rec.id, name: rec.crafts[0]?.name ?? rec.id, cause: 'falls', module: null, parts: [], now: 'removed' });
    }
  }
  host.settle();
  return out;
}
