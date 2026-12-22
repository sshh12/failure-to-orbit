/**
 * Integration lab (core-support): every render package that exists in the tree, together, on the real baked
 * tiles, for the cross-feature checks no single package can run.
 *
 *   ?features=all | <list>      packages to load, of terrain, vehicle, cockpit, ocean, sky, atmosphere, vfx
 *                               (default all); a package that is not in the tree is simply absent
 *   &without=<list>             packages to leave out
 *   &planet=0                   no LabPlanet backdrop (it is added when the terrain feature is not loaded)
 *   &sim=real&scenario=<id>     the real Sim of src/sim when it exists (default: FakeSim, ?scene=<FakeScene>)
 *   &vehicle=<id>&stage=<n>     FakeSim: the real parts of this vehicle after n fired stages (default: the first
 *                               presentable vehicle, staged as the scene needs; stage=none = the FakeSim's placeholder parts)
 *   &at=lat,lon                 FakeSim: put a surface scene here instead of at its own place (pad, ascent: the
 *                               site; lunarSurface: the scenario's landing target; chutes: the first recovery zone)
 *   &hover=<m>                  FakeSim, lunarSurface: the lander's feet this high above the ground (default 0)
 *   &legs=0                     FakeSim, lunarSurface: legs stowed (default: deployed, the lander stands on its pads)
 *   &start=<m>                  FakeSim, ascent and chutes: altitude of the vessel at the start (default 9,000 / 2,500)
 *   &roll=<deg>                 turn the active vessel about its long axis as the renderer sees it (the FakeSim
 *                               flies dorsal side up; 180 = windows towards the body below)
 * The surface scenes stand on the REAL terrain: the stack on the launch mount (lowest point at the pad's clamp
 * height), the lander on its feet, the radar altitude measured from the baked ground or the sea.
 *   &throttle=<0..1>            FakeSim: throttle held from the start (engines of the fired stages burn)
 *   &sun=az,el&sunsite=body,lat,lon   pin the sun at azimuth / elevation (deg) as seen from a body-fixed point
 *                               (default for the FakeSim's lunarSurface scene: 110, 12 over the landing target)
 *   &noshadow=<list>            packages whose features do not cast sun shadows (A/B for the shadow checks)
 *   &probe=casters              log the cascades handed to drawShadow (render-core lab probe)
 *   &map=1                      the map view, active while the camera kind is 'map' (window.__integration.mapCamera)
 *   &flighthud=1                the flight HUD over the canvas (its panels are the map's obstacles)
 *   &withart=1                  only the presentable vehicles (src/core/access/presentable.ts) and their scenarios
 *   &novisual=<part>[,<part>]   those part definitions without their visual, in memory: their vehicles are not
 *                               presentable in this page (the vessel feature does not draw them: status())
 *   &ballast=1                  add a ballast pass at the end of the frame (feature lab-ballast, off until
 *                               setBallast): perf runs keep the GPU as busy as the full game's frame
 * plus every camera / renderer parameter of createLabApp (body=, lat=, lon=, alt=, heading=, pitch=,
 * orbit=, vessel=, fov=, ev=, perf=features, scale=, governor=off, deterministic=1, paused=1).
 *
 * Specs drive the page through window.__lab (the LabApp) and window.__integration (this file's handle).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { homeBodyId } from '@/core/defs/home';
import { padOf } from '@/core/defs/sites';
import { RENDER_FORMATS, type RenderContext, type RenderFeature } from '@/core/contracts/render';
import type { LocalSession } from '@/core/contracts/session';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { PointerState } from '@/core/contracts/controls';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import { FakeSession } from '@/core/fakes/fakeSession';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { cabinOf, type CabinRef } from '@/core/access/snapshotAccess';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { DEG, mat4, quat, v3, type Quat, type Vec3 } from '@/core/math';
import { findCockpitSeat } from '@/camera';
import { coreOf, type SceneBindings, type TemporalFeature, type Tracked } from '@/render/core';
import { installTestApi } from '@/core/testing/testApi';
import { createLabApp, createLabPlanetFeature, lookRotation, type LabApp } from '@/render/core/lab';
import { createFetchTileSource, createTerrainProvider } from '@/terrain';
import { createHud, createMfdPainter, createNavballRenderer } from '@/ui';
import { createMapView, type MapViewApi } from '@/map';
import { createProbes } from '../render-core/probes';
import { createEndBallast } from './ballast';
import { sunAtSite, withSnapshotMap, withSunOverride, type Site, type SunOverride } from '../render-core/world';
import { withSyntheticPads } from './syntheticPads';
import { firstPresentableVehicleId, presentableLibrary, presentableVehicleIds } from '@/core/access/presentable';
import { availablePackages, buildFeatures, FEATURE_PACKAGES, importPackages, importRealSession, realSessionAvailable, realVesselParts, type FeaturePackage } from './features';

export interface IntegrationLab {
  app: LabApp;
  /** Packages whose entry point exists in the tree / that are registered in this page. */
  available: FeaturePackage[];
  loaded: FeaturePackage[];
  /** Factories that were missing or threw, features that were switched off: one line each. */
  problems: string[];
  /** Features switched off because they reported errors while starting up, with those errors. */
  quarantined: { pkg: FeaturePackage; featureId: string; errors: string[] }[];
  /** What each factory returned, keyed `<package>.<export>` (debug handles of the features). */
  handles: Record<string, unknown>;
  /** The synthetic multi-pad site of `&pads=<n>` (its site, body and pad ids), or null. */
  syntheticPads: { siteId: string; bodyId: string; padIds: string[] } | null;
  /** The vehicles of this page's library, and those of them that can be shown (src/core/access/presentable.ts). */
  vehicleIds: { all: string[]; presentable: string[] };
  /** Package of each registered wave-2 feature id. */
  packageOf: Record<string, FeaturePackage>;
  /** Iterations of the ballast pass per pixel (?ballast=1; 0 = off). Its GPU time is pass 'lab-ballast.overlay'. */
  setBallast(iterations: number): void;
  /** 'real' when the Sim of src/sim drives the page. */
  simKind: 'fake' | 'real';
  /**
   * The map view (&map=1), mounted as the app shell mounts it: active while the camera
   * kind is 'map', updated every frame with the snapshot, the camera and the canvas size in CSS px; with the
   * flight HUD (&flighthud=1) its panels are the map's obstacles. Null without &map=1.
   */
  map: MapViewApi | null;
  /** Boxes (CSS px) of the flight HUD's panels and navball handed to the map as obstacles ([] without the HUD). */
  hudRects(): { x: number; y: number; width: number; height: number }[];
  /**
   * Map camera: distance m from the centre of odyId (null = the active vessel's body) along the direction
   * yaw / pitch (deg, ROOT axes), looking at it, 50 deg field of view, camera kind 'map'.
   */
  mapCamera(bodyId: string | null, yawDeg: number, pitchDeg: number, distance: number): void;
  terrain: TerrainProvider;
  /** Camera on a body: height above the REFERENCE radius (sea level on an ocean body), heading clockwise from north. */
  surface(bodyId: string, latDeg: number, lonDeg: number, alt: number, headingDeg: number, pitchDeg: number): void;
  /** The same with the height measured above the terrain (final data: resolves once the tiles are in). */
  aboveGround(bodyId: string, latDeg: number, lonDeg: number, height: number, headingDeg: number, pitchDeg: number): Promise<number>;
  /** Terrain height above the reference radius at a point, m (final data). */
  groundHeight(bodyId: string, latDeg: number, lonDeg: number): Promise<number>;
  /**
   * Keep the camera `distance` metres from a body's centre at `phaseDeg` from the body -> sun direction
   * (0 = full disc, 90 = terminator in the middle, 180 = new), looking at the centre.
   */
  viewBodyAtPhase(bodyId: string, phaseDeg: number, distance: number, towardsDeg?: number): void;
  /** Stand at a body-fixed point (height above the reference radius) and keep looking at the active vessel. */
  watchVesselFrom(site: Site): void;
  /** Stand at a body-fixed point and look at another one (both heights above the reference radius). */
  lookFromTo(from: Site, to: Site): void;
  /** Pin the sun at azimuth / elevation (deg) as seen from a body-fixed point, or release it with null. */
  setSun(site: Site | null, azDeg?: number, elDeg?: number): void;
  /** Pin the sun in a direction that is fixed in the active vessel's frame (VES axes), e.g. through a window. */
  setSunInVesselFrame(dirVes: Vec3): void;
  /**
   * Replace the origin of the fake session's ROOT positions by the centre of a body, as a change of the
   * sphere of influence does (a new frame epoch with its rebase: FakeSession.setRenderRoot). False with the
   * real simulation, whose origin is its own to replace.
   */
  setRenderRoot(bodyId: string): boolean;
  /**
   * From the next snapshot on the vessel is no longer stated, as a vessel that expired: the vessel feature
   * draws it on as a ghost. False when no other vessel than the active one has that id.
   */
  dropVessel(vesselId: string): boolean;
  /** From the next snapshot on every open parachute of the active vessel is cut away; returns how many were open. */
  cutParachutes(): number;
  /** An explosion event in the next snapshot, at a point of the active vessel's frame (VES axes, m). */
  burst(posVes: Vec3): boolean;
  /**
   * A/B switch for the near cloud shadow (the optical-depth map around the camera): off = every reader of
   * the frame's near placement (deferred lighting, forward-lit shaders) sees no near map; the far term stays.
   */
  setNearCloudShadow(on: boolean): void;
  /**
   * Stay `distance` metres from the active vessel, off to the side of the sun line (along the axis the
   * view turns about, so the vessel never enters the frame and never covers the sun), and look at a
   * direction `offsetDeg` away from the sun (0 = straight at it), turning about the vessel's orbit normal.
   */
  lookNearSun(offsetDeg: number, distance?: number): void;
  /**
   * Render-target pixel of a body-fixed point (height above the reference radius) in the last frame, its
   * distance from the eye and its depth along the view axis (m); null when behind the camera.
   */
  project(bodyId: string, latDeg: number, lonDeg: number, alt: number): { x: number; y: number; distance: number; viewZ: number } | null;
  /** The same for the active vessel. */
  projectVessel(): { x: number; y: number; distance: number; viewZ: number } | null;
  /**
   * Show a G-buffer target instead of the lit scene (a fullscreen pass of the lab at the end of
   * drawTransparent writes it to the HDR target unexposed): 'albedo' = linear rgb, 'material' = roughness,
   * material id, parameter. null = the normal image. Read it back with renderer.readHdrPixels('hdr').
   */
  showGBuffer(which: 'albedo' | 'material' | null): void;
  /** Cascades handed to drawShadow since the last clear (?probe=casters). */
  cascadeLog(): { frame: number; index: number; everyFrame: boolean; fit: string; anchor: string; texelSize: number }[];
  clearCascadeLog(): void;
  /**
   * Stand on the line from the active vessel to a body-fixed point, `distance` metres from the vessel, and
   * look at the vessel: two calls with different distances are two views along ONE line of sight.
   */
  watchVesselAlong(site: Site, distance: number): void;
  /** Ride `below` metres under the active vessel (towards its body) and keep looking at a body-fixed point. */
  watchSiteFromVessel(site: Site, below?: number): void;
  /**
   * Sit in the seat the vehicle definition names for the cockpit camera (interior view), looking `yawDeg`
   * to the right and `pitchDeg` up from the seat's own look direction. False when the active vessel has no
   * such part or seat (placeholder parts, a stage without the capsule).
   */
  sitInCockpit(yawDeg?: number, pitchDeg?: number): boolean;
  /**
   * Sit in the cockpit seat and aim at the cabin window through which the body below shows most: the window
   * whose line of sight from the seat dips furthest below the local horizon. Returns that window's id and
   * the dip in degrees, or null without a cockpit model (no cockpit package, placeholder parts). With
   * `lean` (0..0.95) the eye leaves the seat by that part of the way to the window's centre, still
   * aimed at it: a crew member leaning to the window, which then fills the frame.
   */
  sitAtWindowBelow(lean?: number): { window: string; dipDeg: number } | null;
  /**
   * An outside camera (kind 'external') on the line from the seat through the centre of a cabin window,
   * `distance` metres outside the window and looking in along that line. The window with the given id, or
   * the one `sitAtWindowBelow` picks, or (for a lab without the cockpit package, which has no window list)
   * a centre in the part frame. Returns the window's id and centre, or null without a seat or a window.
   */
  lookInThroughWindow(distance?: number, window?: string | Vec3): { window: string; centre: Vec3 } | null;
  /** Eye points of the seats of the cockpit camera's command part: id and position in the part frame, m. */
  cockpitSeats(): { id: string; pos: Vec3 }[];
  /**
   * The cabin the viewer looks out of in a vessel, as its craft state it: `cabinOf` of
   * src/core/access/snapshotAccess.ts (the craft, its command part in the part list, the layout id, the craft's
   * camera seat), for a spec that places a camera or the sun in the page. Null for a vessel without a cabin.
   */
  cabinOf(vessel: VesselSnapshot): CabinRef | null;
  /** The seat view aimed at a point of the cabin (part frame, m). False without a cockpit seat. */
  sitInCockpitAimedAt(pointPart: Vec3): boolean;
  /**
   * A free camera inside the cabin (kind 'interior'): the eye at `eyePart`, looking at `lookPart` (both in
   * the command part's frame, m; the point looked at may lie far outside the cabin), the head up along the
   * seat's own up ('seat', the default) or along the capsule's nose ('nose', the part's +Y: the horizon is
   * level when the capsule stands upright), with a vertical field of view of `fovDeg` (default: unchanged).
   * The head off the head rest: at a window's pane, looking out along its well. False without a cockpit seat.
   */
  cabinView(eyePart: Vec3, lookPart: Vec3, up?: 'seat' | 'nose', fovDeg?: number): boolean;
  /**
   * Pin the sun so that it shines through a cabin window onto a point of the cabin (part frame, m): of all
   * windows the one through which the sun then stands highest above the local horizon. Returns that window
   * and the sun's elevation, or null without a cockpit model.
   */
  sunThroughWindowOnto(pointPart: Vec3): { window: string; elevationDeg: number } | null;
  /** Stand `distance` metres from the active vessel on its sunlit side (`offDeg` off the sun line) and look at it. */
  watchVesselFromSunSide(distance: number, offDeg?: number): void;
  /**
   * Switch the features of a package off or on in the running page (their hooks are skipped; what they
   * published keeps its last content, so use it for packages that only draw: vfx, vehicle, cockpit).
   */
  setEnabled(pkg: FeaturePackage, on: boolean): void;
  /**
   * Orbit a point of the active vessel: `along` metres from its origin along its +Y axis (negative = towards
   * the engines; the origin of a stack is its command part, at the top), from `distance` metres, yaw from
   * north and pitch above the horizon in degrees, the local vertical up. Frames a stack with its plume.
   */
  orbitVesselPoint(yawDeg: number, pitchDeg: number, distance: number, along?: number): void;
  /** Lowest and highest point of the active vessel along its +Y axis, m from its origin (part bounds). */
  vesselExtent(): { yMin: number; yMax: number } | null;
  /** Stop following (the camera keeps its last placement). */
  release(): void;
}

