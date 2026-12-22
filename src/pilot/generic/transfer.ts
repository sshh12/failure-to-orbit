/**
 * The generic interplanetary transfer pilot (used by the acceptance flights and by
 * bots). From a parking orbit about the origin it plans with maneuver nodes as a player does in the map view
 * and flies every burn through the FlightSession (PlayerCommands and ControlInputs only):
 *
 *   1. window: a porkchop of Lambert arcs between the origin's and the planet's osculating orbits from the
 *      snapshot (departure burn from the parking orbit plus capture at the planet); rails warp until it;
 *   2. departure: a node at the periapsis of the departure hyperbola whose asymptote is the arc's excess
 *      velocity (on the parking orbit, the point of the smaller burn), refined by a compass search over its
 *      time and its three delta-v components on the predicted patches (an encounter with the planet at the
 *      aim periapsis; failing an encounter, the closest approach);
 *   3. corrections: after leaving the origin's sphere, and again late in the cruise, one node each that refines
 *      the arrival (for a moon of the planet: the encounter with the moon, its closest approach taken from the
 *      planet patch and the moon's orbit as the map shows them);
 *   4. at the planet: for a moon of the planet, a correction that makes the moon's periapsis; at the target, an
 *      approach correction when the periapsis is off;
 *   5. capture: a retrograde node at the periapsis about the target into a bound ellipse (apoapsis a share of the
 *      target's sphere of influence).
 *
 * THE ARRIVAL FOR A MOON is decided far out, by cost (transferMath's planMoonArrival, the choice and both costs in
 * `TransferPilot.arrival`), between the FLYBY (steps 3 to 5 as above: the approach hyperbola itself passes the moon,
 * tangent to its orbit, and the capture is at the moon) and the CAPTURE SEQUENCE (arrivalTick): the cruise
 * corrections aim the B-plane point of the prograde hyperbola whose periapsis lies IN THE MOON'S PLANE, deep in the
 * planet's well (above the floor of its air, clear of the radii of its rings where its definition states any); the
 * capture there is a finite burn under the retrograde hold into a far ellipse whose period brings the moon to the
 * tangent point; at the far node of the moon's plane ONE burn turns the plane into the moon's, raises the periapsis
 * onto the moon's orbit and times the pass; the moon is met on the tangent pass, prograde and in its plane (a tiny
 * moon: the velocity match on its orbit a standoff behind it, the closing burns and the closed orbit; any other: the capture at
 * its periapsis). An approach asymptote is seldom in a moon's plane (a giant's equator can be tilted tens of
 * degrees to its orbit): the flyby then meets the moon at several km/s more than the coplanar sum, and nothing but a far node
 * turns a plane for little. The moon months ahead is taken from its orbit definition (bodyTrack), not from the
 * osculating conic of the snapshot.
 * The pilot reads the snapshot and the definitions only; a short burn is flown by PilotCore (SAS maneuver hold,
 * throttle to the remaining delta-v, staging on flame-out).
 *
 * A LONG departure (a burn that sweeps more than KICK_ARC of true anomaly, or any departure from an eccentric
 * orbit such as a high refuel orbit) is not flown on a node: a node holds one inertial direction, which over a
 * long arc points below the horizon before the node and wastes thrust after it. It is flown under the SAS
 * `prograde` hold with the throttle, as a player flies it, and planned as the FINITE burn it is (transferMath's
 * integrateHoldBurn, planEscape, aimEscape: the burn integrated with the steering law flown and the engines'
 * spool lag): bound perigee kicks first, each cut when the energy its tail-off will leave reaches the kick's; at
 * the apoapsis of the last bound orbit a plane trim under the `normal` or `antinormal` hold, cut when the orbit
 * plane holds the wanted asymptote (a prograde burn cannot leave its plane, and the plane is cheapest to turn
 * there); then the escape about the perigee, its ignition time solved so that the coasting hyperbola's asymptote
 * is the one the transfer wants through the origin's sphere, cut on the energy. No plan is made while the engines
 * still spool down: near escape a metre per second moves the next perigee by hours.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { BodySnapshot, Patch, SimSnapshot } from '@/core/contracts/sim';
import { conicFromState, conicRadiusCrossing, timeSincePeriapsis, type ConicElements } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PilotCore, type PilotLogEntry } from '../core';
import { compassSearch, minNormNewton, type Budget, type NodeVars, type Plan } from '../planner';
import {
  aimDeparture,
  aimEscape,
  approachOf,
  arrivalAim,
  asymptoteOf,
  bestWindow,
  bodyStateAt,
  bodyTrack,
  closestOnTrack,
  closingPass,
  captureDeltaV,
  captureDeltaVFromExcess,
  closestToMoon,
  ejectionBurn,
  ejectionDeltaV,
  ejectionPoint,
  CIRCULAR_ECCENTRICITY,
  integrateHoldBurn,
  lambert,
  meanOrbit,
  orbitalEnergy,
  phasedApoapsis,
  planCaptureBurn,
  planMoonArrival,
  relativeTo,
  spheroidRadius,
  stateOnAnyConic,
  stateOnConic,
  synodic,
  timeToDirection,
  velocityAfterTail,
  windowArc,
  type BodyTrack,
  type BurnEngine,
  type CapturePlan,
  type FiniteBurn,
  type HoldDirection,
  type MoonArrivalInput,
  type WindowArc,
  type WindowSearch,
} from './transferMath';

export interface TransferPilotOptions {
  /** The body to reach a bound orbit about: a body about the origin's parent, or a moon of one. */
  targetId: string;
  /** Wanted periapsis altitude about the target, m (default: TransferPilot.defaultPeriapsisAltitude). */
  periapsisAltitude?: number;
  /** Apoapsis of the capture ellipse as a share of the target's sphere of influence (default 0.3). */
  captureApoapsisShare?: number;
  /** Delay after the departure burn before the first correction, s (default 5 days). */
  correctionDelay?: number;
  /** Departures searched for the window, from the start on, s (default WINDOW_SPAN_SYNODIC_SHARE of the synodic period). */
  windowSpan?: number;
  /**
   * The way to a moon of the planet (default: the cheaper by transferMath's planMoonArrival; a moon whose sphere a
   * flyby crosses in less than TINY_MOON_CROSSING is always met by the capture sequence): asked for, it is flown
   * whatever it costs, and the record says so.
   */
  arrival?: 'flyby' | 'capture';
  onLog?: (e: PilotLogEntry) => void;
}

/** A burn centred on a perigee may span this much true anomaly (rad, +/- 20 deg); a longer departure is split into perigee kicks. */
export const KICK_ARC = 0.7;
/** The bound kicks keep the apoapsis below this share of the origin's sphere; at most MAX_KICKS, none smaller than MIN_KICK (m/s). */
export const KICK_APOAPSIS_SOI_SHARE = 0.5;
export const MAX_KICKS = 6;
export const MIN_KICK = 200;
/** No planned path about the origin may go below its atmosphere's top plus this share of it. */
export const KICK_FLOOR_MARGIN = 0.1;
/** The departure is planned at most this long before its burn (one parking orbit and half an hour when shorter), s. */
export const MAX_DEPARTURE_LEAD = 7200;
/** The bound kicks also keep the apoapsis below this share of the nearest any moon of the origin's sphere comes to the origin. */
export const KICK_MOON_CLEARANCE = 0.9;
/** A burn flown under an SAS hold takes the hold this long before its ignition (the slew of a heavy ship), s. */
export const HOLD_ALIGN_LEAD = 420;
/** An ignition waits for the nose within this angle of the hold (rad), at most HOLD_ALIGN_PATIENCE seconds. */
export const HOLD_ALIGN_TOLERANCE = 5 * DEG;
export const HOLD_ALIGN_PATIENCE = 60;
/** From an eccentric orbit the departure is planned this share of its period before the window (an apoapsis for the plane trim lies before the perigee). */
export const ECCENTRIC_DEPARTURE_LEAD_PERIODS = 1.25;
/** The wanted asymptote may lie this far out of the orbit plane without a plane trim, rad (0.02 deg: 3 m/s of a later correction at 9 km/s). */
export const PLANE_TRIM_TOLERANCE = 3.5e-4;
/** The planned escape must bring its asymptote within this angle of the wanted one in the orbit plane, rad (else the apse line is too far off and the plan is refused). */
export const ESCAPE_IN_PLANE_LIMIT = 1e-3;
/** Standard gravity of the rocket equation, m/s^2. */
const G0_STD = 9.80665;

/** Share of the synodic period searched for the window by default (one window, not the next one). */
export const WINDOW_SPAN_SYNODIC_SHARE = 0.8;
/** The late correction is planned this long before the planet's sphere is entered: the larger of the two, s. */
export const LATE_CORRECTION_LEAD = 10 * 86400;
export const LATE_CORRECTION_CRUISE_SHARE = 0.1;
/** A capture flown under the retrograde hold stays this far above the highest ground of a body without air, m (with air: above its top plus KICK_FLOOR_MARGIN of it). */
export const CAPTURE_GROUND_MARGIN = 10e3;
/** The approach periapsis is raised at most this many times for a capture burn that would come below that floor. */
export const CAPTURE_RAISES = 3;
/** The wider ellipses a held capture falls back to when the ship holds too little for the wanted one (apoapsis as shares of the sphere). */
export const CAPTURE_WIDER_SHARES: readonly number[] = [0.6, 0.9];
/** A capture short of delta-v is flown with what the ship holds less this reserve (m/s), when that exceeds the burn to the parabola by this share. */
export const CAPTURE_RESERVE = 5;
export const CAPTURE_BOUND_MARGIN = 0.02;
/** A periapsis about the target within this share of the wanted altitude (or 20 km) needs no approach correction. */
export const APPROACH_TOLERANCE_SHARE = 0.1;
/** For a moon target the planet flyby's periapsis is aimed at this share of the moon's orbit radius (tangent to it: the least speed relative to the moon). */
export const MOON_FLYBY_SHARE = 1;

/** The late corrections toward a moon: inside this many moon-orbit radii of the planet, at most this many, each while the moon's sphere is at least this far ahead (s). */
export const MOON_LATE_CORRECTION_RADII = 3;
export const MOON_LATE_CORRECTIONS = 3;
export const MOON_LATE_CORRECTION_MIN_LEAD = 2 * 3600;
/** A correction toward a moon first brings the closest approach to this share of the moon's sphere (then it sets the periapsis). */
export const MOON_AIM_SOI_SHARE = 0.3;

/**
 * The scales of the arrival costs (km): an encounter costs its periapsis error (less than the sphere's radius, under
 * 1e8 km for every body); a plan that meets the planet but not the target moon MOON_MISS + the miss; a plan that
 * misses NO_ENCOUNTER + the closest approach; nothing measurable NOTHING_FOUND. So a miss never beats an encounter.
 */
export const MOON_MISS = 1e8;
/** A moon whose sphere a tangent flyby crosses in less than this (s) is reached by a rendezvous after a capture at the planet. */
export const TINY_MOON_CROSSING = 3600;
/** The rendezvous meets the moon this many of its spheres away, matches its velocity there, then closes in. */
export const RENDEZVOUS_STANDOFF_SOI_SHARE = 2;
/** Closing burns flown at most before the rendezvous gives up (each trims what the last left), and the largest one, m/s. */
export const RENDEZVOUS_CLOSINGS = 4;
export const RENDEZVOUS_CLOSING_MAX = 60;
/** The closing speed toward a tiny moon, as a multiple of the least that reaches the orbit radius about it from its sphere's edge (closingAim); no closing arc is shorter than RENDEZVOUS_CLOSING_MIN_TIME (s). */
export const RENDEZVOUS_CLOSING_SPEED = 1.25;
/** Inside a tiny moon's sphere a periapsis out of the band is corrected at most this many times, each node this long ahead (s). */
export const TINY_SPHERE_TRIMS = 2;
export const TINY_SPHERE_TRIM_LEAD = 120;
/** ... when it lies below this share of the way from the highest ground to the orbit radius (or the path ends on the ground). */
export const TINY_SPHERE_GROUND_SHARE = 0.25;
/** A third and a fourth closing burn are flown this long before the moon's sphere is entered, s. */
export const RENDEZVOUS_LAST_CLOSING_LEAD = 900;
export const RENDEZVOUS_CLOSING_MIN_TIME = 600;
/** A closing arc is no longer than this share of the moon's period. */
export const RENDEZVOUS_CLOSING_PERIOD_SHARE = 0.12;
/** The match burn of a rendezvous may begin or end this much off its plan without ending in the moon, s (meetingStandoff). */
export const RENDEZVOUS_TIMING_ALLOWANCE = 120;
/** The velocity match is flown only when the tangent pass comes within this share of the standoff of the meeting point behind the moon; what it leaves is matched again at most RENDEZVOUS_MATCH_TRIMS times, while above RENDEZVOUS_MATCH_TRIM_MIN (m/s). */
export const RENDEZVOUS_MATCH_MISS_SHARE = 0.25;
export const RENDEZVOUS_MATCH_TRIMS = 2;
export const RENDEZVOUS_MATCH_TRIM_MIN = 1;
/** A capture periapsis, and every crossing of the ring plane by the approach and the capture orbit, keeps this share of a ring's radii clear on either side. */
export const RING_CLEARANCE = 0.02;
/**
 * The approach hyperbola is checked in the planet's sphere at most this many times (at the edge, then each time
 * four fifths of the time to the periapsis are gone) and corrected when its B-plane point is off by more than
 * ARRIVAL_AIM_TOLERANCE of its length; never nearer the periapsis than ARRIVAL_AIM_MIN_LEAD (s).
 */
export const ARRIVAL_AIMS = 3;
export const ARRIVAL_AIM_TOLERANCE = 0.002;
export const ARRIVAL_AIM_MIN_LEAD = 6 * 3600;
/** Trims after the burn at the far node at most (each takes what the last burn left). */
export const ARRIVAL_NODE_TRIMS = 2;
/** The trims of the meeting are planned this many periods of the moon before the tangent pass (one that comes up with under a quarter of its lead left is not flown). */
export const MEETING_TRIM_LEADS: readonly number[] = [5, 0.5, 0.1];
/** Samples of the pilot's own closest-approach search over half a period of the moon about the tangent pass. */
export const MEETING_SAMPLES = 512;
/** Where in the band between a tiny moon's highest ground and its sphere the orbit is aimed (the thrusters' 0.1 m/s leaves about a kilometre of apoapsis above it). */
export const TINY_ORBIT_BAND_SHARE = 0.35;
/** Trims at most toward the circular orbit about a tiny moon (each takes what the thrusters left of the last). */
export const TINY_ORBIT_TRIMS = 8;
export const NO_ENCOUNTER = 1e9;
export const NOTHING_FOUND = 1e12;

/** Cost of a patch list for an arrival at `bodyId` with periapsis radius `rp`: km of periapsis error, or the closest approach plus a penalty. */
function arrivalCost(patches: readonly Patch[], bodyId: string, parentId: string, rp: number, radius: number): number {
  const at = costAtBody(patches, bodyId, rp, radius);
  if (at !== null) return at;
  let best = Infinity;
  for (const p of patches) {
    if (p.bodyId !== parentId) continue;
    for (const m of p.markers) if (m.kind === 'closestApproach' && m.value !== undefined) best = Math.min(best, m.value);
  }
  return Number.isFinite(best) ? NO_ENCOUNTER + best / 1000 : NOTHING_FOUND;
}

/**
 * Periapsis radius of the first patch about `bodyId`: its conic's (the vacuum periapsis, also when the patch ends
 * at an atmosphere entry, an impact or a moon's sphere before reaching it), or null without such a patch.
 */
function periapsisAbout(patches: readonly Patch[], bodyId: string): number | null {
  for (const p of patches) if (p.bodyId === bodyId) return p.conic.p / (1 + p.conic.e);
  return null;
}

/** km of periapsis error about `bodyId` (the conic's periapsis against `rp`), or null without a patch about it. */
function costAtBody(patches: readonly Patch[], bodyId: string, rp: number, _radius: number): number | null {
  const r = periapsisAbout(patches, bodyId);
  return r === null ? null : Math.abs(r - rp) / 1000;
}

/** Signed periapsis error about `bodyId`, km (below `rp` negative; below the surface it stays continuous), or null without a patch about it. */
function signedPeriapsisError(patches: readonly Patch[], bodyId: string, rp: number, _radius: number): number | null {
  const r = periapsisAbout(patches, bodyId);
  return r === null ? null : (r - rp) / 1000;
}

/** A burn flown under an SAS hold with the throttle: when it ignites, when it is cut, what follows. */
interface HeldBurn {
  label: string;
  hold: HoldDirection;
  ignitionUt: number;
  /** Thrust fraction asked of the engines (their minimum when below it). */
  lever: number;
  /** The cut-off: judged at every tick on the position and the velocity a cut NOW would leave after the engines' tail. */
  stop: (r: Vec3, vAfterTail: Vec3) => boolean;
  /** The burn is given up (a failure) when no cut-off has come this long after the ignition, s. */
  maxDuration: number;
  /** Delta-v the plan expects, m/s (for the log). */
  planned: number;
  then: () => void;
  stage: 'coast' | 'align' | 'burn' | 'tail';
  ignitedUt: number;
  deltaVBefore: number;
}

