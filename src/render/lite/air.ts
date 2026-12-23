/**
 * A body's air as two small tables worked out on the CPU (no download, no compute pipeline): transmittance by
 * height and direction, and the light scattered more than once by the Sun's height (Hillaire 2020, isotropic).
 * The same class answers the few numbers the CPU needs: sunlight at the eye, the sky's light on a surface.
 */
import type { AtmosphereRenderDef } from '@/core/contracts/defs';

export const AIR_WIDTH = 128;
export const AIR_HEIGHT = 32;
/** Colour of light that has been scattered several times, relative to the green the table is made for. */
export const MULTI_TINT = [0.55, 0.75, 1] as const;
/** Scale height of the multiply scattered light, m. */
const MULTI_HEIGHT = 12000;

type Rgb = [number, number, number];

const floatBox = new Float32Array(1);
const bitBox = new Uint32Array(floatBox.buffer);
/** IEEE half float of a number (small numbers go to 0, large ones to the largest half). */
export function toHalf(v: number): number {
  floatBox[0] = v;
  const x = bitBox[0]!;
  const e = ((x >>> 23) & 255) - 112;
  if (e <= 0) return 0;
  if (e >= 31) return ((x >>> 16) & 0x8000) | 0x7bff;
  return ((x >>> 16) & 0x8000) | (e << 10) | ((x & 0x7fffff) >> 13);
}

export class Air {
  /** rgb = transmittance to space; the last row's alpha = the multiply scattered light by the Sun's height. */
  readonly table = new Float32Array(AIR_WIDTH * AIR_HEIGHT * 4);

  constructor(
    readonly def: AtmosphereRenderDef,
    readonly radius: number,
  ) {
    const R = radius;
    const top = def.topAltitude;
    const mie = def.mieScattering + def.mieAbsorption;
    const steps = 32;
    for (let j = 0; j < AIR_HEIGHT; j++) {
      const v = j / (AIR_HEIGHT - 1);
      const h = Math.max(v * v * top, 1);
      const r = R + h;
      for (let i = 0; i < AIR_WIDTH; i++) {
        const mu = Math.min(1, Math.max(-1, Math.tan(((2 * i) / (AIR_WIDTH - 1) - 0.74) * 1.1) / 5.3496));
        const b = r * mu;
        // The ground is in the way: no light.
        if (mu < 0 && b * b - h * (r + R) > 0) continue;
        const length = -b + Math.sqrt(Math.max(b * b - (h - top) * (r + R + top), 0));
        let ray = 0;
        let dust = 0;
        let ozone = 0;
        let last = 0;
        for (let s = 1; s <= steps; s++) {
          const x = length * (s / steps) ** 2;
          const m = (x + last) / 2;
          const w = x - last;
          last = x;
          const hh = Math.max(Math.sqrt(r * r + m * m + 2 * b * m) - R, 0);
          ray += Math.exp(-hh / def.rayleighScaleHeight) * w;
          dust += Math.exp(-hh / def.mieScaleHeight) * w;
          ozone += Math.max(1 - Math.abs(hh - def.absorberCenterAltitude) / Math.max(def.absorberHalfWidth, 1), 0) * w;
        }
        const k = (j * AIR_WIDTH + i) * 4;
        for (let n = 0; n < 3; n++) this.table[k + n] = Math.exp(-(def.rayleighScattering[n]! * ray + mie * dust + def.absorberAbsorption[n]! * ozone));
      }
    }
    const psi = new Float32Array(33);
    const A = 8;
    const B = 4;
    for (let s = 0; s <= 32; s++) {
      let light = 0;
      let share = 0;
      for (let a = 0; a < A; a++) {
        for (let e = 0; e < B; e++) {
          const x = this.march(500, ((a + 0.5) / A) * 2 - 1, (s / 32) * 2 - 1, ((e + 0.5) / B) * Math.PI, true);
          light += x.light[1] / (A * B);
          share += x.share / (A * B);
        }
      }
      psi[s] = light / Math.max(1 - share, 0.05);
    }
    for (let i = 0; i < AIR_WIDTH; i++) {
      const x = (i / (AIR_WIDTH - 1)) * 32;
      const a = Math.min(Math.floor(x), 31);
      this.table[((AIR_HEIGHT - 1) * AIR_WIDTH + i) * 4 + 3] = psi[a]! + (psi[a + 1]! - psi[a]!) * (x - a);
    }
  }

