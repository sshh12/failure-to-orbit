/**
 * The menu's camera paths (frontend-ux 3.2, 5.11), as pure functions of the body's pose and
 * the site, so that they run alike in the app, a lab and a unit test.
 *
 *   menuEye       a spectator eye above the dawn terminator of a body: fixed against the body-sun line (not on a
 *                 Kepler orbit, so the composition holds at any time), drifting slowly (yaw and breathing).
 *   transitPath   the menu-to-pad flight: computed in float64 in the SITE BODY'S FIXED FRAME (the pad turns with
 *                 the body; an inertial path would leave it behind), log altitude from the eye to the pad, with a
 *                 hold at `holdAltitude` while a gate is open (a slow orbit of the pad, never a stall).
 *   exposure      what the menu's camera asks of the exposure (`menuExposureHint` per screen, `transitExposure`
 *                 along the dive): the values of `MENU_EXPOSURE`, chosen by looking; the meter exposes a frame for
 *                 its bulk, and the bulk of a menu's backdrop is not its subject.
 *
 * Frames: positions are ROOT metres unless a name says `Fixed` (body-fixed, from the body's centre); the body's
 * `qFixedToRoot` and `rRoot` come from the frame's snapshot.
 */
import type { BodySnapshot } from '@/core/contracts/sim';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';

export interface EyePose {
  positionRoot: Vec3;
  /** View-to-ROOT orientation (the camera looks along its -Z, up is +Y). */
  qViewToRoot: Quat;
}

/** A view-to-ROOT rotation looking from `eye` at `target` with `up` as the screen's up. */
export function lookAt(eye: Vec3, target: Vec3, up: Vec3): Quat {
  const f = v3.normalize(v3.sub(target, eye));
  let r = v3.cross(f, up);
  if (v3.len(r) < 1e-9) r = v3.anyOrthogonal(f);
  r = v3.normalize(r);
  const u = v3.cross(r, f);
  // Columns of the view basis in ROOT: x = r, y = u, z = -f.
  return quat.fromBasis(r, u, v3.scale(f, -1));
}

/**
 * THE HUB'S BACKDROP: THE LIT PLANET AT THE DAWN LINE (lead decision after review 2: nine screens were an arc of
 * light on black). The eye rides along the terminator a little way into the day, as a craft on a dawn-dusk orbit
 * does: the sunlit globe fills the lower part of the free area, the sun stands on the right and rakes the cloud
 * tops, the dawn line runs from the foreground to the limb, and the night falls away at the left edge (under the
 * menu's rail). Its place is taken from the SUN's direction, never from a longitude, so the picture is this one at
 * any time of the universe's day; what turns under it is the globe. The numbers were chosen by looking
 * (tests/browser/menu/explore.spec.ts, "the hub's Earth").
 */
export const MENU_ORBIT = {
  /** Altitude of the eye, m. */
  altitude: 800_000,
  /**
   * How far on the day's side of the dawn line the eye stands, deg of arc on the ground. From the row 3 / 9 / 16 /
   * 24 (`explore-earth-play-day*`): at 3 the night takes two fifths of the globe in view, at 9 the line has left
   * the free area for the rail, from 16 on the light is flat noon. Between the first two: the line in the frame,
   * the low sun on the cloud tops beside it.
   */
  dayDeg: 6,
  /** Where along the dawn line it starts, deg from the equator toward the spin's north, and how fast it rides along it, deg a second. */
  alongDeg: 0,
  rateDegPerS: 0.02,
  /** Where the limb stands in the free area, as a share of its height from the top: on the title and the hub, and behind a reading panel (lower, quieter). */
  limbAt: 0.42,
  limbAtQuiet: 0.66,
  /** Where the dawn line meets the limb, as a share of the free area's width from its left edge. */
  dawnAt: 0.2,
} as const;

export type MenuOrbit = { readonly [K in keyof typeof MENU_ORBIT]: number };

