/** A place with ground of its own (src/terrain/region.ts) for tests: its heights from a function, and an authority whose tiles are late. */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainLoadResult } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { encodeRings, GroundRings, placeAxes, RING_POINTS, ringDirection, ringSpacing } from '@/core/packs';
import type { TerrainAuthority } from '@/terrain';
import { flatTerrain } from '../unit/session/fixtures';

const HALF = 48;
const RINGS = 7;

/** How far from its middle such a place is the ground itself, m. */
export const FIRM = 200;

/** What the small file of a place holds. */
export function ringsContent(defs: DefLibrary, body: string, up: Vec3, height: (dir: Vec3) => number, firm = FIRM) {
  const { radius } = defs.bodies[body]!;
  const axes = placeAxes(up);
  const rings = Array.from({ length: RINGS }, (_, k) => {
    const cell = ringSpacing(HALF, k);
    const from = -HALF * 3 ** k;
    const heights = Array.from({ length: RING_POINTS ** 2 }, (_h, i) => height(ringDirection(up, axes, radius, from + (i % RING_POINTS) * cell, from + Math.floor(i / RING_POINTS) * cell)));
    return { heights, classes: heights.map(() => 0) };
  });
  const entry = { kind: 'rings' as const, id: 'ground', body, centre: [up.x, up.y, up.z] as [number, number, number], radius, half: HALF, n: RING_POINTS as 97, rings: RINGS, classes: [defs.surfaces.default], firm };
  return { entry, bytes: encodeRings(rings) };
}

/** The ground of a place, as it is once its file has come. */
export function firmPlace(defs: DefLibrary, body: string, up: Vec3, height: (dir: Vec3) => number, firm = FIRM): GroundRings {
  const { entry, bytes } = ringsContent(defs, body, up, height, firm);
  return new GroundRings({ ...entry, hash: '', at: 0, bytes: bytes.length }, bytes);
}

/** An authority that has nothing of any body until `come`, and answers no question before that. 'stable': only what the stable surface is made of has come. */
export class LateTiles {
  private here: false | 'stable' | 'all' = false;
  private readonly waiting: { only: unknown; go: () => void }[] = [];
  readonly terrain: TerrainAuthority;

  constructor(defs: DefLibrary, height: (body: string, dir: Vec3) => number) {
    const known = (body: string, dir: Vec3): number => {
      if (!this.here) throw new Error(`the ground of ${body} was read before it was there`);
      return height(body, dir);
    };
    const later = (only?: unknown): Promise<TerrainLoadResult> => new Promise((resolve) => void (this.waiting.push({ only, go: () => resolve({ ok: true }) }), this.answer()));
    this.terrain = {
      ...flatTerrain(defs),
      bodyLoaded: () => this.here !== false,
      loadBody: () => later('stable'),
      loadDisc: (_body: string, _dir: Vec3, _radius: number, _slot: string, only?: unknown) => later(only),
      ensureLoaded: () => later().then(() => undefined),
      regional: () => true,
      heightAt: known,
      stableHeightAt: known,
      elevationRange: (body: string) => ({ min: defs.bodies[body]!.terrain!.minElevation, max: defs.bodies[body]!.terrain!.maxElevation }),
      stableSurfaceBoundAt: (body: string, dir: Vec3) => (known(body, dir), 0),
      stableSurfaceBound: () => (this.here ? 0 : 1e4),
      normalAt: (body: string, dir: Vec3) => (known(body, dir), v3.normalize(dir)),
      surfaceKind: (body: string, dir: Vec3) => (known(body, dir), 'land' as const),
      rocksNear: () => [],
      residency: () => ({ residentLevel: 0, availableLevel: 1, effectiveLevel: 0, complete: this.here === 'all' }),
    } as unknown as TerrainAuthority;
  }

  come(what: 'stable' | 'all' = 'all'): void {
    this.here = what;
    this.answer();
  }

  private answer(): void {
    for (const w of this.waiting.splice(0)) if (this.here === 'all' || (this.here === 'stable' && w.only === 'stable')) w.go();
      else this.waiting.push(w);
  }
}
