/**
 * THE ROWS OF THE PAGE'S TABLE (arrivals.ts): everything a page with a menu asks for behind its program, in the order it is
 * needed. The page's own rows, and those of a place a player is going to. The sizes are what crosses the link on a first
 * visit; a place's are those of the usual pad and craft.
 */
import { REGION_RADIUS } from '@/client/net';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { cockpitLayouts } from '@/render/cockpit';
import { DETAIL_SCALES } from '@/render/terrain';
import { VESSEL_DISC_RADIUS } from '@/sim/island/terrainPolicy';
import type { TerrainAuthority } from '@/terrain';
import type { Arrival } from './arrivals';
import type { Delivery } from './delivery';
import type { GameFeatures } from './features';
import type { HomeHeights } from './homeHeights';

export interface ArrivalSources {
  defs: DefLibrary;
  delivery: Delivery;
  /** The height authority and the home bodies' holds, as soon as they exist. */
  ground: Promise<{ terrain: TerrainAuthority; heights: HomeHeights }>;
  homeBodies: readonly string[];
  /** The terrain slots the rows hold, for the page's end. */
  slots: Set<string>;
  /** The render features (asked only by rows that need the scene). */
  features(): GameFeatures;
  sounds(): Promise<void>;
  reportError(message: string): void;
}

/** A pad a player is going to and the craft that stands there; null for what is not chosen yet. */
export interface Place {
  vehicleId: string | null;
  site: string | null;
  pad: string | null;
}

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What practice cannot fly without: the page is its own server, and its ground is the whole body's. */
export function wholeGround(s: ArrivalSources, moment: Arrival['moment']): Arrival {
  return { what: "the rest of the sites' body's heights", moment, bytes: 32e6, ask: () => s.ground.then((g) => g.heights.whole()) };
}

/** The `scales` coarsest scales of the materials a body's ground is drawn with. (The camera asks for them too, when it comes down to that ground first.) */
const materials = (s: ArrivalSources, bodyId: string, scales: number): Promise<void> =>
  s.features().terrain.requestMaterials(bodyId, scales).catch((e: unknown) => s.reportError(`terrain: the materials of ${bodyId}: ${words(e)}`));

export function pageRows(s: ArrivalSources): Arrival[] {
  const [sitesBody, ...others] = s.homeBodies;
  const rows: Arrival[] = [];
  if (sitesBody !== undefined) rows.push({ what: "the sites' body's coarse heights", moment: 'controllable', bytes: 3.2e6, ask: () => s.ground.then((g) => g.heights.hold(sitesBody)) });
  for (const layout of Object.keys(cockpitLayouts(s.defs))) {
    // (The feature reports a cabin that cannot be built.)
    rows.push({ what: `the cabin ${layout}`, moment: 'controllable', bytes: 1e5, needsScene: true, ask: () => s.features().cockpit.askCabin(layout) });
  }
  if (sitesBody !== undefined) {
    rows.push({
      what: "the near scale of the ground's materials",
      moment: 'better',
      bytes: 7e6,
      needsScene: true,
      ask: () => Promise.all([s.delivery.let('nearGround', true), materials(s, sitesBody, DETAIL_SCALES)]),
      may: (have) => void s.delivery.let('nearGround', have),
    });
  }
  rows.push({ what: 'the sounds', moment: 'better', bytes: 1.6e6, ask: () => s.sounds() });
  rows.push({ what: "every craft's reduced maps", moment: 'better', bytes: 8.2e6, needsScene: true, ask: () => s.features().vessels.askTextures() });
  if (sitesBody !== undefined) rows.push(wholeGround(s, 'better'));
  rows.push({ what: "the crafts' and pads' full maps", moment: 'better', bytes: 87e6, needsScene: true, ask: () => s.delivery.let('maps', true), may: (have) => void s.delivery.let('maps', have) });
  rows.push({ what: "the clouds' full cover", moment: 'better', bytes: 38.4e6, ask: () => s.delivery.let('clouds', true), may: (have) => void s.delivery.let('clouds', have) });
  for (const id of others) rows.push({ what: `the heights of ${id}`, moment: 'better', bytes: 67e6, ask: () => s.ground.then((g) => g.heights.hold(id)) });
  rows.push({ what: 'the Milky Way', moment: 'better', bytes: 134.5e6, ask: () => s.delivery.let('milkyWay', true), may: (have) => void s.delivery.let('milkyWay', have) });
  return rows;
}

export function placeRows(s: ArrivalSources, place: Place, moment: Arrival['moment'] = 'controllable'): Arrival[] {
  const rows: Arrival[] = [];
  const { vehicleId, site: siteId, pad } = place;
  const site = siteId !== null ? s.defs.sites[siteId] : undefined;
  if (site && siteId !== null && pad !== null) {
    rows.push({
      what: groundOf(siteId, pad),
      moment,
      bytes: 3e6,
      ask: () =>
        s.ground.then(async ({ terrain }) => {
          const at = padLocationOf(site, pad);
          const dir = latLonToDir((at.latDeg * Math.PI) / 180, (at.lonDeg * Math.PI) / 180);
          const [around, under] = [`app.pad:${siteId}/${pad}:around`, `app.pad:${siteId}/${pad}:under`];
          s.slots.add(around).add(under);
          await Promise.all([terrain.loadDisc(site.bodyId, dir, REGION_RADIUS, around, 'stable'), terrain.loadDisc(site.bodyId, dir, VESSEL_DISC_RADIUS, under)]).catch((e: unknown) =>
            s.reportError(`terrain: the ground of ${siteId}/${pad}: ${words(e)}`),
          );
        }),
    });
  }
  // (Their geometry is generated on the page; the full maps asked for with the reduced ones wait for their own row.)
  if (vehicleId !== null) rows.push({ what: `the craft ${vehicleId}`, moment, bytes: 4e6, needsScene: true, ask: () => s.features().vessels.askTextures(vehicleId) });
  if (siteId !== null && pad !== null) rows.push({ what: `the pad ${siteId}/${pad}`, moment, bytes: 2e6, needsScene: true, ask: () => s.features().site.askTextures(siteId, pad) });
  // (The near scale is the page's row: it shows a few steps from the ground, and comes first when the pilot has his craft.)
  if (site) rows.push({ what: `the coarse scales of ${site.bodyId}'s ground materials`, moment, bytes: 5.1e6, needsScene: true, ask: () => materials(s, site.bodyId, DETAIL_SCALES - 1) });
  return rows;
}

/** The row of the ground a pad stands on. */
export const groundOf = (siteId: string, pad: string): string => `the ground of ${siteId}/${pad}`;
