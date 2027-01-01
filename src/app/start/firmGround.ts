/**
 * THE GROUND OF THE PLACE THE PLAYER IS GOING TO, as a small file from the page's own server (src/terrain/region.ts). With it
 * they stand, walk and lift off while the tiles are still on their way, or cannot be had at all.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Vec3 } from '@/core/math/vec3';
import { firmSpotNear, groundPackOf, GroundRings, PackError, readPack, type FirmSpot, type PackList } from '@/core/packs';
import type { RegionHeights } from '@/terrain/region';
import list from '../../../deploy/place-packs.json';

/** What did not come is asked for again after this long, ms. */
const AGAIN_MS = 3000;
/** A request that takes longer hangs, ms. */
const HANGS_MS = 60_000;
/** So near to a place its ground is worth having, m. */
const ABOUT = 400;

export interface FirmGround {
  /** Settles when the ground is here, or will not come. */
  ask(spot: FirmSpot | null): Promise<void>;
  /** The same for where somebody is: asked every frame. */
  under(body: string, dir: Vec3): void;
}

type Packs = Readonly<Record<string, Pick<PackList['packs'][string], 'hash'>>>;

export function createFirmGround(defs: DefLibrary, region: RegionHeights, load: (address: string, until: AbortSignal) => Promise<Response> = (address, signal) => fetch(address, { signal }), packs: Packs = list.packs): FirmGround {
  const asked = new Map<string, Promise<void>>();

  const read = async (id: string, hash: string): Promise<void> => {
    try {
      const answer = await load(`/pack/${hash}.pack`, AbortSignal.timeout(HANGS_MS));
      // (None there: this server has no packs. Any other refusal may pass.)
      if (answer.status === 404) return;
      if (!answer.ok) throw new Error(`the server answered ${answer.status}`);
      const pack = readPack(await answer.arrayBuffer());
      const rings = pack.one('rings');
      if (rings) region.standOn(new GroundRings(rings, pack.bytes(rings)));
    } catch (e) {
      // (A development server answers with its page whatever it is asked for.)
      if (!(e instanceof PackError)) setTimeout(() => asked.delete(id), AGAIN_MS);
    }
  };

  const ask = (spot: FirmSpot | null): Promise<void> => {
    const hash = spot === null ? undefined : packs[groundPackOf(spot)]?.hash;
    if (spot === null || hash === undefined) return Promise.resolve();
    const known = asked.get(spot.id);
    if (known) return known;
    const coming = read(spot.id, hash);
    asked.set(spot.id, coming);
    return coming;
  };

  let last: { body: string; dir: Vec3; spot: FirmSpot | null } | null = null;
  return {
    ask,
    under(body, dir) {
      // (The places are looked through again when somebody has gone some way: a millionth of the way round.)
      const moved = last === null || last.body !== body || Math.abs(last.dir.x - dir.x) + Math.abs(last.dir.y - dir.y) + Math.abs(last.dir.z - dir.z) > 1e-5;
      if (moved) last = { body, dir: { ...dir }, spot: firmSpotNear(defs, body, dir, ABOUT) };
      void ask(last!.spot);
    },
  };
}
