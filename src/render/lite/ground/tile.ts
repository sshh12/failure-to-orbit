/**
 * What a worker makes of a tile of the lite ground, ready to be copied to the graphics device: the vertices of its mesh, its slopes
 * with their mip levels, and the rocks a wheel can hit. Four tiles that share a parent have their vertices and texels exactly on
 * those of one bake of the full renderer's, so the bake is made once for the four.
 */
import type { BodyDef } from '@/core/contracts/defs';
import type { TileKey } from '@/core/geo/cubeSphere';
import { dirToTile, tileKeyString, tileUvToDir } from '@/core/geo/cubeSphere';
import { IMAGE_TILE_SIZE } from '@/core/geo/tileCodec';
import { hash4, hashToUnit, quat, v3, type Vec3 } from '@/core/math';
import type { TerrainAuthority } from '@/terrain';
import { f32ToF16 } from '../../core/util/gpu';
import { GRID_VERTS } from '../../terrain/lod';
import { quadrantRanges } from '../../terrain/quadtree';
import { frameDir, tileFrame } from '../../terrain/tileMath';
import { halve } from '../textures';

/** Quads along a tile's edge: half the full renderer's. */
export const QUADS = 32;
export const VERTS = QUADS + 1;
/** Walls down from the four edges, and from the two lines between the quadrants. */
const SKIRT = 6 * VERTS;
export const TILE_VERTICES = VERTS * VERTS + SKIRT;
/** Numbers of 32 bits of a vertex: two texels. */
export const VERTEX_WORDS = 8;
export const RELIEF_SIZE = 128;
export const WATER_SIZE = 128;

/** Radius of the smallest rock that is drawn, metres: smaller ones a wheel rolls over. */
export const SMALLEST_ROCK = 0.25;
/** The longest edge of a tile that says which rocks lie on it, metres: a faster eye than sees such a tile misses them. */
const ROCK_TILE = 160;
/**
 * The longest edge of a tile that wheels and feet are seen on, metres. Its vertices are asked of the ground itself: the bake of its
 * parent leaves out the finest bumps.
 */
export const CONTACT_TILE = 55;
/** Rocks a tile names, the largest first. */
const TILE_ROCKS = 200;
/** Numbers of a rock: its foot from the tile's origin, its axes (body-fixed), radius, height, stretch, shape, quadrant, colour. */
export const ROCK_FLOATS = 16;

/** Heights and slopes of a tile and its three siblings. */
export interface Block {
  heights: Float32Array;
  normal: Uint8Array;
  slopeScale: number;
}

/** The tile whose bake a tile is cut from. */
const blockOf = (k: TileKey): TileKey => (k.level === 0 ? k : { face: k.face, level: k.level - 1, x: k.x >> 1, y: k.y >> 1 });

/** Heights of the tile's own vertices, out of the bake of its block. */
function heightsOf(key: TileKey, bake: Float32Array): Float32Array {
  const out = new Float32Array(VERTS * VERTS);
  const step = key.level === 0 ? 2 : 1;
  const from = key.level === 0 ? 0 : (key.y & 1) * QUADS * GRID_VERTS + (key.x & 1) * QUADS;
  for (let j = 0; j < VERTS; j++) for (let i = 0; i < VERTS; i++) out[j * VERTS + i] = bake[from + j * step * GRID_VERTS + i * step]!;
  return out;
}

