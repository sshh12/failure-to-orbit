/**
 * The ground of the net lab: every body a smooth sphere at its reference radius, all of it in memory. The
 * worker-hosted server half and the page's session each make one, so both stand on the same ground (as the
 * client's Node suites do with the flat terrain of tests/unit/session/fixtures.ts, which a page cannot import:
 * it reads the library from disk).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider, TerrainResidency } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';

export function smoothGround(defs: DefLibrary): TerrainProvider {
  const done: TerrainResidency = { residentLevel: 0, availableLevel: 0, effectiveLevel: 0, complete: true };
  return {
    heightAt: (): number => 0,
    stableHeightAt: (): number => 0,
    bodyLoaded: (): boolean => true,
    loadBody: () => Promise.resolve({ ok: true as const }),
    loadDisc: () => Promise.resolve({ ok: true as const }),
    release: (): void => undefined,
    normalAt: (_bodyId: string, dir: Vec3): Vec3 => v3.normalize(dir),
    surfaceKind: (bodyId: string) => {
      const ocean = defs.bodies[bodyId]?.ocean;
      return ocean && 0 < ocean.seaLevel ? 'water' : 'land';
    },
    surfaceAt: () => defs.surfaces.classes[defs.surfaces.default]!,
    ensureLoaded: (): Promise<void> => Promise.resolve(),
    prewarmCollision: (): number => 0,
    residency: (): TerrainResidency => done,
    elevationRange: (bodyId: string) => {
      const t = defs.bodies[bodyId]?.terrain;
      return { min: t ? t.minElevation : 0, max: t ? t.maxElevation : 0 };
    },
    stableSurfaceBound: (): number => 0,
    stableSurfaceBoundAt: (): number => 0,
  };
}
