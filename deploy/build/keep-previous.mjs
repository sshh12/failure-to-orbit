#!/usr/bin/env node
/**
 * The hashed files of the builds before this one, put beside the new ones: a page that was opened before a deploy, or that
 * the edge still hands out after it, asks for its late chunks under names no new build has.
 *
 *   node deploy/build/keep-previous.mjs --from=<host of the page> --into=<client build>
 *
 * Reads `/build.json` of the page that is up now, fetches what it lists (its own files and those it kept itself), checks each
 * by its hash and writes it with its compressed forms into the build; `kept.json` there says what is kept, since when, and
 * which packs the older pages name (those are in the bucket, which forgets nothing). A file goes KEPT_MS after the build
 * without it went out, or earlier when more than MOST_BYTES would be kept.
 *
 * IT NEVER STOPS A DEPLOY: no page there yet, a page that does not answer or a file that does not arrive is said in the log.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync, gzipSync } from 'node:zlib';

/** Longer than anybody plays in one sitting. */
export const KEPT_MS = 48 * 3_600_000;
/** Some eight builds of which everything changed. */
export const MOST_BYTES = 80e6;
const AT_ONCE = 6;
const REQUEST_MS = 30_000;
const ALL_MS = 180_000;
/** (The shell's own rule for a hashed file: a name alone, nothing that leads out of the directory.) */
const NAME = /^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/** One GET that takes brotli: the body as it came over the wire (no client of its own that decodes it). */
function get(url, signal) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'http:' ? http : https).get(url, { headers: { 'Accept-Encoding': 'br' }, signal, timeout: REQUEST_MS }, (res) => {
      const parts = [];
      res.on('data', (p) => parts.push(p));
      res.on('error', reject);
      res.on('end', () => (res.statusCode === 200 ? resolve({ body: Buffer.concat(parts), br: res.headers['content-encoding'] === 'br' }) : reject(new Error(`${url.pathname} answered ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error(`${url.pathname} did not answer`)));
    req.on('error', reject);
  });
}

export async function keepPrevious({ from, into, now = Date.now(), log = console.log }) {
  const page = new URL(/^https?:/.test(from) ? from : `https://${from}`);
  const signal = AbortSignal.timeout(ALL_MS);
  let before;
  try {
    const { body, br } = await get(new URL('/build.json', page), signal);
    before = JSON.parse((br ? brotliDecompressSync(body) : body).toString('utf8'));
    if (before?.v !== 1) throw new Error('its /build.json is of another version');
  } catch (e) {
    log(`keep-previous: nothing is kept, there is no page to ask at ${page.host} (${e.message})`);
    return { files: 0, bytes: 0, packs: 0 };
  }
  const recent = (things) => things.map((t) => ({ ...t, replaced: t.replaced ?? now })).filter((t) => now - t.replaced < KEPT_MS);
  const wanted = [];
  let bytes = 0;
  for (const f of recent(before.files).sort((a, b) => b.replaced - a.replaced)) {
    if (!NAME.test(f.path) || fs.existsSync(path.join(into, f.path)) || bytes + f.bytes > MOST_BYTES) continue;
    bytes += f.bytes;
    wanted.push(f);
  }
  const files = [];
  const one = async (f) => {
    try {
      const { body, br } = await get(new URL(f.path, page), signal);
      const plain = br ? brotliDecompressSync(body) : body;
      if (createHash('sha256').update(plain).digest('hex').slice(0, f.hash.length) !== f.hash) throw new Error(`${f.path} arrived with other bytes than its hash`);
      const file = path.join(into, f.path);
      if (br) {
        fs.writeFileSync(`${file}.br`, body);
        fs.writeFileSync(`${file}.gz`, gzipSync(plain, { level: 9 }));
      }
      fs.writeFileSync(file, plain);
      files.push({ path: f.path, hash: f.hash, bytes: f.bytes, replaced: f.replaced });
    } catch (e) {
      log(`keep-previous: ${e.message}`);
    }
  };
  fs.mkdirSync(path.join(into, 'assets'), { recursive: true });
  const queue = [...wanted];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) await one(f);
  }));
  const packs = recent(before.packs);
  fs.writeFileSync(path.join(into, 'kept.json'), JSON.stringify({ v: 1, files, packs }));
  const kept = { files: files.length, bytes: files.reduce((a, f) => a + f.bytes, 0), packs: packs.length };
  log(`keep-previous: ${kept.files} of ${wanted.length} files (${(kept.bytes / 1e6).toFixed(1)} MB) and the names of ${kept.packs} packs of the builds before, from ${page.host}`);
  return kept;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = Object.fromEntries(process.argv.slice(2).map((a) => /^--([a-z]+)=(.*)$/.exec(a)?.slice(1) ?? [a, true]));
  if (typeof opts.into !== 'string' || typeof opts.from !== 'string') {
    console.error('usage: node deploy/build/keep-previous.mjs --from=<host of the page> --into=<client build>');
    process.exit(2);
  }
  if (opts.from === '') console.log('keep-previous: no page is named, nothing is kept');
  else await keepPrevious(opts).catch((e) => console.log(`keep-previous: nothing more is kept (${e.message})`));
}
