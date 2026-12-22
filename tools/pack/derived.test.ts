/**
 * What is derived from a tile set when it is packed (tools/pack/derived.ts; requests platform-delivery-4 item
 * 2, atmosphere-clouds-14): the reduced cloud cover. On a fixture tile set with a cloud map of its own:
 *   - the reduction is the box mean of 4 x 4 texels, the same two channels;
 *   - the BAKED SET IS NOT TOUCHED: the overlay holds the derived file and a manifest that names it, with the
 *     bake's contentHash;
 *   - the packed set gives the page the derived manifest and both maps, and its identity is the bake's;
 *   - the check refuses a pack without its derived files and an overlay that is not of the bake as it is now;
 *   - the boot pack carries the derived manifest and the cover, and a page that has it asks the network for
 *     neither.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TileManifest } from '../../src/core/contracts/terrain';
import { createPackTileSource } from '../../src/terrain/packSource';
import { syntheticTileRoot } from '../terrain-core/fixtures';
import { buildBootPack } from './boot';
import { derivedProblems, deriveTileSet, reducePng } from './derived';
import { createLocalPackFetch, LOCAL_PACK_LIST_URL } from './localPacks';
import { packSet, readCurrent } from './packer';
import { assertReleasable, verifySetBytes } from './verify';

const SET = 'fixture-earth';
const SMALL = { minBytes: 64 * 1024, maxBytes: 160 * 1024, cutModulus: 8 };
let tmp: string;
let sourceDir: string;
let overlay: string;
let packs: string;
let bakedManifest: Buffer;

/** A grey + alpha PNG (coverage, cloud top) of the given size: a gradient and a checker, so that means differ. */
function coverPng(width: number, height: number, seed = 0): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const grey = (x * 7 + y * 13 + seed) % 256;
      png.data[o] = png.data[o + 1] = png.data[o + 2] = grey;
      png.data[o + 3] = (x ^ y) & 1 ? 200 : 40;
    }
  }
  return PNG.sync.write(png, { colorType: 4, inputColorType: 6, inputHasAlpha: true });
}

beforeAll(async () => {
  const root = await syntheticTileRoot();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-derived-'));
  sourceDir = path.join(tmp, 'tiles', SET);
  overlay = path.join(tmp, 'derived', SET);
  packs = path.join(tmp, 'packs');
  fs.cpSync(path.join(root, SET), sourceDir, { recursive: true, preserveTimestamps: true });
  // The fixture gets a cloud map as a bake would have written it: the file and its entry in the manifest.
  fs.mkdirSync(path.join(sourceDir, 'globals'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'globals', 'cloudCoverage.png'), coverPng(64, 32));
  const m = JSON.parse(fs.readFileSync(path.join(sourceDir, 'manifest.json'), 'utf8')) as TileManifest;
  m.globals = { ...(m.globals ?? {}), cloudCoverage: { path: 'globals/cloudCoverage.png', width: 64, height: 32, channels: ['coverage', 'cloudTop'], format: 'png' } };
  fs.writeFileSync(path.join(sourceDir, 'manifest.json'), `${JSON.stringify(m, null, 1)}\n`);
  bakedManifest = fs.readFileSync(path.join(sourceDir, 'manifest.json'));
}, 120_000);

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the reduction of a map', () => {
  it('is the mean of 4 x 4 texels, channel by channel, and keeps grey + alpha as two channels', () => {
    const src = coverPng(8, 4);
    const r = reducePng(src, 4);
    expect([r.width, r.height]).toEqual([2, 1]);
    // IHDR: colour type 4 (grey + alpha), 8 bits.
    expect([r.png[24], r.png[25]]).toEqual([8, 4]);
    const a = PNG.sync.read(src);
    const b = PNG.sync.read(r.png);
    for (let x = 0; x < 2; x++) {
      let grey = 0;
      let alpha = 0;
      for (let j = 0; j < 4; j++) {
        for (let k = 0; k < 4; k++) {
          grey += a.data[(j * 8 + x * 4 + k) * 4]!;
          alpha += a.data[(j * 8 + x * 4 + k) * 4 + 3]!;
        }
      }
      expect([b.data[x * 4], b.data[x * 4 + 3]]).toEqual([Math.floor((grey + 8) / 16), Math.floor((alpha + 8) / 16)]);
    }
    expect(() => reducePng(coverPng(6, 4), 4)).toThrow(/does not divide/);
  });
});

