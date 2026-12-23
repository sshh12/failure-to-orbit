/** Which tile's picture a tile is drawn with: its own, or that of the nearest ancestor that has one. */
import { layerHasTile, type TileLayerManifest } from '@/core/contracts/terrain';
import type { TileNode } from './quadtree';

/** The ancestor of `n` (or `n`) at `level`. */
function ancestorAt(n: TileNode, level: number): TileNode {
  let a = n;
  while (a.level > level && a.parent) a = a.parent;
  return a;
}

/** Deepest level <= the tile's level at which `layer` has data over the tile. */
function dataLevel(layer: TileLayerManifest, n: TileNode): number {
  let k = n.key;
  while (k.level > 0 && !layerHasTile(layer, k)) k = { face: k.face, level: k.level - 1, x: k.x >> 1, y: k.y >> 1 };
  return k.level;
}

/** Does this tile fetch image data of its own for `layer` (its level has a data tile there)? */
export function ownsData(layer: TileLayerManifest | undefined, n: TileNode): boolean {
  return layer !== undefined && layerHasTile(layer, n.key);
}

/** Resolve which nodes' image and night layers a ready tile samples. */
export function resolveOwners(n: TileNode, albedo: TileLayerManifest, night: TileLayerManifest | undefined): void {
  n.imageOwner = ancestorAt(n, dataLevel(albedo, n));
  n.nightOwner = night ? ancestorAt(n, dataLevel(night, n)) : null;
}
