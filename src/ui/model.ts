/**
 * Display models built from a SimSnapshot: the exact strings the HUD panels and the MFD pages show. Both
 * render from these functions, so a number can never read differently on the two.
 */
import type { NavballMode, SasMode } from '@/core/contracts/controls';
import type { DefLibrary, MilestoneRuleDef, ParachuteEnvelope } from '@/core/contracts/defs';
import type { PatchEndReason, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { activeVesselOf, craftIdOf, craftOf, craftsOf, followedVesselOf, targetBodyOf, targetNameOf } from '@/core/access/snapshotAccess';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import {
  formatAltitude,
  formatApsis,
  formatBearing,
  formatCountdown,
  formatDeg,
  formatDeltaV,
  formatDistance,
  formatDuration,
  formatG,
  formatLatLon,
  formatMach,
  formatNumber,
  formatPercent,
  formatPressure,
  formatRadAsDeg,
  formatSignedRange,
  formatSpeed,
  formatSpeedReadout,
  formatTwr,
  formatVerticalSpeed,
  formatWarp,
  NBSP,
  verticalTrend,
  type VerticalTrend,
} from './format';

export { activeVesselOf };

/** True while the vessel rests on a surface (pad, landed, splashed). */
export function isLanded(v: VesselSnapshot | null): boolean {
  return v !== null && (v.situation === 'prelaunch' || v.situation === 'landed' || v.situation === 'splashed');
}

// --------------------------------------------------------------------------------------- flight data

/** Below this radar altitude (m), in flight, the automatic altimeter reads radar altitude. */
export const RADAR_ALTITUDE_SWITCH = 2000;

export type AltitudeMode = 'auto' | 'asl' | 'radar';

/**
 * Altimeter source: `auto` = radar (height of the vessel's lowest point over the ground or sea under it) below
 * RADAR_ALTITUDE_SWITCH, standing on the ground included, sea level / datum above. Near the ground the pilot needs
 * the height over it: a lander at rest at Tranquility Base reads about 0 m, not its datum height of -1.9 km, and
 * lifts off from that number without a jump. The reference is always named in the altimeter's title.
 */
export function altitudeSource(s: SimSnapshot, mode: AltitudeMode = 'auto'): 'radar' | 'asl' {
  if (mode !== 'auto') return mode;
  return s.readouts.altitudeRadar < RADAR_ALTITUDE_SWITCH && radarReads(s) ? 'radar' : 'asl';
}

/** What the radar altimeter shows where it has no reading. */
export const NO_RADAR = 'no radar';

/** Near the ground the radar reads only over ground whose data is in: anything else would be the height over a coarse surface. */
export const radarReads = (s: SimSnapshot): boolean => s.terrain.complete || s.readouts.altitudeRadar >= RADAR_ALTITUDE_SWITCH;

/**
 * The altitude an altimeter source reads: the radar altitude of the craft's lowest point over what is under it, never
 * below 0 (`shownRadarAltitude`: the launch mount included; afloat or settling on its gear 0), or sea level / datum.
 */
export function altitudeValue(s: SimSnapshot, src: 'radar' | 'asl', defs?: DefLibrary): number {
  return src === 'radar' ? shownRadarAltitude(s, defs) : s.readouts.altitudeAsl;
}

/**
 * THE RADAR ALTITUDE SHOWN IS THE HEIGHT OF THE CRAFT's LOWEST POINT OVER WHAT IS UNDER IT - the ground, the sea, or the
 * launch mount it stands on (the lead's item 4(c) of 2026-12-15; mission-pictures review 1, fault 24(b): "19.1 m" for a
 * rocket standing on its pad, 0.0 m landed and afloat).
 *
 * What the simulation reads out (`Readouts.altitudeRadar`, src/sim/vessel/facade.ts `shownRadarAltitude`) is the height
 * of the craft's lowest contact probe over the terrain or the sea under it: its lowest point, not its origin. Landed it
 * is the feet's clearance (0 to the depth they have settled), afloat the hull's lowest point below the water line (shown
 * as 0); ON THE PAD the terrain does not hold the launch mount the stack stands on (18 m at Ka Lae's LC-1), so the
 * reading was the mount's height and the gap of the lowest probe over the stage's foot (19.1 m). So: while the clamps
 * hold the craft it stands on its mount and reads 0, and the reading it had is remembered as the mount's top under it
 * (per craft, for the page: the HUD and the cockpit's pages read the same); after the release that height is taken off
 * while the craft is over the mount - from the first metre of the climb, no jump - and faded out with the craft's
 * distance from where it stood, from half the pad's flat radius to the whole (`PadDef.flatRadius`). The memory is
 * written by a reader that has the definitions (the HUD, every frame) and read by every reader (the MFD's pages call
 * without them).
 */
export function shownRadarAltitude(s: SimSnapshot, defs?: DefLibrary): number {
  const r = s.readouts.altitudeRadar;
  const v = activeVesselOf(s);
  if (!v) return Math.max(0, r);
  const dir = latLonToDir(s.readouts.latitude, s.readouts.longitude);
  if (v.situation === 'prelaunch') {
    if (!defs) return 0;
    const radius = defs.bodies[v.bodyId]?.radius ?? 0;
    let flat = MOUNT_FADE_DEFAULT;
    let best = Infinity;
    for (const site of Object.values(defs.sites)) {
      if (site.bodyId !== v.bodyId) continue;
      for (const pad of padsOf(site)) {
        const at = padLocationOf(site, pad.id);
        const d = Math.acos(Math.max(-1, Math.min(1, v3.dot(dir, latLonToDir((at.latDeg * Math.PI) / 180, (at.lonDeg * Math.PI) / 180))))) * radius;
        if (d < best && d < pad.flatRadius) {
          best = d;
          flat = pad.flatRadius;
        }
      }
    }
    if (!MOUNT_UNDER.has(v.id) && MOUNT_UNDER.size >= 16) MOUNT_UNDER.clear();
    MOUNT_UNDER.set(v.id, { top: Math.max(0, r), dir, from: 0.5 * flat, to: flat, radius });
    return 0;
  }
  const m = MOUNT_UNDER.get(v.id);
  if (!m) return Math.max(0, r);
  const d = Math.acos(Math.max(-1, Math.min(1, v3.dot(dir, m.dir)))) * m.radius;
  const t = Math.min(1, Math.max(0, (d - m.from) / (m.to - m.from)));
  return Math.max(0, r - m.top * (1 - t * t * (3 - 2 * t)));
}

/** The mount's top under a craft that stood on a pad (`shownRadarAltitude`), per craft id: the height, where it stood, the fade and the body's radius. */
const MOUNT_UNDER = new Map<string, { top: number; dir: { x: number; y: number; z: number }; from: number; to: number; radius: number }>();
/** The mount's fade (m) where no pad is found under a held craft. */
const MOUNT_FADE_DEFAULT = 100;

/**
 * Name of the altitude reference of the body under the vessel: "sea level" on a body with an ocean, "datum"
 * (the mean-radius reference surface) on any other (the Moon has no sea).
 */
export function altitudeDatumName(s: SimSnapshot, defs: DefLibrary): 'sea level' | 'datum' {
  const v = activeVesselOf(s);
  const body = v ? defs.bodies[v.bodyId] : undefined;
  return body && body.ocean !== null && body.ocean !== undefined ? 'sea level' : 'datum';
}

/**
 * G-load scale shared by the HUD gauge and the MFD pages, from the sim's crew model: below 6 g a g-dose
 * recovers, above 10 g it accumulates toward the fatal limit (src/sim/dynamics/failure.ts); the gauge reads to
 * 12 g.
 */
export const G_SCALE = { caution: 6, limit: 10, full: 12 } as const;

/** Tone of a g-load reading on the shared scale. */
export function gTone(g: number): 'normal' | 'caution' | 'warning' {
  return g >= G_SCALE.limit ? 'warning' : g >= G_SCALE.caution ? 'caution' : 'normal';
}

export interface FlightView {
  altitudeSource: 'radar' | 'asl';
  altitude: string;
  /** "+12.3 m/s" / "−4.0 m/s" / "0.0 m/s" (formatVerticalSpeed); the direction is `verticalTrend`. */
  verticalSpeed: string;
  verticalTrend: VerticalTrend;
  /**
   * Horizontal speed in the frame of `speedMode`, so that it and the vertical speed are the two components of
   * `speed`: over the ground in surface mode, the horizontal part of the orbital velocity in orbit mode (the
   * vertical speed is the same in both frames: the body's rotation moves a point only horizontally).
   */
  horizontalSpeed: string;
  /** Horizontal speed over the ground whatever the mode (the landing page). */
  horizontalSpeedSurface: string;
  /** Speed of the navball mode: over the ground, along the orbit, or against the target. */
  speedMode: NavballMode;
  speed: string;
  pitch: string;
  /** Compass heading of the nose, "087°". */
  heading: string;
  roll: string;
  throttle: string;
  gLoad: string;
}

/**
 * Horizontal part of the orbital velocity: the orbital speed less its radial component (the vertical speed, which
 * the body's rotation does not change).
 */
export const orbitalHorizontalSpeed = (speedOrbital: number, verticalSpeed: number): number => Math.sqrt(Math.max(0, speedOrbital * speedOrbital - verticalSpeed * verticalSpeed));

/** Primary flight data, the same strings on the HUD and the MFD flight / landing pages (`defs`: the radar over the mount too). */
export function describeFlight(s: SimSnapshot, mode: AltitudeMode = 'auto', defs?: DefLibrary): FlightView {
  const r = s.readouts;
  const src = altitudeSource(s, mode);
  const speedMode = s.navball.mode;
  return {
    altitudeSource: src,
    altitude: src === 'radar' && !radarReads(s) ? NO_RADAR : formatAltitude(altitudeValue(s, src, defs)),
    verticalSpeed: formatVerticalSpeed(r.verticalSpeed),
    verticalTrend: verticalTrend(r.verticalSpeed),
    horizontalSpeed: formatSpeed(speedMode === 'surface' ? r.horizontalSpeed : orbitalHorizontalSpeed(r.speedOrbital, r.verticalSpeed)),
    horizontalSpeedSurface: formatSpeed(r.horizontalSpeed),
    speedMode,
    speed: formatSpeedReadout(speedMode === 'surface' ? r.speedSurface : speedMode === 'target' ? (r.target?.relSpeed ?? 0) : r.speedOrbital),
    pitch: formatDeg(s.navball.pitchDeg),
    heading: formatBearing(s.navball.headingDeg),
    roll: formatDeg(s.navball.rollDeg),
    throttle: formatPercent(r.throttle),
    gLoad: formatG(r.gLoad),
  };
}

// ------------------------------------------------------------------------------------- landing target

export interface LandingTargetView {
  targetId: string;
  name: string;
  /** "Landing target" or "Recovery zone". */
  kindLabel: string;
  distance: string;
  /** Compass bearing "087°", or "on target" within ON_TARGET_DISTANCE. */
  bearing: string;
  /** "12.3 km ahead" / "4.5 km behind" / "on track"; "no ground track" below 0.1 m/s over the ground. */
  downRange: string;
  /** "1.2 km right" / "0.8 km left" / "on track"; "no ground track" below 0.1 m/s over the ground. */
  crossRange: string;
  /**
   * True while there is a ground track (horizontal speed >= 0.1 m/s): only then are the readout's down-range and
   * cross-range meaningful (the sim reports both as 0 below that speed, whatever the distance).
   */
  tracked: boolean;
  /** Inside a recovery zone's radius (zones only). */
  insideZone: boolean;
  zoneRadius: string | null;
  /**
   * "Impact" or "Entry interface" (where the vacuum trajectory meets the atmosphere: not the splash point) and
   * its miss from the target centre; null when nothing is predicted.
   */
  predicted: { label: 'Impact' | 'Entry interface'; miss: string; missBearing: string; countdown: string; where: string } | null;
  /** Shown instead of `predicted` when it is null (an em dash: nothing predicted). */
  noPrediction: string;
  /** "12 s ago" when the prediction shown is a held one (`LandingTargetHold`); null when it is the moment's own. */
  predictedAge: string | null;
  /** Raw numbers for graphics (m), +down = ahead, +cross = right. */
  raw: { distance: number; downRange: number; crossRange: number; bearingDeg: number; missDistance: number | null; missBearingDeg: number | null };
}

/**
 * Within this distance (m) of the target the vessel is on it: the bearing reads "on target" (a compass bearing
 * to a point under the vessel is noise), the same threshold as a range reading "on track".
 */
export const ON_TARGET_DISTANCE = 0.5;

/** A ground track needs this horizontal speed (m/s) ... */
export const TRACK_MIN_SPEED = 1;
/** ... and a flight path no steeper than this (deg from the horizontal). */
export const TRACK_MAX_CLIMB_DEG = 75;

/** True when the motion over the ground has a direction worth resolving distances along. */
export function hasGroundTrack(horizontalSpeed: number, verticalSpeed: number): boolean {
  return horizontalSpeed >= TRACK_MIN_SPEED && Math.atan2(Math.abs(verticalSpeed), horizontalSpeed) <= (TRACK_MAX_CLIMB_DEG * Math.PI) / 180;
}

/** "12 s ago", "2 min 05 s ago": the age of a held prediction. */
export function formatAge(seconds: number): string {
  const t = Math.max(0, Math.round(seconds));
  return t < 60 ? `${t} s ago` : `${Math.floor(t / 60)} min ${String(t % 60).padStart(2, '0')} s ago`;
}

/**
 * `age`: the held prediction's age in seconds (`LandingTargetHold.age`), null for the moment's own; not given, what the
 * HUD's hold made of this snapshot (`landingShown`: the cockpit's pages read what the HUD reads).
 */
export function describeLandingTarget(given: SimSnapshot, age?: number | null): LandingTargetView | null {
  const shown = age === undefined ? landingShown(given) : { s: given, age };
  const s = shown.s;
  age = shown.age;
  const lt = s.readouts.landingTarget;
  if (!lt) return null;
  const target = s.surfaceTargets.find((t) => t.id === lt.targetId);
  const name = target?.name ?? lt.targetId;
  const isZone = target?.kind === 'recovery';
  const p = lt.predicted;
  // The readout resolves the separation along the ground track only when there is one: a horizontal speed of
  // TRACK_MIN_SPEED or more and a flight path flatter than TRACK_MAX_CLIMB_DEG. In a vertical climb (or a
  // descent under chutes) the few m/s of drift point anywhere: no down-range / cross-range then, "vertical".
  const tracked = hasGroundTrack(s.readouts.horizontalSpeed, s.readouts.verticalSpeed);
  return {
    targetId: lt.targetId,
    name,
    kindLabel: isZone ? 'Recovery zone' : 'Landing target',
    distance: formatDistance(lt.distance),
    bearing: lt.distance < ON_TARGET_DISTANCE ? 'on target' : formatBearing(lt.bearingDeg),
    downRange: tracked ? formatSignedRange(lt.downRange, 'ahead', 'behind') : 'no ground track',
    crossRange: tracked ? formatSignedRange(lt.crossRange, 'right', 'left') : 'no ground track',
    tracked,
    insideZone: isZone && target !== undefined && lt.distance <= target.radius,
    zoneRadius: isZone && target ? formatDistance(target.radius) : null,
    predicted: p
      ? {
          label: p.kind === 'impact' ? 'Impact' : 'Entry interface',
          miss: formatDistance(p.missDistance),
          missBearing: formatBearing(p.missBearingDeg),
          countdown: formatCountdown(p.ut - s.ut),
          where: formatLatLon(p.latitude, p.longitude),
        }
      : null,
    noPrediction: '—',
    predictedAge: p && age !== null ? formatAge(age) : null,
    raw: {
      distance: lt.distance,
      downRange: lt.downRange,
      crossRange: lt.crossRange,
      bearingDeg: lt.bearingDeg,
      missDistance: p ? p.missDistance : null,
      missBearingDeg: p ? p.missBearingDeg : null,
    },
  };
}

/**
 * Label/value rows of the landing-target readout, identical on the HUD panel and the MFD landing page. Rows
 * without data collapse: with no ground track (moving straight up or down) down-range and cross-range are one
 * "Ground track: vertical" row, and with neither a track nor a prediction the arrival row joins it ("Track ·
 * arrival: —").
 */
export function landingTargetRows(v: LandingTargetView): [string, string][] {
  const rows: [string, string][] = [
    ['Distance', v.distance],
    ['Bearing', v.bearing],
  ];
  if (v.tracked) rows.push(['Down-range', v.downRange], ['Cross-range', v.crossRange]);
  else if (v.predicted) rows.push(['Ground track', 'vertical']);
  // An impact is where the vessel comes down; the entry interface only where it meets the atmosphere (its
  // miss from the target centre says nothing about the splash point), so the row is named for what it is.
  if (v.predicted) {
    rows.push([v.predicted.label === 'Impact' ? 'Impact miss' : 'Entry point', `${v.predicted.miss} · ${v.predicted.missBearing}`]);
    // A held prediction says how old it is (LandingTargetHold: the moment's would name another ocean).
    if (v.predictedAge) rows.push(['Predicted', v.predictedAge]);
  } else if (v.tracked) rows.push(['Predicted arrival', v.noPrediction]);
  else rows.push(['Track · arrival', v.noPrediction]);
  return rows;
}

/** True for the prediction row of landingTargetRows (drawn under a rule). */
export const isPredictionRow = (label: string): boolean => label.endsWith(' miss') || label === 'Entry point' || label === 'Predicted arrival' || label === 'Track · arrival';

/** Below this surface speed (m/s), descending through the air, the vessel comes down close to its sub-point. */
export const TERMINAL_DESCENT_SPEED = 250;

export interface ZoneStatus {
  /** The vessel comes down (or is down) inside the recovery zone's radius. */
  inside: boolean;
  /** What decides it: a predicted impact point, or the sub-point (landed, or the slow end of a descent). */
  basis: 'impact' | 'position';
}

/**
 * Whether the vessel will come down inside its recovery zone, once something says where it comes down: a predicted
 * impact point, or the sub-point while landed / splashed or in the slow last part of a descent through the air
 * (under drogues or mains the vessel lands close to its sub-point). Null for a target that is not a recovery
 * zone and while nothing tells where the vessel will land: in orbit, and with only an entry-interface prediction
 * (where the trajectory meets the atmosphere, not where it ends). One rule for the HUD light and the MFD row.
 */
export function zoneStatus(given: SimSnapshot, defs: DefLibrary): ZoneStatus | null {
  // (The target the HUD shows for this snapshot: held through an entry, LandingTargetHold.)
  const s = landingShown(given).s;
  const lt = s.readouts.landingTarget;
  if (!lt) return null;
  const target = s.surfaceTargets.find((t) => t.id === lt.targetId);
  if (!target || target.kind !== 'recovery') return null;
  if (lt.predicted?.kind === 'impact') return { inside: lt.predicted.missDistance <= target.radius, basis: 'impact' };
  const r = s.readouts;
  const terminal = isLanded(activeVesselOf(s)) || (inAtmosphere(s, defs) && r.verticalSpeed < 0 && r.speedSurface < TERMINAL_DESCENT_SPEED);
  return terminal ? { inside: lt.distance <= target.radius, basis: 'position' } : null;
}

/** Below this separation (m) the readout's down-range / cross-range carry no usable track direction. */
const TRACK_RECOVERY_MIN_RANGE = 1;

export interface LandingScope {
  /** Target relative to the vessel on the ground, metres east and north. */
  east: number;
  north: number;
  /**
   * Compass direction of the ground track (degrees in [0, 360)), recovered from the readout's own down-range
   * and cross-range; null without a ground track (below 0.1 m/s) and within 1 m of the target.
   */
  trackDeg: number | null;
}

/**
 * Geometry of the landing scope (MFD landing page). The scope is north-up at every speed: the target is placed
 * from the distance and the compass bearing, which the readout gives whatever the speed, so a target 400 m
 * away never sits on the vessel symbol while hovering (when down-range and cross-range are both 0), and the
 * picture does not jump or swing as a slow drift crosses the 0.1 m/s ground-track threshold or wanders in
 * direction. The ground track is drawn as a line at `trackDeg`: with the target at bearing B, down-range =
 * d cos(B - T) and cross-range = d sin(B - T) (cross-range positive = target right of the track), so
 * T = B - atan2(cross, down), and the line agrees with the "ahead / right" rows by construction.
 */
export function landingScope(v: LandingTargetView): LandingScope {
  const b = (v.raw.bearingDeg * Math.PI) / 180;
  const east = v.raw.distance * Math.sin(b);
  const north = v.raw.distance * Math.cos(b);
  let trackDeg: number | null = null;
  if (v.tracked && Math.hypot(v.raw.downRange, v.raw.crossRange) >= TRACK_RECOVERY_MIN_RANGE) {
    const t = v.raw.bearingDeg - (Math.atan2(v.raw.crossRange, v.raw.downRange) * 180) / Math.PI;
    trackDeg = ((t % 360) + 360) % 360;
  }
  return { east, north, trackDeg };
}

// --------------------------------------------------------------- the landing target held through an entry (B18)

/**
 * THE RECOVERY PANEL HOLDS ITS TARGET THROUGH AN ENTRY (the project's B18; mission-pictures review 1, fault 20:
 * "Central Pacific 3 871 km", then "Central Atlantic 13.92 Mm, down-range 18.27 Mm", then "Central Pacific 2 678 km"
 * within two minutes of one entry).
 *
 * THE CAUSE (src/sim/nav/landingTarget.ts, not the HUD's): the readout's target is the zone nearest the first arrival
 * marker of the VACUUM conic, and its prediction is that marker. Inside the air a lifting capsule at 10 km/s flies a
 * conic that often does not meet the ground (lift up, the speed above circular): its first arrival is then the NEXT
 * ATMOSPHERE ENTRY after a vacuum skip most of the way round the world - an 'entry' prediction 10 Mm on (the panel's
 * own "Entry point 10.02 Mm") - and the zone nearest that point is another ocean; with the lift turned down the conic
 * meets the ground again and the readout comes back. Neither that marker nor the target chosen from it says where a
 * craft coming down through the air comes down (request sim: an atmospheric prediction).
 *
 * THE RULE: while the craft comes down through its body's atmosphere (inside the simulated top, not on the ground,
 * descending or entering; `comingDownThroughAir` - thrust or none: the RCS that holds the lift vector through an entry
 * is thrust, and an entry marker is no landing prediction under power either) a readout whose prediction is an
 * atmosphere entry, or none, is not news: the panel
 * keeps the LAST GOOD readout's target - its distance, bearing, down-range and cross-range recomputed from where the
 * craft is now, along its ground track now - and the last good prediction, with its age (`age`, simulation seconds).
 * Every other readout is good and is shown as it is. A prediction that jumps is never shown as another ocean.
 */
export function comingDownThroughAir(s: SimSnapshot, defs: DefLibrary): boolean {
  const v = activeVesselOf(s);
  if (!v || isLanded(v) || !inAtmosphere(s, defs)) return false;
  return s.readouts.verticalSpeed < 0 || isEntering(s, defs);
}

export class LandingTargetHold {
  private good: { vesselId: string; lt: NonNullable<SimSnapshot['readouts']['landingTarget']>; ut: number } | null = null;
  /** Simulation seconds since the shown prediction was taken; null while the readout shown is the moment's own. */
  age: number | null = null;

  /** The snapshot with the landing-target readout to show (the moment's, or the held one). */
  apply(s: SimSnapshot, defs: DefLibrary): SimSnapshot {
    this.age = null;
    const v = activeVesselOf(s);
    const lt = s.readouts.landingTarget;
    if (!v || !lt) return s;
    const unsteady = comingDownThroughAir(s, defs) && (lt.predicted === null || lt.predicted.kind === 'entry');
    if (!unsteady) {
      this.good = { vesselId: v.id, lt, ut: s.ut };
      return s;
    }
    const g = this.good;
    const target = g && g.vesselId === v.id ? s.surfaceTargets.find((t) => t.id === g.lt.targetId) : undefined;
    const body = s.bodies.find((b) => b.id === v.bodyId);
    const radius = defs.bodies[v.bodyId]?.radius;
    if (!g || !target || target.bodyId !== v.bodyId || !body || !(radius !== undefined && radius > 0)) return s;
    // Where the held target lies from the craft now, along its ground track now (ROOT axes at the sub-point).
    const up = v3.normalize(v3.sub(v.rRoot, body.rRoot));
    const pole = quat.rotate(body.qFixedToRoot, v3.unitZ());
    let east = v3.cross(pole, up);
    if (v3.len(east) < 1e-9) east = v3.cross(quat.rotate(body.qFixedToRoot, v3.unitX()), up);
    east = v3.normalize(east);
    const north = v3.cross(up, east);
    const t = quat.rotate(body.qFixedToRoot, latLonToDir(target.latitude, target.longitude));
    const delta = Math.acos(Math.max(-1, Math.min(1, v3.dot(up, t))));
    const th = v3.reject(t, up);
    const bearing = v3.len(th) > 1e-12 ? Math.atan2(v3.dot(th, east), v3.dot(th, north)) : 0;
    const rel = v3.sub(v3.sub(v.vRoot, body.vRoot), v3.cross(body.spinRoot, v3.sub(v.rRoot, body.rRoot)));
    const h = v3.reject(rel, up);
    let downRange = 0;
    let crossRange = 0;
    if (v3.len(h) >= 0.1 && delta > 0) {
      const D = bearing - Math.atan2(v3.dot(h, east), v3.dot(h, north));
      crossRange = radius * Math.asin(Math.max(-1, Math.min(1, Math.sin(delta) * Math.sin(D))));
      downRange = radius * Math.atan2(Math.sin(delta) * Math.cos(D), Math.cos(delta));
    }
    const deg = (bearing * 180) / Math.PI;
    this.age = g.lt.predicted ? Math.max(0, s.ut - g.ut) : null;
    const held = { targetId: target.id, distance: delta * radius, bearingDeg: ((deg % 360) + 360) % 360, downRange, crossRange, predicted: g.lt.predicted };
    const shown = { ...s, readouts: { ...s.readouts, landingTarget: held } };
    SHOWN_TARGET.set(s, { s: shown, age: this.age });
    return shown;
  }
}

/**
 * What the hold made of a snapshot (by the snapshot the HUD was given): a reader of the same frame that holds no hold of
 * its own - the cockpit's pages - reads the same target and age (`landingShown`).
 */
const SHOWN_TARGET = new WeakMap<SimSnapshot, { s: SimSnapshot; age: number | null }>();

/** The snapshot whose landing target to show and its prediction's age: the hold's, where the HUD held one for `s`. */
export function landingShown(s: SimSnapshot): { s: SimSnapshot; age: number | null } {
  return SHOWN_TARGET.get(s) ?? { s, age: null };
}

// --------------------------------------------------------------------------------------------- orbit

export interface OrbitView {
  apoapsis: string;
  apoapsisTime: string;
  periapsis: string;
  periapsisTime: string;
  inclination: string;
  eccentricity: string;
  period: string;
  /** False when the trajectory is open (escape): no apoapsis. */
  closed: boolean;
  /** The periapsis lies below the body's surface: the path meets the surface (no time to periapsis, no period). */
  meetsSurface: boolean;
}

/**
 * The two apsides of the osculating orbit AS A PLAYER IS SHOWN THEM (src/core/defs/heights.ts): `Readouts.apoapsisAltitudeAsl`
 * and `periapsisAltitudeAsl`. The lower one is the lowest that the altimeter reads anywhere along the orbit, so it is above the
 * atmosphere's top or a giant's floor when the whole path is. Every apsis the HUD and the MFD show, and every judgement that hangs on one
 * ("meets the surface", "stays inside the air"), reads this pair and no other.
 *
 * The reference-radius pair (`Readouts.apoapsisAltitude`, `periapsisAltitude`) is the orbital element's
 * convention: pilots and planners read it, a screen never. On a sphere the pairs are equal; on an oblate body
 * they differ by the bulge (an equatorial circle 774 km above Jupiter's surface of reference is 2,355 km above
 * its reference radius, and a pass 974 km over its pole is 2,083 km BELOW it).
 */
export function shownApsides(s: SimSnapshot): { apoapsis: number; periapsis: number } {
  return { apoapsis: s.readouts.apoapsisAltitudeAsl, periapsis: s.readouts.periapsisAltitudeAsl };
}

/**
 * The apsis countdowns are shown only while one orbit takes at least this many REAL seconds at the current time
 * warp (`describeOrbit`). Below it they would change every frame and could not be read: a 15-day orbit passes in
 * 1.3 s at x1,000,000 (B36 of docs/qa/v2/trailer-platform-feedback.md).
 */
export const ORBIT_COUNTDOWN_MIN_REAL_SECONDS = 4;

/**
 * The osculating orbit as the HUD and the MFD show it (the apsides of `shownApsides`). A path whose periapsis
 * lies below the surface, or that meets the ground on the way, never reaches it and has no period to fly (both '—'), and
 * coming down on such a path the vessel meets the surface before its next apoapsis (no time to it either). While the time warp races the
 * orbit round in under `ORBIT_COUNTDOWN_MIN_REAL_SECONDS` of real time, neither countdown is shown ('—').
 */
export function describeOrbit(s: SimSnapshot): OrbitView {
  const r = s.readouts;
  const { apoapsis, periapsis } = shownApsides(s);
  // (A ship that leaves the body's sphere, comes into another or meets the ground before she is there does not come to that point:
  // without a highest one there is no way round either. Of a path that comes into the air the lowest point is still told: it is how
  // deep she goes.)
  const first = s.patches.current[0];
  const before = (time: number | null, ...ends: PatchEndReason[]): boolean => first !== undefined && first.tEnd > first.tStart && ends.includes(first.endReason) && time !== null && s.simUt + time > first.tEnd;
  const gone = (time: number | null): boolean => before(time, 'soiExit', 'soiEnter', 'impact');
  const leaves = before(r.timeToApoapsis, 'soiExit');
  const closed = r.eccentricity < 1 && Number.isFinite(apoapsis) && apoapsis > -1e30 && !leaves;
  const meetsSurface = periapsis < 0;
  // Past its apoapsis on this pass (falling, or more than half a period from the next one: the time from periapsis
  // to apoapsis is half the period on every ellipse), the vessel meets the surface first.
  const comingDown = meetsSurface && (r.verticalSpeed < 0 || (r.period !== null && r.timeToApoapsis !== null && r.timeToApoapsis > r.period / 2));
  // At a time warp where a whole orbit passes in a few real seconds the apsis countdowns change every frame and
  // cannot be read: they are not shown ('—') rather than churning.
  const racing = r.period !== null && s.warp.factor > 1 && r.period / s.warp.factor < ORBIT_COUNTDOWN_MIN_REAL_SECONDS;
  return {
    apoapsis: closed ? formatApsis(apoapsis) : 'escape',
    apoapsisTime: r.timeToApoapsis !== null && !comingDown && !racing && !gone(r.timeToApoapsis) && !before(r.timeToApoapsis, 'atmosphere') ? formatCountdown(r.timeToApoapsis) : '—',
    periapsis: formatApsis(periapsis),
    periapsisTime: r.timeToPeriapsis !== null && !meetsSurface && !racing && !gone(r.timeToPeriapsis) ? formatCountdown(r.timeToPeriapsis) : '—',
    inclination: formatRadAsDeg(r.inclination, 2),
    eccentricity: formatNumber(r.eccentricity, 4),
    period: r.period !== null && !meetsSurface && !leaves && first?.endReason !== 'impact' ? formatDuration(r.period) : '—',
    closed,
    meetsSurface,
  };
}

export interface OrbitPhase {
  /** The orbit panel belongs on the flight HUD (false while falling through the atmosphere on a suborbital path). */
  show: boolean;
  /** Periapsis below the surface while that is the plan: under power or inside the atmosphere. */
  suborbital: boolean;
  /** Tone of the periapsis value: red only for an unplanned impact (coasting above the atmosphere). */
  periapsisTone: 'normal' | 'caution' | 'warning';
}

/**
 * What the orbit readout means in the current flight phase. During a powered ascent or inside the atmosphere a
 * periapsis below the surface is expected (amber, "suborbital"); coasting above the atmosphere it is an impact
 * (red), and so is a path that meets high ground above a periapsis that clears the surface. A vessel falling through the atmosphere on a suborbital path (entry, parachutes) has no orbit to show.
 * The periapsis is the shown one (`shownApsides`): above the surface under it, as the atmosphere's top is.
 */
export function orbitPhase(s: SimSnapshot, defs: DefLibrary): OrbitPhase {
  const r = s.readouts;
  const v = activeVesselOf(s);
  const body = v ? defs.bodies[v.bodyId] : undefined;
  const atmTop = body?.atmosphere?.simTop ?? 0;
  const inAtmosphere = atmTop > 0 && r.altitudeAsl < atmTop;
  const powered = r.thrust > 0 || r.throttle > 0;
  const { periapsis } = shownApsides(s);
  const below = periapsis < 0;
  const suborbital = below && (inAtmosphere || powered);
  const strikes = below || s.patches.current[0]?.endReason === 'impact';
  return {
    show: !(inAtmosphere && below && r.verticalSpeed < 0),
    suborbital,
    periapsisTone: strikes ? (inAtmosphere || powered ? 'caution' : 'warning') : atmTop > 0 && periapsis < atmTop ? 'caution' : 'normal',
  };
}

// --------------------------------------------------------------------------------------------- stages

// The words about a stage (what it burns, which chutes it deploys or releases, the engines behind the
// weak-gravity acceleration figure) are what the staging panel of the snapshot states per stage
// (`StageInfo.burnLabel`, `actionChutes`, `chuteEnvelopes`, `thrustVac`, `weightFlowVac`: the stack of the helm
// craft of the active vessel). No vehicle definition is read. A stage that names no engine, no canopy and no
// envelope says less: its own label, the bare action kinds, the session's thrust-to-weight figure.

export interface StageTileView {
  index: number;
  number: string;
  label: string;
  icon: string;
  actionKinds: string[];
  fired: boolean;
  next: boolean;
  /**
   * The stage whose engines are running (or armed) now: the sim fills a fired stage's numbers only for the one
   * that owns the active engines (StageInfo of a fired stage with propellantFraction set), so its delta-v, TWR,
   * burn time and propellant are live. At most one tile is active.
   */
  active: boolean;
  /**
   * Delta-v in vacuum, for every stage alike (the figures add up to Readouts.deltaVTotal, the header's total):
   * a stage fires high up, and at the pad's pressure the lunar ascent stage would read a third of what it has.
   */
  deltaV: string;
  /** The same in vacuum (kept for the MFD's explicit row). */
  deltaVVac: string;
  /** Delta-v at the current ambient pressure ('' when it equals the vacuum figure to 1 %): the active stage in air. */
  deltaVNow: string;
  twr: string;
  /**
   * What the engines do at full throttle, named: 'TWR' and the thrust-to-weight ratio at local gravity near a
   * body, 'Accel' and the acceleration (m/s^2) where local gravity is too weak for a ratio to mean anything
   * (WEAK_GRAVITY: a translunar coast would read TWR 230).
   */
  thrustLabel: 'TWR' | 'Accel';
  thrustValue: string;
  burnTime: string;
  /** 0..1 or null when the stage has no engines. */
  propellant: number | null;
  hasEngines: boolean;
  /** What firing the stage does, from its action kinds ("separate · deploy chute"); empty when unknown. */
  actions: string;
  /**
   * What the stage burns: the stage groups of the engines it ignites ("Meridian M-3"), as the staging panel
   * states it (stageBurnLabel); null when unknown or when the stage lights no engine. The active tile is titled
   * with it (the stage's own label names the event that started the burn, "M-3 separation").
   */
  burnName: string | null;
}

/**
 * What a stage burns: the labels of the stage groups of the engines its ignite actions light, e.g.
 * "Meridian M-3" or "Heron descent stage" (`StageInfo.burnLabel`). Null when the stage ignites no engine and
 * for a stage the stack does not have. (The session reports the whole stack, fired stages included.)
 */
export function stageBurnLabel(s: SimSnapshot, index: number): string | null {
  return s.staging.stages[index]?.burnLabel ?? null;
}

/** Words for the action kinds of a stage (the second line of an engine-less next-stage tile). */
const ACTION_WORDS: Record<string, string> = {
  igniteengines: 'ignite',
  shutdownengines: 'shut down',
  decouple: 'separate',
  fireseparationmotors: 'sep. motors',
  jettisonfairing: 'jettison fairing',
  jettisonles: 'jettison tower',
  deployparachute: 'deploy chute',
  cutparachute: 'cut chute',
  deploylegs: 'deploy gear',
  releaseclamps: 'release clamps',
  enablercs: 'RCS on',
};

/** "separate · deploy chute": the known action kinds of a stage in order, each once. */
export function stageActionText(actionKinds: readonly string[]): string {
  const words = actionKinds.map((k) => ACTION_WORDS[k.toLowerCase().replace(/[^a-z]/g, '')]).filter((w): w is string => w !== undefined);
  return [...new Set(words)].join(' · ');
}

const CHUTE_NAMES = { drogue: 'drogues', main: 'mains' } as const;

/**
 * What firing a stage does: the words of stageActionText, with every chute named by its kind where the staging
 * panel states it (`StageInfo.actionChutes`, one entry per action: "separate · deploy drogues", "release
 * drogues · deploy mains": a cut releases the canopies the latest deploy before it put out). A chute action
 * whose canopy the stage does not name (null) has the bare word.
 */
export function stageActionWords(s: SimSnapshot, index: number): string {
  const info = s.staging.stages[index];
  if (!info) return '';
  const chutes = info.actionChutes;
  const words: string[] = [];
  info.actionKinds.forEach((kind, i) => {
    const chute = chutes[i] ?? null;
    let w: string | undefined;
    if (kind === 'deployParachute') w = chute ? `deploy ${CHUTE_NAMES[chute]}` : ACTION_WORDS.deployparachute;
    else if (kind === 'cutParachute') w = chute ? `release ${CHUTE_NAMES[chute]}` : ACTION_WORDS.cutparachute;
    else w = ACTION_WORDS[kind.toLowerCase()];
    if (w !== undefined && !words.includes(w)) words.push(w);
  });
  return words.join(' · ');
}

/** Local gravity (m/s^2) below which a stage shows its acceleration instead of a thrust-to-weight ratio. */
export const WEAK_GRAVITY = 0.5;

const G0 = 9.80665;

/**
 * Full-throttle acceleration of stage `index` at its current mass, m/s^2, from its vacuum delta-v, its burn time
 * and the vacuum thrust and weight flow of the engines it ignites (`StageInfo.thrustVac`, `weightFlowVac`;
 * fixed-burn motors left out): a0 = ve (1 - e^(-dv/ve)) / t, exact for a constant-thrust burn. It does not depend on gravity, so it stays
 * right where the sim's TWR is stale: StageInfo is refreshed on integrated steps only, and after a coast on rails
 * across a sphere-of-influence change its TWR still holds the gravity of the old body.
 * Null without engines (a weight flow of zero) or a burn time.
 */
export function stageAcceleration(s: SimSnapshot, index: number): number | null {
  const info = s.staging.stages[index];
  if (!info || !(info.burnTime > 0) || !(info.deltaVVac > 0)) return null;
  const thrust = info.thrustVac;
  const flow = info.weightFlowVac;
  if (!(flow > 0)) return null;
  const ve = (G0 * thrust) / flow;
  return (ve * (1 - Math.exp(-info.deltaVVac / ve))) / info.burnTime;
}

export interface StagesView {
  tiles: StageTileView[];
  /** Index of the active (burning) stage, or -1. */
  active: number;
  lockout: boolean;
  nextStage: number;
  deltaVTotal: string;
}

/** The active stage, or -1: the latest fired one that the sim still reports numbers for (the owner of the running engines). */
function activeStage(st: SimSnapshot['staging']): number {
  for (let i = Math.min(st.nextStage, st.stages.length) - 1; i >= 0; i--) if (st.stages[i]!.fired && st.stages[i]!.propellantFraction !== null) return i;
  return -1;
}

/** `defs` gives the local gravity (below WEAK_GRAVITY a tile shows its acceleration); without it every tile shows the thrust-to-weight ratio. */
export function describeStages(s: SimSnapshot, defs?: DefLibrary): StagesView {
  const st = s.staging;
  const active = activeStage(st);
  // Local gravity at the vessel (the sim's TWR is at it): below WEAK_GRAVITY the tiles give the acceleration.
  const v = activeVesselOf(s);
  const body = defs && v ? defs.bodies[v.bodyId] : undefined;
  const gLocal = body && v ? body.mu / (v.r.x * v.r.x + v.r.y * v.r.y + v.r.z * v.r.z) : null;
  const weak = gLocal !== null && gLocal < WEAK_GRAVITY;
  const tiles = st.stages.map((info, i): StageTileView => {
    const hasEngines = info.propellantFraction !== null;
    return {
      index: i,
      number: `${i + 1}`,
      label: info.label,
      icon: info.icon,
      actionKinds: info.actionKinds,
      fired: info.fired,
      next: i === st.nextStage,
      active: i === active,
      deltaV: hasEngines ? formatDeltaV(info.deltaVVac) : '',
      deltaVVac: hasEngines ? formatDeltaV(info.deltaVVac) : '',
      deltaVNow: hasEngines && Math.abs(info.deltaVNow - info.deltaVVac) > 0.01 * info.deltaVVac ? formatDeltaV(info.deltaVNow) : '',
      twr: hasEngines ? formatTwr(info.twr) : '',
      thrustLabel: weak ? 'Accel' : 'TWR',
      thrustValue: !hasEngines ? '' : weak ? `${formatNumber(stageAcceleration(s, i) ?? info.twr * gLocal!, 2)}${NBSP}m/s²` : formatTwr(info.twr),
      burnTime: hasEngines ? formatDuration(info.burnTime) : '',
      propellant: info.propellantFraction,
      hasEngines,
      actions: stageActionWords(s, i),
      burnName: stageBurnLabel(s, i),
    };
  });
  return { tiles, active, lockout: st.lockout, nextStage: st.nextStage, deltaVTotal: formatDeltaV(s.readouts.deltaVTotal) };
}

// ------------------------------------------------------------------------------------------ resources

export interface ResourceBarView {
  resourceId: string;
  name: string;
  fraction: number;
  amount: string;
  /**
   * Part of the group's main supply: what its main engines burn (not the solid propellant of ullage or
   * separation motors, which is spent in seconds by design); in a group without main engines every resource but
   * those, and a group of nothing but fixed-burn motors their propellant. A heat shield's ablator never is (the
   * entry panel shows it). The HUD's one line per group reads these.
   */
  primary: boolean;
}

export interface ResourceGroupView {
  id: string;
  label: string;
  bars: ResourceBarView[];
}

/**
 * Resources of the active vessel aggregated per propellant-flow group, as the snapshot states it for every
 * part: the group is the part's `stageGroup` WITHIN ITS CRAFT and the label its `stageLabel`, so no vehicle
 * definition is read, a design that is not in the library has its bars, and two craft of one vehicle in one
 * vessel never merge theirs (in a vessel of several craft a group is known by `craftId/stageGroup` and its
 * label is led by the craft's name).
 *
 * ORDER. The craft come in the order of `VesselSnapshot.crafts`, and the groups of a craft in the order of the
 * list of flow groups of the vehicle it was built from (`VehicleDef.stageGroups`), which every part states as
 * `PartSnapshot.stageOrder`: the vehicle designer's order, as before the
 * sweep, whatever order the part list shows the groups in. A group the vehicle does not list (-1) comes after
 * the listed ones of its craft, and groups of one place keep the order in which the part list first shows a
 * part of each that holds a resource (the sort is stable). tests/unit/flight-ui/resources.test.ts holds every
 * vehicle of the library, in the real session, to the computation of before the sweep, field for field, and
 * a vehicle whose file lists two groups the other way round than its parts carry them to the file's order.
 */
export function describeResources(s: SimSnapshot, defs: DefLibrary): ResourceGroupView[] {
  // (What a vessel carries is stated vessel by vessel: the panel is of the vessel the view follows, `followedVesselId`,
  // the craft the viewer sits in or the one it watches. The read-outs beside it are the seated viewer's, neutral without a seat.)
  const v = followedVesselOf(s);
  if (!v) return [];
  const crafts = craftsOf(v);
  const several = crafts.length > 1;
  const labels = new Map<string, string>();
  /** Per group, the two keys of the order: the place of its craft in the vessel's list and of the group in its vehicle's. */
  const places = new Map<string, { craft: number; stage: number }>();
  /** A place that is not stated (a craft the vessel does not list, a group the vehicle does not list) is the last. */
  const place = (index: number): number => (index < 0 ? Number.MAX_SAFE_INTEGER : index);
  const sums = new Map<string, Map<string, { amount: number; capacity: number }>>();
  /** Per group: what its main engines burn, what its fixed-burn motors burn, and its heat shields' ablator. */
  const mainFeed = new Map<string, Set<string>>();
  const fixedFeed = new Map<string, Set<string>>();
  const ablators = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, g: string, rid: string): void => {
    let set = m.get(g);
    if (!set) m.set(g, (set = new Set()));
    set.add(rid);
  };
  for (const part of v.parts) {
    const def = defs.parts[part.def];
    if (!def) continue;
    const craftId = craftIdOf(v, part);
    const g = several ? `${craftId}/${part.stageGroup}` : part.stageGroup;
    if (!labels.has(g)) {
      labels.set(g, several ? `${craftOf(v, craftId)?.name ?? craftId} · ${part.stageLabel}` : part.stageLabel);
      places.set(g, { craft: place(crafts.findIndex((c) => c.id === craftId)), stage: place(part.stageOrder) });
    }
    for (const md of def.modules) {
      if (md.type === 'engine') for (const p of md.propellants) add(md.fixedBurn ? fixedFeed : mainFeed, g, p.resource);
      else if (md.type === 'heatShield') add(ablators, g, md.ablatorResource);
    }
    if (!def.resources) continue;
    let m = sums.get(g);
    if (!m) sums.set(g, (m = new Map()));
    for (const r of def.resources) {
      const e = m.get(r.resource) ?? { amount: 0, capacity: 0 };
      e.amount += part.resources[r.resource] ?? 0;
      e.capacity += r.capacity;
      m.set(r.resource, e);
    }
  }
  // A Map keeps the order in which its keys were first set, the order of the part list: the stable sort leaves
  // groups of one place in it.
  const ids = [...sums.keys()].sort((a, b) => {
    const pa = places.get(a)!;
    const pb = places.get(b)!;
    return pa.craft - pb.craft || pa.stage - pb.stage;
  });
  return ids.map((id) => {
    const entries = [...sums.get(id)!.entries()];
    const main = mainFeed.get(id);
    const held = (rid: string): boolean => main?.has(rid) === true;
    const ablator = (rid: string): boolean => ablators.get(id)?.has(rid) ?? false;
    const other = (rid: string): boolean => !ablator(rid) && !(fixedFeed.get(id)?.has(rid) ?? false);
    // Main engines with a tank of their own in the group: their propellants; otherwise every other supply (RCS);
    // a group of nothing but fixed-burn motors (a launch escape motor): their propellant; never the ablator.
    const isPrimary = entries.some(([rid]) => held(rid)) ? held : entries.some(([rid]) => other(rid)) ? other : (rid: string): boolean => !ablator(rid);
    return {
      id,
      label: labels.get(id) ?? v.name,
      bars: entries.map(([rid, e]) => ({
        resourceId: rid,
        name: defs.resources[rid]?.name ?? rid,
        fraction: e.capacity > 0 ? Math.max(0, Math.min(1, e.amount / e.capacity)) : 0,
        amount: e.capacity > 0 ? formatPercent(e.amount / e.capacity) : '—',
        primary: isPrimary(rid),
      })),
    };
  });
}