  /** The table as half floats, for an rgba16float texture. */
  halves(): Uint16Array<ArrayBuffer> {
    const out = new Uint16Array(this.table.length);
    for (let i = 0; i < out.length; i++) out[i] = toHalf(this.table[i]!);
    return out;
  }

  /** Transmittance from height `h` to space along a direction with cosine `mu` to the vertical. */
  transmittance(h: number, mu: number): Rgb {
    const x = Math.min(1, Math.max(0, 0.5 * (Math.atan(Math.max(mu, -0.1975) * 5.3496) / 1.1 + 0.74))) * (AIR_WIDTH - 1);
    const y = Math.sqrt(Math.min(1, Math.max(0, h / this.def.topAltitude))) * (AIR_HEIGHT - 1);
    const i = Math.min(Math.floor(x), AIR_WIDTH - 2);
    const j = Math.min(Math.floor(y), AIR_HEIGHT - 2);
    const a = x - i;
    const b = y - j;
    const t = this.table;
    const at = (n: number): number => {
      const k = (j * AIR_WIDTH + i) * 4 + n;
      const below = k + AIR_WIDTH * 4;
      return (t[k]! * (1 - a) + t[k + 4]! * a) * (1 - b) + (t[below]! * (1 - a) + t[below + 4]! * a) * b;
    };
    return [at(0), at(1), at(2)];
  }

  /** Share of sunlight that reaches a point at height `h`, from under the air or from space through its rim. */
  sunlight(h: number, mu: number): Rgb {
    const top = this.def.topAltitude;
    if (h < top) return this.transmittance(Math.max(h, 0), mu);
    if (mu >= 0) return [1, 1, 1];
    const closest = (this.radius + h) * Math.sqrt(1 - mu * mu) - this.radius;
    if (closest < 0) return [0, 0, 0];
    if (closest > top) return [1, 1, 1];
    const t = this.transmittance(closest, 0);
    return [t[0] * t[0], t[1] * t[1], t[2] * t[2]];
  }

  private multi(ms: number): number {
    const x = Math.round((Math.min(1, Math.max(-1, ms)) * 0.5 + 0.5) * (AIR_WIDTH - 1));
    return this.table[((AIR_HEIGHT - 1) * AIR_WIDTH + x) * 4 + 3]!;
  }

