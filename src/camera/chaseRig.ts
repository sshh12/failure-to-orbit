/**
 * Chase rig (mode 'chase', kind 'external'): orbits the active vessel's centre of mass.
 *
 * Reference frame (the "level" of the camera): up = the local vertical of the body whose sphere of influence
 * the vessel is in (away from its centre), so that body is always below the camera; the azimuth follows the
 * navball mode:
 *  - surface: measured from local north;
 *  - orbit:   measured from the horizontal part of the orbital velocity, so the camera keeps its place
 *    relative to the track around the orbit.
 * A change of navball mode re-expresses the azimuth (the view does not move). A change of body (leaving or
 * entering a sphere of influence) keeps the camera's angles and swings it to them in the new body's frame over
 * CHASE_BODY_BLEND_SECONDS with the C-infinity smooth step.
 *
 * Framing. The camera's elevation is the reference elevation plus the player's
 * pitch. The reference elevation keeps the body in the frame where the geometry allows it
 * (`chaseReferenceElevation`): near the body the view runs along the horizon with the limb below the vehicle
 * (12 degrees of elevation, as on the pad); as the vessel climbs away the camera rises over it, so that the
 * body stays in the lower part of the picture behind the vehicle. A body that has become a disc (far out: the
 * Earth from beyond 16,000 km, the Moon from beyond 4,500 km) is put beside the vehicle, in the lower left of
 * the frame, by rolling the default view (`chaseReferenceRoll`): straight below the vehicle is where a flight
 * display's instruments are, and a small disc there is hidden. The roll belongs to the default framing: it
 * eases out when the player turns or tilts the camera, whose frame is then level again. In orbit mode the default azimuth puts the eye on the sunward side of the vessel, CHASE_SUN_OFFSET
 * off the sun's line: the vehicle is lit and the sun is behind the camera, not a starburst over the vehicle;
 * it follows the sun around the orbit (once per revolution) until the player turns the camera. On a surface
 * the default azimuth is the vessel's (behind the nose; from starboard while it stands), except at a launch
 * pad with a flame trench: there the eye stands CHASE_TRENCH_OFFSET off the trench's axis, on the side the
 * sun lights and clear of the umbilical tower, so that the two jets of exhaust the trench throws out are
 * seen from the side, left and right of the vehicle, not end-on behind it. The distance is the
 * default distance for the vessel as it is now (`chaseAutoDistance`: the vehicle's
 * `cameras.chase.defaultDistance`, or less for what is left of it after staging) times the player's zoom.
 *
 * THE SUBJECT IS WHAT THE CRAFT IS AT THIS MOMENT (flight-view round, 2026-12-08: under parachutes the camera framed
 * the capsule alone and no canopy was in any of the mission's pictures). With canopies out the look point is the
 * centre of the sphere that holds the craft and its canopies as they are drawn, and the default distance grows by
 * that sphere's radius over the craft's own (chaseSubject.ts), both eased by a critically damped spring (about
 * 1.5 s: in as the canopies open, across from the drogues to the mains, back at the splash when they collapse).
 * THE SUBJECT FITS THE FREE AREA OF THE PICTURE (flight-view round 2: round 1's fixed lift pushed the reefed mains
 * out of the top of the frame): the page says where its flight display leaves the picture free (`freeArea`: for the
 * HUD the rectangle between its top plates and its bottom housing, read from its own layout at any window size and
 * UI scale), the picture's axis - the subject's centre - is set at that rectangle's centre by the lens shift
 * (CameraState.lensShift) and the default distance is the one from which the subject's sphere stands inside it with
 * CHASE_FREE_MARGIN (chaseSubject.ts `chaseFreeFrame`, `chaseFitDistance`). The craft alone keeps its framing of
 * always (the default distance, no lens shift: `chaseFreeWeight` 0); a subject from twice its radius on is framed
 * in the free area; between, the two are blended, so the spring's ease is the framing's. The farthest distance
 * grows with the subject. The player's zoom stays a factor on the default distance and her turn the angles about
 * the look point.
 *
 * The player's input always wins and persists: yaw, pitch and zoom are kept as the azimuth, the offset from
 * the reference elevation and the factor on the default distance, through view switches (cockpit, map and
 * back), navball modes, staging and spheres of influence; only another active vessel starts from the defaults.
 * `resetView()` returns to them.
 *
 * Distance limits (`chaseDistanceLimits`): those the vessel's one craft states (`CraftSnapshot.chase`), the
 * nearest never inside 1.05 x the bounding radius; an assembly of several craft and a snapshot without craft
 * blocks use multiples of the bounding radius: default 2.4 r, min 1.15 r, max 60 r. When the limits move past
 * the camera (a dock makes the vessel larger) the camera travels inside them over about a second: its distance
 * never steps.
 *
 * Terrain: with a TerrainProvider the eye stays `clearance` metres above the collision surface (or above the
 * sea where the body has an ocean); without one, above the body's datum sphere (and its sea level).
 */
import type { NavballMode } from '@/core/contracts/controls';
import type { DefLibrary, SiteStructureDef } from '@/core/contracts/defs';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { CinemaAnchor } from '@/core/contracts/testApi';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { craftsOf } from '@/core/access/snapshotAccess';
import { v3, type Vec3 } from '@/core/math/vec3';
import { approach, bodyById, bodyDef, enuAt, followedVessel, lookRotation, slerpDir, smoothBlend, vesselComRoot, type FlightCameraRig } from './cameraMath';
import { chaseEntryTarget, chaseExtent, chaseFit, chaseFitDistance, chaseFreeFrame, chaseFreeRect, chaseFreeWeight, chaseSubject, SubjectSpring, type ChaseFreeArea } from './chaseSubject';

export interface ChaseRigOptions {
  defs: DefLibrary;
  terrain?: TerrainProvider;
  /** Vertical field of view, rad (55 deg). */
  fovY?: number;
  /** Minimum eye height above the ground, m (2.5). */
  clearance?: number;
  /** Elevation of the camera above the horizontal plane near a body, rad (12 deg). */
  elevation?: number;
  /**
   * Keep the vessel's body in the frame and, in orbit mode, the sun behind the camera by default (default
   * true). False pins the framing of before: `elevation` at every altitude, the azimuth from the vessel's nose.
   */
  frameBody?: boolean;
  /**
   * At a launch pad with a flame trench, look from CHASE_TRENCH_OFFSET off the trench's axis by default
   * (default true). Needs `frameBody`. False: from the vessel's starboard side, as before.
   */
  padView?: boolean;
  /**
   * Default distance in radii of the vessel about its centre of mass (default CHASE_DISTANCE_PER_RADIUS),
   * never more than the vehicle's `cameras.chase.defaultDistance`. Infinity: always the vehicle's default.
   */
  distanceRadii?: number;
  /**
   * On a switch from another flight view start behind that view's direction (default false: the rig keeps the
   * placement the player left it with; the view manager blends the switch either way).
   */
  startBehindPreviousView?: boolean;
  /**
   * The free area of the picture now (chaseSubject.ts `ChaseFreeArea`): where the page's flight display leaves the
   * picture free (the HUD: `HudImpl.freeArea`). Asked every frame; null: the whole picture is free. A rig GIVEN this
   * function frames by THE FLIGHT's LAW (chaseSubject.ts): the craft's box with what it is doing, fitted in the free
   * area at every moment, and in an entry from outside its wake; a rig without it frames as before the law (the
   * craft alone at its default distance, canopies in the whole picture) - the labs' and the calibration's rigs.
   */
  freeArea?: () => ChaseFreeArea | null;
}

