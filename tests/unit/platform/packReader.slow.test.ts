/**
 * THE PAGE'S ONE READER OF PACKS (src/terrain/packReader.ts; cold-start, item 1): a pack source served on
 * message ports to several clients, on synthetic terrain. Eight clients (the tile workers) that ask for the same
 * tiles cost the network what one costs; what one message asks is merged into few ranges as for a direct caller;
 * the boot pack handed over by one client answers all of them; an error of the source is the client's error; and
 * the pack source's own addition: a memory of recent reads.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TileSource } from '../../../src/core/contracts/terrain';
import type { FaceId, TileKey } from '../../../src/core/geo/cubeSphere';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { encodeBootPack } from '../../../src/terrain/packIndex';
import { connectPackReader, packReaderFor, servePackReader, setPackReaderFactory, type ReaderPort } from '../../../src/terrain/packReader';
import { createPackTileSource, MEMORY_ENTRY_MAX_BYTES, type PackTileSource } from '../../../src/terrain/packSource';
import { untilReached } from '../../../src/terrain/patience';
import { createTileSource } from '../../../src/terrain/tileSource';
import { createLocalPackFetch, LOCAL_PACK_LIST_URL, localPackList } from '../../../tools/pack/localPacks';
import { packSet } from '../../../tools/pack/packer';
import { syntheticTileRoot } from '../../../tools/terrain-core/fixtures';

const SET = 'fixture-earth';
let tileRoot: string;
let out: string;
let fsSource: TileSource;
const ports: { close(): void }[] = [];

beforeAll(async () => {
  tileRoot = await syntheticTileRoot();
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-reader-'));
  await packSet({ dir: path.join(tileRoot, SET), set: SET, type: 'tiles', out, minBytes: 2e6, maxBytes: 8e6, cutModulus: 64 });
  fsSource = createFsTileSource(tileRoot);
}, 120_000);

afterAll(() => {
  for (const p of ports) p.close();
  fs.rmSync(out, { recursive: true, force: true });
});

/** A pack source over the fixture packs whose requests are recorded (the pack list's are not). */
function countedSource(options: { memoryCacheBytes?: number } = {}): { source: PackTileSource; requests: { url: string; init: RequestInit | undefined }[] } {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const local = createLocalPackFetch(out);
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/packs.json')) return new Response(JSON.stringify(localPackList(out)), { status: 200 });
    requests.push({ url, init });
    return local(input, init);
  }) as typeof fetch;
  return { source: createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: f, ...options }), requests };
}

/** A client of a reader that serves `source`, over a real message channel. */
function clientOf(source: PackTileSource): ReturnType<typeof connectPackReader> {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  servePackReader(source, port2 as unknown as ReaderPort);
  return connectPackReader(port1 as unknown as ReaderPort, () => {
    const c = new MessageChannel();
    ports.push(c.port1, c.port2);
    return c as unknown as { port1: ReaderPort; port2: ReaderPort };
  });
}

const level2 = (): TileKey[] => Array.from({ length: 6 * 16 }, (_, i) => ({ face: Math.floor(i / 16) as FaceId, level: 2, x: i % 4, y: Math.floor((i % 16) / 4) }));

