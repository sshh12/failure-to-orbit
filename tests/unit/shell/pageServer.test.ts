/** What a player's browser gets from the page's address, before and after a deploy. */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBucketStandIn, type StandIn } from '../../../deploy/local/bucketStandIn';
import { ask, farBucket, hashOf, hostPage, type HostOptions, type PageHost } from './pageHost';

interface KeepStep {
  KEPT_MS: number;
  keepPrevious(o: { from: string; into: string; now?: number; log?: (line: string) => void }): Promise<{ files: number; bytes: number; packs: number }>;
}
const { KEPT_MS, keepPrevious } = (await import(pathToFileURL(path.resolve('deploy/build/keep-previous.mjs')).href)) as KeepStep;

const BR = { 'Accept-Encoding': 'gzip, deflate, br, zstd' };
let tmp: string;
let bucket: StandIn;
let boot: { hash: string; bytes: number };
const open: PageHost[] = [];

/** A pack in the bucket, as it is read and as it goes over the wire. */
function pack(of: string): { listed: { hash: string; bytes: number; br: { hash: string; bytes: number } }; body: Buffer } {
  const body = Buffer.from(`FPL1 ${of} `.repeat(500));
  const br = brotliCompressSync(body);
  for (const b of [body, br]) fs.writeFileSync(path.join(tmp, 'packs', 'set', `${hashOf(b)}.pack`), b);
  return { listed: { hash: hashOf(body), bytes: body.length, br: { hash: hashOf(br), bytes: br.length } }, body };
}

