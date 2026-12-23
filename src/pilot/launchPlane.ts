/**
 * The plane of the orbit a climb ends in: how it is stated, when a launch site crosses it, and where to point on the way up
 * so that the ship ends in it. A plane is its unit normal, the direction of the orbit's angular momentum, in the axes the
 * ship's position is given in: `ConicElements.W` of a vessel's or a moon's orbit is one.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { horizon } from './generic/common';

/** The plane of an orbit with this inclination and longitude of the ascending node (as `ConicElements` states them), rad. */
export const planeOf = (inclination: number, node: number): Vec3 => ({ x: Math.sin(inclination) * Math.sin(node), y: -Math.sin(inclination) * Math.cos(node), z: Math.cos(inclination) });

/**
 * The plane of this inclination, rad, that passes over the position `r` now, flown northward or southward. An inclination
 * under the latitude passes over no such place: the plane nearest to it is that of a launch due east (or west).
 */
export function planeOver(r: Vec3, pole: Vec3, inclination: number, northward = true): Vec3 {
  const { east, north, up } = horizon(r, pole);
  const across = v3.len(v3.cross(pole, up));
  const sin = Math.max(-1, Math.min(1, Math.cos(inclination) / Math.max(1e-9, across)));
  const cos = Math.sqrt(1 - sin * sin) * (northward ? 1 : -1);
  return v3.normalize(v3.cross(up, v3.add(v3.scale(east, sin), v3.scale(north, cos))));
}

/** The angle of a place over the plane, rad: 0 in it, positive on the side of the normal. */
export const besidePlane = (r: Vec3, normal: Vec3): number => Math.asin(Math.max(-1, Math.min(1, v3.dot(v3.normalize(r), normal))));

/** What it takes to end a climb in the plane `normal` at the speed `speed` along the horizon, beyond going on straight ahead, m/s. */
export function turnDeltaV(normal: Vec3, r: Vec3, v: Vec3, speed: number): number {
  const now = v3.len(v3.reject(v, v3.normalize(r)));
  const turn = v3.angle(v3.cross(r, v), normal);
  return Math.sqrt(Math.max(0, speed * speed + now * now - 2 * speed * now * Math.cos(turn))) - Math.abs(speed - now);
}

export interface LaunchWindow {
  /** Seconds until the site crosses the plane, or comes nearest to it where it never crosses. */
  wait: number;
  /** The angle between the site and the plane then, rad: 0 at a crossing. */
  offset: number;
  /** The orbit passes over the site northward there. */
  northward: boolean;
  /** Way of the launch over the ground, rad clockwise from north, into an orbit of the speed `speed`. */
  azimuth: number;
}

/**
 * The next time from `after` seconds on at which a site that turns with its body (`rate`, rad/s about `pole`) crosses the
 * plane `normal`; it does so twice a turn, unless the plane is tilted less than the site lies from the equator.
 */
export function launchWindow(site: { r: Vec3; pole: Vec3; rate: number; normal: Vec3; speed: number; after?: number }): LaunchWindow {
  const { r, pole, rate, normal, speed } = site;
  const after = site.after ?? 0;
  const up = v3.normalize(r);
  const high = v3.scale(pole, v3.dot(up, pole));
  const flat = v3.sub(up, high);
  // The sine of the site's angle over the plane, as it turns by `a`: level + reach cos(a - top).
  const level = v3.dot(high, normal);
  const [cos, sin] = [v3.dot(flat, normal), v3.dot(v3.cross(pole, flat), normal)];
  const reach = Math.hypot(cos, sin);
  const top = Math.atan2(sin, cos);
  const crosses = reach > Math.abs(level);
  const turns = crosses ? [top + Math.acos(-level / reach), top - Math.acos(-level / reach)] : [level > 0 ? top + Math.PI : top];
  const full = 2 * Math.PI;
  const waits = turns.map((a) => {
    if (rate === 0) return Infinity;
    const first = (((a * Math.sign(rate)) % full) + full) % full;
    const wait = first / Math.abs(rate);
    const period = full / Math.abs(rate);
    return wait + Math.max(0, Math.ceil((after - wait) / period)) * period;
  });
  const wait = Math.min(...waits);
  const a = Number.isFinite(wait) ? wait * rate : 0;
  const there = v3.add(high, v3.add(v3.scale(flat, Math.cos(a)), v3.scale(v3.cross(pole, flat), Math.sin(a))));
  const { east, north } = horizon(there, pole);
  const way = v3.normalize(v3.reject(v3.cross(normal, there), there));
  const over = v3.sub(v3.scale(way, speed), v3.scale(east, rate * v3.len(flat) * v3.len(r)));
  const azimuth = Math.atan2(v3.dot(over, east), v3.dot(over, north));
  return { wait, offset: Math.abs(besidePlane(there, normal)), northward: v3.dot(way, north) > 0, azimuth: azimuth < 0 ? azimuth + full : azimuth };
}

/** How hard the speed across the plane is taken out at least, and at most, against the speed along it that is still to be gained. */
const ACROSS = 1;
const MOST_ACROSS = 12;
/**
 * A ship beside the plane flies toward it, this many times as steeply as it is beside it, and less so once under this share of
 * the speed is missing: the way it flies when the engines stop is the way of its orbit.
 */
const TOWARD = 3;
const ALONG_FROM = 0.3;

/**
 * Where the thrust goes along the horizon, for the plane `normal`: ahead in the plane, turned against what the ship drifts
 * across it and toward the plane while it is beside it. `speed`: of the orbit, along the horizon; the less of it is missing, the
 * more of the thrust goes into the turn, so that both end together.
 */
export function headingFor(normal: Vec3, r: Vec3, v: Vec3, speed: number): Vec3 {
  const up = v3.normalize(r);
  const level = v3.normalize(v3.reject(normal, up));
  const along = v3.cross(level, up);
  const flat = v3.reject(v, up);
  const missing = Math.max(0, speed - v3.len(flat));
  const toward = TOWARD * Math.min(1, missing / (ALONG_FROM * speed));
  const beside = besidePlane(r, normal);
  const want = v3.normalize(v3.sub(along, v3.scale(level, Math.tan(Math.max(-0.5, Math.min(0.5, toward * beside))))));
  const now = v3.len(flat) > 1 ? v3.normalize(flat) : want;
  const across = Math.max(ACROSS, Math.min(MOST_ACROSS, v3.len(flat) / Math.max(1, missing)));
  return v3.normalize(v3.reject(v3.add(want, v3.scale(v3.sub(want, now), across)), up));
}
