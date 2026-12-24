/**
 * Upload of packs, indexes and the boot pack to the packs bucket (S3 API), and the bucket's CORS rule.
 *
 * Resumable at the granularity of one object: every key is content-addressed (`p/<hash>`), an object that
 * exists already is skipped after its size is checked, and nothing is ever overwritten or deleted. After a
 * set is complete, deploy/pack-sets.json (tracked) records it: that file is what the pack-list service of
 * the deployed roles offers. The boot pack is recorded in deploy/boot-manifest.json the same way.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GetBucketCorsCommand, PutBucketCorsCommand, type S3Client } from '@aws-sdk/client-s3';
import { headSize, packKey, putIfAbsent, type BucketConfig } from './bucket';
import type { PackList } from '../../src/core/packs';
import type { PackSetEntry, PackSetsDoc } from './packList';

export interface UploadProgress {
  key: string;
  bytes: number;
  uploaded: boolean;
  seconds: number;
}

const ATTEMPTS = 4;

/** Upload one object file under `p/<hash>`; skipped when it exists with the same size, sent again when the connection fails. */
export async function uploadObject(client: S3Client, b: BucketConfig, hash: string, file: string): Promise<UploadProgress> {
  const bytes = fs.statSync(file).size;
  const t0 = performance.now();
  let uploaded = false;
  for (let attempt = 1; ; attempt++) {
    try {
      uploaded = await putIfAbsent(client, b, packKey(hash), fs.createReadStream(file), bytes);
      break;
    } catch (e) {
      if (attempt === ATTEMPTS) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  return { key: packKey(hash), bytes, uploaded, seconds: (performance.now() - t0) / 1000 };
}

/** Upload every object of the named sets (packs first, the index last, so an index never names a missing pack). */
export async function uploadSets(o: {
  client: S3Client;
  bucket: BucketConfig;
  packsDir: string;
  sets: string[];
  setsFile: string;
  log: (line: string) => void;
}): Promise<{ objects: number; uploaded: number; bytes: number; seconds: number }> {
  let objects = 0;
  let uploaded = 0;
  let bytes = 0;
  const t0 = performance.now();
  const doc: PackSetsDoc = fs.existsSync(o.setsFile) ? (JSON.parse(fs.readFileSync(o.setsFile, 'utf8')) as PackSetsDoc) : { v: 1, uploadedAt: '', sets: {} };
  for (const set of o.sets) {
    const cur = JSON.parse(fs.readFileSync(path.join(o.packsDir, set, 'current.json'), 'utf8')) as PackSetEntry & { set: string };
    const list = [...cur.packs.map((p) => ({ hash: p.hash, file: path.join(o.packsDir, set, `${p.hash}.pack`) })), { hash: cur.index, file: path.join(o.packsDir, set, `${cur.index}.idx`) }];
    for (const { hash, file } of list) {
      const r = await uploadObject(o.client, o.bucket, hash, file);
      objects++;
      if (r.uploaded) {
        uploaded++;
        bytes += r.bytes;
      }
      o.log(`${set}: ${r.key} ${(r.bytes / 1e6).toFixed(1)} MB ${r.uploaded ? `uploaded in ${r.seconds.toFixed(1)} s (${((r.bytes * 8) / 1e6 / r.seconds).toFixed(1)} Mbit/s)` : 'present'}`);
    }
    doc.sets[set] = { type: cur.type, index: cur.index, indexBytes: cur.indexBytes, packs: cur.packs, contentHash: cur.contentHash };
    doc.uploadedAt = new Date().toISOString();
    fs.writeFileSync(o.setsFile, `${JSON.stringify(doc, null, 1)}\n`);
  }
  return { objects, uploaded, bytes, seconds: (performance.now() - t0) / 1000 };
}

/**
 * Upload the packs of things and places of deploy/place-packs.json, each as it is read and as it goes over the wire (the shell hands
 * out either). `dir`: where they were made, `<hash>.pack` and `<hash>.br`.
 */
export async function uploadPlacePacks(client: S3Client, b: BucketConfig, list: PackList, dir: string, log: (line: string) => void): Promise<{ objects: number; uploaded: number }> {
  let objects = 0;
  let uploaded = 0;
  for (const [of, pack] of Object.entries(list.packs)) {
    for (const [hash, bytes, file] of [[pack.hash, pack.bytes, `${pack.hash}.pack`], [pack.br.hash, pack.br.bytes, `${pack.hash}.br`]] as const) {
      const at = path.join(dir, file);
      if (!fs.existsSync(at) || fs.statSync(at).size !== bytes) throw new Error(`the pack "${of}" on record is not the one in ${dir}: bake it again`);
      const r = await uploadObject(client, b, hash, at);
      objects++;
      if (r.uploaded) uploaded++;
    }
    log(`${of}: ${(pack.br.bytes / 1000).toFixed(0)} kB`);
  }
  return { objects, uploaded };
}

/** The packs of things and places that the bucket has not, or not whole. */
export async function missingPlacePacks(client: S3Client, b: BucketConfig, list: PackList): Promise<string[]> {
  const missing: string[] = [];
  for (const [of, pack] of Object.entries(list.packs)) {
    for (const { hash, bytes } of [pack, pack.br]) if ((await headSize(client, b, packKey(hash))) !== bytes) missing.push(`${hash} (${of})`);
  }
  return missing;
}

/** Check that every object a pack-sets document names is in the bucket with its size. */
export async function verifySets(client: S3Client, b: BucketConfig, doc: PackSetsDoc): Promise<{ missing: string[]; checked: number }> {
  const missing: string[] = [];
  let checked = 0;
  for (const s of Object.values(doc.sets)) {
    for (const { hash, bytes } of [...s.packs, { hash: s.index, bytes: s.indexBytes }]) {
      checked++;
      const n = await headSize(client, b, packKey(hash));
      if (n !== bytes) missing.push(`${hash} (${n === null ? 'absent' : `${n} bytes, expected ${bytes}`})`);
    }
  }
  return { missing, checked };
}

/** The local stack's page: the browser specs of a deployment run inside the stack, whose page is their origin. */
const LOCAL_ORIGINS = ['http://127.0.0.1:47200', 'http://localhost:47200'];

/**
 * Let the pages of `origins` (and the local stack's) read the packs, and nobody else's: the presigned URLs work from any
 * program, but no other site's page can read the bytes. Exact origins: the bucket honours no wildcard inside one.
 */
export async function setPacksCors(client: S3Client, b: BucketConfig, origins: string[]): Promise<unknown> {
  for (const o of origins) if (new URL(o).origin !== o) throw new Error(`"${o}" is no origin (scheme, host and port, without a path)`);
  const rule = { AllowedOrigins: [...origins, ...LOCAL_ORIGINS], AllowedMethods: ['GET', 'HEAD'], AllowedHeaders: ['Range'], ExposeHeaders: ['Content-Range', 'Content-Length', 'ETag'], MaxAgeSeconds: 86400 };
  await client.send(new PutBucketCorsCommand({ Bucket: b.bucket, CORSConfiguration: { CORSRules: [rule] } }));
  return (await client.send(new GetBucketCorsCommand({ Bucket: b.bucket }))).CORSRules;
}