/** One stage group in use on the HUD: one bar, the main-supply resource that runs out first. */
export interface ResourceGroupLine {
  id: string;
  label: string;
  /** Lowest fraction of the group's main supply (ResourceBarView.primary), 0..1, and its percentage string. */
  fraction: number;
  amount: string;
  /** "Liquid oxygen 62 % · Liquid hydrogen 62 % · Solid propellant 0 %" (every resource; the line's tooltip). */
  detail: string;
}

export interface ResourceSummary {
  /** Every group in use (any resource below full), aggregated to one line each. */
  inUse: ResourceGroupLine[];
  /** Labels of the remaining groups, all full (folded into one line; on the pad, every group). */
  full: string[];
}

/**
 * What the HUD's resource panel shows: one bar per stage group in use (aggregated: the resource of the group's
 * main supply that runs out first, so a stage whose ullage motors burned out still reads what its tanks hold)
 * and the untouched groups folded into one "full" line, so a ten-tank stack does not fill the screen with bars
 * at 100 %. The MFD systems page keeps every resource of every group.
 */
export function summarizeResources(groups: readonly ResourceGroupView[]): ResourceSummary {
  // A group without a supply of its own (a capsule whose only resource is its heat shield) has no line here.
  const supplied = groups.filter((g) => g.bars.some((b) => b.primary));
  const used = supplied.filter((g) => g.bars.some((b) => b.fraction < 0.9995));
  const inUse = used.map((g): ResourceGroupLine => {
    const low = g.bars.filter((b) => b.primary).reduce((a, b) => (b.fraction < a.fraction ? b : a));
    return { id: g.id, label: g.label, fraction: low.fraction, amount: low.amount, detail: g.bars.map((b) => `${b.name} ${b.amount}`).join(' · ') };
  });
  return { inUse, full: supplied.filter((g) => !used.includes(g)).map((g) => g.label) };
}

