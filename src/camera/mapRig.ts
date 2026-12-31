/**
 * Map rig (mode 'map', kind 'map'): detaches from the vessel and orbits a focus body or vessel.
 *
 * - Distance is measured from the focus SURFACE (the body radius, 0 for a vessel) and spans
 *   MAP_MIN_DISTANCE (100 km) .. the distance that shows every orbit of the bodies in view and the craft's own, and MAP_MAX_DISTANCE (2e9 m) at
 *   least (a footage take may set another, `setCinema`), with exponential zoom (each wheel step multiplies it) smoothed in log
 *   space. Everything is float64 in the ROOT frame: at 2e9 m the eye still resolves sub-millimetre offsets from the focus.
 * - Orientation: azimuth about ROOT +Z (the root body's pole), elevation above the ROOT equator plane.
 * - Focus changes arrive through CameraInput.focusBodyId / focusVesselId (the app fills them from
 *   MapUpdateResult.focus). The pivot glides over FOCUS_SECONDS with the C-infinity smooth step from where the eye
 *   looks now - a focus, or a place on the way of a glide not yet done - to the new focus, and the distance eases to
 *   the new focus's default. Both ends are followed where they move meanwhile: under warp they move far. A focus
 *   that is gone is left by such a glide too, from where it was last.
 * - THE MAP OPENS ON WHERE THE CRAFT IS (flight-view round, 2026-12-08; until then the rig kept the focus of its
 *   first opening for the rest of the flight - the Earth on the pad - and the map showed the Earth while the
 *   craft orbited or stood on the Moon). At every opening the rig takes `mapFraming` (mapFraming.ts): the body
 *   whose sphere of influence the followed craft is in, at the distance and from the direction that hold the
 *   craft's whole current orbit (its landed place, or its trajectory to the next sphere's edge) with the body.
 *   WHAT THE PILOT CHOSE HERSELF ON THE MAP - a focus (double click on a body or a craft), a zoom (the wheel,
 *   Page Up / Down, Num + / -), a turn of the view (a drag, the arrow keys), `setOrbit` - IS HERS WHILE THE
 *   CRAFT STAYS IN THAT SPHERE: kept while the map is open and at every reopening, each of the three for
 *   itself (a zoom alone keeps the framing's focus and direction; a new focus drops the zoom chosen for the
 *   old one). IT IS LET GO WHEN THE CRAFT CHANGES SPHERE (or the view follows another craft): the map then
 *   frames the new sphere, gliding there over FOCUS_SECONDS if it is open at that moment. The map's framing
 *   is taken once at each opening and at each change of sphere, never on its own while the map stays open:
 *   the view does not drift with the craft.
 * - Presentation: fill light 0.005 of the sun (night sides readable) and an exposure floor (minEv100).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { approach, fallbackBodyId, lookRotation, slerpDir, smoothBlend, vesselComRoot, type FlightCameraRig } from './cameraMath';
import { mapFraming, type MapFraming } from './mapFraming';

export const MAP_MIN_DISTANCE = 1e5;
/** The eye stays above the highest ground of a body, m over the largest radius of its shape. */
const EYE_ABOVE = 2.5e4;
/** The farthest distance in a system that is no larger. */
export const MAP_MAX_DISTANCE = 2e9;
export const MAP_FILL_LIGHT = 0.005;
export const MAP_MIN_EV100 = 9;
export const MAP_FOCUS_SECONDS = 1.1;
const MAX_ELEVATION = 89.5 * DEG;
/** Where the eye stands until something says better. */
const FIRST_AZIMUTH = -90 * DEG;
const FIRST_ELEVATION = 25 * DEG;

export interface MapRigOptions {
  defs: DefLibrary;
  fovY?: number;
  /** Exposure floor reported in CameraState.minEv100 (default MAP_MIN_EV100). */
  minEv100?: number;
  /** Width by height of the picture, asked every frame: what must fit an upright one must fit its width. Without it the height counts. */
  aspect?: () => number;
}

/**
 * Footage (`&fov=`, `&mapmax=`, `window.__test.setCinema`): the map's lens and its farthest distance from the focus
 * surface (in place of MAP_MAX_DISTANCE) for a take; null = the rig's own, undefined = unchanged.
 */