/** Seconds over which the framing follows a change of the free area (a resize, the HUD shown or hidden). */
export const CHASE_FREE_SECONDS = 0.4;
/**
 * THE ENTRY's VIEW (the lead's item 3 of 2026-12-15; mission-pictures review 1, fault 2: at peak g the default camera
 * stood in the capsule's wake and the frame was the trail's white). While the craft has an entry's sheath (its
 * `aero.plasmaIntensity`, the effects' own driver of it: `chaseEntryTarget`) the default view stands AHEAD OF IT AND
 * TO THE SIDE: CHASE_ENTRY_ANGLE off its air-relative velocity, on the sun's side, CHASE_ENTRY_RISE above the plane of
 * the velocity and the horizontal - the heat shield's glow and the first lengths of the trail both in frame, the
 * ground under them, as a tracking camera takes an entry. The share of that view eases in and out over
 * CHASE_ENTRY_SECONDS (a smooth step on an eased share: no cut, no kink). The player's turn of the camera stays hers:
 * the view she takes hold of is the one on screen.
 */
export const CHASE_ENTRY_ANGLE = 65 * DEG;
export const CHASE_ENTRY_RISE = 20 * DEG;
export const CHASE_ENTRY_SECONDS = 2.5;

/**
 * Footage (`&fov=`, `&chasemax=`, `window.__test.setCinema`): the chase view's lens and the farthest distance (in
 * place of the craft's `chase.maxDistance`, never inside the nearest) for a take; null = the rig's own, undefined =
 * unchanged.
 */
export interface ChaseCinema {
  fovY?: number | null;
  maxDistance?: number | null;
  /** Footage: exposure floor reported in CameraState.minEv100 (an operator's iris for sun-in-frame takes); null = none. */
  minEv100?: number | null;
  /** Footage: exposure compensation, EV (positive = brighter); null = 0. */
  exposureCompensation?: number | null;
  /**
   * Footage: the camera standing on the ground (CinemaAnchor: a tripod at a press site, a tracking mount) in place
   * of the orbit about the vessel; null = the orbit. The orbit's own state is kept and resumes when it is let go.
   */
  anchor?: CinemaAnchor | null;
}

/** Seconds over which the ground under an anchored eye follows refinements of the terrain (no step in the view). */
const CHASE_ANCHOR_GROUND_SECONDS = 0.6;

/** Seconds of the swing when the reference body changes (sphere of influence) or the view is reset. */
export const CHASE_BODY_BLEND_SECONDS = 3;
/** @deprecated The navball modes share their vertical since the body framing: a mode change needs no blend. Kept for importers. */
export const CHASE_FRAME_BLEND_SECONDS = 1.6;
/** Default distance in radii of the vessel about its centre of mass: a vessel fills about three fifths of the frame's height. */
export const CHASE_DISTANCE_PER_RADIUS = 3.2;
/**
 * Time constant with which the default distance follows a change of the vessel's size (staging, a dock), s,
 * and with which a camera that the limits have moved past (a dock) travels inside them.
 */
export const CHASE_AUTO_SECONDS = 0.8;
/** A camera on its way inside limits that moved past it has arrived within this share of its distance (a tenth of a pixel across the frame). */
const CHASE_LIMIT_REACHED = 1e-4;
/** Default azimuth in orbit mode: the eye this far off the sun's line on the sunward side of the vessel, rad. */
export const CHASE_SUN_OFFSET = 35 * DEG;
/** The default azimuth follows the sun with this time constant (s) and at most this rate (rad/s). */
export const CHASE_SUN_SECONDS = 2.5;
export const CHASE_SUN_RATE = 15 * DEG;
/** Below this horizontal share of the sun's direction (the sun near the zenith or the nadir) the azimuth is left where it is. */
const CHASE_SUN_HORIZONTAL = 0.2;
/** The limb of a body lies this share of the half field of view from the frame's centre (below it in a level view). */
export const CHASE_LIMB_BELOW = 0.36;
/** The same for a disc in the rolled default view: it clears the vehicle. */
export const CHASE_DISC_OFF = 0.72;
/** Roll of the default view for a small disc, rad: the body is this far round from straight below, to the left. */
export const CHASE_DISC_ROLL = 65 * DEG;
/** Angular radius from which the roll comes in, and the one from which it is whole, rad. */
export const CHASE_DISC_FROM = 16 * DEG;
export const CHASE_DISC_FULL = 6 * DEG;
/** Time constant of the roll, s. */
export const CHASE_ROLL_SECONDS = 0.6;
/**
 * Models of a pad's flame trench (`SiteStructureDef.model`): the exhaust leaves the pad both ways along its
 * heading (the vfx finds it the same way: `trenchModels` in data/defs/visuals/plumes.json).
 */
export const CHASE_TRENCH_MODELS: readonly string[] = ['pad.flameTrench'];
/** At a pad with a flame trench the default view stands this far off the trench's axis, rad. */
export const CHASE_TRENCH_OFFSET = 70 * DEG;
/** ...and not within this of the direction in which the tower that serves the vessel stands, rad. */
export const CHASE_TOWER_CLEAR = 50 * DEG;
/** The pad's default view holds within this distance of the pad, m: on it and through the first minute of a launch. */
export const CHASE_PAD_RANGE = 12_000;
const MAX_ELEVATION = 89 * DEG;

type RefMode = 'surface' | 'orbit';

/**
 * The camera's azimuth reference for a navball mode. Relative to a target the vessel is flown in orbit, and
 * the camera keeps its place relative to the track as in orbit mode: a reference that turned with the line
 * to a passing target would swing the view round the vessel.
 */
const refModeOf = (mode: NavballMode): RefMode => (mode === 'surface' ? 'surface' : 'orbit');

/** Reference frame -> ROOT. Frame axes: X = azimuth zero, Y = Z x X, Z = up (away from the vessel's body). */
export function chaseReferenceFrame(s: SimSnapshot, v: VesselSnapshot, mode: RefMode): Quat {
  const body = bodyById(s, v.bodyId);
  const { n, u } = enuAt(v.r, body.qFixedToRoot);
  if (mode === 'orbit') {
    const h = v3.reject(v.v, u);
    const speed = v3.len(h);
    // Azimuth zero = the horizontal part of the orbital velocity; north where there is none (a radial fall).
    if (speed > 1e-3 && speed > 1e-6 * v3.len(v.v)) {
      const x = v3.scale(h, 1 / speed);
      return quat.fromBasis(x, v3.cross(u, x), u);
    }
  }
  return quat.fromBasis(n, v3.cross(u, n), u);
}

