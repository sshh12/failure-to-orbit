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

  it('are found from anywhere to anywhere before anybody waits for the answer, and the same when they are asked for again', () => {
    const world = worldIn(defs, { terrain: ground });
    let seed = 7;
    const some = (): number => (((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5) * 2000;
    const at = (): ReturnType<Place['at']> => {
      const dir = v3.normalize(port.at(some(), some()));
      return v3.scale(dir, port.radius + ground.heightAt('earth', dir));
    };
    // (The first way makes the map of the site.)
    world.route('road', 'earth', at(), at(), JEEP);
    const ends = Array.from({ length: 300 }, () => [at(), at()] as const);
    const [first, again] = [0, 1].map(() =>
      ends.map(([from, to]) => {
        const t = performance.now();
        const way = world.route('road', 'earth', from, to, JEEP);
        return { way, ms: performance.now() - t };
      }),
    );
    expect(again!.map((x) => x.way)).toEqual(first!.map((x) => x.way));
    expect(first!.filter((x) => 'points' in x.way).length).toBeGreaterThan(280);
    const slowest = [...first!, ...again!].map((x) => x.ms).sort((a, b) => a - b);
    // (Wide, for a busy machine: one search over ground that nobody has felt yet is the slowest.)
    expect(slowest[Math.floor(0.9 * slowest.length)]).toBeLessThan(50);
    expect(slowest.at(-1)).toBeLessThan(1000);
  });
});
