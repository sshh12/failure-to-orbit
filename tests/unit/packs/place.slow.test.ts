import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { dirToLatLon, latLonToDir } from '@/core/geo/cubeSphere';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { GroundRings, groundPrint, PACK_LIMITS, placeAxes, readPack, RING_POINTS, ringDirection, ringSpacing, type Pack } from '@/core/packs';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { bakePlace, padLooksId, padSpotId, type Spot } from '../../../tools/pack/place';
import { LookStore } from '../../../tools/pack/lookStore';
import type { BakedPack } from '../../../tools/pack/writePack';
import { loadLibrary, tilesRoot } from '../../../tools/sim/realWorld';

const source = createFsTileSource(tilesRoot);
let defs: DefLibrary;
let looks: LookStore;
beforeAll(async () => {
  defs = await loadLibrary();
  looks = new LookStore(defs);
});

/** The packs the place leans on, as if they had been made. */
const others = (): Map<string, Pick<BakedPack, 'hash' | 'br'>> => {
  const some = { hash: 'x', br: { hash: 'y', bytes: 1 } };
  const pads = Object.values(defs.sites).flatMap((s) => padsOf(s).map((p) => `look:${padLooksId(s.id, p.id)}`));
  return new Map([...['kit', ...pads, ...Object.keys(defs.vehicles).map((v) => `look:vehicle:${v}`)].map((of) => [of, some] as const)]);
};

async function made(spot: Spot): Promise<{ baked: BakedPack; pack: Pack; ground: GroundRings; terrain: TerrainAuthority; up: Vec3 }> {
  const set = defs.bodies[spot.body]!.terrain!.tileset;
  const terrain = await createTerrainProvider(defs, source, { bodies: [spot.body], cacheBytes: 768 * 2 ** 20 });
  const baked = await bakePlace(defs, spot, { terrain, manifest: await source.manifest(set), tiles: path.join(tilesRoot, set), looks, packs: others() });
  const file = baked.file.buffer.slice(baked.file.byteOffset, baked.file.byteOffset + baked.file.length) as ArrayBuffer;
  const pack = readPack(file);
  const rings = pack.one('rings')!;
  // Another provider than the baker's: what the game itself stands on.
  const fresh = await createTerrainProvider(defs, source, { bodies: [spot.body], cacheBytes: 768 * 2 ** 20 });
  return { baked, pack, ground: new GroundRings(rings, pack.bytes(rings)), terrain: fresh, up: latLonToDir(spot.latDeg * DEG, spot.lonDeg * DEG) };
}

/** Water no wave or tide lays bare, m. */
const DEEP = 100;

/** The nearest deep water to a launch site, from the ground itself: walking away from it in eight directions. */
async function openSea(): Promise<Spot> {
  const site = Object.values(defs.sites).find((s) => defs.bodies[s.bodyId]!.ocean)!;
  const { radius } = defs.bodies[site.bodyId]!;
  const { latDeg, lonDeg } = site.location;
  const from = latLonToDir(latDeg * DEG, lonDeg * DEG);
  const axes = placeAxes(from);
  const terrain = await createTerrainProvider(defs, source, { bodies: [site.bodyId], cacheBytes: 256 * 2 ** 20 });
  for (let away = 10e3; away < 1000e3; away += 10e3) {
    for (let k = 0; k < 8; k++) {
      const d = ringDirection(from, axes, radius, away * Math.sin((k * Math.PI) / 4), away * Math.cos((k * Math.PI) / 4));
      await terrain.loadDisc(site.bodyId, d, 10, 'search');
      const { lat, lon } = dirToLatLon(d);
      if (terrain.heightAt(site.bodyId, d) < -DEEP) return { id: 'open-sea', body: site.bodyId, latDeg: lat / DEG, lonDeg: lon / DEG };
    }
  }
  throw new Error(`no deep water within 1,000 km of ${site.id}`);
}

describe.skipIf(!fs.existsSync(path.join(tilesRoot, 'earth', 'manifest.json')))('the pack of a place', () => {
  it('of a pad: under a megabyte on the wire, its ground the true one, its tower and tanks where they stand', { timeout: 300_000 }, async () => {
    const site = Object.values(defs.sites)[0]!;
    const pad = padsOf(site)[0]!;
    const at = padLocationOf(site, pad.id);
    const { baked, pack, ground, terrain, up } = await made({ id: padSpotId(site.id, pad.id), body: site.bodyId, latDeg: at.latDeg, lonDeg: at.lonDeg });
    expect(baked.br.bytes).toBeLessThan(PACK_LIMITS.place);
    const { radius } = defs.bodies[site.bodyId]!;
    const axes = placeAxes(up);

    // Every point of the grids one can stand on, against the ground the game stands on.
    await terrain.ensureLoaded(site.bodyId, up, 650, 'test');
    for (let k = 0; k < 3; k++) {
      const [cell, half] = [ringSpacing(ground.entry.half, k), ground.entry.half * 3 ** k];
      let worst = 0;
      for (let i = 0; i < RING_POINTS ** 2; i++) {
        const d = ringDirection(up, axes, radius, (i % RING_POINTS) * cell - half, Math.floor(i / RING_POINTS) * cell - half);
        worst = Math.max(worst, Math.abs(ground.heights[k]![i]! - terrain.heightAt(site.bodyId, d)));
      }
      expect(worst, `ring ${k}, m`).toBeLessThan(0.03);
    }

    // Each structure of the pad stands as high over the pad as its file says.
    const stand = pack.one('stand')!;
    const own = stand.list.filter((s) => s.look.startsWith(`structure:${padSpotId(site.id, pad.id)}/`));
    expect(own.length).toBeGreaterThan(pad.structures.length * 0.7);
    for (const s of own) {
      const [e, n, h] = pad.structures[Number(s.look.split('/').at(-1))]!.offsetEnu;
      expect(Math.hypot(s.p[0] - e, s.p[2] + n), s.look).toBeLessThan(0.1);
      expect(s.p[1] + stand.height - (at.padElevation as number) - h, s.look).toBeCloseTo(0, 1);
      expect(pack.all('mesh').some((m) => m.look === s.look), s.look).toBe(true);
    }

    // It says what ground it is of: a page with other tiles does not stand on it.
    const { contentHash } = await source.manifest(defs.bodies[site.bodyId]!.terrain!.tileset);
    expect(pack.header.made.ground).toBe(groundPrint(defs, site.bodyId, contentHash));
    expect(pack.header.made.ground).not.toBe(groundPrint(defs, site.bodyId, 'another bake'));
  });

  it('of a spot on the open sea: under a megabyte, and its ground is the sea floor', { timeout: 300_000 }, async () => {
    const { baked, pack, ground, terrain, up } = await made(await openSea());
    expect(baked.br.bytes).toBeLessThan(PACK_LIMITS.place);
    await terrain.loadDisc(pack.one('rings')!.body, up, 10, 'test');
    const floor = terrain.heightAt(pack.one('rings')!.body, up);
    expect(floor).toBeLessThan(-DEEP);
    expect(Math.abs(ground.heightAt(up)! - floor)).toBeLessThan(0.03);
    expect(pack.one('image', 'ground')!.layers).toBe(ground.entry.rings);
  });
});
