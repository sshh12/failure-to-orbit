/**
 * VesselEnvironment instances of the island and of its host (src/core/contracts/simInternal.ts): the body
 * system supplies gravity, orientation, spin, atmosphere, heating and sunlight; the TerrainProvider
 * supplies the solid surface; the ocean is sea level plus the shared analytic swell.
 *
 * One IslandEnv object is kept per vessel and re-aimed (`aim`) at the start of every step, so stepping
 * allocates nothing. The environment describes the START of the step it is passed to.
 */
import type { BodyDef } from '@/core/contracts/defs';
import type { AtmosphereSample, VesselEnvironment } from '@/core/contracts/simInternal';
import { VACUUM } from '@/core/contracts/simInternal';
import type { SurfaceKind, TerrainProvider } from '@/core/contracts/terrain';
import { type Calm, calmFactor, seaHeight } from '@/core/geo/oceanSwell';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { atmosphereFunction } from '../bodies/atmosphere';
import type { BodyInfo, BodySystem } from '../bodies/bodySystem';
import { primeMeridianAngle } from '../bodies/rotation';
import { hasNoSurface } from '../bodies/shape';
import { TERRAIN_QUERY_CEILING } from '../dynamics/contact';
import { toNearest } from '../settlement/fixture';
import type { Fixture } from '../settlement/types';

/** Altitude above which `surfaceKind` is decided from the band-limited surface instead of the collision surface, m. */
const SURFACE_KIND_COLLISION_CEILING = 3000;
/** The same and what a vessel travels between two looks at it: a step that begins above it asks no full-detail water. */
export const SURFACE_KIND_CEILING = SURFACE_KIND_COLLISION_CEILING + 100;

const NO_ATMOSPHERE = (): AtmosphereSample => VACUUM;

/**
 * Where a query goes over from the stable surface to the surface of the terrain regime, as shares of the radar
 * altitude at which the regime begins (`regimeAltitude`): none of the regime's surface above the first (from there on
 * the island stands unless the disc under the vessel is in: `standsWithout`, ./ground.ts), all of it under the second.
 */
export const HAND_OVER_FROM = 0.9;
export const HAND_OVER_TO = 0.65;
/** What the regime's own surface is the whole answer above, beyond the highest the real ground stands over the stable surface (`regimeAltitude`), m. */
export const REGIME_GROUND_MARGIN = 100;
/** How far above the top of a body's ground, beyond the rules' regime altitude, a vessel is within reach of the ground (`groundGate`), m. */
export const GROUND_GATE_MARGIN = 100;
/**
 * How far above the top of a body's elevation range its ground ceiling stands (`VesselEnvironment.groundCeiling`),
 * m: the proximity at which a vessel near the ground is integrated (2.5 km), a vessel's own size and what it
 * travels in a step, twice over.
 */
export const GROUND_CEILING_MARGIN = 5000;

/**
 * THE STABLE SURFACE (the authority's `stableHeightAt`): the band-limited height at no finer than the band the
 * body's resident pyramid resolves everywhere, a function of the body, the direction and the band alone. It
 * THROWS on a body that is not loaded (src/core/contracts/terrain.ts: an unloaded body has no heights, only
 * bounds): whoever calls it holds the body (`IslandEnv.ground`, `BodyFrames.surfaceFor`).
 */
export function stableHeight(terrain: TerrainProvider, bodyId: string, dir: Vec3, lambdaMin?: number): number {
  return terrain.stableHeightAt(bodyId, dir, lambdaMin ?? 0);
}

/**
 * The full-detail height where the caller has awaited the surface (the disc under the point: a start on the
 * ground, a member inside the terrain regime): complete data, the same whatever else is resident.
 */
export function finalHeight(terrain: TerrainProvider, bodyId: string, dir: Vec3): number {
  return terrain.heightAt(bodyId, dir);
}

