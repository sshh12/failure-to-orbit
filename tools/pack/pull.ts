/**
 * The other direction of `upload`: the packs a deployment hands its players, into data/packs, for a clone that has none.
 * Anonymous: the deployment's own pack list names every object by a presigned address in the bucket, and the shell's
 * mirror where it names no bucket. Every object is checked against its content address before it takes its place, one
 * that is there already is not fetched again, and nothing on disk is ever replaced: a set packed here from another bake
 * is refused, never re-pointed.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { PackList, PackListMirror, PackRef, TilePackIndex } from '../../src/core/contracts/terrain';
import { decodeIndexHeader, indexHeaderLength, validatePackList } from '../../src/terrain/packIndex';
import { type CurrentPointer, readCurrent } from './packer';

const ATTEMPTS = 5;
/** A pack is at most 268 MB: longer than this for one is a connection that hangs. */
const OBJECT_TIMEOUT_MS = 30 * 60_000;

export interface PullOptions {
  /** The deployment: its shell's address. */
  from: string;
  /** Set names; null: every set of the pack list. */
  sets: string[] | null;
  /** data/packs. */
  out: string;
  log: (line: string) => void;
  fetch?: typeof fetch;
  /** Ms before attempt `n` (2, 3...). */
  pause?: (n: number) => number;
}

const temp = (file: string): string => `${file}.${process.pid}.part`;

/** The object's bytes from one mirror, in order. */
async function* objectFrom(get: typeof fetch, m: PackListMirror, hash: string, bytes: number): AsyncGenerator<Uint8Array> {
  const ok = (r: Response): Response => {
    if (r.status !== 200 || !r.body) throw new Error(`the ${m.id} answered ${r.status} for ${hash}`);
    return r;
  };
  if (m.mode === 'slices') {
    for (let n = 0; n * m.sliceBytes! < bytes; n++) yield new Uint8Array(await ok(await get(`${m.base}${hash}/${m.sliceBytes}/${n}`, { signal: AbortSignal.timeout(60_000) })).arrayBuffer());
    return;
  }
  const url = m.objects ? m.objects[hash] : `${m.base}${hash}`;
  if (url === undefined) throw new Error(`the ${m.id} does not name ${hash}`);
  yield* Readable.fromWeb(ok(await get(url, { signal: AbortSignal.timeout(OBJECT_TIMEOUT_MS) })).body as ReadableStream<Uint8Array>) as AsyncIterable<Uint8Array>;
}

/** Fetch an object into `file` unless it is there. Returns the bytes fetched. */
async function fetchObject(o: PullOptions, mirrors: PackListMirror[], ref: PackRef, file: string): Promise<number> {
  if (fs.existsSync(file)) {
    if (fs.statSync(file).size !== ref.bytes) throw new Error(`${file} has ${fs.statSync(file).size} bytes, not ${ref.bytes}: remove it and pull again`);
    return 0;
  }
  const part = temp(file);
  for (let attempt = 1; ; attempt++) {
    try {
      const sha = createHash('sha256');
      let bytes = 0;
      const out = await fs.promises.open(part, 'w');
      try {
        for await (const b of objectFrom(o.fetch ?? fetch, mirrors[(attempt - 1) % mirrors.length]!, ref.hash, ref.bytes)) {
          sha.update(b);
          bytes += b.length;
          await out.writeFile(b);
        }
      } finally {
        await out.close();
      }
      const got = sha.digest('hex').slice(0, ref.hash.length);
      if (bytes !== ref.bytes || got !== ref.hash) throw new Error(`${ref.hash} arrived as ${bytes} bytes that hash to ${got}`);
      fs.renameSync(part, file);
      return bytes;
    } catch (e) {
      fs.rmSync(part, { force: true });
      if (attempt === ATTEMPTS) throw e;
      o.log(`${(e as Error).message}; again`);
      await new Promise((resolve) => setTimeout(resolve, (o.pause ?? ((n) => 1000 * 2 ** n))(attempt)));
    }
  }
}

function readIndex(file: string): TilePackIndex {
  const b = fs.readFileSync(file);
  return decodeIndexHeader(b.subarray(8, 8 + indexHeaderLength(b.subarray(0, 8))));
}

export async function pull(o: PullOptions): Promise<{ sets: number; fetched: number; bytes: number }> {
  const get = o.fetch ?? fetch;
  const json = async (url: string): Promise<unknown> => {
    const r = await get(url);
    if (r.status !== 200) throw new Error(`${url} answered ${r.status}`);
    return r.json();
  };
  const endpoints = (await json(`${o.from}/endpoints.json`)) as { api: string[]; bootPack: { url: string; hash: string; bytes: number } };
  const list: PackList = validatePackList(await json(`${endpoints.api[0]}/packs.json`));
  const names = o.sets ?? Object.keys(list.sets).sort();
  for (const set of names) {
    const there = list.sets[set];
    if (!there) throw new Error(`the deployment has no set "${set}" (it has ${Object.keys(list.sets).sort().join(', ')})`);
    const here = readCurrent(o.out, set);
    if (here && here.index !== there.index) throw new Error(`${set} is packed here from other tiles (index ${here.index}, the deployment's is ${there.index}): nothing was changed`);
  }
  let fetched = 0;
  let bytes = 0;
  const take = async (mirrors: PackListMirror[], what: string, ref: PackRef, file: string): Promise<void> => {
    const t0 = performance.now();
    const n = await fetchObject(o, mirrors, ref, file);
    if (n === 0) return;
    fetched++;
    bytes += n;
    o.log(`${what}: ${ref.hash} ${(n / 1e6).toFixed(1)} MB in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  };
  for (const set of names) {
    const dir = path.join(o.out, set);
    fs.mkdirSync(dir, { recursive: true });
    const { index, indexBytes } = list.sets[set]!;
    const indexFile = path.join(dir, `${index}.idx`);
    await take(list.mirrors, set, { hash: index, bytes: indexBytes }, indexFile);
    const h = readIndex(indexFile);
    for (const p of h.packs) await take(list.mirrors, set, p, path.join(dir, `${p.hash}.pack`));
    // (The pointer last: a set that names it is whole.)
    if (!readCurrent(o.out, set)) {
      const pointer: CurrentPointer = { set, type: h.type, index, indexBytes, packs: h.packs, contentHash: h.contentHash, packedAt: new Date().toISOString() };
      const file = path.join(dir, 'current.json');
      fs.writeFileSync(temp(file), JSON.stringify(pointer));
      fs.renameSync(temp(file), file);
    }
  }
  const boot = endpoints.bootPack;
  fs.mkdirSync(path.join(o.out, 'boot'), { recursive: true });
  await take([{ id: 'shell', mode: 'ranges', objects: { [boot.hash]: new URL(boot.url, `${o.from}/`).href } }], 'boot pack', boot, path.join(o.out, 'boot', `${boot.hash}.pack`));
  return { sets: names.length, fetched, bytes };
}
