/**
 * createTileSource(spec): one constructor for every kind of TileSourceSpec (ARCHITECTURE 10.2). The fs and
 * fetch kinds are the existing sources unchanged; the pack kind is packSource.ts (tested in
 * tests/unit/platform/packs.test.ts on every mode).
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syntheticTileRoot } from '../../tools/terrain-core/fixtures';
import { packSet } from '../../tools/pack/packer';
import { localPackList } from '../../tools/pack/localPacks';
import { createFsTileSource } from './fsTileSource';
import { createTileSource, MAX_FETCHES_IN_FLIGHT } from './tileSource';
import { createTileSource as createNodeTileSource } from './tileSource.node';

let root: string;
let packs: string;
let server: http.Server;
let base: string;

beforeAll(async () => {
  root = await syntheticTileRoot();
  packs = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-ts-'));
  await packSet({ dir: path.join(root, 'fixture-moon'), set: 'fixture-moon', type: 'tiles', out: packs });
  // A plain HTTP server: /tiles/** from the tile root (the fetch kind), /packs.json and /p/<hash> from the packs.
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/packs.json') {
      const list = localPackList(packs);
      list.mirrors = [{ id: 'local', mode: 'ranges', base: '/p/' }];
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(list));
      return;
    }
    const m = /^\/p\/([0-9a-f]{32})$/.exec(url.pathname);
    if (m) {
      const file = fs.readdirSync(path.join(packs, 'fixture-moon')).find((f) => f.startsWith(m[1]!));
      const buf = fs.readFileSync(path.join(packs, 'fixture-moon', file!));
      const r = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
      if (!r) res.writeHead(200).end(buf);
      else res.writeHead(206).end(buf.subarray(Number(r[1]), Number(r[2]) + 1));
      return;
    }
    if (url.pathname.startsWith('/tiles/')) {
      const f = path.join(root, decodeURIComponent(url.pathname.slice('/tiles/'.length)));
      if (fs.existsSync(f)) res.writeHead(200).end(fs.readFileSync(f));
      else res.writeHead(404).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(packs, { recursive: true, force: true });
});

const KEY = { face: 0 as const, level: 2, x: 1, y: 2 };

describe('createTileSource', () => {
  it('fetch, pack and (in Node) fs give the same bytes', async () => {
    const want = await createFsTileSource(root).tile('fixture-moon', 'height', KEY);
    const sources = [
      createTileSource({ kind: 'fetch', baseUrl: `${base}/tiles` }),
      createTileSource({ kind: 'pack', packListUrl: `${base}/packs.json` }),
      createNodeTileSource({ kind: 'fs', root }),
      createNodeTileSource({ kind: 'pack', packListUrl: `${base}/packs.json` }),
    ];
    for (const s of sources) {
      const got = await s.tile('fixture-moon', 'height', KEY);
      expect(Buffer.from(got!).equals(Buffer.from(want!))).toBe(true);
      expect((await s.manifest('fixture-moon')).contentHash).toBe((await createFsTileSource(root).manifest('fixture-moon')).contentHash);
    }
  });

  it('the fetch kind begins at most MAX_FETCHES_IN_FLIGHT requests in the asking turn and holds at most that many in flight; every tile is answered, in the bytes of the files', async () => {
    const fsSource = createFsTileSource(root);
    const s = createTileSource({ kind: 'fetch', baseUrl: `${base}/tiles` });
    await s.manifest('fixture-moon');
    // the resident pyramid of the fixture's Moon as a provider asks for it: levels 0..2 of every face, in one turn
    const keys: { face: 0 | 1 | 2 | 3 | 4 | 5; level: number; x: number; y: number }[] = [];
    for (let level = 0; level <= 2; level++) for (let face = 0; face < 6; face++) for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) keys.push({ face: face as 0, level, x, y });
    expect(keys.length).toBe(126);
    const real = globalThis.fetch;
    let begun = 0;
    let inFlight = 0;
    let most = 0;
    const order: string[] = [];
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      begun++;
      most = Math.max(most, ++inFlight);
      order.push(String(args[0]));
      const r = await real(...args);
      // a request is in flight until its body was read (a refused one until its status is known)
      if (!r.ok) inFlight--;
      else {
        const body = r.arrayBuffer.bind(r);
        Object.defineProperty(r, 'arrayBuffer', { value: () => body().finally(() => inFlight--) });
      }
      return r;
    }) as typeof fetch;
    try {
      const all = Promise.all(keys.map((k) => s.tile('fixture-moon', 'height', k)));
      // the asking turn: however many promise jobs run, no more than the bound was begun
      for (let i = 0; i < 2000; i++) await Promise.resolve();
      expect(begun).toBe(MAX_FETCHES_IN_FLIGHT);
      const got = await all;
      expect(begun).toBe(126);
      expect(most).toBe(MAX_FETCHES_IN_FLIGHT);
      expect(inFlight).toBe(0);
      // in the order they were asked for
      expect(order.map((u) => u.replace(/\?.*$/, ''))).toEqual(keys.map((k) => `${base}/tiles/fixture-moon/height/${k.face}/${k.level}/${k.x}/${k.y}.hgt`));
      for (let i = 0; i < keys.length; i += 17) expect(Buffer.from(got[i]!).equals(Buffer.from((await fsSource.tile('fixture-moon', 'height', keys[i]!))!))).toBe(true);
      // a refusal still names the tile and the promise it breaks (the place of a failed request is given back)
      await expect(s.file('fixture-moon', 'no-such-file.bin')).rejects.toThrow(/file no-such-file\.bin: HTTP 404/);
      expect(inFlight).toBe(0);
      expect((await s.tile('fixture-moon', 'height', KEY))!.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('the browser-safe module refuses the fs kind and names the Node module', () => {
    expect(() => createTileSource({ kind: 'fs', root })).toThrow(/tileSource\.node\.ts/);
  });

  it('a pack spec that asks for the OPFS cache where there is no OPFS is refused at once (no silent fallback)', () => {
    expect(() => createTileSource({ kind: 'pack', packListUrl: `${base}/packs.json`, cache: { kind: 'opfs', maxBytes: 1e8 } })).toThrow(/origin-private file system is not available/);
  });

  it('a tile the manifest does not promise resolves null without a request', async () => {
    const s = createTileSource({ kind: 'pack', packListUrl: `${base}/packs.json` });
    expect(await s.tile('fixture-moon', 'height', { face: 3, level: 9, x: 0, y: 0 })).toBeNull();
    expect(await s.tile('fixture-moon', 'no-such-layer', KEY)).toBeNull();
  });
});
