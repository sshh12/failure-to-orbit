/**
 * Bodies as the island, its host and the view evaluate them ("State at a tick is a
 * function of the tick"; src/sim/clock.ts).
 *
 * Everything here is a fixed function of the instant: a body's orientation is the orientation at the clock
 * base of the tick (the last whole day) plus the rotation over the seconds since, the same expression for a
 * step, a rails landing and a presentation time. Nothing remembers how a clock came to a tick.
 */
import type { TerrainProvider } from '@/core/contracts/terrain';
import { calmsOf } from '@/core/geo/oceanSwell';
import { conicApsides } from '@/core/math/conic';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '../bodies/bodySystem';
import { altitudeAboveSurface, surfaceRadius } from '../bodies/shape';
import { baseTickOf, baseUtOfTick, floorTick, nearestTick, offsetOfTick, utOfTick } from '../clock';
import { makeOrbit, propagate, type Orbit } from '../orbit/kepler';
import type { Vessel } from '../vessel';
import { bodyEnvBase, IslandEnv, OrientationCache, stableHeight, type BodyEnvBase } from './environment';

/** Band limit of the terrain used for impact prediction and for the events of a vessel on rails, m. */
export const IMPACT_PREDICTION_LAMBDA = 150;

/** What a host tells the frames of the ground beyond the library. */
export interface GroundOptions {
  /**
   * HOW FAR THE REAL GROUND CAN STAND ABOVE THE STABLE SURFACE of a body at a band, m, in place of the terrain
   * authority's own `stableSurfaceBound` (src/core/contracts/terrain.ts: the same meaning and signature; null =
   * nothing is proven for the body, and the rules' `terrain.requestRadarAltitude` stands there). Absent: the
   * authority's. The terrain regime of a body begins no lower than its real ground needs (`regimeAltitude`), and
   * the ground ahead of a member's conic is looked for that much above the stable surface (`memberSurface`). It
   * is asked only of a body whose stable surface is being asked (a loaded one). `dirFixed`: the body-fixed
   * direction the bound is wanted at (the authority's `stableSurfaceBoundAt`: never above the body's own, and
   * continuous in the direction); absent, the body's own.
   */
  stableSurfaceBound?: (bodyId: string, lambdaMin: number, dirFixed?: Vec3) => number | null;
}

export class BodyFrames {
  readonly bases = new Map<string, BodyEnvBase>();
  private readonly orient: OrientationCache;

  constructor(
    readonly system: BodySystem,
    readonly terrain: TerrainProvider,
    ground: GroundOptions = {},
    /**
     * The distance from the root at which a vessel is lost, m (the rules' `expiry.lostDistance`): an open patch
     * about the root is predicted that far (`PredictOptions.lostDistance`). Absent: the predictor's own span.
     */
    readonly lostDistance?: number,
  ) {
    this.orient = new OrientationCache(system);
    // HOME AND AWAY (./environment.ts `GroundFacts`): the planet systems of the library's launch sites are home, a
    // function of the library alone (the terrain authority serves the same bodies for its life and keys the level
    // of the stable surface on the same set).
    const sites = Object.values(system.defs.sites).filter((s) => system.defs.bodies[s.bodyId] !== undefined);
    const homeSystems = new Set(sites.map((s) => system.body(s.bodyId).systemId));
    for (const id of system.ids) {
      const info = system.body(id);
      const home = sites.length === 0 || (info.systemId !== null && homeSystems.has(info.systemId));
      const base = bodyEnvBase(info, { home, aboveStable: null }, calmsOf(sites.filter((s) => s.bodyId === id)));
      if (base.hasTerrain) {
        // The bound of a body is the authority's (or the host's): BY PLACE where a direction is given (the trigger of the
        // regime under a member's own sub-point, the hand-over of a query, the ground ahead of a conic), the body's own
        // where none is (what a body is looked at against as a whole). A body for which nothing is proven says so once
        // and is not asked again.
        base.aboveStable = (lambdaMin: number, dirFixed?: Vec3): number | null => {
          const bound = ground.stableSurfaceBound
            ? ground.stableSurfaceBound(id, lambdaMin, dirFixed)
            : dirFixed
              ? terrain.stableSurfaceBoundAt(id, dirFixed, lambdaMin)
              : terrain.stableSurfaceBound(id, lambdaMin);
          if (bound === null) base.aboveStable = null;
          return bound;
        };
      }
      this.bases.set(id, base);
    }
  }

  /** The body is away and has ground: what the rule of the ground is about (a home body's surface always answers; a body without terrain or without a surface has none to ask). */
  awayGround(bodyId: string): boolean {
    const base = this.bases.get(bodyId)!;
    return !base.home && base.hasTerrain && !base.noSurface;
  }

  base(bodyId: string): BodyEnvBase {
    return this.bases.get(bodyId)!;
  }

  info(bodyId: string): BodyInfo {
    return this.bases.get(bodyId)!.info;
  }