/** Heat-shield redline: below this ablator fraction the shield is in its last margin (HUD and MFD). */
export const ABLATOR_REDLINE = 0.3;

/** Tone of an ablator reading: low is bad, so the whole reading turns red only below the redline. */
export const ablatorTone = (f: number): 'good' | 'warning' => (f < ABLATOR_REDLINE ? 'warning' : 'good');

// ------------------------------------------------------------------------------------- flight phase

/** The vessel is inside its body's atmosphere (below the simulated top). */
export function inAtmosphere(s: SimSnapshot, defs: DefLibrary): boolean {
  const v = activeVesselOf(s);
  const top = v ? (defs.bodies[v.bodyId]?.atmosphere?.simTop ?? 0) : 0;
  return top > 0 && s.readouts.altitudeAsl < top;
}

/**
 * Coming down: in flight and descending either through an atmosphere or on a path that meets the surface
 * (the shown periapsis below it: `shownApsides`), which covers an entry, a descent under chutes and a powered
 * landing.
 */
export function isDescending(s: SimSnapshot, defs: DefLibrary): boolean {
  const v = activeVesselOf(s);
  if (!v || isLanded(v)) return false;
  const r = s.readouts;
  return r.verticalSpeed < 0 && (inAtmosphere(s, defs) || shownApsides(s).periapsis < 0);
}

