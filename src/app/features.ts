/**
 * Every render feature of the game, built through each package's public factory, plus the map view's overlay
 * (labs/shell/features.ts builds the same set for a page without the game).
 *
 * Registration order: opaque geometry first (terrain, the giants' decks and rings, vessels, launch site), then water, sky, atmosphere and
 * clouds, the effects, and the cockpit last; `RenderFeature.order` decides the order inside each hook (the
 * cockpit's glass, order 100, after the plumes and the plasma; the map overlay, order 100,
 * after everything).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Vec3 } from '@/core/math/vec3';
import type { RenderContext, RenderFeature } from '@/core/contracts/render';
import type { TileSourceSpec } from '@/core/contracts/terrain';
import type { TerrainAuthority } from '@/terrain';
import type { CockpitControls, MfdPainter, NavballRenderer } from '@/core/contracts/ui';
import type { GpuHandle } from '@/core/gpu/device';
import type { MemoryOwner } from '@/core/memory';
import type { createMapView, MapViewApi } from '@/map';
import {
  createAtmosphereFeature,
  createCockpitFeature,
  createGiantsFeature,
  createOceanFeature,
  createSiteFeature,
  createSkyFeature,
  createTerrainFeature,
  createVesselVisualFeature,
  createVfxFeature,
  type AtmosphereFeature,
  type CockpitFeature,
  type GiantsFeature,
  type OceanFeature,
  type SiteFeature,
  type SkyFeature,
  type TerrainFeature,
  type VesselVisualFeature,
  type VfxFeature,
} from '@/render/full';
import { startsBeforeFirstFrame } from './startStages';

/**
 * Largest face of the Milky Way cube kept on the GPU: the full baked 2048 (lead decision on request
 * sky-lighting-2; ARCHITECTURE 17 counts 0.15 GB of VRAM for the sky).
 */
export const MILKY_WAY_FACE_SIZE = 2048;

/**
 * The base under which the giants' maps are served (`<base>/render/<path>` of their descriptors):
 * the definitions' own '/defs', once the page server and the build serve the binary files of
 * data/defs/render. Until then a giant that becomes a frame body says that its map is not
 * there (an error per giant; the deck is not drawn without its map). No body of the home system's frames is a giant:
 * the feature loads nothing while none is a frame body.
 */
const GIANT_MAPS_URL = '/defs';

export interface GameFeatures {
  /** In registration order. */
  list: RenderFeature[];
  terrain: TerrainFeature;
  /** The cloud decks of the bodies without a surface and Saturn's rings (src/render/giants; `status()` per giant). */
  giants: GiantsFeature;
  vessels: VesselVisualFeature;
  site: SiteFeature;
  ocean: OceanFeature;
  sky: SkyFeature;
  atmosphere: AtmosphereFeature;
  vfx: VfxFeature;
  cockpit: CockpitFeature;
  /** The cockpit's display pages, driven by the `mfdCycle:*` actions. */
  cockpitControls: CockpitControls;
  /** The map view's controller (pointer, node editing); its overlay feature is in `list`. */
  map: MapViewApi;
  /** Package of every feature id (the budget table of ARCHITECTURE 17.1 is kept per package). */
  packageOf: Record<string, string>;
  /**
   * Ids of the features the title's picture is drawn with (startStages.ts: the packages terrain, ocean, sky,
   * atmosphere): on the menu path they start before the first frame, every other feature behind it.
   */
  titlePicture: ReadonlySet<string>;
}