  /**
   * BCBF -> ROOT orientation of a body at `ut`: the orientation at the clock base of that instant plus the
   * rotation over the seconds since. A function of the instant alone.
   */
  orientAt(bodyId: string, ut: number): Quat {
    const tick = nearestTick(ut);
    if (utOfTick(tick) === ut) {
      // An instant on the grid: whole ticks times the step (exactly uniform from step to step).
      return this.orient.at(bodyId, baseUtOfTick(tick), offsetOfTick(tick));
    }
    // An event instant inside a tick: the base of the tick it lies in, and the plain difference.
    const baseUt = utOfTick(baseTickOf(floorTick(ut)));
    return this.orient.at(bodyId, baseUt, ut - baseUt);
  }

  /** Orientation at a presentation time: `lag` seconds before `tick`, from that tick's base. */
  orientPresented(bodyId: string, tick: number, lag: number): Quat {
    return this.orient.at(bodyId, baseUtOfTick(tick), offsetOfTick(tick) - lag);
  }

  /** Aim an environment at a vessel whose BCI position about `bodyId` is `r`, at `ut` (the start of the step it is passed to). */
  aim(env: IslandEnv, bodyId: string, r: Vec3, ut: number): IslandEnv {
    const base = this.bases.get(bodyId)!;
    const q = this.orientAt(bodyId, ut);
    // On a body with a shape the air is sampled at the altitude above the spheroid under the vessel, not above the mean sphere.
    const datum = base.def.shape ? surfaceRadius(base.def, quat.rotateInv(q, r)) - base.info.radius : 0;
    env.aim(base, ut, q, Math.hypot(r.x, r.y, r.z) - base.info.radius, datum);
    return env;
  }

  /**
   * Where a craft that came to its end at `from` leaves whoever watched it, at `ut`: on along its way when that clears the ground, else
   * over the ground where it was.
   */
  afterEnd(bodyId: string, { r, v }: { r: Vec3; v: Vec3 }, from: number, ut: number): { r: Vec3; v: Vec3 } {
    const { mu, radius, spin } = this.info(bodyId);
    const way = makeOrbit(bodyId, mu, r, v, from);
    if (conicApsides(way.conic).rp > radius) return propagate(way, ut);
    const at = quat.rotate(this.orientAt(bodyId, ut), quat.rotateInv(this.orientAt(bodyId, from), r));
    return { r: at, v: v3.cross(spin, at) };
  }

  /**
   * Altitude of a BCI position about `bodyId` at `ut` above the body's reference surface: the spheroid of a
   * body with a shape, the sphere of its radius otherwise (then exactly `|r| - radius`).
   */
  altitudeAt(bodyId: string, r: Vec3, ut: number): number {
    const base = this.bases.get(bodyId)!;
    if (!base.def.shape) return v3.len(r) - base.info.radius;
    return altitudeAboveSurface(base.def, quat.rotateInv(this.orientAt(bodyId, ut), r));
  }

  /**
   * The sun sample of a point at BCI position `r` about `bodyId` at `ut` (`Vessel.sun`), computed in the
   * frame of the body's planet system: far from the root body the root-frame position would lose the digits
   * a sunrise needs (the same numbers to the bit on a root-centred library).
   */
  sunSample(bodyId: string, r: Vec3, ut: number): { dir: Vec3; visibility: number } {
    return { dir: this.system.sunDirectionAt(bodyId, r, ut).dir, visibility: this.system.sunVisibilityAt(bodyId, r, ut) };
  }

  /** The stable surface of a body at the band of the conic events. THROWS on a body that is not loaded: for a caller that holds the body. */
  readonly heldSurface = (bodyId: string, dirFixed: Vec3): number => stableHeight(this.terrain, bodyId, dirFixed, IMPACT_PREDICTION_LAMBDA);

  /**
   * The surface the ground ahead of an island member's conic is found against (for a caller that holds the
   * body): the stable surface, raised by what the body's real ground can stand above it (the authority's
   * `stableSurfaceBound`): no real ground is passed on a conic. The member leaves its conic there and is
   * integrated from the tick of that event; what it then meets is the regime's own surface. Where nothing is
   * proven for the body: the stable surface, as it was. (Outside an island a piece meets the stable surface
   * itself: ./far.ts.)
   */
  readonly memberSurface = (bodyId: string, dirFixed: Vec3): number => {
    const above = this.bases.get(bodyId)!.aboveStable;
    const stable = this.heldSurface(bodyId, dirFixed);
    if (above === null) return stable;
    const bound = above(IMPACT_PREDICTION_LAMBDA, dirFixed);
    return bound === null ? stable : stable + bound;
  };

