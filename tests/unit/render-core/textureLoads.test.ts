/**
 * The order of material texture loads (src/render/core/mesh/textureLoads.ts):
 * reduced copies first on the link, the full map replacing the reduced one in place, full maps
 * decoded a few at a time, every texture made when its decode ends (never in a frame), its writes - bands of
 * level 0, then its mip chain a level a frame - under a budget of BYTES a frame shared with the features' own
 * writes, and shown only when every level is whole. Counted on a network, a decoder, a GPU and a clock that are
 * the test's own: no time is measured. The rig's GPU keeps real bytes where a case asks for them (`pixels`): its
 * mip level is a 2 x 2 box of the level above AS IT STANDS when the level is made, so a level made before the
 * one above it was whole, or a band written in the wrong rows, shows in the levels' SHA-256.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PIECE_TEXELS, TEXTURE_UPLOAD_BYTES_PER_FRAME, TextureLoads, type TextureIo } from '@/render/core/mesh/textureLoads';

const MiB = 1 << 20;
const KiB = 1 << 10;

interface Tex {
  url: string;
  width: number;
  height: number;
  /** Rows of level 0 written. */
  rows: number;
  /** Levels whole: 0 until every row of level 0 is written, then one more for each mip level made. */
  whole: number;
  levels: number;
  destroyed: boolean;
  /** The bytes of every level (cases with `pixels`). */
  data: Uint8Array[] | null;
}

/** One piece the rig's GPU was given: the frame (the rig's count of `upload()` calls), the texture, what and how many bytes. */
interface Piece {
  frame: number;
  url: string;
  kind: 'band' | 'mip';
  /** The band's first row, or the mip level. */
  at: number;
  bytes: number;
}

interface Rig {
  loads: TextureLoads<string, string, Tex>;
  /** URLs in the order they were asked of the network. */
  fetched: string[];
  /** URLs in the order they were handed to the decoder. */
  decoded: string[];
  pieces: Piece[];
  textures: Tex[];
  errors: string[];
  /** `upload()` calls so far (the rig's frames); the frame being written while one runs. */
  frame: number;
  /** The file `url` arrives (or fails with `error`). */
  arrive(url: string, error?: string): Promise<void>;
  /** Files whose decode does not end until `release`. */
  held: Set<string>;
  release(url: string): Promise<void>;
  /** One frame of the renderer: `upload()`. */
  upload(): void;
  settle(): Promise<void>;
}

/** A file's size by its name: `.../2048/name.png` is 2048 x 2048. */
const sizeOf = (url: string): number => Number(/\/(\d+)\//.exec(url)![1]);
const mipCount = (n: number): number => Math.floor(Math.log2(n)) + 1;

/** The file's pixels: rgba8 from a generator seeded by its name. */
function pixelsOf(url: string, w: number, h: number): Uint8Array {
  let s = 2166136261;
  for (let i = 0; i < url.length; i++) s = Math.imul(s ^ url.charCodeAt(i), 16777619) >>> 0;
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    out[i] = s & 0xff;
  }
  return out;
}

/** A level made from the one above it: the 2 x 2 box, rounded. */
function down(src: Uint8Array, sw: number, sh: number): Uint8Array {
  const w = Math.max(1, sw >> 1);
  const h = Math.max(1, sh >> 1);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(2 * y, sh - 1) * sw;
    const y1 = Math.min(2 * y + 1, sh - 1) * sw;
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(2 * x, sw - 1);
      const x1 = Math.min(2 * x + 1, sw - 1);
      for (let c = 0; c < 4; c++) out[(y * w + x) * 4 + c] = (src[(y0 + x0) * 4 + c]! + src[(y0 + x1) * 4 + c]! + src[(y1 + x0) * 4 + c]! + src[(y1 + x1) * 4 + c]! + 2) >> 2;
    }
  }
  return out;
}

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** Every level of the file written THE ONE-SHOT WAY (the whole image, then the chain), by SHA-256. */
function oneShot(url: string): string[] {
  const n = sizeOf(url);
  const out: string[] = [];
  let level = pixelsOf(url, n, n);
  for (let l = 0, w = n; l < mipCount(n); l++, w = Math.max(1, w >> 1)) {
    out.push(sha(level));
    level = down(level, w, w);
  }
  return out;
}

const levelsOf = (t: Tex): string[] => t.data!.map(sha);

