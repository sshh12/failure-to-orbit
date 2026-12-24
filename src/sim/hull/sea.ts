/**
 * THE SWELL AT ONE SHIP: the body's wave components (`src/core/geo/oceanSwell.ts`, the same the picture draws) as a hull reads
 * them: over the few hundred metres of a ship each is a plane wave with a phase under its centre of mass and a wave vector
 * along the vessel's axes.
 */
import type { SwellComponent } from '@/core/geo/oceanSwell';
import type { Quat } from '@/core/math/quat';
import { smoothstep, TWO_PI } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';

/** eta(l) = sum of a cos(phase + k . l), l from the centre of mass in the vessel's axes. */
export interface Sea {
  readonly count: number;
  /** Wave vector along the vessel's axes, rad/m. */
  readonly kx: Float64Array;
  readonly ky: Float64Array;
  readonly kz: Float64Array;
  /** Wave number (it says how far down the wave is felt), frequency rad/s, amplitude m, phase rad. */
  readonly k: Float64Array;
  readonly w: Float64Array;
  readonly a: Float64Array;
  readonly phase: Float64Array;
}

export function newSea(count: number): Sea {
  const f = (): Float64Array => new Float64Array(count);
  return { count, kx: f(), ky: f(), kz: f(), k: f(), w: f(), a: f(), phase: f() };
}

/**
 * The swell under the unit direction `n` (body-fixed) at `ut`. `q` turns the vessel's axes into the body-fixed ones. `calm`: the
 * share of the swell that comes in there (a sheltered berth). `radius`: of the sea level.
 */
export function aimSea(sea: Sea, swell: readonly SwellComponent[], gravity: number, radius: number, n: Vec3, q: Quat, ut: number, calm: number): Sea {
  // The vessel's axes as the body-fixed frame sees them.
  const { x, y, z, w: s } = q;
  const ax = 1 - 2 * (y * y + z * z);
  const ay = 2 * (x * y + s * z);
  const az = 2 * (x * z - s * y);
  const bx = 2 * (x * y - s * z);
  const by = 1 - 2 * (x * x + z * z);
  const bz = 2 * (y * z + s * x);
  const cx = 2 * (x * z + s * y);
  const cy = 2 * (y * z - s * x);
  const cz = 1 - 2 * (x * x + y * y);
  for (let i = 0; i < sea.count; i++) {
    const c = swell[i]!;
    const dn = c.dir[0] * n.x + c.dir[1] * n.y + c.dir[2] * n.z;
    const k = TWO_PI / c.wavelength;
    const w = Math.sqrt(gravity * k);
    const kx = k * (c.dir[0] - dn * n.x);
    const ky = k * (c.dir[1] - dn * n.y);
    const kz = k * (c.dir[2] - dn * n.z);
    sea.kx[i] = ax * kx + ay * ky + az * kz;
    sea.ky[i] = bx * kx + by * ky + bz * kz;
    sea.kz[i] = cx * kx + cy * ky + cz * kz;
    sea.k[i] = k;
    sea.w[i] = w;
    sea.a[i] = calm * c.amplitude * smoothstep(0.15, 0.5, Math.sqrt(Math.max(0, 1 - dn * dn)));
    sea.phase[i] = k * radius * dn - w * ut + c.phase;
  }
  return sea;
}
