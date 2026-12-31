/** The ways of the first site over the ground as it is baked: a jeep comes from the pads to the airfield and the pier. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';
import { countryDefs, JEEP, placeOf, worldIn, type Place } from './country';

const TILES = path.resolve('data/tiles');

describe.skipIf(!existsSync(path.join(TILES, 'earth/manifest.json')))('the roads that are shipped, on the ground they are laid on', () => {
  let defs: DefLibrary;
  let ground: TerrainAuthority;
  let port: Place;
  beforeAll(async () => {
    defs = await countryDefs();
    port = placeOf(defs);
    ground = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: ['earth'], fieldAtLoad: false });
    expect((await ground.loadDisc('earth', v3.normalize(port.at(0, 0)), 3000, 'test')).ok).toBe(true);
  }, 120_000);

  it.each([['a pad to the airfield', [-90, -46], [472, -947]], ['a pad to the pier', [-90, -46], [958, 0]], ['bare ground to the airfield', [-650, 295], [472, -947]], ['bare ground to the pier', [-650, 295], [958, 0]]] as const)('lead a jeep from %s, on dry land all the way, in less than 5 ms', (_, from, to) => {
    const world = worldIn(defs, { terrain: ground });
    const at = ([e, n]: readonly [number, number]): ReturnType<Place['at']> => {
      const dir = v3.normalize(port.at(e, n));
      return v3.scale(dir, port.radius + ground.heightAt('earth', dir));
    };
    const ends = [at(from), at(to)] as const;
    let least = Infinity;
    let way = world.route('road', 'earth', ...ends, JEEP);
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      way = world.route('road', 'earth', ...ends, JEEP);
      least = Math.min(least, performance.now() - t);
    }
    if ('why' in way) throw new Error(way.why);
    expect(least).toBeLessThan(5);
    const sea = defs.bodies['earth']!.ocean!.seaLevel;
    let paved = 0;
    way.points.forEach((p, i) => {
      const height = ground.heightAt('earth', v3.normalize(p));
      expect(height).toBeGreaterThan(sea);
      // (What is said to be paved lies where the paving is, or a wheel would look for it in the air.)
      expect(Math.abs(v3.len(p) - port.radius - height), port.flat(p).map(Math.round).join(', ')).toBeLessThan(0.5);
      if (way.widths[i]! > 0) paved++;
    });
    expect(paved).toBeGreaterThan(10);
  });
});