/** A capture flown as a finite burn under the retrograde hold, as planned and as flown (times UT s, speeds m/s, lengths m). */
export interface CaptureRecord {
  bodyId: string;
  /** The approach hyperbola's periapsis passage and altitude at the plan; the planned ignition and throttle cut. */
  periapsisUt: number;
  approachAltitude: number;
  ignitionUt: number;
  cutoffUt: number;
  /** Delta-v of the planned burn, and of the retrograde impulse at the approach periapsis into an orbit of the same energy. */
  plannedDeltaV: number;
  impulsive: number;
  /** Lowest altitude of the planned thrust arc and of the orbit it leaves, above the equatorial radius; the floor it is held to. */
  lowestAltitude: number;
  floorAltitude: number;
  /** Apoapsis of the wanted ellipse as a share of the body's sphere (wider than asked when the ship held too little). */
  apoapsisShare: number;
  /** Delta-v spent as flown (NaN before the burn). */
  flownDeltaV: number;
}

/**
 * The arrival at a planet for one of its moons: the two ways costed at the decision, the one taken, the capture
 * sequence as planned and as flown (speeds m/s, lengths m from the planet's centre, angles rad; NaN: not planned,
 * or not flown yet).
 */
export interface ArrivalRecord {
  /** The way taken; `byCost` false when the options asked for it or a tiny moon left no choice. */
  choice: 'flyby' | 'capture';
  byCost: boolean;
  /** The sum of each way's burns as impulses (null: that way does not exist for this approach). */
  flybyCost: number | null;
  captureCost: number | null;
  /** The approach at the decision: excess speed, and the angle of the asymptote out of the moon's plane. */
  vinf: number;
  declination: number;
  /** The capture sequence as planned: the periapsis aimed at, the far apoapsis, the inclination to the moon's plane, and its burns. */
  periapsis: number;
  apoapsis: number;
  inclination: number;
  captureDeltaV: number;
  nodeDeltaV: number;
  relativeSpeed: number;
  moonDeltaV: number;
  /** The lowest periapsis the plan may use, and the floor the capture burn is held to at the latitude of its periapsis (above the spheroid there). */
  periapsisFloor: number;
  captureFloor: number;
  /** The approach periapsis above the spheroid under it at the capture's plan: by the pilot's own reckoning, and as the map's periapsis marker shows it (`Marker.altitudeAsl`; NaN when the marker has none). */
  approachAltitudeOwn: number;
  approachAltitudeAsl: number;
  /** The capture orbit as flown: periapsis, apoapsis, inclination to the moon's plane, and how far its periapsis lies out of that plane. */
  flownPeriapsis: number;
  flownApoapsis: number;
  flownInclination: number;
  flownApseLatitude: number;
  /** The apoapsis the capture burn was cut for (phased with the moon), and the moon's arc from the tangent point that the capture orbit as flown would leave (m): what the far-node burn's radial part takes out. */
  phasedApoapsis: number;
  phaseAtNode: number;
  /** The burn at the far node as planned: its size and its radial part. */
  nodeBurn: number;
  nodeRadial: number;
  /** The tangent pass as flown: the closest approach to the moon and the speed relative to it there (a tiny moon: where the match is flown). */
  meetingDistance: number;
  meetingSpeed: number;
}

/** The escape as planned and as flown (times UT s, speeds m/s, angles rad). */
export interface EscapeRecord {
  /** The perigee passage the burn is centred about, the planned ignition and throttle cut. */
  centreUt: number;
  ignitionUt: number;
  cutoffUt: number;
  /** The excess velocity the transfer wants through the sphere, and what the plan's coasting hyperbola has. */
  wanted: Vec3;
  planned: Vec3;
  /** Delta-v of the planned burn, and of the tangential impulse at the perigee to the same excess speed. */
  plannedDeltaV: number;
  impulsive: number;
  /** Angle of the wanted asymptote out of the orbit plane at the plan. */
  outOfPlane: number;
  /** Lowest altitude of the planned thrust arc above the origin's equatorial radius, m. */
  lowestAltitude: number;
  /** As flown (NaN before the burn): ignition, the delta-v spent, the excess velocity of the coasting hyperbola, its angle to the wanted one. */
  flownIgnitionUt: number;
  flownDeltaV: number;
  flown: Vec3 | null;
  flownAngle: number;
}

export class TransferPilot extends PilotCore {
  readonly targetId: string;
  /** The target's planet (the target itself when it orbits the origin's parent). */
  readonly planetId: string;
  private originId = '';
  private starId = '';
  private readonly opts: TransferPilotOptions;
  private arc: WindowArc | null = null;
  private departedUt = NaN;
  private corrections = 0;
  private moonCorrected = false;
  private moonLateCorrections = 0;
  /** Perigee kicks flown before the departure, and how much earlier than the window they start (s). */
  private kicksFlown = 0;
  private kickLead = 0;
  /** Plane trims flown before the escape; the burn being flown under an SAS hold (null: none). */
  private trims = 0;
  private held: HeldBurn | null = null;
  private escapeRecord: EscapeRecord | null = null;
  private captureRecord: CaptureRecord | null = null;
  /** The approach periapsis radius a held capture asked for (null: the default aim), and how often it was raised. */
  private captureAim: number | null = null;
  private captureRaises = 0;
  /** The capture at the target when it was flown as a finite burn under the retrograde hold (null: a node burn, or before it). */
  get capture(): Readonly<CaptureRecord> | null {
    return this.captureRecord;
  }
  /** The escape flown as a finite burn (null when the departure was a node burn, or before it). */
  get escape(): Readonly<EscapeRecord> | null {
    return this.escapeRecord;
  }
  /** The capture at the PLANET of an arrival for a moon by the capture sequence (always a finite burn under the retrograde hold; null before it). */
  private planetCaptureRecord: CaptureRecord | null = null;
  get planetCapture(): Readonly<CaptureRecord> | null {
    return this.planetCaptureRecord;
  }
  /** The arrival for a moon (null: a planet target, or before the decision), and its record for the flight. */
  private arrivalRecord: ArrivalRecord | null = null;
  get arrival(): Readonly<ArrivalRecord> | null {
    return this.arrivalRecord;
  }
  /** The step of the capture sequence (arrivalTick); the periapsis its approach aims at; the checks of the approach made, the time of the next, and a correction a raised periapsis asks for at once. */
  private ar = 0;
  private arrivalAimRadius = NaN;
  private aimChecks = 0;
  private aimNextUt = -Infinity;
  private aimForced = false;
  private nodeTrims = 0;
  private meetTrims = 0;
  /** The moon as the pilot extrapolates it (moonTrack), what the tangent pass is aimed at (meetingTrack), and the trims of the velocity match flown. */
  private track: BodyTrack | null = null;
  private meetTrack: BodyTrack | null = null;
  private standoff = NaN;
  private matchTrims = 0;
  /** When the closing arc passes the moon (closingAim), UT s (null before the match). */
  private closeUt: number | null = null;
  /** The closing step at a tiny moon (rendezvousTick), and whether the target is one (decided with the arrival). */
  private rv = 0;
  private closings = 0;
  private sphereTrims = 0;
  private circularizations = 0;
  private tiny: boolean | null = null;
  private approachCorrected = false;
  /** Delta-v of every burn flown, m/s (planned), by label. */
  get flown(): Readonly<Record<string, number>> {
    return this.dvFlown;
  }
  /** The window the pilot chose (the Lambert arc between the osculating orbits), null before the start. */
  get chosenWindow(): Readonly<WindowArc> | null {
    return this.arc;
  }

  constructor(defs: DefLibrary, scenario: ScenarioDef, opts: TransferPilotOptions) {
    super(defs, scenario);
    this.opts = opts;
    this.targetId = opts.targetId;
    const t = defs.bodies[opts.targetId];
    if (!t || t.parent === null) throw new Error(`transfer pilot: unknown or root target "${opts.targetId}"`);
    const parent = defs.bodies[t.parent]!;
    // a moon's planet is its parent when that parent is not the star
    this.planetId = parent.emission !== null || parent.parent === null ? opts.targetId : t.parent;
    if (opts.onLog) this.onLog = opts.onLog;
  }

  /** Periapsis altitude the pilot aims for about a body: 20 % above its atmosphere top, else 5 % of its radius (at least 20 km, at most 300 km). */
  static defaultPeriapsisAltitude(defs: DefLibrary, bodyId: string): number {
    const b = defs.bodies[bodyId]!;
    if (b.surface === 'none') return 0.2 * b.radius;
    const top = b.atmosphere ? 1.2 * b.atmosphere.simTop : 0;
    return Math.max(top, Math.min(300e3, Math.max(20e3, 0.05 * b.radius)));
  }

  private equatorialRadius(bodyId: string): number {
    const b = this.defs.bodies[bodyId]!;
    return b.shape ? b.shape.equatorialRadius : b.radius;
  }

  private periapsisRadius(bodyId: string): number {
    if (bodyId === this.targetId && this.tiny === true) return this.tinyOrbitRadius();
    if (bodyId === this.targetId && this.captureAim !== null) return this.captureAim;
    const alt = bodyId === this.targetId && this.opts.periapsisAltitude !== undefined ? this.opts.periapsisAltitude : TransferPilot.defaultPeriapsisAltitude(this.defs, bodyId);
    return this.equatorialRadius(bodyId) + alt;
  }

  /** Periapsis radius aimed at about the planet: the target's periapsis, or for a moon a flyby that crosses the moon's orbit. */
  private planetAimRadius(): number {
    if (this.planetId === this.targetId) return this.periapsisRadius(this.planetId);
    const moon = this.bodySnap(this.targetId);
    const a = meanOrbit(moon, this.bodySnap(this.planetId), this.defs.bodies[this.planetId]!.mu).a;
    return Math.max(this.periapsisRadius(this.planetId), MOON_FLYBY_SHARE * a);
  }

  protected start(): void {
    const here = this.v.bodyId;
    if (here === this.planetId || here === this.targetId) {
      // taking over on the way in: a start on the arrival hyperbola, or a flight resumed in the planet's sphere
      this.starId = this.defs.bodies[this.planetId]!.parent ?? '';
      this.departedUt = this.s.simUt;
      this.corrections = 2;
      this.cmd.setTarget({ kind: 'body', id: here });
      this.go('cruise', Infinity, `taking over in the sphere of ${here}`);
      return;
    }
    this.originId = here;
    const origin = this.defs.bodies[this.originId]!;
    this.starId = origin.parent ?? '';
    if (!this.starId || this.defs.bodies[this.planetId]!.parent !== this.starId) {
      this.fail(`the target's planet ${this.planetId} does not orbit the origin's parent ${this.starId}`);
      return;
    }
    this.cmd.setTarget({ kind: 'body', id: this.planetId });
    const arc = bestWindow(this.windowSearch(this.s.simUt + this.departureLead() + 3600));
    if (!arc) {
      this.fail(`no window to ${this.planetId} in the searched span that a periapsis burn on this parking orbit reaches`);
      return;
    }
    this.arc = arc;
    const sched = this.kickSchedule(this.departureCost(arc.vInfDepart) ?? 0);
    this.kickLead = sched.duration;
    if (sched.kicks.length > 0) this.note(`the departure is long against the orbit: ${sched.kicks.length} perigee kicks first (${sched.kicks.map((k) => k.toFixed(0)).join(', ')} m/s), from ${(sched.duration / 86400).toFixed(1)} d before the window`);
    this.go(
      'window',
      Infinity,
      `window in ${((arc.departUt - this.s.simUt) / 86400).toFixed(2)} d: transfer ${(arc.tof / 86400).toFixed(1)} d, excess ${v3.len(arc.vInfDepart).toFixed(0)} m/s out and ${v3.len(arc.vInfArrive).toFixed(0)} m/s in, departure and capture ${arc.cost.toFixed(0)} m/s`,
    );
  }

  /** Time before the departure node at which the plan is made: one parking orbit and half an hour. */
  private departureLead(): number {
    return Math.min((this.rd.period ?? 5400) + 1800, MAX_DEPARTURE_LEAD);
  }

  /**
   * Burn time of `dv` on the engines armed now, s (rocket equation at the present mass; Infinity without thrust).
   */
  private burnTime(dv: number): number {
    const eng = this.armedEngines();
    if (!eng || !(this.rd.mass > 0)) return Infinity;
    const mdot = eng.thrust / (eng.isp * G0_STD);
    return (this.rd.mass * (1 - Math.exp(-dv / (eng.isp * G0_STD)))) / mdot;
  }

  /** The delta-v the armed engines give in `t` seconds from the present mass, m/s. */
  private deltaVIn(t: number): number {
    const eng = this.armedEngines();
    if (!eng || !(this.rd.mass > 0)) return 0;
    const mdot = eng.thrust / (eng.isp * G0_STD);
    return eng.isp * G0_STD * Math.log(this.rd.mass / Math.max(1e-9, this.rd.mass - mdot * t));
  }

  /**
   * The longest burn centred on the perigee of the orbit the craft is on: the time to sweep KICK_ARC of true
   * anomaly at the perigee speed (r_p / v_p), s. A departure longer than that is split into perigee kicks.
   */
  private kickLimit(): number {
    const mu = this.defs.bodies[this.v.bodyId]!.mu;
    const c = conicFromState(mu, this.v.r, this.v.v, this.s.simUt);
    const rp = c.p / (1 + c.e);
    return (KICK_ARC * rp) / Math.sqrt(mu * (2 / rp - 1 / c.a));
  }

  /**
   * The schedule of bound perigee kicks for a departure of `dv` from the orbit the craft is on: kicks of what the
   * engines give in kickLimit() each (the mass falling between them), while the orbit stays below
   * KICK_APOAPSIS_SOI_SHARE of the origin's sphere and what is left would still overrun the limit; their count, the
   * delta-v of each, and the time they take (the periods of the orbits between them), s.
   */
  private kickSchedule(dv: number): { kicks: number[]; duration: number } {
    const mu = this.defs.bodies[this.v.bodyId]!.mu;
    const eng = this.armedEngines();
    const soi = this.body().soiRadius;
    if (!eng || soi === null) return { kicks: [], duration: 0 };
    const c = conicFromState(mu, this.v.r, this.v.v, this.s.simUt);
    const rp = c.p / (1 + c.e);
    // the apoapsis stays inside the origin's sphere and clear of every moon's sphere (a kick orbit must come back)
    let raMax = KICK_APOAPSIS_SOI_SHARE * soi;
    for (const b of this.s.bodies) {
      if (this.defs.bodies[b.id]?.parent !== this.v.bodyId || !b.orbit || b.soiRadius === null) continue;
      raMax = Math.min(raMax, KICK_MOON_CLEARANCE * (b.orbit.p / (1 + b.orbit.e) - b.soiRadius));
    }
    const vMax = Math.sqrt(mu * (2 / rp - 2 / (rp + Math.max(raMax, rp))));
    let v = Math.sqrt(mu * (2 / rp - 1 / c.a));
    let m = this.rd.mass;
    const ve = eng.isp * G0_STD;
    const mdot = eng.thrust / ve;
    const kicks: number[] = [];
    let duration = 0;
    let left = dv;
    for (let i = 0; i < MAX_KICKS; i++) {
      const limit = (KICK_ARC * rp) / v;
      if ((m * (1 - Math.exp(-left / ve))) / mdot <= limit) break;
      const k = Math.min(ve * Math.log(m / Math.max(1e-9, m - mdot * limit)), vMax - v);
      if (k < MIN_KICK) break;
      kicks.push(k);
      m *= Math.exp(-k / ve);
      v += k;
      left -= k;
      const a = 1 / (2 / rp - (v * v) / mu);
      duration += 2 * Math.PI * Math.sqrt((a * a * a) / mu);
    }
    return { kicks, duration };
  }


  /** The porkchop of the window, from `fromUt`: departure from the parking orbit plus the arrival at the planet. */
  private windowSearch(fromUt: number): WindowSearch {
    const O = this.bodySnap(this.originId);
    const P = this.bodySnap(this.planetId);
    const S = this.bodySnap(this.starId);
    const muS = this.defs.bodies[this.starId]!.mu;
    const muO = this.defs.bodies[this.originId]!.mu;
    const muP = this.defs.bodies[this.planetId]!.mu;
    const span = this.opts.windowSpan ?? WINDOW_SPAN_SYNODIC_SHARE * synodic(muS, meanOrbit(O, S, muS).a, meanOrbit(P, S, muS).a);
    const rp = this.planetAimRadius();
    let arriveCost: (vinf: number) => number;
    if (this.planetId === this.targetId) {
      const ra = this.captureApoapsis(this.planetId, rp);
      arriveCost = (vinf) => captureDeltaVFromExcess(muP, vinf, rp, ra);
    } else {
      // the speed relative to the moon where the flyby crosses its orbit (what its capture has to take out)
      arriveCost = (vinf) => Math.sqrt(vinf * vinf + (2 * muP) / rp) - Math.sqrt(muP / rp);
    }
    // the departure from THIS parking orbit (its plane, and on an eccentric orbit its apse line, are fixed in space):
    // the periapsis burn toward the asymptote
    const r = this.v.r;
    const vel = this.v.v;
    const departCost = (vinf: Vec3): number => ejectionBurn(muO, r, vel, vinf, 0)?.deltaV ?? Infinity;
    return { origin: O, planet: P, parent: S, muParent: muS, departCost, arriveCost, fromUt, toUt: fromUt + span };
  }