/**
 * Lowest and highest point of a stack of upright parts along +Y, m from the vessel origin (stowed legs end at
 * their hinge; deployed ones at the part's lowest point). `legsDeployed` overrides the legs' own state.
 */
function stackExtent(defs: DefLibrary, parts: readonly PartSnapshot[], legsDeployed?: boolean): { yMin: number; yMax: number } | null {
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const p of parts) {
    const def = defs.parts[p.def];
    if (!def) continue;
    const legs = p.modules.find((m) => m.type === 'legs');
    const deployed = legsDeployed ?? (legs?.type === 'legs' && legs.deploy >= 0.5);
    const low = legs && legs.type === 'legs' && !deployed ? 0 : def.bounds.yMin;
    yMin = Math.min(yMin, p.localPos.y + low);
    yMax = Math.max(yMax, p.localPos.y + def.bounds.yMax);
  }
  return Number.isFinite(yMin) ? { yMin, yMax } : null;
}

/**
 * Where a FakeSim surface scene stands on the real terrain: its place, the height of the ground (or the sea)
 * there, and how the vessel sits on it. Null for the orbit scenes; without real parts only the place.
 */
async function surfacePlace(
  defs: DefLibrary,
  terrain: TerrainProvider,
  scene: FakeScene,
  parts: readonly PartSnapshot[] | null,
  legsDeployed: boolean,
): Promise<{ location: { latDeg: number; lonDeg: number }; ground?: { height: number; originHeight: number; clearance: number } } | null> {
  const site = Object.values(defs.sites)[0];
  const landing = Object.values(defs.scenarios).find((s) => s.suggestedLanding)?.suggestedLanding;
  const zone = site?.recoveryZones[0];
  // (BY ROLE: a place without a site of its own is on the home body, the body of the launch sites; not the root of the body tree.)
  const home = homeBodyId(defs);
  const places: Partial<Record<FakeScene, { bodyId: string; latDeg: number; lonDeg: number; clearance: number } | undefined>> = {
    pad: site && { bodyId: site.bodyId, latDeg: site.location.latDeg, lonDeg: site.location.lonDeg, clearance: padOf(site).mountHeight },
    ascent: site && { bodyId: site.bodyId, latDeg: site.location.latDeg, lonDeg: site.location.lonDeg, clearance: 0 },
    lunarSurface: landing ? { bodyId: landing.bodyId, latDeg: landing.latDeg, lonDeg: landing.lonDeg, clearance: Math.max(0, Number(query.get('hover') ?? 0)) } : undefined,
    chutes: zone && { bodyId: site?.bodyId ?? home, latDeg: zone.latDeg, lonDeg: zone.lonDeg, clearance: 0 },
  };
  const place = places[scene];
  if (!place) return null;
  const at = query.get('at')?.split(',').map(Number);
  const location = at && at.length === 2 && at.every(Number.isFinite) ? { latDeg: at[0]!, lonDeg: at[1]! } : { latDeg: place.latDeg, lonDeg: place.lonDeg };
  const extent = parts ? stackExtent(defs, parts, legsDeployed) : null;
  if (!extent) return { location };
  const dir = latLonToDir(location.latDeg * DEG, location.lonDeg * DEG);
  await terrain.ensureLoaded(place.bodyId, dir, 50, 'integration-lab');
  const sea = defs.bodies[place.bodyId]?.ocean?.seaLevel;
  const height = Math.max(terrain.heightAt(place.bodyId, dir), sea ?? -Infinity);
  return { location, ground: { height, originHeight: -extent.yMin, clearance: place.clearance } };
}

