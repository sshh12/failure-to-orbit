/**
 * The `shell` role: the static front end. No socket, no volume, CDN on.
 *
 *   /                       the client build's page with the endpoint document in it (`<script type="application/json"
 *                           id="fto-endpoints">`), held by the edge for five minutes: an older page is a page that still
 *                           works, because the files of the builds before are served as well
 *   /index.html             the same page, `no-cache`: what the service worker reads, which must have the build of today
 *   /endpoints.json         the endpoint document { v, build, gate[], api[], pub[], bootPack }, `no-cache`;
 *                           from ENDPOINT_GATE, ENDPOINT_API, ENDPOINT_PUB (comma-separated, in order)
 *   /assets/<name>-<hash>.* hashed build assets, immutable, of this build and of those kept from before it
 *                           (deploy/build/keep-previous.mjs); other files of the build revalidate
 *   /build.json             what the next build has to keep: those files, by hash, and the packs that pages name
 *   /pack/<hash>.pack       the boot pack and every pack of place-packs.json (this build's and the kept ones'), whole:
 *                           no range, because the edge holds whole answers only. Read from the packs bucket when first
 *                           asked for, checked, and sent from this process's disk (deploy/roles/packFiles.ts)
 *   /p/<hash>/<S>/<n>       the packs mirror (deploy/roles/packs.ts), carried by shell up to stage 2
 *   /sw.js                  the build's service worker, `no-cache`; with SW_OFF=1 one that forgets everything it kept
 *                           and removes itself
 *   /device, /device/*      the ticket an installed app takes over from the browser (deploy/roles/deviceTicket.ts)
 *   /probe                  the page that measures a device (probe.html)
 *   /healthz                200 only once the boot pack is loaded and verified; 503 before
 *   /version.json           buildId, client build hash, boot pack hash, and the sets of it that are of other tiles
 *   /_whoami                the address headers the origin received (the CDN measurement)
 *
 * Egress budgets per UTC day (settings), each a hard stop (a response's length is reserved
 * at admission, deploy/roles/egress.ts), each with a share per client address: the client build's files and the
 * mirror (then 429; the page keeps answering, and a file the browser holds is confirmed with a 304 that costs
 * nothing); the packs sent whole, and a number of them at once (then a 302 to the presigned copy in the
 * bucket). The page and the small documents count
 * against the public budget of the program entry (deploy/main.ts). A file's ETag is its content's, so a deploy
 * sends again only what it changed. Every hashed route (/p/, /pack/, hashed assets) answers
 * 404 with no body to a request with a query string; a source map (*.map) is 404 unless SHELL_SOURCE_MAPS=1
 * (set by the local stack only: the maps hold the private sources).
 *
 * TEXT IS SENT COMPRESSED (what any production static host does): the client build holds,
 * beside each of its text files of a kilobyte or more, the file's brotli and gzip forms (`<file>.br`,
 * `<file>.gz`, written by tools/dev/build-client.mjs), the packs their brotli form in the bucket, and the page is
 * compressed here at the start. A request that accepts one (`Accept-Encoding`) is
 * answered with it - brotli first - under `Content-Encoding`, with `Vary: Accept-Encoding`, an ETag of that
 * form and its own length; the budgets count the bytes that are sent. A request that accepts neither, and a
 * file without the forms (images, sound: binary and compressed already), get the
 * file as it is. The forms are not addresses of their own: `/assets/x.js.br` is 404.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { getBytes, packKey, presignGet, s3For, bucketFromEnv, type BucketConfig } from '../packs/bucket';
import { bootOfOtherTiles, packSetsFromEnv } from '../packs/packList';
import { deviceTicket } from './deviceTicket';
import { addressHeaders, admitAnswer, clientAddress, empty, IMMUTABLE, ISOLATION, json, limited, SHARED_BYTES, splitUrl } from './http';
import { PackFiles, packsOf, type PackObject, type ServedPack } from './packFiles';
import { createMirrorHandler, mirrorOptionsFromEnv } from './packs';
import type { RoleContext, RoleHandle, RoleModule } from './types';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ktx2': 'image/ktx2',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.wgsl': 'text/plain; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.pack': 'application/octet-stream',
};

/** The shell's small documents: metered by the program entry against the public budget, not by the shell. */
const PUBLIC_DOCUMENTS = new Set(['/endpoints.json', '/version.json', '/build.json', '/_whoami']);

