/** The dev-server data plugin: generated listings, isolation headers, path containment; a build's definitions bundle. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDefBundle, DEF_BUNDLE_META, defBundleText } from '../../src/core/defs/bundle';
import { fsDefSource } from '../../src/core/defs/fsSource';
import { defsBundleOf, gameDataPlugin, ISOLATION_HEADERS, listTilesets } from './dataPlugin';

type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
  passedOn: boolean;
}

let root: string;
let handler: Handler;
let emitted: Map<string, string>;

function write(rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** One GET through the middleware; resolves when the response ends or the request is passed on. */
function get(url: string): Promise<Reply> {
  return new Promise((resolve) => {
    const reply: Reply = { status: 0, headers: {}, body: '', passedOn: false };
    const chunks: Buffer[] = [];
    const res = {
      writeHead(status: number, headers: Record<string, string>) {
        reply.status = status;
        reply.headers = headers;
        return res;
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk));
        reply.body = Buffer.concat(chunks).toString('utf8');
        resolve(reply);
      },
      on: () => res,
      once: () => res,
      emit: () => true,
    };
    handler({ url, method: 'GET', headers: {} } as IncomingMessage, res as unknown as ServerResponse, () => {
      reply.passedOn = true;
      resolve(reply);
    });
  });
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-data-plugin-'));
  write('data/tiles/moon/manifest.json', '{"id":"moon"}');
  write('data/tiles/earth/manifest.json', '{"id":"earth"}');
  write('data/tiles/earth/height/0/0/0/0.hgt', 'tile');
  // A bake in progress: tiles on disk, no manifest yet. Not a tile set.
  write('data/tiles/mars/height/0/0/0/0.hgt', 'tile');
  write('data/tiles/stray.json', '{}');
  write('data/defs/bodies/earth.json', '{}');
  write('data/defs/audio/mix.json', '{}');
  write('data/secret.txt', 'outside every mount');
  const plugin = gameDataPlugin(root);
  (plugin.configureServer as unknown as (server: { middlewares: { use(h: Handler): void } }) => void)({ middlewares: { use: (h) => (handler = h) } });
  emitted = new Map();
  (plugin.generateBundle as unknown as (this: { emitFile(f: { fileName: string; source: string | Uint8Array }): void }) => void).call({
    emitFile: (f) => emitted.set(f.fileName, Buffer.from(f.source).toString('utf8')),
  });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('gameDataPlugin', () => {
  it('lists the baked tile sets at /tiles/index.json: directories with a manifest, sorted (request render-core-2)', async () => {
    expect(listTilesets(path.join(root, 'data', 'tiles'))).toEqual(['earth', 'moon']);
    expect(listTilesets(path.join(root, 'data', 'nowhere'))).toEqual([]);
    const r = await get('/tiles/index.json');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ tilesets: ['earth', 'moon'] });
    expect(r.headers['Content-Type']).toContain('application/json');
    for (const [k, v] of Object.entries(ISOLATION_HEADERS)) expect(r.headers[k]).toBe(v);
    // The listing is generated per request: a tile set baked while the server runs appears.
    write('data/tiles/mars/manifest.json', '{"id":"mars"}');
    expect(JSON.parse((await get('/tiles/index.json?x=1')).body)).toEqual({ tilesets: ['earth', 'mars', 'moon'] });
    fs.rmSync(path.join(root, 'data', 'tiles', 'mars', 'manifest.json'));
  });

  it('serves tiles and manifests with isolation headers, 404 for what is not there', async () => {
    const m = await get('/tiles/earth/manifest.json');
    expect(m.status).toBe(200);
    expect(m.body).toBe('{"id":"earth"}');
    for (const [k, v] of Object.entries(ISOLATION_HEADERS)) expect(m.headers[k]).toBe(v);
    expect(m.headers['Cache-Control']).toBe('no-cache');
    const t = await get('/tiles/earth/height/0/0/0/0.hgt?v=abc');
    expect(t.status).toBe(200);
    expect(t.body).toBe('tile');
    expect(t.headers['Cache-Control']).toContain('immutable');
    expect((await get('/tiles/mars/manifest.json')).status).toBe(404);
  });

  it('lists the definitions, refuses paths outside a mount and passes other URLs on', async () => {
    expect(JSON.parse((await get('/defs/index.json')).body)).toEqual({ files: ['audio/mix.json', 'bodies/earth.json'] });
    expect((await get('/tiles/../secret.txt')).status).toBe(403);
    expect((await get('/src/main.ts')).passedOn).toBe(true);
  });

  it('the production build ships the definitions and both listings, never tiles', () => {
    expect(JSON.parse(emitted.get('tiles/index.json')!)).toEqual({ tilesets: ['earth', 'moon'] });
    expect(JSON.parse(emitted.get('defs/index.json')!)).toEqual({ files: ['audio/mix.json', 'bodies/earth.json'] });
    expect(emitted.get('defs/bodies/earth.json')).toBe('{}');
    expect([...emitted.keys()].filter((k) => k.startsWith('tiles/'))).toEqual(['tiles/index.json']);
  });
});