describe('the overlay of a tile set with a cloud map', () => {
  it('holds the reduced cover and a manifest that names it; the baked set is as it was, to the byte', () => {
    const d = deriveTileSet({ sourceDir, derivedDir: overlay });
    expect(d.dir).toBe(overlay);
    expect(d.files.map((f) => [f.name, f.path, f.global.width, f.global.height])).toEqual([['cloudCoverageCoarse', 'globals/cloudCoverage-16.png', 16, 8]]);
    const baked = JSON.parse(bakedManifest.toString('utf8')) as TileManifest;
    const derived = JSON.parse(fs.readFileSync(path.join(overlay, 'manifest.json'), 'utf8')) as TileManifest;
    expect(derived.globals!['cloudCoverageCoarse']).toEqual({ path: 'globals/cloudCoverage-16.png', width: 16, height: 8, channels: ['coverage', 'cloudTop'], format: 'png' });
    // The identity of the bake, and everything else of its manifest, unchanged.
    expect(derived.contentHash).toBe(baked.contentHash);
    expect({ ...derived, globals: { ...derived.globals, cloudCoverageCoarse: undefined } }).toEqual({ ...baked, globals: { ...baked.globals, cloudCoverageCoarse: undefined } });
    expect(fs.readFileSync(path.join(sourceDir, 'manifest.json')).equals(bakedManifest)).toBe(true);
    expect(fs.readdirSync(path.join(sourceDir, 'globals'))).toEqual(['cloudCoverage.png']);
    expect(derivedProblems({ sourceDir, derivedDir: overlay })).toEqual([]);
    // Made once: a second run writes no file again.
    const before = fs.statSync(path.join(overlay, 'globals', 'cloudCoverage-16.png')).mtimeMs;
    deriveTileSet({ sourceDir, derivedDir: overlay });
    expect(fs.statSync(path.join(overlay, 'globals', 'cloudCoverage-16.png')).mtimeMs).toBe(before);
  });

  it('a set without a cloud map has no overlay', async () => {
    const root = await syntheticTileRoot();
    const none = path.join(tmp, 'derived', 'fixture-moon');
    expect(deriveTileSet({ sourceDir: path.join(root, 'fixture-moon'), derivedDir: none })).toEqual({ dir: null, files: [] });
    expect(fs.existsSync(none)).toBe(false);
    expect(derivedProblems({ sourceDir: path.join(root, 'fixture-moon'), derivedDir: null })).toEqual([]);
  });
});

describe('the packed set', () => {
  it('gives the derived manifest and both maps, under the identity of the bake; the check is clean and releasable', async () => {
    const d = deriveTileSet({ sourceDir, derivedDir: overlay });
    const r = await packSet({ dir: sourceDir, overlay: d.dir, set: SET, type: 'tiles', out: packs, ...SMALL });
    const baked = JSON.parse(bakedManifest.toString('utf8')) as TileManifest;
    expect(r.contentHash).toBe(baked.contentHash);
    expect(readCurrent(packs, SET)!.contentHash).toBe(baked.contentHash);
    const src = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: createLocalPackFetch(packs) });
    const m = await src.manifest(SET);
    expect(m.globals!['cloudCoverageCoarse']!.path).toBe('globals/cloudCoverage-16.png');
    expect(m.contentHash).toBe(baked.contentHash);
    expect(Buffer.from(await src.file(SET, 'globals/cloudCoverage-16.png')).equals(fs.readFileSync(path.join(overlay, 'globals', 'cloudCoverage-16.png')))).toBe(true);
    expect(Buffer.from(await src.file(SET, 'globals/cloudCoverage.png')).equals(fs.readFileSync(path.join(sourceDir, 'globals', 'cloudCoverage.png')))).toBe(true);
    const v = await verifySetBytes({ packsDir: packs, sourceDir, overlay, set: SET });
    expect(v.mismatches).toEqual([]);
    expect(assertReleasable(packs, SET, sourceDir).index).toBe(r.index);
  }, 60_000);

  it('the check refuses a pack that was made without the derived files, and an overlay of another bake', async () => {
    // Checked without its overlay: the pack holds what the source alone does not explain.
    const bare = await verifySetBytes({ packsDir: packs, sourceDir, set: SET });
    expect(bare.mismatches).toEqual(expect.arrayContaining(['manifest differs', 'overlay: the set has derived globals (cloudCoverageCoarse) and no overlay was given', 'file globals/cloudCoverage-16.png: in the index, not in the source']));
    // Packed without its overlay: the check, which knows the set has a cloud map, says what is missing.
    const other = path.join(tmp, 'packs-bare');
    await packSet({ dir: sourceDir, set: SET, type: 'tiles', out: other, ...SMALL });
    const missing = await verifySetBytes({ packsDir: other, sourceDir, overlay, set: SET });
    expect(missing.mismatches).toEqual(expect.arrayContaining(['manifest differs', 'file globals/cloudCoverage-16.png: in the source, not in the index']));
    // The map is baked again (other texels, the same size): the overlay is no longer its reduction.
    const map = path.join(sourceDir, 'globals', 'cloudCoverage.png');
    const baked = fs.readFileSync(map);
    try {
      fs.writeFileSync(map, coverPng(64, 32, 91));
      expect(derivedProblems({ sourceDir, derivedDir: overlay })).toEqual(['overlay: globals/cloudCoverage-16.png is not the reduction of globals/cloudCoverage.png as it is now']);
      const stale = await verifySetBytes({ packsDir: packs, sourceDir, overlay, set: SET });
      expect(stale.mismatches.some((x) => x.includes('is not the reduction'))).toBe(true);
      expect(() => assertReleasable(packs, SET, sourceDir)).toThrow(/no clean byte verification/);
    } finally {
      fs.writeFileSync(map, baked);
    }
  }, 60_000);
});

