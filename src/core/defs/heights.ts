/**
 * How high an orbit is said to be. On a flattened body the height over the ground below changes all the way round, so the lowest point
 * of an orbit is told as the lowest that the altimeter reads anywhere along it, and the highest counts from the same level. A craft is
 * never lower than its orbit says: on a round of the poles that level is the bulge of the equator, on a dive at a pole the surface there.
 *
 * (The autopilot's goals still count from `BodyDef.radius`: src/pilot/generic. On a round body the two are one.)
 */
import type { BodyDef } from '../contracts/defs';
import type { ConicElements } from '../math/conic';
import { TWO_PI } from '../math/scalar';
import { v3, type Vec3 } from '../math/vec3';

/** Looks round the orbit for its lowest place, and steps to close in on it. */
const LOOKS = 24;
const CLOSER = 20;

/** Where along the orbit `of` is least, as a true anomaly. */
function least(of: (nu: number) => number): number {
  let [at, low] = [0, of(0)];
  for (let i = 1; i < LOOKS; i++) {
    const nu = (i / LOOKS) * TWO_PI;
    const x = of(nu);
    if (x < low) [at, low] = [nu, x];
  }
  let [a, b] = [at - TWO_PI / LOOKS, at + TWO_PI / LOOKS];
  for (let i = 0; i < CLOSER; i++) {
    const third = (b - a) / 3;
    if (of(a + third) < of(b - third)) b -= third;
    else a += third;
  }
  return (a + b) / 2;
}

/** The level that the heights of both apsides of the orbit `c` count from, above `BodyDef.radius`; `pole`: the axis the body spins about. */
export function apsisDatum(def: BodyDef, c: ConicElements, pole: Vec3): number {
  const sea = def.ocean ? def.ocean.seaLevel : 0;
  if (!def.shape) return sea;
  const { equatorialRadius, polarRadius } = def.shape;
  const [p, q] = [v3.dot(pole, c.P), v3.dot(pole, c.Q)];
  const surface = (nu: number): number => {
    const up = p * Math.cos(nu) + q * Math.sin(nu);
    return 1 / Math.sqrt((1 - up * up) / equatorialRadius ** 2 + (up * up) / polarRadius ** 2);
  };
  const widening = (nu: number): number => 1 + c.e * Math.cos(nu);
  const over = (nu: number): number => (widening(nu) > 1e-6 ? c.p / widening(nu) - surface(nu) : Infinity);
  let lowest = least(over);
  // (A path that dives under the ground: where it is deepest for its size. Of a fall nearly straight down that is at its lowest point.)
  if (over(lowest) < 0) lowest = least((nu) => -widening(nu) * surface(nu));
  return c.p / (1 + c.e) - over(lowest) + sea - def.radius;
}
