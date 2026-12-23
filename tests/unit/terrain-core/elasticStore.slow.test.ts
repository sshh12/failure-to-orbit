/**
 * THE TILE STORE OF A SHARD IS ELASTIC AND BOOKED (src/terrain/tileStore.ts): several landings at once raise it above what
 * it keeps, up to its ceiling, and what they took is given back after them; ground that was booked is there for who booked
 * it, whatever others ask for meanwhile. On the Moon's own tiles.
 */
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Vec3 } from '@/core/math/vec3';
import { v3 } from '@/core/math/vec3';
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
});
