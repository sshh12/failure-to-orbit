/**
 * THE FOOTAGE FLAGS' LENS AND LIMITS (test API and photo-mode backend; tools/footage): the vertical field of view of
 * the chase and map views, the chase camera's and the map's farthest distances, their exposure floor and
 * compensation, a ground camera for the chase view, and the lens flare, for a cinematic take. The page's flags set
 * some at the start (`&fov=`, `&chasemax=`, `&mapmax=`, `&mapflare=`; settings.ts) and `window.__test.setCinema`
 * changes any of them during the take (a dolly zoom, a telephoto, a pull-back to the planets, a tripod at a pad).
 *
 * PRESENTATION ONLY, NEVER THE SIMULATION: what this module writes is the camera rigs' lens, limits and exposure and
 * the sky's flare switch - never a session, a command, a control, the clock or the warp (`&pilotwarp=0` is the
 * scripted pilot's own option, settings.ts). With no flag and no call nothing here touches the game: the rigs keep
 * their own lens and limits, and the sky's flare switch is never written. (`window.__test` is installed on every
 * page, so the flags are within a player's reach; single-player and presentation only today. Whether `chasemax`,
 * `mapmax` and the anchor stay player-reachable once a network session is the game's is to be decided before then:
 * docs/qa/v2/trailer-platform-feedback.md 5.2.)
 *
 * The flare in the map view: a map pulled back beyond the game's own reach has the star's glare and the lens
 * flare's ghosts over it, so while a map reach of the footage's own is
 * set the map view draws no flare unless asked to (`mapFlare: true`, `&mapflare=1`).
 */
import { MAP_MIN_DISTANCE, type ChaseCinema, type MapCinema } from '@/camera';
import type { CameraState } from '@/core/contracts/render';
import type { CinemaAnchor, CinemaOptions, CinemaState } from '@/core/contracts/testApi';
import { DEG } from '@/core/math/scalar';
import type { AppSettings } from './settings';

/** The field of view a take may ask for, degrees. */
export const CINEMA_FOV_MIN = 1;
export const CINEMA_FOV_MAX = 170;

export interface Cinema {
  /** Change what the options name (null: back to the game's own; absent: unchanged); returns what is in force. */
  set(options: CinemaOptions): CinemaState;
  state(): CinemaState;
  /** Before a frame is drawn: the sky's flare switch for the camera that is drawn (written only once a footage flag concerns the flare). */
  beforeRender(camera: Pick<CameraState, 'kind'>): void;
}

/**
 * The sky feature's parts as the cinema writes them (src/render/sky `SkyParts`: `flare` is read every frame).
 *
 * `flareGain`, the scale of the whole lens flare (absent = 1; 0 = none, 0.15 = a soft glint), IS READ BY NOTHING
 * YET: the sky's side of it is one line of src/render/sky/feature.ts (the trailer bundle's hunk: the halo's term
 * `hood * flareGain`, with `flareGain` a field of `SkyParts` in place of the bundle's cast), and that file holds
 * another change that waits for the user (2026-12-07). Until the hunk lands there, `setCinema({ flareGain })` is
 * kept and stated back by `state()` and changes no pixel.
 */
export interface CinemaSkyParts {
  flare: boolean;
  flareGain?: number;
}

export interface CinemaTargets {
  chase: { setCinema(c: ChaseCinema): void };
  map: { setCinema(c: MapCinema): void };
  sky: { parts: CinemaSkyParts };
}

export function createCinema(settings: Pick<AppSettings, 'fovDeg' | 'chaseMax' | 'mapMax' | 'mapFlare'>, targets: CinemaTargets): Cinema {
  const fovOf = (deg: number): number => Math.min(CINEMA_FOV_MAX, Math.max(CINEMA_FOV_MIN, deg));
  let fov: number | null = settings.fovDeg !== null ? fovOf(settings.fovDeg) : null;
  let chaseMax: number | null = settings.chaseMax;
  let mapMax: number | null = settings.mapMax !== null && settings.mapMax > MAP_MIN_DISTANCE ? settings.mapMax : null;
  let flare: boolean | null = null;
  let mapFlare: boolean | null = settings.mapFlare;
  let minEv: number | null = null;
  let ev: number | null = null;
  // The chase view's ground camera (null: the orbit); handed to the rig only once a take has named one.
  let anchor: CinemaAnchor | null = null;
  let anchorHeld = false;
  // The sky's own switch as the game left it (labs turn it off; the game never does).
  const skyFlare = targets.sky.parts.flare;
  // The flare is written only once a footage flag concerns it: before that the sky's switch is the game's.
  let flareHeld = mapFlare !== null || mapMax !== null;

  const flareOn = (): boolean => flare ?? skyFlare;
  const mapFlareOn = (): boolean => flareOn() && (mapFlare ?? mapMax === null);
  const apply = (): void => {
    const fovY = fov !== null ? fov * DEG : null;
    targets.chase.setCinema({ fovY, maxDistance: chaseMax, minEv100: minEv, exposureCompensation: ev, ...(anchorHeld ? { anchor } : {}) });
    targets.map.setCinema({ fovY, maxDistance: mapMax, minEv100: minEv, exposureCompensation: ev });
  };
  const state = (): CinemaState => ({ fov, chaseMax, mapMax, flare: flareOn(), mapFlare: mapFlareOn(), minEv, ev, flareGain: targets.sky.parts.flareGain ?? 1, ...(anchorHeld ? { anchor: anchor ? { ...anchor } : null } : {}) });
  if (fov !== null || chaseMax !== null || mapMax !== null) apply();

  return {
    set(o) {
      if (o.fov !== undefined) fov = o.fov === null ? null : Number.isFinite(o.fov) ? fovOf(o.fov) : fov;
      if (o.chaseMax !== undefined) chaseMax = o.chaseMax === null ? null : Number.isFinite(o.chaseMax) && o.chaseMax > 0 ? o.chaseMax : chaseMax;
      if (o.mapMax !== undefined) mapMax = o.mapMax === null ? null : Number.isFinite(o.mapMax) && o.mapMax > MAP_MIN_DISTANCE ? o.mapMax : mapMax;
      if (o.flare !== undefined) flare = o.flare;
      if (o.mapFlare !== undefined) mapFlare = o.mapFlare;
      if (o.flareGain !== undefined) targets.sky.parts.flareGain = o.flareGain === null || !Number.isFinite(o.flareGain) ? undefined : Math.max(0, o.flareGain);
      if (o.minEv !== undefined) minEv = o.minEv === null ? null : Number.isFinite(o.minEv) ? o.minEv : minEv;
      if (o.ev !== undefined) ev = o.ev === null ? null : Number.isFinite(o.ev) ? o.ev : ev;
      if (o.anchor !== undefined) {
        // (A ground camera with a place that is not a number is not taken: the one in force stays.)
        const a = o.anchor;
        if (a === null) anchor = null;
        else if (typeof a.bodyId === 'string' && [a.latDeg, a.lonDeg, a.height].every(Number.isFinite)) anchor = { ...a, aim: a.aim ? { ...a.aim } : null };
        anchorHeld = true;
      }
      if (o.flare !== undefined || o.mapFlare !== undefined || o.mapMax !== undefined) flareHeld = true;
      apply();
      return state();
    },
    state,
    beforeRender(camera) {
      if (!flareHeld) return;
      targets.sky.parts.flare = camera.kind === 'map' ? mapFlareOn() : flareOn();
    },
  };
}