function rig(options: { budgetBytes?: number; decodeAhead?: number; pixels?: boolean } = {}): Rig {
  let clock = 0;
  let inUpload = false;
  const waiting = new Map<string, { resolve: (v: string) => void; reject: (e: Error) => void }>();
  const releases = new Map<string, () => void>();
  const source = new Map<string, Uint8Array>();
  const r: Rig = {
    fetched: [],
    decoded: [],
    pieces: [],
    textures: [],
    errors: [],
    frame: 0,
    settle: () => new Promise((resolve) => setImmediate(resolve)),
    async arrive(url, error) {
      const w = waiting.get(url);
      if (!w) throw new Error(`the rig's network was not asked for ${url}`);
      waiting.delete(url);
      if (error) w.reject(new Error(error));
      else w.resolve(url);
      await r.settle();
    },
    held: new Set(),
    async release(url) {
      const go = releases.get(url);
      if (!go) throw new Error(`the rig's decoder does not hold ${url}`);
      releases.delete(url);
      go();
      await r.settle();
    },
    upload() {
      r.frame++;
      clock += 16;
      inUpload = true;
      r.loads.upload();
      inUpload = false;
    },
    loads: undefined as never,
  };
  const io: TextureIo<string, string, Tex> = {
    fetch: (url) =>
      new Promise((resolve, reject) => {
        r.fetched.push(url);
        waiting.set(url, { resolve, reject });
      }),
    decode: async (url) => {
      r.decoded.push(url);
      if (url.includes('corrupt')) throw new Error('the image could not be decoded');
      if (r.held.has(url)) await new Promise<void>((resolve) => releases.set(url, resolve));
      return { image: url, width: sizeOf(url), height: sizeOf(url) };
    },
    label: (url) => `mesh.tex.${url}`,
    create: (url, width, height) => {
      // NOTHING IS CREATED IN A FRAME: the decode's own turn.
      expect(inUpload).toBe(false);
      const levels = mipCount(Math.max(width, height));
      const data = options.pixels ? Array.from({ length: levels }, (_, l) => new Uint8Array(Math.max(1, width >> l) * Math.max(1, height >> l) * 4)) : null;
      if (options.pixels) source.set(url, pixelsOf(url, width, height));
      const t: Tex = { url, width, height, rows: 0, whole: 0, levels, destroyed: false, data };
      r.textures.push(t);
      return t;
    },
    write: (texture, _image, width, row, rows) => {
      expect(inUpload).toBe(true);
      expect(row).toBe(texture.rows);
      if (texture.data) texture.data[0]!.set(source.get(texture.url)!.subarray(row * width * 4, (row + rows) * width * 4), row * width * 4);
      texture.rows += rows;
      if (texture.rows === texture.height) texture.whole = 1;
      r.pieces.push({ frame: r.frame, url: texture.url, kind: 'band', at: row, bytes: rows * width * 4 });
      clock += 0.01;
    },
    mip: (texture, level) => {
      expect(inUpload).toBe(true);
      // (Made from the level above AS IT STANDS: the case's hashes say whether it was whole.)
      if (texture.data) texture.data[level] = down(texture.data[level - 1]!, Math.max(1, texture.width >> (level - 1)), Math.max(1, texture.height >> (level - 1)));
      if (texture.whole === level) texture.whole++;
      r.pieces.push({ frame: r.frame, url: texture.url, kind: 'mip', at: level, bytes: Math.max(1, texture.width >> level) * Math.max(1, texture.height >> level) * 4 });
    },
    release: () => {},
    destroy: (texture) => {
      texture.destroyed = true;
    },
    ready: () => true,
    now: () => clock,
  };
  r.loads = new TextureLoads(io, (m) => r.errors.push(m), { budgetBytes: MiB, ...options });
  return r;
}

/** Frames of the renderer until a frame writes nothing; returns how many wrote. */
function frames(r: Rig, most = 10_000): number {
  let n = 0;
  for (let i = 0; i < most; i++) {
    const before = r.pieces.length;
    r.upload();
    if (r.pieces.length === before) return n;
    n++;
  }
  throw new Error('the uploads did not end');
}

/** Frames of the renderer, the decoder given its turn between them, until no map is pending. */
async function run(r: Rig, most = 10_000): Promise<void> {
  for (let i = 0; i < most && r.loads.pending() > 0; i++) {
    r.upload();
    await r.settle();
  }
  expect(r.loads.pending()).toBe(0);
}