/** Stages of the vehicle already fired in each FakeSim scene (the stack that flies that part of the mission). */
/** Azimuth and elevation (deg) of the sun over the landing target in the `lunarSurface` scene when none is pinned. */
const LUNAR_SURFACE_SUN: readonly [number, number] = [110, 12];
const SCENE_STAGES: Record<FakeScene, number> = { pad: 0, ascent: 1, lowOrbit: 4, translunar: 5, lunarOrbit: 5, lunarSurface: 6, reentry: 8, chutes: 10 };

declare global {
  interface Window {
    __integration?: IntegrationLab;
  }
}

const query = new URLSearchParams(location.search);

function wantedPackages(): FeaturePackage[] {
  const list = (v: string | null): FeaturePackage[] => (v ?? '').split(',').filter((x): x is FeaturePackage => (FEATURE_PACKAGES as readonly string[]).includes(x));
  const f = query.get('features');
  const base = !f || f === 'all' ? [...FEATURE_PACKAGES] : f === 'none' ? [] : list(f);
  const without = new Set(list(query.get('without')));
  return base.filter((p) => !without.has(p));
}

const HOOKS = ['prepare', 'compute', 'drawShadow', 'drawGBuffer', 'drawWater', 'drawBackground', 'compositeAtmosphere', 'preTransparent', 'drawTransparent', 'drawOverlay'] as const;

/**
 * The same feature behind a switch: it has exactly the hooks of `inner` (the core decides from their
 * presence which passes exist), forwards them while enabled, and switches itself off, telling `onThrow`,
 * when one of them throws.
 */