/** What the simulation is told of a body's ground beside its definition (`BodyFrames` says it of every body). */
export interface GroundFacts {
  /**
   * The body is HOME: one of a launch site's planet system (every body of a library without a site). A provider
   * that serves the simulation holds the home bodies for its life (`preload: 'launchSystems'` at the least), so
   * their surface always answers; every other body is AWAY and has heights only while its holder holds it.
   */
  home: boolean;
  /**
   * HOW FAR THE REAL GROUND CAN STAND ABOVE THE BODY'S STABLE SURFACE at a band, m: the terrain authority's
   * `stableSurfaceBound` (or the host's own: `GroundOptions`); it answers null when nothing is proven for the
   * body. Null here = nothing is proven for this body (it was asked once and said so) or it has no terrain: the
   * rules' regime altitude stands, as it did before any body had a bound. Asked only where the stable surface
   * itself is asked: of a body that is loaded. `dirFixed`: the body-fixed direction the bound is wanted at (the
   * authority's `stableSurfaceBoundAt`: the bound BY PLACE, a continuous upper envelope of what is proven per
   * cell of a grid over the body, never above the body's own); absent, the body's own, the greatest anywhere.
   */
  aboveStable: ((lambdaMin: number, dirFixed?: Vec3) => number | null) | null;
}

/** Per-body constants shared by every environment on that body. */
export interface BodyEnvBase extends GroundFacts {
  info: BodyInfo;
  def: BodyDef;
  hasTerrain: boolean;
  /** The body has no solid surface (`surface: 'none'`: a giant): nothing there is ground. */
  noSurface: boolean;
  atmosphereAt: (altitude: number) => AtmosphereSample;
  seaLevel: number;
  /** Where its places lie sheltered from the swell. */
  calms: readonly Calm[];
  surfaceGravity: number;
  /**
   * THE TOP of the body's ground, m above the reference radius: the highest elevation its definition declares
   * (the authority's `elevationRange().max`; 0 without terrain). Above it there is no ground, and nothing of
   * the body need be loaded; it is what every decision about a body whose surface is not held is made against.
   */
  top: number;
  /** The body's ground ceiling (`VesselEnvironment.groundCeiling`): max(`TERRAIN_QUERY_CEILING`, top + `GROUND_CEILING_MARGIN`). */
  groundCeiling: number;
}

/** A home body that declares no bound: what every caller had of a body before the solar system's were served lazily. */
const HOME_GROUND: GroundFacts = { home: true, aboveStable: null };

export function bodyEnvBase(info: BodyInfo, ground: GroundFacts = HOME_GROUND, calms: readonly Calm[] = []): BodyEnvBase {
  const def = info.def;
  return {
    info,
    def,
    hasTerrain: def.terrain !== null,
    noSurface: hasNoSurface(def),
    atmosphereAt: def.atmosphere ? atmosphereFunction(def) : NO_ATMOSPHERE,
    seaLevel: def.ocean ? def.ocean.seaLevel : 0,
    calms,
    surfaceGravity: info.mu / (info.radius * info.radius),
    home: ground.home,
    aboveStable: ground.aboveStable,
    top: def.terrain ? def.terrain.maxElevation : 0,
    groundCeiling: def.terrain ? Math.max(TERRAIN_QUERY_CEILING, def.terrain.maxElevation + GROUND_CEILING_MARGIN) : TERRAIN_QUERY_CEILING,
  };
}