/** The page at the edge: five minutes there, asked for again by every browser. */
const PAGE_AT_EDGE = 'public, s-maxage=300, max-age=0, must-revalidate';

/**
 * The service worker with SW_OFF=1, for a worker that went wrong: a browser that has one asks for it anew with each visit,
 * and this one takes over at once, removes what was kept and itself.
 */
export const SW_OFF = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).then(() => self.registration.unregister())));
`;

/** Vite's hashed output: assets/<name>-<hash>.<ext> directly under assets/. */
export const HASHED_ASSET = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

export interface BootManifestLite {
  hash: string;
  bytes: number;
  /** The tiles it was built from: set -> contentHash. */
  builtFrom?: Record<string, string | null>;
}

export interface EndpointDocument {
  v: 1;
  build: string | null;
  gate: string[];
  api: string[];
  pub: string[];
  bootPack: { url: string; hash: string; bytes: number };
}

/** One hashed file that a page may still ask for. */
export interface BuildFile {
  path: string;
  hash: string;
  bytes: number;
  /** When a build without it went out, ms; null: this build's own. */
  replaced: number | null;
}
/** `/build.json`, and `kept.json` in the client build: what deploy/build/keep-previous.mjs reads and writes. */
export interface BuildDocument {
  v: 1;
  files: BuildFile[];
  packs: (ServedPack & { replaced: number | null })[];
}
export const KEPT_FILE = 'kept.json';

/** The page with the endpoint document in front of everything that reads it, behind the charset (which must stand in the first kilobyte). */
export function withEndpoints(html: string, doc: EndpointDocument): string {
  const element = `<script type="application/json" id="fto-endpoints">${JSON.stringify(doc).replace(/</g, '\\u003c')}</script>`;
  const m = /<meta\s+charset[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = m ? m.index + m[0].length : 0;
  return html.slice(0, at) + element + html.slice(at);
}

const readJson = <T>(file: string): T | null => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : null);

const list = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** The client build's own hash: `.build-complete.json` of the build directory (written by tools/dev/build-client.mjs). */
export function clientBuildHash(dir: string): string | null {
  try {
    return (JSON.parse(fs.readFileSync(path.join(dir, '.build-complete.json'), 'utf8')) as { hash?: string }).hash ?? null;
  } catch {
    return null;
  }
}

export const sha32 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex').slice(0, 32);

/** The compressed forms the client build writes beside a text file, in the order of preference: content coding and file suffix. */
export const ENCODED_FORMS: readonly { coding: 'br' | 'gzip'; suffix: string }[] = [
  { coding: 'br', suffix: '.br' },
  { coding: 'gzip', suffix: '.gz' },
];

/** Whether an `Accept-Encoding` header accepts a content coding (RFC 9110 12.5.3: by name or by `*`, a weight of 0 refuses). */
export function acceptsCoding(header: string | string[] | undefined, coding: string): boolean {
  const text = Array.isArray(header) ? header.join(',') : (header ?? '');
  let star: number | null = null;
  for (const part of text.split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (!name) continue;
    const q = params.map((p) => /^q\s*=\s*([0-9.]+)$/.exec(p)).find((m) => m !== null);
    const weight = q ? Number(q[1]) : 1;
    if (name === coding) return weight > 0;
    if (name === '*') star = weight;
  }
  return star !== null && star > 0;
}

/**
 * What to send for a file of the client build: its first compressed form that the request accepts and the
 * build wrote, else the file itself (`coding` null). `varies`: the file has a compressed form, so the answer
 * depends on the request's `Accept-Encoding` whichever form is sent.
 */
export function formToSend(file: string, acceptEncoding: string | string[] | undefined): { file: string; stats: fs.Stats; coding: 'br' | 'gzip' | null; varies: boolean } | null {
  let plain: fs.Stats;
  try {
    plain = fs.statSync(file);
  } catch {
    return null;
  }
  if (!plain.isFile()) return null;
  let varies = false;
  let chosen: { file: string; stats: fs.Stats; coding: 'br' | 'gzip' } | null = null;
  for (const form of ENCODED_FORMS) {
    let stats: fs.Stats;
    try {
      stats = fs.statSync(file + form.suffix);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    varies = true;
    if (chosen === null && acceptsCoding(acceptEncoding, form.coding)) chosen = { file: file + form.suffix, stats, coding: form.coding };
  }
  return chosen ? { ...chosen, varies } : { file, stats: plain, coding: null, varies };
}

const shellRole: RoleModule = {
  kind: 'service',
  async start(ctx: RoleContext): Promise<RoleHandle> {
    const env = ctx.env;
    // STATIC_DIR is the client build. Unset only on the local stack with --page=dev, where the page comes
    // from the Vite dev server and shell serves the boot pack, the mirror and the endpoint document alone.
    const staticDir = env.STATIC_DIR ? path.resolve(env.STATIC_DIR) : null;
    if (staticDir && !fs.existsSync(path.join(staticDir, 'index.html'))) throw new Error(`shell: STATIC_DIR ${staticDir} has no index.html`);
    const clientBuild = env.CLIENT_BUILD ?? (staticDir ? clientBuildHash(staticDir) : null);
    const manifestFile = env.BOOT_MANIFEST ?? 'deploy/boot-manifest.json';
    const boot = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as BootManifestLite;
    if (!/^[0-9a-f]{32}$/.test(boot.hash) || !(boot.bytes > 0)) throw new Error(`shell: ${manifestFile} has no valid hash and size`);
    const bootStale = boot.builtFrom ? bootOfOtherTiles({ builtFrom: boot.builtFrom }, packSetsFromEnv(env)) : [];
    if (bootStale.length > 0) ctx.log.error('boot-pack-of-other-tiles', { hash: boot.hash, sets: bootStale, what: 'every client passes these sets of it over: build the boot pack again and upload it' });
    const bucket = bucketFromEnv('PACKS', env);
    if (!bucket) throw new Error('shell: the PACKS_* bucket variables are needed (the boot pack and the mirror)');
    const client = s3For(bucket);
    const packs = new PackFiles(env.PACK_DIR ?? path.join(os.tmpdir(), 'fto-packs'), (hash) => getBytes(client, bucket, packKey(hash)));
    const bootPack: ServedPack = { hash: boot.hash, bytes: boot.bytes, br: null };
    const listed = packsOf(Object.values(readJson<{ packs: Record<string, unknown> }>(env.PLACE_PACKS ?? 'deploy/place-packs.json')?.packs ?? {}));
    /** What the builds before this one left for the pages that are still open. */
    const kept: BuildDocument = (staticDir ? readJson<BuildDocument>(path.join(staticDir, KEPT_FILE)) : null) ?? { v: 1, files: [], packs: [] };
    const served = new Map([...packsOf(kept.packs), ...listed, bootPack].map((p) => [p.hash, p]));
    const endpoints: EndpointDocument = {
      v: 1,
      build: clientBuild,
      gate: list(env.ENDPOINT_GATE),
      api: list(env.ENDPOINT_API),
      pub: list(env.ENDPOINT_PUB),
      bootPack: { url: `/pack/${boot.hash}.pack`, hash: boot.hash, bytes: boot.bytes },
    };
    const endpointsBody = Buffer.from(JSON.stringify(endpoints));
    let bootLoaded = false;
    let bootError: string | null = null;
    let bootAttempts = 0;
    const t0 = performance.now();
    let stopped = false;

    // Load the boot pack; until it is in, the health check fails, so a deployment with a missing or wrong
    // pack never takes traffic. Retries back off to 30 s.
    void (async () => {
      let wait = 500;
      while (!stopped && !bootLoaded) {
        bootAttempts++;
        try {
          await packs.file(bootPack);
          bootLoaded = true;
          bootError = null;
          ctx.log.info('boot-pack-loaded', { hash: boot.hash, bytes: boot.bytes, ms: Math.round(performance.now() - t0), attempts: bootAttempts });
        } catch (e) {
          bootError = (e as Error).message;
          ctx.log.error('boot-pack-not-loaded', { hash: boot.hash, error: bootError, attempt: bootAttempts });
          await new Promise((r) => setTimeout(r, wait));
          wait = Math.min(30_000, wait * 2);
        }
      }
    })();

    const version = (): Record<string, unknown> => ({ buildId: ctx.build.buildId, commit: ctx.build.commit, clientBuild, bootPack: boot.hash, bootLoaded, bootStale });

    // THE PAGE, as it is sent: made once, because the endpoint document in it is this process's setting.
    const html = staticDir ? Buffer.from(withEndpoints(fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8'), endpoints)) : null;
    const pageForms = html && [
      { coding: 'br' as const, body: brotliCompressSync(html, { params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: html.length } }) },
      { coding: 'gzip' as const, body: gzipSync(html, { level: 9 }) },
      { coding: null, body: html },
    ];
    const sendPage = (req: http.IncomingMessage, res: http.ServerResponse, cache: string): boolean => {
      if (!pageForms) return false;
      const form = pageForms.find((f) => f.coding === null || acceptsCoding(req.headers['accept-encoding'], f.coding))!;
      const etag = `"${sha32(html)}${form.coding ? `-${form.coding}` : ''}"`;
      const headers: Record<string, string> = { ...ISOLATION, 'Content-Type': MIME['.html']!, 'Cache-Control': cache, ETag: etag, Vary: 'Accept-Encoding' };
      if (form.coding) headers['Content-Encoding'] = form.coding;
      if (req.headers['if-none-match'] === etag) res.writeHead(304, headers).end();
      else res.writeHead(200, { ...headers, 'Content-Length': String(form.body.length) }).end(req.method === 'HEAD' ? undefined : form.body);
      return true;
    };

    /**
     * The paths whose bytes the shell meters itself: the packs sent whole (boot) and the build's files (client). The
     * page and the small documents count against the program entry's public budget: the page keeps answering
     * when the client budget is spent (the CDN still holds the hashed files).
     */
    const ownsBytes = (p: string): boolean => {
      if (PUBLIC_DOCUMENTS.has(p) || p === '/' || p === '/index.html') return false;
      if (p.startsWith('/pack/') || p === '/sw.js' || p === '/probe' || HASHED_ASSET.test(p)) return true;
      if (!staticDir) return false;
      try {
        const file = path.normalize(path.join(staticDir, decodeURIComponent(p.slice(1))));
        return file.startsWith(staticDir + path.sep) && fs.statSync(file).isFile();
      } catch {
        return false;
      }
    };

    /** The hash of each file that was asked for, by its path (the build does not change under a running shell). */
    const hashes = new Map<string, Promise<string>>();
    const hashOf = (file: string): Promise<string> => {
      const known = hashes.get(file);
      if (known) return known;
      const hash = (async () => {
        const h = createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) h.update(chunk as Uint8Array);
        return h.digest('hex').slice(0, 32);
      })();
      hashes.set(file, hash);
      // (A read that failed, for want of a file handle say, is no answer to keep.)
      hash.catch(() => hashes.delete(file));
      return hash;
    };

    let buildDocument: Promise<BuildDocument> | null = null;
    const describeBuild = async (): Promise<BuildDocument> => {
      const old = new Set(kept.files.map((f) => f.path));
      const files: BuildFile[] = [];
      const assets = staticDir && path.join(staticDir, 'assets');
      for (const name of assets && fs.existsSync(assets) ? fs.readdirSync(assets) : []) {
        const file = path.join(assets!, name);
        if (HASHED_ASSET.test(`/assets/${name}`) && !old.has(`/assets/${name}`)) files.push({ path: `/assets/${name}`, hash: await hashOf(file), bytes: fs.statSync(file).size, replaced: null });
      }
      // (Each pack once: the one a page of today names is not on its way out.)
      const packs = new Map([...kept.packs, ...[...listed, bootPack].map((p) => ({ ...p, replaced: null }))].map((p) => [p.hash, p]));
      return { v: 1, files: [...files, ...kept.files], packs: [...packs.values()] };
    };

    /** The body of an answer that was admitted. Whoever leaves in the middle of it leaves no file open. */
    const send = (res: http.ServerResponse, body: Readable, admitted: { sent: number }): void => {
      body.on('data', (c: Buffer) => (admitted.sent += c.length));
      body.on('error', () => res.destroy());
      res.on('close', () => body.destroy());
      body.pipe(res);
    };

    const sendPack = async (req: http.IncomingMessage, res: http.ServerResponse, pack: ServedPack): Promise<true> => {
      const br = pack.br && acceptsCoding(req.headers['accept-encoding'], 'br') ? pack.br : null;
      const object: PackObject = br ?? pack;
      const headers: Record<string, string> = { ...SHARED_BYTES, 'Content-Type': MIME['.pack']!, 'Cache-Control': IMMUTABLE, ETag: `"${object.hash}"` };
      if (pack.br) headers['Vary'] = 'Accept-Encoding';
      if (br) headers['Content-Encoding'] = 'br';
      if (req.headers['if-none-match'] === headers['ETag']) {
        res.writeHead(304, headers).end();
        return true;
      }
      headers['Content-Length'] = String(object.bytes);
      if (req.method === 'HEAD') {
        res.writeHead(200, headers).end();
        return true;
      }
      // Reserved before it is sent (a hard stop); past the budget or the stream caps, the bucket's presigned copy.
      const admitted = admitAnswer(ctx.egress, 'boot', object.bytes, req, res);
      if (!admitted) {
        // (The copy as it is read: the bucket does not say how an object is compressed.)
        const url = await presignGet(client, bucket, packKey(pack.hash), Date.now());
        res.writeHead(302, { ...SHARED_BYTES, Location: url, 'Cache-Control': 'no-store', 'Content-Length': '0' });
        res.end();
        return true;
      }
      const file = await packs.open(object).catch((e: unknown) => {
        ctx.log.error('pack-not-read', { hash: object.hash, error: (e as Error).message });
        return null;
      });
      if (res.destroyed) {
        await file?.close();
        return true;
      }
      if (!file) return empty(res, 503, { ...SHARED_BYTES, 'Retry-After': '5' });
      res.writeHead(200, headers);
      send(res, file.createReadStream(), admitted);
      return true;
    };

    const sendStatic = async (req: http.IncomingMessage, res: http.ServerResponse, rel: string, cache: string): Promise<boolean> => {
      if (!staticDir) return false;
      const file = path.normalize(path.join(staticDir, rel));
      if (!file.startsWith(staticDir + path.sep) && file !== staticDir) return empty(res, 404, ISOLATION);
      // A compressed form is a way to send its file, not a file of the build to ask for.
      if (ENCODED_FORMS.some((f) => file.endsWith(f.suffix) && fs.existsSync(file.slice(0, -f.suffix.length)))) return empty(res, 404, ISOLATION);
      const form = formToSend(file, req.headers['accept-encoding']);
      if (!form) return false;
      const st = form.stats;
      const etag = `"${await hashOf(form.file)}${form.coding ? `-${form.coding}` : ''}"`;
      if (res.destroyed) return true;
      const headers: Record<string, string> = { ...ISOLATION, 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': cache, ETag: etag };
      if (form.varies) headers['Vary'] = 'Accept-Encoding';
      if (form.coding) headers['Content-Encoding'] = form.coding;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers).end();
        return true;
      }
      // A piece of a file that is sent as it lies there (a page that shares its line with a flight asks for long ones so).
      const asked = form.coding ? null : /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      const whole = !asked || Number(asked[1]) >= st.size || Number(asked[2]) < Number(asked[1]) || (req.headers['if-range'] ?? etag) !== etag;
      const start = whole ? 0 : Number(asked[1]);
      const end = whole ? st.size : Math.min(st.size, Number(asked[2]) + 1);
      const status = whole ? 200 : 206;
      if (!whole) headers['Content-Range'] = `bytes ${start}-${end - 1}/${st.size}`;
      headers['Content-Length'] = String(end - start);
      if (req.method === 'HEAD') {
        res.writeHead(status, headers).end();
        return true;
      }
      // The length is reserved before a byte is sent: the client budget is a hard stop.
      const admitted = admitAnswer(ctx.egress, 'client', end - start, req, res);
      if (!admitted) return limited(res, ctx.egress, ISOLATION);
      res.writeHead(status, headers);
      send(res, fs.createReadStream(form.file, whole ? {} : { start, end: end - 1 }), admitted);
      return true;
    };

    ctx.http.add(async (req, res) => {
      const { path: p, query } = splitUrl(req);
      if (await deviceTicket(req, res, p)) return true;
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return false;
      if (p === '/endpoints.json') {
        res.writeHead(200, { ...ISOLATION, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': String(endpointsBody.length) });
        res.end(req.method === 'HEAD' ? undefined : endpointsBody);
        return true;
      }
      if (p === '/version.json') return json(res, 200, version(), ISOLATION);
      if (p === '/build.json') {
        buildDocument ??= describeBuild();
        // (A read that failed is no answer to keep.)
        buildDocument.catch(() => (buildDocument = null));
        return json(res, 200, await buildDocument, { ...ISOLATION, 'Cache-Control': 'no-cache' });
      }
      if (p === '/_whoami') return json(res, 200, { remote: req.socket.remoteAddress, address: clientAddress(req), headers: addressHeaders(req) }, ISOLATION);
      if (p.startsWith('/pack/')) {
        if (req.method === 'OPTIONS') return empty(res, 204, SHARED_BYTES);
        const pack = query === null ? served.get(/^\/pack\/([0-9a-f]{32})\.pack$/.exec(p)?.[1] ?? '') : undefined;
        return pack ? sendPack(req, res, pack) : empty(res, 404, SHARED_BYTES);
      }
      if (p.startsWith('/p/')) return false; // the mirror handler, added below
      // Source maps hold the private sources: never served unless the local stack asks for them.
      if (p.endsWith('.map') && env.SHELL_SOURCE_MAPS !== '1') return empty(res, 404, ISOLATION);
      if (p === '/') return sendPage(req, res, PAGE_AT_EDGE);
      if (p === '/index.html') return sendPage(req, res, 'no-cache');
      if (p === '/probe') return sendStatic(req, res, 'probe.html', 'no-cache');
      if (p === '/sw.js' && env.SW_OFF === '1') {
        res.writeHead(200, { ...ISOLATION, 'Content-Type': MIME['.js']!, 'Cache-Control': 'no-cache', 'Content-Length': String(SW_OFF.length) });
        res.end(req.method === 'HEAD' ? undefined : SW_OFF);
        return true;
      }
      const hashed = HASHED_ASSET.test(p);
      if (hashed && query !== null) return empty(res, 404, ISOLATION);
      return sendStatic(req, res, decodeURIComponent(p.slice(1)), hashed ? IMMUTABLE : 'no-cache');
    }, { metered: ownsBytes });
    ctx.http.add(createMirrorHandler(mirrorOptionsFromEnv(ctx)), { metered: (p) => p.startsWith('/p/') });
    ctx.log.info('shell-ready', { staticDir, clientBuild, bootPack: boot.hash, endpoints: { gate: endpoints.gate.length, api: endpoints.api.length, pub: endpoints.pub.length } });

    return {
      health: () => ({ ok: bootLoaded, detail: { ...version(), bootError, bootAttempts } }),
      drain: async () => {
        stopped = true;
      },
    };
  },
};

export default shellRole;
