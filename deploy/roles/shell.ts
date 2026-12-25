/**
 * The `shell` role: the static front end. No socket, no volume, CDN on.
 *
 *   /, /index.html          the client build's page, `no-cache` (the CDN would hold HTML for two hours)
 *   /endpoints.json         the endpoint document { v, build, gate[], api[], pub[], bootPack }, `no-cache`;
 *                           from ENDPOINT_GATE, ENDPOINT_API, ENDPOINT_PUB (comma-separated, in order)
 *   /assets/<name>-<hash>.* hashed build assets, immutable; other files of the build revalidate
 *   /boot/<hash>.pack       the boot pack, loaded ONCE at start from the packs bucket (p/<hash>, the hash and
 *                           size of BOOT_MANIFEST), verified by SHA-256, held in memory, immutable
 *   /p/<hash>/<S>/<n>       the packs mirror (deploy/roles/packs.ts), carried by shell up to stage 2
 *   /healthz                200 only once the boot pack is loaded and verified; 503 before
 *   /version.json           buildId, client build hash, boot pack hash, and the sets of it that are of other tiles
 *   /_whoami                the address headers the origin received (the CDN measurement)
 *
 * Egress budgets per UTC day (settings), each a hard stop (a response's length is reserved
 * at admission, deploy/roles/egress.ts), each with a share per client address: the client build's files and the
 * mirror (then 429; the page keeps answering, and a file the browser holds is confirmed with a 304 that costs
 * nothing); the boot pack, and 16 responses of it at once, 2 per address (then a 302 to the presigned copy in the
 * bucket). The page, the endpoint document, version.json and /_whoami count
 * against the public budget of the program entry (deploy/main.ts). A file's ETag is its content's, so a deploy
 * sends again only what it changed. Every hashed route (/p/, /boot/, hashed assets) answers
 * 404 with no body to a request with a query string; a source map (*.map) is 404 unless SHELL_SOURCE_MAPS=1
 * (set by the local stack only: the maps hold the private sources).
 *
 * TEXT IS SENT COMPRESSED (what any production static host does): the client build holds,
 * beside each of its text files of a kilobyte or more, the file's brotli and gzip forms (`<file>.br`,
 * `<file>.gz`, written by tools/dev/build-client.mjs). A request that accepts one (`Accept-Encoding`) is
 * answered with it - brotli first - under `Content-Encoding`, with `Vary: Accept-Encoding`, an ETag of that
 * form and its own length; the budgets count the bytes that are sent. A request that accepts neither, and a
 * file without the forms (the packs, the boot pack, images, sound: binary and compressed already), get the
 * file as it is. The forms are not addresses of their own: `/assets/x.js.br` is 404.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { getBytes, packKey, presignGet, s3For, bucketFromEnv, type BucketConfig } from '../packs/bucket';
import { bootOfOtherTiles, packSetsFromEnv } from '../packs/packList';
import { addressHeaders, clientAddress, empty, IMMUTABLE, ISOLATION, json, limited, SHARED_BYTES, splitUrl } from './http';
import { createMirrorHandler, mirrorOptionsFromEnv } from './packs';
import type { RoleContext, RoleHandle, RoleModule } from './types';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.webp': 'image/webp',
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
};

/** The shell's small documents: metered by the program entry against the public budget, not by the shell. */
const PUBLIC_DOCUMENTS = new Set(['/endpoints.json', '/version.json', '/_whoami']);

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