export interface MenuEyeOptions {
  /** Altitude of the eye above the body's surface radius, m. */
  altitude: number;
  /** How far on the day's side of the dawn line the eye stands, deg of arc. */
  dayDeg: number;
  /** Where along the dawn line the eye stands at t = 0, deg from the equator's dawn point toward the spin's north. */
  alongDeg: number;
  /** How fast it rides along the line, deg a second. */
  rateDegPerS: number;
  /** The limb ahead stands this far above the view axis, rad (negative: under it). */
  limbRise: number;
  /** The point where the dawn line meets the limb stands this far right of the view axis, rad (negative: left). */
  dawnRight: number;
  /** Seconds since the menu began (the ride), and whether it runs (less motion stops it). */
  t: number;
  drift: boolean;
}

/**
 * Where the limb and the dawn line go in the picture, as the two angles `menuEye` takes: the limb at
 * `limbAt` of the free area's height, the point where the dawn line meets it at `dawnAt` of its width. `free` is
 * in the viewport's own pixels; `quiet` = a reading panel stands over the free area.
 */
export function menuFraming(free: { x0: number; y0: number; x1: number; y1: number }, viewport: { width: number; height: number }, fovY: number, quiet: boolean, x: MenuOrbit = MENU_ORBIT): { limbRise: number; dawnRight: number } {
  const t = Math.tan(fovY / 2);
  const y = free.y0 + (quiet ? x.limbAtQuiet : x.limbAt) * (free.y1 - free.y0);
  const px = free.x0 + x.dawnAt * (free.x1 - free.x0);
  return { limbRise: Math.atan((1 - (2 * y) / viewport.height) * t), dawnRight: Math.atan((((2 * px) / viewport.width - 1) * t * viewport.width) / viewport.height) };
}

/**
 * The menu eye over the day's side of the dawn line of `body` (radius `radius`): heading along the line with the
 * sun on its right, looking down at the lit globe with the limb and the dawn line where `limbRise` and
 * `dawnRight` put them.
 */
export function menuEye(body: Pick<BodySnapshot, 'rRoot' | 'sunDir' | 'spinRoot'>, radius: number, opts: MenuEyeOptions): EyePose {
  const sun = v3.normalize(body.sunDir);
  const spin = v3.len(body.spinRoot) > 0 ? v3.normalize(body.spinRoot) : v3.new(0, 0, 1);
  // The dawn point of the equator: the terminator point that the spin carries into sunlight.
  let dawn = v3.cross(spin, sun);
  dawn = v3.len(dawn) < 1e-9 ? v3.anyOrthogonal(sun) : v3.scale(v3.normalize(dawn), -1);
  // Along the dawn line toward the spin's north: an eye that heads this way has the sun on its right.
  const north = v3.cross(dawn, sun);
  const along = (opts.alongDeg + (opts.drift ? opts.rateDegPerS * opts.t : 0)) * DEG;
  const onLine = v3.add(v3.scale(dawn, Math.cos(along)), v3.scale(north, Math.sin(along)));
  const ahead = v3.add(v3.scale(dawn, -Math.sin(along)), v3.scale(north, Math.cos(along)));
  const day = opts.dayDeg * DEG;
  const up = v3.add(v3.scale(onLine, Math.cos(day)), v3.scale(sun, Math.sin(day)));
  const sunward = v3.sub(v3.scale(sun, Math.cos(day)), v3.scale(onLine, Math.sin(day)));
  const breathe = opts.drift ? 1 + 0.03 * Math.sin((2 * Math.PI * opts.t) / 40) : 1;
  const r = radius + opts.altitude * breathe;
  const dip = Math.acos(clamp(radius / r, -1, 1));
  // Where the dawn line meets the limb ahead, as a bearing from the heading (negative: on the left, the night's side).
  const meets = Math.asin(clamp(-Math.tan(day) / Math.max(1e-6, Math.tan(dip)), -1, 1));
  // The view's bearing and its pitch under the level, such that this point of the limb (at the bearing `meets`,
  // `dip` under the level) stands at (`dawnRight`, `limbRise`) of the picture with the horizon level: two
  // equations of the pinhole, solved in turn (they settle in a few rounds).
  const tx = Math.tan(opts.dawnRight);
  const ty = Math.tan(opts.limbRise);
  let rel = opts.dawnRight;
  let below = dip + opts.limbRise;
  for (let i = 0; i < 6; i++) {
    const c = Math.cos(rel) * Math.cos(dip);
    below = Math.atan2(Math.sin(dip) + ty * c, c - ty * Math.sin(dip));
    const k = tx * Math.cos(below);
    rel = Math.atan(k) + Math.asin(clamp((tx * Math.tan(dip) * Math.sin(below)) / Math.hypot(1, k), -1, 1));
  }
  const bearing = meets - rel;
  const level = v3.add(v3.scale(ahead, Math.cos(bearing)), v3.scale(sunward, Math.sin(bearing)));
  const dir = v3.sub(v3.scale(level, Math.cos(below)), v3.scale(up, Math.sin(below)));
  const positionRoot = v3.add(body.rRoot, v3.scale(up, r));
  return { positionRoot, qViewToRoot: lookAt(positionRoot, v3.add(positionRoot, dir), up) };
}

