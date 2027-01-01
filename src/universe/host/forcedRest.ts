/**
 * NOBODY IS THERE AND SOMETHING STILL MOVES. A universe with nobody in it comes to rest by itself: what flies ends on the
 * ground, what coasts is a row, what stands falls asleep. A module that never settles, a wreck that rocks on a stone for
 * ever, or a ship on an orbit through the last of the air keeps its island stepping and the server up with it, for nobody.
 * Whoever paces a host has it looked at while nobody is connected (`Restless`), and what goes on for longer than any of that
 * takes is put to rest, each by its own time:
 *
 *   on the ground or afloat   held where it is, as if it had fallen asleep there
 *   coasting                  a row on its orbit, like every other
 *   still in the air          a row where it is, whose flight goes on when somebody is there (`fates.fatesGoOn`): it is never
 *                             held on the ground it does not touch
 *
 * WHAT STANDS ON A DECK UNDER WAY goes where that goes, and is put to rest with it and never alone: held on the ground by itself it
 * would hang there in the air while the ship moves on.
 */
import type { Island } from '@/sim/island';
import { moduleMoving } from '@/sim/modules';
import { anyEngineBurning } from '@/sim/modules/engine';
import { landed, structureOf, type Vessel } from '@/sim/vessel';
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
  /** For how long it had moved with nobody there, s. */
  movedS: number;
  /** Where it is now: held on its body, on its orbit, in the air until somebody is there, or, a piece that would not come down, gone. */
  now: 'held' | 'coasting' | 'waiting' | 'removed';
}

/** How long, with nobody there, a vessel may be restless while it is not in flight, and how long it may move at all, s. */
export interface RestLimits {
  restS: number;
  allS: number;
}

/** A vessel that leaves the ground, or its island, for less than this has not left it: it rocks, or it hops, ms. */
const HOP_MS = 60_000;

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const carriers = (v: Vessel, kind: string): string[] => v.parts.filter((p) => p.modules.some((m) => m.type === kind)).map((p) => p.instanceId);

/** What keeps a member from resting. */
export function restlessBy(island: Island, v: Vessel): Pick<ForcedRest, 'cause' | 'module' | 'parts'> {
  const cause = island.integrationCause(v.id);
  const module = cause !== null && carriers(v, cause).length > 0 ? cause : moduleMoving(structureOf(v));
  return { cause: cause ?? 'none of its own', module, parts: module === null ? [] : carriers(v, module) };
}

/** A member leaves its island where it is; `down`: it is held there already (`UniverseHost.still`). */
export const restHere = (host: Pick<UniverseHost, 'park'>, h: HostedIsland, id: string, down: boolean): Exclude<ForcedRest['now'], 'removed'> | false => (down ? host.park(h, id) && 'held' : host.park(h, id) ? 'coasting' : host.park(h, id, true) && 'waiting');

export const onGround = (v: Vessel): boolean => landed(v) || v.contact.anyContact || v.contact.waterSubmersion > 0;

const burns = (v: Vessel): boolean => v.thrust > 0 || anyEngineBurning(v);

/** Its flight ends by itself: it burns, or it is on its way through the air or down to the ground. */
function inFlight(host: UniverseHost, h: HostedIsland, v: Vessel): boolean {
  if (burns(v)) return true;
  if (onGround(v)) return false;
  const cause = h.island.integrationCause(v.id);
  return cause === 'terrain' || cause === 'entry' || host.inAir(h.island.bodyId, h.island.stateOf(v.id)!.r, h.island.ut);
}

/** What moves with nobody there: up-time since when, since when it is not in flight (null: it is), and when each was last seen, ms. */
interface Moving {
  since: number;
  downSince: number | null;
  downAt: number;
  seenAt: number;
}

export class Restless {
  private readonly moving = new Map<string, Moving>();

  /** Somebody is there: whatever moves when they have left is counted from then. */
  forget(): void {
    this.moving.clear();
  }

  /** A look at everything that moves, some seconds after the last one; what has moved for too long is put to rest, and handed back. */
  look(host: UniverseHost, limits: RestLimits): ForcedRest[] {
    const { u } = host;
    const out: ForcedRest[] = [];
    for (const h of [...host.islands.values()].sort((a, b) => byId(a.id, b.id))) {
      const all: { v: Vessel; down: boolean; why: Omit<ForcedRest, 'now'> }[] = [];
      // (A copy stands elsewhere and goes back there with its island.)
      const isHere = (v: Vessel): boolean => u.islands.get(h.id)?.vessels.has(v.id) === true;
      const aboard = new Map<string, Vessel[]>();
      for (const { vessel } of h.island.members) {
        const on = h.island.ridesOn(vessel.id);
        if (on !== null) aboard.set(on, [...(aboard.get(on) ?? []), vessel]);
      }
      const riders = new Set([...aboard.values()].flat());
      for (const m of h.island.members) {
        const v = m.vessel;
        if (riders.has(v)) continue;
        const goers = (aboard.get(v.id) ?? []).filter(isHere);
        if (!isHere(v)) continue;
        const flying = inFlight(host, h, v) || goers.some(burns);
        const w = this.seen(v.id, u.up);
        if (!flying) {
          w.downSince ??= u.up;
          w.downAt = u.up;
        } else if (u.up - w.downAt > HOP_MS) w.downSince = null;
        // (A pilot whose link is lost still has their grace.)
        if ([v, ...goers].some((x) => u.pilotsAboard(x.id).length > 0)) continue;
        // (One that has just come down after a long flight has its time to come to rest, but no more than that.)
        const over = (u.up - w.since) / 1000 - limits.allS;
        const due = over >= limits.restS || (w.downSince === null ? over >= 0 : !flying && u.up - w.downSince >= limits.restS * 1000);
        if (!due) continue;
        const down = onGround(v);
        for (const x of [v, ...goers]) all.push({ v: x, down, why: { vesselId: x.id, name: x.name, ...restlessBy(h.island, x), movedS: Math.round((u.up - w.since) / 1000) } });
      }
      if (all.length === 0) continue;
      host.still(h, all.filter((x) => x.down).map((x) => x.v.id));
      for (const { v, down, why } of all) {
        const now = restHere(host, h, v.id, down);
        // (Debris in the air has only left its island: it is looked at below.)
        if (now !== false && u.vessels.get(v.id)?.status !== 'reduced') out.push({ ...why, now });
      }
    }
    for (const id of [...u.clocks.values()].flatMap((c) => [...c.vessels]).sort(byId)) {
      const rec = u.vessels.get(id);
      if (rec?.status !== 'reduced') continue;
      const w = this.seen(id, u.up);
      if (u.up - w.since < limits.allS * 1000) continue;
      u.remove(id, 'lost', true);
      out.push({ vesselId: id, name: rec.crafts[0]?.name ?? id, cause: 'falls', module: null, parts: [], movedS: Math.round((u.up - w.since) / 1000), now: 'removed' });
    }
    for (const [id, w] of this.moving) if (u.up - w.seenAt > HOP_MS) this.moving.delete(id);
    host.settle();
    return out;
  }

  private seen(vesselId: string, up: number): Moving {
    let w = this.moving.get(vesselId);
    if (!w || up - w.seenAt > HOP_MS) this.moving.set(vesselId, (w = { since: up, downSince: null, downAt: -Infinity, seenAt: up }));
    w.seenAt = up;
    return w;
  }
}
