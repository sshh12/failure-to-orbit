/**
 * WHERE THE MAP OPENS (the flight-view round's law, 2026-12-08): ON WHERE THE CRAFT IS.
 *
 * The map's own framing of a moment, for the vessel the view follows (`followedVesselOf`):
 * - THE FOCUS is the body whose sphere of influence the craft is in (`VesselSnapshot.bodyId`).
 * - THE REACH is the farthest point from that body's centre of what the picture must hold with the body:
 *   the craft's whole current orbit when it is closed and stays in the sphere (its apoapsis radius), else the
 *   stretch of its current trajectory still ahead of it in this sphere (up to the next sphere's edge, the
 *   ground or the atmosphere: the farthest of its two ends and of the apoapsis when the stretch passes it),
 *   never less than the craft's own distance nor 1.6 body radii (the body is always a large part of the
 *   picture). The eye stands FRAME_FACTOR (2.4) reaches from the centre: a sphere of the reach's radius
 *   fits the height of a 50 degree picture.
 * - THE DIRECTION the eye looks from: in orbit, leaving the sphere, or falling from far out (suborbital with a
 *   reach beyond 1.6 radii: the way home from the Moon), from ORBIT_VIEW_ELEVATION (55 deg) above the plane of
 *   the trajectory on the craft's side (a low orbit seen along the craft's vertical is a line through the
 *   body), on the side of the plane that puts the craft in the upper half of the picture (the HUD's navball
 *   housing covers the lower middle); on the ground, in the air, or suborbital near the body (an ascent, an
 *   entry) straight above the craft: its place, the site, the impact and the zones about it face the eye.
 * Nothing here is remembered: the rig (`mapRig.ts`) decides when the framing is taken (at an opening and at a
 * change of sphere) and what of the pilot's own choice is kept instead.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Patch, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { conicFromState, conicRadius, type ConicElements } from '@/core/math/conic';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';

/** Elevation of the eye above the plane of the craft's trajectory when it is in orbit or leaving the sphere. */
export const ORBIT_VIEW_ELEVATION = 55 * DEG;
/** The least reach, in radii of the focus body. */
export const MIN_REACH_RADII = 1.6;
/** Eye distance from the body's centre, in reaches. */
export const FRAME_FACTOR = 2.4;
/** A way out that no sphere's edge ends is opened on as far as this, in distances of the craft from the body: all of it would be a dot on the star. */
const OPEN_SHOWN = 4;

export interface MapFraming {
  /** The body whose sphere of influence the craft is in: the map's focus. */
  bodyId: string;
  /** The vessel framed (the one the view follows). */
  vesselId: string;
  /** The farthest point from the body's centre the picture holds, m. */
  reach: number;
  /** Eye distance from the body's SURFACE, m (before the rig's limits); of a way that nothing ends it holds the beginning. */
  distance: number;
  /** Unit vector, ROOT axes, from the body's centre toward the eye. */
  dir: Vec3;
  /** How the direction was chosen: above the trajectory's plane, or straight above the craft. */
  view: 'orbit' | 'above';
}

/** The stretch of trajectory to frame: its farthest distance from the body's centre and its plane's normal (null when radial). */
interface Stretch {
  rMax: number;
  /** It goes out for good, and no sphere's edge is on the way. */
  open?: boolean;
  normal: Vec3 | null;
}

const TWO_PI = 2 * Math.PI;

/** Farthest distance from the focus of a conic between two true anomalies (the whole orbit when closed and the span is a lap). */
function arcReach(c: ConicElements, nuStart: number, nuEnd: number, wholeLap: boolean): number {
  const closed = c.period !== null;
  const apo = closed ? c.a * (1 + c.e) : Infinity;
  if (closed && (wholeLap || nuEnd - nuStart >= TWO_PI)) return apo;
  const r0 = conicRadius(c, nuStart);
  const r1 = conicRadius(c, nuEnd);
  let r = Math.max(r0 > 0 ? r0 : 0, r1 > 0 ? r1 : 0);
  // The apoapsis (nu = pi) lies inside the stretch when an odd multiple of pi falls between its ends.
  if (closed) {
    const k = Math.ceil((nuStart - Math.PI) / TWO_PI);
    if (Math.PI + k * TWO_PI <= nuEnd) r = Math.max(r, apo);
  }
  return r;
}