  /** Apoapsis radius of the capture ellipse about a body with periapsis rp. */
  private captureApoapsis(bodyId: string, rp: number): number {
    const b = this.defs.bodies[bodyId]!;
    const soi = this.bodySnap(bodyId).soiRadius ?? 10 * b.radius;
    return Math.max(rp * 1.01, (this.opts.captureApoapsisShare ?? 0.3) * soi);
  }

  protected tick(): void {
    const s = this.s;
    if (this.held) {
      this.flyHeld();
      return;
    }
    // No plan on a state still under thrust: PilotCore ends a manoeuvre while slow engines spool down (tens of
    // metres per second still to come), and near escape that moves the next perigee by hours.
    if (this.enginesThrust() > 0) {
      this.setWarp(0);
      return;
    }
    switch (this.phase) {
      case 'window': {
        // from an eccentric orbit the plan is made a revolution ahead (the plane trim at its apoapsis comes first);
        // after a kick or a trim it is made at once
        const eccentric = this.rd.eccentricity >= CIRCULAR_ECCENTRICITY && this.rd.period !== null;
        const lead = eccentric ? ECCENTRIC_DEPARTURE_LEAD_PERIODS * this.rd.period! : this.departureLead();
        const left = this.arc!.departUt - this.kickLead - lead - s.simUt;
        if (this.kicksFlown === 0 && this.trims === 0 && left > 60) {
          this.warpFor(left);
          return;
        }
        this.setWarp(0);
        this.planDeparture();
        return;
      }
      case 'cruise': {
        if (this.v.bodyId === this.originId) {
          this.warpFor(Math.max(60, (this.soiChangeUt(s.patches.current) ?? s.simUt + 86400) - s.simUt));
          return;
        }
        if (this.v.bodyId === this.starId) {
          const next = this.soiChangeUt(s.patches.current);
          if (this.corrections === 0 && s.simUt - this.departedUt > (this.opts.correctionDelay ?? 5 * 86400)) {
            this.corrections = 1;
            this.planHeliocentricCorrection('correction');
            return;
          }
          const lateLead = next !== null ? Math.max(LATE_CORRECTION_LEAD, LATE_CORRECTION_CRUISE_SHARE * (next - this.departedUt)) : 0;
          if (this.corrections === 1 && next !== null && next - s.simUt < lateLead) {
            this.corrections = 2;
            this.planHeliocentricCorrection('late-correction');
            return;
          }
          const until = next === null ? s.simUt + 30 * 86400 : this.corrections === 1 ? next - lateLead : next;
          this.warpFor(Math.max(60, until - s.simUt) - 120);
          return;
        }
        if (this.v.bodyId === this.planetId && this.planetId !== this.targetId) {
          if (!this.decideArrival()) return;
          if (this.arrivalRecord!.choice === 'capture') {
            this.arrivalTick();
            return;
          }
          const cost = (p: readonly Patch[]): number => arrivalCost(p, this.targetId, this.planetId, this.periapsisRadius(this.targetId), this.equatorialRadius(this.targetId));
          if (!this.moonCorrected) {
            // early, at the sphere's edge: the moon on its osculating orbit (the predictor's first closest approach of a long patch is not the pass)
            this.moonCorrected = true;
            this.cmd.setTarget({ kind: 'body', id: this.targetId });
            this.planCorrection('moon-correction', this.targetId, cost, this.flybyStages(), Infinity);
            return;
          }
          const aM = meanOrbit(this.bodySnap(this.targetId), this.body(), this.defs.bodies[this.planetId]!.mu).a;
          const near = v3.len(this.v.r) < MOON_LATE_CORRECTION_RADII * aM;
          const entry = this.soiChangeUt(s.patches.current);
          if (near && this.moonLateCorrections < MOON_LATE_CORRECTIONS && (entry === null || entry - s.simUt > MOON_LATE_CORRECTION_MIN_LEAD)) {
            // late, inside MOON_LATE_CORRECTION_RADII moon orbits: the predictor's closest approach is the pass itself;
            // again (up to MOON_LATE_CORRECTIONS) while a burn left the periapsis off and the moon's sphere is far enough
            const err = signedPeriapsisError(s.patches.current, this.targetId, this.periapsisRadius(this.targetId), this.equatorialRadius(this.targetId));
            if (err === null || Math.abs(err) * 1000 > Math.max(20e3, APPROACH_TOLERANCE_SHARE * (this.periapsisRadius(this.targetId) - this.equatorialRadius(this.targetId)))) {
              this.moonLateCorrections++;
              this.planCorrection(`moon-late-correction-${this.moonLateCorrections}`, this.targetId, cost, this.moonStages(true));
              return;
            }
            this.moonLateCorrections = MOON_LATE_CORRECTIONS;
          }
          const next = this.soiChangeUt(s.patches.current);
          const inbound = this.moonLateCorrections > 0 ? null : this.radiusTime(s.patches.current, MOON_LATE_CORRECTION_RADII * aM);
          if (next !== null || inbound !== null) this.warpFor(Math.min(next ?? Infinity, inbound ?? Infinity) - s.simUt - 60);
          else this.fail(`no encounter with ${this.targetId} after the correction`);
          return;
        }
        if (this.v.bodyId === this.targetId && this.tiny === true) {
          // the closing burn set the periapsis between the ground and the sphere (what it left out of the band is
          // corrected first, at once): a circular orbit there
          // (only a path that would come to the ground or near it: a periapsis merely off the orbit radius is the
          // capture's and the circular trims' to take, and a burn this near the periapsis moves it little)
          const cur = s.patches.current[0]!;
          const peri = cur.markers.find((m) => m.kind === 'periapsis');
          const rw = this.tinyOrbitRadius();
          const R = this.equatorialRadius(this.targetId);
          const top = this.defs.bodies[this.targetId]!.radius + (this.defs.bodies[this.targetId]!.terrain?.maxElevation ?? 0);
          const low = peri === undefined || cur.conic.p / (1 + cur.conic.e) < top + TINY_SPHERE_GROUND_SHARE * (rw - top);
          if (low && this.sphereTrims < TINY_SPHERE_TRIMS && (peri === undefined || peri.ut - s.simUt > 2 * TINY_SPHERE_TRIM_LEAD)) {
            this.sphereTrims++;
            this.note(`in the sphere of ${this.targetId}: periapsis ${((cur.conic.p / (1 + cur.conic.e)) / 1000).toFixed(2)} km from its centre, wanted ${(rw / 1000).toFixed(2)} km: corrected`);
            this.runCorrection(`sphere-trim-${this.sphereTrims}`, (snap) => Math.abs(signedPeriapsisError(snap.patches.planned, this.targetId, rw, R) ?? NOTHING_FOUND), [(snap) => signedPeriapsisError(snap.patches.planned, this.targetId, rw, R)], Infinity, '', { ut: s.simUt + TINY_SPHERE_TRIM_LEAD, tolerance: 0.1, probe: 0.05, maxDeltaV: RENDEZVOUS_CLOSING_MAX });
            return;
          }
          this.planCapture();
          return;
        }
        if (this.v.bodyId === this.targetId) {
          const rp = this.periapsisRadius(this.targetId);
          const R = this.equatorialRadius(this.targetId);
          const err = costAtBody(s.patches.current, this.targetId, rp, R) ?? Infinity;
          if (!this.approachCorrected && err * 1000 > Math.max(20e3, APPROACH_TOLERANCE_SHARE * (rp - R))) {
            this.approachCorrected = true;
            // best effort: a capture at a periapsis that is off still binds the craft
            this.planCorrection('approach-correction', this.targetId, (p) => arrivalCost(p, this.targetId, '', rp, R), undefined, Infinity);
            return;
          }
          this.planCapture();
          return;
        }
        this.fail(`in the sphere of ${this.v.bodyId}, not on the way to ${this.targetId}`);
        return;
      }
      case 'orbit': {
        if (this.v.bodyId === this.targetId && this.tiny === true && this.circularizations < TINY_ORBIT_TRIMS) {
          // a tiny moon: the orbit must stay between its ground and its sphere; trims toward the circle at the orbit radius
          this.circularizations++;
          const rw = this.tinyOrbitRadius();
          const top = this.defs.bodies[this.targetId]!.radius + (this.defs.bodies[this.targetId]!.terrain?.maxElevation ?? 0);
          const soi = this.moonOrbit().soi;
          const c = s.patches.current[0]!.conic;
          const rp = c.p / (1 + c.e);
          const ra = c.e < 1 ? c.p / (1 - c.e) : Infinity;
          if (rp < top || ra > soi) {
            // above the ground: at the periapsis, the apoapsis down to it (a circle there); below it: both to the orbit radius
            const peri = s.patches.current[0]!.markers.find((m) => m.kind === 'periapsis');
            const atPeri = rp >= top && peri !== undefined && peri.ut > s.simUt + 60;
            const circle = (snap: SimSnapshot): number[] | null => {
              const p = snap.patches.planned.find((q) => q.bodyId === this.targetId && q.afterNodeId !== undefined);
              if (!p || !(p.conic.e < 1)) return null;
              const pr = p.conic.p / (1 + p.conic.e);
              const pa = p.conic.p / (1 - p.conic.e);
              return atPeri ? [(pa - rp) / 1000] : [(pr - rw) / 1000, (pa - rw) / 1000];
            };
            this.note(`about ${this.targetId}: periapsis ${(rp / 1000).toFixed(2)} km, apoapsis ${(ra / 1000).toFixed(2)} km from its centre (ground to ${(top / 1000).toFixed(2)}, sphere ${(soi / 1000).toFixed(2)}): trim to ${(rw / 1000).toFixed(2)} km`);
            this.runCorrection(`circularize-${this.circularizations}`, (snap) => Math.hypot(...(circle(snap) ?? [NOTHING_FOUND])), [circle], Infinity, '', { ut: atPeri ? peri!.ut : s.simUt + 120, tolerance: 0.1, probe: 0.02, then: () => this.go('orbit') });
            return;
          }
        }
        if (this.v.bodyId === this.targetId && this.rd.eccentricity < 1) {
          this.note(`bound about ${this.targetId}: e ${this.rd.eccentricity.toFixed(4)}, periapsis ${(this.rd.periapsisAltitude / 1000).toFixed(2)} km, apoapsis ${(this.rd.apoapsisAltitude / 1000).toFixed(2)} km`);
          this.done = true;
        } else this.fail(`not bound about ${this.targetId} after the capture (body ${this.v.bodyId}, e ${this.rd.eccentricity.toFixed(4)})`);
        return;
      }
    }
  }

  /** The time the first patch next comes in to radius `r` about its body (null when it does not, or is inside). */
  private radiusTime(patches: readonly Patch[], r: number): number | null {
    const p = patches[0];
    if (!p || v3.len(this.v.r) <= r) return null;
    const nu = conicRadiusCrossing(p.conic, r);
    if (nu === null) return null;
    const t = p.conic.tPeriapsis + timeSincePeriapsis(p.conic, -nu);
    return Number.isFinite(t) && t > this.s.simUt ? t : null;
  }

  /** The snapshot of the body the vessel is about. */
  private body(): BodySnapshot {
    return this.bodySnap(this.v.bodyId);
  }

  /** Time of the first SOI change on a patch list (null when none). */
  private soiChangeUt(patches: readonly Patch[]): number | null {
    for (const p of patches) if (p.endReason === 'soiExit' || p.endReason === 'soiEnter') return p.tEnd;
    return null;
  }

  /**
   * Cost of a heliocentric plan: for the planet itself, the arrival cost at the planet; for a moon, km of the
   * periapsis error at the moon when the plan meets it, else 1,000 + the closest approach to the moon in km along
   * the planet patch (MOON_MISS + km), else the arrival cost at the planet (NO_ENCOUNTER + its closest approach).
   */
  private heliocentricCost(patches: readonly Patch[]): number {
    if (this.planetId === this.targetId) return arrivalCost(patches, this.planetId, this.starId, this.planetAimRadius(), this.equatorialRadius(this.planetId));
    const atMoon = costAtBody(patches, this.targetId, this.periapsisRadius(this.targetId), this.equatorialRadius(this.targetId));
    if (atMoon !== null) return atMoon;
    const miss = this.moonMiss(patches);
    if (miss === null) return arrivalCost(patches, this.planetId, this.starId, this.planetAimRadius(), this.equatorialRadius(this.planetId));
    return MOON_MISS + miss / 1000;
  }

  /**
   * Closest approach to the target moon along the planned planet patch (the one after the node, else the first), m:
   * the predictor's closest-approach marker when the moon is the target, else the pilot's own, within three
   * moon-orbit radii of the periapsis, with the moon on its osculating orbit about the planet. Null without a patch
   * about the planet.
   */
  private moonMiss(patches: readonly Patch[], markers = true): number | null {
    const about = patches.filter((p) => p.bodyId === this.planetId);
    const pp = about.find((p) => p.afterNodeId !== undefined) ?? about[0];
    if (!pp) return null;
    // the predictor's own closest approach when the moon is the target (it orbits the patch's body): the ephemeris, not the osculating orbit
    let marked = Infinity;
    if (markers) for (const m of pp.markers) if (m.kind === 'closestApproach' && m.value !== undefined) marked = Math.min(marked, m.value);
    if (Number.isFinite(marked)) return marked;
    const moon = this.bodySnap(this.targetId);
    const planet = this.bodySnap(this.planetId);
    const aM = meanOrbit(moon, planet, this.defs.bodies[this.planetId]!.mu).a;
    let t0 = pp.tStart;
    let t1 = pp.tEnd;
    const nu = conicRadiusCrossing(pp.conic, 3 * aM);
    if (nu !== null) {
      const tp = pp.conic.tPeriapsis;
      const dt = Math.abs(timeSincePeriapsis(pp.conic, nu));
      if (Number.isFinite(dt)) {
        t0 = Math.max(t0, tp - dt);
        t1 = Math.min(t1, tp + dt);
      }
    }
    if (!(t1 > t0)) return null;
    return closestToMoon(pp.conic, t0, t1, moon, planet).distance;
  }

  /**
   * The moon-encounter stage of a correction: the closest approach brought to MOON_AIM_SOI_SHARE of the moon's
   * sphere, km; once the plan meets the moon, its periapsis radius about the moon stands for the closest approach
   * (an impact: negative). Null without a planet patch.
   */
  private moonApproachResidual(patches: readonly Patch[], markers: boolean): number | null {
    const soi = this.bodySnap(this.targetId).soiRadius ?? this.defs.bodies[this.targetId]!.radius * 10;
    const aim = MOON_AIM_SOI_SHARE * soi;
    const inside = signedPeriapsisError(patches, this.targetId, aim, this.equatorialRadius(this.targetId));
    if (inside !== null) return inside;
    const d = this.moonMiss(patches, markers);
    return d === null ? null : (d - aim) / 1000;
  }