describe('the one reader of packs', () => {
  it('a client reads the manifest, tiles and files of the source, byte for byte', async () => {
    const { source } = countedSource();
    const client = clientOf(source);
    expect(await client.manifest(SET)).toEqual(await fsSource.manifest(SET));
    for (const key of level2().slice(0, 12)) {
      const got = await client.tile(SET, 'height', key);
      expect(Buffer.from(got!).equals(Buffer.from((await fsSource.tile(SET, 'height', key))!))).toBe(true);
    }
    expect(await client.tile(SET, 'height', { face: 0, level: 19, x: 0, y: 0 })).toBeNull();
    expect(Buffer.from(await client.file(SET, 'manifest.json')).equals(Buffer.from(await fsSource.file(SET, 'manifest.json')))).toBe(true);
    expect(await client.sets()).toEqual([SET]);
  });

  it('EIGHT CLIENTS ASKING FOR THE SAME TILES cost the network what one costs', async () => {
    const alone = countedSource({ memoryCacheBytes: 32 * 1024 * 1024 });
    const one = clientOf(alone.source);
    await Promise.all(level2().map((key) => one.tile(SET, 'height', key)));
    const bytesOfOne = alone.source.stats().bytesNeeded;

    const shared = countedSource({ memoryCacheBytes: 32 * 1024 * 1024 });
    const first = clientOf(shared.source);
    // Seven further ports of the same reader, as the streamer hands them to its workers.
    const clients = [first, ...Array.from({ length: 7 }, () => connectPackReader(first.connect()))];
    // Four ask at once (in flight together), four afterwards (answered from the reader's memory).
    const read = (c: (typeof clients)[number]): Promise<(Uint8Array | null)[]> => Promise.all(level2().map((key) => c.tile(SET, 'height', key)));
    const early = await Promise.all(clients.slice(0, 4).map(read));
    const late = await Promise.all(clients.slice(4).map(read));
    for (const tiles of [...early, ...late]) for (const [i, key] of level2().entries()) expect(Buffer.from(tiles[i]!).equals(Buffer.from((await fsSource.tile(SET, 'height', key))!))).toBe(true);
    const stats = await first.readStats();
    expect(stats.bytesNeeded).toBe(bytesOfOne);
    expect(shared.requests.length).toBe(alone.requests.length);
    expect(stats.fromMemory).toBeGreaterThanOrEqual(4 * level2().length);
  });

  it('what a client asks in one turn reaches the source in one turn: neighbouring tiles are merged into few ranges', async () => {
    const { source, requests } = countedSource();
    const client = clientOf(source);
    await client.manifest(SET);
    await client.tile(SET, 'height', { face: 0, level: 2, x: 0, y: 0 });
    const before = requests.length;
    await Promise.all(level2().map((key) => client.tile(SET, 'height', key)));
    expect((requests.length - before) * 5).toBeLessThanOrEqual(level2().length);
  });

  it('an outage costs a page time and nothing else: what it asked for meanwhile comes in when the network is back', async () => {
    let away = false;
    const local = createLocalPackFetch(out);
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      if (away) throw new TypeError('Failed to fetch');
      return String(input).endsWith('/packs.json') ? new Response(JSON.stringify(localPackList(out)), { status: 200 }) : local(input, init);
    }) as typeof fetch;
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      if (waits.length === 400) away = false;
      await new Promise((resolve) => setImmediate(resolve));
    };
    const client = clientOf(untilReached(createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: f }), sleep));
    away = true;
    const tiles = await Promise.all(level2().slice(0, 8).map((key) => client.tile(SET, 'height', key)));
    expect(waits.length).toBeGreaterThanOrEqual(400);
    expect(Math.max(...waits)).toBe(4000);
    for (const [i, key] of level2().slice(0, 8).entries()) expect(Buffer.from(tiles[i]!).equals(Buffer.from((await fsSource.tile(SET, 'height', key))!))).toBe(true);
    // What is not there at all is said at once.
    await expect(client.file(SET, 'no-such-file')).rejects.toThrow('has no file');
  });

  it('a boot pack handed over by one client answers every client from memory', async () => {
    const { source, requests } = countedSource();
    const a = clientOf(source);
    const b = connectPackReader(a.connect());
    const key: TileKey = { face: 3, level: 1, x: 1, y: 0 };
    const bytes = (await fsSource.tile(SET, 'height', key))!;
    a.addBootPack(encodeBootPack([{ entry: { set: SET, layer: 'height', face: key.face, level: key.level, x: key.x, y: key.y, o: 0, n: 0 }, bytes }]));
    await b.manifest(SET);
    const before = requests.length;
    expect(Buffer.from((await b.tile(SET, 'height', key))!).equals(Buffer.from(bytes))).toBe(true);
    expect(requests.length).toBe(before);
    expect((await b.readStats()).fromBoot).toBe(1);
  });

  it("an error of the source is the client's error, with its words; a reader that is gone fails every read", async () => {
    const { source } = countedSource();
    const client = clientOf(source);
    await expect(client.manifest('no-such-set')).rejects.toThrow('the pack list offers no set "no-such-set"');
    await expect(client.file(SET, 'globals/none.png')).rejects.toThrow('has no file globals/none.png');
    const { port1 } = new MessageChannel();
    ports.push(port1);
    const orphan = connectPackReader(port1 as unknown as ReaderPort);
    const waiting = orphan.manifest(SET);
    orphan.fail('the pack reader failed: its worker did not start');
    await expect(waiting).rejects.toThrow('the pack reader failed');
    await expect(orphan.tile(SET, 'height', { face: 0, level: 0, x: 0, y: 0 })).rejects.toThrow('the pack reader failed');
  });

  it('createTileSource answers a pack description with the installed reader, and makes its own source without one', () => {
    const { source } = countedSource();
    const client = clientOf(source);
    try {
      setPackReaderFactory((spec) => (spec.packListUrl === LOCAL_PACK_LIST_URL ? client : null));
      expect(createTileSource({ kind: 'pack', packListUrl: LOCAL_PACK_LIST_URL })).toBe(client);
      expect(packReaderFor({ packListUrl: 'http://elsewhere.invalid/packs.json' })).toBeNull();
    } finally {
      setPackReaderFactory(null);
    }
    expect(createTileSource({ kind: 'pack', packListUrl: LOCAL_PACK_LIST_URL })).not.toBe(client);
  });
});

describe('the pack source: its memory of recent reads', () => {
  it('a read is answered from memory the second time; the memory keeps to its budget, the least recently used out first', async () => {
    const tiles = level2();
    const sizes = await Promise.all(tiles.map(async (key) => (await fsSource.tile(SET, 'height', key))!.length));
    const budget = sizes[0]! + sizes[1]! + sizes[2]! + Math.floor(sizes[3]! / 2);
    const { source, requests } = countedSource({ memoryCacheBytes: budget });
    for (const key of tiles.slice(0, 3)) await source.tile(SET, 'height', key);
    const before = requests.length;
    for (const key of tiles.slice(0, 3)) await source.tile(SET, 'height', key);
    expect(requests.length).toBe(before);
    expect(source.stats().fromMemory).toBeGreaterThanOrEqual(3);
    // A fourth tile does not fit beside the three: the least recently used (the first) goes, and is fetched again.
    await source.tile(SET, 'height', tiles[3]!);
    expect(source.stats().memoryBytes).toBeLessThanOrEqual(budget);
    const mid = requests.length;
    await source.tile(SET, 'height', tiles[2]!);
    expect(requests.length).toBe(mid);
    await source.tile(SET, 'height', tiles[0]!);
    expect(requests.length).toBe(mid + 1);
    expect(MEMORY_ENTRY_MAX_BYTES).toBe(1024 * 1024);
  });

  it('without a budget nothing is kept: every read is a request (the default)', async () => {
    const { source, requests } = countedSource();
    const key = level2()[5]!;
    await source.tile(SET, 'height', key);
    const before = requests.length;
    await source.tile(SET, 'height', key);
    expect(requests.length).toBe(before + 1);
    expect(source.stats().fromMemory).toBe(0);
  });
});