/** A square picture and `levels` - 1 halvings of it, one after another. */
function withMips(data: Uint8Array, size: number, channels: number, levels: number): Uint8Array<ArrayBuffer> {
  const all: Uint8Array[] = [data];
  for (let m = 1; m < levels; m++) all.push(halve(all[m - 1]!, size >> (m - 1), channels));
  const out = new Uint8Array(all.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of all) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

/** Mip levels of a layer: down to four texels, the least that still says something of a slope. */
export const mipLevels = (size: number): number => Math.floor(Math.log2(size)) - 1;

/** Where there is water, from the picture's own size to the size it is held in. */
export const waterMips = (mask: Uint8Array): Uint8Array<ArrayBuffer> => withMips(halve(mask, IMAGE_TILE_SIZE, 1), WATER_SIZE, 1, mipLevels(WATER_SIZE));

function reliefOf(key: TileKey, b: Block): Uint8Array {
  if (key.level === 0) return halve(b.normal, IMAGE_TILE_SIZE, 4);
  const out = new Uint8Array(RELIEF_SIZE * RELIEF_SIZE * 4);
  const from = (key.y & 1) * RELIEF_SIZE * IMAGE_TILE_SIZE + (key.x & 1) * RELIEF_SIZE;
  for (let j = 0; j < RELIEF_SIZE; j++) out.set(b.normal.subarray((from + j * IMAGE_TILE_SIZE) * 4, (from + j * IMAGE_TILE_SIZE + RELIEF_SIZE) * 4), j * RELIEF_SIZE * 4);
  return out;
}

/**
 * The vertices of a tile, relative to its origin in the body's axes: position, the way to the mesh of its parent (`coarse`: the
 * heights of the parent's vertices), which it is all of where the parent takes over: the two meet without a step; texture coordinates (16 bits each), height and depth of the sea over the ground (halves of floats; negative: dry). `sea`: height
 * of the surface, or null.
 */
function tileVertices(key: TileKey, heights: ArrayLike<number>, coarse: ArrayLike<number> | null, radius: number, sea: number | null, origin: Vec3): ArrayBuffer {
  const frame = tileFrame(key);
  const pos = new Float64Array(VERTS * VERTS * 3);
  /** The parent's vertices, where this tile has one of them. */
  const theirs = new Float64Array(VERTS * VERTS * 3);
  const corner = (key.y & 1) * (QUADS / 2) * VERTS + (key.x & 1) * (QUADS / 2);
  const height = new Float32Array(VERTS * VERTS);
  const depth = new Float32Array(VERTS * VERTS);
  for (let j = 0; j < VERTS; j++) {
    for (let i = 0; i < VERTS; i++) {
      const k = j * VERTS + i;
      const h = heights[k]!;
      const top = sea !== null && h < sea ? sea : h;
      const d = frameDir(frame, i / QUADS, j / QUADS);
      const r = radius + top;
      pos[k * 3] = d.x * r - origin.x;
      pos[k * 3 + 1] = d.y * r - origin.y;
      pos[k * 3 + 2] = d.z * r - origin.z;
      height[k] = top;
      if (coarse && ((i | j) & 1) === 0) {
        const theirTop = Math.max(coarse[corner + (j / 2) * VERTS + i / 2]!, sea ?? -Infinity);
        theirs[k * 3] = d.x * (radius + theirTop) - origin.x;
        theirs[k * 3 + 1] = d.y * (radius + theirTop) - origin.y;
        theirs[k * 3 + 2] = d.z * (radius + theirTop) - origin.z;
      }
      depth[k] = sea === null ? -1 : sea - h;
    }
  }
  const out = new ArrayBuffer(TILE_VERTICES * VERTEX_WORDS * 4);
  const f = new Float32Array(out);
  const u = new Uint16Array(out);
  const drop = Math.max(1, ((radius * Math.PI) / 2 / 2 ** key.level) * 0.02);
  const up = frame.cHat;
  const put = (at: number, i: number, j: number, lower: number): void => {
    const k = j * VERTS + i;
    // A vertex the parent does not have slides to the middle of the edge it lies on there.
    const di = i & 1;
    const dj = j & 1;
    const a = (j - dj) * VERTS + i + di;
    const b = (j + dj) * VERTS + i - di;
    const o = at * VERTEX_WORDS;
    for (let c = 0; c < 3; c++) {
      const p = pos[k * 3 + c]!;
      f[o + c] = p - lower * (c === 0 ? up.x : c === 1 ? up.y : up.z);
      f[o + 3 + c] = coarse ? 0.5 * (theirs[a * 3 + c]! + theirs[b * 3 + c]!) - p : 0;
    }
    u[o * 2 + 12] = Math.round((i / QUADS) * 65535);
    u[o * 2 + 13] = Math.round((j / QUADS) * 65535);
    u[o * 2 + 14] = f32ToF16(height[k]!);
    u[o * 2 + 15] = f32ToF16(depth[k]!);
  };
  for (let j = 0; j < VERTS; j++) for (let i = 0; i < VERTS; i++) put(j * VERTS + i, i, j, 0);
  for (let k = 0; k < VERTS; k++) {
    put(VERTS * VERTS + k, k, 0, drop);
    put(VERTS * VERTS + VERTS + k, QUADS, k, drop);
    put(VERTS * VERTS + 2 * VERTS + k, k, QUADS, drop);
    put(VERTS * VERTS + 3 * VERTS + k, 0, k, drop);
    put(VERTS * VERTS + 4 * VERTS + k, QUADS / 2, k, drop);
    put(VERTS * VERTS + 5 * VERTS + k, k, QUADS / 2, drop);
  }
  return out;
}

/** Linear colour of the ground at a direction. */
export type Tone = (dir: Vec3) => readonly [number, number, number];

/** The rocks whose foot is on the tile (ROCK_FLOATS each), or null where there are none. Its ground is resident (`prepareTile`). */
function rocksOn(authority: TerrainAuthority, bodyId: string, key: TileKey, radius: number, origin: Vec3, tone: Tone): Float32Array<ArrayBuffer> | null {
  const middle = tileUvToDir(key, 0.5, 0.5);
  const reach = 1.01 * radius * Math.max(...[0, 1].flatMap((u) => [0, 1].map((v) => v3.dist(middle, tileUvToDir(key, u, v)))));
  const found = authority
    .rocksNear(bodyId, middle, reach, SMALLEST_ROCK)
    .map((rock) => ({ rock, at: dirToTile(rock.dir, key.level) }))
    .filter(({ at }) => at.key.face === key.face && at.key.x === key.x && at.key.y === key.y)
    .sort((a, b) => b.rock.radius - a.rock.radius)
    .slice(0, TILE_ROCKS);
  if (found.length === 0) return null;
  const out = new Float32Array(found.length * ROCK_FLOATS);
  found.forEach(({ rock, at }, i) => {
    const u = (k: number): number => hashToUnit(hash4(rock.seed, k, 0, 0));
    // As high as the bump the rock is in the ground that is hit; where the ground's own bump is hidden, as such a block lies.
    const bump = authority.heightAt(bodyId, rock.dir) - rock.baseHeight;
    const foot = v3.sub(v3.scale(rock.dir, radius + rock.baseHeight), origin);
    const turn = quat.mul(quat.fromTo({ x: 0, y: 0, z: 1 }, rock.dir), quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, u(2) * 2 * Math.PI));
    const shade = 0.85 + 0.3 * u(3);
    out.set([foot.x, foot.y, foot.z, turn.x, turn.y, turn.z, turn.w, rock.radius, bump > 0.1 * rock.radius ? bump : rock.radius * 0.7, 1 + 0.2 * u(4), rock.variant, (at.u < 0.5 ? 0 : 1) + (at.v < 0.5 ? 0 : 2), ...tone(rock.dir).map((c) => c * shade)], i * ROCK_FLOATS);
  });
  return out;
}