  private planDeparture(): void {
    const s = this.s;
    const muO = this.defs.bodies[this.originId]!.mu;
    const prev = this.arc!;
    const here = conicFromState(muO, this.v.r, this.v.v, s.simUt);
    if (here.period === null) {
      this.fail('not on a closed orbit about the origin');
      return;
    }
    // a long departure (kicks to fly, a burn longer than the kick limit, or an eccentric orbit) is flown under the prograde hold
    const impulse = this.departureCost(prev.vInfDepart) ?? 0;
    const sched = this.kicksFlown < MAX_KICKS ? this.kickSchedule(impulse) : { kicks: [], duration: 0 };
    if (here.e >= CIRCULAR_ECCENTRICITY || sched.kicks.length > 0 || this.burnTime(impulse) > this.kickLimit()) {
      this.planLongDeparture(here, sched);
      return;
    }
    const dep = Math.max(prev.departUt, s.simUt + this.departureLead());
    const arc = windowArc(this.windowSearch(s.simUt), dep, prev.arriveUt - dep) ?? prev;
    this.arc = arc;
    const period = this.rd.period ?? 5400;
    // aimed through the origin's sphere at the planet's centre at the arrival (the search then sets the periapsis)
    const O = this.bodySnap(this.originId);
    const S = this.bodySnap(this.starId);
    const target = bodyStateAt(this.bodySnap(this.planetId), S, arc.arriveUt).r;
    let nearDt = arc.departUt - s.simUt;
    if (nearDt < 600) nearDt += period;
    const aim = O.soiRadius !== null ? aimDeparture(muO, this.v.r, this.v.v, s.simUt, O.soiRadius, O, S, this.defs.bodies[this.starId]!.mu, target, arc.arriveUt, arc.vInfDepart, nearDt) : null;
    const burn = aim?.burn ?? ejectionBurn(muO, this.v.r, this.v.v, arc.vInfDepart, nearDt);
    let initial: NodeVars;
    if (burn) {
      let dt = burn.dt;
      while (dt < 600) dt += period;
      initial = { ut: s.simUt + dt, prograde: burn.prograde, normal: burn.normal, radial: burn.radial };
      this.note(
        `departure: ${burn.deltaV.toFixed(0)} m/s at T+${dt.toFixed(0)} s (excess ${v3.len(aim?.vInf ?? arc.vInfDepart).toFixed(0)} m/s through the sphere${aim ? `, aim closed to ${aim.residual.toFixed(3)} m/s` : ''}, plane change ${((burn.planeChange * 180) / Math.PI).toFixed(1)} deg)`,
      );
    } else {
      // the asymptote is too far out of the parking plane for a periapsis on it: its projection, then the search
      const vinf = v3.len(arc.vInfDepart);
      const rPark = v3.len(this.v.r);
      const hPark = v3.normalize(v3.cross(this.v.r, this.v.v));
      const dir = ejectionPoint(muO, rPark, vinf, arc.vInfDepart, hPark);
      initial = { ut: s.simUt + 600 + timeToDirection(muO, this.v.r, this.v.v, dir), prograde: ejectionDeltaV(muO, rPark, vinf), normal: 0, radial: 0 };
      this.note(`departure: ${initial.prograde.toFixed(0)} m/s in the parking plane (the asymptote is beyond its reach out of the plane)`);
    }
    const rp = this.planetAimRadius();
    const R = this.equatorialRadius(this.planetId);
    const planet = this.planetId;
    const star = this.starId;
    const cost = (snap: SimSnapshot): number => arrivalCost(snap.patches.planned, planet, star, rp, R);
    this.beginManeuver({
      label: 'departure',
      initial,
      plan: (budget: Budget): Plan =>
        (function* (): Plan {
          const r = yield* compassSearch(
            initial,
            {
              vars: [
                { key: 'prograde', steps: [10, 2, 0.5, 0.1, 0.02] },
                { key: 'ut', steps: [60, 15, 4, 1, 0.25] },
                { key: 'normal', steps: [20, 5, 1, 0.25, 0.05] },
                { key: 'radial', steps: [20, 5, 1, 0.25, 0.05] },
              ],
              cost,
              tolerance: Math.max(5, (0.02 * rp) / 1000),
            },
            budget,
          );
          return r.best;
        })(),
      reject: (snap) => {
        const low = this.belowFloor(snap);
        if (low !== null) return low;
        const c = cost(snap);
        return c >= NO_ENCOUNTER ? `no encounter with the planet (closest approach ${c < NOTHING_FOUND ? `${(c - NO_ENCOUNTER).toFixed(0)} km` : 'not found'})` : null;
      },
      describe: (snap) => `arrival cost ${cost(snap).toFixed(1)} km`,
      timeout: initial.ut - s.simUt + 7200,
      then: () => {
        this.departedUt = this.s.simUt;
        this.go('cruise');
      },
    });
  }

  /** The lowest the predicted path about the origin may go: the atmosphere's top plus KICK_FLOOR_MARGIN of it (else the surface plus the same share of the parking altitude). */
  private originFloor(): number {
    const d = this.defs.bodies[this.originId]!;
    const R = d.shape ? d.shape.equatorialRadius : d.radius;
    return R + (d.atmosphere ? (1 + KICK_FLOOR_MARGIN) * d.atmosphere.simTop : KICK_FLOOR_MARGIN * (v3.len(this.v.r) - R));
  }

  /** Why a plan about the origin is refused: its predicted path dips below originFloor() (null when it does not). */
  private belowFloor(snap: SimSnapshot): string | null {
    const floor = this.originFloor();
    for (const p of snap.patches.planned) {
      if (p.bodyId !== this.originId) continue;
      const rp = p.conic.p / (1 + p.conic.e);
      const peri = p.markers.find((m) => m.kind === 'periapsis');
      // a periapsis behind the patch's start does not count
      if (rp < floor && (peri === undefined || peri.ut >= p.tStart)) return `the predicted path goes ${((floor - rp) / 1000).toFixed(1)} km below the atmosphere's top plus its margin`;
    }
    return null;
  }

  // ------------------------------------------------------------------------- the long departure

  /** Impulsive cost of leaving the present orbit on the excess velocity `vinf`, m/s: on a circular orbit the periapsis burn toward the asymptote (plane change and all; null out of its reach), on an eccentric one the tangential burn at its periapsis. */
  private departureCost(vinf: Vec3): number | null {
    const mu = this.defs.bodies[this.v.bodyId]!.mu;
    const c = conicFromState(mu, this.v.r, this.v.v, this.s.simUt);
    if (c.period !== null && c.e >= CIRCULAR_ECCENTRICITY) {
      const rp = c.p / (1 + c.e);
      return Math.sqrt(v3.dot(vinf, vinf) + (2 * mu) / rp) - Math.sqrt(mu * (2 / rp - 1 / c.a));
    }
    return ejectionBurn(mu, this.v.r, this.v.v, vinf, 0)?.deltaV ?? null;
  }

  /** Thrust of the vessel's engines now, N (what the spool lag leaves after a throttle cut included). */
  private enginesThrust(): number {
    let f = 0;
    for (const p of this.v.parts) for (const ms of p.modules) if (ms.type === 'engine') f += ms.thrust;
    return f;
  }

  /** The armed engines as a finite burn is planned on them (their slowest spool times), with their minimum thrust fraction. */
  private burnEngine(): (BurnEngine & { minThrottle: number }) | null {
    const eng = this.armedEngines();
    if (!eng) return null;
    let spoolUp = 0;
    for (const p of this.v.parts) {
      const def = this.defs.parts[p.def];
      if (!def) continue;
      for (let m = 0; m < p.modules.length; m++) {
        const ms = p.modules[m]!;
        const md = def.modules[m]!;
        if (ms.type === 'engine' && md.type === 'engine' && !md.fixedBurn && ms.active && !ms.flameout) spoolUp = Math.max(spoolUp, md.spoolUp);
      }
    }
    return { thrust: eng.thrust, ve: eng.isp * G0_STD, spoolUp, spoolDown: eng.spoolDown, minThrottle: eng.minThrottle };
  }

  /**
   * The next step of a long departure from the orbit `c` (the craft coasting on it): a perigee kick while the
   * schedule has one, else the plane trim at the apoapsis when the wanted asymptote lies out of the orbit plane,
   * else the escape. Each is planned as the finite burn it is and flown under an SAS hold (flyHeld).
   */
  private planLongDeparture(c: ConicElements, sched: { kicks: number[]; duration: number }): void {
    const s = this.s;
    const muO = this.defs.bodies[this.originId]!.mu;
    const muS = this.defs.bodies[this.starId]!.mu;
    const O = this.bodySnap(this.originId);
    const S = this.bodySnap(this.starId);
    const eng = this.burnEngine();
    if (!eng || O.soiRadius === null || c.period === null) {
      this.fail('no armed engine, or no sphere to leave, for the departure');
      return;
    }
    const soi = O.soiRadius;
    const period = c.period;
    const prev = this.arc!;
    const circular = c.e < CIRCULAR_ECCENTRICITY;
    const rp = c.p / (1 + c.e);
    const vp = Math.sqrt(muO * (2 / rp - 1 / c.a));
    const floor = this.originFloor();
    const R = this.equatorialRadius(this.originId);
    const minLead = HOLD_ALIGN_LEAD + 120;
    const mass = this.rd.mass;
    const perigeeUt = c.tPeriapsis + Math.ceil((s.simUt - c.tPeriapsis) / period) * period;
    const planetAt = (ut: number): Vec3 => bodyStateAt(this.bodySnap(this.planetId), S, ut).r;
    const refuse = (low: number): void => this.fail(`plan rejected: the predicted path goes ${((floor - low) / 1000).toFixed(1)} km below the atmosphere's top plus its margin`);

    if (sched.kicks.length > 0) {
      const kick = sched.kicks[0]!;
      const tb = this.burnTime(kick);
      let centreUt = perigeeUt;
      let wantP: Vec3 | null = null;
      if (circular) {
        // the perigee the kicks keep: where an impulse on this orbit leaves on the asymptote of the departure that follows the kicks' orbits
        const departUt = Math.max(prev.departUt, s.simUt + sched.duration + minLead + tb);
        const arc = windowArc(this.windowSearch(s.simUt), departUt, prev.arriveUt - departUt) ?? prev;
        this.arc = arc;
        const aim = aimDeparture(muO, this.v.r, this.v.v, s.simUt, soi, O, S, muS, planetAt(arc.arriveUt), arc.arriveUt, arc.vInfDepart, arc.departUt - s.simUt);
        const point = ejectionBurn(muO, this.v.r, this.v.v, aim?.vInf ?? arc.vInfDepart, 0);
        if (!point) {
          this.fail("the departure's asymptote is beyond the reach of this orbit's plane");
          return;
        }
        centreUt = s.simUt + point.dt;
        wantP = v3.normalize(stateOnConic(c, centreUt).r);
      }
      while (centreUt - tb / 2 < s.simUt + minLead) centreUt += period;
      const energy = ((vp + kick) * (vp + kick)) / 2 - muO / rp;
      const stop = (r: Vec3, v: Vec3): boolean => orbitalEnergy(muO, r, v) >= energy;
      const maxDuration = 4 * tb + 600;
      const run = (ignitionUt: number): FiniteBurn | null => {
        const at = stateOnConic(c, ignitionUt);
        return integrateHoldBurn(muO, at.r, at.v, ignitionUt, mass, eng, 'prograde', stop, maxDuration);
      };
      let ignitionUt = centreUt - tb / 2;
      let plan = run(ignitionUt);
      if (plan && wantP) {
        // on a circular orbit a shift of the ignition turns the whole burn about the centre: the new perigee onto the wanted point
        const P1 = conicFromState(muO, plan.r, plan.v, plan.endUt).P;
        ignitionUt -= (Math.atan2(v3.dot(v3.cross(wantP, P1), c.W), v3.dot(wantP, P1)) * period) / (2 * Math.PI);
        while (ignitionUt < s.simUt + minLead) ignitionUt += period;
        plan = run(ignitionUt);
      }
      if (!plan) {
        this.fail(`the kick of ${kick.toFixed(0)} m/s cannot be planned on these engines`);
        return;
      }
      const after = conicFromState(muO, plan.r, plan.v, plan.endUt);
      const low = Math.min(plan.minRadius, after.p / (1 + after.e));
      if (low < floor) {
        refuse(low);
        return;
      }
      this.kicksFlown++;
      this.note(
        `kick ${this.kicksFlown}: ${plan.deltaV.toFixed(0)} m/s under the prograde hold from T+${(ignitionUt - s.simUt).toFixed(0)} s for ${(plan.cutoffUt - plan.ignitionUt).toFixed(0)} s (${this.kickLimit().toFixed(0)} s allowed), to an orbit of ${((after.period ?? 0) / 3600).toFixed(2)} h with its perigee at ${((after.p / (1 + after.e) - R) / 1000).toFixed(0)} km and its apoapsis at ${((after.p / (1 - after.e) - R) / 1000).toFixed(0)} km; lowest on the way ${((plan.minRadius - R) / 1000).toFixed(0)} km`,
      );
      this.beginHeld({ label: `kick-${this.kicksFlown}`, hold: 'prograde', ignitionUt, lever: 1, stop, maxDuration, planned: plan.deltaV, then: () => this.go('window') });
      return;
    }

    // the perigee passage of the escape: the one nearest the window that leaves time for the hold (a circular orbit: any point)
    const tbEscape = this.burnTime(this.departureCost(prev.vInfDepart) ?? 0);
    let departUt = Math.max(prev.departUt, s.simUt + minLead + tbEscape);
    if (!circular) {
      let first = perigeeUt;
      while (first - tbEscape < s.simUt + minLead) first += period;
      departUt = first + Math.max(0, Math.round((prev.departUt - first) / period)) * period;
    }
    const aimAt = (ut: number): { arc: WindowArc; wanted: Vec3; beta: number } => {
      const arc = windowArc(this.windowSearch(s.simUt), ut, prev.arriveUt - ut) ?? prev;
      // the asymptote the transfer wants in space: an impulse aimed through the sphere, plane change and all
      const free = aimDeparture(muO, this.v.r, this.v.v, s.simUt, soi, O, S, muS, planetAt(arc.arriveUt), arc.arriveUt, arc.vInfDepart, ut - s.simUt);
      const wanted = free?.vInf ?? arc.vInfDepart;
      return { arc, wanted, beta: Math.asin(Math.max(-1, Math.min(1, v3.dot(v3.normalize(wanted), c.W)))) };
    };
    let want = aimAt(departUt);
    if (!circular && this.trims === 0 && Math.abs(want.beta) > PLANE_TRIM_TOLERANCE) {
      // a fresh eccentric orbit whose apoapsis before the departure is already behind: one revolution later, trimmed
      if (departUt - period / 2 < s.simUt + minLead) {
        departUt += period;
        want = aimAt(departUt);
      }
      const apoUt = departUt - period / 2;
      const sHat = v3.normalize(want.wanted);
      const along = v3.dot(sHat, c.Q);
      const sign = Math.sign(want.beta);
      // thrust along the normal at the apoapsis tilts the plane about the apse line: against the side the asymptote lies on
      const hold: HoldDirection = sign * along > 0 ? 'antinormal' : 'normal';
      const stop = (r: Vec3, v: Vec3): boolean => sign * v3.dot(v3.normalize(v3.cross(r, v)), sHat) <= 0;
      const ignitionUt = apoUt - eng.spoolUp / 2;
      const at = stateOnConic(c, ignitionUt);
      const plan = integrateHoldBurn(muO, at.r, at.v, ignitionUt, mass, eng, hold, stop, 900, eng.minThrottle, 0.05);
      this.trims++;
      if (plan) {
        this.arc = want.arc;
        const atPerigee = 2 * Math.sqrt(v3.dot(want.wanted, want.wanted) + (2 * muO) / rp) * Math.sin(Math.abs(want.beta) / (2 * Math.max(0.2, Math.abs(along))));
        this.note(
          `plane trim: the wanted asymptote lies ${(want.beta / DEG).toFixed(3)} deg out of the orbit plane; ${plan.deltaV.toFixed(1)} m/s under the ${hold} hold at the apoapsis, T+${(ignitionUt - s.simUt).toFixed(0)} s (the same turn in the escape burn at the perigee: about ${atPerigee.toFixed(0)} m/s)`,
        );
        this.beginHeld({ label: 'plane-trim', hold, ignitionUt, lever: eng.minThrottle, stop, maxDuration: 900, planned: plan.deltaV, then: () => this.go('window') });
        return;
      }
      this.note(`plane trim: none can be planned for ${(want.beta / DEG).toFixed(3)} deg at the apoapsis; the cruise correction takes it`);
    }

    this.arc = want.arc;
    const arc = want.arc;
    const aim = aimEscape(muO, this.v.r, this.v.v, s.simUt, mass, eng, soi, O, S, muS, planetAt(arc.arriveUt), arc.arriveUt, want.wanted, circular ? s.simUt + minLead : departUt - period / 2);
    if (!aim) {
      this.fail('no escape toward the window can be planned from this orbit on these engines');
      return;
    }
    const plan = aim.plan;
    if (Math.abs(plan.inPlaneError) > ESCAPE_IN_PLANE_LIMIT) {
      this.fail(`plan rejected: the orbit's apse line is too far off the departure's asymptote (${(plan.inPlaneError / DEG).toFixed(2)} deg left with the ignition time solved)`);
      return;
    }
    if (plan.burn.minRadius < floor) {
      refuse(plan.burn.minRadius);
      return;
    }
    if (plan.burn.deltaV > this.rd.deltaVTotal) {
      this.fail(`the escape needs ${plan.burn.deltaV.toFixed(0)} m/s; the ship holds ${this.rd.deltaVTotal.toFixed(0)}`);
      return;
    }
    const energy = v3.dot(aim.vInf, aim.vInf) / 2;
    const record: EscapeRecord = {
      centreUt: plan.centreUt,
      ignitionUt: plan.burn.ignitionUt,
      cutoffUt: plan.burn.cutoffUt,
      wanted: aim.vInf,
      planned: plan.vInf,
      plannedDeltaV: plan.burn.deltaV,
      impulsive: plan.impulsive,
      outOfPlane: plan.outOfPlane,
      lowestAltitude: plan.burn.minRadius - R,
      flownIgnitionUt: NaN,
      flownDeltaV: NaN,
      flown: null,
      flownAngle: NaN,
    };
    this.escapeRecord = record;
    this.note(
      `escape: ${plan.burn.deltaV.toFixed(0)} m/s under the prograde hold from T+${(plan.burn.ignitionUt - s.simUt).toFixed(0)} s for ${(plan.burn.cutoffUt - plan.burn.ignitionUt).toFixed(0)} s, ${(plan.centreUt - plan.burn.ignitionUt).toFixed(0)} s before the perigee to ${(plan.burn.cutoffUt - plan.centreUt).toFixed(0)} s after it (the impulse there ${plan.impulsive.toFixed(0)} m/s: finite-burn loss ${(plan.burn.deltaV - plan.impulsive).toFixed(0)}); excess ${v3.len(aim.vInf).toFixed(0)} m/s through the sphere, aim closed to ${aim.residual.toFixed(3)} m/s, ${(plan.outOfPlane / DEG).toFixed(3)} deg out of the plane (${aim.miss.toFixed(1)} m/s at the sphere's edge left to the correction); lowest ${((plan.burn.minRadius - R) / 1000).toFixed(0)} km`,
    );
    this.beginHeld({
      label: 'departure',
      hold: 'prograde',
      ignitionUt: plan.burn.ignitionUt,
      lever: 1,
      stop: (r, v) => orbitalEnergy(muO, r, v) >= energy,
      maxDuration: 3 * (plan.burn.cutoffUt - plan.burn.ignitionUt) + 600,
      planned: plan.burn.deltaV,
      then: () => {
        const asy = asymptoteOf(muO, this.v.r, this.v.v);
        record.flownDeltaV = this.dvFlown['departure'] ?? NaN;
        if (asy) {
          record.flown = v3.scale(asy.dir, asy.vinf);
          record.flownAngle = Math.acos(Math.max(-1, Math.min(1, v3.dot(asy.dir, v3.normalize(record.wanted)))));
          this.note(`escape flown: ${record.flownDeltaV.toFixed(0)} m/s of ${record.plannedDeltaV.toFixed(0)} planned; excess ${asy.vinf.toFixed(1)} m/s of ${v3.len(record.wanted).toFixed(1)} wanted, the asymptote ${(record.flownAngle / DEG).toFixed(3)} deg from the wanted one`);
        }
        this.departedUt = this.s.simUt;
        this.go('cruise');
      },
    });
  }

