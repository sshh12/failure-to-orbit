/**
 * THE MATERIAL SETS ARE NOT READ BEFORE A VIEW NEEDS THEM (the lead's item of 2026-12-03, from the cold start's
 * run c8: 29.2 MB stood before the first frame of a planet seen from orbit, where no detail scale is on screen).
 *  - `loadMaterialSet` reads a set's `set.json` ALONE and makes the four texture arrays, empty: counted here on
 *    the game's own files, with a device that only records;
 *  - the layers arrive by scale, coarse first, when they are asked for; a scale is in when all its layers are
 *    in their arrays (in the places the loader always put them) and the arrays' mips are made; layers go in a
 *    few per call (`pump`);
 *  - `materialScalesFor` says which scales the camera of a frame can show: none from orbit, all at the ground.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RenderContext } from '@/core/contracts/render';
import { registerCore, type CoreApi } from '@/render/core/coreApi';
import { ASK_AHEAD, loadMaterialSet, MATERIAL_SCALES_FLOAT, buildMaterialUniform, materialScalesFor, type MaterialFiles, type SurfaceParams } from '@/render/terrain/materials';
import { DETAIL_SCALES } from '@/render/terrain/scales';

const ASSETS = path.join(process.cwd(), 'public', 'assets', 'terrain');
const SETS = ['earth-volcanic-coast', 'lunar-regolith'];

/** Width and height of a WebP image from its header (the three kinds of first chunk). */
function webpSize(b: Uint8Array): { width: number; height: number } {
  const tag = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
  if (tag === 'VP8X') return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
  if (tag === 'VP8L') {
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  if (tag === 'VP8 ') return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
  throw new Error(`not a WebP image (${tag})`);
}

interface Copy {
  texture: string;
  layer: number;
}

/**
 * A device that records what a material set does with it: textures made, layers copied in, mips made, and the
 * formats whose mip pipeline it asked the core's generator to make ahead. `mipsLater`: those pipelines exist
 * only once the returned `mipsExist()` was called (else at once).
 */
function stand(mipsLater = false) {
  const textures: { label: string; size: number[] }[] = [];
  const copies: Copy[] = [];
  const mips: string[] = [];
  const prepared: string[] = [];
  let exist: () => void = () => {};
  const later = new Promise<void>((resolve) => (exist = resolve));
  const device = {
    queue: {
      copyExternalImageToTexture(_source: unknown, dst: { texture: { label: string }; origin: number[] }) {
        copies.push({ texture: dst.texture.label, layer: dst.origin[2]! });
      },
    },
  } as unknown as GPUDevice;
  const ctx = { device, assetsUrl: '/assets' } as unknown as RenderContext;
  const core = {
    createTextureChecked: (d: { label: string; size: number[] }) => {
      textures.push({ label: d.label, size: d.size });
      return { label: d.label, width: d.size[0], height: d.size[1], createView: () => ({ label: d.label }) };
    },
    mips: {
      generate: (t: { label: string }) => mips.push(t.label),
      prepare: (format: string): Promise<void> => {
        prepared.push(format);
        return mipsLater ? later : Promise.resolve();
      },
    },
  };
  registerCore(ctx, core as unknown as CoreApi);
  return { ctx, textures, copies, mips, prepared, mipsExist: exist };
}

/** The files of a set from the client build's own directory, with every read counted. */
function filesOf(log: string[]): MaterialFiles {
  return (setId, file) => {
    log.push(`${setId}/${file}`);
    return fs.promises.readFile(path.join(ASSETS, setId, file)).then((b) => new Uint8Array(b));
  };
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Let reads and decodes that are under way finish: until `files` files of a set were read (when given), then a few turns more. */
const settle = async (set?: { read: { files: number } }, files = 0): Promise<void> => {
  for (let i = 0; set && set.read.files < files && i < 5000; i++) await tick();
  for (let i = 0; i < 6; i++) await tick();
};

beforeAll(() => {
  vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
  // Decoding is the browser's; here an image is its size, read from the file's own header.
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => ({ ...webpSize(new Uint8Array(await blob.arrayBuffer())), close() {} }));
});
afterAll(() => vi.unstubAllGlobals());

describe('a material set is made from its set.json alone; its layers arrive by scale when asked for', () => {
  it('before the first frame: two small files where 29 MB stood', async () => {
    const log: string[] = [];
    let bytes = 0;
    for (const id of SETS) {
      const s = stand();
      const set = await loadMaterialSet(s.ctx, id, filesOf(log));
      expect(set.scalesIn).toBe(0);
      expect(set.scalesAsked).toBe(0);
      expect(set.read.files).toBe(1);
      expect(set.read.bytes).toBe(fs.statSync(path.join(ASSETS, id, 'set.json')).size);
      bytes += set.read.bytes;
      // The arrays are there, at their sizes, and nothing was copied into them or mip-mapped.
      expect(s.textures.map((t) => t.size)).toEqual([
        [set.manifest.nearSize, set.manifest.nearSize, set.manifest.materials.length],
        [set.manifest.nearSize, set.manifest.nearSize, set.manifest.materials.length],
        [set.manifest.wideSize, set.manifest.wideSize, set.manifest.materials.length * (DETAIL_SCALES - 1)],
        [set.manifest.wideSize, set.manifest.wideSize, set.manifest.materials.length * (DETAIL_SCALES - 1)],
      ]);
      expect(s.copies).toEqual([]);
      expect(s.mips).toEqual([]);
      // The generator's pipelines of the arrays' two formats are asked for ahead, with the set.
      expect([...s.prepared].sort()).toEqual(['rgba8unorm', 'rgba8unorm-srgb']);
      // A frame's pump with nothing asked for does nothing and is not busy.
      expect(set.pump(8)).toBe(false);
    }
    expect(log).toEqual(SETS.map((id) => `${id}/set.json`));
    // What the eager loader read before the first frame: every file of both directories but the leaf atlas
    // (which the ground cover read beside it).
    let before = 0;
    let beforeFiles = 0;
    for (const id of SETS) {
      for (const f of fs.readdirSync(path.join(ASSETS, id))) {
        before += fs.statSync(path.join(ASSETS, id, f)).size;
        beforeFiles++;
      }
    }
    console.log(`material sets before the first frame: ${(before / 1e6).toFixed(2)} MB in ${beforeFiles} files before, ${(bytes / 1e6).toFixed(3)} MB in ${log.length} files now`);
    expect(before).toBeGreaterThan(29e6);
    // (The two set.json: 21 kB, and 26 kB since the Earth's set holds the table of its second launch region.)
    expect(bytes).toBeLessThan(30_000);
  });

  it('no scale is in, and no mip is made, before the generator has the pipelines it was asked for ahead', async () => {
    const id = SETS[0]!;
    const s = stand(true);
    const set = await loadMaterialSet(s.ctx, id, filesOf([]));
    const count = set.manifest.materials.length;
    set.request(1);
    await settle(set, 1 + 2 * count);
    // Every layer of the scale goes into its array; the scale waits for the pipelines.
    for (let frame = 0; frame < 20; frame++) expect(set.pump(8)).toBe(true);
    expect(s.copies.length).toBe(2 * count);
    expect(set.scalesIn).toBe(0);
    expect(s.mips).toEqual([]);
    s.mipsExist();
    await settle();
    expect(set.pump(8)).toBe(false);
    expect(set.scalesIn).toBe(1);
    expect(s.mips.length).toBe(2);
  });

  it('a scale at a time, coarse first, a few layers a frame; every layer in the place the loader always put it', async () => {
    for (const id of SETS) {
      const log: string[] = [];
      const s = stand();
      const set = await loadMaterialSet(s.ctx, id, filesOf(log));
      const m = set.manifest;
      const count = m.materials.length;
      const nearA = `terrain.detailA.${id}`;
      const nearB = `terrain.detailB.${id}`;
      const wideA = `terrain.detailWideA.${id}`;
      const wideB = `terrain.detailWideB.${id}`;
      const names = ['near', 'mid', 'far', 'aerial'];

      // The aerial layers alone.
      set.request(1);
      set.request(1);
      expect(set.scalesAsked).toBe(1);
      await settle(set, 1 + 2 * count);
      expect(log.length).toBe(1 + 2 * count);
      expect(log.slice(1).every((f) => f.includes('-aerial.'))).toBe(true);
      expect(set.scalesIn).toBe(0);
      // Two layers a frame: the scale is in after as many frames as it has pairs, and not before.
      let frames = 0;
      while (set.pump(2)) {
        frames++;
        expect(s.copies.length).toBe(Math.min(2 * frames, 2 * count));
        expect(frames).toBeLessThan(100);
      }
      expect(frames + 1).toBe(count);
      expect(set.scalesIn).toBe(1);
      expect(s.copies.every((c) => c.texture === wideA || c.texture === wideB)).toBe(true);
      expect(s.copies.map((c) => c.layer).sort((a, b) => a - b)).toEqual(Array.from({ length: 2 * count }, (_, i) => (DETAIL_SCALES - 1) * (i >> 1) + 2));
      expect(s.mips).toEqual([wideA, wideB]);

      // All of it: far, mid, then near; the scales come in in that order whatever order their files arrive in.
      set.request(DETAIL_SCALES);
      expect(log.length).toBe(1 + 2 * count * DETAIL_SCALES);
      expect(log.slice(1 + 2 * count, 1 + 4 * count).every((f) => f.includes('-far.'))).toBe(true);
      expect(log.slice(1 + 6 * count).every((f) => f.includes('-near.'))).toBe(true);
      // A layer a frame, while the files are still arriving (the near ones are the large ones).
      const seen: number[] = [];
      for (let i = 0; i < 5000 && set.pump(1); i++) {
        if (seen[seen.length - 1] !== set.scalesIn) seen.push(set.scalesIn);
        await tick();
      }
      expect(seen).toEqual([1, 2, 3]);
      expect(set.scalesIn).toBe(DETAIL_SCALES);
      expect(set.pump(4)).toBe(false);
      expect(set.failure).toBeNull();
      expect(s.mips).toEqual([wideA, wideB, wideA, wideB, wideA, wideB, nearA, nearB]);
      // Every layer exactly once, where `layer = material` (near) and `3 x material + scale - 1` (the others).
      const want: string[] = [];
      m.materials.forEach((mt, i) =>
        mt.layers.forEach((l, sc) => {
          expect(l.albedoHeight).toContain(`-${names[sc]}.`);
          want.push(sc === 0 ? `${nearA}:${i}` : `${wideA}:${(DETAIL_SCALES - 1) * i + sc - 1}`, sc === 0 ? `${nearB}:${i}` : `${wideB}:${(DETAIL_SCALES - 1) * i + sc - 1}`);
        }),
      );
      expect(s.copies.map((c) => `${c.texture}:${c.layer}`).sort()).toEqual(want.sort());
      expect(set.read.files).toBe(1 + 2 * count * DETAIL_SCALES);
    }
  });

  it('a layer that cannot be read is said once and holds its scale back', async () => {
    const s = stand();
    const files: MaterialFiles = (setId, file) => (file.includes('pahoehoe-far.nra') ? Promise.reject(new Error('HTTP 404')) : filesOf([])(setId, file));
    const set = await loadMaterialSet(s.ctx, SETS[0]!, files);
    set.request(DETAIL_SCALES);
    await settle(set, 2 * set.manifest.materials.length * DETAIL_SCALES);
    for (let i = 0; i < 200; i++) set.pump(4);
    expect(set.failure).toMatch(/earth-volcanic-coast.*HTTP 404/);
    // The aerial scale, which was whole before the failure was known, may be in; nothing beyond the failed scale is.
    expect(set.scalesIn).toBeLessThanOrEqual(1);
    expect(set.pump(4)).toBe(true);
  });
});

describe('which detail scales a camera can show', () => {
  const p = { detailFadeDistanceM: 90_000, detailScale0M: 2, detailScale1M: 14, detailScale2M: 110, detailScale3M: 900 };
  const angle = (height: number, fovDeg = 60): number => (2 * Math.tan((fovDeg * Math.PI) / 360)) / height;

  it('none from orbit, all at the ground, each from the distance at which its repeat spans eight pixels', () => {
    const at1440 = angle(1440);
    // The menu's orbit, a parking orbit, a lunar orbit over the top of the range: nothing, and nothing asked for.
    for (const nearest of [800_000, 191_000, 140_000]) expect(materialScalesFor(nearest, at1440, p)).toEqual({ needed: 0, asked: 0 });
    // The aerial layers: no further than the fade distance, however fine the pixels.
    expect(materialScalesFor(89_999, at1440, p).needed).toBe(1);
    expect(materialScalesFor(90_001, at1440, p).needed).toBe(0);
    expect(materialScalesFor(90_001, at1440, p).asked).toBe(1);
    expect(materialScalesFor(ASK_AHEAD * 90_000 + 1, at1440, p).asked).toBe(0);
    // Far, mid and near: where period / (distance x pixel angle) passes 8.
    const reach = (period: number, a: number): number => period / (8 * a);
    expect(reach(110, at1440)).toBeGreaterThan(17_000);
    expect(materialScalesFor(reach(110, at1440) + 1, at1440, p).needed).toBe(1);
    expect(materialScalesFor(reach(110, at1440) - 1, at1440, p).needed).toBe(2);
    expect(materialScalesFor(reach(14, at1440) - 1, at1440, p).needed).toBe(3);
    expect(materialScalesFor(reach(2, at1440) + 1, at1440, p).needed).toBe(3);
    expect(materialScalesFor(reach(2, at1440) - 1, at1440, p).needed).toBe(4);
    expect(materialScalesFor(0, at1440, p)).toEqual({ needed: 4, asked: 4 });
    // Coarser pixels see each scale from nearer; a narrow field of view from further.
    expect(materialScalesFor(60_000, angle(720), p).needed).toBe(1);
    expect(materialScalesFor(80_000, angle(720), p).needed).toBe(0);
    expect(materialScalesFor(30_000, at1440, p).needed).toBe(1);
    expect(materialScalesFor(30_000, angle(1440, 20), p).needed).toBe(2);
    // Never fewer scales nearer to the ground, and never more asked for than there are.
    let last = 0;
    for (let d = 200_000; d >= 0; d -= 250) {
      const { needed, asked } = materialScalesFor(d, at1440, p);
      expect(needed).toBeGreaterThanOrEqual(last);
      expect(asked).toBeGreaterThanOrEqual(needed);
      expect(asked).toBeLessThanOrEqual(DETAIL_SCALES);
      last = needed;
    }
  });

  it('what stands on the ground carries a scale as far as it is drawn: rocks the near layers, the ground cover its atlas with the far ones', () => {
    const at720 = angle(720);
    // At 720 lines the near scale itself shows from 156 m; a rock field drawn to 250 m needs it from there.
    expect(materialScalesFor(200, at720, p).needed).toBe(3);
    expect(materialScalesFor(200, at720, p, [250, 0, 0, 0]).needed).toBe(4);
    // A coarse view whose far scale shows from 5.7 km, with ground cover drawn to 7 km.
    const coarse = angle(480);
    expect(materialScalesFor(6500, coarse, p).needed).toBe(1);
    expect(materialScalesFor(6500, coarse, p, [200, 0, 7000, 0]).needed).toBe(2);
  });

  it('the uniform starts with no scale shown, in the slot the shader reads', async () => {
    const s = stand();
    const set = await loadMaterialSet(s.ctx, SETS[1]!, filesOf([]));
    const params = new Proxy({} as SurfaceParams, { get: () => 1 });
    const f = buildMaterialUniform(set, params);
    expect(f[MATERIAL_SCALES_FLOAT]).toBe(0);
    // The neighbours of the slot are the base roughness, the Toksvig gain and the lake depth (all 1 here).
    expect([f[MATERIAL_SCALES_FLOAT - 2], f[MATERIAL_SCALES_FLOAT - 1], f[MATERIAL_SCALES_FLOAT + 1]]).toEqual([1, 1, 1]);
  });
});