/** Heat flux above which a vessel coming in counts as heating up (W/m^2). */
export const ENTRY_HEAT_FLUX = 1000;

/**
 * Entering an atmosphere: heating up (above ENTRY_HEAT_FLUX) while coming down, or while rising unpowered on a
 * path that stays inside the atmosphere (a skip, which comes back down). An ascent heats up too (the stagnation
 * flux of a rocket at Mach 0.6 is already a few kW/m^2) but climbs under power toward an apoapsis above the air:
 * it is not an entry, and its orbit panel stays. The apoapsis is the shown one (`shownApsides`): the air's top
 * is a height above the surface under it.
 */
export function isEntering(s: SimSnapshot, defs: DefLibrary): boolean {
  const r = s.readouts;
  if (r.heatFlux <= ENTRY_HEAT_FLUX) return false;
  if (r.verticalSpeed < 0) return true;
  const v = activeVesselOf(s);
  const top = v ? (defs.bodies[v.bodyId]?.atmosphere?.simTop ?? 0) : 0;
  return r.thrust <= 0 && r.throttle <= 0 && shownApsides(s).apoapsis < top;
}

// ------------------------------------------------------------------------------------------ air data

export interface AirDataView {
  q: string;
  mach: string;
  aoa: string;
}

/**
 * Dynamic pressure, Mach number and angle of attack. Mach and angle of attack exist only in air: outside an
 * atmosphere (above its simulated top, or on a body without one) they read "—". The sim keeps a nominal speed of
 * sound in vacuum, so its Mach number there is the speed over 275 m/s (M 37.8 in a 300 km parking orbit, M 4 at
 * the Moon), which is not a reading.
 */
