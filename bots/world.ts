/**
 * The server the headless players play on, from its one address: where its services are, the definitions and the ground
 * it stands on. Nothing of it is this checkout's: what is asked for is what a page of that server would ask for. Players
 * of one process share all of it (the ground of a world is hundreds of megabytes).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homeTerrainBodies } from '@/app/homeHeights';
import { Endpoints, type HttpFetch } from '@/client/endpoints';
import type { DefLibrary } from '@/core/contracts/defs';
import type { StatusDocument } from '@/core/contracts/net';
import { buildDefBundle, bundleDefSource, defBundleText, DEF_BUNDLE_META, parseDefBundle } from '@/core/defs/bundle';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { hashLibrary } from '@/core/defs/hash';
import { loadDefs } from '@/core/defs/loader';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { keyLength, type ByteCache } from '@/terrain/opfsCache';
import { createPackTileSource, type PackTileSource } from '@/terrain/packSource';

/** How old an answer another player of this process got may be, ms. Whether the server is another one now is asked as often as it can know. */
const SHARED_MS: readonly (readonly [RegExp, number])[] = [
  [/\/(status|endpoints)\.json$/, 1000],
  [/\/live\.json$|\/census\//, 3000],
];

/**
 * Fetch for all players of a process. The public documents are the same for everybody, and a server gives one address
 * only so many of them: players who ask within a moment of each other share one answer.
 */
export function sharedFetch(): HttpFetch {
  const held = new Map<string, { at: number; answer: Promise<{ status: number; headers: Headers; body: ArrayBuffer }> }>();
  const ask = async (url: string, init: Parameters<HttpFetch>[1]): Promise<{ status: number; headers: Headers; body: ArrayBuffer }> => {
    const r = await fetch(url, { ...(init as RequestInit), signal: AbortSignal.timeout(30_000) });
    return { status: r.status, headers: r.headers, body: await r.arrayBuffer() };
  };
  return async (url, init) => {
    const age = (init?.method ?? 'GET') === 'GET' ? (SHARED_MS.find(([path]) => path.test(url))?.[1] ?? 0) : 0;
    let answer = age > 0 ? held.get(url) : undefined;
    if (!answer || performance.now() - answer.at > age) {
      answer = { at: performance.now(), answer: ask(url, init) };
      if (age > 0) {
        for (const [k, h] of held) if (performance.now() - h.at > 10_000) held.delete(k);
        held.set(url, answer);
      }
    }
    const { status, headers, body } = await answer.answer;
    return { status, headers, json: async () => JSON.parse(new TextDecoder().decode(body)) as unknown, arrayBuffer: () => Promise.resolve(body.slice(0)) };
  };
}

export interface Ground {
  defs: DefLibrary;
  tiles: PackTileSource;
  terrain: TerrainAuthority;
  /** The tile sets a pilot meets first: the launch systems'. */
  sets: readonly string[];
}

export interface GameServer {
  readonly base: string;
  readonly endpointsUrl: string;
  readonly endpoints: Endpoints;
  readonly fetch: HttpFetch;
  status(): Promise<StatusDocument>;
  /** The definitions the server flies by (as its page has them). */
  definitions(): Promise<DefLibrary>;
  /** The definitions with the ground under them, for whoever flies; one for all, and read again once the server has others. */
  ground(): Promise<Ground>;
}

/** `cacheDir`: where definitions and tiles are kept for the next run, by what is in them. */
export function gameServer(address: string, cacheDir: string): GameServer {
  const base = address.replace(/\/+$/, '');
  const endpointsUrl = `${base}/endpoints.json`;
  const shared = sharedFetch();
  const endpoints = new Endpoints(endpointsUrl, shared);
  let library: { hash: string; defs: Promise<DefLibrary> } | null = null;
  let held: { key: string; ground: Promise<Ground> } | null = null;

  const status = async (): Promise<StatusDocument> => {
    await endpoints.read();
    const out = await endpoints.request('pub', '/status.json');
    if (!out.ok || out.response.status !== 200) throw new Error(`${base}: the game server does not answer (${out.ok ? out.response.status : (out.status ?? 'no connection')})`);
    return (await out.response.json()) as StatusDocument;
  };

  const readDefinitions = async (hash: string): Promise<DefLibrary> => {
    const kept = path.join(cacheDir, 'defs', `${hash.replace(/[^\w-]/g, '_')}.json`);
    const own = await fs.readFile(kept, 'utf8').catch(() => null);
    if (own !== null) {
      const defs = await loadDefs(bundleDefSource(parseDefBundle(own)));
      if (hashLibrary(defs) === hash) return defs;
    }
    // (A built page names all of them in one file; the dev server has them file by file.)
    const page = await (await fetch(`${base}/`)).text();
    const named = new RegExp(`<meta[^>]*name="${DEF_BUNDLE_META}"[^>]*content="([^"]+)"`).exec(page)?.[1];
    const bundle = named ? parseDefBundle(await (await fetch(new URL(named, `${base}/`))).text()) : await buildDefBundle(fetchDefSource(`${base}/defs`));
    const defs = await loadDefs(bundleDefSource(bundle));
    const got = hashLibrary(defs);
    if (got !== hash) throw new Error(`${base}: the page has other definitions (${got}) than the server flies by (${hash}): a release is under way, or this checkout reads definitions another way than the server's`);
    await fs.mkdir(path.dirname(kept), { recursive: true });
    await fs.writeFile(kept, defBundleText(bundle));
    return defs;
  };
  const definitionsOf = ({ defsHash }: StatusDocument): Promise<DefLibrary> => {
    if (library?.hash !== defsHash) {
      const mine = { hash: defsHash, defs: readDefinitions(defsHash) };
      library = mine;
      mine.defs.catch(() => {
        if (library === mine) library = null;
      });
    }
    return library.defs;
  };

  const readGround = async (doc: StatusDocument): Promise<Ground> => {
    const defs = await definitionsOf(doc);
    const api = endpoints.current?.api[0];
    if (api === undefined) throw new Error(`${base}: the endpoint document names no API`);
    const tiles = createPackTileSource({ packListUrl: `${api}/packs.json`, cache: await diskCache(path.join(cacheDir, 'packs')), now: Date.now });
    const terrain = await createTerrainProvider(defs, tiles, { preload: 'launchSystems' });
    return { defs, tiles, terrain, sets: homeTerrainBodies(defs).map((id) => defs.bodies[id]!.terrain!.tileset) };
  };

  return {
    base,
    endpointsUrl,
    endpoints,
    fetch: shared,
    status,
    definitions: async () => definitionsOf(await status()),
    async ground() {
      const doc = await status();
      const key = createHash('sha256').update(JSON.stringify([doc.defsHash, Object.entries(doc.tiles).sort()])).digest('hex');
      if (held?.key !== key) {
        const mine = { key, ground: readGround(doc) };
        held = mine;
        mine.ground.catch(() => {
          if (held === mine) held = null;
        });
      }
      return held.ground;
    },
  };
}

/** Pack bytes in files named by what they hold; a file of another length than its name says is a write that was cut off. */
async function diskCache(dir: string): Promise<ByteCache> {
  await fs.mkdir(dir, { recursive: true });
  let bytes = 0;
  let entries = 0;
  let serial = 0;
  return {
    async get(key) {
      const b = await fs.readFile(path.join(dir, key)).catch(() => null);
      return b && b.length === keyLength(key) ? new Uint8Array(b.buffer, b.byteOffset, b.length) : null;
    },
    async put(key, value) {
      const part = path.join(dir, `${process.pid}-${++serial}.part`);
      await fs.writeFile(part, value);
      await fs.rename(part, path.join(dir, key));
      entries++;
      bytes += value.length;
    },
    usage: () => ({ entries, bytes }),
    close: () => Promise.resolve(),
  };
}
