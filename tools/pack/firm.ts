/** The heights round a place in a pack of their own: what a page needs to stand there, and no picture of it. */
import type { DefLibrary } from '../../src/core/contracts/defs';
import { groundPackOf, groundPrint, type FirmSpot } from '../../src/core/packs';
import { groundContents, type GroundSources } from './ground';
import { contentHashOf } from './packer';
import { writePack, type BakedPack } from './writePack';

export const firmPrint = (defs: DefLibrary, { id, body, dir }: FirmSpot, tilesHash: string): string => contentHashOf(Buffer.from(JSON.stringify([id, dir, groundPrint(defs, body, tilesHash)])));

export async function bakeFirm(defs: DefLibrary, spot: FirmSpot, from: GroundSources): Promise<BakedPack> {
  const heights = (await groundContents(defs, spot.body, spot.dir, from)).filter((c) => c.entry.kind === 'rings');
  return writePack(groundPackOf(spot), heights, { looks: {}, ground: groundPrint(defs, spot.body, from.manifest.contentHash) });
}