  /** Light scattered along a ray for unit sunlight; `iso`: isotropic, with the share of such light it gives back. */
  private march(h: number, mu: number, ms: number, phi: number, iso: boolean): { light: Rgb; share: number } {
    const d = this.def;
    const R = this.radius;
    const top = d.topAltitude;
    const r = R + Math.max(h, 1);
    const b = r * mu;
    const ground = b * b - h * (r + R);
    const hit = mu < 0 && ground > 0;
    const length = hit ? -b - Math.sqrt(ground) : -b + Math.sqrt(Math.max(b * b - (h - top) * (r + R + top), 0));
    const m = Math.sqrt(Math.max(1 - mu * mu, 0)) * Math.cos(phi) * Math.sqrt(Math.max(1 - ms * ms, 0)) + mu * ms;
    const g = d.miePhaseG;
    const even = 1 / (4 * Math.PI);
    const phaseRay = iso ? even : 0.0596831 * (1 + m * m);
    const phaseDust = iso ? even : (even * (1 - g * g)) / (1 + g * g - 2 * g * m) ** 1.5;
    const T: Rgb = [1, 1, 1];
    const light: Rgb = [0, 0, 0];
    let share = 0;
    let last = 0;
    const steps = 14;
    for (let s = 1; s <= steps; s++) {
      const x = length * (s / steps) ** 2;
      const at = (x + last) / 2;
      const w = x - last;
      last = x;
      const rr = Math.sqrt(r * r + at * at + 2 * b * at);
      const hh = Math.max(rr - R, 0);
      const cs = (r * ms + at * m) / rr;
      const ray = Math.exp(-hh / d.rayleighScaleHeight);
      const dust = Math.exp(-hh / d.mieScaleHeight);
      const ozone = Math.max(1 - Math.abs(hh - d.absorberCenterAltitude) / Math.max(d.absorberHalfWidth, 1), 0);
      const sun = this.transmittance(hh, cs);
      const more = iso ? 0 : this.multi(cs) * Math.exp(-hh / MULTI_HEIGHT);
      for (let n = 0; n < 3; n++) {
        const sr = d.rayleighScattering[n]! * ray;
        const sm = d.mieScattering * dust;
        const e = sr + (d.mieScattering + d.mieAbsorption) * dust + d.absorberAbsorption[n]! * ozone;
        const k = (1 - Math.exp(-e * w)) / Math.max(e, 1e-12);
        light[n]! += T[n]! * ((sr * phaseRay + sm * phaseDust) * sun[n]! + (sr + sm) * more * MULTI_TINT[n]!) * k;
        if (n === 1) share += T[1]! * (sr + sm) * k;
        T[n]! *= Math.exp(-e * w);
      }
    }
    if (hit && iso) {
      const cosine = Math.max((r * ms + length * m) / R, 0);
      light[1] += T[1]! * d.groundAlbedo * cosine * (1 / Math.PI) * this.transmittance(0, cosine)[1];
    }
    return { light, share };
  }

  /** Mean sky light seen from a level surface and near the horizon, for unit sunlight. */
  ambient(h: number, ms: number): { up: Rgb; horizon: Rgb } {
    const up: Rgb = [0, 0, 0];
    const horizon: Rgb = [0, 0, 0];
    if (h > this.def.topAltitude) return { up, horizon };
    for (let a = 0; a < 5; a++) {
      for (let e = 0; e < 5; e++) {
        const x = this.march(h, Math.sqrt((a + 0.5) / 5), ms, ((e + 0.5) / 5) * Math.PI, false).light;
        for (let n = 0; n < 3; n++) {
          up[n]! += x[n]! / 25;
          if (a < 2) horizon[n]! += x[n]! / 10;
        }
      }
    }
    return { up, horizon };
  }
}

export const NOISE_SIZE = 128;

/** A tileable noise with its mip levels, every value as frequent as any other (so that a threshold is a share). */
export function noiseLevels(n = NOISE_SIZE): Uint8Array<ArrayBuffer>[] {
  let seed = 7;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) / 16777216;
  };
  const field = new Float32Array(n * n);
  for (let cells = 8, amplitude = 1; cells <= 64; cells *= 2, amplitude *= 0.55) {
    const grid = Float32Array.from({ length: cells * cells }, next);
    const span = n / cells;
    const at = (x: number, y: number): number => grid[(y % cells) * cells + (x % cells)]!;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = Math.floor(x / span);
        const j = Math.floor(y / span);
        const u = x / span - i;
        const v = y / span - j;
        const a = u * u * (3 - 2 * u);
        const b = v * v * (3 - 2 * v);
        field[y * n + x]! += amplitude * ((at(i, j) * (1 - a) + at(i + 1, j) * a) * (1 - b) + (at(i, j + 1) * (1 - a) + at(i + 1, j + 1) * a) * b);
      }
    }
  }
  const order = Uint32Array.from(field.keys()).sort((a, b) => field[a]! - field[b]!);
  let level = new Uint8Array(n * n);
  order.forEach((k, i) => (level[k] = Math.round((i / (order.length - 1)) * 255)));
  const out = [level];
  for (let w = n / 2; w >= 1; w /= 2) {
    const down = new Uint8Array(w * w);
    const wide = w * 2;
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const k = y * 2 * wide + x * 2;
        down[y * w + x] = (level[k]! + level[k + 1]! + level[k + wide]! + level[k + wide + 1]! + 2) >> 2;
      }
    }
    out.push(down);
    level = down;
  }
  return out;
}