export function describeAirData(s: SimSnapshot, defs: DefLibrary): AirDataView {
  const r = s.readouts;
  const air = inAtmosphere(s, defs);
  return {
    q: formatPressure(r.dynamicPressure),
    mach: air ? formatMach(r.mach) : '—',
    aoa: air ? formatRadAsDeg(r.angleOfAttack) : '—',
  };
}

// ------------------------------------------------------------------------------------ chute envelope

export interface ChuteEnvelopeView {
  /** The chutes the light is about, by the stage that deploys them: "Drogue deploy", "Main deploy". */
  label: string;
  /** "SAFE" | "RISKY" | "UNSAFE". */
  light: string;
  tone: 'good' | 'caution' | 'warning';
  /** Tooltip: the envelope itself, from the parachute's data ("safe below 4 500 m, under 95 m/s and 2.8 kPa..."). */
  detail: string;
}

const CHUTE_DEPLOY_LABEL = { drogue: 'Drogue deploy', main: 'Main deploy' } as const;

/** "below 4 500 m, under 95 m/s and under 2.8 kPa" (inside) or "above 130 m/s or 4.5 kPa" (outside the limits). */
function envelopeWords(e: ParachuteEnvelope, inside: boolean): string {
  const w: string[] = [];
  const [lo, hi] = inside ? ['below', 'under'] : ['above', 'above'];
  if (e.maxAlt !== undefined) w.push(`${lo} ${formatAltitude(e.maxAlt)}`);
  if (e.maxMach !== undefined) w.push(`${hi} ${formatMach(e.maxMach)}`);
  if (e.maxSpeed !== undefined) w.push(`${hi} ${formatSpeed(e.maxSpeed)}`);
  w.push(`${hi} ${formatPressure(e.maxQ)} dynamic pressure`);
  return w.length > 1 ? `${w.slice(0, -1).join(', ')} ${inside ? 'and' : 'or'} ${w[w.length - 1]}` : w[0]!;
}

