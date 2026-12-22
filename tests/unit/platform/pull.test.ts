/**
 * `tools/pack pull` (tools/pack/pull.ts): what a deployment hands its players, fetched into an empty data/packs without
 * a credential, through the bucket's presigned addresses and through the shell's mirror.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBucketStandIn, type StandIn } from '../../../deploy/local/bucketStandIn';
import { bootOfOtherTiles, createPackListService, packSetsFromDir } from '../../../deploy/packs/packList';
import { packSet, readCurrent } from '../../../tools/pack/packer';
import { pull } from '../../../tools/pack/pull';
import { verifySetBytes } from '../../../tools/pack/verify';
import { syntheticTileRoot } from '../../../tools/terrain-core/fixtures';

const SET = 'fixture-moon';
const BOOT = Buffer.from('FPB1 a boot pack');
const boot = { url: '/boot/x.pack', hash: createHash('sha256').update(BOOT).digest('hex').slice(0, 32), bytes: BOOT.length };
let tmp: string;
let tiles: string;
let there: string;
let standIn: StandIn;
let order: ('bucket' | 'mirror')[] = ['bucket', 'mirror'];
let server: http.Server;
let from: string;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-pull-'));
  tiles = await syntheticTileRoot();
  there = path.join(tmp, 'there');
  await packSet({ dir: path.join(tiles, SET), set: SET, type: 'tiles', out: there, minBytes: 48 * 1024, maxBytes: 160 * 1024, cutModulus: 4, smallSetBytes: 0 });
  standIn = await startBucketStandIn({ packsDir: there, bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
  server = http.createServer(async (req, res) => {
    if (req.url === '/endpoints.json') return res.end(JSON.stringify({ api: [from], bootPack: boot }));
    if (req.url === boot.url) return res.end(BOOT);
    const service = createPackListService({ bucket: { bucket: 'packs', endpoint: standIn.url, region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's', pathStyle: true }, mirror: { base: `${standIn.url}/m/p/`, mode: 'slices', sliceBytes: 64 * 1024 }, order, sets: () => packSetsFromDir(there), now: () => Date.now() });
    return res.end(JSON.stringify(await service.get()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  from = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);
afterAll(async () => {
  server.close();
  await standIn.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const run = (out: string, sets: string[] | null = null): ReturnType<typeof pull> => pull({ from, sets, out, log: () => undefined, pause: () => 1 });

describe('pull', () => {
  it.each([[['bucket']], [['mirror']]] as ('bucket' | 'mirror')[][][])('fetches every set and the boot pack through the %s; a second run fetches nothing', async (through) => {
    order = through;
    const out = path.join(tmp, `out-${through[0]}`);
    const current = readCurrent(there, SET)!;
    expect(await run(out)).toMatchObject({ sets: 1, fetched: current.packs.length + 2 });
    expect({ ...readCurrent(out, SET)!, packedAt: '' }).toEqual({ ...current, packedAt: '' });
    expect((await verifySetBytes({ packsDir: out, sourceDir: path.join(tiles, SET), overlay: null, set: SET, log: () => undefined })).mismatches).toEqual([]);
    expect(fs.readFileSync(path.join(out, 'boot', `${boot.hash}.pack`))).toEqual(BOOT);
    expect(await run(out)).toEqual({ sets: 1, fetched: 0, bytes: 0 });
  });

  it('bytes that are not their address\'s never take their place: the next mirror is asked', async () => {
    order = ['bucket', 'mirror'];
    const out = path.join(tmp, 'out-bad');
    const said: string[] = [];
    const lying: typeof fetch = async (input, init) => {
      const r = await fetch(input, init);
      return String(input).includes('/packs/p/') ? new Response(new Uint8Array(await r.arrayBuffer()).fill(1)) : r;
    };
    await pull({ from, sets: [SET], out, log: (l) => void said.push(l), pause: () => 1, fetch: lying });
    expect(said.some((l) => l.includes('that hash to'))).toBe(true);
    expect((await verifySetBytes({ packsDir: out, sourceDir: path.join(tiles, SET), overlay: null, set: SET, log: () => undefined })).mismatches).toEqual([]);
    expect(fs.readdirSync(path.join(out, SET)).filter((f) => f.endsWith('.part'))).toEqual([]);
  });

  it('a set packed here from other tiles is refused before anything is written, and so is a set the deployment lacks', async () => {
    const out = path.join(tmp, 'out-other');
    fs.mkdirSync(path.join(out, SET), { recursive: true });
    const mine = JSON.stringify({ ...readCurrent(there, SET)!, index: 'f'.repeat(32) });
    fs.writeFileSync(path.join(out, SET, 'current.json'), mine);
    await expect(run(out)).rejects.toThrow(/packed here from other tiles/);
    expect(fs.readdirSync(path.join(out, SET))).toEqual(['current.json']);
    expect(fs.readFileSync(path.join(out, SET, 'current.json'), 'utf8')).toBe(mine);
    await expect(run(out, ['mars'])).rejects.toThrow(/no set "mars"/);
  });
});

describe('a boot pack of other tiles', () => {
  it('is told by set; a file set and a set that is not offered are no matter', () => {
    const entry = { type: 'tiles' as const, index: 'a', indexBytes: 1, packs: [] };
    const sets = { v: 1 as const, uploadedAt: '', sets: { earth: { ...entry, contentHash: 'e2' }, moon: { ...entry, contentHash: 'm1' }, sky: { ...entry, type: 'files' as const, contentHash: null } } };
    expect(bootOfOtherTiles({ builtFrom: { earth: 'e1', moon: 'm1', sky: null, mars: 'x' } }, sets)).toEqual(['earth']);
  });
});
