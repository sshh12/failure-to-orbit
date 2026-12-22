/**
 * Where a shard's ground comes from (server/shard/tiles.ts): the same bake as the clients', patience with a bucket that
 * stumbles, and the bounded cache on disk in front of it (server/shard/tileCache.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PackList, TileManifest, TileSource } from '@/core/contracts/terrain';
import { openTileCache } from '../../../server/shard/tileCache';
import { patiently, tilesInForce } from '../../../server/shard/tiles';

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-tiles-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const listOf = (sets: Record<string, string | null>): (() => Promise<PackList>) => async () => ({ v: 1, signedDay: null, refreshAfterS: 60, mirrors: [], sets: Object.fromEntries(Object.entries(sets).map(([k, contentHash]) => [k, { index: 'a'.repeat(32), indexBytes: 1, contentHash }])) });

describe('the ground in force', () => {
  const tree = (sets: Record<string, string>): string => {
    const root = fs.mkdtempSync(path.join(tmp, 'tree-'));
    for (const [set, contentHash] of Object.entries(sets)) {
      fs.mkdirSync(path.join(root, set));
      fs.writeFileSync(path.join(root, set, 'manifest.json'), JSON.stringify({ contentHash }));
    }
    return root;
  };

  it('from packs it is the list\'s tile sets, without its file sets', async () => {
    expect(await tilesInForce({ kind: 'packs', list: listOf({ earth: 'e2', moon: 'm2', assets: null }), cacheDir: tmp, cacheBytes: 1 }, null)).toEqual({ earth: 'e2', moon: 'm2' });
  });

  it('a directory of another bake than the packs the clients are handed is refused, by name; the same bake, or no pack list, is served', async () => {
    const root = tree({ earth: 'e2', moon: 'm2' });
    await expect(tilesInForce({ kind: 'dir', root }, listOf({ earth: 'e1', moon: 'm2' }))).rejects.toThrow(/earth: e2 here, e1 there/);
    expect(await tilesInForce({ kind: 'dir', root }, listOf({ earth: 'e2' }))).toEqual({ earth: 'e2', moon: 'm2' });
    expect(await tilesInForce({ kind: 'dir', root }, null)).toEqual({ earth: 'e2', moon: 'm2' });
  });
});

describe('a read that fails', () => {
  const failing = (times: number): { source: TileSource; asked: () => number } => {
    let n = 0;
    const answer = async (): Promise<Uint8Array> => {
      if (++n <= times) throw new Error('every mirror failed');
      return new Uint8Array([7]);
    };
    return { asked: () => n, source: { manifest: async () => ({}) as TileManifest, tile: answer, file: answer } };
  };
  let now = 0;
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    waits.push(ms);
    now += ms;
  };
  beforeEach(() => {
    now = 0;
    waits.length = 0;
  });

  it('is asked again with growing pauses, is said once a second at most, and counts as waiting meanwhile', async () => {
    const f = failing(4);
    const said: string[] = [];
    const inside: (number | null)[] = [];
    const t = patiently(f.source, { now: () => now, log: (event) => void said.push(event), sleep: async (ms) => (await sleep(ms), void inside.push(t.waitingMs())) });
    expect(await t.source.file('earth', 'x')).toEqual(new Uint8Array([7]));
    expect(waits).toEqual([250, 500, 1000, 2000]);
    expect(inside).toEqual([250, 750, 1750, 3750]);
    expect(t.waitingMs()).toBeNull();
    expect(said.length).toBeLessThanOrEqual(3);
  });

  it('is given up after two minutes with the mirror\'s own error', async () => {
    const f = failing(Infinity);
    const t = patiently(f.source, { now: () => now, log: () => undefined, sleep });
    await expect(t.source.file('earth', 'x')).rejects.toThrow('every mirror failed');
    expect(now).toBeGreaterThan(100_000);
    expect(now).toBeLessThanOrEqual(120_000);
    expect(t.waitingMs()).toBeNull();
  });
});

describe('the cache on disk', () => {
  const key = (n: number, length = 100): string => `${n.toString(16).padStart(32, '0')}.0.${length}`;
  const bytes = (n: number, length = 100): Uint8Array => new Uint8Array(length).fill(n);
  const names = (dir: string): string[] => fs.readdirSync(dir).sort();

  it('keeps what was read across a restart, within its bound, the least recently read going first', async () => {
    const dir = path.join(tmp, 'bound');
    const c = await openTileCache(dir, 1000);
    for (let i = 0; i < 10; i++) await c.put(key(i), bytes(i));
    expect(await c.get(key(0))).toEqual(bytes(0));
    await c.put(key(10), bytes(10));
    expect(c.usage()).toEqual({ entries: 9, bytes: 900 });
    expect(await c.get(key(1))).toBeNull();
    expect(await c.get(key(0))).toEqual(bytes(0));
    const again = await openTileCache(dir, 1000);
    expect(again.usage()).toEqual({ entries: 9, bytes: 900 });
    expect(await again.get(key(10))).toEqual(bytes(10));
    expect((await openTileCache(dir, 450)).usage().bytes).toBeLessThanOrEqual(450);
    expect(names(dir).length).toBeLessThanOrEqual(4);
  });

  it('a cut-off entry is a miss and is removed at the next start; bytes of another length than their key\'s are not taken', async () => {
    const dir = path.join(tmp, 'cut');
    const c = await openTileCache(dir, 1000);
    await c.put(key(1), bytes(1));
    await c.put(key(2), bytes(2, 40));
    expect(names(dir)).toEqual([key(1)]);
    fs.truncateSync(path.join(dir, key(1)), 30);
    expect(await c.get(key(1))).toBeNull();
    fs.writeFileSync(path.join(dir, 'somebody-elses'), 'x');
    expect((await openTileCache(dir, 1000)).usage()).toEqual({ entries: 0, bytes: 0 });
    expect(names(dir)).toEqual(['somebody-elses']);
  });
});
