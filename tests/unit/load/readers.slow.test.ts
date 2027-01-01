/** Who holds memory and the line for the page and gives them back when it asks: the pack reader and the store of decoded heights. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryOwner } from '@/core/memory';
import type { FaceId, TileKey } from '@/core/geo/cubeSphere';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createPackTileSource } from '@/terrain/packSource';
import { createTerrainProvider } from '@/terrain';
import { createLocalPackFetch, LOCAL_PACK_LIST_URL, localPackList } from '../../../tools/pack/localPacks';
import { packSet } from '../../../tools/pack/packer';
import { fixtureDefs, syntheticTileRoot } from '../../../tools/terrain-core/fixtures';
import { REPO_ROOT } from '../terrain-core/helpers';

const SET = 'fixture-earth';
let root: string;
let out: string;
beforeAll(async () => {
  root = await syntheticTileRoot();
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-readers-'));
  await packSet({ dir: path.join(root, SET), set: SET, type: 'tiles', out, minBytes: 2e6, maxBytes: 8e6, cutModulus: 64 });
}, 120_000);
afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

const level2 = (): TileKey[] => Array.from({ length: 6 * 16 }, (_, i) => ({ face: Math.floor(i / 16) as FaceId, level: 2, x: i % 4, y: Math.floor((i % 16) / 4) }));

describe('the pack reader', () => {
  it('keeps to the room it is given on the line, one request at the least, and reads the same bytes', async () => {
    const local = createLocalPackFetch(out);
    const onWay = { now: 0, most: 0 };
    const f = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith('/packs.json')) return new Response(JSON.stringify(localPackList(out)), { status: 200 });
      const [from, to] = new Headers(init?.headers).get('range')!.slice(6).split('-').map(Number) as [number, number];
      onWay.now += to - from + 1;
      onWay.most = Math.max(onWay.most, onWay.now);
      await new Promise((r) => setTimeout(r, 2));
      onWay.now -= to - from + 1;
      return local(input, init);
    }) as typeof fetch;
    const most = async (room: number | null): Promise<number> => {
      const source = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: f });
      await source.tile(SET, 'height', level2()[0]!);
      if (room !== null) source.limit({ onWay: room });
      onWay.most = 0;
      const plain = createFsTileSource(root);
      const got = await Promise.all(level2().map((key) => source.tile(SET, 'height', key)));
      for (const [i, key] of level2().entries()) expect(Buffer.from(got[i]!).equals(Buffer.from((await plain.tile(SET, 'height', key))!))).toBe(true);
      expect(source.stats().onWay).toBe(0);
      return onWay.most;
    };
    const free = await most(null);
    const room = 200_000;
    expect(free).toBeGreaterThan(2 * room);
    expect(await most(room)).toBeLessThanOrEqual(room);
    expect(await most(1)).toBeLessThanOrEqual(32 * 1024);
  });

  it('gives its recent reads back when the page needs the memory', async () => {
    const local = createLocalPackFetch(out);
    const source = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, memoryCacheBytes: 32e6, fetch: (async (input: string, init?: RequestInit) => (String(input).endsWith('/packs.json') ? new Response(JSON.stringify(localPackList(out)), { status: 200 }) : local(input, init))) as typeof fetch });
    await Promise.all(level2().map((key) => source.tile(SET, 'height', key)));
    expect(source.stats().memoryBytes).toBeGreaterThan(1e6);
    source.limit({ memory: 0 });
    expect(source.stats().memoryBytes).toBe(0);
  });
});

describe('the store of heights', () => {
  it('counts against the page, and gives up what nobody stands on before what a craft stands on', async () => {
    const memory = createMemoryOwner({ page: 400e6, gpu: 0 });
    const terrain = await createTerrainProvider(await fixtureDefs(REPO_ROOT), createFsTileSource(root), { bodies: ['earth'], preload: [], memory });
    const here = { x: 1, y: 0, z: 0 };
    expect((await terrain.loadDisc('earth', { x: 0, y: 1, z: 0 }, 2000, 'there')).ok).toBe(true);
    expect((await terrain.loadDisc('earth', here, 2000, 'here')).ok).toBe(true);
    const ground = terrain.heightAt('earth', here);
    const cache = (): number => terrain.diagnostics().cache.bytes;
    const both = cache();
    expect(memory.used.pools.heights.bytes).toBeGreaterThanOrEqual(both);
    terrain.release('there');
    memory.shed('low');
    memory.claim('ground', 400e6, { gpu: false, keep: 'must' });
    expect(cache()).toBeLessThan(both);
    expect(terrain.residency('earth', here).complete).toBe(true);
    expect(terrain.heightAt('earth', here)).toBe(ground);
  });
});
