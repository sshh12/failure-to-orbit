/**
 * The shipped places, routes and stands on the baked ground: whoever begins there stands on something, and no ship runs aground.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { v3, type Vec3 } from '@/core/math/vec3';
import { WorldRoster, type Spot } from '@/sim/world/roster';
import { layRoute, sailing, sailingAt } from '@/sim/world/route';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';

const TILES = path.resolve('data/tiles');
/** Steeper than this a parked thing begins to creep and a person looks for a hold, rise over run. */
const STEEP = 0.12;
/** The deepest keel that sails a route, with water to spare, m. */
const KEEL = 15;

describe.skipIf(!existsSync(path.join(TILES, 'earth/manifest.json')))('the places and routes that are shipped', () => {
  let defs: DefLibrary;
  let ground: TerrainAuthority;
  const load = async (body: string, dir: Vec3, r: number): Promise<void> => {
    expect((await ground.loadDisc(body, dir, r, 'test')).ok).toBe(true);
  };

  beforeAll(async () => {
    defs = await loadDefs(fsDefSource());
    const { places, routes } = defs.world!;
    const bodies = new Set([...Object.values(places).flatMap((p) => ('body' in p.frame ? [p.frame.body] : [])), ...Object.values(routes).map((r) => r.body)]);
    ground = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: [...bodies], fieldAtLoad: false });
  }, 120_000);

  it('every spot ashore is on ground that is dry and level enough to stand on, every one afloat has water under it', async () => {
    const nowhere = new WorldRoster(defs, { slot: () => null, settlement: () => null, ground: () => null });
    const roster = new WorldRoster(defs, { slot: () => null, settlement: () => null, ground: (body, dir) => ground.heightAt(body, dir) });
    for (const place of Object.values(defs.world!.places)) {
      for (let i = 0; i < place.spots.count; i++) {
        const before = nowhere.spot(place, i);
        if (!('unloaded' in before)) continue;
        const { body, dir } = before.unloaded;
        await load(body, dir, 20);
        const spot = roster.spot(place, i) as Spot;
        const at = (x: number, y: number): number => ground.heightAt(body, v3.normalize(v3.addScaled(v3.addScaled(spot.p, spot.right, x), spot.ahead, y)));
        const sea = defs.bodies[body]!.ocean?.seaLevel ?? -Infinity;
        const here = at(0, 0);
        const what = `${place.id}, spot ${i}`;
        if (here < sea) expect(sea - Math.max(here, at(2, 0), at(-2, 0), at(0, 4), at(0, -4)), what).toBeGreaterThan(1.5);
        else expect(Math.hypot(at(1, 0) - at(-1, 0), at(0, 1) - at(0, -1)) / 2, what).toBeLessThan(STEEP);
      }
    }
  }, 120_000);

  it('a ship on her route has deep water all the way round', async () => {
    for (const def of Object.values(defs.world!.routes)) {
      const body = defs.bodies[def.body]!;
      const sea = body.ocean!.seaLevel;
      const ship = sailing(layRoute(def, body.radius + sea), 5);
      for (let i = 0; i < 80; i++) {
        const up = v3.normalize(sailingAt(ship, Math.round((i / 80) * ship.lap)).p);
        await load(def.body, up, 20);
        expect(sea - ground.heightAt(def.body, up), `${def.id}, ${i} eightieths round`).toBeGreaterThan(KEEL);
      }
    }
  }, 120_000);
});
