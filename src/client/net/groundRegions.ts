/**
 * THE STABLE SURFACE WHERE THIS PAGE'S CRAFT CAN MEET IT. A page may hold the resident pyramid of a body whole only in
 * its coarsest levels (`TerrainProvider.regional`); the finer ones, which the server has everywhere, are then held
 * round the craft that is flown and round the place it is predicted to come down. There the page and the server stand
 * on the same surface. Elsewhere the page has a coarser one, which only a forecast can read; it is made again when the
 * ground there is in.
 *
 * The seat of a craft waits for the ground round it (`pending`). A craft on its way finds the next region in: one is
 * asked for a long way before the craft leaves the one it is in.
 */
import type { TerrainProvider } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';

/** The ground held round a place, m, and how far the place may move before it is held round the new one. */
export const REGION_RADIUS = 600_000;
const REGION_REFRESH = 250_000;
/** Higher than this above the body's radius a craft needs no ground of its own, m. */
export const REGION_CEILING = 200_000;
/** Looks between two askings of ground that could not be had. */
const RETRY_LOOKS = 120;

interface Region {
  bodyId: string;
  dir: Vec3;
  /** Where the place is now. */
  at: Vec3;
  state: 'loading' | 'in' | 'failed';
  answered: Promise<void>;
  looks: number;
}

let made = 0;

export class GroundRegions {
  private readonly name = `ground-${++made}`;
  private readonly regions = new Map<string, Region>();

  constructor(
    private readonly terrain: TerrainProvider,
    private readonly radiusOf: (bodyId: string) => number,
  ) {}

  /** What `slot` is about now: a place of a body, or none. */
  keep(slot: string, place: { bodyId: string; dir: Vec3 } | null): void {
    const held = this.regions.get(slot);
    if (place === null || !this.terrain.regional?.(place.bodyId)) {
      if (held) this.drop(slot);
      return;
    }
    if (held && held.bodyId === place.bodyId && v3.angle(held.dir, place.dir) * this.radiusOf(place.bodyId) <= REGION_REFRESH) {
      held.at = { ...place.dir };
      if (held.state !== 'failed' || ++held.looks < RETRY_LOOKS) return;
    }
    const region: Region = { bodyId: place.bodyId, dir: { ...place.dir }, at: { ...place.dir }, state: 'loading', answered: Promise.resolve(), looks: 0 };
    this.regions.set(slot, region);
    region.answered = this.terrain.loadDisc(place.bodyId, place.dir, REGION_RADIUS, `${this.name}/${slot}`, 'stable').then(
      (r) => void (region.state = r.ok ? 'in' : 'failed'),
      () => void (region.state = 'failed'),
    );
  }

  /** The answer the ground of `slot` waits for; null when it is in, or cannot be had now, or a place's own ground stands in for it. */
  pending(slot: string): Promise<void> | null {
    const region = this.regions.get(slot);
    return region?.state === 'loading' && !this.terrain.standsIn?.(region.bodyId, region.at) ? region.answered : null;
  }

  private drop(slot: string): void {
    this.regions.delete(slot);
    this.terrain.release(`${this.name}/${slot}`);
  }

  dispose(): void {
    for (const slot of [...this.regions.keys()]) this.drop(slot);
  }
}