/**
 * THE RADAR ALTITUDE ABOVE THE STABLE SURFACE AT WHICH THE TERRAIN REGIME BEGINS on a body, for a query at band
 * `lambdaMin`: the rules' `terrain.requestRadarAltitude`, or more where the body's real ground can stand higher
 * over its stable surface than that altitude covers. The regime's own surface is the whole answer under
 * `HAND_OVER_TO` of the altitude, so real ground that stands B above the stable surface is met as it is only
 * where B + a margin <= HAND_OVER_TO x altitude: the altitude is max(rules, (B + margin) / HAND_OVER_TO). (A
 * trigger of B + margin alone would still answer from the stable surface, wholly above HAND_OVER_FROM of it
 * and partly down to HAND_OVER_TO, at heights where that ground stands.) Where nothing is proven for the body
 * (the bound is null: a tile set baked again since its proof) the rules' altitude stands.
 *
 * BY PLACE (the lead's decision of 2026-12-01). With `dirFixed` B is the bound AT THAT DIRECTION (the terrain
 * authority's `stableSurfaceBoundAt`): the altitude under a member's own sub-point, for every body, the home
 * bodies included. The bound is continuous in the direction, so the altitude is, and with it the hand-over of
 * a query (`IslandEnv.terrainHeight`): nothing a member reads steps as it flies from a plain to a mountain.
 * Over ground whose bound is within HAND_OVER_TO x rules - margin (1,200 m at the rules' 2 km) it is the
 * rules' altitude to the bit. Without `dirFixed` B is the body's own, the greatest anywhere: what a body is
 * looked at against as a whole (the altitude under which a member's regime is looked at at all).
 */
export function regimeAltitude(base: BodyEnvBase, requestRadarAltitude: number, lambdaMin: number, dirFixed?: Vec3): number {
  if (base.aboveStable === null) return requestRadarAltitude;
  const bound = base.aboveStable(lambdaMin, dirFixed);
  return bound === null ? requestRadarAltitude : Math.max(requestRadarAltitude, (bound + REGIME_GROUND_MARGIN) / HAND_OVER_TO);
}

/**
 * THE GROUND GATE of a body: the altitude above the reference radius under which a vessel is within reach of
 * the ground (the top of the range, the rules' regime altitude and a margin: a number of the definition and the
 * rules, known of a body that is not loaded). A vessel whose path stays above it meets no ground (none stands
 * above the top) and asks no height; one whose path comes below it has the body held first.
 */
export function groundGate(base: BodyEnvBase, requestRadarAltitude: number): number {
  return base.top + requestRadarAltitude + GROUND_GATE_MARGIN;
}

export class IslandEnv implements VesselEnvironment {
  /** The island's reference point at `ut` while the vessel's state is an offset from it (frame ISL); absent = BCI. */
  origin?: VesselEnvironment['origin'];
  ut = 0;
  bodyId = '';
  mu = 0;
  radius = 0;
  qFixedToInertial: Quat = { x: 0, y: 0, z: 0, w: 1 };
  spin: Vec3 = { x: 0, y: 0, z: 0 };
  atmosphereAt: (altitude: number) => AtmosphereSample = NO_ATMOSPHERE;
  heating: VesselEnvironment['heating'] = null;
  surfaceFriction = 0.8;
  groundCeiling = TERRAIN_QUERY_CEILING;
  ocean: VesselEnvironment['ocean'] = null;
  sunDir: Vec3 = { x: 1, y: 0, z: 0 };
  sunVisibility = 1;

  /**
   * THE VESSEL HAS THE GROUND OF ITS BODY: its holder holds the body and its path is within reach of the ground
   * (./island.ts `needsGround`, ./far.ts), or the body is home. `aim` says "home"; the holder says the rest after
   * it. Without it every query is answered from the TOP of the body's range, a bound that needs no data: an
   * unloaded body has no heights (src/core/contracts/terrain.ts), and a body some other holder happens to have
   * loaded answers this vessel nothing either.
   */
  ground = true;
  private surfaceOffset = 0;
  /** The air at `altitude` above the mean sphere, on a body whose reference surface stands `surfaceOffset` above that sphere here. */
  private readonly atmosphereAboveSurface = (altitude: number): AtmosphereSample => this.base!.atmosphereAt(altitude - this.surfaceOffset);
  /** Altitude of the vessel this environment is aimed at (selects how surfaceKind is evaluated). */
  private vesselAltitude = 0;
  private base: BodyEnvBase | null = null;
  /** The settlements near the vessel (the island's; an environment outside any island has none). */
  fixtures: readonly Fixture[] = [];
  private readonly oceanImpl: NonNullable<VesselEnvironment['ocean']>;