export interface FeatureDeps {
  ctx: RenderContext;
  gpu: GpuHandle;
  defs: DefLibrary;
  /** The height authority shared with the simulation. */
  terrain: TerrainAuthority;
  /**
   * Where the terrain feature and its workers read tiles from: the description of the height authority's own
   * source (delivery.ts), so that what is drawn and what is collided with are the same bytes.
   */
  tileSource: TileSourceSpec;
  /**
   * THE PAGE'S READER HAS WHAT IT IS TO ANSWER FROM (delivery.ts `begin()`: the boot pack is with the reader; at
   * once on a page that takes none). The terrain feature reads nothing through the reader before: it and its
   * tile workers ask the reader directly, and what they ask before the pack is in crosses the network although
   * the pack holds it (`TerrainFeatureOptions.readerReady`: awaited in front of the start's first read; what
   * needs no data is made beside the wait). ONLY the terrain's start waits for it: every other start runs beside
   * the pack's download (the sky's and the cloud layer's files go through the page's bridge, which waits for
   * the pack itself).
   */
  readerReady: Promise<void>;
  /** What the page may hold; without it the terrain has its full size. */
  memory?: MemoryOwner;
  /** The navball texture the HUD renders and the cockpit instrument shows. */
  navball: NavballRenderer;
  mfdPainter: MfdPainter;
  /** Element over the canvas whose CSS pixels are the canvas's (the HUD container): the map's node panel. */
  uiRoot: HTMLElement;
  createMapView: typeof createMapView;
}

export function createGameFeatures(deps: FeatureDeps): GameFeatures {
  const { ctx, gpu, defs } = deps;
  // (The feature waits for the reader in front of its first read through it, and makes everything else of its
  // start beside that wait - its chunks, its pipelines, its pools and workers: terrain-render's b141ea8b.)
  const terrain = createTerrainFeature(ctx, () => deps.terrain, { tileSource: deps.tileSource, readerReady: deps.readerReady, ...(deps.memory ? { memory: deps.memory } : {}) });
  const giants = createGiantsFeature({ mapsUrl: GIANT_MAPS_URL });
  /** The ground as far as the page has it: what lies, settles or stands on it asks here. */
  const groundHeight = (bodyId: string, dir: Vec3): number | null => (deps.terrain.bodyLoaded(bodyId) ? deps.terrain.heightAt(bodyId, dir) : null);
  // The cockpit shows its interior through its own transparent glazing, also from outside: the vehicle must not
  // close the capsule's windows with its opaque outer panes.
  const vessels = createVesselVisualFeature({ exteriorGlass: false, groundHeight });
  // A pad is flattened to its elevation across its complex (PadDef.flatRadius): every structure stands on its
  // pad's plane, the factory's default ("Integration").
  const site = createSiteFeature();
  const ocean = createOceanFeature();
  const sky = createSkyFeature({ milkyWayFaceSize: MILKY_WAY_FACE_SIZE });
  const atmosphere = createAtmosphereFeature();
  const vfx = createVfxFeature(ctx, { groundHeight });
  const cockpit = createCockpitFeature(ctx, { navball: deps.navball, mfdPainter: deps.mfdPainter });
  const map = deps.createMapView(gpu, defs, { uiRoot: deps.uiRoot });

  const entries: [string, RenderFeature][] = [
    ['terrain', terrain],
    ['giants', giants],
    ['vehicle', vessels],
    ['vehicle', site],
    ['ocean', ocean],
    ['sky', sky],
    ['atmosphere', atmosphere],
    ['vfx', vfx],
    ['cockpit', cockpit.feature],
    ['map', map.feature],
  ];
  const packageOf: Record<string, string> = {};
  for (const [pkg, f] of entries) {
    if (packageOf[f.id] !== undefined) throw new Error(`Two render features share the id "${f.id}".`);
    packageOf[f.id] = pkg;
  }
  return {
    list: entries.map(([, f]) => f),
    terrain,
    giants,
    vessels,
    site,
    ocean,
    sky,
    atmosphere,
    vfx,
    cockpit: cockpit.feature,
    cockpitControls: cockpit.controls,
    map: map.view,
    packageOf,
    titlePicture: new Set(entries.filter(([pkg]) => startsBeforeFirstFrame(pkg)).map(([, f]) => f.id)),
  };
}
