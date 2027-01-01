/** A place with ground of its own (src/terrain/region.ts) for tests: its heights from a function, and an authority whose tiles are late. */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainLoadResult } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { encodeRings, GroundRings, placeAxes, RING_POINTS, ringDirection, ringSpacing } from '@/core/packs';
import type { TerrainAuthority } from '@/terrain';
import { flatTerrain } from '../unit/session/fixtures';

const HALF = 48;
const RINGS = 7;

/** What the small file of a place holds. */
export function ringsContent(defs: DefLibrary, body: string, up: Vec3, height: (dir: Vec3) => number) {
  const { radius } = defs.bodies[body]!;
  const axes = placeAxes(up);
  const rings = Array.from({ length: RINGS }, (_, k) => {
    const cell = ringSpacing(HALF, k);
    const from = -HALF * 3 ** k;
    const heights = Array.from({ length: RING_POINTS ** 2 }, (_h, i) => height(ringDirection(up, axes, radius, from + (i % RING_POINTS) * cell, from + Math.floor(i / RING_POINTS) * cell)));
    return { heights, classes: heights.map(() => 0) };
  });
  const entry = { kind: 'rings' as const, id: 'ground', body, centre: [up.x, up.y, up.z] as [number, number, number], radius, half: HALF, n: RING_POINTS as 97, rings: RINGS, classes: [defs.surfaces.default] };
  return { entry, bytes: encodeRings(rings) };
}

/** The ground of a place, as it is once its file has come. */
export function firmPlace(defs: DefLibrary, body: string, up: Vec3, height: (dir: Vec3) => number): GroundRings {
  const { entry, bytes } = ringsContent(defs, body, up, height);
  return new GroundRings({ ...entry, hash: '', at: 0, bytes: bytes.length }, bytes);
}

/** An authority that has nothing of any body until `come`, and answers no question before that. */
export class LateTiles {
  private here = false;
  private readonly waiting: (() => void)[] = [];
  readonly terrain: TerrainAuthority;

  constructor(defs: DefLibrary, height: (body: string, dir: Vec3) => number) {
    const known = (body: string, dir: Vec3): number => {
      if (!this.here) throw new Error(`the ground of ${body} was read before it was there`);
      return height(body, dir);
    };
    const later = (): Promise<TerrainLoadResult> => new Promise((resolve) => (this.here ? resolve({ ok: true }) : void this.waiting.push(() => resolve({ ok: true }))));
    this.terrain = {
      ...flatTerrain(defs),
      bodyLoaded: () => this.here,
      loadBody: later,
      loadDisc: later,
      ensureLoaded: () => later().then(() => undefined),
      regional: () => true,
      heightAt: known,
      stableHeightAt: known,
      stableSurfaceBoundAt: (body: string, dir: Vec3) => (known(body, dir), 0),
      stableSurfaceBound: () => (this.here ? 0 : 1e4),
      normalAt: (body: string, dir: Vec3) => (known(body, dir), v3.normalize(dir)),
      surfaceKind: (body: string, dir: Vec3) => (known(body, dir), 'land' as const),
      rocksNear: () => [],
      residency: () => ({ residentLevel: 0, availableLevel: 1, effectiveLevel: 0, complete: this.here }),
    } as unknown as TerrainAuthority;
  }

  come(): void {
    this.here = true;
    for (const go of this.waiting.splice(0)) go();
  }
}
