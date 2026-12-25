/**
 * The shell role sends the client build's text compressed (deploy/roles/shell.ts): the form a
 * request accepts and the build wrote beside the file, with the headers a cache needs, the budget counting the
 * bytes that are sent; what has no form, and a request that accepts none, as before. In process, against the
 * bucket stand-in (the shell needs its boot pack to start).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startBucketStandIn, type StandIn } from '../../../deploy/local/bucketStandIn';
import { EgressMeter } from '../../../deploy/roles/egress';
import { createLogger } from '../../../deploy/roles/log';
import shellRole, { acceptsCoding, formToSend } from '../../../deploy/roles/shell';
import type { RoleContext, RouteHandler } from '../../../deploy/roles/types';
import { encodeBootPack } from '../../../src/terrain/packIndex';

/** One GET with exactly these request headers (no client adds an Accept-Encoding of its own, none decodes the body). */
function get(base: string, p: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${p}`, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Accept-Encoding', () => {
  it('accepts a coding by name or by *, and a weight of 0 refuses', () => {
    expect(acceptsCoding('gzip, deflate, br, zstd', 'br')).toBe(true);
    expect(acceptsCoding('gzip, deflate', 'br')).toBe(false);
    expect(acceptsCoding('GZIP;q=0.5, br;q=0', 'gzip')).toBe(true);
    expect(acceptsCoding('gzip;q=0.5, br;q=0', 'br')).toBe(false);
    expect(acceptsCoding('*', 'br')).toBe(true);
    expect(acceptsCoding('*;q=0, gzip', 'br')).toBe(false);
    expect(acceptsCoding('*;q=0, gzip', 'gzip')).toBe(true);
    expect(acceptsCoding(undefined, 'gzip')).toBe(false);
    expect(acceptsCoding('', 'gzip')).toBe(false);
    expect(acceptsCoding('identity', 'gzip')).toBe(false);
    expect(acceptsCoding(['gzip', 'br'], 'br')).toBe(true);
  });
});

describe('the shell sends text compressed', () => {
  let tmp: string;
  let standIn: StandIn;
  let server: http.Server;
  let base: string;
  let egress: EgressMeter;
  const program = Buffer.from(`export const words = ${JSON.stringify(Array.from({ length: 400 }, (_, i) => `the program's line ${i}`))};\n`);
  const defs = Buffer.from(JSON.stringify({ v: 1, files: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`parts/part-${i}.json`, { id: `part-${i}`, dryMass: 100 + i }])) }));
  const onlyGzip = Buffer.from('a text of the build with a gzip form alone '.repeat(40));
  const picture = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 37) & 0xff));

  /** The shell over a build of the client. */
  const serve = async (staticDir: string): Promise<{ server: http.Server; base: string }> => {
    const handlers: RouteHandler[] = [];
    const ctx: RoleContext = {
      name: 'shell',
      env: { STATIC_DIR: staticDir, BOOT_MANIFEST: path.join(tmp, 'boot-manifest.json'), PACKS_BUCKET: 'packs', PACKS_ENDPOINT: standIn.url, PACKS_REGION: 'us-east-1', PACKS_ACCESS_KEY_ID: 'k', PACKS_SECRET_ACCESS_KEY: 's', PACKS_PATH_STYLE: '1', MIRROR_MODE: 'ranges' },
      log: createLogger({}, () => undefined),
      egress,
      build: { buildId: 'test', nodeImageDigest: null, bundleHash: null, commit: null },
      http: { add: (h) => handlers.push(h), port: 0 },
      services: { packList: null },
    };
    const h = await shellRole.start(ctx);
    const server = http.createServer(async (req, res) => {
      try {
        for (const fn of handlers) if (await fn(req, res)) return;
        res.writeHead(404).end();
      } catch {
        // (As the program entry answers a handler that threw.)
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    for (let i = 0; i < 100 && !h.health().ok; i++) await new Promise((r) => setTimeout(r, 50));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-shell-encoding-'));
    const packs = path.join(tmp, 'packs');
    fs.mkdirSync(path.join(packs, 'boot'), { recursive: true });
    const boot = encodeBootPack([{ entry: { set: 'earth', path: 'manifest.json', o: 0, n: 0 }, bytes: new TextEncoder().encode('{"x":1}') }]);
    const bootHash = createHash('sha256').update(boot).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(packs, 'boot', `${bootHash}.pack`), boot);
    fs.writeFileSync(path.join(tmp, 'boot-manifest.json'), JSON.stringify({ hash: bootHash, bytes: boot.length }));
    const client = path.join(tmp, 'client');
    fs.mkdirSync(path.join(client, 'assets'), { recursive: true });
    const put = (rel: string, body: Buffer, forms: ('br' | 'gz')[]): void => {
      fs.writeFileSync(path.join(client, rel), body);
      if (forms.includes('br')) fs.writeFileSync(path.join(client, `${rel}.br`), brotliCompressSync(body));
      if (forms.includes('gz')) fs.writeFileSync(path.join(client, `${rel}.gz`), gzipSync(body));
    };
    put('index.html', Buffer.from(`<!doctype html><title>page</title>${'<p>a paragraph of the page</p>'.repeat(60)}`), ['br', 'gz']);
    put('assets/main-AbCdEf12.js', program, ['br', 'gz']);
    put('assets/defs-0123456789abcdef.json', defs, ['br', 'gz']);
    put('assets/text-AbCdEf12.txt', onlyGzip, ['gz']);
    put('assets/picture-AbCdEf12.png', picture, []);
    fs.writeFileSync(path.join(client, '.build-complete.json'), '{"hash":"clientbuild0002"}');
    standIn = await startBucketStandIn({ packsDir: packs, bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
    egress = new EgressMeter({ budgets: { client: 1e9, boot: 1e9, mirror: 1e9 }, now: () => Date.UTC(2026, 11, 4, 1, 0, 0) });
    ({ server, base } = await serve(client));
  });

  afterAll(async () => {
    server?.close();
    await standIn?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('brotli to a request that accepts it: the bytes of the form, its length, Content-Encoding, Vary, an ETag of its own; the file comes back whole', async () => {
    const r = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'gzip, deflate, br, zstd' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('br');
    expect(r.headers['vary']).toBe('Accept-Encoding');
    expect(r.headers['content-type']).toContain('text/javascript');
    expect(r.headers['cache-control']).toContain('immutable');
    expect(r.headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(Number(r.headers['content-length'])).toBe(r.body.length);
    expect(r.body.length).toBeLessThan(program.length / 3);
    expect(brotliDecompressSync(r.body).equals(program)).toBe(true);
    expect(r.headers['etag']).toMatch(/-br"$/);
  });

  it('gzip to a request that accepts gzip alone, and for a file whose only form is gzip; the plain file to a request that accepts neither', async () => {
    const g = await get(base, '/assets/defs-0123456789abcdef.json', { 'Accept-Encoding': 'gzip' });
    expect(g.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(g.body).equals(defs)).toBe(true);
    expect(g.headers['etag']).toMatch(/-gzip"$/);
    const only = await get(base, '/assets/text-AbCdEf12.txt', { 'Accept-Encoding': 'br, gzip' });
    expect(only.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(only.body).equals(onlyGzip)).toBe(true);
    const refusing: Record<string, string>[] = [{}, { 'Accept-Encoding': 'identity' }, { 'Accept-Encoding': 'br;q=0, gzip;q=0' }];
    for (const headers of refusing) {
      const plain = await get(base, '/assets/defs-0123456789abcdef.json', headers);
      expect(plain.status).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      // The answer still depends on the header: a cache must know.
      expect(plain.headers['vary']).toBe('Accept-Encoding');
      expect(plain.body.equals(defs)).toBe(true);
      expect(plain.headers['etag']).not.toMatch(/-(br|gzip)"$/);
    }
  });

  it('the page itself is sent compressed and stays no-cache; a file without forms is sent as it is, with no Vary', async () => {
    const page = await get(base, '/', { 'Accept-Encoding': 'br' });
    expect(page.headers['content-encoding']).toBe('br');
    expect(page.headers['cache-control']).toBe('no-cache');
    expect(brotliDecompressSync(page.body).toString('utf8')).toContain('<title>page</title>');
    const png = await get(base, '/assets/picture-AbCdEf12.png', { 'Accept-Encoding': 'gzip, br' });
    expect(png.headers['content-encoding']).toBeUndefined();
    expect(png.headers['vary']).toBeUndefined();
    expect(png.body.equals(picture)).toBe(true);
  });

  it('revalidates each form by its own ETag, answers HEAD with the form\'s length, and counts the bytes that were sent', async () => {
    const first = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'br' });
    const again = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'br', 'If-None-Match': String(first.headers['etag']) });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
    // The brotli form's ETag does not validate the gzip form.
    const other = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': String(first.headers['etag']) });
    expect(other.status).toBe(200);
    const head = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'br' }, 'HEAD');
    expect(head.status).toBe(200);
    expect(Number(head.headers['content-length'])).toBe(first.body.length);
    expect(head.headers['content-encoding']).toBe('br');
    const before = egress.snapshot().routes['client']!.used;
    const sent = await get(base, '/assets/main-AbCdEf12.js', { 'Accept-Encoding': 'br' });
    // (The count is settled when the response closes, which may be a turn behind the client's last byte.)
    for (let i = 0; i < 100 && egress.snapshot().routes['client']!.used === before; i++) await new Promise((r) => setTimeout(r, 10));
    expect(egress.snapshot().routes['client']!.used - before).toBe(sent.body.length);
  });

  it('A DEPLOY SENDS AGAIN ONLY WHAT IT CHANGED: a file written anew with the same bytes is confirmed (304), and the same name with other bytes is sent', async () => {
    const asked = async (dir: string, etag?: string): Promise<{ status: number | undefined; etag: string }> => {
      const s = await serve(dir);
      try {
        const r = await get(s.base, '/assets/vehicle/hull.png', etag ? { 'If-None-Match': etag } : {});
        return { status: r.status, etag: String(r.headers['etag']) };
      } finally {
        s.server.close();
      }
    };
    const build = (name: string, body: Buffer, at: Date): string => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, 'assets', 'vehicle'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
      fs.writeFileSync(path.join(dir, 'assets', 'vehicle', 'hull.png'), body);
      fs.utimesSync(path.join(dir, 'assets', 'vehicle', 'hull.png'), at, at);
      return dir;
    };
    const first = await asked(build('build-1', picture, new Date(Date.UTC(2026, 11, 22, 10))));
    expect(first.status).toBe(200);
    expect((await asked(build('build-2', picture, new Date(Date.UTC(2026, 11, 22, 11))), first.etag)).status).toBe(304);
    const repainted = Buffer.from(picture.map((b) => b ^ 1));
    expect((await asked(build('build-3', repainted, new Date(Date.UTC(2026, 11, 22, 10))), first.etag)).status).toBe(200);
  });

  it('A FILE THAT COULD NOT BE READ ONCE is read again for the next request, not refused for as long as the shell runs', async () => {
    fs.writeFileSync(path.join(tmp, 'client', 'assets', 'late-AbCdEf12.png'), picture);
    const read = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    });
    try {
      expect((await get(base, '/assets/late-AbCdEf12.png')).status).toBe(500);
      const next = await get(base, '/assets/late-AbCdEf12.png');
      expect(next.status).toBe(200);
      expect(next.body.equals(picture)).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it('sends a piece of a picture to who asks for one and counts only that; all of it when it has changed since the first piece', async () => {
    const at = '/assets/picture-AbCdEf12.png';
    const before = egress.snapshot().routes['client']!.used;
    const r = await get(base, at, { Range: 'bytes=500-699' });
    expect([r.status, r.headers['content-range'], r.headers['content-length']]).toEqual([206, `bytes 500-699/${picture.length}`, '200']);
    expect(r.body.equals(picture.subarray(500, 700))).toBe(true);
    await vi.waitFor(() => expect(egress.snapshot().routes['client']!.used - before).toBe(200));
    const last = await get(base, at, { Range: `bytes=1900-9999`, 'If-Range': String(r.headers['etag']) });
    expect([last.status, last.body.equals(picture.subarray(1900))]).toEqual([206, true]);
    expect((await get(base, at, { Range: 'bytes=500-699', 'If-Range': '"another"' })).body.equals(picture)).toBe(true);
  });

  it('a compressed form is not an address of its own', async () => {
    for (const p of ['/assets/main-AbCdEf12.js.br', '/assets/main-AbCdEf12.js.gz', '/index.html.br']) {
      const r = await get(base, p, { 'Accept-Encoding': 'br, gzip' });
      expect(r.status, p).toBe(404);
      expect(r.body.length, p).toBe(0);
    }
  });

  it('formToSend: the first form the request accepts and the build wrote, else the file; null for what is not a file', () => {
    const file = path.join(tmp, 'client', 'assets', 'main-AbCdEf12.js');
    expect(formToSend(file, 'br, gzip')).toMatchObject({ file: `${file}.br`, coding: 'br', varies: true });
    expect(formToSend(file, 'gzip')).toMatchObject({ file: `${file}.gz`, coding: 'gzip', varies: true });
    expect(formToSend(file, undefined)).toMatchObject({ file, coding: null, varies: true });
    expect(formToSend(path.join(tmp, 'client', 'assets', 'picture-AbCdEf12.png'), 'br')).toMatchObject({ coding: null, varies: false });
    expect(formToSend(path.join(tmp, 'client', 'assets'), 'br')).toBeNull();
    expect(formToSend(path.join(tmp, 'client', 'assets', 'nothing.js'), 'br')).toBeNull();
  });
});
