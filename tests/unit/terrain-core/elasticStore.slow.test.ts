/**
 * THE TILE STORE OF A SHARD IS ELASTIC AND BOOKED (src/terrain/tileStore.ts): several landings at once raise it above what
 * it keeps, up to its ceiling, and what they took is given back after them; ground that was booked is there for who booked
 * it, whatever others ask for meanwhile. On the Moon's own tiles.
 */
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { latLonToDir } from '@/core/geo/cubeSphere';
import type { Vec3 } from '@/core/math/vec3';
import { v3 } from '@/core/math/vec3';
import { GROUND_LEAD, TerrainPolicy } from '@/sim/island/terrainPolicy';
import { createTerrainProvider } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { loadLibrary } from '../session/fixtures';
import { hasTiles } from '../sim-island/lazyGround';
import { REPO_ROOT } from './helpers';

const tilesRoot = path.join(REPO_ROOT, 'data', 'tiles');
const MIB = 1024 * 1024;
const BASE = 70 * MIB;
/** Landing places far from one another. */
const place = (k: number): Vec3 => v3.normalize({ x: Math.cos(k * 0.5), y: Math.sin(k * 0.5), z: 0.4 * Math.sin(k) });

describe.skipIf(!hasTiles('moon'))('the elastic tile store', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibrary();
  });
  const provider = (maxBytes: number) => createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: ['moon'], preload: ['moon'], cacheBytes: BASE, cacheMaxBytes: maxBytes, collisionCacheTiles: 512 });

  it('grows for twelve landings at once and gives the memory back when they are over', async () => {
    const tp = await provider(768 * MIB);
    const before = tp.diagnostics().cache.bytes;
    for (let k = 0; k < 12; k++) expect(await tp.loadDisc('moon', place(k), 3000, `lander:${k}`)).toEqual({ ok: true });
    const grown = tp.diagnostics().cache;
    console.log(`resident ${(before / MIB).toFixed(1)} MiB; with twelve discs ${(grown.bytes / MIB).toFixed(1)} of ${(grown.ceiling / MIB).toFixed(0)}`);
    expect(grown.bytes).toBeGreaterThan(BASE);
    for (let k = 0; k < 12; k++) expect(tp.residency('moon', place(k)).complete).toBe(true);
    for (let k = 0; k < 12; k++) tp.release(`lander:${k}`);
    expect(tp.diagnostics().cache.bytes).toBeLessThanOrEqual(BASE);
  }, 120_000);

  it('keeps booked ground for who booked it, refuses what would take it, and takes the refused one when the booking is back', async () => {
    const tp = await provider(100 * MIB);
    expect(tp.book!('ann', 'moon', 1500, ['ann'])).toEqual({ ok: true });
    const booked = tp.diagnostics().cache.booked;
    expect(booked).toBeGreaterThan(5 * MIB);
    // Others come until the store has no more than what she was promised.
    let others = 0;
    let refused = null;
    while (refused === null && others < 60) {
      const r = await tp.loadDisc('moon', place(others), 3000, `other:${others}`);
      if (r.ok) others++;
      else refused = r;
    }
    expect(refused).toMatchObject({ ok: false, reason: 'overBudget' });
    expect(await tp.loadDisc('moon', place(100), 1500, 'ann')).toEqual({ ok: true });
    // Her promise is spent as her disc is pinned, never twice.
    expect(tp.diagnostics().cache.booked).toBeLessThan(booked);
    tp.unbook!('ann');
    tp.release('ann');
    expect(await tp.loadDisc('moon', place(others), 3000, `other:${others}`)).toEqual({ ok: true });
  }, 120_000);

  it('promises as much on a body that is loaded for the landing as on one that is always there', async () => {
    const left: number[] = [];
    for (const preload of [['moon'], []]) {
      const tp = await createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: ['moon'], preload, cacheBytes: BASE, cacheMaxBytes: 300 * MIB, collisionCacheTiles: 512 });
      expect(await tp.loadBody('moon', 'ann=')).toEqual({ ok: true });
      expect(tp.book!('ann', 'moon', 1500, ['ann'])).toEqual({ ok: true });
      expect(await tp.loadDisc('moon', place(3), 200, 'ann')).toEqual({ ok: true });
      left.push(tp.diagnostics().cache.booked);
    }
    expect(left[0]).toBeGreaterThan(0);
    expect(left[1]).toBe(left[0]);
  }, 120_000);

  it.each([60, 250, 1000])('a descent that was booked has its ground the whole way at %i m/s, in a store others have filled', async (speed) => {
    const tp = await provider(105 * MIB);
    const radius = defs.bodies['moon']!.radius;
    const ann = new TerrainPolicy(tp);
    expect(ann.book('vessel:ann', 'moon', true).state).toBe('in');
    let others = 0;
    while (others < 60 && (await tp.loadDisc('moon', place(others), 3000, `other:${others}`)).ok) others++;
    expect(others, 'the store is full').toBeLessThan(60);
    // Over Tranquility, where the Moon's data is finest: the ground of three discs one after the other.
    const start = latLonToDir(0.0106, 0.4087);
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, start));
    const at = (metres: number): Vec3 => v3.normalize(v3.addScaled(start, east, metres / radius));
    for (let x = 0; x < 4000; x += speed / 30) {
      ann.follow('vessel:ann', 'moon', radius, at(x), at(x + speed * GROUND_LEAD), 30);
      await ann.pending();
      expect(ann.stateOf('vessel:ann'), `${x.toFixed(0)} m along`).toBe('in');
      expect(ann.isFinalAround('moon', radius, at(x), 30)).toBe(true);
    }
    expect(ann.requests).toBeGreaterThan(2);
    ann.dropAll();
  }, 120_000);
});