describe('frozen definitions (the browser tests\' server)', () => {
  it('serves the library as it was when the server started, whatever is saved, added or removed afterwards', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-data-frozen-'));
    const put = (rel: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    };
    put('data/defs/parts/tank.json', '{"dryMass":1}');
    put('data/defs/vehicles/stack.json', '{"id":"stack"}');
    put('data/tiles/earth/manifest.json', '{"id":"earth"}');
    const live = handler;
    try {
      const plugin = gameDataPlugin(dir, { freezeDefs: true });
      (plugin.configureServer as unknown as (server: { middlewares: { use(h: Handler): void } }) => void)({ middlewares: { use: (h) => (handler = h) } });
      // Another agent saves a definition, adds one and removes one.
      put('data/defs/parts/tank.json', '{"dryMass":2}');
      put('data/defs/parts/new-part.json', '{}');
      fs.rmSync(path.join(dir, 'data/defs/vehicles/stack.json'));
      expect(JSON.parse((await get('/defs/index.json')).body)).toEqual({ files: ['parts/tank.json', 'vehicles/stack.json'] });
      expect((await get('/defs/parts/tank.json')).body).toBe('{"dryMass":1}');
      expect((await get('/defs/vehicles/stack.json')).body).toBe('{"id":"stack"}');
      expect((await get('/defs/parts/new-part.json')).status).toBe(404);
      const reply = await get('/defs/parts/tank.json');
      expect(reply.status).toBe(200);
      for (const [k, v] of Object.entries(ISOLATION_HEADERS)) expect(reply.headers[k]).toBe(v);
      // Tiles are not copied: they are read from disk as they are.
      put('data/tiles/earth/manifest.json', '{"id":"earth","v":2}');
      expect((await get('/tiles/earth/manifest.json')).body).toBe('{"id":"earth","v":2}');
      // Without the switch the same directory is read live.
      const plain = gameDataPlugin(dir, { freezeDefs: false });
      (plain.configureServer as unknown as (server: { middlewares: { use(h: Handler): void } }) => void)({ middlewares: { use: (h) => (handler = h) } });
      expect((await get('/defs/parts/tank.json')).body).toBe('{"dryMass":2}');
      expect(JSON.parse((await get('/defs/index.json')).body)).toEqual({ files: ['parts/new-part.json', 'parts/tank.json'] });
    } finally {
      handler = live;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the definitions as one file (request lead-18)', () => {
  type Hooks = {
    configResolved(config: { command: 'build' | 'serve'; base: string }): void;
    buildStart(): void;
    transformIndexHtml(): { tag: string; attrs: Record<string, string>; injectTo: string }[] | undefined;
    generateBundle(this: { emitFile(f: { fileName: string; source: string | Uint8Array }): void }): void;
  };
  const run = (command: 'build' | 'serve'): { files: Map<string, string>; tags: ReturnType<Hooks['transformIndexHtml']> } => {
    const plugin = gameDataPlugin(root) as unknown as Hooks;
    plugin.configResolved({ command, base: '/' });
    plugin.buildStart();
    const files = new Map<string, string>();
    plugin.generateBundle.call({ emitFile: (f) => files.set(f.fileName, Buffer.from(f.source).toString('utf8')) });
    return { files, tags: plugin.transformIndexHtml() };
  };

  it('a build emits the bundle as a hashed asset named by the SHA-256 of its text, and names it in the page; the files and the index stay', () => {
    const { files, tags } = run('build');
    const bundles = [...files.keys()].filter((k) => k.startsWith('assets/defs-'));
    expect(bundles).toHaveLength(1);
    const text = files.get(bundles[0]!)!;
    expect(bundles[0]).toBe(`assets/defs-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}.json`);
    // The shell's rule for an immutable asset (deploy/roles/shell.ts HASHED_ASSET).
    expect(`/${bundles[0]}`).toMatch(/^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/);
    expect(JSON.parse(text)).toEqual({ v: 1, files: { 'audio/mix.json': {}, 'bodies/earth.json': {} } });
    expect(tags).toEqual([{ tag: 'meta', attrs: { name: DEF_BUNDLE_META, content: `/${bundles[0]}` }, injectTo: 'head' }]);
    expect(JSON.parse(files.get('defs/index.json')!)).toEqual({ files: ['audio/mix.json', 'bodies/earth.json'] });
    expect(files.get('defs/bodies/earth.json')).toBe('{}');
  });

  it('the dev server makes no bundle and its page names none', () => {
    const { files, tags } = run('serve');
    expect([...files.keys()].filter((k) => k.startsWith('assets/'))).toEqual([]);
    expect(tags).toBeUndefined();
  });

  it('of data/defs it is the bundle the loader\'s own source builds: the same text', async () => {
    const defsRoot = path.resolve(__dirname, '..', '..', 'data', 'defs');
    const built = defsBundleOf(defsRoot);
    expect(built.text).toBe(defBundleText(await buildDefBundle(fsDefSource(defsRoot))));
    expect(built.files).toBeGreaterThan(100);
    expect(built.fileName).toMatch(/^assets\/defs-[0-9a-f]{16}\.json$/);
  });
});
