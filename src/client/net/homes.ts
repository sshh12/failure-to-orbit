/** The world's things at home, for whoever walks: the page has them where the server's islands do, by the same formula and what the server told. */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Motion } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { RosterSlot } from '@/core/contracts/things';
import type { Vec3 } from '@/core/math/vec3';
import type { Vessel } from '@/sim/vessel';
import { type Homes, RosterHomes } from '@/sim/world/homes';
import { WorldRoster } from '@/sim/world/roster';

export interface HomesSource {
  readonly defs: DefLibrary;
  readonly terrain: TerrainProvider;
  /** What the server told of the `k`th thing of an entry; null: it is at home. */
  slot(entry: string, k: number): RosterSlot | null;
}

/** Made when somebody first asks: a page that only flies has none. */
export class PageHomes implements Homes {
  private made: Homes | null = null;

  constructor(private readonly from: HomesSource) {}

  private get homes(): Homes {
    const { defs, terrain, slot } = this.from;
    return (this.made ??= new RosterHomes(defs, new WorldRoster(defs, { slot, ground: (body, dir) => (terrain.residency(body, dir).complete ? terrain.heightAt(body, dir) : null), settlement: () => null })));
  }

  near(body: string, p: Vec3, reach: number, tick: number): readonly CraftId[] {
    return this.homes.near(body, p, reach, tick);
  }

  at(craft: CraftId, tick: number): (Motion & { body: string }) | null {
    return this.homes.at(craft, tick);
  }

  built(craft: CraftId): Vessel | null {
    return this.homes.built(craft);
  }
}