/** All of a tile that comes from heights. */
export interface TileShape {
  /** Height of its origin over the reference radius, and the origin (body-fixed). */
  h0: number;
  hMin: number;
  hMax: number;
  /** Least and greatest height of each quadrant. */
  quadrants: Float32Array;
  vertices: ArrayBuffer;
  /** Slopes and openness, with their mip levels. */
  relief: Uint8Array<ArrayBuffer>;
  slopeScale: number;
  /** Null: none, or the tile is too wide to name them (`rocksOn`). */
  rocks: Float32Array<ArrayBuffer> | null;
}

export const originOf = (key: TileKey, radius: number, h0: number): Vec3 => v3.scale(tileFrame(key).cHat, radius + h0);

function shapeOf(key: TileKey, block: Block, heights: Float32Array, coarse: Float32Array | null, radius: number, sea: number | null): TileShape {
  let hMin = Infinity;
  let hMax = -Infinity;
  for (const h of heights) {
    if (h < hMin) hMin = h;
    if (h > hMax) hMax = h;
  }
  const h0 = Math.max(0.5 * (hMin + hMax), sea ?? -Infinity);
  return {
    h0,
    hMin,
    hMax,
    quadrants: quadrantRanges(heights, VERTS),
    vertices: tileVertices(key, heights, coarse, radius, sea, originOf(key, radius, h0)),
    relief: withMips(reliefOf(key, block), RELIEF_SIZE, 4, mipLevels(RELIEF_SIZE)),
    slopeScale: block.slopeScale,
    rocks: null,
  };
}

