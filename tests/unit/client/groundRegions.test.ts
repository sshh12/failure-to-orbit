/**
 * The ground of a page that does not hold its planet whole (src/client/net/groundRegions.ts, `TerrainProvider.regional`),
 * on the baked tiles: round the craft it is the server's to the bit, it follows the craft before the craft leaves it, and
 * a seat waits for it and for no more than it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { GroundRegions, REGION_RADIUS } from '@/client/net/groundRegions';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TileSource } from '@/core/contracts/terrain';
import { padLocationOf } from '@/core/defs/sites';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibrary } from '../../../tools/sim/realWorld';
import { hasTiles } from '../sim-island/lazyGround';

const BANDS = [1, 1000, 20_000];

describe.skipIf(!hasTiles('earth', 'moon'))('a page that holds the ground round its craft', () => {
  let defs: DefLibrary;
  let server: TerrainAuthority;
  let page: TerrainAuthority;
  let bytes = 0;
  const body = (): string => Object.values(defs.sites)[0]!.bodyId;
  const radius = (): number => defs.bodies[body()]!.radius;
  const at = (site: string): Vec3 => {
    const pad = padLocationOf(defs.sites[site]!);
    return dirFromLatLon((pad.latDeg * Math.PI) / 180, (pad.lonDeg * Math.PI) / 180);
  };
  const east = (dir: Vec3, metres: number): Vec3 => v3.normalize(v3.add(dir, v3.scale(v3.normalize(v3.cross(v3.new(0, 0, 1), dir)), metres / radius())));
  const same = (dir: Vec3): void => {
    for (const band of BANDS) {
      expect(page.stableHeightAt(body(), dir, band)).toBe(server.stableHeightAt(body(), dir, band));
      expect(page.stableSurfaceBoundAt(body(), dir, band)).toBe(server.stableSurfaceBoundAt(body(), dir, band));
    }
  };

  beforeAll(async () => {
    defs = await loadLibrary();
    server = await createRealTerrain(defs, { bodies: [body()], preload: 'all' });
    const counting = (source: TileSource): TileSource => ({
      ...source,
      manifest: (set) => source.manifest(set),
      file: (set, path) => source.file(set, path),
      tile: async (set, layer, key) => {
        const got = await source.tile(set, layer, key);
        bytes += got?.byteLength ?? 0;
        return got;
      },
    });
    page = await createRealTerrain(defs, { bodies: [body()], preload: [], regional: [body()], wrapSource: counting });
  }, 120_000);

  it('answers on the whole body from its coarsest levels, and on the server\'s surface round the craft, for a small part of its bytes', async () => {
    expect(await page.loadBody(body(), 'home')).toEqual({ ok: true });
    const coarse = bytes;
    const regions = new GroundRegions(page, radius);
    const pad = at(Object.keys(defs.sites)[0]!);
    regions.keep('craft', { bodyId: body(), dir: pad });
    expect(regions.pending('craft')).not.toBeNull();
    await regions.pending('craft');
    expect(regions.pending('craft')).toBeNull();
    for (const metres of [0, 1000, 120_000, -400_000, 0.95 * REGION_RADIUS]) same(east(pad, metres));
    expect(bytes - coarse).toBeLessThan(3e6);
    // The other side of the planet: an answer, for a forecast, and never none.
    expect(Number.isFinite(page.stableHeightAt(body(), v3.scale(pad, -1), 1000))).toBe(true);
    regions.dispose();
  });

  it('is ahead of a craft that flies: the ground under it is the server\'s all along the way', async () => {
    const regions = new GroundRegions(page, radius);
    const pad = at(Object.keys(defs.sites)[0]!);
    regions.keep('craft', { bodyId: body(), dir: pad });
    await regions.pending('craft');
    for (let metres = 0; metres < 3_000_000; metres += 50_000) {
      const dir = east(pad, metres);
      regions.keep('craft', { bodyId: body(), dir });
      // (Before what was asked for just now is in: the craft does not wait in flight.)
      same(dir);
      await regions.pending('craft');
    }
    regions.dispose();
  });

  it('is the whole body\'s everywhere once the page has taken the rest', async () => {
    expect(await page.loadDisc(body(), v3.new(1, 0, 0), Infinity, 'whole', 'stable')).toEqual({ ok: true });
    for (let i = 0; i < 200; i++) same(dirFromLatLon(Math.asin(2 * ((i + 0.5) / 200) - 1), i * 2.399963));
    page.release('whole');
  });
});