/** The rig's pieces by frame: bytes and count. */
function byFrame(r: Rig): Map<number, { bytes: number; pieces: number }> {
  const out = new Map<number, { bytes: number; pieces: number }>();
  for (const p of r.pieces) {
    const f = out.get(p.frame) ?? { bytes: 0, pieces: 0 };
    f.bytes += p.bytes;
    f.pieces++;
    out.set(p.frame, f);
  }
  return out;
}

/** The last frame that wrote a piece of `url`. */
const lastFrameOf = (r: Rig, url: string): number => Math.max(...r.pieces.filter((p) => p.url === url).map((p) => p.frame));

describe('texture loads: the order on the link', () => {
  it('a map without a reduced copy is asked for at once and is pending until it is shown', async () => {
    const r = rig();
    const shown: string[] = [];
    r.loads.request('/a/512/paint_n.png', null, false, (t, stage) => shown.push(`${stage}:${t.url}`));
    expect(r.fetched).toEqual(['/a/512/paint_n.png']);
    expect([r.loads.pending(), r.loads.started(), r.loads.unseen()]).toEqual([1, 1, 1]);
    await r.arrive('/a/512/paint_n.png');
    // Decoded and its texture made, nothing written: nothing reaches the GPU between frames.
    expect(shown).toEqual([]);
    expect(r.textures.map((t) => [t.width, t.rows])).toEqual([[512, 0]]);
    expect(r.loads.pending()).toBe(1);
    // 1 MiB of level 0 (two bands), then its nine mip levels a frame each.
    expect(frames(r)).toBe(1 + 9);
    expect(shown).toEqual(['full:/a/512/paint_n.png']);
    expect([r.loads.pending(), r.loads.started(), r.loads.unseen()]).toEqual([0, 1, 0]);
    expect(r.textures[0]!.whole).toBe(10);
  });

  it('no full map is asked for while a reduced one is on its way: three maps cost three small requests first', async () => {
    const r = rig();
    const names = ['foam_n', 'foam_albedo', 'foam_orm'];
    for (const n of names) r.loads.request(`/a/2048/${n}.png`, `/a/coarse/512/${n}.png`, false, () => {});
    // A map that has no reduced copy waits its turn behind the reduced ones as well.
    r.loads.request('/a/512/paint_n.png', null, false, () => {});
    expect(r.fetched).toEqual(names.map((n) => `/a/coarse/512/${n}.png`));
    await r.arrive('/a/coarse/512/foam_n.png');
    await r.arrive('/a/coarse/512/foam_albedo.png');
    expect(r.fetched).toHaveLength(3);
    await r.arrive('/a/coarse/512/foam_orm.png');
    expect(r.fetched.slice(3)).toEqual([...names.map((n) => `/a/2048/${n}.png`), '/a/512/paint_n.png']);
    // Seven requests for four maps, none twice.
    expect(new Set(r.fetched).size).toBe(7);
  });

  it('the reduced copy is shown first and the full map replaces it in place; the reduced texture is given back', async () => {
    const r = rig();
    const shown: { stage: string; tex: Tex }[] = [];
    r.loads.request('/a/2048/shield_n.png', '/a/coarse/512/shield_n.png', false, (tex, stage) => shown.push({ stage, tex }));
    await r.arrive('/a/coarse/512/shield_n.png');
    frames(r);
    expect(shown.map((s) => s.stage)).toEqual(['coarse']);
    expect([shown[0]!.tex.width, shown[0]!.tex.whole]).toEqual([512, 10]);
    // On screen from its reduced copy, and still pending: a capture that waits for idle waits for the full map.
    expect([r.loads.pending(), r.loads.unseen()]).toEqual([1, 0]);
    await r.arrive('/a/2048/shield_n.png');
    frames(r);
    expect(shown.map((s) => s.stage)).toEqual(['coarse', 'full']);
    expect([shown[1]!.tex.width, shown[1]!.tex.whole, shown[1]!.tex.destroyed]).toEqual([2048, 12, false]);
    expect(shown[0]!.tex.destroyed).toBe(true);
    expect([r.loads.pending(), r.loads.unseen()]).toEqual([0, 0]);
  });

  it('a map nobody waits for is in no count a loading screen reads, until something that is waited for has it too', async () => {
    const r = rig();
    const counts = (): number[] => [r.loads.pending(), r.loads.started(), r.loads.unseen(), r.loads.behind()];
    const ship = (n: string): void => void r.loads.request(`/a/512/${n}.png`, null, false, () => {}, true);
    ship('deck_n');
    ship('hull_n');
    ship('lost_n');
    expect(counts()).toEqual([0, 0, 0, 3]);
    r.loads.wanted('/a/512/hull_n.png');
    r.loads.wanted('/a/512/hull_n.png');
    expect(counts()).toEqual([1, 1, 1, 2]);
    await r.arrive('/a/512/lost_n.png', 'HTTP 404');
    expect(counts()).toEqual([1, 1, 1, 1]);
    for (const n of ['deck_n', 'hull_n']) await r.arrive(`/a/512/${n}.png`);
    frames(r);
    expect(counts()).toEqual([0, 1, 0, 0]);
  });

  it('a map can be seen from its reduced copy on, and one whose reduced copy cannot be had holds up no scene', async () => {
    const r = rig();
    const seen: string[] = [];
    void r.loads.request('/a/2048/hull_n.png', '/a/coarse/512/hull_n.png', false, () => {}).then(() => void seen.push('hull'));
    void r.loads.request('/a/2048/fin_n.png', '/a/coarse/512/fin_n.png', false, () => {}).then(() => void seen.push('fin'));
    await r.arrive('/a/coarse/512/fin_n.png', 'HTTP 404');
    expect([r.loads.pending(), r.loads.unseen(), seen]).toEqual([2, 1, ['fin']]);
    await r.arrive('/a/coarse/512/hull_n.png');
    expect(seen).toEqual(['fin']);
    frames(r);
    await Promise.resolve();
    expect([r.loads.pending(), r.loads.unseen(), seen]).toEqual([2, 0, ['fin', 'hull']]);
  });

  it('with both decoded the reduced copy is written first, then the full map', async () => {
    const r = rig();
    const shown: [string, number][] = [];
    r.loads.request('/a/2048/deck_n.png', '/a/coarse/512/deck_n.png', false, (_t, stage) => shown.push([stage, r.frame]));
    await r.arrive('/a/coarse/512/deck_n.png');
    await r.arrive('/a/2048/deck_n.png');
    frames(r);
    expect(shown.map((s) => s[0])).toEqual(['coarse', 'full']);
    // The reduced copy's level 0 is the first frame's; its levels go a frame each, and in the room each leaves
    // the full map's bands are written: it is whole and shown in frame 10. The full map's 16 MiB of level 0 fill
    // frames 2 to 18 (what the copy's levels left of 2-10), its level 1 is alone in 19, its levels 2-11 a frame
    // each: shown in frame 29.
    expect(r.pieces.filter((p) => p.frame === 1).map((p) => p.url)).toEqual(['/a/coarse/512/deck_n.png', '/a/coarse/512/deck_n.png']);
    expect(r.pieces.filter((p) => p.url === '/a/coarse/512/deck_n.png' && p.kind === 'mip').map((p) => p.frame)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(shown).toEqual([
      ['coarse', 10],
      ['full', 29],
    ]);
    expect(r.textures.filter((t) => t.destroyed).map((t) => t.width)).toEqual([512]);
  });

  it('a reduced copy whose decode ends after its full map is shown is never made', async () => {
    const r = rig();
    const shown: string[] = [];
    r.held.add('/a/coarse/512/tile_n.png');
    r.loads.request('/a/2048/tile_n.png', '/a/coarse/512/tile_n.png', false, (_t, stage) => shown.push(stage));
    await r.arrive('/a/coarse/512/tile_n.png');
    await r.arrive('/a/2048/tile_n.png');
    frames(r);
    expect(shown).toEqual(['full']);
    await r.release('/a/coarse/512/tile_n.png');
    expect(frames(r)).toBe(0);
    expect(shown).toEqual(['full']);
    expect(r.textures.map((t) => [t.width, t.destroyed])).toEqual([[2048, false]]);
    expect(r.loads.pending()).toBe(0);
  });

  it('full maps are written in the order they were asked for, not in the order they arrived', async () => {
    const r = rig();
    r.loads.request('/a/1024/near.png', null, false, () => {});
    r.loads.request('/a/1024/far.png', null, false, () => {});
    await r.arrive('/a/1024/far.png');
    await r.arrive('/a/1024/near.png');
    expect(r.decoded).toEqual(['/a/1024/far.png', '/a/1024/near.png']);
    frames(r);
    expect(r.pieces[0]!.url).toBe('/a/1024/near.png');
    expect(lastFrameOf(r, '/a/1024/near.png')).toBeLessThan(lastFrameOf(r, '/a/1024/far.png'));
  });
});

describe('texture loads: a budget of bytes a frame (request fleet-pads-1)', () => {
  it('the budget is two mebibytes a frame by default (the derivation: textureLoads.ts), a band 64 rows of a 2048-wide map', () => {
    expect(TEXTURE_UPLOAD_BYTES_PER_FRAME).toBe(2 * MiB);
    expect(DEFAULT_PIECE_TEXELS * 4).toBe(512 * KiB);
  });

  it('a 2048 map: its 32 bands two a frame, then its eleven mip levels a level a frame; shown when the last is made', async () => {
    const r = rig();
    let shownAt = 0;
    r.loads.request('/a/2048/foam_n.png', null, false, () => (shownAt = r.frame));
    await r.arrive('/a/2048/foam_n.png');
    expect(frames(r)).toBe(16 + 11);
    const f = byFrame(r);
    for (let i = 1; i <= 16; i++) expect(f.get(i)).toEqual({ bytes: MiB, pieces: 2 });
    // Level 1 (4 MiB) is larger than the budget: alone in its frame. Level 2 is the budget; the rest are less.
    expect(f.get(17)).toEqual({ bytes: 4 * MiB, pieces: 1 });
    expect(f.get(18)).toEqual({ bytes: MiB, pieces: 1 });
    for (let i = 19; i <= 27; i++) expect(f.get(i)!.pieces).toBe(1);
    expect(r.pieces.filter((p) => p.kind === 'mip').map((p) => p.at)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(shownAt).toBe(27);
    expect(r.loads.stats).toMatchObject({ pieces: 32 + 11, images: 1, maxPieces: 2, maxFrameBytes: 4 * MiB, budget: MiB });
  });

  it('A QUEUE OF 16 MiB, 4 MiB AND 24 SMALL MAPS: no frame over the budget but for a single piece, every map whole in the stated frame, every level the one-shot upload\'s bytes (SHA-256)', async () => {
    const r = rig({ decodeAhead: 32, pixels: true });
    const big = '/a/2048/tile_orm.png';
    const mid = '/a/1024/concrete_albedo.png';
    const small = Array.from({ length: 24 }, (_, i) => `/a/128/decal_${i}.png`);
    const urls = [big, mid, ...small];
    for (const u of urls) r.loads.request(u, null, false, () => {});
    for (const u of urls) await r.arrive(u);
    expect(r.textures).toHaveLength(26);
    const n = frames(r);
    // EVERY FRAME INSIDE THE BUDGET, or a single piece: the 4 MiB level 1 of the 2048 map alone.
    const f = byFrame(r);
    const over = [...f.entries()].filter(([, x]) => x.bytes > MiB);
    expect(over.map(([, x]) => x)).toEqual([{ bytes: 4 * MiB, pieces: 1 }]);
    // THE BYTES: 16 MiB + 4 MiB + 24 x 64 KiB of level 0, and every mip level once.
    const chain = (w: number): number => {
      let s = 0;
      for (let l = 1; l < mipCount(w); l++) s += Math.max(1, w >> l) ** 2 * 4;
      return s;
    };
    const total = 16 * MiB + chain(2048) + 4 * MiB + chain(1024) + 24 * (64 * KiB + chain(128));
    expect(r.pieces.reduce((a, p) => a + p.bytes, 0)).toBe(total);
    expect(r.loads.stats.bytes).toBe(total);
    // THE STATED FRAMES (the rule, frame by frame): the 2048 map's level 0 in frames 1-16 (two bands a frame);
    // its level 1 alone in 17; its level 2 (1 MiB) in 18; its levels 3-11 a frame each in 19-27, the 1024 map's
    // level 0 in the room the first five leave (19-23, its bands cut to the rows that fit); the 1024 map's level 1
    // (1 MiB, the whole budget) alone in 28 - the 2048 map's last level took 4 bytes of 27; its levels 2-10 a
    // frame each in 29-37, the small maps' level 0 and their levels a frame each beside them: the first nine
    // small maps whole in 35, the next twelve in 36, the last three in 37. 37 frames for 28.7 MiB, where the budget
    // alone would allow 29: the eight are the mip chains' tails (a level a frame, a level never with the chain).
    expect(lastFrameOf(r, big)).toBe(27);
    expect(lastFrameOf(r, mid)).toBe(37);
    expect(small.map((u) => lastFrameOf(r, u))).toEqual([...new Array(9).fill(35), ...new Array(12).fill(36), ...new Array(3).fill(37)]);
    expect(n).toBe(37);
    expect(Math.ceil(total / MiB)).toBe(29);
    // THE BYTES OF EVERY LEVEL ARE THE ONE-SHOT UPLOAD'S.
    for (const t of r.textures) expect(levelsOf(t), t.url).toEqual(oneShot(t.url));
  });

  it('A LEVEL IS SAMPLED ONLY WHEN IT IS WHOLE: after every frame, what each material shows is whole at every level', async () => {
    const r = rig({ pixels: true });
    const shows = new Map<string, Tex | null>();
    const ask = (full: string, coarse: string | null): void => {
      shows.set(full, null);
      r.loads.request(full, coarse, false, (t) => shows.set(full, t));
    };
    ask('/a/2048/hull_albedo.png', '/a/coarse/256/hull_albedo.png');
    ask('/a/1024/deck_n.png', null);
    ask('/a/512/rail_orm.png', '/a/coarse/128/rail_orm.png');
    for (const u of ['/a/coarse/256/hull_albedo.png', '/a/coarse/128/rail_orm.png']) await r.arrive(u);
    for (const u of ['/a/2048/hull_albedo.png', '/a/1024/deck_n.png', '/a/512/rail_orm.png']) await r.arrive(u);
    let checked = 0;
    const neutral: string[] = [];
    for (let i = 0; i < 200 && r.loads.pending() > 0; i++) {
      r.upload();
      await r.settle();
      for (const [map, t] of shows) {
        // Nothing of it yet: the material's neutral stand-in (its factor alone).
        if (!t) {
          neutral.push(map);
          continue;
        }
        // THE SAMPLED RANGE: every level of the texture the material binds now, read and compared with the file's.
        expect(t.whole, `${t.url} after frame ${r.frame}`).toBe(t.levels);
        expect(levelsOf(t), `${t.url} after frame ${r.frame}`).toEqual(oneShot(t.url));
        checked++;
      }
    }
    expect(r.loads.pending()).toBe(0);
    expect(checked).toBeGreaterThan(50);
    expect(neutral.length).toBeGreaterThan(0);
    // Every band of the frames is among them: no texture was shown while one of its levels was being written.
    expect(r.pieces.filter((p) => p.kind === 'band').length).toBeGreaterThan(40);
  });

  it('a budget smaller than a band makes the bands smaller: no frame over it but for a single row', async () => {
    const r = rig({ budgetBytes: 96 * KiB });
    r.loads.request('/a/1024/plate.png', null, false, () => {});
    await r.arrive('/a/1024/plate.png');
    frames(r);
    // 96 KiB = 24 rows of a 1024-wide map; the mip levels of 1 MiB and 256 KiB alone in their frames.
    const bands = r.pieces.filter((p) => p.kind === 'band');
    expect(new Set(bands.slice(0, -1).map((p) => p.bytes))).toEqual(new Set([96 * KiB]));
    for (const [, x] of byFrame(r)) expect(x.bytes <= 96 * KiB || x.pieces === 1).toBe(true);
  });

  it('a held transit\'s larger budget writes more a frame, the order the same', async () => {
    const r = rig({ budgetBytes: 4 * MiB });
    r.loads.request('/a/2048/foam_n.png', null, false, () => {});
    await r.arrive('/a/2048/foam_n.png');
    // Eight bands a frame: level 0 in four frames, then the levels a frame each.
    expect(frames(r)).toBe(4 + 11);
    r.loads.setBudgetBytes(MiB);
    expect(r.loads.stats.budget).toBe(MiB);
  });

  it('at most two full maps are decoded and unwritten; reduced copies are decoded as they arrive and written first', async () => {
    const r = rig();
    const names = ['a', 'b', 'c', 'd', 'e'];
    for (const n of names) r.loads.request(`/a/2048/${n}.png`, null, false, () => {});
    for (const n of names) await r.arrive(`/a/2048/${n}.png`);
    expect(r.decoded).toEqual(['/a/2048/a.png', '/a/2048/b.png']);
    r.upload();
    r.upload();
    // A craft enters the scene meanwhile: its reduced copy is decoded at once and written before the next
    // band of the full map that is half written.
    r.loads.request('/a/2048/new.png', '/a/coarse/512/new.png', false, () => {});
    await r.arrive('/a/coarse/512/new.png');
    expect(r.decoded).toEqual(['/a/2048/a.png', '/a/2048/b.png', '/a/coarse/512/new.png']);
    r.upload();
    expect(r.pieces.map((p) => p.url)).toEqual([...new Array(4).fill('/a/2048/a.png'), '/a/coarse/512/new.png', '/a/coarse/512/new.png']);
    // The third full map is decoded when the first's level 0 is written whole (its image let go).
    while (r.textures.find((t) => t.url === '/a/2048/a.png')!.rows < 2048) r.upload();
    await r.settle();
    expect(r.decoded).toEqual(['/a/2048/a.png', '/a/2048/b.png', '/a/coarse/512/new.png', '/a/2048/c.png']);
    await r.arrive('/a/2048/new.png');
    await run(r);
    expect(r.loads.stats.images).toBe(7);
    for (const [, x] of byFrame(r)) expect(x.bytes <= MiB || x.pieces === 1).toBe(true);
  });
});

describe('texture loads: one budget with the features, and the read-out by texture', () => {
  it('a feature takes what the store left of the frame: refused when the store filled it, granted alone in a frame of its own', async () => {
    const r = rig();
    r.loads.request('/a/2048/tile_orm.png', null, false, () => {});
    await r.arrive('/a/2048/tile_orm.png');
    r.upload();
    // The store wrote two bands (1 MiB): a structure's 300 KiB waits.
    expect(r.loads.take(300 * KiB, 'site.lc-1.tower.lod2')).toBe(false);
    // A frame in which nothing is written yet: the feature's first write goes, even larger than the budget.
    const r2 = rig();
    expect(r2.loads.take(5 * MiB, 'site.lc-1.gratings.lod0')).toBe(true);
    expect(r2.loads.take(KiB, 'site.lc-1.rail.lod0')).toBe(false);
    r2.upload();
    expect(r2.loads.take(512 * KiB, 'site.lc-1.rail.lod0')).toBe(true);
    expect(r2.loads.take(512 * KiB, 'site.lc-1.ramp.lod0')).toBe(true);
    expect(r2.loads.take(1, 'site.lc-1.lamp.lod0')).toBe(false);
    expect(r2.loads.writesSince(0).map((f) => [f.bytes, f.features.map((x) => x.label)])).toEqual([
      [5 * MiB, ['site.lc-1.gratings.lod0']],
      [MiB, ['site.lc-1.rail.lod0', 'site.lc-1.ramp.lod0']],
    ]);
  });

  it('the store and a feature in one frame never pass the budget together', async () => {
    const r = rig();
    r.loads.request('/a/512/a.png', null, false, () => {});
    await r.arrive('/a/512/a.png');
    // A frame of the store's: 1 MiB of a 512 map's level 0 (two bands); then its levels, the first (256 KiB) beside
    // a feature's 700 KiB, the next (64 KiB) with room for a mesh of 900 KiB but not of 1 MiB.
    r.upload();
    expect(r.loads.take(1, 'x')).toBe(false);
    r.upload();
    expect(r.loads.take(700 * KiB, 'site.a')).toBe(true);
    expect(r.loads.take(100 * KiB, 'site.b')).toBe(false);
    r.upload();
    expect(r.loads.take(MiB, 'site.c')).toBe(false);
    expect(r.loads.take(900 * KiB, 'site.d')).toBe(true);
    for (const f of r.loads.writesSince(0)) expect(f.bytes).toBeLessThanOrEqual(MiB);
  });

  it('THE READ-OUT NAMES WHAT EACH FRAME WROTE: by texture label, bytes, bands and mips written and left', async () => {
    const r = rig();
    r.loads.request('/a/1024/deck_n.png', null, false, () => {});
    r.loads.request('/a/128/decal.png', null, false, () => {});
    await r.arrive('/a/1024/deck_n.png');
    await r.arrive('/a/128/decal.png');
    const before = r.loads.writesSince(0).length;
    expect(before).toBe(0);
    frames(r);
    const read = r.loads.writesSince(0);
    // Every frame that wrote, and each frame's bytes the rig's GPU was given.
    const f = byFrame(r);
    expect(read.map((x) => x.bytes)).toEqual([...f.values()].map((x) => x.bytes));
    // By texture: the same bytes as the rig's pieces of that file in that frame.
    for (const [i, x] of read.entries()) {
      const frame = [...f.keys()][i]!;
      for (const w of x.textures) {
        const url = w.label.slice('mesh.tex.'.length);
        const mine = r.pieces.filter((p) => p.frame === frame && p.url === url);
        expect([w.bytes, w.bands, w.mips]).toEqual([mine.reduce((a, p) => a + p.bytes, 0), mine.filter((p) => p.kind === 'band').length, mine.filter((p) => p.kind === 'mip').length]);
      }
    }
    // The first frame: two of the 1024 map's eight bands (128 rows each), six left and ten levels.
    expect(read[0]!.textures).toEqual([{ label: 'mesh.tex./a/1024/deck_n.png', bytes: MiB, bands: 2, bandsLeft: 6, mips: 0, mipsLeft: 10 }]);
    // The 1024 map's last band frame: its last two bands; then its level 1 (1 MiB) alone.
    expect(read[3]!.textures[0]).toEqual({ label: 'mesh.tex./a/1024/deck_n.png', bytes: MiB, bands: 2, bandsLeft: 0, mips: 0, mipsLeft: 10 });
    expect(read[4]!.textures).toEqual([{ label: 'mesh.tex./a/1024/deck_n.png', bytes: MiB, bands: 0, bandsLeft: 0, mips: 1, mipsLeft: 9 }]);
    // Then the small map's whole level 0 beside the next level of the big one.
    expect(read[5]!.textures.map((w) => [w.label, w.bands, w.mips])).toEqual([
      ['mesh.tex./a/1024/deck_n.png', 0, 1],
      ['mesh.tex./a/128/decal.png', 1, 1],
    ]);
    expect(r.loads.writesSince(read[5]!.at).map((x) => x.frame)).toEqual(read.slice(5).map((x) => x.frame));
  });
});

describe('texture loads: errors', () => {
  it('a reduced copy that does not answer is reported and the full map still comes', async () => {
    const r = rig();
    const shown: string[] = [];
    r.loads.request('/a/2048/skin_n.png', '/a/coarse/512/skin_n.png', false, (_t, stage) => shown.push(stage));
    await r.arrive('/a/coarse/512/skin_n.png', 'HTTP 404');
    expect(r.errors).toEqual(['texture /a/coarse/512/skin_n.png: HTTP 404']);
    expect(r.loads.pending()).toBe(1);
    expect(r.fetched).toEqual(['/a/coarse/512/skin_n.png', '/a/2048/skin_n.png']);
    await r.arrive('/a/2048/skin_n.png');
    frames(r);
    expect(shown).toEqual(['full']);
    expect(r.loads.pending()).toBe(0);
  });

  it('a full map that does not answer is reported, ends the wait and leaves the reduced copy on screen', async () => {
    const r = rig();
    const shown: string[] = [];
    r.loads.request('/a/2048/skin_n.png', '/a/coarse/512/skin_n.png', false, (_t, stage) => shown.push(stage));
    await r.arrive('/a/coarse/512/skin_n.png');
    frames(r);
    await r.arrive('/a/2048/skin_n.png', 'HTTP 503');
    expect(r.errors).toEqual(['texture /a/2048/skin_n.png: HTTP 503']);
    expect(shown).toEqual(['coarse']);
    expect([r.loads.pending(), r.loads.unseen()]).toEqual([0, 0]);
    expect(r.textures.map((t) => t.destroyed)).toEqual([false]);
  });

  it('a file that cannot be decoded is reported with its address and frees its place', async () => {
    const r = rig();
    r.loads.request('/a/2048/corrupt.png', null, false, () => {});
    r.loads.request('/a/2048/b.png', null, false, () => {});
    r.loads.request('/a/2048/c.png', null, false, () => {});
    for (const n of ['corrupt', 'b', 'c']) await r.arrive(`/a/2048/${n}.png`);
    expect(r.errors).toEqual(['texture /a/2048/corrupt.png: the image could not be decoded']);
    expect(r.decoded).toEqual(['/a/2048/corrupt.png', '/a/2048/b.png', '/a/2048/c.png']);
    frames(r);
    expect(r.loads.pending()).toBe(0);
    expect(r.loads.stats.images).toBe(2);
  });
});