  /** Fly a burn under an SAS hold: rails warp to HOLD_ALIGN_LEAD before the ignition, the hold, the lever at the ignition, the cut when `stop` holds, then the engines' tail. */
  private beginHeld(b: Omit<HeldBurn, 'stage' | 'ignitedUt' | 'deltaVBefore'>): void {
    for (const n of this.s.nodes) this.cmd.removeNode(n.id);
    this.held = { ...b, stage: 'coast', ignitedUt: NaN, deltaVBefore: NaN };
    this.go(`${b.label}:coast`, b.ignitionUt - this.s.simUt + 7200);
  }

  private flyHeld(): void {
    const h = this.held!;
    const s = this.s;
    const tts = h.ignitionUt - s.simUt;
    switch (h.stage) {
      case 'coast': {
        if (tts > HOLD_ALIGN_LEAD + 5) {
          this.warpFor(tts - HOLD_ALIGN_LEAD);
          return;
        }
        this.setWarp(0);
        h.stage = 'align';
        this.go(`${h.label}:align`, Math.max(0, tts) + HOLD_ALIGN_PATIENCE + 600);
        return;
      }
      case 'align': {
        // the orbital markers, not the surface ones: the hold follows the velocity about the body
        if (s.navball.mode !== 'orbit') this.cmd.setNavballMode('orbit');
        this.ensureSas(h.hold);
        this.ensureRcs(true);
        const marker = s.navball.markers[h.hold];
        const err = Math.acos(Math.max(-1, Math.min(1, marker.y)));
        this.cruiseWarp(tts > 6);
        if (tts <= 0 && (err < HOLD_ALIGN_TOLERANCE || tts < -HOLD_ALIGN_PATIENCE)) {
          if (err >= HOLD_ALIGN_TOLERANCE) this.note(`warning: ignition ${(err / DEG).toFixed(1)} deg off the ${h.hold} hold`);
          h.stage = 'burn';
          h.ignitedUt = s.simUt;
          h.deltaVBefore = this.rd.deltaVTotal;
          this.go(`${h.label}:burn`, h.maxDuration + 60);
        }
        return;
      }
      case 'burn': {
        this.ensureSas(h.hold);
        const eng = this.armedEngines();
        const thrust = this.enginesThrust();
        if (!eng || !(this.rd.mass > 0)) {
          this.fail('no armed engine during the burn');
          return;
        }
        if (h.stop(this.v.r, velocityAfterTail(h.hold, this.v.r, this.v.v, thrust / this.rd.mass, eng.spoolDown))) {
          this.out.throttle = 0;
          h.stage = 'tail';
          this.go(`${h.label}:tail`, 600 + 20 * eng.spoolDown);
          return;
        }
        if (s.simUt - h.ignitedUt > h.maxDuration) {
          this.fail(`no cut-off after ${h.maxDuration.toFixed(0)} s of the ${h.label} burn`);
          return;
        }
        this.out.throttle = this.leverFor(h.lever, eng.minThrottle);
        this.cruiseWarp(h.maxDuration > 1200);
        return;
      }
      case 'tail': {
        this.out.throttle = 0;
        this.cruiseWarp(false);
        if (this.enginesThrust() > 0) return;
        this.ensureSas('stability');
        const flown = h.deltaVBefore - this.rd.deltaVTotal;
        this.dvFlown[h.label] = (this.dvFlown[h.label] ?? 0) + flown;
        this.held = null;
        this.note(`burn complete under the ${h.hold} hold: ${flown.toFixed(1)} m/s flown (${h.planned.toFixed(1)} planned), ${(s.simUt - h.ignitedUt).toFixed(0)} s from the ignition to the end of the tail`);
        h.then();
        return;
      }
    }
  }

  private planHeliocentricCorrection(label: string): void {
    const cost = (snap: SimSnapshot): number => this.heliocentricCost(snap.patches.planned);
    const limit = NO_ENCOUNTER;
    if (this.planetId !== this.targetId && !this.decideArrival()) return;
    const sequence = this.arrivalRecord?.choice === 'capture';
    this.note(`${label}: cost before ${(sequence ? this.aimCost(this.s.patches.current) : this.heliocentricCost(this.s.patches.current)).toFixed(1)}`);
    if (this.planetId === this.targetId) {
      const rp = this.planetAimRadius();
      const R = this.equatorialRadius(this.planetId);
      this.runCorrection(label, cost, [(snap) => signedPeriapsisError(snap.patches.planned, this.planetId, rp, R)], limit, `no encounter with ${this.planetId}`);
    } else if (sequence) {
      // the capture sequence is decided here, far out, where the aim is nearly free: the B-plane point of the prograde
      // hyperbola whose periapsis lies in the moon's plane at the radius the plan chose
      this.runCorrection(label, (snap) => this.aimCost(snap.patches.planned), [(snap) => this.aimResidual(snap.patches.planned)], limit, `no approach of ${this.planetId} with its periapsis in the plane of ${this.targetId}`);
    } else {
      // a moon met on the flyby (not a tiny one, which is met after a capture at the planet): the tangent prograde pass first
      const pp = this.planetPatch(this.s.patches.current);
      const flyby = pp !== null && pp.conic.a < 0 && !this.crossingTooShort(-this.defs.bodies[this.planetId]!.mu / pp.conic.a);
      this.runCorrection(label, cost, flyby ? this.flybyStages() : this.moonStages(false), limit, `no encounter with ${this.planetId}`);
    }
  }

  /**
   * The flyby that meets the target moon at the least relative speed, as residuals of a plan (km): the planet
   * patch's B-plane point against that of the PROGRADE hyperbola whose periapsis lies on the moon's orbit, in the
   * moon's plane (two components), and the moon's arc from that periapsis point at the patch's periapsis time
   * (the timing: the moon on its osculating orbit). A closest approach alone is also met by a pass that crosses the
   * moon's orbit steeply on the way in, at several times the speed. Null without a hyperbolic planet patch.
   */
  private flybyResidual(patches: readonly Patch[]): number[] | null {
    const p = this.planetPatch(patches);
    if (!p || !(p.conic.e > 1) || !(p.conic.a < 0)) return null;
    const c = p.conic;
    const mu = this.defs.bodies[this.planetId]!.mu;
    const orbit = this.moonOrbit();
    const cosInf = -1 / c.e;
    const sinInf = Math.sqrt(1 - cosInf * cosInf);
    // where the craft comes from (the direction of its position far out on the way in), and the way it moves there
    const from = v3.add(v3.scale(c.P, cosInf), v3.scale(c.Q, -sinInf));
    const sIn = v3.scale(from, -1);
    const B = v3.scale(v3.cross(sIn, c.W), -c.a * Math.sqrt(c.e * c.e - 1));
    const vinf2 = -mu / c.a;
    // the wanted periapsis point lies IN the moon's plane (the moon must be able to be there), the asymptote's
    // turn angle round from where the craft comes, the way the moon goes; the wanted plane holds both
    const fIn = v3.reject(from, orbit.W);
    const fLen = v3.len(fIn);
    const cosA = fLen > 1e-9 ? -1 / ((1 + (orbit.a * vinf2) / mu) * fLen) : 2;
    if (!(Math.abs(cosA) < 1)) return null;
    const fHat = v3.scale(fIn, 1 / fLen);
    const PT = v3.add(v3.scale(fHat, cosA), v3.scale(v3.cross(orbit.W, fHat), Math.sqrt(1 - cosA * cosA)));
    const hT = v3.normalize(v3.cross(from, PT));
    const BT = v3.scale(v3.cross(sIn, hT), orbit.a * Math.sqrt(1 + (2 * mu) / (orbit.a * vinf2)));
    const m = bodyStateAt(this.bodySnap(this.targetId), this.bodySnap(this.planetId), c.tPeriapsis).r;
    const arc = Math.atan2(v3.dot(v3.cross(PT, m), orbit.W), v3.dot(PT, m)) * orbit.a;
    const d = v3.sub(B, BT);
    return [v3.dot(d, v3.normalize(v3.cross(sIn, hT))) / 1000, v3.dot(d, hT) / 1000, arc / 1000];
  }

  /** The stages of a correction toward a moon met on the flyby: the tangent prograde pass with the moon at its periapsis, then the periapsis about the moon. */
  private flybyStages(): ((snap: SimSnapshot) => number | number[] | null)[] {
    const rp = this.periapsisRadius(this.targetId);
    const R = this.equatorialRadius(this.targetId);
    return [(snap) => this.flybyResidual(snap.patches.planned), (snap) => signedPeriapsisError(snap.patches.planned, this.targetId, rp, R)];
  }

  /** The two stages of a correction toward the target moon: into its sphere, then the periapsis about it. */
  private moonStages(markers: boolean): ((snap: SimSnapshot) => number | null)[] {
    const rp = this.periapsisRadius(this.targetId);
    const R = this.equatorialRadius(this.targetId);
    return [(snap) => this.moonApproachResidual(snap.patches.planned, markers), (snap) => signedPeriapsisError(snap.patches.planned, this.targetId, rp, R)];
  }

  /** A correction toward `bodyId`; `limit`: the cost at or above which the plan is rejected (Infinity: an early correction that only brings the miss down). */
  private planCorrection(label: string, bodyId: string, costOf: (p: readonly Patch[]) => number, stages?: ((snap: SimSnapshot) => number | number[] | null)[], limit = NO_ENCOUNTER): void {
    const rp = this.periapsisRadius(bodyId);
    const R = this.equatorialRadius(bodyId);
    this.note(`${label}: arrival cost before ${costOf(this.s.patches.current).toFixed(1)} km`);
    this.runCorrection(label, (snap) => costOf(snap.patches.planned), stages ?? [(snap) => signedPeriapsisError(snap.patches.planned, bodyId, rp, R)], limit, `no encounter with ${bodyId}`);
  }

  /**
   * A correction node 15 minutes ahead: the smallest burn that removes the error of each stage in turn (Newton on
   * the stage's signed residual with the minimum-norm step, planner.ts `minNormNewton`: for the planet, the
   * periapsis error; for a moon, first the closest approach, then the periapsis about it). When the first stage
   * has nothing to measure yet (no patch about the planet), a compass search on `cost` comes first.
   */
  private runCorrection(
    label: string,
    cost: (snap: SimSnapshot) => number,
    stages: ((snap: SimSnapshot) => number | number[] | null)[],
    limit: number,
    why: string,
    opts: { ut?: number; tolerance?: number; maxDeltaV?: number; initial?: Partial<NodeVars>; probe?: number; then?: () => void; refuse?: (snap: SimSnapshot) => string | null } = {},
  ): void {
    const start: NodeVars = { ut: opts.ut ?? this.s.simUt + 900, prograde: 0, normal: 0, radial: 0, ...opts.initial };
    const tolerance = opts.tolerance ?? 2;
    const probe = opts.probe ?? 0.5;
    const vars = [
      { key: 'prograde' as const, probe, maxStep: 200 * probe },
      { key: 'normal' as const, probe, maxStep: 200 * probe },
      { key: 'radial' as const, probe, maxStep: 200 * probe },
    ];
    const asResiduals =
      (f: (snap: SimSnapshot) => number | number[] | null) =>
      (snap: SimSnapshot): number[] | null => {
        const e = f(snap);
        return e === null ? null : Array.isArray(e) ? e : [e];
      };
    this.beginManeuver({
      label,
      initial: start,
      plan: (budget: Budget): Plan =>
        (function* (): Plan {
          let x = start;
          for (let i = 0; i < stages.length; i++) {
            let r = yield* minNormNewton(x, { vars, residuals: asResiduals(stages[i]!), tolerance, maxIterations: 12 }, budget);
            if (!Number.isFinite(r.cost) && i === 0) {
              const c = yield* compassSearch(
                x,
                {
                  vars: [
                    { key: 'prograde', steps: [20, 5, 1, 0.25, 0.05] },
                    { key: 'normal', steps: [20, 5, 1, 0.25, 0.05] },
                    { key: 'radial', steps: [20, 5, 1, 0.25, 0.05] },
                  ],
                  cost,
                  tolerance: 50,
                },
                budget,
              );
              x = c.best;
              r = yield* minNormNewton(x, { vars, residuals: asResiduals(stages[i]!), tolerance, maxIterations: 12 }, budget);
            }
            if (Number.isFinite(r.cost)) x = r.best;
          }
          return x;
        })(),
      reject: (snap) => {
        const n = snap.nodes[0];
        if (opts.maxDeltaV !== undefined && n && Math.hypot(n.dv.prograde, n.dv.normal, n.dv.radial) > opts.maxDeltaV) return `the ${label} burn exceeds ${opts.maxDeltaV} m/s`;
        const refused = opts.refuse ? opts.refuse(snap) : null;
        if (refused !== null) return refused;
        return cost(snap) >= limit ? `${why} (${stages.map((f, i) => `stage ${i + 1} residual ${JSON.stringify(f(snap))} km`).join(', ')})` : null;
      },
      describe: (snap) => `cost after ${cost(snap).toFixed(1)}`,
      skipBelow: opts.probe !== undefined ? 0.12 : 0.3,
      then: opts.then ?? ((): void => this.go('cruise')),
    });
  }

  /** Capture at the periapsis about `bodyId` (default the target) into its capture ellipse (a tiny moon: a circular orbit there). */
  private planCapture(bodyId = this.targetId, then: () => void = () => this.go('orbit')): void {
    const s = this.s;
    const p = s.patches.current[0];
    const peri = p?.markers.find((m) => m.kind === 'periapsis');
    if (!p || p.bodyId !== bodyId || !peri) {
      this.fail(`no periapsis about ${bodyId} to capture at`);
      return;
    }
    const body = this.defs.bodies[bodyId]!;
    const rp = v3.len(peri.r);
    const ra = bodyId === this.targetId && this.isTinyMoon() ? rp : this.captureApoapsis(bodyId, rp);
    const aHyp = p.conic.a;
    let dv = aHyp < 0 ? captureDeltaV(body.mu, aHyp, rp, ra) : Math.sqrt(body.mu * (2 / rp - 1 / aHyp)) - Math.sqrt(body.mu * (2 / rp - 2 / (rp + ra)));
    this.note(`capture about ${bodyId}: ${dv.toFixed(1)} m/s retrograde at periapsis ${((rp - this.equatorialRadius(bodyId)) / 1000).toFixed(2)} km`);
    // a burn that sweeps more than KICK_ARC of true anomaly at the periapsis speed is not flown on a node
    const vPeri = Math.sqrt(body.mu * (2 / rp - 1 / aHyp));
    if (aHyp < 0 && this.burnTime(dv) > (KICK_ARC * rp) / vPeri) {
      this.planHeldCapture(bodyId, rp, then);
      return;
    }
    // what the ship holds bounds the capture: a wider ellipse is still a bound orbit, down to the parabola
    const have = this.rd.deltaVTotal - CAPTURE_RESERVE;
    if (dv > have) {
      const toBound = (aHyp < 0 ? Math.sqrt(body.mu * (2 / rp - 1 / aHyp)) : 0) - Math.sqrt((2 * body.mu) / rp);
      if (!(have > toBound * (1 + CAPTURE_BOUND_MARGIN))) {
        this.fail(`the capture about ${bodyId} needs ${toBound.toFixed(0)} m/s to be bound at all; the ship holds ${this.rd.deltaVTotal.toFixed(0)}`);
        return;
      }
      this.note(`the ship holds ${this.rd.deltaVTotal.toFixed(0)} m/s: the capture is ${have.toFixed(0)} m/s into a wider ellipse (bound from ${toBound.toFixed(0)} m/s)`);
      dv = have;
    }
    if (!(dv > 0.12)) {
      then();
      return;
    }
    this.beginManeuver({
      label: bodyId === this.targetId ? 'capture' : `capture-${bodyId}`,
      initial: { ut: peri.ut, prograde: -dv, normal: 0, radial: 0 },
      trim: bodyId === this.targetId && this.isTinyMoon(),
      timeout: peri.ut - s.simUt + 7200,
      then,
    });
  }