export interface TransitPlan {
  /** Body radius at the pad (surface), m. */
  radius: number;
  /** Pad latitude and longitude, deg, and the pad surface's height above `radius`, m. */
  padLatDeg: number;
  padLonDeg: number;
  padHeight: number;
  /** Where the flight starts, body-fixed (m from the body's centre). */
  startFixed: Vec3;
  /** Final camera offset from the pad, in the pad's east/north/up, m (the chase rig's starting pose). */
  endOffsetEnu: Vec3;
  /** Altitude of the holding drift above the pad, m (3 km). */
  holdAltitude: number;
  /** Exposure at the start (the eye's) and at the pad, EV100. */
  startEv: number;
  padEv: number;
  /** Length of the whole path at normal speed, s. */
  duration: number;
  /**
   * Horizontal distance from the pad at the holding altitude, m. When given, the path is the HERO path of the
   * fix round: the ground track is over the pad well above the hold (the camera never looks at the pad
   * sideways through a cloud deck from far away), and at the hold it stands `holdRadius` out along the bearing
   * of `endOffsetEnu` with the pad in view from a few kilometres; the holding drift orbits the pad at that
   * radius. A path that starts at or below the hold (from the briefing's view of the pad) begins exactly at
   * its start pose. Absent = the first path (straight over the pad at the hold).
   */
  holdRadius?: number;
  /** Height above the pad surface the camera looks at when it arrives (the middle of the stack), m; with `holdRadius` only. */
  endLookHeight?: number;
}

/** Above this altitude the hero path is still crossing the globe; below it the camera is over the pad's own ground, m. */
const TRACK_CLOSED_ALTITUDE = 30_000;
/** Share of a low path (one that starts under `TRACK_CLOSED_ALTITUDE`) over which it moves from its start onto its bearing. */
const LOW_START_BLEND = 0.35;

/** East, north and up of a point at (lat, lon), body-fixed. */
function enuFixed(latDeg: number, lonDeg: number): { e: Vec3; n: Vec3; u: Vec3 } {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const u = latLonToDir(lat, lon);
  const e = v3.new(-Math.sin(lon), Math.cos(lon), 0);
  const n = v3.cross(u, e);
  return { e, n, u };
}

const smooth = (x: number): number => {
  const t = clamp(x, 0, 1);
  return t * t * t * (t * (6 * t - 15) + 10);
};