/**
 * Compass heading (rad, clockwise from north) of the flame trench of the launch pad nearest to the vessel
 * within CHASE_PAD_RANGE; null where there is no pad that near, or it has no trench.
 */
export function chaseTrenchHeading(defs: DefLibrary, s: SimSnapshot, v: VesselSnapshot): number | null {
  const trench = padStructures(defs, s, v)?.find((x) => CHASE_TRENCH_MODELS.includes(x.model));
  return trench ? trench.headingDeg * DEG : null;
}

/** What stands on the launch pad nearest to the vessel within CHASE_PAD_RANGE; null where there is none. */
function padStructures(defs: DefLibrary, s: SimSnapshot, v: VesselSnapshot): readonly SiteStructureDef[] | null {
  const body = bodyById(s, v.bodyId);
  const radius = bodyDef(defs, v.bodyId).radius;
  const fixed = quat.rotateInv(body.qFixedToRoot, v.r);
  let best: { d: number; structures: readonly SiteStructureDef[] } | null = null;
  for (const site of Object.values(defs.sites)) {
    if (site.bodyId !== v.bodyId) continue;
    for (const pad of padsOf(site)) {
      const at = padLocationOf(site, pad.id);
      const elevation = typeof at.padElevation === 'number' ? at.padElevation : 0;
      const d = v3.dist(fixed, v3.scale(latLonToDir(at.latDeg * DEG, at.lonDeg * DEG), radius + elevation));
      if (d < CHASE_PAD_RANGE && (!best || d < best.d)) best = { d, structures: pad.structures };
    }
  }
  return best?.structures ?? null;
}

/** Offset direction (from the target to the eye) for azimuth / elevation in a reference frame. */
function offsetDir(frame: Quat, azimuth: number, elevation: number): Vec3 {
  const c = Math.cos(elevation);
  return quat.rotate(frame, { x: c * Math.cos(azimuth), y: c * Math.sin(azimuth), z: Math.sin(elevation) });
}