  /**
   * The surface the events of a conic are found against by a caller that has the ground of `groundBodyId` (null
   * = of no away body): the stable surface of a home body and of that body, THE TOP OF THE RANGE of every other
   * (an unloaded body has no heights, only bounds: the ground ahead is then met where the path enters the shell
   * of its highest ground, never later than the real one).
   */
  surfaceFor(groundBodyId: string | null): (bodyId: string, dirFixed: Vec3) => number {
    return (bodyId, dirFixed) => {
      const base = this.bases.get(bodyId)!;
      return base.home || bodyId === groundBodyId ? this.heldSurface(bodyId, dirFixed) : base.top;
    };
  }

  /** `surfaceFor(null)`: the surface of a prediction whose owner holds nothing. */
  readonly coarseHeight = this.surfaceFor(null);

  /**
   * True when the search for the ground ahead of `orbit` about an AWAY body asks heights of it: the conic comes
   * below the shell of the body's highest ground (the condition of `findImpact`, src/sim/orbit/events.ts). The
   * search is then made only by a holder that has the body (`RailsEvent` kind 'terrain' until it has). An open
   * conic that is on its way out at `t`, above that shell, never comes back into it: its search asks nothing.
   */
  asksGround(bodyId: string, orbit: Orbit, t: number): boolean {
    const base = this.bases.get(bodyId)!;
    if (base.home || !base.hasTerrain || base.noSurface) return false;
    const sea = base.def.ocean ? base.def.ocean.seaLevel : -Infinity;
    const shell = base.info.radius + Math.max(base.top, sea);
    if (!(orbit.conic.p / (1 + orbit.conic.e) < shell)) return false;
    if (orbit.period !== null) return true;
    const s = propagate(orbit, t);
    return v3.dot(s.r, s.v) < 0 || v3.len(s.r) < shell;
  }

  /** True when the periapsis of `orbit` about `bodyId` is under `gate` metres above the body's reference radius. */
  pathBelow(bodyId: string, orbit: Orbit, gate: number): boolean {
    return orbit.conic.p / (1 + orbit.conic.e) < this.bases.get(bodyId)!.info.radius + gate;
  }

  /**
   * True when a vessel at BCI state `r`, `v` about `bodyId`, on `orbit` when it is on one, is WITHIN REACH OF
   * THE GROUND of the body: it is under `gate` metres above the reference radius, or the periapsis of its conic
   * (the osculating one of a vessel that is integrated) is and it is not on its way out of an open one. A
   * function of the state; no height is asked. It is what makes a holder hold an away body.
   */
  withinReach(bodyId: string, r: Vec3, v: Vec3, orbit: Orbit | null, gate: number): boolean {
    const info = this.bases.get(bodyId)!.info;
    const limit = info.radius + gate;
    const rl2 = r.x * r.x + r.y * r.y + r.z * r.z;
    if (rl2 < limit * limit) return true;
    const rv = r.x * v.x + r.y * v.y + r.z * v.z;
    if (orbit !== null) return orbit.conic.p / (1 + orbit.conic.e) < limit && (orbit.period !== null || rv < 0);
    // The osculating periapsis: p = h^2 / mu, e from the energy.
    const hx = r.y * v.z - r.z * v.y;
    const hy = r.z * v.x - r.x * v.z;
    const hz = r.x * v.y - r.y * v.x;
    const h2 = hx * hx + hy * hy + hz * hz;
    const energy = 0.5 * (v.x * v.x + v.y * v.y + v.z * v.z) - info.mu / Math.sqrt(rl2);
    const e = Math.sqrt(Math.max(0, 1 + (2 * energy * h2) / (info.mu * info.mu)));
    return h2 / info.mu / (1 + e) < limit && (energy < 0 || rv < 0);
  }

  /** Gravitational acceleration of a body at a position about it, m/s^2 (the surface value at the centre). */
  gravityAt(bodyId: string, r: Vec3): number {
    const info = this.info(bodyId);
    const rl2 = r.x * r.x + r.y * r.y + r.z * r.z;
    return info.mu / (rl2 > 0 ? rl2 : info.radius * info.radius);
  }
}

/** Centre-of-mass state of a vessel in the frame its `r`, `v` are in. */
export function comStateOf(v: Vessel): { r: Vec3; v: Vec3 } {
  const com = v.mp.com;
  return { r: v3.add(v.r, quat.rotate(v.q, com)), v: v3.add(v.v, quat.rotate(v.q, v3.cross(v.w, com))) };
}

/** Set a vessel's origin state from the state of its centre of mass (the attitude and the body rate stand). */
export function setFromCom(v: Vessel, rCom: Vec3, vCom: Vec3): void {
  const com = v.mp.com;
  const off = quat.rotate(v.q, com);
  const voff = quat.rotate(v.q, v3.cross(v.w, com));
  v.r.x = rCom.x - off.x;
  v.r.y = rCom.y - off.y;
  v.r.z = rCom.z - off.z;
  v.v.x = vCom.x - voff.x;
  v.v.y = vCom.y - voff.y;
  v.v.z = vCom.z - voff.z;
}