/** Progress 0..1 along the path at which the camera stands at the holding altitude. */
export function holdProgress(plan: TransitPlan): number {
  const { h0, h1 } = altitudes(plan);
  const hHold = Math.max(plan.holdAltitude, h1);
  // The altitude follows h(u) = h0 (h1 / h0)^s(u); invert s(u) = log(hHold / h0) / log(h1 / h0) by bisection.
  const target = Math.log(hHold / h0) / Math.log(h1 / h0);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 50; i++) {
    const mid = 0.5 * (lo + hi);
    if (easeAlt(mid) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** The longest a transit takes from Launch to the pad when nothing but the ground is waited for, s. */
export const TRANSIT_S = 9.5;

/** May a transit still wait at its hold, `elapsed` seconds after Launch, and be down within `TRANSIT_S`? */
export function transitMayWait(plan: TransitPlan, elapsed: number): boolean {
  return elapsed + (1 - holdProgress(plan)) * plan.duration < TRANSIT_S;
}

function altitudes(plan: TransitPlan): { h0: number; h1: number } {
  const padR = plan.radius + plan.padHeight;
  const h0 = Math.max(1, v3.len(plan.startFixed) - padR);
  const h1 = Math.max(1, plan.endOffsetEnu.z);
  return { h0, h1 };
}

/** Altitude progress: an eased start and a slower middle (the cloud deck), as log-altitude fraction 0..1. */
const easeAlt = (u: number): number => smooth(u);

export interface TransitSample {
  /** Body-fixed camera position and the point it looks at, m. */
  positionFixed: Vec3;
  targetFixed: Vec3;
  upFixed: Vec3;
  /** Altitude above the pad surface, m. */
  altitude: number;
}

/** An exposure a camera asks for (`CameraState.exposureHint`): the EV100 to head for and how fast, EV per second. */
export interface ExposureAsk {
  targetEv100: number;
  rateEvPerS: number;
}

/**
 * What the menu's camera asks of the exposure, CHOSEN BY LOOKING (tests/browser/menu/explore.spec.ts saves the
 * rows these were picked from). The meter exposes a frame for its bulk, and
 * the bulk of a menu's backdrop is not its subject: over the night side from the menu orbit it opens up until the
 * sunrise line is a flat white band (EV 0.7), over a dark sea it sits on its floor (EV -6) and a floodlit pad a
 * kilometre away is a white blob.
 */
export const MENU_EXPOSURE = {
  /**
   * The menu orbit (title, Play, the reading screens): the sunlit globe at the dawn line (`MENU_ORBIT`), exposed
   * for its day side. Chosen under look 3 from the row 11.5 / 12.5 / 13.5 / 14.5 and the meter's own
   * (`explore-earth-title-*`): up to 13.5 a cloud deck is one white shape, at 14.5 (and under the meter, which
   * reads about that with the incident-light bound) it has its relief. A fixed value all the same: the meter's
   * moves with how much of the frame a screen leaves to the black of space.
   */
  earthEv: 14,
  /** A site from above while its sun is down: the lights of its towns as points, not as smears (the coast is drawn by the menu). */
  siteNightEv: 0,
  /** One pad while its sun is down (the briefing, the hold): the floodlit apron and stack as a lit stage. */
  padNightEv: 8.5,
  /** The stages drawn apart by night, against the meter's reading: the floodlights stand on the tower, what is lifted above them is in the dark. */
  stagesNightBiasEv: -2.5,
  /** How fast a screen's exposure is taken on, EV per second. */
  rateEvPerS: 2.5,
  /** How fast the dive's exposure moves (no eye adapts this fast; the dive crosses twenty stops in ten seconds). */
  transitRateEvPerS: 6,
  /** The sun is this far under a site's horizon before the menu treats the site as in the night, deg. */
  nightBelowDeg: -6,
  /** By day the dive follows the meter once it reads within this many EV of the pad's sunlit prior (the sunlit ground is in view). */
  dayFollowEv: 3,
} as const;

export type MenuExposure = { readonly [K in keyof typeof MENU_EXPOSURE]: number };

/**
 * The exposure a screen's hero asks for, or null to leave the scene to the meter (every sunlit hero: the craft on
 * its pad, a site or a pad by day). `night` = the sun is down at the hero's site; `meteredEv` = the meter's own
 * reading of the frame (`exposureInfo().targetEv100`), which the exposure never feeds back into; `arriving` =
 * the camera is gliding to this hero, or has reached it and the exposure is not yet on what the screen wants.
 */
export function menuExposureHint(hero: { subject: 'earth' | 'turntable' | 'site' | 'pad' | 'flight'; exploded: boolean }, night: boolean, meteredEv: number, x: MenuExposure = MENU_EXPOSURE, arriving = false): ExposureAsk | null {
  // A screen's change is a cut in subject. While the camera is on its way to a hero, and until the exposure has
  // caught up (`arriving`: the host says when), the exposure is led there at the dive's rate: the meter's own
  // slow stop-down (half a stop a second over the last three stops, so that a splash does not pull the iris:
  // render core, METER2 rule 5) would leave a sunlit craft washed out for six seconds after the hub's dark orbit.
  // Once there a sunlit hero is the meter's again.
  const rateEvPerS = arriving ? x.transitRateEvPerS : x.rateEvPerS;
  const metered = arriving ? { targetEv100: meteredEv, rateEvPerS } : null;
  switch (hero.subject) {
    case 'earth':
      return { targetEv100: x.earthEv, rateEvPerS };
    case 'site':
      return night ? { targetEv100: x.siteNightEv, rateEvPerS } : metered;
    case 'pad':
      return night ? { targetEv100: x.padNightEv, rateEvPerS } : metered;
    case 'turntable':
      return night && hero.exploded ? { targetEv100: meteredEv + x.stagesNightBiasEv, rateEvPerS } : metered;
    case 'flight':
      return null;
  }
}

/** A pad's sunlit prior with the sun overhead: sunny 16 at ISO 100, EV100. */
const PAD_EV_OVERHEAD = 15;
/** The pad's prior while its sun is under `PAD_SUN_MIN_SIN` (twilight, the flood-lit night), EV100. */
const PAD_EV_LOW = 5;
/** The sine of the sun's elevation from which a pad is taken as sunlit (2.9 degrees). */
const PAD_SUN_MIN_SIN = 0.05;

/**
 * A pad's sunlit prior (`TransitPlan.padEv`) for its sun's elevation, deg: SUNNY 16 OF THE LIGHT ON LEVEL GROUND,
 * which falls with the sine of the elevation - 15 with the sun overhead, 14 at 30 degrees, 11.05 at 3.7. The
 * dive's exposure holds this prior until the meter reads within `dayFollowEv` of it (`transitExposure`,
 * `transitPace`). It was 14 + the sine (14.06 at 3.7 degrees, 14.5 at 30): sunny 16 of the sun as it arrives,
 * not of the ground it lights. At dawn the sunlit ground meters 10 to 11, never within three stops of 14, so the
 * dive held 14 down to its hold and went near-black for 1.4 s (B26 of docs/qa/v2/trailer-platform-feedback.md:
 * `?menu=1&menuscenario=trailer-menu-dawn`, the sun 3.7 degrees at Ka Lae). Under 2.9 degrees: `PAD_EV_LOW`.
 */
export function padSunlitEv(sunElevationDeg: number): number {
  const sun = Math.sin(sunElevationDeg * DEG);
  return sun > PAD_SUN_MIN_SIN ? PAD_EV_OVERHEAD + Math.log2(Math.min(1, sun)) : PAD_EV_LOW;
}

/**
 * The exposure of the dive at `altitude` (m above the pad), down to its hold. Below the hold the pad fills the
 * view and the host follows the meter, so that the hand-over lands on the settled exposure (`belowHold`).
 *
 * By day the camera leaves the menu orbit exposed for the night side of the terminator; walking that exposure up
 * over the altitude, or following a meter that still sees the night side, left the sunlit globe WHITE for half the
 * flight. So the dive takes on the pad's sunlit prior (`plan.padEv`) at once (the night side under the first
 * second goes dark, as it does to a camera set for daylight) and follows the meter as soon as it reads the sunlit
 * ground. By night it is exposed as the night screens are: the site's long exposure from high up, the floodlit
 * pad's on the last kilometres; never the meter's, which sees a black sea.
 */
export function transitExposure(plan: Pick<TransitPlan, 'startEv' | 'padEv'> & { startAltitude: number }, altitude: number, night: boolean, meteredEv: number, x: MenuExposure = MENU_EXPOSURE): ExposureAsk {
  const rateEvPerS = x.transitRateEvPerS;
  if (!night) return { targetEv100: meteredEv >= plan.padEv - x.dayFollowEv ? meteredEv : plan.padEv, rateEvPerS };
  const span = (hi: number, lo: number): number => (hi <= lo ? 1 : smooth(Math.log(hi / Math.max(altitude, 1)) / Math.log(hi / lo)));
  const toSite = span(Math.max(plan.startAltitude, NIGHT_SITE_ALTITUDE), NIGHT_SITE_ALTITUDE);
  const toPad = span(NIGHT_SITE_ALTITUDE, NIGHT_PAD_ALTITUDE);
  return { targetEv100: plan.startEv + (x.siteNightEv - plan.startEv) * toSite + (x.padNightEv - x.siteNightEv) * toPad, rateEvPerS };
}

/**
 * Whether the turntable (the Hangar, Choose a craft, the stages apart, the preview of Settings > Graphics) turns by
 * itself. BY NIGHT IT STANDS STILL unless the player turns it (review 2, N-A): while the camera moves, the pad's
 * lamps bloom into flat white discs on the stack, and a camera that stands has small lamp points (the render
 * core's, request shell-menu-9, open: twelve still bearings are its evidence). Less motion stops it at any hour.
 */
export function turntableDrifts(night: boolean, reducedMotion: boolean): boolean {
  return !night && !reducedMotion;
}

/** How many times faster the dive runs along its path while nothing of where it goes is in the picture. */
export const TRANSIT_DARK_PACE = 3;

/**
 * The pace of the dive along its path, as a factor of its own speed. The menu orbit stands over the night side of
 * the dawn line, so the dive's first part crosses a dark globe whatever the hour at the pad: by day until the
 * sunlit side comes into the frame (the meter reads within `dayFollowEv` of the pad's sunlit prior, the same test
 * `transitExposure` makes), by night until the pad itself is in the frame (the wall map and the pad's marker are
 * then on the screen). Seen at the dive's own speed that stretch was three seconds of a black frame (looked at:
 * `explore-shipped-dive-*`); it is flown at `TRANSIT_DARK_PACE`, and the host eases between the two paces.
 */
export function transitPace(plan: Pick<TransitPlan, 'padEv'>, night: boolean, padInFrame: boolean, meteredEv: number, x: MenuExposure = MENU_EXPOSURE): number {
  // With the pad in the frame the dive is never hurried, whatever the meter reads (a pad at dawn reads far under its sunlit prior).
  const dark = !padInFrame && (night || meteredEv < plan.padEv - x.dayFollowEv);
  return dark ? TRANSIT_DARK_PACE : 1;
}

/**
 * THE DIVE TURNS IN, IT DOES NOT CUT. The menu eye looks along the dawn line; the path looks toward the pad, a
 * quarter of the globe to one side. Cut to the path's direction in its first frame, the view showed a part of
 * the globe that nothing had loaded, and that frame took 600 ms (measured twice: frame 0 of 593, the others
 * under 20 ms). Over the dive's first `TRANSIT_TURN_IN_S` seconds the view turns from where the menu looked onto
 * the path's own direction: `transitTurnIn(seconds)` is the share of the turn that is made, 0..1, eased at both
 * ends. The position is the path's from the first frame (the motion bound is unchanged).
 */
export const TRANSIT_TURN_IN_S = 1.6;
export function transitTurnIn(seconds: number): number {
  return smooth(seconds / TRANSIT_TURN_IN_S);
}

/** The exposure of the dive below its hold: the meter's reading, and by night never a longer exposure than the floodlit pad's. */
export function belowHoldExposure(meteredEv: number, night: boolean, x: MenuExposure = MENU_EXPOSURE): number {
  return night ? Math.max(meteredEv, x.padNightEv) : meteredEv;
}

/** By night the dive is on the site's exposure from this altitude down, and on the pad's from the second, m. */
const NIGHT_SITE_ALTITUDE = 150_000;
const NIGHT_PAD_ALTITUDE = 3_000;

/**
 * The camera at progress `u` (0..1) of the path, body-fixed. `holdAngle` (rad) turns the camera about the pad's
 * up axis during the holding drift (0 outside it).
 */
export function transitSample(plan: TransitPlan, u: number, holdAngle = 0): TransitSample {
  const { h0, h1 } = altitudes(plan);
  const s = easeAlt(u);
  const altitude = h0 * Math.pow(h1 / h0, s);
  const pad = enuFixed(plan.padLatDeg, plan.padLonDeg);
  const padR = plan.radius + plan.padHeight;
  const padFixed = v3.scale(pad.u, padR);
  const startDir = v3.normalize(plan.startFixed);
  const hero = plan.holdRadius !== undefined;
  const hHold = Math.max(plan.holdAltitude, h1);
  // The ground track closes in as the altitude falls (fraction of the log descent), so the pad stays ahead. The
  // hero path has closed it by TRACK_CLOSED_ALTITUDE; one that starts lower moves off its start over its first part.
  let f: number;
  if (!hero) f = smooth(clamp(s * 1.15, 0, 1));
  else {
    const sClosed = h0 > TRACK_CLOSED_ALTITUDE ? Math.log(h0 / TRACK_CLOSED_ALTITUDE) / Math.log(h0 / h1) : 0;
    f = sClosed > 0 ? smooth(clamp(s / sClosed, 0, 1)) : smooth(clamp(u / LOW_START_BLEND, 0, 1));
  }
  const angle = Math.acos(clamp(v3.dot(startDir, pad.u), -1, 1));
  let dir: Vec3;
  if (angle < 1e-9) dir = pad.u;
  else {
    const axis = v3.normalize(v3.cross(startDir, pad.u));
    dir = quat.rotate(quat.fromAxisAngle(axis, angle * f), startDir);
  }
  let offset: Vec3;
  if (!hero) {
    // Near the pad the camera moves onto the chase pose's bearing (east/north offset), turned by the hold angle.
    const near = smooth((Math.log(h0) - Math.log(altitude)) / (Math.log(h0) - Math.log(h1)) * 1.6 - 0.6);
    offset = v3.add(v3.scale(pad.e, plan.endOffsetEnu.x * near), v3.scale(pad.n, plan.endOffsetEnu.y * near));
  } else {
    // Out along the end pose's bearing: nothing above the closed track, `holdRadius` at the hold, the end pose's
    // own distance at the end (each stretch in log altitude); taken on as the start is left behind (f).
    const endR = Math.hypot(plan.endOffsetEnu.x, plan.endOffsetEnu.y);
    const top = Math.max(TRACK_CLOSED_ALTITUDE, hHold * 4);
    const r = altitude >= hHold ? plan.holdRadius! * smooth(clamp(Math.log(top / altitude) / Math.log(top / hHold), 0, 1)) : plan.holdRadius! + (endR - plan.holdRadius!) * smooth(clamp(Math.log(hHold / altitude) / Math.log(hHold / h1), 0, 1));
    const bearing = endR > 1e-6 ? v3.add(v3.scale(pad.e, plan.endOffsetEnu.x / endR), v3.scale(pad.n, plan.endOffsetEnu.y / endR)) : pad.e;
    offset = v3.scale(bearing, r * f);
    if (h0 <= TRACK_CLOSED_ALTITUDE) {
      // A low start is already over the pad's ground: its own horizontal place is part of what the hold turns,
      // so a path that begins AT the hold drifts about the pad from its first frame.
      const startH = v3.sub(plan.startFixed, v3.scale(pad.u, v3.dot(plan.startFixed, pad.u)));
      offset = v3.add(v3.scale(startH, 1 - f), offset);
      dir = pad.u;
    }
  }
  const turned = holdAngle !== 0 ? quat.rotate(quat.fromAxisAngle(pad.u, holdAngle), offset) : offset;
  const over = v3.add(v3.scale(dir, padR + altitude), turned);
  // Look ahead at the pad; high up, at a point ahead on the track so the horizon stays in frame. The hero path
  // ends looking at the middle of the stack.
  const arrive = hero && plan.endLookHeight !== undefined ? smooth(clamp(Math.log(hHold / Math.min(altitude, hHold)) / Math.log(hHold / h1), 0, 1)) : 0;
  const look = v3.add(padFixed, v3.scale(pad.u, altitude * 0.15 * (1 - arrive) + (plan.endLookHeight ?? 0) * arrive));
  const up = v3.normalize(over);
  return { positionFixed: over, targetFixed: look, upFixed: up, altitude };
}

/** A body-fixed point to ROOT, with the body's pose of the frame. */
export const fixedToRoot = (body: Pick<BodySnapshot, 'rRoot' | 'qFixedToRoot'>, p: Vec3): Vec3 => v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, p));
/**
 * The path's own motion bound between two of its points (m, body-fixed): the length of the path from progress
 * `u0` at hold angle `a0` to `u1` at `a1`, as the sum of `steps` chords along the progress and along the
 * holding drift. A camera that stands on the path in both frames moved at most this much (triangle
 * inequality); a camera that left it (a cut, a jump at a hand-over) moved more.
 */