/**
 * The chute envelope light (Readouts.chuteEnvelope) with the chutes it is about. The sim reports it for the NEXT
 * chute stage that has not fired, so once the drogues are out the light is about the mains: at 7.4 km and
 * 130 m/s it reads RISKY for them while the drogues opened safely. The row therefore names the chute (the
 * first stage from the next one on that deploys a parachute, the stage the sim looks at: `StageInfo.actionKinds`
 * with `actionChutes`) and its tooltip spells out the envelope (`StageInfo.chuteEnvelopes`). Null when no chute
 * stage remains.
 */
export function describeChuteEnvelope(s: SimSnapshot, defs: DefLibrary): ChuteEnvelopeView | null {
  const env = s.readouts.chuteEnvelope;
  // A parachute needs air: on the Moon or above the atmosphere the light means nothing (the sim judges its envelope
  // from altitude, Mach and q alone, so q = 0 on the Moon would read SAFE).
  if (env === null || !inAtmosphere(s, defs)) return null;
  const light = env.toUpperCase();
  const tone = env === 'safe' ? 'good' : env === 'risky' ? 'caution' : 'warning';
  const stages = s.staging.stages;
  for (let i = s.staging.nextStage; i < stages.length; i++) {
    const info = stages[i]!;
    const at = info.actionKinds.indexOf('deployParachute');
    if (at < 0) continue;
    // A stage that does not say which canopy it deploys leaves the row unnamed.
    const mode = info.actionChutes[at] ?? null;
    if (mode === null) break;
    const env = info.chuteEnvelopes;
    const name = CHUTE_NAMES[mode];
    const detail = env
      ? `Deploying the ${name} now: ${light}. Safe ${envelopeWords(env.safe, true)}; the canopies fail ${envelopeWords(env.destroy, false)}.`
      : `Deploying the ${name} now: ${light}.`;
    return { label: CHUTE_DEPLOY_LABEL[mode], light, tone, detail };
  }
  return { label: 'Chute deploy', light, tone, detail: `Deploying the next chutes now: ${light}.` };
}