  /**
   * The lowest a capture burn and the orbit it leaves may come to a body's centre, the higher of two:
   *   - its air's top plus KICK_FLOOR_MARGIN of it, above the body's SPHEROID under the periapsis (`sinLat`: the
   *     sine of its planetocentric latitude; the equator, the highest, by default): the air, its entry event and
   *     the altitude read-outs follow the spheroid, and the mean sphere of an oblate giant stands thousands of
   *     kilometres off it;
   *   - its highest ground (the definition's declared `maxElevation`, the top of the terrain's elevation range:
   *     never a height query) plus CAPTURE_GROUND_MARGIN, above the sphere of its REFERENCE RADIUS: terrain heights
   *     are metres above that radius, whatever the body's shape.
   */
  private captureFloor(bodyId: string, sinLat = 0): number {
    const d = this.defs.bodies[bodyId]!;
    const spheroid = d.shape ? spheroidRadius(d.shape.equatorialRadius, d.shape.polarRadius, sinLat) : d.radius;
    const air = d.atmosphere ? spheroid + (1 + KICK_FLOOR_MARGIN) * d.atmosphere.simTop : 0;
    const ground = d.terrain || !d.atmosphere ? d.radius + (d.terrain?.maxElevation ?? 0) + CAPTURE_GROUND_MARGIN : 0;
    return Math.max(air, ground);
  }

  /** The unit vector of a body's north pole in the axes its vessels' states are in (its spin axis). */
  private poleOf(bodyId: string): Vec3 {
    return quat.rotate(this.bodySnap(bodyId).qFixedToRoot, { x: 0, y: 0, z: 1 });
  }

  /**
   * A long capture, planned as the finite burn it is (planCaptureBurn) and flown under the SAS `retrograde` hold:
   * the ignition time of least delta-v whose thrust arc, and the orbit it leaves, stay above captureFloor; the
   * throttle cut when the energy the engines' tail will leave is the wanted ellipse's. A plan that would come
   * below the floor raises the approach periapsis first (the cruise tick then flies the approach correction and
   * comes back here); a ship that holds too little for the wanted ellipse takes a wider one.
   */
  private planHeldCapture(bodyId: string, rp: number, then: () => void, apoapsis?: number): void {
    const s = this.s;
    const mu = this.defs.bodies[bodyId]!.mu;
    const eng = this.burnEngine();
    if (!eng) {
      this.fail('no armed engine for the capture');
      return;
    }
    const R = this.equatorialRadius(bodyId);
    // the floor under the periapsis of the approach: the spheroid at its latitude (the equatorial radius under a periapsis on the equator)
    const here = conicFromState(mu, this.v.r, this.v.v, s.simUt);
    const sinLat = v3.dot(here.P, this.poleOf(bodyId));
    const floor = this.captureFloor(bodyId, sinLat);
    // the approach periapsis above the spheroid: the pilot's own reckoning (the plan works in radii from the centre,
    // on a burn not flown yet), and beside it what the map's periapsis marker shows (Marker.altitudeAsl)
    const shape = this.defs.bodies[bodyId]!.shape;
    const ownAsl = rp - (shape ? spheroidRadius(shape.equatorialRadius, shape.polarRadius, sinLat) : this.defs.bodies[bodyId]!.radius);
    const shownAsl = s.patches.current[0]?.markers.find((m) => m.kind === 'periapsis')?.altitudeAsl ?? NaN;
    const soi = this.bodySnap(bodyId).soiRadius ?? 10 * this.defs.bodies[bodyId]!.radius;
    const have = this.rd.deltaVTotal - CAPTURE_RESERVE;
    let plan: CapturePlan | null = null;
    let share = NaN;
    let energy = NaN;
    // an apoapsis asked for (the capture orbit of an arrival for a moon, phased with the moon) is the one ellipse tried
    for (const sh of apoapsis !== undefined ? [apoapsis / soi] : [this.opts.captureApoapsisShare ?? 0.3, ...CAPTURE_WIDER_SHARES]) {
      const e = -mu / (rp + Math.max(rp * 1.01, sh * soi));
      const p = planCaptureBurn(mu, this.v.r, this.v.v, s.simUt, this.rd.mass, eng, e, floor, s.simUt + HOLD_ALIGN_LEAD + 60);
      if (!p) continue;
      plan = p;
      share = sh;
      energy = e;
      if (!p.feasible || p.burn.deltaV <= have) break;
    }
    if (!plan) {
      this.fail(`no capture about ${bodyId} can be planned on these engines from this approach`);
      return;
    }
    if (!plan.feasible) {
      const atPlanet = bodyId === this.planetId && bodyId !== this.targetId && this.arrivalRecord?.choice === 'capture';
      if ((bodyId !== this.targetId && !atPlanet) || this.captureRaises >= CAPTURE_RAISES) {
        this.fail(`plan rejected: the capture burn would come ${((floor - plan.lowest) / 1000).toFixed(1)} km below the floor of ${((floor - R) / 1000).toFixed(1)} km about ${bodyId}`);
        return;
      }
      this.captureRaises++;
      const raised = rp + Math.max(25e3, 0.15 * (rp - R), 1.3 * (floor - plan.lowest) + 5e3);
      if (atPlanet) {
        // the approach is aimed again, at once, at the raised periapsis (arrivalTick)
        this.arrivalAimRadius = raised;
        this.aimForced = true;
        this.ar = 1;
      } else {
        this.captureAim = raised;
        this.approachCorrected = false;
      }
      this.note(
        `capture: the burn under the retrograde hold (${plan.burn.deltaV.toFixed(0)} m/s) and the orbit it leaves would come to ${((plan.lowest - R) / 1000).toFixed(1)} km, the floor is ${((floor - R) / 1000).toFixed(1)} km: the approach periapsis is raised from ${((rp - R) / 1000).toFixed(1)} to ${((raised - R) / 1000).toFixed(1)} km`,
      );
      return;
    }
    if (plan.burn.deltaV > have) {
      this.fail(`the capture about ${bodyId} needs ${plan.burn.deltaV.toFixed(0)} m/s as a finite burn into the widest ellipse; the ship holds ${this.rd.deltaVTotal.toFixed(0)}`);
      return;
    }
    const label = bodyId === this.targetId ? 'capture' : `capture-${bodyId}`;
    const record: CaptureRecord = {
      bodyId,
      periapsisUt: plan.periapsisUt,
      approachAltitude: rp - R,
      ignitionUt: plan.burn.ignitionUt,
      cutoffUt: plan.burn.cutoffUt,
      plannedDeltaV: plan.burn.deltaV,
      impulsive: plan.impulsive,
      lowestAltitude: plan.lowest - R,
      floorAltitude: floor - R,
      apoapsisShare: share,
      flownDeltaV: NaN,
    };
    if (bodyId === this.targetId) this.captureRecord = record;
    else if (bodyId === this.planetId) this.planetCaptureRecord = record;
    if (this.arrivalRecord && bodyId === this.planetId && bodyId !== this.targetId) {
      this.arrivalRecord.captureFloor = floor;
      this.arrivalRecord.approachAltitudeOwn = ownAsl;
      this.arrivalRecord.approachAltitudeAsl = shownAsl;
    }
    this.note(
      `capture under the retrograde hold: ${plan.burn.deltaV.toFixed(0)} m/s from T+${(plan.burn.ignitionUt - s.simUt).toFixed(0)} s for ${(plan.burn.cutoffUt - plan.burn.ignitionUt).toFixed(0)} s, ${(plan.periapsisUt - plan.burn.ignitionUt).toFixed(0)} s before the approach periapsis to ${(plan.burn.cutoffUt - plan.periapsisUt).toFixed(0)} s after it (the impulse there ${plan.impulsive.toFixed(0)} m/s: finite-burn loss ${(plan.burn.deltaV - plan.impulsive).toFixed(0)}), into an ellipse of apoapsis ${share.toFixed(4)} of the sphere; lowest ${((plan.burn.minRadius - R) / 1000).toFixed(1)} km on the way, periapsis left ${((plan.periapsis - R) / 1000).toFixed(1)} km (floor ${((floor - R) / 1000).toFixed(1)} km); the approach periapsis ${(ownAsl / 1000).toFixed(1)} km above the spheroid under it by the pilot's reckoning${Number.isFinite(shownAsl) ? `, ${(shownAsl / 1000).toFixed(1)} km by the map's marker` : ''}`,
    );
    const cut = energy;
    this.beginHeld({
      label,
      hold: 'retrograde',
      ignitionUt: plan.burn.ignitionUt,
      lever: 1,
      stop: (r, v) => orbitalEnergy(mu, r, v) <= cut,
      maxDuration: 3 * (plan.burn.cutoffUt - plan.burn.ignitionUt) + 600,
      planned: plan.burn.deltaV,
      then: () => {
        record.flownDeltaV = this.dvFlown[label] ?? NaN;
        then();
      },
    });
  }

  // ----------------------------------------------------------------------------------- the rendezvous

  /**
   * A tiny moon (a flyby crosses its sphere in less than TINY_MOON_CROSSING at the speed relative to it of a flyby
   * tangent to its orbit) is reached by a rendezvous after a capture at the planet, not by a flyby.
   */
  private isTinyMoon(): boolean {
    if (this.tiny !== null) return this.tiny;
    if (this.planetId === this.targetId) return (this.tiny = false);
    const muP = this.defs.bodies[this.planetId]!.mu;
    const p0 = this.s.patches.current[0];
    return (this.tiny = this.crossingTooShort(p0 && p0.bodyId === this.planetId && p0.conic.a < 0 ? -muP / p0.conic.a : 0));
  }

  /** Whether a flyby of the planet with the squared excess speed `vinf2`, tangent to the target moon's orbit, crosses the moon's sphere in less than TINY_MOON_CROSSING. */
  private crossingTooShort(vinf2: number): boolean {
    const muP = this.defs.bodies[this.planetId]!.mu;
    const aM = meanOrbit(this.bodySnap(this.targetId), this.bodySnap(this.planetId), muP).a;
    const vrel = Math.sqrt(vinf2 + (2 * muP) / aM) - Math.sqrt(muP / aM);
    const soi = this.bodySnap(this.targetId).soiRadius ?? 10 * this.defs.bodies[this.targetId]!.radius;
    return vrel > 0 && (2 * soi) / vrel < TINY_MOON_CROSSING;
  }

  /** The planned (after the node, else the first) patch about the planet. */
  private planetPatch(patches: readonly Patch[]): Patch | null {
    const about = patches.filter((p) => p.bodyId === this.planetId);
    return about.find((p) => p.afterNodeId !== undefined) ?? about[0] ?? null;
  }

  /** The moon's orbit about the planet now (normal and radius), and the standoff of the meeting. */
  private moonOrbit(): { W: Vec3; a: number; standoff: number; soi: number } {
    const M = this.bodySnap(this.targetId);
    const soi = M.soiRadius ?? 10 * this.defs.bodies[this.targetId]!.radius;
    return { W: M.orbit!.W, a: meanOrbit(M, this.bodySnap(this.planetId), this.defs.bodies[this.planetId]!.mu).a, standoff: RENDEZVOUS_STANDOFF_SOI_SHARE * soi, soi };
  }

  /** The radius of the orbit about a tiny moon: TINY_ORBIT_BAND_SHARE of the way from its highest ground to its sphere. */
  private tinyOrbitRadius(): number {
    const d = this.defs.bodies[this.targetId]!;
    const top = d.radius + (d.terrain?.maxElevation ?? 0);
    return top + TINY_ORBIT_BAND_SHARE * (this.moonOrbit().soi - top);
  }

  /** Whether a periapsis radius about a tiny moon lies in the middle of the band its orbit is aimed into: within half the way from the orbit radius down to the highest ground, and as far above it. */
  private inOrbitBand(rp: number | null): boolean {
    if (rp === null) return false;
    const d = this.defs.bodies[this.targetId]!;
    const rw = this.tinyOrbitRadius();
    return Math.abs(rp - rw) < 0.5 * (rw - (d.radius + (d.terrain?.maxElevation ?? 0)));
  }

  private rendezvousTick(): void {
    const s = this.s;
    switch (this.rv) {
      case 0: {
        // co-orbiting outside the moon's sphere: a closing burn into it, the periapsis at the orbit radius about it.
        // Until the plan enters the sphere, the pilot's own closest approach on the moon's track (the map's markers
        // are the first two minima of a patch, which a slow drift beside the moon does not make the pass)
        this.rv = 1;
        this.closings++;
        const rw = this.tinyOrbitRadius();
        const track = this.moonTrack();
        const ut = s.simUt + 120;
        const close = (snap: SimSnapshot): number | null => {
          const at = periapsisAbout(snap.patches.planned, this.targetId);
          if (at !== null) return (at - rw) / 1000;
          const p = this.planetPatch(snap.patches.planned);
          if (!p || p.afterNodeId === undefined || p.conic.period === null) return null;
          return (closestOnTrack(p.conic, ut, ut + p.conic.period, track, MEETING_SAMPLES).distance - rw) / 1000;
        };
        // the first guess: the closing arc from where the craft is (nothing, when the match left it on that arc, or
        // when the path already enters the moon's sphere and only its periapsis is off)
        const here = stateOnAnyConic(s.patches.current[0]!.conic, ut);
        const entering = s.patches.current[0]!.nextBodyId === this.targetId;
        const aim = entering ? null : this.closingAim(here.r, ut, this.closeUt);
        const dv = aim ? v3.sub(aim.v, here.v) : v3.zero();
        if (aim) this.closeUt = aim.arriveUt;
        const pro = v3.normalize(here.v);
        const nrm = v3.normalize(v3.cross(here.r, here.v));
        const initial = { prograde: v3.dot(dv, pro), normal: v3.dot(dv, nrm), radial: v3.dot(dv, v3.cross(pro, nrm)) };
        this.note(`rendezvous: closing to ${(rw / 1000).toFixed(1)} km about ${this.targetId} from ${(v3.len(v3.sub(track.at(ut).r, here.r)) / 1000).toFixed(1)} km (${entering ? 'the path enters its sphere' : `${v3.len(dv).toFixed(2)} m/s off the closing arc`})`);
        this.runCorrection('rendezvous-closing', (snap) => Math.abs(close(snap) ?? NOTHING_FOUND), [close], Infinity, '', { ut, tolerance: 0.1, maxDeltaV: RENDEZVOUS_CLOSING_MAX, initial });
        return;
      }
      default: {
        // waiting for the entry into the moon's sphere; a closing burn that left it short is flown again
        const next = this.soiChangeUt(s.patches.current);
        if (next !== null && s.patches.current[0]!.nextBodyId === this.targetId) {
          // what a closing burn left: the second at once; any further one RENDEZVOUS_LAST_CLOSING_LEAD before the
          // sphere, where the tenths of a metre per second the thrusters leave have little time to grow
          const lead = next - s.simUt;
          const off = !this.inOrbitBand(periapsisAbout(s.patches.current, this.targetId)) && this.closings < RENDEZVOUS_CLOSINGS;
          if (off && this.closings >= 2 && lead > RENDEZVOUS_LAST_CLOSING_LEAD + 60) this.warpFor(lead - RENDEZVOUS_LAST_CLOSING_LEAD);
          else if (off && lead > RENDEZVOUS_LAST_CLOSING_LEAD / 2) this.rv = 0;
          else this.warpFor(lead - 30);
        } else if (this.closings < RENDEZVOUS_CLOSINGS) this.rv = 0;
        else this.fail(`no entry into the sphere of ${this.targetId} after ${this.closings} closing burns`);
      }
    }
  }

  // ------------------------------------------------------------------- the arrival for a moon, planned

  /** The moon as the pilot extrapolates it: from its orbit definition and its state in the snapshot (transferMath's bodyTrack), built once. */
  private moonTrack(): BodyTrack {
    if (this.track) return this.track;
    const def = this.defs.bodies[this.targetId]!;
    const M = this.bodySnap(this.targetId);
    const rel = relativeTo(M, this.bodySnap(this.planetId));
    const elements = def.orbit && def.orbit.kind === 'kepler' ? def.orbit : null;
    return (this.track = bodyTrack(elements, this.defs.bodies[this.planetId]!.mu + def.mu, M.orbit, rel.r, rel.v, this.s.simUt));
  }

  /** What planMoonArrival is asked for an approach along `sIn` at the excess speed `vinf` (the planet's and the moon's data from the definitions and the snapshot). */
  private arrivalInput(sIn: Vec3, vinf: number): MoonArrivalInput {
    const planet = this.defs.bodies[this.planetId]!;
    const orbit = this.moonOrbit();
    const rpMoon = this.periapsisRadius(this.targetId);
    // the lowest capture periapsis: the pilot's periapsis about the planet, never under the capture floor on the
    // equator (the highest surface a periapsis in the moon's plane can lie over)
    const floor = Math.max(this.periapsisRadius(this.planetId), this.captureFloor(this.planetId));
    return {
      mu: planet.mu,
      sIn,
      vinf,
      W: orbit.W,
      moonOrbitRadius: orbit.a,
      moonMu: this.defs.bodies[this.targetId]!.mu,
      moonPeriapsis: rpMoon,
      moonApoapsis: this.tiny === true ? rpMoon : this.captureApoapsis(this.targetId, rpMoon),
      apoapsis: this.captureApoapsis(this.planetId, floor),
      periapsisFloor: floor,
      rings: planet.rings ?? [],
      ringNormal: planet.rings && planet.rings.length > 0 ? this.poleOf(this.planetId) : null,
      ringClearance: RING_CLEARANCE,
    };
  }

