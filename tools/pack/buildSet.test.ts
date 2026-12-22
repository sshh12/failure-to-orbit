/**
 * The file set of a client build (tools/pack/buildSet.ts; request platform-delivery-4 item 1): named by the
 * build, packed from the build's own data files, and refused by the check when a file of the build differs.
 * And the boot budget's count of the program: the chunk the gate loads after a pass is first paint.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPackTileSource } from '../../src/terrain/packSource';
import { firstPaintBytes } from './boot';
import { buildOfSet, buildSetName, isBuildData, pruneBuildSets } from './buildSet';
import { createLocalPackFetch, LOCAL_PACK_LIST_URL } from './localPacks';
import { packedSets, packSet } from './packer';
import { assertReleasable, verifySetBytes } from './verify';

let tmp: string;
let build: string;
let packs: string;
const BUILD = 'a1b2c3d4e5f60718';
const SET = buildSetName(BUILD);

const write = (rel: string, body: string): void => {
  const f = path.join(build, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-buildset-'));
  build = path.join(tmp, 'client', BUILD);
  packs = path.join(tmp, 'packs');
  // As the build is: the gate inline in the page, an entry of a few bytes named by a meta tag, the program
  // behind the entry's dynamic import, a lazy chunk and a worker behind the program.
  write('index.html', '<!doctype html><meta name="fto-main" content="/assets/main-AAAA.js" /><script data-fto-gate>/* the gate */</script>');
  write('assets/main-AAAA.js', 'import{g}from"./gate-CCCC.js";g();import(`./boot-BBBB.js`);'.padEnd(700, ' '));
  write('assets/gate-CCCC.js', 'export const g=()=>{};'.padEnd(300, ' '));
  write('assets/boot-BBBB.js', 'import{a}from"./vendor-DDDD.js";import(`./needs-EEEE.js`);new Worker(new URL(`/assets/tileWorker-FFFF.js`,``+import.meta.url),{type:`module`});'.padEnd(5000, ' '));
  write('assets/vendor-DDDD.js', 'export const a=1;'.padEnd(2000, ' '));
  write('assets/needs-EEEE.js', 'export default 1;'.padEnd(9000, ' '));
  write('assets/tileWorker-FFFF.js', 'self.onmessage=()=>{};'.padEnd(4000, ' '));
  write('assets/main-AAAA.js.map', '{}');
  write('assets/terrain/earth/set.json', '{"layers":["rock"]}');
  write('assets/terrain/earth/rock_albedo.webp', 'rock of this build');
  write('assets/vehicle/paint_n.png', 'paint');
  write('assets/vehicle/coarse/paint_n.png', 'p');
  write('assets/audio/engine.ogg', 'sound');
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the file set of a client build', () => {
  it('is named by the build and holds the data of the build, not its program', async () => {
    expect(SET).toBe(`assets-${BUILD}`);
    expect([buildOfSet(SET), buildOfSet('assets'), buildOfSet('earth')]).toEqual([BUILD, null, null]);
    const r = await packSet({ dir: path.join(build, 'assets'), set: SET, type: 'files', out: packs, only: isBuildData });
    expect(r.files).toBe(5);
    const src = createPackTileSource({ packListUrl: LOCAL_PACK_LIST_URL, fetch: createLocalPackFetch(packs) });
    expect(await src.sets()).toEqual([SET]);
    expect(new TextDecoder().decode(await src.file(SET, 'terrain/earth/rock_albedo.webp'))).toBe('rock of this build');
    expect(new TextDecoder().decode(await src.file(SET, 'vehicle/coarse/paint_n.png'))).toBe('p');
    await expect(src.file(SET, 'main-AAAA.js')).rejects.toThrow(/has no file main-AAAA.js/);
    const v = await verifySetBytes({ packsDir: packs, sourceDir: path.join(build, 'assets'), set: SET, only: isBuildData });
    expect([v.mismatches, v.files]).toEqual([[], 5]);
    expect(assertReleasable(packs, SET, path.join(build, 'assets')).index).toBe(r.index);
  });

  it('a file of the build that differs from the packed one is found by the check, and the set is not releasable', async () => {
    const f = path.join(build, 'assets', 'terrain', 'earth', 'set.json');
    const before = fs.readFileSync(f);
    try {
      fs.writeFileSync(f, '{"layers":["rock","sand"]}');
      write('assets/vehicle/skin_n.png', 'a map of a later day');
      const v = await verifySetBytes({ packsDir: packs, sourceDir: path.join(build, 'assets'), set: SET, only: isBuildData });
      expect(v.mismatches.sort()).toEqual(['file terrain/earth/set.json differs', 'file vehicle/skin_n.png: in the source, not in the index']);
      expect(() => assertReleasable(packs, SET, path.join(build, 'assets'))).toThrow(/no clean byte verification/);
    } finally {
      fs.writeFileSync(f, before);
      fs.rmSync(path.join(build, 'assets', 'vehicle', 'skin_n.png'));
    }
  });

  it('the local sets of builds that are gone are removed, others are left', async () => {
    const old = buildSetName('0000000000000000');
    await packSet({ dir: path.join(build, 'assets'), set: old, type: 'files', out: packs, only: isBuildData });
    await packSet({ dir: path.join(build, 'assets', 'audio'), set: 'sky', type: 'files', out: packs });
    expect(packedSets(packs).map((s) => s.set)).toEqual([old, SET, 'sky']);
    expect(pruneBuildSets(packs, [BUILD])).toEqual([old]);
    expect(packedSets(packs).map((s) => s.set)).toEqual([SET, 'sky']);
  });
});

describe('the first paint of a build', () => {
  it('counts the page, the entry, THE PROGRAM BEHIND THE ENTRY, their static imports and the workers they start; not a chunk the program loads lazily, nor a map', () => {
    const fp = firstPaintBytes(build);
    expect(fp.files).toEqual(['assets/boot-BBBB.js', 'assets/gate-CCCC.js', 'assets/main-AAAA.js', 'assets/tileWorker-FFFF.js', 'assets/vendor-DDDD.js', 'index.html']);
    expect(fp.bytes).toBe(700 + 300 + 5000 + 2000 + 4000 + fs.statSync(path.join(build, 'index.html')).size);
  });
});