// ---------------------------------------------------------------------------------------- milestones

/**
 * The rule of a milestone of the active craft's objectives: in the scenario the snapshot names as their mission
 * (`SimSnapshot.missionScenarioId`: on the menu path the launch's mission, while `scenario` is the universe's,
 * which has no milestones); from a producer that does not state it, in the session's own scenario. Undefined
 * when there is no such rule (a session without a scenario, a craft without objectives).
 */
function milestoneRuleOf(id: string, s: SimSnapshot, defs: DefLibrary): MilestoneRuleDef | undefined {
  const scenarioId = s.missionScenarioId !== undefined ? s.missionScenarioId : (s.scenario?.id ?? null);
  return scenarioId === null ? undefined : defs.scenarios[scenarioId]?.milestones.find((m) => m.id === id);
}

/**
 * What a mission milestone is called on screen: the rule's own title from the scenario data ("TLI complete",
 * "Entered the Moon's sphere of influence"; MilestoneRuleDef.title), or for a rule without one words from its
 * generic trigger and the names in the definitions (bodies, the vehicle's stages): "Moon encounter predicted",
 * "Entered the Moon sphere of influence", "M-1 separation", "Splashdown". Never the id. A rule the HUD cannot
 * find is announced as "Milestone reached". The rules are those of the mission the snapshot names
 * (`milestoneRuleOf`).
 */
export function milestoneTitle(id: string, s: SimSnapshot, defs: DefLibrary): string {
  // (A session without a scenario has no rules: its milestones are announced like a rule that is not found.)
  const rule = milestoneRuleOf(id, s, defs);
  if (!rule) return 'Milestone reached';
  if (rule.title) return rule.title;
  const t = rule.trigger;
  const body = (bodyId: string): string => defs.bodies[bodyId]?.name ?? bodyId;
  switch (t.kind) {
    case 'liftoff':
      return 'Lift-off';
    case 'maxQ':
      return 'Max Q';
    case 'stageFired':
      // The stage's own label, as the staging panel states it (the whole stack, fired stages included).
      return s.staging.stages[t.stageIndex]?.label ?? `Stage ${t.stageIndex + 1} fired`;
    case 'orbit':
      return `${body(t.bodyId)} orbit reached`;
    case 'encounterPredicted':
      return `${body(t.bodyId)} encounter predicted`;
    case 'soiEnter':
      return `Entered the ${body(t.bodyId)} sphere of influence`;
    case 'soiExit':
      return `Left the ${body(t.bodyId)} sphere of influence`;
    case 'touchdown':
      return t.surface === 'water' ? 'Splashdown' : `${body(t.bodyId)} touchdown`;
    case 'liftoffFromSurface':
      return `${body(t.bodyId)} lift-off`;
    case 'predictedPeriapsis':
      return `${body(t.bodyId)} periapsis targeted · ${formatApsis(t.minAltitude)} to ${formatApsis(t.maxAltitude)}`;
    case 'altitudeCrossing':
      return `${t.direction === 'descending' ? 'Down through' : 'Up through'} ${formatApsis(t.altitude)}`;
    case 'chuteDeployed':
      return t.mode === 'drogue' ? 'Drogues deployed' : 'Mains deployed';
  }
}

/** The body whose sphere of influence a milestone is about (its trigger enters or leaves it), else null. */
export function milestoneSoiBody(id: string, s: SimSnapshot, defs: DefLibrary): string | null {
  const t = milestoneRuleOf(id, s, defs)?.trigger;
  return t && (t.kind === 'soiEnter' || t.kind === 'soiExit') ? t.bodyId : null;
}

/**
 * The landing-target panel shows its full rows (down-range, cross-range, the predicted miss, the zone status)
 * only while they matter: with a prediction, in an entry, or descending. Otherwise it is one line (name,
 * distance and bearing), so a recovery zone 6 000 km away does not take five rows of the screen.
 */
export function landingTargetExpanded(s: SimSnapshot, defs: DefLibrary): boolean {
  const lt = landingShown(s).s.readouts.landingTarget;
  if (!lt) return false;
  return lt.predicted !== null || isEntering(s, defs) || isDescending(s, defs);
}

// ------------------------------------------------------------------------------------------- time warp

export interface WarpView {
  index: number;
  maxIndex: number;
  factor: string;
  onRails: boolean;
  /**
   * "Limited to ×4: under acceleration or in atmosphere" when the sim caps warp AND the warp stands at the cap (the
   * pilot warps as far as it allows, or cannot warp at all). Below the cap the note is not shown: it stood on for a
   * whole flight at ×1 near a surface (B34 of the trailer effort's feedback); the clock's amber edge still says the
   * cap is there.
   */
  limit: string | null;
}

export function describeWarp(s: SimSnapshot, levels: readonly number[]): WarpView {
  const w = s.warp;
  const capped = w.maxIndex < levels.length - 1;
  return {
    index: w.index,
    maxIndex: w.maxIndex,
    factor: formatWarp(w.factor),
    onRails: w.onRails,
    limit: capped && w.limitedBy && w.index >= w.maxIndex ? `Limited to ${formatWarp(levels[w.maxIndex] ?? 1)}: ${w.limitedBy.charAt(0).toLowerCase()}${w.limitedBy.slice(1)}` : null,
  };
}

/** Seconds of real time the warp's note stands after what it answers (time to read three short lines). */
export const WARP_NOTE_SECONDS = 5;

/**
 * THE WARP's LIMIT IS A NOTICE, NOT A PANEL (the lead's item 4(d) of 2026-12-15; mission-pictures review 1, fault 24(c):
 * "Limited to ×4: cannot warp on rails while under acceleration, in an atmosphere or near terrain" stood in 37 of the
 * 40 pictures, from the pad to the splash). It stood whenever the warp stood at the cap (`WarpView.limit`), and the
 * test pilot asks the session for its highest warp in every phase it may warp in - so the pilot's own requests kept it
 * up, and a player at the cap had it for as long as she stayed there. It now ANSWERS something: the warp coming to the
 * cap (a step up to it, or the cap coming down on the warp), the cap's reason changing, or a request refused at the cap
 * (`refused`, the HUD's own button; a key's refusal is the controller's toast). It stands WARP_NOTE_SECONDS of real
 * time - read - or until its reason ends (the cap lifted, or the warp below it); the clock's amber edge still says
 * the cap is there.
 */
export class WarpNote {
  private key = '';
  private shown = Infinity;

  /** A warp request was refused at the cap: say why again. */
  refused(): void {
    this.shown = 0;
  }

  /** The note to show after `dt` seconds of real time for the warp `w` (null: none). */
  step(w: WarpView, s: SimSnapshot, dt: number): string | null {
    if (w.limit === null) {
      this.key = '';
      this.shown = Infinity;
      return null;
    }
    const key = `${w.maxIndex}|${s.warp.limitedBy}`;
    if (key !== this.key) {
      this.key = key;
      this.shown = 0;
    } else this.shown += Math.max(0, dt);
    return this.shown < WARP_NOTE_SECONDS ? w.limit : null;
  }
}

/**
 * The terrain-loading notice shows once terrain work has been pending this long, s: a wait of a frame or two is no
 * news (B19 of the trailer effort's feedback: the pill flashed for single frames in the lunar descent).
 */
export const TERRAIN_NOTICE_DELAY = 0.25;

/** How long terrain work has been pending, s: `prev` stepped by the real frame time while `pending`, else 0. */
export function terrainPendingFor(prev: number, pending: boolean, realDt: number): number {
  return pending ? prev + Math.max(0, realDt) : 0;
}

// -------------------------------------------------------------------------------------------- node burn