/** Bakes a maker keeps: siblings are asked for together, and those of a tile that left the view come back soon. */
const BLOCKS = 16;
/** Bakes whose heights it keeps, 17 kB each: the parent of a tile was there before the tile. */
const HEIGHTS = 128;

/** Keep `value` as the last of a map's `most` entries. */
function keep<T>(map: Map<string, Promise<T>>, id: string, value: Promise<T>, most: number): Promise<T> {
  if (!map.delete(id)) value.catch(() => map.delete(id));
  map.set(id, value);
  if (map.size > most) map.delete(map.keys().next().value!);
  return value;
}

/** Makes tiles over a height authority, one bake for each four. */
export class TileMaker {
  private readonly blocks = new Map<string, Promise<Block>>();
  private readonly heights = new Map<string, Promise<Float32Array>>();
  /** The names jobs hold their heights resident under, those of finished ones first in use again. */
  private readonly free: string[] = [];
  private names = 0;

  constructor(
    private readonly authority: TerrainAuthority,
    private readonly bodies: Readonly<Record<string, BodyDef>>,
  ) {}

  /** `tone`: the colours of the ground of a tile that names its rocks. */
  async make(bodyId: string, key: TileKey, tone: (key: TileKey) => Promise<Tone>): Promise<TileShape> {
    const def = this.bodies[bodyId]!;
    const { radius } = def;
    const edge = (radius * Math.PI) / 2 / 2 ** key.level;
    const rocky = edge <= ROCK_TILE;
    const name = this.free.pop() ?? `ground${this.names++}`;
    try {
      const of = blockOf(key);
      const id = `${bodyId}/${tileKeyString(of)}`;
      // The parent's first, under the same name: a job holds the heights of one bake resident, not of two.
      const theirs = key.level === 0 ? null : await this.bakedHeights(bodyId, blockOf(of), name);
      const held = this.blocks.get(id);
      const resident = !held || rocky ? this.authority.prepareTile(bodyId, of, name) : null;
      const block = keep(
        this.blocks,
        id,
        held ??
          resident!.then(() => {
            const { geometry, normalMaterial } = this.authority.bakeTile(bodyId, of);
            if (!geometry.complete || !normalMaterial.complete) throw new Error(`ground ${id} was made without all its data`);
            return { heights: geometry.heights, normal: normalMaterial.rgba, slopeScale: normalMaterial.slopeScale };
          }),
        BLOCKS,
      );
      keep(this.heights, id, this.heights.get(id) ?? block.then((b) => b.heights), HEIGHTS);
      const [made, colours] = await Promise.all([block, rocky ? tone(key) : null, resident]);
      const shape = shapeOf(key, made, this.drawn(bodyId, key, edge, made.heights), theirs && this.drawn(bodyId, of, 2 * edge, theirs), radius, def.ocean ? def.ocean.seaLevel : null);
      if (colours) shape.rocks = rocksOn(this.authority, bodyId, key, radius, originOf(key, radius, shape.h0), colours);
      return shape;
    } finally {
      this.free.push(name);
    }
  }

  private bakedHeights(bodyId: string, block: TileKey, name: string): Promise<Float32Array> {
    const id = `${bodyId}/${tileKeyString(block)}`;
    return keep(
      this.heights,
      id,
      this.heights.get(id) ??
        this.authority.prepareTile(bodyId, block, name).then(() => {
          const { heights, complete } = this.authority.bakeGeometry(bodyId, block);
          if (!complete) throw new Error(`ground ${id} was made without all its data`);
          return heights;
        }),
      HEIGHTS,
    );
  }

  /** The heights a tile is drawn with: out of its block's, or, where wheels are seen on it, the ground's own. */
  private drawn(bodyId: string, key: TileKey, edge: number, baked: Float32Array): Float32Array {
    if (edge > CONTACT_TILE) return heightsOf(key, baked);
    const out = new Float32Array(VERTS * VERTS);
    for (let j = 0; j < VERTS; j++) for (let i = 0; i < VERTS; i++) out[j * VERTS + i] = this.authority.heightAt(bodyId, tileUvToDir(key, i / QUADS, j / QUADS), edge / QUADS);
    return out;
  }
}