export function transitPathLength(plan: TransitPlan, u0: number, a0: number, u1: number, a1: number, steps = 8): number {
  let length = 0;
  let prev = transitSample(plan, u0, a0).positionFixed;
  for (let i = 1; i <= steps; i++) {
    const u = u0 + ((u1 - u0) * i) / steps;
    const a = a0 + ((a1 - a0) * i) / steps;
    const alongU = transitSample(plan, u, a0 + ((a1 - a0) * (i - 1)) / steps).positionFixed;
    const next = transitSample(plan, u, a).positionFixed;
    length += v3.len(v3.sub(alongU, prev)) + v3.len(v3.sub(next, alongU));
    prev = next;
  }
  return length;
}

/** A ROOT point to body-fixed. */
export const rootToFixed = (body: Pick<BodySnapshot, 'rRoot' | 'qFixedToRoot'>, p: Vec3): Vec3 => quat.rotateInv(body.qFixedToRoot, v3.sub(p, body.rRoot));

/**
 * The point of the hero path at its hold, body-fixed: `holdRadius` out from the pad along the bearing of
 * `endOffsetEnu`, at the holding altitude. The briefing's view of the pad stands here, so the transit that
 * follows begins where the player already is.
 */
export function holdPointFixed(plan: Pick<TransitPlan, 'radius' | 'padLatDeg' | 'padLonDeg' | 'padHeight' | 'endOffsetEnu' | 'holdAltitude' | 'holdRadius'>, holdAngle = 0): Vec3 {
  const pad = enuFixed(plan.padLatDeg, plan.padLonDeg);
  const endR = Math.hypot(plan.endOffsetEnu.x, plan.endOffsetEnu.y);
  const bearing = endR > 1e-6 ? v3.add(v3.scale(pad.e, plan.endOffsetEnu.x / endR), v3.scale(pad.n, plan.endOffsetEnu.y / endR)) : pad.e;
  const offset = v3.scale(bearing, plan.holdRadius ?? 0);
  const turned = holdAngle !== 0 ? quat.rotate(quat.fromAxisAngle(pad.u, holdAngle), offset) : offset;
  return v3.add(v3.scale(pad.u, plan.radius + plan.padHeight + plan.holdAltitude), turned);
}

/** The pad's surface point, body-fixed, and its east, north and up there. */
export function padFrameFixed(radius: number, latDeg: number, lonDeg: number, height: number): { position: Vec3; e: Vec3; n: Vec3; u: Vec3 } {
  const f = enuFixed(latDeg, lonDeg);
  return { position: v3.scale(f.u, radius + height), ...f };
}

/** The eye pose of a transit sample in ROOT, for this frame's body pose. */
export function transitPose(body: Pick<BodySnapshot, 'rRoot' | 'qFixedToRoot'>, sample: TransitSample): EyePose {
  const positionRoot = fixedToRoot(body, sample.positionFixed);
  const target = fixedToRoot(body, sample.targetFixed);
  const up = quat.rotate(body.qFixedToRoot, sample.upFixed);
  return { positionRoot, qViewToRoot: lookAt(positionRoot, target, up) };
}