  constructor(
    private readonly terrain: TerrainProvider,
    handOver: number | null,
  ) {
    this.handOver = handOver;
    this.oceanImpl = {
      density: 0,
      waterHeight: (dirFixed: Vec3): number => {
        const b = this.base!;
        const o = b.def.ocean!;
        return o.seaLevel + seaHeight(o.swell, b.calms, b.surfaceGravity, b.info.radius + o.seaLevel, dirFixed, this.ut);
      },
      level: 0,
      swell: [],
      calm: (dirFixed: Vec3): number => calmFactor(this.base!.calms, this.base!.info.radius + this.base!.seaLevel, dirFixed),
      toQuay: (dirFixed: Vec3): number => toNearest(this.fixtures, 'fender', v3.scale(dirFixed, this.base!.info.radius + this.base!.seaLevel)),
    };
  }

  /**
   * NO QUERY OF A STEP OR OF A READ-OUT DEPENDS ON WHAT THE TERRAIN CACHE HOLDS
   * (invariant 12). `handOver` is the radar altitude at which the terrain regime begins for a member of an island
   * (the rules' `terrain.requestRadarAltitude`; `regimeAltitude` raises it on a body whose real ground stands
   * higher over its stable surface than that covers), null for an environment outside any island (the far set).
   *
   * A band-limited query (the ground clearance of a step, whether a vessel near high ground must be integrated,
   * a radar altitude, the land or water under a vessel) is answered from the vessel's STATE (on an away body
   * for a vessel that has its ground, `ground`; for any other from the top of the body's range): with h its radar
   * altitude above the STABLE surface (`stableHeight`): above `HAND_OVER_FROM` of the hand-over the stable
   * surface; under `HAND_OVER_TO` of it the surface of the regime (the band-limited query at the band asked
   * for: every crater the lander is about to meet); between, linearly in h from the one to the other. The island
   * puts a member in the terrain regime at h < hand-over, decided on the same stable surface, and requests the
   * disc under it there: when a query first takes anything of the regime's surface, that disc is complete (a
   * host that steps without awaiting it has `incompleteTerrain` in its report). A full-detail query (contact,
   * within metres of the ground) is inside the regime. Outside an island nothing guarantees a finer surface:
   * every query is answered from the stable one, normals are radial, and the sea is where the stable surface
   * is under sea level.
   */
  readonly handOver: number | null;

  readonly terrainHeight = (dirFixed: Vec3, lambdaMin?: number): number => {
    // A body without a surface has NO GROUND, at any depth: every ground query of a step (the clearance of the contact
    // pass, the terrain proximity that forces integration, the ground of the Reduced tier) finds nothing to meet. A
    // height of 0 here was a solid sphere at the giant's MEAN radius, thousands of km above the top of its air at the
    // poles. What ends a vessel there is the floor (`belowFloor`, measured from the spheroid), and nothing else.
    if (this.base!.noSurface) return -Infinity;
    if (!this.base!.hasTerrain) return 0;
    if (!this.ground) return this.base!.top;
    const rules = this.handOver;
    if (rules === null) return stableHeight(this.terrain, this.bodyId, dirFixed, lambdaMin);
    if (lambdaMin === undefined) return finalHeight(this.terrain, this.bodyId, dirFixed);
    const stable = stableHeight(this.terrain, this.bodyId, dirFixed, lambdaMin);
    const radar = this.vesselAltitude - stable;
    // The altitude at which the regime begins on this body, at this band (the rules', unless the body's ground asks for more).
    const top = this.base!.aboveStable === null ? rules : regimeAltitude(this.base!, rules, lambdaMin, dirFixed);
    const from = top * HAND_OVER_FROM;
    if (radar >= from) return stable;
    const fine = this.terrain.heightAt(this.bodyId, dirFixed, lambdaMin);
    const to = top * HAND_OVER_TO;
    return radar <= to ? fine : stable + ((from - radar) / (from - to)) * (fine - stable);
  };