function guardFeature(inner: RenderFeature, onThrow: (message: string) => void, castShadows = true): { feature: RenderFeature; disable(): void; setEnabled(on: boolean): void } {
  let enabled = true;
  let broken = false;
  const feature: Record<string, unknown> = {
    id: inner.id,
    init: (c: RenderContext) => inner.init(c),
    isIdle: () => !enabled || (inner.isIdle?.() ?? true),
    dispose: () => inner.dispose?.(),
  };
  if (inner.order !== undefined) feature['order'] = inner.order;
  if (inner.requires !== undefined) feature['requires'] = inner.requires;
  if (inner.quality !== undefined) feature['quality'] = inner.quality;
  // What the core calls beside the hooks: a feature with accumulation of its
  // own is restarted at a frame-exact capture through `resetTemporal`, and the core asks the object it was
  // given, which is this wrapper. Without this line no feature of any package was restarted on this page.
  // (A member the contract gains later has to be added here too: the wrapper copies named members.)
  const reset = (inner as RenderFeature & TemporalFeature).resetTemporal;
  if (typeof reset === 'function') {
    feature['resetTemporal'] = (): void => {
      if (!enabled) return;
      try {
        reset.call(inner);
      } catch (e) {
        enabled = false;
        broken = true;
        onThrow(`resetTemporal threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
  }
  for (const hook of HOOKS) {
    const fn = inner[hook] as ((...args: unknown[]) => void) | undefined;
    if (typeof fn !== 'function' || (hook === 'drawShadow' && !castShadows)) continue;
    feature[hook] = (...args: unknown[]): void => {
      if (!enabled) return;
      try {
        fn.apply(inner, args);
      } catch (e) {
        enabled = false;
        broken = true;
        onThrow(`${hook} threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
  }
  return {
    feature: feature as unknown as RenderFeature,
    disable() {
      enabled = false;
      broken = true;
    },
    setEnabled(on) {
      enabled = on && !broken;
    },
  };
}

/** Fullscreen pass (order last in drawTransparent) that writes a G-buffer target to the HDR target when asked. */
function createGBufferView(): { feature: RenderFeature; which: 'albedo' | 'material' | null } {
  let ctx: RenderContext;
  let bindings: SceneBindings;
  let layout: GPUBindGroupLayout;
  let group: GPUBindGroup | null = null;
  let version = -1;
  const pipelines: Partial<Record<'albedo' | 'material', Tracked<GPURenderPipeline>>> = {};
  const view: { feature: RenderFeature; which: 'albedo' | 'material' | null } = {
    which: null,
    feature: {
      id: 'lab-gbuffer-view',
      order: 1e6,
      init(c) {
        ctx = c;
        const core = coreOf(c);
        bindings = core.createSceneBindings(1, 0, ['gbuffer']);
        layout = c.device.createBindGroupLayout({ entries: bindings.layoutEntries });
        const make = (label: string, value: string): Tracked<GPURenderPipeline> =>
          core.fullscreenPipeline({
            label: `lab-gbuffer-view.${label}`,
            layouts: [layout],
            fragment: `${bindings.wgsl}
              @fragment fn fs(in: FullscreenOut) -> @location(0) vec4f { let px = vec2i(in.position.xy); return vec4f(${value}, 1.0); }`,
            targets: [{ format: RENDER_FORMATS.hdr }],
            depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'always' },
          });
        pipelines.albedo = make('albedo', 'textureLoad(gbufferAlbedoTex, px, 0).rgb');
        pipelines.material = make('material', 'vec3f(textureLoad(gbufferMaterialTex, px, 0).r, textureLoad(gbufferMaterialTex, px, 0).b * 255.0, textureLoad(gbufferMaterialTex, px, 0).a)');
      },
      drawTransparent(_frame, pass) {
        if (!view.which) return;
        if (!group || bindings.version() !== version) {
          version = bindings.version();
          group = ctx.device.createBindGroup({ layout, entries: bindings.entries() });
        }
        pass.setPipeline(pipelines[view.which]!.get());
        pass.setBindGroup(1, group);
        pass.draw(3);
      },
    },
  };
  return view;
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const info = document.getElementById('info') as HTMLDivElement;
  const problems: string[] = [];

  // &pads=<n>: the first site with n pads, in memory (syntheticPads.ts): the per-pad paths of the site feature
  // and of the terrain in a picture. No definition file changes.
  // &withart=1: only the presentable vehicles (every part has a visual definition: src/core/access/presentable.ts)
  // and the scenarios that fly them. Off by default: the page has the whole library, and the vehicle feature
  // neither builds nor reports the vehicles it cannot show.
  // &novisual=<part>[,<part>]: those part definitions without their visual, in memory (no definition file
  // changes): the vehicles that hold one are not presentable in this page, whatever the library has models for
  // (tests/browser/integration/presentable.spec.ts).
  const loadedLibrary = await loadDefs(fetchDefSource());
  const noVisual = (query.get('novisual') ?? '').split(',').filter((id) => id !== '');
  for (const id of noVisual) if (!loadedLibrary.parts[id]) throw new Error(`&novisual=: the library has no part "${id}"`);
  const fullLibrary: DefLibrary = noVisual.length === 0 ? loadedLibrary : { ...loadedLibrary, parts: { ...loadedLibrary.parts, ...Object.fromEntries(noVisual.map((id) => [id, { ...loadedLibrary.parts[id]!, visual: null }])) } };
  const library: DefLibrary = query.get('withart') === '1' ? presentableLibrary(fullLibrary) : fullLibrary;
  let syntheticPads: Awaited<ReturnType<typeof withSyntheticPads>> | null = null;
  if (query.has('pads')) {
    // The natural ground under the new pads, from a height authority of the library as it is.
    const natural = await createTerrainProvider(library, createFetchTileSource('/tiles'));
    const bodyId = Object.values(library.sites)[0]?.bodyId ?? homeBodyId(library);
    syntheticPads = await withSyntheticPads(library, Number(query.get('pads')), async (latDeg, lonDeg) => {
      const dir = latLonToDir(latDeg * DEG, lonDeg * DEG);
      await natural.ensureLoaded(bodyId, dir, 400, 'lab:pads');
      return natural.heightAt(bodyId, dir);
    });
  }
  const defs: DefLibrary = syntheticPads ? syntheticPads.defs : library;
  const terrain = await createTerrainProvider(defs, createFetchTileSource('/tiles'));
  const wanted = wantedPackages();
  const imported = await importPackages(wanted);
  problems.push(...imported.problems);

  // Simulation: the real one when asked for and present, else the FakeSim; the sun can be pinned on either.
  let sunOverride: SunOverride | null = null;
  const sunArg = query.get('sun');
  if (sunArg) {
    const [az, el] = sunArg.split(',').map(Number);
    const [body, lat, lon] = (query.get('sunsite') ?? '').split(',');
    const first = Object.values(defs.sites)[0];
    const site: Site = body ? { bodyId: body, latDeg: Number(lat), lonDeg: Number(lon), alt: 0 } : { bodyId: first?.bodyId ?? homeBodyId(defs), latDeg: first?.location.latDeg ?? 0, lonDeg: first?.location.lonDeg ?? 0, alt: 0 };
    sunOverride = sunAtSite(site, az ?? 120, el ?? 40);
  } else if (query.get('sim') !== 'real' && query.get('scene') === 'lunarSurface') {
    // The landing site lies in the dark at the FakeSim's epoch: the scene was a night picture at a night
    // exposure, judged as a grey day. By default the sun stands as on an Apollo morning,
    // 12 degrees up in the east-south-east of the landing target; `&sun=...` and setSun() still decide.
    const landing = Object.values(defs.scenarios).find((x) => x.suggestedLanding)?.suggestedLanding;
    if (landing) sunOverride = sunAtSite({ bodyId: landing.bodyId, latDeg: landing.latDeg, lonDeg: landing.lonDeg, alt: 0 }, LUNAR_SURFACE_SUN[0], LUNAR_SURFACE_SUN[1]);
  }
  let simKind: 'fake' | 'real' = 'fake';
  let inner: LocalSession;
  let fakeSession: FakeSession | null = null;
  const createRealSession = query.get('sim') === 'real' ? await importRealSession() : null;
  if (query.get('sim') === 'real' && !createRealSession) problems.push(`sim: the real session was asked for but ${realSessionAvailable() ? 'src/session/index.ts does not export createSession' : 'src/session/index.ts is not in the tree'}; using the fake session`);
  if (createRealSession) {
    inner = createRealSession(defs, query.get('scenario') ?? Object.keys(defs.scenarios)[0] ?? '', { terrain });
    simKind = 'real';
  } else {
    const scene = (query.get('scene') as FakeScene | null) ?? 'lowOrbit';
    const stage = query.get('stage');
    // (No &vehicle=: the first vehicle of the library that can be shown, request fleet-data-3.)
    const vehicleId = query.get('vehicle') ?? firstPresentableVehicleId(defs) ?? '';
    const real = stage === 'none' ? null : await realVesselParts(defs, vehicleId, stage !== null ? Number(stage) : SCENE_STAGES[scene], problems);
    // A landed lander stands on its legs; &legs=0 keeps them stowed.
    const legsDeployed = scene === 'lunarSurface' && query.get('legs') !== '0';
    const place = await surfacePlace(defs, terrain, scene, real?.parts ?? null, legsDeployed);
    inner = createFakeSim(defs, {
      scene,
      legsDeployed,
      // The vessel is called what the real simulation calls it: its vehicle's name.
      ...(defs.vehicles[vehicleId] ? { vesselName: defs.vehicles[vehicleId]!.name } : {}),
      // The vessel carries the vehicle's id with its parts: the cockpit finds its layout and the vessel
      // visuals their engine children through it.
      ...(real ? { parts: real.parts, stageLabels: real.stageLabels, vehicleId } : {}),
      ...(place ?? {}),
      ...(query.has('start') && Number.isFinite(Number(query.get('start'))) ? { altitude: Number(query.get('start')) } : {}),
      // &origin=focus: ROOT positions about the centre of the vessel's SOI body, as a session states them;
      // &origin=root: about the fake's home body (v1's origin). The picture is the same (tests/browser/integration/origin.spec.ts).
      ...(query.get('origin') === 'focus' ? { renderRoot: 'focusBody' as const } : query.get('origin') === 'root' ? { renderRoot: 'rootBody' as const } : {}),
    });
    fakeSession = inner instanceof FakeSession ? inner : null;
    const throttle = Number(query.get('throttle') ?? 0);
    if (throttle > 0) inner.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: Math.min(1, throttle) });
  }
  // &roll: the vessel turned about its own +Y in every snapshot (attitude as drawn; the FakeSim's own
  // readouts keep describing the unrolled vessel).
  const rollDeg = Number(query.get('roll') ?? 0);
  if (Number.isFinite(rollDeg) && rollDeg !== 0) {
    const turn = quat.fromAxisAngle(v3.unitY(), rollDeg * DEG);
    const unrolled = inner;
    inner = withSnapshotMap(unrolled, (s) => ({ ...s, vessels: s.vessels.map((v) => (v.id === s.activeVesselId ? { ...v, q: quat.mul(v.q, turn) } : v)) }));
  }
  // Staged by a spec (window.__integration.dropVessel / cutParachutes / burst): what a session states when a
  // vessel expires, the parachutes are cut away or a part bursts, laid over every snapshot from then on.
  const staged: { dropped: Set<string>; cut: boolean; burst: { posVes: Vec3; ut: number | null } | null } = { dropped: new Set(), cut: false, burst: null };
  // &twin=<m>: a second vessel, a copy of the active one that many metres along its +X with the same velocity
  // (its own vessel and craft ids), for what needs another vessel in the picture: one that can leave the snapshot.
  const twinOffset = query.has('twin') && Number.isFinite(Number(query.get('twin'))) ? Number(query.get('twin')) : null;
  const unstaged = inner;
  inner = withSnapshotMap(unstaged, (s) => {
    if (twinOffset === null && staged.dropped.size === 0 && !staged.cut && !staged.burst) return s;
    let vessels = s.vessels;
    const original = twinOffset === null ? undefined : s.vessels.find((v) => v.id === s.activeVesselId);
    if (original) {
      const craftId = (id: string): string => `twin-of-${id}`;
      vessels = [
        ...vessels,
        {
          ...original,
          id: `twin-of-${original.id}`,
          name: `${original.name} (twin)`,
          rRoot: v3.add(original.rRoot, quat.rotate(original.q, { x: twinOffset!, y: 0, z: 0 })),
          ...(original.crafts ? { crafts: original.crafts.map((c) => ({ ...c, id: craftId(c.id), parent: null })) } : {}),
          parts: original.parts.map((p) => (p.craftId !== undefined ? { ...p, craftId: craftId(p.craftId) } : p)),
        },
      ];
    }
    if (staged.dropped.size > 0) vessels = vessels.filter((v) => !staged.dropped.has(v.id));
    if (staged.cut) {
      vessels = vessels.map((v) =>
        v.id !== s.activeVesselId
          ? v
          : { ...v, parts: v.parts.map((p) => ({ ...p, modules: p.modules.map((m) => (m.type === 'parachute' && (m.state === 'full' || m.state === 'reefed') ? { ...m, state: 'cut' as const } : m)) })) },
      );
    }
    let events = s.events;
    const active = s.vessels.find((v) => v.id === s.activeVesselId);
    if (staged.burst && active) {
      // The event belongs to the instant it was staged at: every snapshot of that instant states it, none after.
      staged.burst.ut ??= s.ut;
      if (staged.burst.ut === s.ut) events = [...events, { type: 'explosion', ut: s.ut, vesselId: active.id, posRoot: v3.add(active.rRoot, quat.rotate(active.q, staged.burst.posVes)), energy: 2e8 }];
      else staged.burst = null;
    }
    return { ...s, vessels, events };
  });
  const sim = withSunOverride(inner, () => sunOverride);

  // (&norebase=core: the origin test's switch, tests/browser/integration/origin.spec.ts part 3.)
  const app = await createLabApp({ canvas, name: 'integration', defs, sim, features: [], autoReady: false, renderer: { debugNoFrameRebase: (query.get('norebase') ?? '').split(',').includes('core') } });
  const ctx = app.renderer.context;

  // The navball texture the cockpit instrument shows (the HUD renders it in the app).
  // (No perf recorder: it is encoded outside the frame graph here; its budget line is proven by hud.perf.spec.)
  const navball = createNavballRenderer(app.gpu);
  ctx.resources.publish('ui.navball', navball.view);

  const built = buildFeatures(imported.modules, { defs, sim, ctx, gpu: app.gpu, terrain, navball, mfdPainter: createMfdPainter(), query });
  problems.push(...built.problems);
  // Ballast for perf runs: with only some features present the GPU has too little to do and clocks down,
  // which inflates every pass time. Encoded last in the frame (ballast.ts).
  const firstSite = Object.values(defs.sites)[0];
  const endBallast = query.get('ballast') === '1' ? createEndBallast() : null;
  if (endBallast) await app.renderer.addFeature(endBallast.feature);
  // The render-core lab's probe that logs the cascades handed to drawShadow.
  const probes = (query.get('probe') ?? '').split(',').includes('casters')
    ? createProbes(new URLSearchParams('probe=casters'), { bodyId: firstSite?.bodyId ?? homeBodyId(defs), latDeg: firstSite?.location.latDeg ?? 0, lonDeg: firstSite?.location.lonDeg ?? 0, alt: 0 }, defs, app.snapshot())
    : null;
  if (probes) {
    probes.attach(app);
    for (const f of probes.features) await app.renderer.addFeature(f);
  }

  // Register the features one at a time and watch the error list while each one initialises, compiles its
  // shaders and renders its first frames. A feature that reports an error (or throws in a hook) is switched
  // off and its errors move to `problems`: a package that is still being written must not take the page,
  // and the checks of the other packages, down with it.
  const errors = app.testApi.api.errors;
  const noShadow = new Set((query.get('noshadow') ?? '').split(','));
  const quarantined: IntegrationLab['quarantined'] = [];
  const quarantine = (featureId: string, messages: string[]): void => {
    const pkg = built.packageOf[featureId]!;
    quarantined.push({ pkg, featureId, errors: messages });
    problems.push(`${pkg}: feature ${featureId} was switched off after ${messages.length} error(s): ${messages[0]}`);
  };
  const compiled = async (): Promise<void> => {
    for (let i = 0; i < 200 && app.renderer.core.shaders.pendingCompilations() > 0; i++) await app.testApi.api.waitFrames(3);
  };
  const guards = new Map<string, { disable(): void; setEnabled(on: boolean): void }>();
  for (const inner of built.features) {
    const before = errors.length;
    const g = guardFeature(inner, (message) => quarantine(inner.id, [message]), !noShadow.has(built.packageOf[inner.id]!));
    guards.set(inner.id, g);
    try {
      await app.renderer.addFeature(g.feature);
    } catch (e) {
      g.disable();
      quarantine(inner.id, [`init failed: ${e instanceof Error ? e.message : String(e)}`]);
    }
    await compiled();
    await app.testApi.api.waitFrames(4);
    if (errors.length > before) {
      g.disable();
      quarantine(inner.id, errors.splice(before));
    }
  }
  const loaded = built.loaded.filter((p) => !quarantined.some((q) => q.pkg === p));
  // The LabPlanet stands in for the terrain when that package is absent or was switched off.
  const backdrop = !loaded.includes('terrain') && query.get('planet') !== '0';
  if (backdrop) await app.renderer.addFeature(createLabPlanetFeature({ defaultMap: 'tileset' }));
  // Errors that arrive later (a feature that validates its data when its body comes into view, a pipeline
  // compiled on first use) are attributed by name: a message that names a feature or its package switches
  // that feature off and moves to `problems`; anything else stays in window.__test.errors and fails the spec.
  // GPU errors of the frames a feature encoded before it was switched off arrive a few frames later and
  // name nothing ("invalid due to a previous error"): for GRACE_FRAMES after a feature is switched off they
  // are put down to it.
  const GRACE_FRAMES = 30;
  let seenErrors = errors.length;
  let frames = 0;
  let grace: { featureId: string; until: number } | null = quarantined.length > 0 ? { featureId: quarantined[quarantined.length - 1]!.featureId, until: GRACE_FRAMES } : null;
  const watchErrors = (): void => {
    frames++;
    if (errors.length === seenErrors) return;
    for (let i = errors.length - 1; i >= seenErrors; i--) {
      const message = errors[i]!;
      const named = built.features.find((f) => {
        const names = [f.id, built.packageOf[f.id]!];
        return names.some((n) => new RegExp(`(^|[^a-z0-9])${n}([^a-z0-9]|$)`, 'i').test(message));
      });
      const owner = named ?? (grace && frames <= grace.until ? built.features.find((f) => f.id === grace!.featureId) : undefined);
      if (!owner) continue;
      if (named) grace = { featureId: named.id, until: frames + GRACE_FRAMES };
      errors.splice(i, 1);
      guards.get(owner.id)?.disable();
      const known = quarantined.find((q) => q.featureId === owner.id);
      if (known) known.errors.push(message);
      else quarantine(owner.id, [message]);
      const at = loaded.indexOf(built.packageOf[owner.id]!);
      if (at >= 0) loaded.splice(at, 1);
    }
    seenErrors = errors.length;
  };

  // A/B switch for the near cloud shadow: this feature's prepare runs after everyone's (order) and takes the
  // near placement back before the frame uniforms are written.
  let nearCloudShadow = true;
  await app.renderer.addFeature({
    id: 'lab-cloud-shadow-switch',
    order: 1e6,
    init() {},
    prepare() {
      if (!nearCloudShadow) coreOf(ctx).setCloudShadowParams({ near: null });
    },
  });

  // A lab feature that can replace the lit image by a G-buffer target (read back by the image-decode check).
  const gbufferView = createGBufferView();
  await app.renderer.addFeature(gbufferView.feature);

  // ----------------------------------------------------------------------------------------- camera
  let follow: ((snapshot: SimSnapshot) => void) | null = null;
  const bodyOf = (snapshot: SimSnapshot, id: string): SimSnapshot['bodies'][number] => {
    const b = snapshot.bodies.find((x) => x.id === id);
    if (!b) throw new Error(`integration lab: unknown body "${id}"`);
    return b;
  };
  const pointRoot = (snapshot: SimSnapshot, s: Site): { pos: Vec3; up: Vec3 } => {
    const b = bodyOf(snapshot, s.bodyId);
    const up = quat.rotate(b.qFixedToRoot, latLonToDir(s.latDeg * DEG, s.lonDeg * DEG));
    return { pos: v3.addScaled(b.rRoot, up, defs.bodies[s.bodyId]!.radius + s.alt), up };
  };
  // Every placement is an outside view; the seat view says so itself afterwards.
  const place = (fn: ((snapshot: SimSnapshot) => void) | null): void => {
    app.camera.settings.kind = 'external';
    follow = fn;
    fn?.(app.snapshot());
  };
  const groundHeight = async (bodyId: string, latDeg: number, lonDeg: number): Promise<number> => {
    const dir = latLonToDir(latDeg * DEG, lonDeg * DEG);
    await terrain.ensureLoaded(bodyId, dir, 50, 'integration-lab');
    return terrain.heightAt(bodyId, dir);
  };

  // The flight HUD over the canvas (&flighthud=1) and the map view (&map=1), as the app shell mounts them:
  // the HUD's panels are the map's obstacles, the map is active in map view only.
  let hudRects = (): { x: number; y: number; width: number; height: number }[] => [];
  let flightHud: ReturnType<typeof createHud> | null = null;
  let hudHost: HTMLElement | null = null;
  if (query.get('flighthud') === '1') {
    flightHud = createHud({ defs, gpu: app.gpu, navball, dispatch: () => undefined, keyHelp: [] });
    hudHost = document.createElement('div');
    hudHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:10';
    document.body.appendChild(hudHost);
    flightHud.mount(hudHost);
    flightHud.setVisible(true);
    const host = hudHost;
    hudRects = () => {
      // The selectors of flight-ui's own coverage check (tests/browser/flight-ui/screens.spec.ts).
      const visible = (e: Element): boolean => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
      const els = [...host.querySelectorAll('.hud .panel, .hud .later, .hud .tile:not(.compact), .hud .pill, .hud .helpbtn, .hud .more, .hud .nbchips > div, .hud .toast, .hud .ball')].filter(visible);
      return els.map((e) => e.getBoundingClientRect()).filter((b) => b.width > 0 && b.height > 0).map((b) => ({ x: b.left, y: b.top, width: b.width, height: b.height }));
    };
  }
  let mapView: MapViewApi | null = null;
  if (query.get('map') === '1') {
    const { view, feature } = createMapView(app.gpu, defs, hudHost ? { uiRoot: hudHost } : {});
    await app.renderer.addFeature(feature);
    mapView = view;
  }
  const pointerAtRest: PointerState = { x: -100, y: -100, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false };
  let hudFrame = 0;

  app.onFrame((snapshot, realDt) => {
    watchErrors();
    follow?.(snapshot);
    if (mapView) {
      // Before the camera is placed for the frame (the app's order: map, flight controller, camera rig).
      const camera = app.cameraState();
      mapView.setActive(camera.kind === 'map');
      if (camera.kind === 'map') {
        const r = canvas.getBoundingClientRect();
        mapView.update(snapshot, camera, app.sim.commands, pointerAtRest, [r.width, r.height]);
      }
    }
    if (flightHud) {
      // The HUD renders the navball itself.
      flightHud.update(snapshot, app.cameraState(), Math.min(0.1, realDt));
      if (mapView && hudFrame++ % 10 === 0) mapView.setObstacles(hudRects());
    } else {
      const encoder = app.gpu.device.createCommandEncoder({ label: 'integration.navball' });
      navball.render(encoder, snapshot);
      app.gpu.device.queue.submit([encoder.finish()]);
    }
  });

  /** Render-target pixel of a point given relative to the camera (ROOT axes). */
  const toPixel = (relCam: Vec3): { x: number; y: number; distance: number; viewZ: number } | null => {
    const f = app.renderer.frameContext!;
    const c = mat4.transformPoint(mat4.mul(f.projUnjittered, f.view), relCam);
    if (c.w <= 0) return null;
    return { x: (0.5 + (0.5 * c.x) / c.w) * f.renderSize[0], y: (0.5 - (0.5 * c.y) / c.w) * f.renderSize[1], distance: v3.len(relCam), viewZ: c.w };
  };

  const clampUnit = (x: number): number => Math.max(-1, Math.min(1, x));
  /**
   * The cabin of the active vessel: the cockpit camera's seat (eye point and axes, part frame), the part's
   * attitude, the local vertical, and the windows of the cockpit package's cabin model (duck-typed: the lab
   * imports no package statically). Null when the vessel has no such part or seat.
   */
  const cabin = (): { eye: Vec3; L: Vec3; U: Vec3; R: Vec3; up: Vec3; partRot: Quat; qPart: Quat; seats: { id: string; pos: [number, number, number] }[]; windows: { id: string; centre: Vec3 }[] } | null => {
    const s = app.snapshot();
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    // The cabin's layout id, as the craft states it (never a vehicle definition).
    const layoutId = v ? (cabinOf(v)?.cockpitId ?? null) : null;
    // The seat the game's cockpit rig sits in: the cockpit layout's default couch.
    const found = v ? findCockpitSeat(defs, v) : null;
    if (!v || !found) return null;
    const { part, seat } = found;
    const seats = found.partDef.modules.flatMap((m) => (m.type === 'command' ? m.seats : []));
    const cockpit = (built.handles['cockpit.createCockpitFeature'] as { feature?: { model?(id: string): { windows?: { id: string; centre: Vec3 }[] } | undefined } } | undefined)?.feature;
    const L = v3.normalize(v3.fromTuple(seat.lookDir));
    const U = v3.normalize(v3.reject(v3.fromTuple(seat.upDir), L));
    return {
      eye: v3.fromTuple(seat.pos),
      L,
      U,
      R: v3.cross(L, U),
      up: v3.normalize(v.r),
      partRot: part.localRot,
      qPart: quat.mul(v.q, part.localRot),
      seats,
      windows: (layoutId !== null ? cockpit?.model?.(layoutId)?.windows : undefined) ?? [],
    };
  };

  /** The seat view (interior), the eye moved by `eyePart` (part frame, m) from the seat's eye point. */
  const seatView = (yawDeg: number, pitchDeg: number, eyePart: Vec3 | null): boolean => {
    const find = (snapshot: SimSnapshot): { positionRoot: Vec3; qViewToRoot: ReturnType<typeof lookRotation> } | null => {
      const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
      // The seat the game's cockpit rig sits in (the cockpit layout's default couch), found
      // through the vessel's craft: a design the library does not know has its cabin all the same.
      const found: { part: PartSnapshot; seat: { pos: [number, number, number]; lookDir: [number, number, number]; upDir: [number, number, number] } } | null = v ? findCockpitSeat(defs, v) : null;
      if (!v || !found) return null;
      const { part, seat } = found;
      const L = v3.normalize(v3.fromTuple(seat.lookDir));
      const U = v3.normalize(v3.reject(v3.fromTuple(seat.upDir), L));
      const qLook = quat.mul(quat.fromAxisAngle(v3.unitY(), -yawDeg * DEG), quat.fromAxisAngle(v3.unitX(), pitchDeg * DEG));
      return {
        positionRoot: v3.add(v.rRoot, quat.rotate(v.q, v3.add(part.localPos, quat.rotate(part.localRot, eyePart ? v3.add(v3.fromTuple(seat.pos), eyePart) : v3.fromTuple(seat.pos))))),
        qViewToRoot: quat.normalize(quat.mul(quat.mul(v.q, part.localRot), quat.mul(lookRotation(L, U), qLook))),
      };
    };
    if (!find(app.snapshot())) return false;
    place((snapshot) => {
      const at = find(snapshot);
      if (at) app.camera.spec = { type: 'free', ...at };
    });
    app.camera.settings.kind = 'interior';
    return true;
  };

  const lab: IntegrationLab = {
    app,
    available: availablePackages(),
    loaded,
    problems,
    quarantined,
    handles: built.handles,
    packageOf: built.packageOf,
    vehicleIds: { all: Object.keys(defs.vehicles), presentable: presentableVehicleIds(defs) },
    setBallast(iterations) {
      endBallast?.setIterations(iterations);
    },
    simKind,
    terrain,
    surface(bodyId, latDeg, lonDeg, alt, headingDeg, pitchDeg) {
      app.camera.settings.kind = 'external';
      follow = null;
      app.camera.spec = { type: 'surface', bodyId, latDeg, lonDeg, alt, headingDeg, pitchDeg };
    },
    async aboveGround(bodyId, latDeg, lonDeg, height, headingDeg, pitchDeg) {
      const ground = await groundHeight(bodyId, latDeg, lonDeg);
      lab.surface(bodyId, latDeg, lonDeg, ground + height, headingDeg, pitchDeg);
      return ground;
    },
    groundHeight,
    viewBodyAtPhase(bodyId, phaseDeg, distance, towardsDeg = 0) {
      place((snapshot) => {
        const b = bodyOf(snapshot, bodyId);
        const side = quat.rotate(quat.fromAxisAngle(b.sunDir, towardsDeg * DEG), v3.anyOrthogonal(b.sunDir));
        const axis = v3.cross(b.sunDir, side);
        const out = quat.rotate(quat.fromAxisAngle(axis, phaseDeg * DEG), b.sunDir);
        app.camera.spec = { type: 'free', positionRoot: v3.addScaled(b.rRoot, out, distance), qViewToRoot: lookRotation(v3.neg(out), axis) };
      });
    },
    watchVesselFrom(site) {
      place((snapshot) => {
        const { pos, up } = pointRoot(snapshot, site);
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        app.camera.spec = { type: 'free', positionRoot: pos, qViewToRoot: lookRotation(v3.sub(v.rRoot, pos), up) };
      });
    },
    lookFromTo(from, to) {
      place((snapshot) => {
        const a = pointRoot(snapshot, from);
        const b = pointRoot(snapshot, to);
        app.camera.spec = { type: 'free', positionRoot: a.pos, qViewToRoot: lookRotation(v3.sub(b.pos, a.pos), a.up) };
      });
    },
    setSun(site, azDeg = 120, elDeg = 40) {
      sunOverride = site ? sunAtSite(site, azDeg, elDeg) : null;
    },
    setSunInVesselFrame(dirVes) {
      const d = v3.normalize(dirVes);
      sunOverride = {
        dirRoot(snapshot) {
          const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
          return v ? quat.rotate(v.q, d) : null;
        },
      };
    },
    syntheticPads: syntheticPads ? { siteId: syntheticPads.siteId, bodyId: syntheticPads.bodyId, padIds: syntheticPads.padIds } : null,
    setRenderRoot(bodyId) {
      if (!fakeSession) return false;
      fakeSession.setRenderRoot(bodyId);
      return true;
    },
    dropVessel(vesselId) {
      const s = app.snapshot();
      if (vesselId === s.activeVesselId || !s.vessels.some((v) => v.id === vesselId)) return false;
      staged.dropped.add(vesselId);
      return true;
    },
    cutParachutes() {
      const s = app.snapshot();
      const active = s.vessels.find((v) => v.id === s.activeVesselId);
      let open = 0;
      for (const p of active?.parts ?? []) for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'full' || m.state === 'reefed')) open++;
      if (open > 0) staged.cut = true;
      return open;
    },
    burst(posVes) {
      staged.burst = { posVes, ut: null };
      return true;
    },
    setNearCloudShadow(on) {
      nearCloudShadow = on;
    },
    lookNearSun(offsetDeg, distance = 60) {
      place((snapshot) => {
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        const sun = bodyOf(snapshot, v.bodyId).sunDir;
        let axis = v3.cross(v.r, v.v);
        axis = v3.lenSq(axis) > 0 ? v3.normalize(v3.reject(axis, sun)) : v3.anyOrthogonal(sun);
        const dir = quat.rotate(quat.fromAxisAngle(axis, offsetDeg * DEG), sun);
        app.camera.spec = { type: 'free', positionRoot: v3.addScaled(v.rRoot, axis, distance), qViewToRoot: lookRotation(dir, axis) };
      });
    },
    project(bodyId, latDeg, lonDeg, alt) {
      const f = app.renderer.frameContext;
      if (!f) return null;
      const b = f.bodyPose(bodyId);
      const p = v3.add(b.centerRelCam, quat.rotate(b.qFixedToRoot, v3.scale(latLonToDir(latDeg * DEG, lonDeg * DEG), defs.bodies[bodyId]!.radius + alt)));
      return toPixel(p);
    },
    projectVessel() {
      const f = app.renderer.frameContext;
      const s = app.snapshot();
      const v = s.vessels.find((x) => x.id === s.activeVesselId);
      if (!f || !v) return null;
      return toPixel(v3.sub(v.rRoot, app.cameraState().positionRoot));
    },
    showGBuffer(which) {
      gbufferView.which = which;
    },
    watchVesselAlong(site, distance) {
      place((snapshot) => {
        const { pos, up } = pointRoot(snapshot, site);
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        const away = v3.normalize(v3.sub(pos, v.rRoot));
        app.camera.spec = { type: 'free', positionRoot: v3.addScaled(v.rRoot, away, distance), qViewToRoot: lookRotation(v3.neg(away), up) };
      });
    },
    watchSiteFromVessel(site, below = 30) {
      place((snapshot) => {
        const { pos } = pointRoot(snapshot, site);
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        const eye = v3.addScaled(v.rRoot, v3.normalize(v.r), -below);
        app.camera.spec = { type: 'free', positionRoot: eye, qViewToRoot: lookRotation(v3.sub(pos, eye), v3.lenSq(v.v) > 0 ? v.v : v3.anyOrthogonal(v.r)) };
      });
    },
    sitInCockpit(yawDeg = 0, pitchDeg = 0) {
      return seatView(yawDeg, pitchDeg, null);
    },
    orbitVesselPoint(yawDeg, pitchDeg, distance, along = 0) {
      place((snapshot) => {
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        const b = bodyOf(snapshot, v.bodyId);
        const up = v3.normalize(v3.sub(v.rRoot, b.rRoot));
        let north = v3.reject(quat.rotate(b.qFixedToRoot, v3.unitZ()), up);
        north = v3.lenSq(north) < 1e-12 ? v3.anyOrthogonal(up) : v3.normalize(north);
        const east = v3.cross(north, up);
        const yaw = yawDeg * DEG;
        const pitch = pitchDeg * DEG;
        const out = v3.add(v3.scale(v3.add(v3.scale(north, Math.cos(yaw)), v3.scale(east, Math.sin(yaw))), Math.cos(pitch)), v3.scale(up, Math.sin(pitch)));
        const target = v3.add(v.rRoot, quat.rotate(v.q, { x: 0, y: along, z: 0 }));
        app.camera.spec = { type: 'free', positionRoot: v3.addScaled(target, out, distance), qViewToRoot: lookRotation(v3.neg(out), up) };
      });
    },
    vesselExtent() {
      const s = app.snapshot();
      const v = s.vessels.find((x) => x.id === s.activeVesselId);
      return v ? stackExtent(defs, v.parts) : null;
    },
    sitAtWindowBelow(lean = 0) {
      const c = cabin();
      if (!c || c.windows.length === 0) return null;
      let best: { window: string; dipDeg: number; centre: Vec3 } | null = null;
      for (const w of c.windows) {
        const dip = -Math.asin(clampUnit(v3.dot(quat.rotate(c.qPart, v3.normalize(v3.sub(w.centre, c.eye))), c.up))) / DEG;
        if (!best || dip > best.dipDeg) best = { window: w.id, dipDeg: dip, centre: w.centre };
      }
      if (!best) return null;
      const d = v3.sub(best.centre, c.eye);
      const n = v3.normalize(d);
      if (!seatView(Math.atan2(v3.dot(n, c.R), v3.dot(n, c.L)) / DEG, Math.asin(clampUnit(v3.dot(n, c.U))) / DEG, lean > 0 ? v3.scale(d, Math.min(lean, 0.95)) : null)) return null;
      return { window: best.window, dipDeg: best.dipDeg };
    },
    lookInThroughWindow(distance = 1, window) {
      const c = cabin();
      if (!c) return null;
      const dipOf = (x: { centre: Vec3 }): number => -Math.asin(clampUnit(v3.dot(quat.rotate(c.qPart, v3.normalize(v3.sub(x.centre, c.eye))), c.up)));
      const w = typeof window === 'object' ? { id: '', centre: window } : window !== undefined ? c.windows.find((x) => x.id === window) : [...c.windows].sort((a, b) => dipOf(b) - dipOf(a))[0];
      if (!w) return null;
      const out = v3.sub(w.centre, c.eye);
      const back = v3.neg(v3.normalize(out));
      if (!seatView(Math.atan2(v3.dot(back, c.R), v3.dot(back, c.L)) / DEG, Math.asin(clampUnit(v3.dot(back, c.U))) / DEG, v3.addScaled(out, back, -distance))) return null;
      app.camera.settings.kind = 'external';
      return { window: w.id, centre: w.centre };
    },
    cockpitSeats: () => cabin()?.seats.map((x) => ({ id: x.id, pos: v3.fromTuple(x.pos) })) ?? [],
    cabinOf,
    sitInCockpitAimedAt(pointPart) {
      const c = cabin();
      if (!c) return false;
      const d = v3.normalize(v3.sub(pointPart, c.eye));
      return lab.sitInCockpit(Math.atan2(v3.dot(d, c.R), v3.dot(d, c.L)) / DEG, Math.asin(clampUnit(v3.dot(d, c.U))) / DEG);
    },
    cabinView(eyePart, lookPart, up = 'seat', fovDeg) {
      if (!cabin()) return false;
      place((snapshot) => {
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        const found = v ? findCockpitSeat(defs, v) : null;
        if (!v || !found) return;
        const { part, seat } = found;
        const qPart = quat.mul(v.q, part.localRot);
        const lookDir = v3.normalize(v3.fromTuple(seat.lookDir));
        const upPart = up === 'nose' ? v3.unitY() : v3.normalize(v3.reject(v3.fromTuple(seat.upDir), lookDir));
        app.camera.spec = {
          type: 'free',
          positionRoot: v3.add(v.rRoot, quat.rotate(v.q, v3.add(part.localPos, quat.rotate(part.localRot, eyePart)))),
          qViewToRoot: lookRotation(quat.rotate(qPart, v3.sub(lookPart, eyePart)), quat.rotate(qPart, upPart)),
        };
      });
      app.camera.settings.kind = 'interior';
      if (fovDeg !== undefined && Number.isFinite(fovDeg) && fovDeg > 0) app.camera.settings.fovY = fovDeg * DEG;
      return true;
    },
    sunThroughWindowOnto(pointPart) {
      const c = cabin();
      if (!c || c.windows.length === 0) return null;
      let best: { window: string; elevationDeg: number; dirVes: Vec3 } | null = null;
      for (const w of c.windows) {
        const dPart = v3.normalize(v3.sub(w.centre, pointPart));
        const elevation = Math.asin(clampUnit(v3.dot(quat.rotate(c.qPart, dPart), c.up))) / DEG;
        if (!best || elevation > best.elevationDeg) best = { window: w.id, elevationDeg: elevation, dirVes: quat.rotate(c.partRot, dPart) };
      }
      if (!best) return null;
      lab.setSunInVesselFrame(best.dirVes);
      return { window: best.window, elevationDeg: best.elevationDeg };
    },
    watchVesselFromSunSide(distance, offDeg = 30) {
      place((snapshot) => {
        const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
        if (!v) return;
        const b = bodyOf(snapshot, v.bodyId);
        const up = v3.normalize(v3.sub(v.rRoot, b.rRoot));
        let side = v3.cross(b.sunDir, up);
        side = v3.lenSq(side) < 1e-12 ? v3.anyOrthogonal(b.sunDir) : v3.normalize(side);
        const out = quat.rotate(quat.fromAxisAngle(v3.cross(b.sunDir, side), offDeg * DEG), b.sunDir);
        app.camera.spec = { type: 'free', positionRoot: v3.addScaled(v.rRoot, out, distance), qViewToRoot: lookRotation(v3.neg(out), up) };
      });
    },
    setEnabled(pkg, on) {
      for (const f of built.features) if (built.packageOf[f.id] === pkg) guards.get(f.id)?.setEnabled(on);
    },
    cascadeLog: () => probes?.cascadeLog() ?? [],
    clearCascadeLog: () => probes?.clearCascadeLog(),
    release() {
      follow = null;
    },
    map: mapView,
    hudRects: () => hudRects(),
    mapCamera(bodyId, yawDeg, pitchDeg, distance) {
      follow = null;
      const s = app.snapshot();
      const active = s.vessels.find((v) => v.id === s.activeVesselId);
      const body = s.bodies.find((b) => b.id === (bodyId ?? active?.bodyId ?? homeBodyId(defs)));
      if (!body) return;
      const yaw = yawDeg * DEG;
      const pitch = pitchDeg * DEG;
      const out = { x: Math.cos(pitch) * Math.cos(yaw), y: Math.cos(pitch) * Math.sin(yaw), z: Math.sin(pitch) };
      const up = Math.abs(out.z) > 0.99 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 };
      app.camera.settings.kind = 'map';
      app.camera.settings.fovY = 50 * DEG;
      app.camera.spec = { type: 'free', positionRoot: v3.addScaled(body.rRoot, out, distance), qViewToRoot: lookRotation(v3.neg(out), up) };
    },
  };
  window.__integration = lab;

  if (query.get('hud') !== '0') {
    setInterval(() => {
      const p = app.renderer.perfSnapshot();
      const e = app.renderer.exposureInfo();
      const c = app.cameraState();
      info.textContent =
        `integration lab   sim ${simKind}   features ${loaded.join(', ') || 'none'}${backdrop ? '   (LabPlanet backdrop)' : ''}\n` +
        `not in the tree: ${FEATURE_PACKAGES.filter((x) => !lab.available.includes(x)).join(', ') || 'none'}   switched off: ${quarantined.map((q) => q.featureId).join(', ') || 'none'}   problems ${problems.length}\n` +
        `gpu ${p.gpu.p50.toFixed(2)} ms (p99 ${p.gpu.p99.toFixed(2)})   cpu ${p.cpu.p50.toFixed(2)} ms   quality ${p.qualityScale.toFixed(2)}   scale ${p.renderScale.toFixed(2)}   EV100 ${e.ev100.toFixed(2)}\n` +
        `camera ${c.kind}  fov ${(c.fovY / DEG).toFixed(0)} deg`;
    }, 250);
  }
  // The cockpit builds a cabin's interior off the main thread, from the first frame with the craft in the scene:
  // the lab is ready when the interior of the active vessel's cabin is in (the cabin's views read its windows).
  // A cabin that cannot be built is reported by the feature; a layout the library does not have is no cabin.
  {
    const s = app.snapshot();
    const active = s.vessels.find((x) => x.id === s.activeVesselId);
    const layoutId = active ? (cabinOf(active)?.cockpitId ?? null) : null;
    const cockpit = (built.handles['cockpit.createCockpitFeature'] as { feature?: { askCabin?(id: string): Promise<unknown> } } | undefined)?.feature;
    if (layoutId !== null && loaded.includes('cockpit') && cockpit?.askCabin) await cockpit.askCabin(layoutId).catch(() => undefined);
  }
  await app.testApi.api.waitFrames(3);
  // The vehicle's and the launch complex's geometry likewise: asked for by the first frame with a craft or a pad
  // in the scene, built in a worker, put in a step a frame. The lab is ready when the craft and the pads of its
  // scene stand whole (a feature that was switched off no longer counts; half a minute of frames at most).
  {
    type Counts = { stats?: { building?: number; waiting?: number } };
    const vessels = loaded.includes('vehicle') ? (built.handles['vehicle.createVesselVisualFeature'] as Counts | undefined) : undefined;
    const pads = loaded.includes('vehicle') ? (built.handles['vehicle.createSiteFeature'] as Counts | undefined) : undefined;
    const onTheirWay = (): boolean => (vessels?.stats?.building ?? 0) > 0 || (vessels?.stats?.waiting ?? 0) > 0 || (pads?.stats?.building ?? 0) > 0;
    for (let i = 0; i < 1800 && onTheirWay(); i++) await app.testApi.api.waitFrames(1);
  }
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

boot().catch((err: unknown) => {
  console.error(err);
  const message = `integration lab boot: ${err instanceof Error ? err.message : String(err)}`;
  if (window.__test) {
    window.__test.errors.push(message);
    return;
  }
  // Failed before the lab app existed (definitions or tile manifests): report through a test API of our own.
  const api = installTestApi({ kind: 'lab', name: 'integration', scenarioId: 'none' });
  api.reportError(message);
  api.markReady(false);
});