describe('the boot pack', () => {
  it('carries the derived manifest and the reduced cover; a page that holds it asks the network for neither', async () => {
    const d = deriveTileSet({ sourceDir, derivedDir: overlay });
    await packSet({ dir: sourceDir, overlay: d.dir, set: SET, type: 'tiles', out: packs, ...SMALL });
    const build = path.join(tmp, 'build');
    fs.mkdirSync(build, { recursive: true });
    fs.writeFileSync(path.join(build, 'index.html'), '<!doctype html><title>fixture</title>');
    const repoRoot = tmp;
    const m = buildBootPack({
      repoRoot,
      config: { budgetBytes: 1_000_000, roots: { [SET]: path.join('tiles', SET) }, items: [{ set: SET, path: 'manifest.json' }, { set: SET, path: 'globals/cloudCoverage-16.png' }], notBaked: [] },
      buildDir: build,
      buildHash: 'fixture',
      out: packs,
      derivedRoot: path.join(tmp, 'derived'),
    });
    expect(m.included.map((i) => i.item)).toEqual([`${SET}/manifest.json`, `${SET}/globals/cloudCoverage-16.png`]);
    expect(m.included[0]!.bytes).toBe(fs.statSync(path.join(overlay, 'manifest.json')).size);
    expect(m.builtFrom[SET]).toBe((JSON.parse(bakedManifest.toString('utf8')) as TileManifest).contentHash);

    const asked: string[] = [];
    const local = createLocalPackFetch(packs);
    const counting = ((input: string | URL | Request, init?: RequestInit) => {
      asked.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname);
      return local(input, init);
    }) as typeof fetch;
    const src = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: counting });
    src.addBootPack(new Uint8Array(fs.readFileSync(path.join(packs, 'boot', `${m.hash}.pack`))));
    const manifest = await src.manifest(SET);
    const cover = await src.file(SET, manifest.globals!['cloudCoverageCoarse']!.path);
    expect(Buffer.from(cover).equals(fs.readFileSync(path.join(overlay, 'globals', 'cloudCoverage-16.png')))).toBe(true);
    // Neither crossed the network: the one object asked for is the set's index (its head: the pack source
    // reads it before it answers anything of a set), and no pack.
    const index = `/p/${readCurrent(packs, SET)!.index}`;
    expect([...new Set(asked.filter((p) => p.startsWith('/p/')))]).toEqual([index]);
    // The full map is not in the boot pack: it is read from the set's packs.
    await src.file(SET, 'globals/cloudCoverage.png');
    expect(asked.filter((p) => p.startsWith('/p/') && p !== index).length).toBe(1);
  }, 60_000);
});