/** A client build: a page and hashed files, each with its compressed form. */
function build(name: string, files: Record<string, string>): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${name}</title></head><body><script>first</script></body></html>`);
  fs.writeFileSync(path.join(dir, 'probe.html'), 'the probe');
  fs.writeFileSync(path.join(dir, 'sw.js'), 'the worker');
  fs.writeFileSync(path.join(dir, '.build-complete.json'), JSON.stringify({ hash: `hash-of-${name}` }));
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, 'assets', file), text);
    fs.writeFileSync(path.join(dir, 'assets', `${file}.br`), brotliCompressSync(text));
  }
  return dir;
}

async function host(client: string, o: Partial<HostOptions> = {}): Promise<PageHost> {
  const h = await hostPage({ dir: fs.mkdtempSync(path.join(tmp, 'host-')), client, bucket, boot, ...o });
  open.push(h);
  return h;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-page-'));
  fs.mkdirSync(path.join(tmp, 'packs', 'set'), { recursive: true });
  const body = Buffer.from('FPB1 the boot pack');
  fs.writeFileSync(path.join(tmp, 'packs', 'set', `${hashOf(body)}.pack`), body);
  boot = { hash: hashOf(body), bytes: body.length };
  bucket = await startBucketStandIn({ packsDir: path.join(tmp, 'packs'), bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
});

afterAll(async () => {
  for (const h of open) await h.close();
  await bucket.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the page', () => {
  it('knows where the game is before anything of it runs, and may stand at the edge for five minutes', async () => {
    const h = await host(build('page', {}));
    const page = await ask(`${h.url}/?app`, { headers: BR });
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('public, s-maxage=300, max-age=0, must-revalidate');
    const html = brotliDecompressSync(page.body).toString('utf8');
    const doc = JSON.parse(/<script type="application\/json" id="fto-endpoints">(.*?)<\/script>/.exec(html)![1]!) as { api: string[]; build: string };
    expect(doc).toEqual(JSON.parse((await ask(`${h.url}/endpoints.json`)).body.toString('utf8')));
    expect(html.indexOf('fto-endpoints')).toBeLessThan(html.indexOf('<script>first'));
    // (A browser finds the charset in the first kilobyte or not at all.)
    expect(html.indexOf('charset')).toBeLessThan(200);
    expect((await ask(`${h.url}/`, { headers: { ...BR, 'If-None-Match': String(page.headers['etag']) } })).status).toBe(304);
    // The one a worker keeps never comes from the edge.
    expect((await ask(`${h.url}/index.html`)).headers['cache-control']).toBe('no-cache');
    expect((await ask(`${h.url}/probe`)).body.toString()).toBe('the probe');
  });

  it('SW_OFF puts a worker in place of the build\'s that removes everything kept, and itself', async () => {
    const client = build('worker', {});
    expect((await ask(`${(await host(client)).url}/sw.js`)).body.toString()).toBe('the worker');
    const off = await ask(`${(await host(client, { env: { SW_OFF: '1' } })).url}/sw.js`);
    expect(off.headers['cache-control']).toBe('no-cache');
    const kept = new Set(['fto-packs', 'fto-build-1']);
    const on: Record<string, (e: { waitUntil(p: Promise<unknown>): void }) => void> = {};
    let gone = false;
    const self = { addEventListener: (type: string, fn: never) => (on[type] = fn), skipWaiting: () => undefined, registration: { unregister: () => (gone = true) } };
    new Function('self', 'caches', off.body.toString())(self, { keys: () => Promise.resolve([...kept]), delete: (n: string) => Promise.resolve(kept.delete(n)) });
    let work: Promise<unknown> = Promise.resolve();
    for (const type of ['install', 'activate']) on[type]!({ waitUntil: (p) => (work = p) });
    await work;
    expect([kept.size, gone]).toEqual([0, true]);
  });
});

describe('a pack of a place or a thing', () => {
  it('comes whole under its hash, compressed for whoever takes that, and never changes', async () => {
    const { listed, body } = pack('a place');
    const h = await host(build('packs', {}), { packs: { 'place:somewhere': listed } });
    const url = `${h.url}/pack/${listed.hash}.pack`;
    const br = await ask(url, { headers: BR });
    expect(br.headers).toMatchObject({ 'content-encoding': 'br', 'content-length': String(listed.br.bytes), vary: 'Accept-Encoding' });
    expect(br.headers['cache-control']).toContain('immutable');
    expect(brotliDecompressSync(br.body).equals(body)).toBe(true);
    // (A range would be an answer the edge does not keep.)
    const plain = await ask(url, { headers: { Range: 'bytes=0-3' } });
    expect(plain.status).toBe(200);
    expect(plain.body.equals(body)).toBe(true);
    expect((await ask(`${h.url}/pack/${boot.hash}.pack`)).body.length).toBe(boot.bytes);
    expect((await ask(`${h.url}/pack/${'0'.repeat(32)}.pack`)).status).toBe(404);
  });

  it('is read from the bucket once, and never sent when the bucket holds something else under its name', async () => {
    const { listed } = pack('a thing');
    const { listed: broken } = pack('a broken thing');
    fs.writeFileSync(path.join(tmp, 'packs', 'set', `${broken.hash}.pack`), Buffer.alloc(broken.bytes));
    const h = await host(build('once', {}), { packs: { a: listed, b: broken } });
    const asked = (): number => Object.values(bucket.stats().requests).reduce((a, n) => a + n, 0);
    const before = asked();
    await Promise.all(Array.from({ length: 6 }, () => ask(`${h.url}/pack/${listed.hash}.pack`)));
    expect(asked() - before).toBe(1);
    const bad = await ask(`${h.url}/pack/${broken.hash}.pack`);
    expect([bad.status, bad.body.length]).toEqual([503, 0]);
  });

  it('comes from the bucket when the page\'s host has sent its day\'s worth', async () => {
    const { listed, body } = pack('a far place');
    const h = await host(build('spent', {}), { packs: { a: listed }, egress: { budgets: { boot: listed.bytes } } });
    expect((await ask(`${h.url}/pack/${listed.hash}.pack`)).status).toBe(200);
    const sent = await ask(`${h.url}/pack/${listed.hash}.pack`);
    expect(sent.status).toBe(302);
    expect((await ask(String(sent.headers['location']))).body.equals(body)).toBe(true);
  });
});

it('A DOWNLOAD THAT IS GIVEN UP WHILE THE BUCKET IS STILL ASKED TAKES NO PLACE from the next: whole packs and slices', async () => {
  const { listed, body } = pack('a slow place');
  const far = await farBucket(bucket);
  const two = { total: 2, perAddress: 2 };
  const h = await host(build('slow', {}), { packs: { a: listed }, env: { PACKS_ENDPOINT: far.url }, egress: { budgets: {}, streams: { boot: two, mirror: two } } });
  for (const [route, at] of [['boot', `/pack/${listed.hash}.pack`], ['mirror', `/p/${listed.hash}/65536/0`]] as const) {
    const url = h.url + at;
    const letGo = far.hold();
    const given = Array.from({ length: 2 }, () => http.get(url).on('error', () => undefined));
    await expect.poll(() => h.egress.inFlight(route)).toBe(2);
    expect((await ask(url)).status, at).toBe(route === 'boot' ? 302 : 429);
    for (const request of given) request.destroy();
    await new Promise((r) => setTimeout(r, 100));
    letGo();
    await new Promise((r) => setTimeout(r, 100));
    const next = await ask(url);
    expect([next.status, next.body.equals(body)], at).toEqual([200, true]);
  }
  await far.close();
});

describe('a deploy', () => {
  it('A PAGE THAT WAS OPEN BEFORE IT STILL LOADS ITS LATE CHUNK AND ITS PLACES, also after the next one, and no longer after two days', async () => {
    const place = pack('a place of the first build');
    const said: string[] = [];
    const deploy = async (name: string, files: Record<string, string>, from: string, now: number, packs: Record<string, unknown> = {}): Promise<PageHost> => {
      const client = build(name, files);
      await keepPrevious({ from, into: client, now, log: (l: string) => said.push(l) });
      return host(client, { packs });
    };
    const first = await host(build('first', { 'main-aaaaaaaa.js': 'the first program', 'map-bbbbbbbb.js': 'its map', 'same-cccccccc.js': 'unchanged' }), { packs: { place: place.listed } });
    const second = await deploy('second', { 'main-dddddddd.js': 'the second program', 'same-cccccccc.js': 'unchanged' }, first.url, 0);
    for (const h of [second, await deploy('third', { 'main-eeeeeeee.js': 'the third program' }, second.url, KEPT_MS / 2)]) {
      const late = await ask(`${h.url}/assets/map-bbbbbbbb.js`, { headers: BR });
      expect(brotliDecompressSync(late.body).toString()).toBe('its map');
      expect(late.headers['cache-control']).toContain('immutable');
      expect((await ask(`${h.url}/pack/${place.listed.hash}.pack`)).body.equals(place.body)).toBe(true);
      expect((await ask(`${h.url}/assets/same-cccccccc.js`)).status).toBe(200);
      const last = await deploy(`after-${h === second ? 2 : 3}`, { 'main-ffffffff.js': 'a later program' }, h.url, KEPT_MS + 1);
      expect((await ask(`${last.url}/assets/map-bbbbbbbb.js`)).status).toBe(404);
      expect((await ask(`${last.url}/assets/${h === second ? 'main-dddddddd' : 'main-eeeeeeee'}.js`)).status).toBe(200);
    }
    expect(said.filter((l) => !/files \(/.test(l))).toEqual([]);
  });

  it('that changes no pack makes the list of those to keep no longer, and a page from before a new boot pack still gets its own', async () => {
    const packs = { place: pack('a place that stays').listed };
    const old = pack('an earlier boot pack').listed;
    let h = await host(build('list-0', {}), { packs, boot: { hash: old.hash, bytes: old.bytes } });
    for (let n = 1; n < 4; n++) {
      const client = build(`list-${n}`, {});
      await keepPrevious({ from: h.url, into: client, now: n, log: () => undefined });
      h = await host(client, { packs });
      expect((await h.packsToKeep()).sort()).toEqual([packs.place.hash, old.hash, boot.hash].sort());
    }
    expect((await ask(`${h.url}/pack/${old.hash}.pack`)).status).toBe(200);
  });

  it('is not stopped by a page that is not there, answers nonsense or loses a file', async () => {
    const said: string[] = [];
    const log = (l: string): void => void said.push(l);
    const into = build('alone', { 'main-aaaaaaaa.js': 'x' });
    expect(await keepPrevious({ from: 'http://127.0.0.1:9', into, log })).toEqual({ files: 0, bytes: 0, packs: 0 });
    const damaged = build('damaged', { 'main-bbbbbbbb.js': 'whole', 'map-cccccccc.js': 'whole too' });
    const h = await host(damaged);
    await ask(`${h.url}/build.json`);
    fs.writeFileSync(path.join(damaged, 'assets', 'map-cccccccc.js.br'), brotliCompressSync('something else'));
    expect((await keepPrevious({ from: h.url, into, log })).files).toBe(1);
    expect(fs.existsSync(path.join(into, 'assets', 'map-cccccccc.js'))).toBe(false);
    expect(said.join('\n')).toMatch(/nothing is kept[\s\S]*map-cccccccc\.js arrived with other bytes/);
  });
});

describe('the ticket of an installed app', () => {
  const ticket = 'T'.repeat(43);
  const post = (h: PageHost, p: string, body: string, headers: Record<string, string> = {}) =>
    ask(`${h.url}${p}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers } });

  it('goes into a cookie no script can read, comes back out of it, and goes away once it is used', async () => {
    const h = await host(build('ticket', {}));
    const put = await post(h, '/device', JSON.stringify({ ticket }));
    expect(put.status).toBe(204);
    const cookie = put.headers['set-cookie']![0]!;
    for (const part of ['__Secure-', 'HttpOnly', 'Secure', 'Path=/device', 'Max-Age=15552000', 'SameSite=Lax']) expect(cookie).toContain(part);
    const Cookie = `other=1; ${cookie.split(';')[0]!}`;
    expect(JSON.parse((await post(h, '/device/take', '{}', { Cookie })).body.toString())).toEqual({ ticket });
    expect((await post(h, '/device/take', '{}')).status).toBe(404);
    expect((await post(h, '/device/clear', '{}', { Cookie })).headers['set-cookie']![0]).toContain('Max-Age=0');
  });

  it('is given to no other site and to no form, and nothing but a ticket is kept', async () => {
    const h = await host(build('ticket-refused', {}));
    const own = JSON.stringify({ ticket });
    expect((await post(h, '/device/take', '{}', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await post(h, '/device', own, { 'Content-Type': 'text/plain' })).status).toBe(403);
    expect((await ask(`${h.url}/device`)).status).toBe(405);
    for (const body of ['', 'x', JSON.stringify({ ticket: 'short' }), JSON.stringify({ ticket, more: 'x'.repeat(300) }), JSON.stringify({ ticket: `${ticket.slice(0, 40)}; x` })]) {
      const r = await post(h, '/device', body);
      expect([r.status, r.headers['set-cookie']], body.slice(0, 20)).toEqual([400, undefined]);
    }
  });
});
