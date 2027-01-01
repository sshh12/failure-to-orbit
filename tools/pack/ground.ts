/** The ground round a place: its rings of heights, and one picture for each ring. */
import path from 'node:path';
import type { DefLibrary, SurfaceDef, SurfaceLook } from '../../src/core/contracts/defs';
import { deepestAvailable, type TerrainProvider, type TileManifest } from '../../src/core/contracts/terrain';
import { dirToTile, meanTileSize, tileKeyString } from '../../src/core/geo/cubeSphere';
import { IMAGE_TILE_SIZE } from '../../src/core/geo/tileCodec';
import type { Vec3 } from '../../src/core/math/vec3';
import { encodeRings, placeAxes, RING_POINTS, ringDirection, ringSpacing, type RingsEntry } from '../../src/core/packs';
import { meanMaterialDef } from '../../src/render/vehicle/materials';
import { imageContents } from './images';
import type { Content } from './writePack';

/** Half the width of the innermost ring, m. */
const HALF = 48;
/** How far the last ring reaches to each side, m. */
const WIDEST = 35_000;
/** Rings no wider than this to each side have the ground as one stands on it; those outside have what their spacing can show of it, m. */
const WHOLE = 432;
const PICTURE_SIDE = 512;
const POINT_BYTES = 12;

export interface GroundSources {
  terrain: TerrainProvider;
  manifest: TileManifest;
  /** Directory of the body's tiles. */
  tiles: string;
}

/** A body smaller than the rings has fewer. */
const ringsOn = (radius: number, half: number): number => {
  let n = 1;
  while (half * 3 ** n <= Math.min(WIDEST, radius / 2)) n++;
  return n;
};

const srgb = (c: number): number => Math.round(255 * Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)));

/** The material of what is brought to a site and laid there; null = the place's own ground, whose colour only the photograph knows. */
const LAID: Readonly<Record<SurfaceLook, string | null>> = { natural: null, concrete: 'concrete', asphalt: 'asphalt', gravel: 'gravel', soil: null, rock: null };

/** The mean of what a surface is laid with, sRGB; null = as it was photographed. */
export function colourOf(surface: SurfaceDef): readonly [number, number, number] | null {
  const laid = LAID[surface.look];
  if (laid === null) return null;
  const [r, g, b] = meanMaterialDef(laid).baseColor;
  return [srgb(r), srgb(g), srgb(b)];
}

/** The rings of heights round a place, the innermost reaching `inner` metres to each side. `also`: done while the ground of a ring is in memory. */
export async function groundRings(defs: DefLibrary, bodyId: string, up: Vec3, terrain: TerrainProvider, inner: number, also: (k: number, half: number) => void = () => undefined): Promise<Content & { entry: Omit<RingsEntry, 'hash' | 'at' | 'bytes'> }> {
  const body = defs.bodies[bodyId]!;
  const axes = placeAxes(up);
  const count = ringsOn(body.radius, inner);
  const classes: string[] = [];
  const rings: { heights: Float64Array; classes: Uint8Array }[] = [];
  const slot = 'place pack';
  // From the outside in: what the inner rings load stays.
  for (let k = count - 1; k >= 0; k--) {
    const half = inner * 3 ** k;
    const spacing = ringSpacing(inner, k);
    const whole = half <= WHOLE;
    const load = await terrain.loadDisc(bodyId, up, half * Math.SQRT2 * 1.05, `${slot} ${k}`, whole ? undefined : spacing / 2);
    if (!load.ok) throw new Error(`the ground of ${bodyId} within ${half} m does not fit into memory`);
    const heights = new Float64Array(RING_POINTS ** 2);
    const kinds = new Uint8Array(RING_POINTS ** 2);
    for (let i = 0; i < heights.length; i++) {
      const d = ringDirection(up, axes, body.radius, (i % RING_POINTS) * spacing - half, Math.floor(i / RING_POINTS) * spacing - half);
      heights[i] = whole ? terrain.heightAt(bodyId, d) : terrain.heightAt(bodyId, d, 2 * spacing);
      const { id } = terrain.surfaceAt(bodyId, d);
      if (!classes.includes(id)) classes.push(id);
      kinds[i] = classes.indexOf(id);
    }
    rings[k] = { heights, classes: kinds };
    also(k, half);
  }
  for (let k = 0; k < count; k++) terrain.release(`${slot} ${k}`);
  return { entry: { kind: 'rings', id: 'ground', body: bodyId, radius: body.radius, centre: [up.x, up.y, up.z], rings: count, n: RING_POINTS, half: inner, classes }, bytes: encodeRings(rings) };
}

export async function groundContents(defs: DefLibrary, bodyId: string, up: Vec3, { terrain, manifest, tiles }: GroundSources): Promise<Content[]> {
  const { radius } = defs.bodies[bodyId]!;
  const pictures: { samples: Uint8Array; tiles: string[] }[] = [];
  const rings = await groundRings(defs, bodyId, up, terrain, HALF, (k, half) => void (pictures[k] = photograph(up, placeAxes(up), radius, half, (d) => colourOf(terrain.surfaceAt(bodyId, d)), manifest, tiles)));
  return [
    rings,
    ...imageContents([{ id: 'ground', size: PICTURE_SIDE, layers: pictures, space: 'srgb', codec: 'avif', quality: 55 }]),
  ];
}

/** Which texel of which colour tile each point of a ring's picture shows, south to north and west to east. */
function photograph(up: Vec3, axes: { east: Vec3; north: Vec3 }, radius: number, half: number, painted: (d: Vec3) => readonly [number, number, number] | null, manifest: TileManifest, root: string): { samples: Uint8Array; tiles: string[] } {
  const layer = manifest.layers['albedo'];
  if (!layer) throw new Error(`the tiles of ${manifest.tileset} have no colour`);
  const texel = (2 * half) / PICTURE_SIDE;
  const level = Math.min(20, Math.max(0, Math.ceil(Math.log2(meanTileSize(radius, 0) / IMAGE_TILE_SIZE / texel))));
  const tiles = new Map<string, number>();
  const out = Buffer.alloc(PICTURE_SIDE * PICTURE_SIDE * POINT_BYTES);
  for (let i = 0; i < PICTURE_SIDE * PICTURE_SIDE; i++) {
    const o = i * POINT_BYTES;
    const d = ringDirection(up, axes, radius, ((i % PICTURE_SIDE) + 0.5) * texel - half, (Math.floor(i / PICTURE_SIDE) + 0.5) * texel - half);
    const paint = painted(d);
    if (paint) {
      out.writeInt32LE(-1, o);
      out.set(paint, o + 4);
      continue;
    }
    const { key, u, v } = dirToTile(d, deepestAvailable(layer, dirToTile(d, level).key).level);
    const file = path.join(root, 'albedo', `${tileKeyString(key)}.${layer.ext}`);
    let nth = tiles.get(file);
    if (nth === undefined) tiles.set(file, (nth = tiles.size));
    out.writeInt32LE(nth, o);
    out.writeFloatLE(u * IMAGE_TILE_SIZE - 0.5, o + 4);
    out.writeFloatLE(v * IMAGE_TILE_SIZE - 0.5, o + 8);
  }
  return { samples: out, tiles: [...tiles.keys()] };
}