/**
 * What the burn of the next node is doing (flight-view round 2: the burn panel read "BURNING T+ 2:56" with the
 * throttle at 0 % after the injection had ended, because its word followed the node's start time alone):
 *  - 'coasting': its start is still ahead (the panel: "Burn in T- mm:ss"), or the engine waits for the nose ("Turning");
 *  - 'burning': thrust is on and the node's burn is under way - its start has come, or some of its delta-v is
 *    delivered (an early ignition) ("Burning T+ mm:ss", from the planned start);
 *  - 'done': thrust is off and what remains is no more than NODE_BURN_DONE_SHARE of the node's planned delta-v and
 *    NODE_BURN_DONE_MAX (the residual a burn leaves; "Burn done");
 *  - 'overdue': thrust is off, its start has passed and more than that remains - not started, or stopped
 *    short ("Overdue T+ mm:ss").
 * Without an engine (no burn time) the node's own time stands for the start.
 */
export type NodeBurnPhase = 'coasting' | 'burning' | 'done' | 'overdue';
/** A node's burn is done once what remains of it is at most this share of its planned delta-v. */
export const NODE_BURN_DONE_SHARE = 0.01;
/** ...and no more than this, m/s: a hundredth of a burn to another world is what decides where the ship passes it. */
export const NODE_BURN_DONE_MAX = 1;
/** A thrust under this share of what the engines give is that of the thrusters. */
const HOLDING_SHARE = 0.02;

/** The burn panel's word for each phase. */
export const NODE_BURN_WORD: Readonly<Record<NodeBurnPhase, string>> = { coasting: 'Burn in', burning: 'Burning', done: 'Burn done', overdue: 'Overdue' };

export interface NodeBurnView {
  deltaV: string;
  burnTime: string;
  /** The countdown to the planned start (T-), or the time since it (T+); empty once the burn is done. */
  startIn: string;
  /** True inside the last 10 s before the burn should start (the HUD pulses). */
  imminent: boolean;
  phase: NodeBurnPhase;
  /** The panel's word for the phase (NODE_BURN_WORD). */
  word: string;
  insufficient: boolean;
}

/** The phase of the next node's burn (see NodeBurnPhase); null without a node. */
export function nodeBurnPhase(s: SimSnapshot): NodeBurnPhase | null {
  const nb = s.readouts.nodeBurn;
  if (!nb) return null;
  const node = s.nodes.find((n) => n.id === nb.nodeId);
  const planned = node ? Math.hypot(node.dv.prograde, node.dv.normal, node.dv.radial) : nb.dvRemainingMag;
  if (nb.turns) return 'coasting';
  const left = nb.dvRemainingMag;
  const due = nb.timeToBurnStart ?? nb.timeToNode;
  const delivered = planned > 0 ? 1 - left / planned : 0;
  // (The thrusters that hold the nose on the node push a little all the time: that is no burn, unless the pilot pushes with them.)
  const { translate } = s.appliedControls;
  const stage = s.staging.stages[activeStage(s.staging)];
  const engine = stage && stage.propellantFraction! > 0 ? stage : null;
  const pushes = s.readouts.thrust > 0 && (translate.x !== 0 || translate.y !== 0 || translate.z !== 0 || (engine !== null && (s.readouts.throttle > 0 || s.readouts.thrust > HOLDING_SHARE * engine.thrustVac)));
  if (pushes && (due <= 0 || delivered >= NODE_BURN_DONE_SHARE)) return 'burning';
  if (planned > 0 && left <= Math.min(NODE_BURN_DONE_SHARE * planned, NODE_BURN_DONE_MAX)) return 'done';
  return due < 0 ? 'overdue' : 'coasting';
}

export function describeNodeBurn(s: SimSnapshot): NodeBurnView | null {
  const nb = s.readouts.nodeBurn;
  const phase = nodeBurnPhase(s);
  if (!nb || !phase) return null;
  const t = nb.timeToBurnStart;
  return {
    deltaV: formatDeltaV(nb.dvRemainingMag),
    burnTime: nb.burnTime === null ? 'no engine' : nb.burnTime < 10 ? `${formatNumber(nb.burnTime, 1)}${NBSP}s` : formatDuration(nb.burnTime),
    startIn: phase === 'done' || nb.turns ? '' : t !== null ? formatCountdown(t) : '—',
    imminent: phase === 'coasting' && t !== null && t >= 0 && t < 10,
    phase,
    word: nb.turns ? 'Turning' : NODE_BURN_WORD[phase],
    insufficient: nb.insufficientDeltaV,
  };
}

// ---------------------------------------------------------------------------------------- pad / target

export interface PadView {
  target: string;
  relativeInclination: string | null;
  planeCrossing: string | null;
  launchAzimuth: string | null;
}

/** The name of the selected target as the HUD and the displays show it; null without a target. */
export const targetName = targetNameOf;

/** Target and launch-opportunity readouts while landed (shown on the pad). `defs` is not read; the parameter stays for the callers of the earlier signature. */
export function describePad(s: SimSnapshot, _defs: DefLibrary): PadView | null {
  const v = activeVesselOf(s);
  if (!v || (v.situation !== 'prelaunch' && v.situation !== 'landed')) return null;
  const r = s.readouts;
  const lw = r.launchWindow;
  return {
    target: targetName(s) ?? 'No target',
    relativeInclination: r.targetRelativeInclination !== null ? formatRadAsDeg(r.targetRelativeInclination, 2) : null,
    planeCrossing: lw ? formatCountdown(lw.timeToPlaneCrossing) : null,
    launchAzimuth: lw ? formatBearing(lw.launchAzimuthDeg) : null,
  };
}

/**
 * THE LAUNCH PANEL NAMES A TARGET ONE CAN LAUNCH TO FROM HERE (flight-view round 2: on the Moon's surface it read
 * "LAUNCH · Moon", the target set since the injection being the body the craft stood on). The rule:
 *  - the bodies OFFERED as launch targets are those that go round the body underfoot (a launch is timed for their
 *    plane: the Moon from the Earth), never the body underfoot itself; only where targets can be set (`canPick`);
 *  - a target that is the body underfoot is no launch target: the panel reads as without one - "No target" - with
 *    the control to pick one: the offered bodies' buttons where there are any, else the hint that a click on a body
 *    in the map targets it (src/map's single click; nothing new is offered - from the Moon the panel offers no body);
 *  - any other target (a body, a craft, a port) is named, by its lit chip where it is an offered body, else by name;
 *  - the panel shows on the ground with something in it: a body to offer, a target, a relative inclination or a
 *    launch window. Null: the panel is not shown.
 */
export interface LaunchPanelView {
  /** Bodies offered from here, in the library's order. */
  offered: string[];
  /** The offered body that is the target (its chip lit), or null. */
  chip: string | null;
  /** The target's name in the title when it is one to launch to and no chip shows it, or null. */
  name: string | null;
  /** "No target" in the title: nothing one can launch to is targeted (none, or the body underfoot). */
  none: boolean;
  /** How to pick one, under the title: 'buttons' (the offered bodies), 'map' (a click on a body there), or null. */
  hint: 'buttons' | 'map' | null;
  /**
   * The target's launch rows (relative inclination, plane crossing, launch azimuth) are shown where the readouts
   * state them - never for a target that is the body underfoot (there is no plane of it to launch into).
   */
  rows: boolean;
}

export function launchPanelView(s: SimSnapshot, defs: DefLibrary, canPick: boolean): LaunchPanelView | null {
  const v = activeVesselOf(s);
  if (!v || (v.situation !== 'prelaunch' && v.situation !== 'landed')) return null;
  const r = s.readouts;
  const offered = canPick ? Object.values(defs.bodies).filter((b) => b.gravityRole === 'attractor' && b.parent !== null && b.id !== v.bodyId && b.parent === v.bodyId).map((b) => b.id) : [];
  const targetBody = targetBodyOf(r);
  const underfoot = targetBody !== null && targetBody === v.bodyId;
  const none = r.target === null || underfoot;
  if (offered.length === 0 && none && !underfoot && r.targetRelativeInclination === null && r.launchWindow === null) return null;
  const chip = !none && targetBody !== null && offered.includes(targetBody) ? targetBody : null;
  return {
    offered,
    chip,
    name: !none && chip === null ? (targetNameOf(s) ?? null) : null,
    none,
    hint: !none ? null : offered.length > 0 ? 'buttons' : canPick ? 'map' : null,
    rows: !underfoot,
  };
}

/** The launch panel's hint for each way of picking a target. */
export const LAUNCH_HINT: Readonly<Record<'buttons' | 'map', string>> = {
  buttons: 'Only for a trip to another world: pick it to launch into its plane. For orbit, just fly.',
  map: 'Only for a trip to another world: click it in the map. For orbit, just fly.',
};

// ------------------------------------------------------------------------------------------- key card

/**
 * Whether a line of the key card is shown: a line that names a SAS mode (`sasMode`: a hold against a target)
 * is on the card while the session lists the mode in `Readouts.sasModesAvailable`, the rule by which the
 * SAS row shows the mode's button; every other line always is. A session without such holds never lists
 * them, so their keys are not on its card.
 */
export function keyHelpLineShown(line: { readonly sasMode?: SasMode }, sasModesAvailable: readonly SasMode[]): boolean {
  return line.sasMode === undefined || sasModesAvailable.includes(line.sasMode);
}
