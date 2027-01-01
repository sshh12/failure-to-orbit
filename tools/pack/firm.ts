/** The heights round a place in a pack of their own: what a page needs to stand there, and no picture of it. */
import type { DefLibrary } from '../../src/core/contracts/defs';
import type { TerrainProvider } from '../../src/core/contracts/terrain';
import { FIRM_WITHIN, groundPackOf, groundPrint, GroundRings, ringDirection, type FirmSpot } from '../../src/core/packs';
import { groundRings, type GroundSources } from './ground';
import { contentHashOf } from './packer';
import { writePack, type BakedPack, type Content } from './writePack';

/** Half the width of the innermost ring, m: its points lie a third of a metre apart, for broken rock is another ground between points a metre apart. */
const INNER = 16;
/** Further out nobody needs a place's ground to stand on, m. */
const FURTHEST = 400;
/** So near to the middle of a place people stand and craft have their feet, m. */
const NEEDED = 10;

export const firmPrint = (defs: DefLibrary, { id, body, dir }: FirmSpot, tilesHash: string): string => contentHashOf(Buffer.from(JSON.stringify([id, dir, groundPrint(defs, body, tilesHash)])));

/** How far from the middle the rings are the ground itself, m: looked at every half metre, and every metre further out. */
async function firmReach(terrain: TerrainProvider, { entry, bytes }: Awaited<ReturnType<typeof groundRings>>): Promise<number> {
  const rings = new GroundRings({ ...entry, hash: '', at: 0, bytes: bytes.length }, Uint8Array.from(bytes));
  const { body, radius } = entry;
  const load = await terrain.loadDisc(body, rings.up, FURTHEST * 1.05, 'firm');
  if (!load.ok) throw new Error(`the ground of ${body} within ${FURTHEST} m does not fit into memory`);
  let reach = 0;
  for (let r = 0; r <= FURTHEST; r += r < 4 * INNER ? 0.5 : 1) {
    const looks = Math.max(1, Math.ceil((2 * Math.PI * r) / (r < 4 * INNER ? 0.5 : 1)));
    for (let i = 0; i < looks; i++) {
      const a = (2 * Math.PI * i) / looks;
      const dir = ringDirection(rings.up, rings, radius, r * Math.cos(a), r * Math.sin(a));
      if (Math.abs(terrain.heightAt(body, dir) - rings.heightAt(dir)!) > FIRM_WITHIN) return reach;
    }
    reach = r;
  }
  return reach;
}

export async function bakeFirm(defs: DefLibrary, spot: FirmSpot, { terrain, manifest }: GroundSources): Promise<BakedPack> {
  const rings = await groundRings(defs, spot.body, spot.dir, terrain, INNER);
  const firm = await firmReach(terrain, rings);
  if (firm < NEEDED) throw new Error(`the heights of "${spot.id}" are the ground itself for ${firm} m only, not for ${NEEDED}`);
  const content: Content = { ...rings, entry: { ...rings.entry, firm } };
  return writePack(groundPackOf(spot), [content], { looks: {}, ground: groundPrint(defs, spot.body, manifest.contentHash) });
}