  /**
   * Decide, once, how the moon is reached (transferMath's planMoonArrival on the approach as it stands: the planet
   * patch of the trajectory, or before there is one the window's arc): the flyby or the capture sequence, by cost.
   * A tiny moon is met by the capture sequence whatever the flyby costs (a sphere crossed in minutes holds no
   * capture burn); the options may ask for one way. False when the pilot has failed (neither way exists).
   */
  private decideArrival(): boolean {
    if (this.arrivalRecord) return true;
    const cur = this.s.patches.current[0];
    const pp = this.planetPatch(this.s.patches.current);
    const ap = pp ? approachOf(pp.conic) : null;
    let sIn: Vec3;
    let vinf: number;
    if (ap) ({ sIn, vinf } = ap);
    else if (this.arc) {
      vinf = v3.len(this.arc.vInfArrive);
      sIn = v3.scale(this.arc.vInfArrive, 1 / vinf);
    } else if (cur && cur.bodyId === this.planetId && cur.conic.period !== null) {
      // taken over on a bound orbit about the planet: the capture sequence from its far node on
      if (this.tiny === null) this.tiny = this.crossingTooShort(0);
      const c = cur.conic;
      const x = NaN;
      this.arrivalRecord = { choice: 'capture', byCost: false, flybyCost: null, captureCost: null, vinf: 0, declination: x, periapsis: c.p / (1 + c.e), apoapsis: c.p / (1 - c.e), inclination: x, captureDeltaV: x, nodeDeltaV: x, relativeSpeed: x, moonDeltaV: x, periapsisFloor: x, captureFloor: x, flownPeriapsis: x, flownApoapsis: x, flownInclination: x, flownApseLatitude: x, phasedApoapsis: x, phaseAtNode: x, nodeBurn: x, nodeRadial: x, approachAltitudeOwn: x, approachAltitudeAsl: x, meetingDistance: x, meetingSpeed: x };
      this.ar = 3;
      return true;
    } else {
      this.fail(`no approach of ${this.planetId} to plan the arrival for ${this.targetId} from`);
      return false;
    }
    if (this.tiny === null) this.tiny = this.crossingTooShort(vinf * vinf);
    const input = this.arrivalInput(sIn, vinf);
    const plan = planMoonArrival(input);
    const dec = Math.asin(Math.max(-1, Math.min(1, v3.dot(sIn, input.W))));
    let choice = this.opts.arrival ?? plan.choice;
    let byCost = this.opts.arrival === undefined;
    if (this.tiny && choice !== 'capture') {
      choice = 'capture';
      byCost = false;
    }
    if (choice === null || (choice === 'capture' && !plan.capture) || (choice === 'flyby' && !plan.flyby)) {
      this.fail(
        `no arrival for ${this.targetId}: the approach of ${this.planetId} lies ${(dec / DEG).toFixed(1)} deg out of the moon's plane at ${vinf.toFixed(0)} m/s of excess, and no periapsis from ${(input.periapsisFloor / 1000).toFixed(0)} km up, clear of the rings, can lie in that plane (the moon's orbit: ${(input.moonOrbitRadius / 1000).toFixed(0)} km)${choice !== null ? ` (the ${choice} was asked for)` : ''}`,
      );
      return false;
    }
    const seq = plan.capture;
    const x = NaN;
    this.arrivalRecord = {
      choice,
      byCost,
      flybyCost: plan.flyby ? plan.flyby.cost : null,
      captureCost: seq ? seq.cost : null,
      vinf,
      declination: dec,
      periapsis: seq ? seq.periapsis : x,
      apoapsis: input.apoapsis,
      inclination: seq ? seq.inclination : x,
      captureDeltaV: seq ? seq.captureDeltaV : x,
      nodeDeltaV: seq ? seq.nodeDeltaV : x,
      relativeSpeed: seq ? seq.relativeSpeed : x,
      moonDeltaV: seq ? seq.moonDeltaV : x,
      periapsisFloor: input.periapsisFloor,
      captureFloor: x,
      flownPeriapsis: x,
      flownApoapsis: x,
      flownInclination: x,
      flownApseLatitude: x,
      phasedApoapsis: x,
      phaseAtNode: x,
      nodeBurn: x,
      nodeRadial: x,
      approachAltitudeOwn: x, approachAltitudeAsl: x, meetingDistance: x,
      meetingSpeed: x,
    };
    if (seq) this.arrivalAimRadius = seq.periapsis;
    const fly = plan.flyby ? `the flyby ${plan.flyby.cost.toFixed(0)} m/s (the moon met at ${plan.flyby.relativeSpeed.toFixed(0)} m/s, ${(plan.flyby.inclination / DEG).toFixed(1)} deg to its plane)` : 'the flyby does not exist';
    const cap = seq
      ? `the capture sequence ${seq.cost.toFixed(0)} m/s (capture ${seq.captureDeltaV.toFixed(0)} at a periapsis of ${(seq.periapsis / 1000).toFixed(0)} km, ${(seq.inclination / DEG).toFixed(1)} deg to the moon's plane; ${seq.nodeDeltaV.toFixed(0)} at the far node, apoapsis ${(input.apoapsis / 1e6).toFixed(0)} Mm; the moon met at ${seq.relativeSpeed.toFixed(0)} m/s: ${seq.moonDeltaV.toFixed(0)}; ${(seq.duration / 86400).toFixed(0)} d)`
      : 'the capture sequence does not exist';
    this.note(
      `arrival for ${this.targetId}: the approach at ${vinf.toFixed(0)} m/s of excess, ${(dec / DEG).toFixed(2)} deg out of the moon's plane: ${fly}; ${cap}: the ${choice}${byCost ? ', the cheaper' : this.opts.arrival !== undefined ? ', as asked' : ', the moon being tiny'}`,
    );
    return true;
  }

  /**
   * The approach hyperbola of a plan against the arrival's aim, km in its B-plane (two components): the B vector of
   * the planned planet patch less that of the prograde hyperbola along the SAME asymptote whose periapsis lies in
   * the moon's plane at the radius the arrival chose (transferMath's arrivalAim). Null without a hyperbolic planet
   * patch, or when no such hyperbola exists for its asymptote.
   */
  private aimResidual(patches: readonly Patch[]): number[] | null {
    const p = this.planetPatch(patches);
    const ap = p ? approachOf(p.conic) : null;
    if (!ap) return null;
    const W = this.moonOrbit().W;
    const aim = arrivalAim(this.defs.bodies[this.planetId]!.mu, ap.sIn, ap.vinf, W, this.arrivalAimRadius);
    if (!aim) return null;
    const t = v3.normalize(v3.cross(ap.sIn, W));
    const d = v3.sub(ap.B, aim.B);
    return [v3.dot(d, t) / 1000, v3.dot(d, v3.cross(ap.sIn, t)) / 1000];
  }

  /** The cost of a plan for the capture sequence's approach: km off the aim in the B-plane; without an approach, the arrival cost at the planet. */
  private aimCost(patches: readonly Patch[]): number {
    const r = this.aimResidual(patches);
    if (r) return Math.hypot(...r);
    if (this.planetPatch(patches)) return NOTHING_FOUND;
    return arrivalCost(patches, this.planetId, this.starId, this.arrivalAimRadius, this.equatorialRadius(this.planetId));
  }

  /**
   * How far behind a tiny moon, along its orbit, the tangent pass ends: the standoff (two of its spheres), and never
   * less than the craft covers at the speed of the pass in RENDEZVOUS_TIMING_ALLOWANCE (a match burn that begins or
   * ends that much off its plan, as one that runs a stage dry and fires the next does, must not end in the moon:
   * past a 22 km moon at 800 m/s two spheres are 40 seconds). Fixed at its first use.
   */
  private meetingStandoff(): number {
    if (Number.isNaN(this.standoff)) this.standoff = Math.max(this.moonOrbit().standoff, RENDEZVOUS_TIMING_ALLOWANCE * this.tangentSpeed(this.arrivalRecord?.apoapsis ?? Infinity));
    return this.standoff;
  }

  /**
   * What the tangent pass is aimed at. A moon with a sphere to capture in: the moon itself (meetingOffset outside
   * it). A TINY moon: the point of its orbit a standoff BEHIND it (the moon's track, delayed), where the craft,
   * coming up from behind, is brought to the moon's own orbit by the velocity match. Behind, not beside: the
   * planet's tide shears an orbit a standoff higher or lower past the moon at 1.5 n per metre (155 m/s at
   * 3,900 km beside a moon with a 2.7-day period), while a place on the moon's own orbit keeps its distance.
   */
  private meetingTrack(): BodyTrack {
    const track = this.moonTrack();
    if (this.tiny !== true) return track;
    if (this.meetTrack) return this.meetTrack;
    const orbit = this.moonOrbit();
    const delay = (this.meetingStandoff() / (2 * Math.PI * orbit.a)) * track.period;
    return (this.meetTrack = { at: (t) => track.at(t - delay), period: track.period, secular: track.secular });
  }

  /**
   * THE CLOSING ON A TINY MOON from a place near it (`r` about the planet at `ut`): the velocity there of the arc
   * about the planet (Lambert: the tide over the hours of the closing is in it) that passes BESIDE the moon at
   * `arriveUt` (null, or too near: the gap at the closing speed from now), on the side away from the planet, at the
   * distance from which the moon's own pull brings the craft down to the orbit radius about it.
   *
   * The closing speed is RENDEZVOUS_CLOSING_SPEED times the least that can reach that orbit radius rw from the
   * sphere's edge R at all, sqrt(2 mu rw / (R (R + rw))): a craft at rest beside a moon with a real well (a
   * 1,100 km moon: 162 m/s) falls straight onto it, so the velocity match does not stop the craft: it leaves it
   * this closing speed, which the capture at the periapsis then takes out (a 22 km moon: 6 m/s).
   */
  private closingAim(r: Vec3, ut: number, arriveUt: number | null): { v: Vec3; arriveUt: number; speed: number; offset: number } | null {
    const muMoon = this.defs.bodies[this.targetId]!.mu;
    const orbit = this.moonOrbit();
    const track = this.moonTrack();
    const rw = this.tinyOrbitRadius();
    // the time of the arc: the gap at the least closing speed, and never more than a share of the moon's period
    // (over a longer arc the path about the planet curves, and the speed it arrives with is no longer the gap's)
    const gap = v3.len(v3.sub(track.at(ut).r, r));
    const least = closingPass(muMoon, rw, orbit.soi, RENDEZVOUS_CLOSING_SPEED).speed;
    const t1 = arriveUt !== null && arriveUt > ut + RENDEZVOUS_CLOSING_MIN_TIME ? arriveUt : ut + Math.min(RENDEZVOUS_CLOSING_PERIOD_SHARE * track.period, Math.max(RENDEZVOUS_CLOSING_MIN_TIME, gap / least));
    const { speed, offset } = closingPass(muMoon, rw, orbit.soi, RENDEZVOUS_CLOSING_SPEED, gap / (t1 - ut));
    const moon = track.at(t1).r;
    const sol = lambert(this.defs.bodies[this.planetId]!.mu, r, v3.add(moon, v3.scale(v3.normalize(moon), offset)), t1 - ut, orbit.W);
    return sol ? { v: sol.v1, arriveUt: t1, speed, offset } : null;
  }

  /** How far outside the moon's orbit the tangent pass is aimed, m: nothing for a tiny moon (the pass ends on the moon's orbit, behind it); else the offset whose pass at the speed `vrel` relative to the moon has the wanted periapsis about it. */
  private meetingOffset(vrel: number): number {
    if (this.tiny === true) return 0;
    const rp = this.periapsisRadius(this.targetId);
    return rp * Math.sqrt(1 + (2 * this.defs.bodies[this.targetId]!.mu) / (rp * Math.max(1, vrel * vrel)));
  }

  /** The first periapsis passage of a closed conic after `ut`. */
  private periapsisAfter(c: ConicElements, ut: number): number {
    const period = c.period ?? Infinity;
    let t = c.tPeriapsis;
    while (t <= ut) t += period;
    while (t - period > ut) t -= period;
    return t;
  }

  /** The speed relative to the moon on a pass tangent to its orbit at the periapsis of an ellipse with the apoapsis radius `ra`, m/s. */
  private tangentSpeed(ra: number): number {
    const mu = this.defs.bodies[this.planetId]!.mu;
    const a = this.moonOrbit().a;
    return Math.abs(Math.sqrt(mu * (2 / a - 2 / (a + Math.max(ra, a)))) - Math.sqrt(mu / a));
  }

  /**
   * The orbit a plan leaves about the planet against the meeting, km (four numbers): its plane against the moon's
   * (two components of its normal, scaled by the moon's distance), its periapsis against the moon's distance plus
   * `offset`, and the moon's arc from the periapsis direction at the first periapsis passage after `nodeUt` (the
   * moon on its track). The burn at the far node solves all of it with its three components: the normal part the
   * plane, the prograde part the periapsis, the radial part the time of the pass.
   */
  private meetingResidual(patches: readonly Patch[], nodeUt: number, offset: number): number[] | null {
    const p = this.planetPatch(patches);
    if (!p || p.afterNodeId === undefined || p.conic.period === null) return null;
    const c = p.conic;
    const W = this.moonOrbit().W;
    const m = this.meetingTrack().at(this.periapsisAfter(c, nodeUt)).r;
    const rM = v3.len(m);
    const e1 = v3.normalize(v3.anyOrthogonal(W));
    const e2 = v3.cross(W, e1);
    const arc = Math.atan2(v3.dot(v3.cross(c.P, m), W), v3.dot(c.P, m)) * rM;
    return [(v3.dot(c.W, e1) * rM) / 1000, (v3.dot(c.W, e2) * rM) / 1000, (c.p / (1 + c.e) - (rM + offset)) / 1000, arc / 1000];
  }

  /**
   * The tangent pass of a plan against the moon, km (two numbers): at the pilot's own closest approach within a
   * quarter period of the moon of the first periapsis after `nodeUt`, the craft's position from the moon along the
   * moon's radius less `offset` (the pass goes by outside the moon's orbit), and across the moon's plane. Null
   * without a closed planet patch after the node.
   */
  private passResidual(patches: readonly Patch[], nodeUt: number, offset: number): number[] | null {
    const p = this.planetPatch(patches);
    if (!p || p.afterNodeId === undefined || p.conic.period === null) return null;
    const track = this.meetingTrack();
    const t = this.periapsisAfter(p.conic, nodeUt);
    const ca = closestOnTrack(p.conic, Math.max(nodeUt, t - 0.25 * track.period), t + 0.25 * track.period, track, MEETING_SAMPLES);
    const d = v3.sub(ca.craft.r, ca.body.r);
    return [(v3.dot(d, v3.normalize(ca.body.r)) - offset) / 1000, v3.dot(d, this.moonOrbit().W) / 1000];
  }

  /** Why a plan for the meeting is refused: it passes through the sphere of another body on the way (null: it does not). */
  private strayEncounter(snap: SimSnapshot): string | null {
    for (const p of snap.patches.planned) {
      if (p.bodyId !== this.planetId && p.bodyId !== this.targetId) return `the plan passes through the sphere of ${p.bodyId} on the way to ${this.targetId}`;
      if (p.bodyId === this.targetId) break;
    }
    return null;
  }

