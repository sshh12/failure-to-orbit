import type { DefLibrary } from '../contracts/defs';
import { canonicalText, hashText } from '../defs/hash';

/**
 * The ground of a body in a word: its baked tiles, what amplifies them, and everything the sites have built into it. Two
 * programs with the same print stand on the same ground.
 */
export function groundPrint(defs: DefLibrary, bodyId: string, tilesHash: string): string {
  const body = defs.bodies[bodyId];
  if (!body) throw new Error(`ground: no body "${bodyId}"`);
  const works = Object.values(defs.sites)
    .filter((s) => s.bodyId === bodyId)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((s) => ({ id: s.id, location: s.location, earthworks: s.earthworks, pads: s.pads.map(({ structures: _, parking: _p, ...pad }) => pad) }));
  return hashText(canonicalText({ tiles: tilesHash, radius: body.radius, terrain: body.terrain, surfaces: defs.surfaces, works }));
}
