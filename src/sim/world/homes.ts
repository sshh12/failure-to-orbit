/**
 * THE WORLD'S THINGS AT HOME, AS WHAT PEOPLE STAND ON. Nobody is at the levers of a ship on its route or of a vehicle on its stand, and
 * no island has it: it is where the roster says at every tick, and built as its file says. That is all that feet need.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Motion } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import type { Vec3 } from '@/core/math/vec3';
import { assembleVessel, type Vessel } from '../vessel/public';
import type { WorldRoster } from './roster';

/** What an island asks of them (`IslandDeps.homes`). */
export interface Homes {
  /** Those with something within `reach` of a point of a body, in the axes that turn with it. */
  near(body: string, p: Vec3, reach: number, tick: number): readonly CraftId[];
  /** Where it is, in the axes that turn with its body; null: it is not at home. */
  at(craft: CraftId, tick: number): (Motion & { body: string }) | null;
  /** How it is built, everything on it at rest: to be looked at only, and one for all of its kind. Null: it is none of the world's. */
  built(craft: CraftId): Vessel | null;
}

export class RosterHomes implements Homes {
  private readonly kinds = new Map<string, Vessel>();

  constructor(
    private readonly defs: DefLibrary,
    private readonly roster: WorldRoster,
  ) {}

  near(body: string, p: Vec3, reach: number, tick: number): readonly CraftId[] {
    return this.roster.near(body, p, reach, tick).map((x) => x.craft);
  }

  at(craft: CraftId, tick: number): (Motion & { body: string }) | null {
    const slot = this.roster.find(craft);
    return slot?.state === 'home' ? this.roster.homeInBody(slot.entry, slot.k, tick) : null;
  }

  built(craft: CraftId): Vessel | null {
    const slot = this.roster.find(craft);
    if (slot === null) return null;
    const { vehicle } = this.defs.world!.roster[slot.entry]!;
    let vessel = this.kinds.get(vehicle);
    if (vessel === undefined) this.kinds.set(vehicle, (vessel = assembleVessel(this.defs, vehicle)));
    return vessel;
  }
}