export interface MapCinema {
  fovY?: number | null;
  maxDistance?: number | null;
  /** Footage: exposure floor in place of the map's own (null = the map's own). */
  minEv100?: number | null;
  /** Footage: exposure compensation, EV (null = 0). */
  exposureCompensation?: number | null;
}

export type MapFocus = { kind: 'body'; id: string } | { kind: 'vessel'; id: string };

/** A focus, and where it was last, from the body it is at. */
interface Seen {
  readonly focus: MapFocus;
  bodyId: string;
  off: Vec3;
}

/**
 * What the pilot chose herself on the map, and the sphere she chose it in (`sphereKey`): each part is kept while
 * the craft stays there (null = not chosen: the framing's).
 */
export interface MapOwnChoice {
  readonly sphere: string;
  readonly focus: MapFocus | null;
  /** Log of the distance from the focus surface. */
  readonly logDistance: number | null;
  readonly orbit: { azimuth: number; elevation: number } | null;
}

/** The sphere a choice belongs to: the followed craft and the body whose sphere it is in ('' with no craft in view). */
export function sphereKey(s: SimSnapshot): string {
  const v = followedVesselOf(s);
  return v ? `${v.id}|${v.bodyId}` : '';
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const dirOf = (azimuth: number, elevation: number): Vec3 => {
  const c = Math.cos(elevation);
  return { x: c * Math.cos(azimuth), y: c * Math.sin(azimuth), z: Math.sin(elevation) };
};

export function createMapRig(opts: MapRigOptions): FlightCameraRig & {
  readonly focus: MapFocus | null;
  /** Distance from the focus surface, m. */
  readonly distance: number;
  /** What the pilot chose herself and still holds (null: nothing; the map frames where the craft is). */
  readonly ownChoice: MapOwnChoice | null;
  setOrbit(azimuth: number, elevation: number, distance: number): void;
  /** Let go of all she chose: the map glides back to the view it opens with. */
  resetView(): void;
  /** Footage: change the field of view and the farthest distance during a take (a zoom-out past the limit eases back inside it). */
  setCinema(c: MapCinema): void;
  readonly fovY: number;
  readonly maxDistance: number;
} {
  const defs = opts.defs;
  const fovDefault = opts.fovY ?? 50 * DEG;
  let fovY = fovDefault;
  let maxDistance = MAP_MAX_DISTANCE;
  /** Footage's own limit (setCinema), or null: `farthest`. */
  let cineMax: number | null = null;
  const minEv100 = opts.minEv100 ?? MAP_MIN_EV100;
  // Footage exposure (setCinema): absent, the map's own floor and no compensation.
  let cineMinEv: number | null = null;
  let cineComp = 0;

  /** The height of the field in which a round thing fits the picture. */
  const fitting = (): number => {
    const aspect = opts.aspect?.() ?? 1;
    return aspect > 0 && aspect < 1 ? 2 * Math.atan(Math.tan(fovY / 2) * aspect) : fovY;
  };

  let focus: MapFocus | null = null;
  let seen: Seen | null = null;
  let logDist = Math.log(1e7);
  let logDistTarget = logDist;
  let azimuth = FIRST_AZIMUTH;
  let elevation = FIRST_ELEVATION;
  /** On the way to `focus`: what was presented when it began, the pivot as shares of what the eye was leaving. */
  let glide: { from: { seen: Seen; share: number }[]; fromEyeDistance: number; fromDir: Vec3; t: number } | null = null;
  let resetAsked = false;
  let pendingOrbit: { azimuth: number; elevation: number; distance: number } | null = null;
  /** The sphere (`sphereKey`) of the last activation or update. */
  let sphereSeen: string | null = null;
  /** The pilot's own choice (see the header); its parts are filled as she makes them. */
  let own: { sphere: string; focus: MapFocus | null; logDistance: number | null; orbit: { azimuth: number; elevation: number } | null } | null = null;
  const ownChoice = (s: SimSnapshot): NonNullable<typeof own> => (own ??= { sphere: sphereKey(s), focus: null, logDistance: null, orbit: null });

  const surfaceRadius = (f: MapFocus): number => (f.kind === 'body' ? (defs.bodies[f.id]?.radius ?? 0) : 0);
  const setDir = (d: Vec3): void => {
    azimuth = Math.atan2(d.y, d.x);
    elevation = clamp(Math.asin(clamp(d.z, -1, 1)), -MAX_ELEVATION, MAX_ELEVATION);
  };
  /** The framing of the craft's sphere when `f` is that sphere's body (else null: a focus the pilot chose elsewhere). */
  const framingOf = (s: SimSnapshot, f: MapFocus): MapFraming | null => {
    const fr = f.kind === 'body' ? mapFraming(defs, s, fitting()) : null;
    return fr && fr.bodyId === f.id ? fr : null;
  };

  /** Focus position in ROOT; a vessel or body that disappeared yields null. */
  const focusPos = (s: SimSnapshot, f: MapFocus): Vec3 | null => {
    if (f.kind === 'body') return s.bodies.find((b) => b.id === f.id)?.rRoot ?? null;
    const v = s.vessels.find((x) => x.id === f.id);
    return v ? vesselComRoot(v) : null;
  };

  const lookAt = (s: SimSnapshot, f: MapFocus): Seen => ({ focus: f, bodyId: f.kind === 'body' ? f.id : '', off: v3.zero() });

  /** Where a focus is, or would be had it stayed where it was last. */
  const placeOf = (s: SimSnapshot, it: Seen): Vec3 => {
    const at = focusPos(s, it.focus);
    if (at && it.focus.kind === 'vessel') it.bodyId = s.vessels.find((v) => v.id === it.focus.id)!.bodyId;
    const body = s.bodies.find((b) => b.id === it.bodyId)?.rRoot ?? v3.zero();
    if (!at) return v3.add(body, it.off);
    it.off = v3.sub(at, body);
    return at;
  };

  /** From where the orbits of all bodies and the craft's own fit the picture, whichever body is in focus. */
  const farthest = (s: SimSnapshot, f: MapFocus): number => {
    const orbits = new Map(s.bodies.map((b) => [b.id, b.orbit]));
    const reach = (id: string): number => {
      let sum = 0;
      for (let b: string | null = id, guard = 0; b !== null && guard < 16; b = defs.bodies[b]?.parent ?? null, guard++) {
        const o = orbits.get(b);
        if (o && o.period !== null) sum += o.p / (1 - o.e);
      }
      return sum;
    };
    const at = f.kind === 'body' ? f.id : s.vessels.find((v) => v.id === f.id)?.bodyId;
    let most = 0;
    for (const b of s.bodies) most = Math.max(most, reach(b.id));
    const craft = mapFraming(defs, s, fitting());
    if (craft) most = Math.max(most, reach(craft.bodyId) + craft.reach);
    return Math.max(MAP_MAX_DISTANCE, (1.1 * (most + (at ? reach(at) : 0))) / Math.sin(fitting() / 2));
  };

  /**
   * A distance that frames the focus: the craft's sphere's body by its framing (`mapFraming`), another body
   * with 1.6 radii about it, a vessel with its surroundings.
   */
  const defaultDistance = (s: SimSnapshot, f: MapFocus): number => {
    if (f.kind === 'vessel') return clamp(2e6, MAP_MIN_DISTANCE, maxDistance);
    const fr = framingOf(s, f);
    if (fr) return clamp(fr.distance, MAP_MIN_DISTANCE, maxDistance);
    const R = defs.bodies[f.id]?.radius ?? 1e6;
    return clamp(2.4 * 1.6 * R - R, MAP_MIN_DISTANCE, maxDistance);
  };

  /** Where the eye looks, from which side and how far off (during a glide, on its way from where the glide began). */
  const presented = (s: SimSnapshot, at: Seen): { pivot: Vec3; dir: Vec3; eyeDistance: number } => {
    const pos = placeOf(s, at);
    const dir = dirOf(azimuth, elevation);
    const eyeDistance = surfaceRadius(at.focus) + Math.exp(logDist);
    if (!glide) return { pivot: pos, dir, eyeDistance };
    const k = smoothBlend(glide.t);
    const start = glide.from.reduce((sum, f) => v3.addScaled(sum, v3.sub(placeOf(s, f.seen), pos), f.share), v3.zero());
    return {
      pivot: v3.addScaled(pos, start, 1 - k),
      dir: slerpDir(glide.fromDir, dir, k),
      eyeDistance: glide.fromEyeDistance + (eyeDistance - glide.fromEyeDistance) * k,
    };
  };

  /** The eye that goes with a craft low over a body stays above the ground: seen from within, the body hides nothing and is not there. */
  const aboveGround = (s: SimSnapshot, eye: Vec3): Vec3 => {
    for (const b of s.bodies) {
      const def = defs.bodies[b.id];
      if (!def) continue;
      const least = (def.shape?.equatorialRadius ?? def.radius) + EYE_ABOVE;
      const r = v3.dist(eye, b.rRoot);
      if (r > 0 && r < least) return v3.addScaled(b.rRoot, v3.sub(eye, b.rRoot), least / r);
    }
    return eye;
  };

  /** Glide from what is presented now, itself perhaps on its way, to `next`. */
  const glideTo = (s: SimSnapshot, next: MapFocus): void => {
    if (seen) {
      const now = presented(s, seen);
      const k = glide ? smoothBlend(glide.t) : 1;
      const from = [...(glide?.from ?? []).map((f) => ({ seen: f.seen, share: f.share * (1 - k) })), { seen, share: k }].filter((f) => f.share > 0);
      logDist = Math.log(clamp(now.eyeDistance - surfaceRadius(next), MAP_MIN_DISTANCE, maxDistance));
      glide = { from, fromEyeDistance: now.eyeDistance, fromDir: now.dir, t: 0 };
    }
    focus = next;
    seen = lookAt(s, next);
  };

  const setFocus = (s: SimSnapshot, next: MapFocus): boolean => {
    if (focus && focus.kind === next.kind && focus.id === next.id) return false;
    if (focusPos(s, next) === null) return false;
    glideTo(s, next);
    logDistTarget = Math.log(defaultDistance(s, next));
    return true;
  };

  /** The view that the map opens with, glided to; the side from which the pilot looks stays hers where she chose one. */
  const reframe = (s: SimSnapshot, fr: MapFraming | null): void => {
    glideTo(s, { kind: 'body', id: fr ? fr.bodyId : fallbackBodyId(defs, s) });
    logDistTarget = Math.log(defaultDistance(s, focus!));
    if (!own?.orbit) setDir(fr ? fr.dir : dirOf(FIRST_AZIMUTH, FIRST_ELEVATION));
  };

  return {
    mode: 'map',
    kind: 'map',
    get focus() {
      return focus;
    },
    get distance() {
      return Math.exp(logDist);
    },
    get ownChoice() {
      return own;
    },
    get fovY() {
      return fovY;
    },
    get maxDistance() {
      return maxDistance;
    },
    isAvailable: () => true,
    resetView() {
      own = null;
      resetAsked = true;
    },
    setOrbit(az, el, dist) {
      pendingOrbit = { azimuth: az, elevation: el, distance: dist };
    },
    setCinema(c) {
      if (c.fovY !== undefined) fovY = c.fovY !== null && Number.isFinite(c.fovY) && c.fovY > 0 && c.fovY < Math.PI ? c.fovY : fovDefault;
      if (c.maxDistance !== undefined) {
        cineMax = c.maxDistance !== null && Number.isFinite(c.maxDistance) && c.maxDistance > MAP_MIN_DISTANCE ? c.maxDistance : null;
        maxDistance = cineMax ?? MAP_MAX_DISTANCE;
      }
      if (c.minEv100 !== undefined) cineMinEv = c.minEv100 !== null && Number.isFinite(c.minEv100) ? c.minEv100 : null;
      if (c.exposureCompensation !== undefined) cineComp = c.exposureCompensation !== null && Number.isFinite(c.exposureCompensation) ? c.exposureCompensation : 0;
    },
    activate(from, s) {
      const key = sphereKey(s);
      // A choice made in another sphere (or of another craft) is let go: the map opens on where the craft is now.
      if (own && own.sphere !== key) own = null;
      sphereSeen = key;
      glide = null;
      resetAsked = false;
      if (own?.focus && focusPos(s, own.focus) === null) own.focus = own.logDistance = null;
      const ownFocus = own?.focus ?? null;
      const framing = mapFraming(defs, s, fitting());
      // Without a craft in view (the menu, a spectator) the map opens on the body at the render root.
      focus = ownFocus ?? (framing ? { kind: 'body', id: framing.bodyId } : { kind: 'body', id: fallbackBodyId(defs, s) });
      seen = lookAt(s, focus);
      maxDistance = cineMax ?? farthest(s, focus);
      const fr = framingOf(s, focus);
      logDistTarget = own?.logDistance != null ? clamp(own.logDistance, Math.log(MAP_MIN_DISTANCE), Math.log(maxDistance)) : Math.log(defaultDistance(s, focus));
      // The view manager's blend carries the eye from the previous view to this one (log-polar about the craft).
      logDist = logDistTarget;
      if (own?.orbit) {
        azimuth = own.orbit.azimuth;
        elevation = own.orbit.elevation;
      } else if (fr) {
        setDir(fr.dir);
      } else if (from) {
        // A focus of her own without a turn of her own: on the ray through the previous eye.
        const rel = v3.sub(from.positionRoot, focusPos(s, focus)!);
        if (v3.len(rel) > 1) setDir(v3.normalize(rel));
      }
    },
    update(s: SimSnapshot, input: CameraInput, realDt: number): CameraState {
      const key = sphereKey(s);
      const changed = sphereSeen !== null && key !== sphereSeen;
      // The craft changed sphere (or the view follows another craft) while the map is open: what she chose is let go
      // and the map glides to the new sphere's framing.
      if (changed && own && own.sphere !== key) own = null;
      const lost = !focus || focusPos(s, focus) === null;
      // (The zoom she chose was for what is gone.)
      if (lost && own) own.focus = own.logDistance = null;
      if (lost || changed || resetAsked) {
        const fr = mapFraming(defs, s, fitting());
        if (fr || lost || resetAsked) {
          reframe(s, fr);
          if (!glide) logDist = logDistTarget;
        }
      }
      sphereSeen = key;
      resetAsked = false;
      maxDistance = cineMax ?? farthest(s, focus!);
      const askedFocus: MapFocus | null = input.focusVesselId ? { kind: 'vessel', id: input.focusVesselId } : input.focusBodyId ? { kind: 'body', id: input.focusBodyId } : null;
      if (askedFocus && setFocus(s, askedFocus)) {
        // Her focus; the zoom she chose was for the one before.
        const o = ownChoice(s);
        o.focus = focus;
        o.logDistance = null;
      }

      azimuth -= input.yaw;
      elevation = clamp(elevation - input.pitch, -MAX_ELEVATION, MAX_ELEVATION);
      const turned = input.yaw !== 0 || input.pitch !== 0;
      const zoomed = input.zoom > 0 && Number.isFinite(input.zoom) && input.zoom !== 1;
      if (zoomed) logDistTarget += Math.log(input.zoom);
      const placed = pendingOrbit !== null;
      if (pendingOrbit) {
        azimuth = pendingOrbit.azimuth;
        elevation = clamp(pendingOrbit.elevation, -MAX_ELEVATION, MAX_ELEVATION);
        logDistTarget = logDist = Math.log(clamp(pendingOrbit.distance, MAP_MIN_DISTANCE, maxDistance));
        pendingOrbit = null;
      }
      logDistTarget = clamp(logDistTarget, Math.log(MAP_MIN_DISTANCE), Math.log(maxDistance));
      if (turned || placed) ownChoice(s).orbit = { azimuth, elevation };
      if (zoomed || placed) ownChoice(s).logDistance = logDistTarget;
      logDist += (logDistTarget - logDist) * approach(realDt, glide ? 0.35 : 0.14);

      if (glide) glide.t += Math.max(0, realDt) / MAP_FOCUS_SECONDS;
      if (glide && glide.t >= 1) glide = null;
      const { pivot, dir, eyeDistance } = presented(s, seen!);
      const at = focus!;

      const asked = v3.addScaled(pivot, dir, eyeDistance);
      const eye = aboveGround(s, asked);
      const qViewToRoot = lookRotation(eye === asked ? v3.neg(dir) : v3.normalize(v3.sub(pivot, eye)), v3.unitZ());
      return {
        mode: 'map',
        kind: 'map',
        positionRoot: eye,
        qViewToRoot: quat.normalize(qViewToRoot),
        fovY,
        insideVesselId: null,
        focusVesselId: at.kind === 'vessel' ? at.id : null,
        focusBodyId: at.kind === 'body' ? at.id : null,
        exposureCompensation: cineComp,
        minEv100: cineMinEv ?? minEv100,
        fillLight: MAP_FILL_LIGHT,
      };
    },
  };
}