function anglesOf(frame: Quat, dirRoot: Vec3): { azimuth: number; elevation: number } {
  const d = quat.rotateInv(frame, dirRoot);
  return { azimuth: Math.atan2(d.y, d.x), elevation: Math.asin(Math.max(-1, Math.min(1, d.z))) };
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

/**
 * The distance limits of the chase camera about a vessel, m, from the snapshot alone: the
 * chase distances its craft state (`CraftSnapshot.chase`) combined with the vessel's bounding radius, never a
 * vehicle definition, so an assembly and a design that is not in the library are framed correctly.
 *  - One craft: its own distances, the nearest never inside 1.05 radii of the vessel.
 *  - Several craft (an assembly): no craft's distances were chosen for the whole, so the frame comes from
 *    the bounding radius: 2.4 radii by default, from 1.15 radii out to 60, or out to the farthest distance a
 *    craft aboard allows when that is farther. A craft's default and nearest distance are not read: they
 *    frame that craft as it was launched (two docked capsules that each state their launch stack's 140 m
 *    are 10 m across, and are shown from 2.4 radii, not from 140 m).
 * `defs` is not read; the parameter stays for the callers of the earlier signature.
 */
export function chaseDistanceLimits(_defs: DefLibrary, v: VesselSnapshot): { def: number; min: number; max: number } {
  const r = Math.max(0.5, v.boundingRadius);
  const crafts = craftsOf(v);
  if (crafts.length === 1) {
    const chase = crafts[0]!.chase;
    const min = Math.max(chase.minDistance, 1.05 * r);
    const max = Math.max(min, chase.maxDistance);
    return { def: clamp(chase.defaultDistance, min, max), min, max };
  }
  let max = 60 * r;
  for (const c of crafts) max = Math.max(max, c.chase.maxDistance);
  return { def: 2.4 * r, min: 1.15 * r, max };
}

/**
 * Radius of the vessel about its centre of mass, m: the sphere there that holds the envelope cylinder
 * (`PartDef.bounds`) of every part. Null when no part has one (placeholder parts): the caller falls back to
 * `VesselSnapshot.boundingRadius`, which is about the VES origin and so up to twice as large.
 */
export function vesselRadiusAboutCom(defs: DefLibrary, v: VesselSnapshot): number | null {
  let radius = -1;
  for (const p of v.parts) {
    const b = defs.parts[p.def]?.bounds;
    if (!b) continue;
    // Part-frame point (0, y, 0) in VES, minus the centre of mass; the cylinder's rim is hypot(half, radius) from its centre.
    const mid = v3.add(p.localPos, quat.rotate(p.localRot, { x: 0, y: 0.5 * (b.yMax + b.yMin), z: 0 }));
    radius = Math.max(radius, v3.dist(mid, v.comLocal) + Math.hypot(0.5 * (b.yMax - b.yMin), b.radius));
  }
  return radius < 0 ? null : radius;
}

/**
 * Default chase distance for the vessel as it is now, m: the vehicle's `cameras.chase.defaultDistance` (set
 * for the whole stack on the pad), or CHASE_DISTANCE_PER_RADIUS radii of what is left of it when that is
 * nearer, inside the vehicle's limits. A capsule is not left as a few pixels at the stack's 140 m.
 */
export function chaseAutoDistance(defs: DefLibrary, v: VesselSnapshot, radii = CHASE_DISTANCE_PER_RADIUS): number {
  const lim = chaseDistanceLimits(defs, v);
  const r = vesselRadiusAboutCom(defs, v);
  return r === null || !Number.isFinite(radii) ? lim.def : clamp(Math.min(lim.def, radii * r), lim.min, lim.max);
}

const wrapAngle = (a: number): number => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/**
 * Elevation of the chase camera above the horizontal plane that keeps a body of angular radius
 * `angularRadius` (rad, seen from the vessel) in a frame of vertical field of view `fovY`, the vehicle at its
 * centre. Near the body (the limb less than `base` + CHASE_LIMB_BELOW of the half field under the horizontal)
 * it is `base`: the view along the horizon. Higher up the camera rises so that the limb stays CHASE_LIMB_BELOW
 * of the half field from the centre. `side` (0..1) is the share of the roll of `chaseReferenceRoll` that is
 * applied: with it the limb moves out to CHASE_DISC_OFF of the half field, clear of the vehicle. Continuous in
 * both arguments.
 */
export function chaseReferenceElevation(angularRadius: number, fovY: number, base = 12 * DEG, side = 0): number {
  const half = fovY / 2;
  const rho = clamp(angularRadius, 0, Math.PI / 2);
  const limb = half * (CHASE_LIMB_BELOW + (CHASE_DISC_OFF - CHASE_LIMB_BELOW) * clamp(side, 0, 1));
  return clamp(Math.max(base, Math.PI / 2 - rho - limb), -MAX_ELEVATION, MAX_ELEVATION);
}

/**
 * Roll of the default chase view about its axis for a body of angular radius `angularRadius`, rad: 0 while
 * the body is a horizon or a large disc (the frame is level), CHASE_DISC_ROLL for a small disc, which then
 * stands to the lower left of the vehicle instead of straight below it.
 */
export function chaseReferenceRoll(angularRadius: number): number {
  const t = clamp((CHASE_DISC_FROM - angularRadius) / (CHASE_DISC_FROM - CHASE_DISC_FULL), 0, 1);
  return CHASE_DISC_ROLL * t * t * (3 - 2 * t);
}

export interface ChaseRig extends FlightCameraRig {
  /**
   * Place the camera: azimuth and elevation (rad) in the reference frame and the distance (m). Counts as the
   * player's input: it persists like a drag and a zoom.
   */
  setOrbit(azimuth: number, elevation: number, distance: number): void;
  /** Back to the default framing (azimuth behind the vessel, the reference elevation, the default distance), in a smooth swing. */
  resetView(): void;
  readonly distance: number;
  /** The player's part of the placement: pitch = offset from the reference elevation (rad), zoom = factor on the default distance. */
  readonly offsets: { azimuth: number; pitch: number; zoom: number };
  /** True until the player turns the camera (or `setOrbit` places it): the azimuth is the default one and follows it. */
  readonly autoAzimuth: boolean;
  /** Roll of the view about its axis now, rad (0 once the player has turned or tilted the camera). */
  readonly roll: number;
  /**
   * The framed subject now (eased): the look point's offset from the centre of mass (ROOT axes) and the factor on the
   * default distance (under the law: the default distance over that of the craft's box alone).
   */
  readonly subject: { offset: Vec3; factor: number };
  /** Footage: change the field of view and the farthest distance during a take (a camera beyond a lowered limit travels inside it). */
  setCinema(c: ChaseCinema): void;
  readonly fovY: number;
}

export function createChaseRig(opts: ChaseRigOptions): ChaseRig {
  const defs = opts.defs;
  const fovDefault = opts.fovY ?? 55 * DEG;
  let fovY = fovDefault;
  // Footage exposure (setCinema): absent, the camera state is the game's own.
  let cineMinEv: number | null = null;
  let cineComp = 0;
  // Footage ground camera (setCinema anchor; null: the orbit), the ground under its eye (m above the datum, eased
  // over terrain refinements) and the direction it was taken at (a move of the eye beyond 50 m takes it anew).
  let anchor: CinemaAnchor | null = null;
  let anchorGround = Number.NaN;
  let anchorDir: Vec3 | null = null;
  // The field of view the last frame was framed with: a footage lens change (`setCinema`) is only a lens change
  // for a camera the player has placed (its elevation stays), while the default framing follows it.
  let framedFovY = fovY;
  // The footage override of the farthest distance (null: the craft's own).
  let maxOverride: number | null = null;
  /** The distance limits about the vessel, with the footage override of the farthest one. */
  const limitsOf = (v: VesselSnapshot): { def: number; min: number; max: number } => {
    const lim = chaseDistanceLimits(defs, v);
    if (maxOverride === null) return lim;
    const max = Math.max(lim.min, maxOverride);
    return { def: clamp(lim.def, lim.min, max), min: lim.min, max };
  };
  const clearance = opts.clearance ?? 2.5;
  const baseElevation = opts.elevation ?? 12 * DEG;
  const frameBody = opts.frameBody ?? true;
  const padView = frameBody && (opts.padView ?? true);
  const distanceRadii = opts.distanceRadii ?? CHASE_DISTANCE_PER_RADIUS;

  let initialised = false;
  let vesselId = '';
  let refMode: RefMode = 'surface';
  let refBody = '';
  let azimuth = 0;
  // The azimuth is the default one (and follows the sun in orbit mode) until the player turns the camera.
  let autoAzimuth = true;
  // The default view may roll (a small disc beside the vehicle) until the player turns or tilts the camera.
  let autoRoll = true;
  let roll = 0;
  // The player's offset from the reference elevation and factor on the default distance.
  let pitch = 0;
  let zoom = 1;
  let distance = 0;
  // The default distance the camera is at, following `chaseAutoDistance` over about a second (staging).
  let autoDistance = 0;
  // What the craft is now (chaseSubject.ts: with canopies out, the capsule and its canopies), eased by a spring.
  const subject = new SubjectSpring();
  // The craft's own radius the subject's factor multiplies (chaseSubject's `vesselRadius`).
  let subjectBase = 1;
  // The free area's framing (lens shift and the fitting tangent; under the law the rectangle's centre and half-extents),
  // eased over CHASE_FREE_SECONDS; null before the first frame.
  let free: { sx: number; sy: number; tan: number; cx: number; cy: number; hw: number; hh: number } | null = null;
  const radiusOf = (v: VesselSnapshot): number => vesselRadiusAboutCom(defs, v) ?? v.boundingRadius;
  // THE FLIGHT's LAW (chaseSubject.ts): a rig given the free area fits the craft's box with what it is doing in it.
  const law = opts.freeArea !== undefined;
  // The fit, eased: the look point's move in the picture's plane (offset.x right, offset.y up, m) and the distance (factor).
  const fit = new SubjectSpring();
  // The look point's offset from the centre of mass under the law (ROOT), as last framed; null otherwise.
  let lawOffset: Vec3 | null = null;
  // The picture's aspect (from the last free area stated; a hidden HUD states none).
  let aspect = 16 / 9;
  // The entry's share of the default view (eased) and the side it is taken from (chosen as it begins).
  let entryShare = 0;
  let entrySide = 0;
  // The fit of the craft's box alone, for `subject.factor` under the law.
  let aloneDistance = 1;
  // Swing from a placement that was (direction to the eye and frame, ROOT, frozen) to the current one, progress 0..1.
  let swing: { dir: Vec3; frame: Quat; t: number; seconds: number } | null = null;
  let pendingOrbit: { azimuth: number; elevation: number; distance: number } | null = null;
  let pendingReset = false;
  // The last placement handed out (for the start of a swing).
  let lastDir: Vec3 | null = null;
  let lastFrame: Quat | null = null;
  let whole = true;

  const angularRadius = (v: VesselSnapshot): number => {
    const r = v3.len(v.r);
    const radius = bodyDef(defs, v.bodyId).radius;
    return r > radius ? Math.asin(radius / r) : Math.PI / 2;
  };
  const referenceElevation = (s: SimSnapshot, v: VesselSnapshot, fov = fovY): number =>
    frameBody ? chaseReferenceElevation(angularRadius(v), fov, baseElevation, roll / CHASE_DISC_ROLL) : baseElevation;

  /**
   * Azimuth of the eye on the sunward side of the vessel, CHASE_SUN_OFFSET off the sun's line on the side
   * nearer to `near`; null where the sun stands too close to the vertical to give a side.
   */
  const sunAzimuth = (s: SimSnapshot, v: VesselSnapshot, frame: Quat, near: number): number | null => {
    const local = quat.rotateInv(frame, bodyById(s, v.bodyId).sunDir);
    if (Math.hypot(local.x, local.y) < CHASE_SUN_HORIZONTAL) return null;
    const sun = Math.atan2(local.y, local.x);
    const a = sun + CHASE_SUN_OFFSET;
    const b = sun - CHASE_SUN_OFFSET;
    return Math.abs(wrapAngle(a - near)) <= Math.abs(wrapAngle(b - near)) ? a : b;
  };

  /**
   * Azimuth of the default view at a launch pad with a flame trench (surface frame: from north towards
   * west): CHASE_TRENCH_OFFSET off the trench's axis, which gives four places; of those the one the sun
   * stands most behind, never one within CHASE_TOWER_CLEAR of a tower that serves the vessel (it would be
   * between the camera and the vehicle; some pads have it east of the vessel and some west), and with no sun to
   * choose by the one nearest to `near`. Null where no pad with a trench is near.
   */
  const padAzimuth = (s: SimSnapshot, v: VesselSnapshot, frame: Quat, near: number): number | null => {
    const heading = chaseTrenchHeading(defs, s, v);
    if (heading === null) return null;
    const flat = (dirRoot: Vec3): { azimuth: number; share: number } => {
      const d = quat.rotateInv(frame, dirRoot);
      return { azimuth: Math.atan2(d.y, d.x), share: Math.hypot(d.x, d.y) };
    };
    const sun = flat(bodyById(s, v.bodyId).sunDir);
    // (A structure that says how far the vehicle stands from it serves it.)
    const towers = (padStructures(defs, s, v) ?? []).filter((x) => typeof x.params?.['vehicleDistance'] === 'number').map((x) => Math.atan2(-x.offsetEnu[0], x.offsetEnu[1]));
    let best = near;
    let bestScore = -Infinity;
    // (A compass heading turns from north towards east, the frame's azimuth from north towards west.)
    for (const axis of [-heading, -heading + Math.PI]) {
      for (const side of [-1, 1]) {
        const a = axis + side * CHASE_TRENCH_OFFSET;
        let score = sun.share * Math.cos(a - sun.azimuth) + 0.05 * Math.cos(a - near);
        if (towers.some((t) => Math.abs(wrapAngle(a - t)) < CHASE_TOWER_CLEAR)) score -= 4;
        if (score > bestScore) {
          bestScore = score;
          best = a;
        }
      }
    }
    return best;
  };

  /**
   * Azimuth of the default view: behind the nose when it is not vertical, else facing the ventral side; at
   * a launch pad with a flame trench off the trench's axis; in orbit mode the sunward side nearest to that.
   */
  const defaultAzimuth = (s: SimSnapshot, v: VesselSnapshot, frame: Quat): number => {
    const byNose = noseAzimuth(s, v, frame);
    if (!frameBody) return byNose;
    if (refMode === 'orbit') return sunAzimuth(s, v, frame, byNose) ?? byNose;
    return padView ? (padAzimuth(s, v, frame, byNose) ?? byNose) : byNose;
  };

  const noseAzimuth = (s: SimSnapshot, v: VesselSnapshot, frame: Quat): number => {
    // Standing on a surface (on the pad, landed) a vertical vessel is seen from its starboard side instead: a
    // launch site's umbilical tower stands off the ventral side, and looking through its lattice hides the
    // vehicle.
    const nose = quat.rotate(v.q, v3.unitY());
    const up = quat.rotate(frame, v3.unitZ());
    let h = v3.reject(v3.neg(nose), up);
    const standing = v.situation === 'prelaunch' || v.situation === 'landed';
    if (v3.len(h) < 0.2) h = v3.reject(quat.rotate(v.q, standing ? v3.unitX() : v3.new(0, 0, -1)), up);
    if (v3.len(h) < 1e-6) h = quat.rotate(frame, v3.unitX());
    return anglesOf(frame, v3.normalize(h)).azimuth;
  };

  /** The free area's framing now, eased (`snap`: at once). */
  const stepFree = (realDt: number, snap: boolean): void => {
    const area = opts.freeArea?.() ?? null;
    if (area && area.width > 0 && area.height > 0) aspect = area.width / area.height;
    const f = chaseFreeFrame(area, fovY);
    const r = chaseFreeRect(area);
    if (!free || snap) {
      free = { sx: f.shift[0], sy: f.shift[1], tan: f.tan, cx: r.cx, cy: r.cy, hw: r.hw, hh: r.hh };
      return;
    }
    const k = approach(realDt, CHASE_FREE_SECONDS);
    const e = (a: number, b: number): number => a + (b - a) * k;
    free = { sx: e(free.sx, f.shift[0]), sy: e(free.sy, f.shift[1]), tan: e(free.tan, f.tan), cx: e(free.cx, r.cx), cy: e(free.cy, r.cy), hw: e(free.hw, r.hw), hh: e(free.hh, r.hh) };
  };

  /**
   * The entry's view (CHASE_ENTRY_ANGLE ahead of the air-relative velocity, to the side `entrySide`, CHASE_ENTRY_RISE
   * up), ROOT, from the craft to the eye; null without an air-relative velocity.
   */
  const entryDir = (s: SimSnapshot, v: VesselSnapshot, frame: Quat): Vec3 | null => {
    const air = v.aero?.airVelocity;
    const speed = air ? v3.len(air) : 0;
    if (!air || !(speed > 1)) return null;
    const ahead = v3.scale(air, 1 / speed);
    const up = quat.rotate(frame, v3.unitZ());
    let side = v3.cross(up, ahead);
    if (v3.len(side) < 1e-3) side = v3.reject(quat.rotate(frame, v3.unitX()), ahead);
    side = v3.normalize(side);
    if (entrySide === 0) {
      const sun = v3.dot(bodyById(s, v.bodyId).sunDir, side);
      entrySide = sun < 0 ? -1 : 1;
    }
    side = v3.scale(side, entrySide);
    // Up, square to the velocity (the side is square to both).
    let lift = v3.reject(up, ahead);
    lift = v3.len(lift) > 1e-6 ? v3.normalize(lift) : v3.cross(ahead, side);
    const lateral = v3.add(v3.scale(side, Math.cos(CHASE_ENTRY_RISE)), v3.scale(lift, Math.sin(CHASE_ENTRY_RISE)));
    return v3.normalize(v3.add(v3.scale(ahead, Math.cos(CHASE_ENTRY_ANGLE)), v3.scale(lateral, Math.sin(CHASE_ENTRY_ANGLE))));
  };

  /** The default view's direction under the law: the orbit's direction, with the entry's view blended in by its share. */
  const lawDir = (s: SimSnapshot, v: VesselSnapshot, frame: Quat, orbitDir: Vec3): Vec3 => {
    if (!(entryShare > 0) || !autoAzimuth || pitch !== 0) return orbitDir;
    const e = entryDir(s, v, frame);
    return e ? slerpDir(orbitDir, e, smoothBlend(entryShare)) : orbitDir;
  };

  /** The orientation of a view along `dir` (from the look point to the eye) with the frame's vertical and the roll. */
  const viewOf = (dir: Vec3, frame: Quat, rollNow: number): Quat => {
    const level = lookRotation(v3.neg(dir), quat.rotate(frame, v3.unitZ()));
    return rollNow === 0 ? level : quat.normalize(quat.mul(level, quat.fromAxisAngle(v3.unitZ(), rollNow)));
  };

  /** The law's fit for a view `q` now (chaseSubject.ts `chaseExtent`, `chaseFit`), and the fit of the craft alone. */
  const fitNow = (s: SimSnapshot, v: VesselSnapshot, frame: Quat, q: Quat): { tx: number; ty: number; d: number } => {
    const active = v.id === s.activeVesselId;
    const ext = chaseExtent(defs, v, {
      radarAltitude: active ? s.readouts.altitudeRadar : null,
      up: quat.rotate(frame, v3.unitZ()),
      entryShare,
      airDir: v.aero && v3.len(v.aero.airVelocity) > 1 ? v3.normalize(v.aero.airVelocity) : null,
    });
    const rect = { cx: free?.cx ?? 0, cy: free?.cy ?? 0, hw: free?.hw ?? 1, hh: free?.hh ?? 1 };
    aloneDistance = chaseFit(ext.points.slice(0, 8), [], q, fovY, aspect, rect, ext.size).d;
    return chaseFit(ext.points, ext.spheres, q, fovY, aspect, rect, ext.size);
  };
  /**
   * The default distance for the subject as it is eased now: the craft alone at `autoDist` (its framing of always),
   * a subject from twice its radius on at the distance that fits it in the free area, blended between.
   */
  const defaultDistance = (autoDist: number): number => {
    const w = chaseFreeWeight(subject.factor);
    const alone = autoDist * subject.factor;
    if (w <= 0 || !free) return alone;
    const fit = chaseFitDistance(subjectBase * subject.factor, free.tan);
    return Math.exp((1 - w) * Math.log(alone) + w * Math.log(fit));
  };

  const init = (s: SimSnapshot, v: VesselSnapshot): void => {
    vesselId = v.id;
    refMode = refModeOf(s.navball.mode);
    refBody = v.bodyId;
    swing = null;
    lastDir = null;
    lastFrame = null;
    pitch = 0;
    zoom = 1;
    autoAzimuth = true;
    autoRoll = true;
    roll = frameBody ? chaseReferenceRoll(angularRadius(v)) : 0;
    autoDistance = chaseAutoDistance(defs, v, distanceRadii);
    // A craft first seen under its canopies is framed with them at once.
    const cs = chaseSubject(defs, v, radiusOf(v));
    subject.reset(cs);
    subjectBase = cs.vesselRadius;
    stepFree(0, true);
    distance = defaultDistance(autoDistance);
    azimuth = defaultAzimuth(s, v, chaseReferenceFrame(s, v, refMode));
    if (law) {
      // A craft first seen is framed by the law at once (in an entry, from the entry's view).
      entrySide = 0;
      entryShare = chaseEntryTarget(v);
      const frame = chaseReferenceFrame(s, v, refMode);
      const dir = lawDir(s, v, frame, offsetDir(frame, azimuth, referenceElevation(s, v)));
      const f = fitNow(s, v, frame, viewOf(dir, frame, roll));
      fit.reset({ offset: { x: f.tx, y: f.ty, z: 0 }, factor: f.d });
      distance = Math.max(f.d, chaseDistanceLimits(defs, v).min);
    }
    initialised = true;
  };

  const groundRadius = (s: SimSnapshot, v: VesselSnapshot, eyeRoot: Vec3): { centre: Vec3; radius: number } => {
    const body = bodyById(s, v.bodyId);
    const def = bodyDef(defs, v.bodyId);
    let ground = def.radius;
    if (opts.terrain && def.terrain) {
      // An unloaded body (outside the launch systems the provider holds lazily until the island asks for it) has
      // no heights, only its elevation range (the provider throws on a query): the eye is then kept above the
      // TOP of the range, as camera/listener.ts decides (conservative; the island loads a body before a craft
      // comes near its ground). Where only the small files of places stand in for the body the craft flies already:
      // the eye is then no lower than the craft.
      const rel = v3.sub(eyeRoot, body.rRoot);
      const dirFixed = v3.normalize(quat.rotateInv(body.qFixedToRoot, rel));
      if (opts.terrain.bodyLoaded(def.id, dirFixed)) {
        ground = def.radius + opts.terrain.heightAt(def.id, dirFixed, 0.5);
      } else {
        const top = def.radius + opts.terrain.elevationRange(def.id).max;
        ground = opts.terrain.bodyLoaded(def.id) ? Math.min(top, v3.len(v.r)) : top;
      }
    }
    if (def.ocean) ground = Math.max(ground, def.radius + def.ocean.seaLevel);
    return { centre: body.rRoot, radius: ground };
  };

  /**
   * Footage: the eye and the orientation of the ground camera (`anchor`), or null where its body is not in the
   * snapshot (the orbit is used then). The eye stands `height` above the collision surface (or the sea) under it,
   * that ground eased over CHASE_ANCHOR_GROUND_SECONDS so that a refinement of the terrain never steps the view;
   * the up of the view is the local vertical at the eye.
   */
  const anchoredView = (s: SimSnapshot, v: VesselSnapshot, a: CinemaAnchor, realDt: number): { eye: Vec3; q: Quat } | null => {
    const body = s.bodies.find((b) => b.id === a.bodyId);
    const def = defs.bodies[a.bodyId];
    if (!body || !def || !Number.isFinite(a.latDeg) || !Number.isFinite(a.lonDeg) || !Number.isFinite(a.height)) return null;
    const dir = latLonToDir(a.latDeg * DEG, a.lonDeg * DEG);
    let alt = a.height;
    if (!a.asl) {
      let ground = 0;
      if (opts.terrain && def.terrain && opts.terrain.bodyLoaded(def.id, dir)) ground = opts.terrain.heightAt(def.id, dir);
      if (def.ocean) ground = Math.max(ground, def.ocean.seaLevel);
      const moved = !anchorDir || v3.dist(anchorDir, dir) * def.radius > 50 || !Number.isFinite(anchorGround);
      anchorGround = moved ? ground : anchorGround + (ground - anchorGround) * approach(realDt, CHASE_ANCHOR_GROUND_SECONDS);
      alt = anchorGround + Math.max(0.5, a.height);
    }
    anchorDir = dir;
    const toRoot = (d: Vec3, r: number): Vec3 => v3.add(body.rRoot, quat.rotate(body.qFixedToRoot, v3.scale(d, r)));
    const eye = toRoot(dir, def.radius + alt);
    const com = vesselComRoot(v);
    let aim = com;
    if (a.aim && Number.isFinite(a.aim.latDeg) && Number.isFinite(a.aim.lonDeg) && Number.isFinite(a.aim.alt)) {
      const place = toRoot(latLonToDir(a.aim.latDeg * DEG, a.aim.lonDeg * DEG), def.radius + a.aim.alt);
      const k = clamp(Number.isFinite(a.vesselShare) ? a.vesselShare! : 0, 0, 1);
      aim = v3.add(place, v3.scale(v3.sub(com, place), k));
    }
    let q = lookRotation(v3.sub(aim, eye), quat.rotate(body.qFixedToRoot, dir));
    if (a.panDeg) q = quat.mul(q, quat.fromAxisAngle(v3.unitY(), -a.panDeg * DEG));
    if (a.tiltDeg) q = quat.mul(q, quat.fromAxisAngle(v3.unitX(), a.tiltDeg * DEG));
    return { eye, q: quat.normalize(q) };
  };

  const startSwing = (seconds: number): void => {
    if (lastDir && lastFrame) swing = { dir: lastDir, frame: lastFrame, t: 0, seconds };
  };

  return {
    mode: 'chase',
    kind: 'external',
    get distance() {
      return distance;
    },
    get offsets() {
      return { azimuth, pitch, zoom };
    },
    get autoAzimuth() {
      return autoAzimuth;
    },
    get roll() {
      return roll;
    },
    get subject() {
      // Under the law: the look point's offset and the default distance over the fit of the craft's box alone.
      if (law) return { offset: lawOffset ?? v3.zero(), factor: fit.factor / Math.max(1e-6, aloneDistance) };
      return { offset: subject.offset, factor: subject.factor };
    },
    get fovY() {
      return fovY;
    },
    setCinema(c) {
      if (c.fovY !== undefined) fovY = c.fovY !== null && Number.isFinite(c.fovY) && c.fovY > 0 && c.fovY < Math.PI ? c.fovY : fovDefault;
      if (c.maxDistance !== undefined) maxOverride = c.maxDistance !== null && Number.isFinite(c.maxDistance) && c.maxDistance > 0 ? c.maxDistance : null;
      if (c.minEv100 !== undefined) cineMinEv = c.minEv100 !== null && Number.isFinite(c.minEv100) ? c.minEv100 : null;
      if (c.exposureCompensation !== undefined) cineComp = c.exposureCompensation !== null && Number.isFinite(c.exposureCompensation) ? c.exposureCompensation : 0;
      if (c.anchor !== undefined) {
        anchor = c.anchor;
        if (!anchor) anchorDir = null;
      }
    },
    // (The chase view is of the vessel the view FOLLOWS: the craft the viewer sits in, and also one that is only watched: a craft that was left, a piece of debris, a wreck.)
    isAvailable: (s) => s.vessels.some((x) => x.id === s.followedVesselId),
    setOrbit(az, el, dist) {
      pendingOrbit = { azimuth: az, elevation: el, distance: dist };
    },
    resetView() {
      pendingReset = true;
    },
    activate(from, s) {
      // What the player set stays with the rig through the cockpit and the map; a first activation, or another
      // vessel, starts from the defaults. (The view manager blends the switch itself.)
      const v = followedVessel(s);
      if (!initialised || v.id !== vesselId) init(s, v);
      else {
        swing = null;
        lastDir = null;
        lastFrame = null;
      }
      if (opts.startBehindPreviousView && from && from.kind !== 'map') {
        const a = anglesOf(chaseReferenceFrame(s, v, refMode), v3.neg(quat.rotate(from.qViewToRoot, { x: 0, y: 0, z: -1 })));
        azimuth = a.azimuth;
        autoAzimuth = false;
        autoRoll = false;
        roll = 0;
        pitch = clamp(a.elevation, -MAX_ELEVATION, MAX_ELEVATION) - referenceElevation(s, v);
      }
    },
    update(s: SimSnapshot, input: CameraInput, realDt: number): CameraState {
      const v = followedVessel(s);
      if (!initialised || v.id !== vesselId) init(s, v);
      // What is left after a separation is approached over a second, not in a snap.
      const autoNow = chaseAutoDistance(defs, v, distanceRadii);
      autoDistance = autoDistance > 0 ? Math.exp(Math.log(autoDistance) + (Math.log(autoNow) - Math.log(autoDistance)) * approach(realDt, CHASE_AUTO_SECONDS)) : autoNow;
      // The subject (the craft with its canopies out), fitted in the free area: the default distance follows it, and
      // the farthest one grows with it, so the player's zoom stays a factor on it.
      const cs = chaseSubject(defs, v, radiusOf(v));
      subject.step(cs, realDt);
      subjectBase = cs.vesselRadius;
      stepFree(realDt, false);
      // (Under the law the default distance is the eased fit, taken anew below once the view's direction is known.)
      let auto = law ? fit.factor : defaultDistance(autoDistance);
      const lim0 = limitsOf(v);
      const limitsFor = (a: number): { def: number; min: number; max: number } =>
        law ? { ...lim0, max: Math.max(lim0.max, 2 * a) } : subject.factor > 1 ? { ...lim0, max: Math.max(lim0.max * subject.factor, a) } : lim0;
      let lim = limitsFor(auto);
      if (law) {
        // The entry's share of the default view, eased (its side is chosen anew at each entry).
        const want = chaseEntryTarget(v);
        entryShare += (want - entryShare) * approach(realDt, CHASE_ENTRY_SECONDS);
        if (Math.abs(want - entryShare) < 1e-4) entryShare = want;
        if (entryShare === 0) entrySide = 0;
        // The player takes hold of the view on screen: an entry's view becomes her placement, without a jump.
        if ((input.yaw !== 0 || input.pitch !== 0) && entryShare > 0 && autoAzimuth && pitch === 0 && lastDir && lastFrame) {
          const a = anglesOf(chaseReferenceFrame(s, v, refMode), lastDir);
          azimuth = a.azimuth;
          autoAzimuth = false;
          autoRoll = false;
          roll = 0;
          pitch = clamp(a.elevation, -MAX_ELEVATION, MAX_ELEVATION) - referenceElevation(s, v);
        }
      }

      // Navball-mode change: the two frames share their vertical; the azimuth is re-expressed and nothing moves.
      if (refModeOf(s.navball.mode) !== refMode && v.bodyId === refBody) {
        const dir = offsetDir(chaseReferenceFrame(s, v, refMode), azimuth, 0);
        refMode = refModeOf(s.navball.mode);
        azimuth = anglesOf(chaseReferenceFrame(s, v, refMode), dir).azimuth;
      }
      // The craft came to its end: what is left in view of it goes another way from one frame to the next, and nothing moves for that either.
      if (whole && v.parts.length === 0 && lastFrame) azimuth = anglesOf(chaseReferenceFrame(s, v, refMode), offsetDir(lastFrame, azimuth, 0)).azimuth;
      whole = v.parts.length > 0;
      // Another body (sphere of influence): the same angles in its frame, reached in a swing.
      if (v.bodyId !== refBody) {
        refBody = v.bodyId;
        refMode = refModeOf(s.navball.mode);
        startSwing(CHASE_BODY_BLEND_SECONDS);
      }

      // The roll of the default view: in for a small disc, out when the player has taken the camera.
      if (input.yaw !== 0 || input.pitch !== 0) autoRoll = false;
      const before = referenceElevation(s, v, framedFovY);
      framedFovY = fovY;
      const rollTarget = autoRoll && frameBody ? chaseReferenceRoll(angularRadius(v)) : 0;
      roll += (rollTarget - roll) * approach(realDt, CHASE_ROLL_SECONDS);
      if (Math.abs(rollTarget - roll) < 1e-6) roll = rollTarget;
      let ref = referenceElevation(s, v);
      // (What the player set is an elevation: it stays where it is while the reference moves with the roll.)
      if (!autoRoll && ref !== before) pitch += before - ref;
      // Player input (grab-the-scene convention: positive yaw turns the view right).
      if (input.yaw !== 0) {
        azimuth -= input.yaw;
        autoAzimuth = false;
      } else if (autoAzimuth && frameBody && refMode === 'orbit') {
        // The default azimuth keeps the sun behind the camera as the vessel goes round its orbit.
        const want = sunAzimuth(s, v, chaseReferenceFrame(s, v, refMode), azimuth);
        if (want !== null) {
          const rate = CHASE_SUN_RATE * Math.max(0, realDt);
          azimuth += clamp(wrapAngle(want - azimuth) * approach(realDt, CHASE_SUN_SECONDS), -rate, rate);
        }
      }
      if (input.pitch !== 0) pitch = clamp(ref + pitch - input.pitch, -MAX_ELEVATION, MAX_ELEVATION) - ref;
      if (input.zoom > 0 && Number.isFinite(input.zoom) && input.zoom !== 1) {
        // The zoom stops at the vehicle's limits, so that the way back starts at once.
        zoom = clamp(auto * zoom * input.zoom, lim.min, lim.max) / auto;
      }
      let snap = false;
      if (pendingReset) {
        startSwing(CHASE_BODY_BLEND_SECONDS / 2);
        azimuth = defaultAzimuth(s, v, chaseReferenceFrame(s, v, refMode));
        autoAzimuth = true;
        autoRoll = true;
        pitch = 0;
        zoom = 1;
        pendingReset = false;
      }
      if (pendingOrbit) {
        azimuth = pendingOrbit.azimuth;
        autoAzimuth = false;
        autoRoll = false;
        roll = 0;
        ref = referenceElevation(s, v);
        pitch = clamp(pendingOrbit.elevation, -MAX_ELEVATION, MAX_ELEVATION) - ref;
        zoom = clamp(pendingOrbit.distance, lim.min, lim.max) / auto;
        swing = null;
        snap = true;
        pendingOrbit = null;
      }
      const elevation = clamp(ref + pitch, -MAX_ELEVATION, MAX_ELEVATION);

      let frame = chaseReferenceFrame(s, v, refMode);
      let dir = offsetDir(frame, azimuth, elevation);
      // Under the law the default view takes an entry from outside its wake (CHASE_ENTRY_ANGLE).
      if (law) dir = lawDir(s, v, frame, dir);
      if (swing) {
        swing.t = Math.min(1, swing.t + Math.max(0, realDt) / swing.seconds);
        const k = smoothBlend(swing.t);
        frame = quat.normalize(quat.slerp(swing.frame, frame, k));
        dir = slerpDir(swing.dir, dir, k);
        if (swing.t >= 1) swing = null;
      }
      lastDir = dir;
      lastFrame = frame;

      // THE LAW's FIT for this view, eased: the default distance is the eased fit, the look point moved in the
      // picture's plane to centre the craft with what it is doing.
      lawOffset = null;
      if (law) {
        const qView = viewOf(dir, frame, roll);
        const f = fitNow(s, v, frame, qView);
        fit.step({ offset: { x: f.tx, y: f.ty, z: 0 }, factor: f.d }, realDt);
        auto = fit.factor;
        lim = limitsFor(auto);
        lawOffset = v3.add(v3.scale(quat.rotate(qView, v3.unitX()), fit.offset.x), v3.scale(quat.rotate(qView, v3.unitY()), fit.offset.y));
      }
      const distanceTarget = clamp(auto * zoom, lim.min, lim.max);
      if (snap || !(distance > 0)) distance = distanceTarget;
      else {
        // The camera eases to its distance, and a limit holds it only from the side it is inside of. Limits
        // that have moved past the camera (a dock: the vessel is larger from one frame to the next, and its
        // nearest distance with it) do not put it on the new limit in that frame: it travels there over the
        // time a separation takes, and is inside from then on.
        const outside = distance < lim.min || distance > lim.max;
        const gap = Math.log(distanceTarget) - Math.log(distance);
        if (outside && Math.abs(gap) < CHASE_LIMIT_REACHED) distance = distanceTarget;
        else distance = clamp(Math.exp(Math.log(distance) + gap * approach(realDt, outside ? CHASE_AUTO_SECONDS : 0.12)), Math.min(lim.min, distance), Math.max(lim.max, distance));
      }

      // The look point: under the law the fit's; else the subject's centre (the centre of mass, unless canopies are out).
      const target = v3.add(vesselComRoot(v), lawOffset ?? subject.offset);
      let eye = v3.addScaled(target, dir, distance);
      // Never below the ground: lift the eye radially to `clearance` above the surface under it.
      const g = groundRadius(s, v, eye);
      const rel = v3.sub(eye, g.centre);
      const r = v3.len(rel);
      if (r < g.radius + clearance) eye = v3.addScaled(g.centre, rel, (g.radius + clearance) / r);

      const up = quat.rotate(frame, v3.unitZ());
      // The roll turns the camera about its own axis (view +Z points at the viewer): the body below goes to the left.
      const level = lookRotation(v3.sub(target, eye), up);
      // Footage: a ground camera in place of the orbit (absent: nothing here runs).
      const anchored = anchor ? anchoredView(s, v, anchor, realDt) : null;
      // Under the law the view axis stands at the free rectangle's centre. Else a subject larger than the craft (its
      // canopies out) stands in the middle of the free area (the craft alone: none).
      const w = anchored || !free ? 0 : law ? 1 : chaseFreeWeight(subject.factor);
      const shift: [number, number] = law ? [w * (free?.cx ?? 0), w * (free?.cy ?? 0)] : [w * (free?.sx ?? 0), w * (free?.sy ?? 0)];
      return {
        ...(Math.abs(shift[0]) > 1e-6 || Math.abs(shift[1]) > 1e-6 ? { lensShift: shift } : {}),
        mode: 'chase',
        kind: 'external',
        positionRoot: anchored ? anchored.eye : eye,
        qViewToRoot: anchored ? anchored.q : roll === 0 ? level : quat.normalize(quat.mul(level, quat.fromAxisAngle(v3.unitZ(), roll))),
        fovY,
        insideVesselId: null,
        focusVesselId: v.id,
        focusBodyId: v.bodyId,
        exposureCompensation: cineComp,
        minEv100: cineMinEv,
        fillLight: 0,
      };
    },
  };
}