/** Load the boot pack from the bucket and verify it; throws with the reason (the caller retries). */
export async function loadBootPack(b: BucketConfig, m: BootManifestLite): Promise<Uint8Array> {
  const bytes = await getBytes(s3For(b), b, packKey(m.hash));
  if (bytes.length !== m.bytes) throw new Error(`boot pack ${m.hash}: ${bytes.length} bytes in the bucket, the manifest says ${m.bytes}`);
  const h = sha32(bytes);
  if (h !== m.hash) throw new Error(`boot pack ${m.hash}: the bucket object hashes to ${h}`);
  return bytes;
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
    const endpoints: EndpointDocument = {
      v: 1,
      build: clientBuild,
      gate: list(env.ENDPOINT_GATE),
      api: list(env.ENDPOINT_API),
      pub: list(env.ENDPOINT_PUB),
      bootPack: { url: `/boot/${boot.hash}.pack`, hash: boot.hash, bytes: boot.bytes },
    };
    const endpointsBody = Buffer.from(JSON.stringify(endpoints));
    let bootBytes: Uint8Array | null = null;
    let bootError: string | null = null;
    let bootAttempts = 0;
    const t0 = performance.now();
    let stopped = false;

    // Load the boot pack; until it is in, the health check fails, so a deployment with a missing or wrong
    // pack never takes traffic. Retries back off to 30 s.
    void (async () => {
      let wait = 500;
      while (!stopped && bootBytes === null) {
        bootAttempts++;
        try {
          bootBytes = await loadBootPack(bucket, boot);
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

    const version = (): Record<string, unknown> => ({ buildId: ctx.build.buildId, commit: ctx.build.commit, clientBuild, bootPack: boot.hash, bootLoaded: bootBytes !== null, bootStale });

    /**
     * The paths whose bytes the shell meters itself: the boot pack (boot) and the build's files (client). The
     * page and the small documents count against the program entry's public budget: the page keeps answering
     * when the client budget is spent (the CDN still holds the hashed files).
     */
    const ownsBytes = (p: string): boolean => {
      if (PUBLIC_DOCUMENTS.has(p) || p === '/' || p === '/index.html') return false;
      if (p.startsWith('/boot/') || HASHED_ASSET.test(p)) return true;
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

    const sendStatic = async (req: http.IncomingMessage, res: http.ServerResponse, rel: string, cache: string, route: 'client' | null): Promise<boolean> => {
      if (!staticDir) return false;
      const file = path.normalize(path.join(staticDir, rel));
      if (!file.startsWith(staticDir + path.sep) && file !== staticDir) return empty(res, 404, ISOLATION);
      // A compressed form is a way to send its file, not a file of the build to ask for.
      if (ENCODED_FORMS.some((f) => file.endsWith(f.suffix) && fs.existsSync(file.slice(0, -f.suffix.length)))) return empty(res, 404, ISOLATION);
      const form = formToSend(file, req.headers['accept-encoding']);
      if (!form) return false;
      const st = form.stats;
      const etag = `"${await hashOf(form.file)}${form.coding ? `-${form.coding}` : ''}"`;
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
      // The length is reserved before a byte is sent: the client budget is a hard stop. (The page,
      // route null, is admitted by the program entry.)
      const admission = route === null ? null : ctx.egress.admit(route, end - start, clientAddress(req));
      if (route !== null && !admission) return limited(res, ctx.egress, ISOLATION);
      res.writeHead(status, headers);
      let sent = 0;
      const stream = fs.createReadStream(form.file, whole ? {} : { start, end: end - 1 });
      stream.on('data', (c) => (sent += c.length));
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        admission?.settle(sent);
      });
      stream.pipe(res);
      return true;
    };

    ctx.http.add(async (req, res) => {
      const { path: p, query } = splitUrl(req);
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return false;
      if (p === '/endpoints.json') {
        res.writeHead(200, { ...ISOLATION, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': String(endpointsBody.length) });
        res.end(req.method === 'HEAD' ? undefined : endpointsBody);
        return true;
      }
      if (p === '/version.json') return json(res, 200, version(), ISOLATION);
      if (p === '/_whoami') return json(res, 200, { remote: req.socket.remoteAddress, address: clientAddress(req), headers: addressHeaders(req) }, ISOLATION);
      const bm = /^\/boot\/([0-9a-f]{32})\.pack$/.exec(p);
      if (bm) {
        if (req.method === 'OPTIONS') return empty(res, 204, SHARED_BYTES);
        if (query !== null || bm[1] !== boot.hash) return empty(res, 404, SHARED_BYTES);
        if (bootBytes === null) return empty(res, 503, { ...SHARED_BYTES, 'Retry-After': '5' });
        const headers = { ...SHARED_BYTES, 'Content-Type': 'application/octet-stream', 'Cache-Control': IMMUTABLE, 'Accept-Ranges': 'bytes' };
        const r = /^bytes=(\d+)-(\d*)$/.exec(typeof req.headers.range === 'string' ? req.headers.range : '');
        let body = bootBytes;
        let status = 200;
        const extra: Record<string, string> = {};
        if (r) {
          const start = Number(r[1]);
          const end = r[2] === '' ? bootBytes.length : Math.min(bootBytes.length, Number(r[2]) + 1);
          if (start >= end) return empty(res, 416, { ...SHARED_BYTES, 'Content-Range': `bytes */${bootBytes.length}` });
          body = bootBytes.subarray(start, end);
          status = 206;
          extra['Content-Range'] = `bytes ${start}-${end - 1}/${bootBytes.length}`;
        }
        if (req.method === 'HEAD') {
          res.writeHead(status, { ...headers, ...extra, 'Content-Length': String(body.length) }).end();
          return true;
        }
        // Reserved before it is sent (a hard stop); past the budget or the stream caps, the bucket's presigned copy.
        const admission = ctx.egress.admit('boot', body.length, clientAddress(req));
        if (!admission) {
          const url = await presignGet(client, bucket, packKey(boot.hash), Date.now());
          res.writeHead(302, { ...SHARED_BYTES, Location: url, 'Cache-Control': 'no-store', 'Content-Length': '0' });
          res.end();
          return true;
        }
        res.writeHead(status, { ...headers, ...extra, 'Content-Length': String(body.length) });
        // Counted whole (a response from memory has no partial count); the close frees the stream slot.
        res.on('close', () => admission.settle(body.length));
        res.end(body);
        return true;
      }
      if (p.startsWith('/p/')) return false; // the mirror handler, added below
      // Source maps hold the private sources: never served unless the local stack asks for them.
      if (p.endsWith('.map') && env.SHELL_SOURCE_MAPS !== '1') return empty(res, 404, ISOLATION);
      if (p === '/' || p === '/index.html') return sendStatic(req, res, 'index.html', 'no-cache', null);
      const hashed = HASHED_ASSET.test(p);
      if (hashed && query !== null) return empty(res, 404, ISOLATION);
      return sendStatic(req, res, decodeURIComponent(p.slice(1)), hashed ? IMMUTABLE : 'no-cache', 'client');
    }, { metered: ownsBytes });
    ctx.http.add(createMirrorHandler(mirrorOptionsFromEnv(ctx)), { metered: (p) => p.startsWith('/p/') });
    ctx.log.info('shell-ready', { staticDir, clientBuild, bootPack: boot.hash, endpoints: { gate: endpoints.gate.length, api: endpoints.api.length, pub: endpoints.pub.length } });

    return {
      health: () => ({ ok: bootBytes !== null, detail: { ...version(), bootError, bootAttempts } }),
      drain: async () => {
        stopped = true;
      },
    };
  },
};

export default shellRole;