  readonly terrainNormal = (dirFixed: Vec3, baseline = 1): Vec3 => {
    if (!this.base!.hasTerrain || this.handOver === null || !this.ground) return { x: dirFixed.x, y: dirFixed.y, z: dirFixed.z };
    return this.terrain.normalAt(this.bodyId, dirFixed, baseline);
  };

  readonly surfaceKind = (dirFixed: Vec3): SurfaceKind => {
    const b = this.base!;
    if (!b.def.ocean) return 'land';
    if (!b.hasTerrain) return 'water';
    if (!this.ground) return b.top < b.seaLevel ? 'water' : 'land';
    // High above the surface the answer only selects which level the altimetry refers to: use the cheap
    // band-limited surface there and the collision surface (what contact sees) near the ground.
    if (this.vesselAltitude > SURFACE_KIND_COLLISION_CEILING) {
      return this.terrainHeight(dirFixed, Math.max(0.3, 0.02 * this.vesselAltitude)) < b.seaLevel ? 'water' : 'land';
    }
    if (this.handOver === null) return this.terrainHeight(dirFixed, 0.3) < b.seaLevel ? 'water' : 'land';
    return this.terrain.surfaceKind(this.bodyId, dirFixed);
  };

  /**
   * Point the environment at body `base` at time `ut` for a vessel at altitude `altitude` above the datum.
   * `surfaceOffset`: the radius of the body's reference surface under the vessel less its mean radius (0 on a
   * body without a shape); the air is sampled at the altitude above that surface.
   */
  aim(base: BodyEnvBase, ut: number, qFixedToInertial: Quat, altitude: number, surfaceOffset = 0): void {
    this.base = base;
    this.ut = ut;
    this.bodyId = base.info.id;
    this.mu = base.info.mu;
    this.radius = base.info.radius;
    this.qFixedToInertial = qFixedToInertial;
    this.spin = base.info.spin;
    this.surfaceOffset = surfaceOffset;
    this.atmosphereAt = surfaceOffset === 0 ? base.atmosphereAt : this.atmosphereAboveSurface;
    this.heating = base.def.atmosphere ? base.def.atmosphere.heating : null;
    this.surfaceFriction = base.def.terrain ? base.def.terrain.surfaceFriction : 0.8;
    this.vesselAltitude = altitude;
    this.groundCeiling = base.groundCeiling;
    this.ground = base.home;
    if (base.def.ocean) {
      this.oceanImpl.density = base.def.ocean.density;
      this.oceanImpl.level = base.def.ocean.seaLevel;
      this.oceanImpl.swell = base.def.ocean.swell;
      this.ocean = this.oceanImpl;
    } else this.ocean = null;
  }
}

/**
 * Body orientations for the world clock. The world keeps time as a base instant plus an offset (whole
 * physics steps, or a presentation offset): at simulation epochs of 1e9 s a float64 `ut` resolves only
 * 1.2e-7 s, which is 50 micrometres of ground travel at the Earth's equator. Evaluating the prime-meridian
 * angle as W(base) + rate x offset keeps the rotation exactly uniform from step to step and from frame to
 * frame (a landed vessel then moves uniformly at any display rate).
 */
export class OrientationCache {
  private baseUt = NaN;
  private readonly wBase = new Map<string, number>();
  constructor(private readonly system: BodySystem) {}

  /** BCBF -> ROOT orientation of a body at `baseUt + offset`. */
  at(bodyId: string, baseUt: number, offset: number): Quat {
    const m = this.system.body(bodyId).rotation;
    if (m.kind === 'none') return { x: 0, y: 0, z: 0, w: 1 };
    if (baseUt !== this.baseUt) {
      this.wBase.clear();
      this.baseUt = baseUt;
    }
    let w = this.wBase.get(bodyId);
    if (w === undefined) {
      w = primeMeridianAngle(m, baseUt);
      this.wBase.set(bodyId, w);
    }
    const h = 0.5 * (w + m.rate * offset);
    return quat.mul(m.qPole, { x: 0, y: 0, z: Math.sin(h), w: Math.cos(h) });
  }
}
