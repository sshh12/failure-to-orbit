/**
 * GROUND TO STAND ON BEFORE THE TILES ARE HERE. A page asks its height authority for the ground of half an ocean before
 * anybody can move; the heights round the one place they come in at are a small file (src/core/packs/rings.ts). This is
 * the authority with such places laid over it: at a place the small file answers until the tiles that say the same are in,
 * and from then on the authority does.
 *
 * A place is believed as far from its middle as its heights were found to be the ground itself when they were baked
 * (`RingsEntry.firm`: everywhere within FIRM_WITHIN, so nobody there is moved by the change), and over the deep sea, where
 * nothing comes near the bottom. Further out they are good to metres: they are there to be measured against, and whoever gets
 * there waits for the tiles as everywhere else. Beyond the last ring, until the body is in, no height is known: the
 * ground is then taken to be as high as the body has any, and `bodyLoaded` says so of the direction.
 *
 * For a page that is told by a server where it stands. A page that decides itself takes the authority as it is.
 */
import type { DefLibrary, SurfaceDef } from '@/core/contracts/defs';
import type { SurfaceKind, TerrainLoadResult, TerrainResidency } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ringSpacing, type GroundRings } from '@/core/packs';
import type { TerrainAuthority } from './provider';

/** Nothing that floats or dives reaches this deep, m. */
const DEEP = 150;
/** What the ground between two points of a place may stand above the line between them: this much, and this share of their distance. */
const ROUGH = 2;
const ROUGH_SHARE = 0.5;
/** A disc that is in holds the ground this far inside its edge, m. */
const MARGIN = 20;
const HERE: TerrainLoadResult = { ok: true };

/** A disc of tiles that is in. `stable`: of the coarse levels only. */
interface Disc {
  body: string;
  dir: Vec3;
  radius: number;
  stable: boolean;
}

export interface RegionHeights {
  /** The authority with the places laid over it. */
  readonly terrain: TerrainAuthority;
  /** The ground of a place has come. */
  standOn(place: GroundRings): void;
}