  /**
   * THE CAPTURE SEQUENCE in the planet's sphere (the arrival of ArrivalRecord.choice 'capture'):
   *   0-1  the approach hyperbola held on its B-plane aim (checked at the sphere's edge and twice nearer, corrected
   *        when off): prograde, the periapsis in the moon's plane at the radius the plan chose;
   *   2    the capture at that periapsis as a finite burn under the retrograde hold, cut at the energy of the ellipse
   *        whose period brings the moon to the tangent point (phasedApoapsis);
   *   3-4  at the far node of the moon's plane (the apoapsis, when the apse line lies in that plane), ONE burn: the
   *        plane into the moon's, the periapsis up onto the moon's orbit (outside it by the meeting's offset), and
   *        with its radial part the time of the pass, for what the capture burn left of the phasing; then trims of
   *        what that burn left;
   *   5    trims of the tangent pass as it nears, on the pilot's own closest approach along the moon's track;
   *   6    a tiny moon: the velocity match on its orbit, a standoff behind it (and again for what it left); then the closing
   *        burns and the orbit about it (rendezvousTick). Any other moon: its sphere is entered on the tangent pass
   *        and the capture is at its periapsis (the cruise tick's part for the target's sphere).
   */
  private arrivalTick(): void {
    const s = this.s;
    const rec = this.arrivalRecord!;
    const cur = s.patches.current[0]!;
    const c = cur.conic;
    const mu = this.defs.bodies[this.planetId]!.mu;
    const orbit = this.moonOrbit();
    switch (this.ar) {
      case 0: {
        this.cmd.setTarget({ kind: 'body', id: this.targetId });
        this.ar = c.period !== null ? 3 : 1;
        return;
      }
      case 1: {
        const ap = approachOf(c);
        const left = c.tPeriapsis - s.simUt;
        if (!ap || !(left > 0)) {
          this.fail(`not on an approach of ${this.planetId} with its periapsis ahead (e ${c.e.toFixed(4)})`);
          return;
        }
        if (!this.aimForced && s.simUt < this.aimNextUt) {
          this.warpFor(this.aimNextUt - s.simUt);
          return;
        }
        if (!this.aimForced && !(this.aimChecks < ARRIVAL_AIMS && left > ARRIVAL_AIM_MIN_LEAD)) {
          this.ar = 2;
          return;
        }
        const res = this.aimResidual(s.patches.current);
        const off = res ? Math.hypot(...res) * 1000 : Infinity;
        const forced = this.aimForced;
        this.aimForced = false;
        this.aimChecks++;
        this.aimNextUt = s.simUt + 0.8 * left;
        if (forced || off > ARRIVAL_AIM_TOLERANCE * v3.len(ap.B)) {
          this.note(
            `arrival: the approach is ${Number.isFinite(off) ? `${(off / 1000).toFixed(0)} km` : 'not'} on its aim in the B-plane (${(v3.len(ap.B) / 1000).toFixed(0)} km out; periapsis ${((c.p / (1 + c.e)) / 1000).toFixed(0)} km, aimed at ${(this.arrivalAimRadius / 1000).toFixed(0)} km, ${((Math.asin(v3.dot(c.P, orbit.W))) / DEG).toFixed(2)} deg out of the moon's plane), ${(left / 86400).toFixed(2)} d before the periapsis`,
          );
          this.runCorrection(`arrival-aim-${this.aimChecks}`, (snap) => this.aimCost(snap.patches.planned), [(snap) => this.aimResidual(snap.patches.planned)], Infinity, '', { tolerance: 1 });
        }
        return;
      }
      case 2: {
        // the capture: cut at the energy of the ellipse whose period brings the moon to the tangent point
        const rp = c.p / (1 + c.e);
        const track = this.meetingTrack();
        const nominal = this.captureApoapsis(this.planetId, rp);
        const inPlane = v3.normalize(v3.reject(c.P, orbit.W));
        const tangent = v3.len(track.at(c.tPeriapsis).r) + this.meetingOffset(this.tangentSpeed(nominal));
        const phased = phasedApoapsis(mu, rp, nominal, tangent, c.tPeriapsis, inPlane, orbit.W, track);
        const ra = phased ? phased.apoapsis : nominal;
        rec.phasedApoapsis = ra;
        this.note(
          phased
            ? `arrival: the capture orbit's apoapsis ${(ra / 1e6).toFixed(1)} Mm (${(ra / nominal).toFixed(4)} of the ${(nominal / 1e6).toFixed(0)} Mm asked for): its period brings ${this.targetId} to the tangent point ${((phased.meetUt - c.tPeriapsis) / 86400).toFixed(2)} d after the capture`
            : `arrival: no apoapsis near ${(nominal / 1e6).toFixed(0)} Mm phases the capture orbit with ${this.targetId}; the far-node burn takes the timing`,
        );
        this.ar = 3;
        this.planHeldCapture(this.planetId, rp, () => this.go('cruise'), ra);
        return;
      }
      case 3: {
        if (c.period === null) {
          this.fail(`not bound about ${this.planetId} after the capture (e ${c.e.toFixed(4)})`);
          return;
        }
        // the far node of the moon's plane: where the position has no part along the moon's normal, on the apoapsis side
        const pw = v3.dot(c.P, orbit.W);
        const qw = v3.dot(c.Q, orbit.W);
        let nu = Math.hypot(pw, qw) > 1e-7 ? Math.atan2(-pw, qw) : Math.PI;
        if (Math.cos(nu) > 0) nu += Math.PI;
        nu = Math.atan2(Math.sin(nu), Math.cos(nu));
        const ra = c.p / (1 - c.e);
        const offset = this.meetingOffset(this.tangentSpeed(ra));
        const meetR = orbit.a + offset;
        // The burn point: that node, or the apoapsis, whichever makes the sequence cheaper. On an orbit little
        // inclined to the moon's plane the node wanders far from the apoapsis (a fraction of a degree of the apse
        // line out of the plane moves it tens of degrees), where raising the periapsis costs many times more; from
        // the apoapsis the plane cannot be met exactly (the periapsis stays as far out of it as the apoapsis is),
        // and the meeting trims take that out at the speed of the pass times the angle.
        const period = c.period;
        const burnAt = (trueAnomaly: number): { ut: number; cost: number } => {
          let t = c.tPeriapsis + timeSincePeriapsis(c, trueAnomaly);
          while (t < s.simUt + 1800) t += period;
          while (t - period > s.simUt + 1800) t -= period;
          const x = stateOnConic(c, t);
          const rx = v3.len(x.r);
          const w = v3.scale(v3.normalize(v3.cross(orbit.W, x.r)), Math.sqrt(mu * (2 / rx - 2 / (rx + meetR))));
          const passSpeed = Math.sqrt(mu * (2 / meetR - 2 / (rx + meetR)));
          return { ut: t, cost: v3.len(v3.sub(w, x.v)) + passSpeed * Math.abs(v3.dot(x.r, orbit.W) / rx) };
        };
        const atNode = burnAt(nu);
        const atApoapsis = burnAt(Math.PI);
        const ut = atApoapsis.cost < atNode.cost ? atApoapsis.ut : atNode.ut;
        rec.flownPeriapsis = c.p / (1 + c.e);
        rec.flownApoapsis = ra;
        rec.flownInclination = Math.acos(Math.max(-1, Math.min(1, v3.dot(c.W, orbit.W))));
        rec.flownApseLatitude = Math.asin(Math.max(-1, Math.min(1, pw)));
        // the first guess: at the node, the velocity of the ellipse in the moon's plane with its other apsis at the meeting radius
        const at = stateOnConic(c, ut);
        const rN = v3.len(at.r);
        const want = v3.scale(v3.normalize(v3.cross(orbit.W, at.r)), Math.sqrt(mu * (2 / rN - 2 / (rN + meetR))));
        const dv = v3.sub(want, at.v);
        const pro = v3.normalize(at.v);
        const nrm = v3.normalize(v3.cross(at.r, at.v));
        const rad = v3.cross(pro, nrm);
        const initial = { prograde: v3.dot(dv, pro), normal: v3.dot(dv, nrm), radial: v3.dot(dv, rad) };
        // what the capture orbit as flown leaves of the phasing: the moon's arc from the tangent point with that first guess
        const down = conicFromState(mu, at.r, want, ut);
        const meetUt = this.periapsisAfter(down, ut);
        const m = this.meetingTrack().at(meetUt).r;
        rec.phaseAtNode = Math.atan2(v3.dot(v3.cross(down.P, m), orbit.W), v3.dot(down.P, m)) * v3.len(m);
        this.note(
          `arrival: bound about ${this.planetId}: periapsis ${(rec.flownPeriapsis / 1000).toFixed(0)} km, apoapsis ${(ra / 1e6).toFixed(1)} Mm, ${(rec.flownInclination / DEG).toFixed(2)} deg to the plane of ${this.targetId}, the apse line ${(rec.flownApseLatitude / DEG).toFixed(3)} deg out of it; ${ut === atNode.ut ? 'the far node' : `the apoapsis (the far node lies at ${(v3.len(stateOnConic(c, atNode.ut).r) / 1e6).toFixed(1)} Mm, where the burn would be ${atNode.cost.toFixed(0)} m/s)`} in ${((ut - s.simUt) / 86400).toFixed(2)} d at ${(rN / 1e6).toFixed(1)} Mm: ${v3.len(dv).toFixed(1)} m/s into the moon's plane with the periapsis ${this.tiny === true ? `on its orbit, ${(this.meetingStandoff() / 1000).toFixed(0)} km behind it at the pass` : `${(offset / 1000).toFixed(0)} km outside its orbit`}; the capture orbit as flown would leave the meeting point ${(rec.phaseAtNode / 1000).toFixed(0)} km of arc from the tangent point`,
        );
        this.ar = 4;
        const stage = (snap: SimSnapshot): number[] | null => this.meetingResidual(snap.patches.planned, ut, offset);
        this.beginMeetingBurn('arrival-node', stage, { ut, tolerance: 50, initial }, (n) => {
          rec.nodeBurn = Math.hypot(n.prograde, n.normal, n.radial);
          rec.nodeRadial = n.radial;
        });
        return;
      }
      case 4: {
        // what the far-node burn left, at once (the same residuals, the node a quarter of an hour ahead)
        if (c.period === null) {
          this.fail(`not bound about ${this.planetId} after the far-node burn`);
          return;
        }
        if (this.nodeTrims >= ARRIVAL_NODE_TRIMS) {
          this.ar = 5;
          return;
        }
        this.nodeTrims++;
        const ut = s.simUt + 900;
        const offset = this.meetingOffset(this.tangentSpeed(c.p / (1 - c.e)));
        this.beginMeetingBurn(`arrival-node-trim-${this.nodeTrims}`, (snap) => this.meetingResidual(snap.patches.planned, ut, offset), { ut, tolerance: 50, probe: 0.2 });
        return;
      }
      case 5: {
        if (c.period === null) {
          this.fail(`not bound about ${this.planetId} on the way to the tangent pass`);
          return;
        }
        const track = this.moonTrack();
        const pass = this.periapsisAfter(c, s.simUt);
        const left = pass - s.simUt;
        if (this.meetTrims < MEETING_TRIM_LEADS.length) {
          const lead = MEETING_TRIM_LEADS[this.meetTrims]! * track.period;
          if (left > lead + 900) {
            this.warpFor(left - lead);
            return;
          }
          this.meetTrims++;
          if (left < 0.25 * lead) return;
          const ut = s.simUt + 900;
          const offset = this.meetingOffset(this.tangentSpeed(c.p / (1 - c.e)));
          const outside = (snap: SimSnapshot): number[] | null => this.passResidual(snap.patches.planned, ut, offset);
          if (this.tiny === true) {
            this.beginMeetingBurn(`meeting-trim-${this.meetTrims}`, outside, { ut, tolerance: 1, probe: 0.2 });
            return;
          }
          // a moon with a sphere to capture in: the pass by the pilot's own closest approach, then the periapsis about the moon as the plan shows it
          const rpMoon = this.periapsisRadius(this.targetId);
          const R = this.equatorialRadius(this.targetId);
          const stages = [outside, (snap: SimSnapshot): number | null => signedPeriapsisError(snap.patches.planned, this.targetId, rpMoon, R)];
          this.runCorrection(`meeting-trim-${this.meetTrims}`, (snap) => Math.hypot(...(outside(snap) ?? [NOTHING_FOUND])), stages, Infinity, '', { ut, tolerance: 1, probe: 0.2, then: () => this.go('cruise') });
          return;
        }
        if (this.tiny === true) {
          this.ar = 6;
          return;
        }
        const next = this.soiChangeUt(s.patches.current);
        if (next === null || cur.nextBodyId !== this.targetId) {
          const ca = closestOnTrack(c, s.simUt, pass + 0.25 * track.period, track, MEETING_SAMPLES);
          this.fail(`the tangent pass does not enter the sphere of ${this.targetId}: closest approach ${(ca.distance / 1000).toFixed(0)} km`);
          return;
        }
        rec.meetingSpeed = this.tangentSpeed(c.p / (1 - c.e));
        this.warpFor(next - s.simUt - 60);
        return;
      }
      case 6: {
        // a tiny moon: where the tangent pass meets the point of its orbit a standoff behind it, the velocity of that orbit
        if (c.period === null) {
          this.fail(`not bound about ${this.planetId} for the meeting`);
          return;
        }
        const track = this.meetingTrack();
        const pass = this.periapsisAfter(c, s.simUt);
        const ca = closestOnTrack(c, s.simUt, pass + 0.25 * track.period, track, MEETING_SAMPLES);
        if (ca.distance > RENDEZVOUS_MATCH_MISS_SHARE * this.meetingStandoff()) {
          this.fail(`the tangent pass misses the meeting point behind ${this.targetId} by ${(ca.distance / 1000).toFixed(0)} km: the match is flown within ${((RENDEZVOUS_MATCH_MISS_SHARE * this.meetingStandoff()) / 1000).toFixed(0)} km of it`);
          return;
        }
        // the match: all of the speed relative to the moon's orbit but the closing speed, which is aimed beside the moon (closingAim)
        const aim = this.closingAim(ca.craft.r, ca.ut, null);
        if (!aim) {
          this.fail(`no closing arc from the meeting point to ${this.targetId}`);
          return;
        }
        this.closeUt = aim.arriveUt;
        const dv = v3.sub(aim.v, ca.craft.v);
        const pro = v3.normalize(ca.craft.v);
        const nrm = v3.normalize(v3.cross(ca.craft.r, ca.craft.v));
        const rad = v3.cross(pro, nrm);
        rec.meetingDistance = v3.len(v3.sub(ca.craft.r, this.moonTrack().at(ca.ut).r));
        rec.meetingSpeed = v3.len(v3.sub(ca.body.v, ca.craft.v));
        this.note(
          `rendezvous: the tangent pass comes within ${(ca.distance / 1000).toFixed(1)} km of the meeting point in ${((ca.ut - s.simUt) / 60).toFixed(0)} min, ${(rec.meetingDistance / 1000).toFixed(1)} km behind ${this.targetId} on its orbit, at ${rec.meetingSpeed.toFixed(1)} m/s relative to that orbit; the match there ${v3.len(dv).toFixed(1)} m/s: it leaves ${aim.speed.toFixed(1)} m/s of closing, to pass ${(aim.offset / 1000).toFixed(1)} km from the centre of ${this.targetId} ${((aim.arriveUt - ca.ut) / 3600).toFixed(2)} h later`,
        );
        this.ar = 7;
        this.beginManeuver({ label: 'rendezvous-match', initial: { ut: ca.ut, prograde: v3.dot(dv, pro), normal: v3.dot(dv, nrm), radial: v3.dot(dv, rad) }, timeout: ca.ut - s.simUt + 7200, then: () => this.go('cruise') });
        return;
      }
      case 7: {
        // what the match left (a long burn on one inertial direction, cut short of its tail): the closing arc from where the craft is, again
        if (this.matchTrims < RENDEZVOUS_MATCH_TRIMS) {
          this.matchTrims++;
          const ut = s.simUt + 180;
          const craft = stateOnAnyConic(c, ut);
          const aim = this.closingAim(craft.r, ut, this.closeUt);
          const dv = aim ? v3.sub(aim.v, craft.v) : v3.zero();
          if (aim && v3.len(dv) > RENDEZVOUS_MATCH_TRIM_MIN) {
            this.closeUt = aim.arriveUt;
            const pro = v3.normalize(craft.v);
            const nrm = v3.normalize(v3.cross(craft.r, craft.v));
            const rad = v3.cross(pro, nrm);
            this.note(`rendezvous: ${v3.len(dv).toFixed(1)} m/s off the closing arc, ${(v3.len(v3.sub(craft.r, this.moonTrack().at(ut).r)) / 1000).toFixed(1)} km from ${this.targetId}: matched again`);
            this.beginManeuver({ label: `rendezvous-match-trim-${this.matchTrims}`, initial: { ut, prograde: v3.dot(dv, pro), normal: v3.dot(dv, nrm), radial: v3.dot(dv, rad) }, then: () => this.go('cruise') });
            return;
          }
          this.matchTrims = RENDEZVOUS_MATCH_TRIMS;
        }
        this.ar = 8;
        this.rv = 0;
        return;
      }
      default:
        this.rendezvousTick();
    }
  }

  /** A burn of the meeting: Newton on `stage` from a node at `opts.ut`; a plan through another body's sphere is refused; `planned` is told the node as planned. */
  private beginMeetingBurn(label: string, stage: (snap: SimSnapshot) => number[] | null, opts: { ut: number; tolerance: number; initial?: Partial<NodeVars>; probe?: number }, planned?: (n: NodeVars) => void): void {
    const cost = (snap: SimSnapshot): number => {
      const r = stage(snap);
      return r ? Math.hypot(...r) : NOTHING_FOUND;
    };
    this.runCorrection(label, cost, [stage], Infinity, '', {
      ...opts,
      refuse: (snap) => {
        const n = snap.nodes[0];
        if (planned && n) planned({ ut: n.ut, prograde: n.dv.prograde, normal: n.dv.normal, radial: n.dv.radial });
        return this.strayEncounter(snap);
      },
    });
  }
}

/** The transfer pilot for a scenario that starts in a parking orbit about the origin. */
export function createTransferPilot(defs: DefLibrary, scenario: ScenarioDef, opts: TransferPilotOptions): TransferPilot {
  return new TransferPilot(defs, scenario, opts);
}