function stretchOf(defs: DefLibrary, s: SimSnapshot, v: VesselSnapshot): Stretch | null {
  // The craft the viewer sits in: the snapshot's own prediction (its first patch is the one it is on now).
  if (v.id === s.activeVesselId) {
    const p: Patch | undefined = s.patches.current[0];
    if (p && p.bodyId === v.bodyId) {
      if (!(p.conic.p > 0)) return null;
      const lap = p.endReason === 'closed' || p.endReason === 'maneuver' || p.endReason === 'horizon';
      return { rMax: arcReach(p.conic, p.nuStart, p.nuEnd, lap && p.conic.period !== null), normal: p.conic.W, open: p.conic.period === null && p.endReason === 'horizon' };
    }
  }
  // A vessel that is only followed: its osculating conic, the whole orbit when closed, else out to its sphere's edge.
  const mu = defs.bodies[v.bodyId]?.mu;
  if (!(mu && mu > 0) || !(v3.len(v3.cross(v.r, v.v)) > 0)) return null;
  const c = conicFromState(mu, v.r, v.v, s.ut);
  const soi = s.bodies.find((b) => b.id === v.bodyId)?.soiRadius || Infinity;
  if (c.period !== null) return { rMax: Math.min(c.a * (1 + c.e), soi), normal: c.W };
  return { rMax: soi < Infinity ? Math.max(v3.len(v.r), soi) : OPEN_SHOWN * v3.len(v.r), normal: c.W };
}

/** The map's framing of the vessel the view follows; null when no vessel is in view (the menu, a spectator). */
export function mapFraming(defs: DefLibrary, s: SimSnapshot, fovY = 50 * DEG): MapFraming | null {
  const v = followedVesselOf(s);
  if (!v) return null;
  const R = defs.bodies[v.bodyId]?.radius ?? 0;
  const rLen = v3.len(v.r);
  const up = rLen > 0 ? v3.scale(v.r, 1 / rLen) : v3.unitZ();
  const stretch = stretchOf(defs, s, v);
  const reach = Math.max(MIN_REACH_RADII * R, rLen, stretch && Number.isFinite(stretch.rMax) ? stretch.rMax : 0);
  // A sphere of the reach's radius fits the picture's height at FRAME_FACTOR reaches with a 50 degree lens; a
  // narrower or wider lens scales the distance with it.
  const lensScale = Math.sin(25 * DEG) / Math.sin(Math.min(Math.max(fovY / 2, 5 * DEG), 80 * DEG));
  const distance = FRAME_FACTOR * lensScale * (stretch?.open ? Math.min(reach, Math.max(MIN_REACH_RADII * R, OPEN_SHOWN * rLen)) : reach) - R;
  // A fall from far away (the way home from the Moon, suborbital to the ground) is framed like an orbit: seen from
  // straight above the craft it would point at the eye. Near the body (an ascent, an entry) the place matters.
  const far = reach > MIN_REACH_RADII * R * (1 + 1e-9);
  const inOrbit = v.situation === 'orbiting' || v.situation === 'escaping' || (v.situation === 'suborbital' && far);
  if (!inOrbit || !stretch?.normal) return { bodyId: v.bodyId, vesselId: v.id, reach, distance, dir: up, view: 'above' };
  // Above the plane on the craft's side. Of the two sides of the plane, the one that puts the craft higher in the
  // picture (the rig's screen-up is ROOT +Z; the craft's offset on screen from the body's centre is
  // sin(e) up - cos(e) n for the eye on the side n, and its upward share is that vector's z).
  const n = v3.normalize(stretch.normal);
  const ce = Math.cos(ORBIT_VIEW_ELEVATION);
  const se = Math.sin(ORBIT_VIEW_ELEVATION);
  const side = se * up.z - ce * n.z >= se * up.z + ce * n.z ? 1 : -1;
  const dir = v3.normalize(v3.add(v3.scale(up, ce), v3.scale(n, side * se)));
  return { bodyId: v.bodyId, vesselId: v.id, reach, distance, dir, view: 'orbit' };
}