export function createRegionHeights(inner: TerrainAuthority, defs: DefLibrary): RegionHeights {
  const places = new Map<string, GroundRings[]>();
  const waiting = new Map<string, (() => void)[]>();
  const discs = new Map<string, Disc>();

  const inDisc = (body: string, dir: Vec3, stable: boolean): boolean => {
    const { radius } = defs.bodies[body]!;
    for (const d of discs.values()) if (d.body === body && (stable || !d.stable) && v3.angle(d.dir, dir) * radius <= d.radius - MARGIN) return true;
    return false;
  };

  /** The place nearest to a direction among those that reach it. */
  const placeAt = (body: string, dir: Vec3): GroundRings | null => {
    let best: GroundRings | null = null;
    let least = Infinity;
    for (const p of places.get(body) ?? []) {
      const away = v3.angle(p.up, dir);
      if (away >= least) continue;
      const at = p.plane(dir);
      if (at === null || p.ringAt(at.e, at.n) < 0) continue;
      best = p;
      least = away;
    }
    return best;
  };

  /** A direction, brought in to the edge of what a place reaches. */
  const within = (p: GroundRings, dir: Vec3): Vec3 => {
    const at = p.plane(dir);
    if (at !== null && p.ringAt(at.e, at.n) >= 0) return dir;
    const reach = p.entry.half * 3 ** (p.entry.rings - 1) * 0.999;
    const across = v3.addScaled(dir, p.up, -v3.dot(dir, p.up));
    const l = v3.len(across);
    return l < 1e-12 ? p.up : v3.normalize(v3.addScaled(v3.scale(p.up, p.entry.radius), across, reach / l));
  };

  const firm = (p: GroundRings, dir: Vec3): boolean => {
    const at = p.plane(dir);
    if (at === null) return false;
    if (Math.hypot(at.e, at.n) <= (p.entry.firm ?? 0)) return true;
    const sea = defs.bodies[p.entry.body]!.ocean;
    const k = p.ringAt(at.e, at.n);
    return sea !== null && sea !== undefined && k >= 0 && p.heightIn(k, at.e, at.n) + roughness(p, dir) < sea.seaLevel - DEEP;
  };

  /** What the true ground may stand above a place's heights, m. It grows with the distance and has no step. */
  const roughness = (p: GroundRings, dir: Vec3): number => {
    const reach = p.entry.half * 3 ** (p.entry.rings - 1);
    const away = Math.min(reach, v3.angle(p.up, dir) * p.entry.radius);
    return ROUGH + ROUGH_SHARE * 3 * away * (ringSpacing(p.entry.half, 0) / p.entry.half);
  };

  /** Who answers for the ground a step meets; null = the authority. */
  const fine = (body: string, dir: Vec3): GroundRings | null => {
    if (!places.has(body) || (inner.bodyLoaded(body) && inDisc(body, dir, false))) return null;
    const p = placeAt(body, dir);
    return p !== null && (firm(p, dir) || !inner.bodyLoaded(body) || !inner.residency(body, dir).complete) ? p : null;
  };

  /** Who answers for the stable surface. */
  const coarse = (body: string, dir: Vec3): GroundRings | null => {
    if (!places.has(body)) return null;
    if (!inner.bodyLoaded(body)) return placeAt(body, dir);
    return inner.regional?.(body) !== true || inDisc(body, dir, true) ? null : placeAt(body, dir);
  };

  const height = (p: GroundRings, dir: Vec3): number => p.heightAt(within(p, dir))!;

  /** Nothing is known of the ground at a direction: there are places on the body, none reaches it, and the body is not in. */
  const beyond = (body: string, dir: Vec3): boolean => places.has(body) && !inner.bodyLoaded(body) && placeAt(body, dir) === null;
  const top = (body: string): number => inner.elevationRange(body).max;

  const terrain: TerrainAuthority = {
    ...inner,

    bodyLoaded: (body, dir) => inner.bodyLoaded(body) || (dir === undefined ? places.has(body) : placeAt(body, dir) !== null),

    loadBody(body, slot) {
      const all = inner.loadBody(body, slot).then((r) => {
        if (r.ok) discs.delete(slot);
        return r;
      });
      if (places.has(body)) {
        // (Who stands at the place asked for nothing that could fail; the tiles there are asked for again as they are needed.)
        all.catch(() => undefined);
        return Promise.resolve(HERE);
      }
      return new Promise((resolve, reject) => {
        waiting.set(body, [...(waiting.get(body) ?? []), () => resolve(HERE)]);
        all.then(resolve, reject);
      });
    },

    async loadDisc(body, dir, radius, slot, only) {
      const r = await inner.loadDisc(body, dir, radius, slot, only);
      if (!r.ok) return r;
      if (typeof only === 'number') discs.delete(slot);
      else discs.set(slot, { body, dir: v3.normalize(dir), radius, stable: only === 'stable' });
      return r;
    },

    release(slot) {
      discs.delete(slot);
      inner.release(slot);
    },

    // (A promise of memory is made for a body that is here.)
    book: (owner, body, radius, slots) => (inner.bodyLoaded(body) ? (inner.book?.(owner, body, radius, slots) ?? HERE) : HERE),

    standsIn(body, dir) {
      const p = placeAt(body, dir);
      return p !== null && firm(p, dir);
    },

    heightAt(body, dir, lambda) {
      const p = fine(body, dir);
      if (p !== null) return height(p, dir);
      return beyond(body, dir) ? top(body) : inner.heightAt(body, dir, lambda);
    },

    stableHeightAt(body, dir, lambda) {
      const p = coarse(body, dir);
      if (p !== null) return height(p, dir);
      return beyond(body, dir) ? top(body) : inner.stableHeightAt(body, dir, lambda);
    },

    stableSurfaceBoundAt(body, dir, lambda) {
      const p = coarse(body, dir);
      if (p !== null) return roughness(p, dir);
      return beyond(body, dir) ? 0 : inner.stableSurfaceBoundAt(body, dir, lambda);
    },

    stableSurfaceBound(body, lambda) {
      if (inner.bodyLoaded(body) || !places.has(body)) return inner.stableSurfaceBound(body, lambda);
      return Math.max(...places.get(body)!.map((p) => roughness(p, v3.neg(p.up))));
    },

    normalAt(body, dir, baseline) {
      const p = fine(body, dir);
      if (p === null) return beyond(body, dir) ? v3.normalize(dir) : inner.normalAt(body, dir, baseline);
      const { radius } = p.entry;
      const half = Math.max(1, baseline) / 2;
      const across = (a: Vec3): Vec3 => {
        const at = (s: number): Vec3 => {
          const d = v3.normalize(v3.addScaled(dir, a, s / radius));
          return v3.scale(d, radius + height(p, d));
        };
        return v3.sub(at(half), at(-half));
      };
      const n = v3.normalize(v3.cross(across(p.east), across(p.north)));
      return v3.dot(n, dir) < 0 ? v3.neg(n) : n;
    },

    surfaceKind(body, dir): SurfaceKind {
      const p = fine(body, dir);
      if (p === null) return beyond(body, dir) ? 'land' : inner.surfaceKind(body, dir);
      const sea = defs.bodies[body]!.ocean;
      return sea && height(p, dir) < sea.seaLevel ? 'water' : 'land';
    },

    surfaceAt(body, dir): SurfaceDef {
      const p = fine(body, dir);
      if (p === null && !beyond(body, dir)) return inner.surfaceAt(body, dir);
      const id = p?.classAt(within(p, dir)) ?? defs.surfaces.default;
      const surface = defs.surfaces.classes[id];
      if (!surface) throw new Error(`terrain: no surface class "${id}" (data/defs/surfaces.json)`);
      return surface;
    },

    prewarmCollision: (body, dir, radius, most) => (fine(body, dir) === null && !beyond(body, dir) ? inner.prewarmCollision(body, dir, radius, most) : 0),

    rocksNear: (body, dir, radius, least) => (inner.bodyLoaded(body) ? inner.rocksNear(body, dir, radius, least) : []),

    residency(body, dir): TerrainResidency {
      const r = inner.residency(body, dir);
      if (r.complete) return r;
      const p = placeAt(body, dir);
      return p !== null && firm(p, dir) ? { ...r, complete: true } : r;
    },
  };

  return {
    terrain,
    standOn(place) {
      const { body } = place.entry;
      const here = places.get(body);
      if (here) here.push(place);
      else places.set(body, [place]);
      for (const answer of waiting.get(body) ?? []) answer();
      waiting.delete(body);
    },
  };
}
