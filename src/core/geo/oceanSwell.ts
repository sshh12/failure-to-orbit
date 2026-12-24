import type { Vec3 } from '../math/vec3';
import { DEG, TWO_PI } from '../math/scalar';
import { latLonToDir } from './cubeSphere';

/**
 * Deterministic long-wave ocean swell shared by physics (buoyancy, splashdown) and the ocean renderer.
 * The renderer adds FFT wind waves on top for looks; these components are the part of the sea surface
 * that a floating capsule actually rides, so both sides MUST evaluate this exact function.
 *
 * Each component is a plane wave in body-fixed 3-D space intersected with the sphere:
 *   eta_i(p, t) = A_i * w_i * cos(k_i * dot(d_i, p) - omega_i * t + phi_i)
 * with p the body-fixed position on the reference sphere (metres), d_i a unit body-fixed direction,
 * k_i = 2 pi / lambda_i, deep-water dispersion omega_i = sqrt(g k_i), and
 *   w_i = smoothstep(0.15, 0.5, |d_i x n|)
 * fading the component out where its wave vector is nearly parallel to the local vertical n (there the
 * surface wavelength stretches to infinity). Components are data: BodyDef.ocean.swell.
 */
export interface SwellComponent {
  /** Unit propagation direction in the body-fixed frame. */
  dir: [number, number, number];
  /** Wavelength, m. */
  wavelength: number;
  /** Amplitude, m. */
  amplitude: number;
  /** Phase at t = 0, rad. */
  phase: number;
}

const smooth = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Sea-surface elevation above the body's sea level, metres.
 * @param swell components from the body definition
 * @param gravity surface gravity, m/s^2
 * @param radius sea-level radius of the body, m
 * @param n unit body-fixed direction of the query point
 * @param t simulation time `ut`, s
 */
export function oceanSwellHeight(swell: readonly SwellComponent[], gravity: number, radius: number, n: Vec3, t: number): number {
  let eta = 0;
  for (const c of swell) {
    const dn = c.dir[0] * n.x + c.dir[1] * n.y + c.dir[2] * n.z;
    const sinAng = Math.sqrt(Math.max(0, 1 - dn * dn));
    const w = smooth(0.15, 0.5, sinAng);
    if (w === 0) continue;
    const k = TWO_PI / c.wavelength;
    const omega = Math.sqrt(gravity * k);
    eta += c.amplitude * w * Math.cos(k * radius * dn - omega * t + c.phase);
  }
  return eta;
}

/** Calm water behind a pier, ready for use: the swell times `factor` within `inner` metres of `dir`, untouched beyond `outer`. */
export interface Calm {
  /** Unit, body-fixed. */
  dir: Vec3;
  inner: number;
  outer: number;
  factor: number;
}

/** The calms of the places of one body (`LaunchSiteDef.calms`). */
export function calmsOf(places: readonly { calms?: readonly { latDeg: number; lonDeg: number; inner: number; outer: number; factor: number }[] }[]): Calm[] {
  return places.flatMap((p) => (p.calms ?? []).map((c) => ({ dir: latLonToDir(c.latDeg * DEG, c.lonDeg * DEG), inner: c.inner, outer: c.outer, factor: c.factor })));
}

/** The sea under a direction: its height above sea level, how it leans there and how fast it rises. */
export interface SeaSample {
  height: number;
  /** Metres up per metre along the surface, as a body-fixed vector square to the direction. */
  slope: Vec3;
  /** m/s. */
  rise: number;
}

export const newSeaSample = (): SeaSample => ({ height: 0, slope: { x: 0, y: 0, z: 0 }, rise: 0 });

/** What is left of the swell at a direction, 0..1. Two sheltered places that overlap shelter each other. */
export function calmFactor(calms: readonly Calm[], radius: number, n: Vec3): number {
  let s = 1;
  for (const c of calms) s *= c.factor + (1 - c.factor) * smooth(c.inner, c.outer, radius * Math.hypot(n.x - c.dir.x, n.y - c.dir.y, n.z - c.dir.z));
  return s;
}

/** THE SEA as ships ride it and as it is drawn: the swell, less what the shore keeps off. Arguments as `oceanSwellHeight`. */
export function seaHeight(swell: readonly SwellComponent[], calms: readonly Calm[], gravity: number, radius: number, n: Vec3, t: number): number {
  const eta = oceanSwellHeight(swell, gravity, radius, n, t);
  return calms.length === 0 ? eta : eta * calmFactor(calms, radius, n);
}

/** `seaHeight` with its lean and its rate, from the same waves. */
export function seaSample(swell: readonly SwellComponent[], calms: readonly Calm[], gravity: number, radius: number, n: Vec3, t: number, out: SeaSample): SeaSample {
  let eta = 0;
  let rise = 0;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const c of swell) {
    const dn = c.dir[0] * n.x + c.dir[1] * n.y + c.dir[2] * n.z;
    const a = c.amplitude * smooth(0.15, 0.5, Math.sqrt(Math.max(0, 1 - dn * dn)));
    if (a === 0) continue;
    const k = TWO_PI / c.wavelength;
    const omega = Math.sqrt(gravity * k);
    const psi = k * radius * dn - omega * t + c.phase;
    const s = a * Math.sin(psi);
    eta += a * Math.cos(psi);
    rise += omega * s;
    // (How the wave's own weight changes over the planet is a millionth of this.)
    sx -= k * s * (c.dir[0] - dn * n.x);
    sy -= k * s * (c.dir[1] - dn * n.y);
    sz -= k * s * (c.dir[2] - dn * n.z);
  }
  if (calms.length > 0) {
    const f = calmFactor(calms, radius, n);
    sx *= f;
    sy *= f;
    sz *= f;
    for (const c of calms) {
      const away = Math.hypot(n.x - c.dir.x, n.y - c.dir.y, n.z - c.dir.z);
      const x = (radius * away - c.inner) / (c.outer - c.inner);
      if (!(x > 0 && x < 1)) continue;
      const own = c.factor + (1 - c.factor) * x * x * (3 - 2 * x);
      const k = (eta * (f / own) * (1 - c.factor) * 6 * x * (1 - x)) / ((c.outer - c.inner) * away);
      const cn = c.dir.x * n.x + c.dir.y * n.y + c.dir.z * n.z;
      sx -= k * (c.dir.x - cn * n.x);
      sy -= k * (c.dir.y - cn * n.y);
      sz -= k * (c.dir.z - cn * n.z);
    }
    eta *= f;
    rise *= f;
  }
  out.height = eta;
  out.rise = rise;
  out.slope.x = sx;
  out.slope.y = sy;
  out.slope.z = sz;
  return out;
}
