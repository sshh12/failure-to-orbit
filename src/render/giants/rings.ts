/**
 * The ring strip as the rings' shader samples it (planet-render round 2, item 2): a mip chain along the radius,
 * built once at load from the strip's 8-bit row, so that a pixel samples the strip over its own radial footprint
 * (no shimmer, no stair-stepped gap edges). Level 0 is the strip; each level averages two texels of the one above,
 * PREMULTIPLIED: alpha = the normal opacity 1 - exp(-tau) (its average is one minus the mean transmittance: a wide
 * sample of a gappy ring passes the light its gaps pass), rgb = the linear colour (the ring's I/F where it is
 * opaque) times the opacity (the colour of what is there, weighted by how much is there). Pure, unit-tested.
 */

import type { RingRenderDef } from '@/core/contracts/defs';

/** The linear value of an 8-bit sRGB-encoded component. */
const srgbToLinear = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** Levels of a strip `width` texels long (down to one texel; the width must be a power of two). */
export function ringMipCount(width: number): number {
  if (!(width > 0) || (width & (width - 1)) !== 0) throw new Error(`a ring strip must be a power of two wide (it is ${width})`);
  return Math.log2(width) + 1;
}

/**
 * The strip's premultiplied mip chain: level k has width / 2^k texels of (r a, g a, b a, a), linear. `colour` (linear
 * RGB per texel, the ring's I/F where it is opaque: `ringColours`) replaces the strip's own colour when given.
 */
export function ringMips(rgba: ArrayLike<number>, width: number, colour?: Float32Array): Float32Array[] {
  const levels = ringMipCount(width);
  if (rgba.length < width * 4) throw new Error(`the ring strip holds ${rgba.length / 4} texels, ${width} expected`);
  const out: Float32Array[] = [];
  const first = new Float32Array(width * 4);
  for (let i = 0; i < width; i++) {
    const a = rgba[i * 4 + 3]! / 255;
    for (let c = 0; c < 3; c++) first[i * 4 + c] = (colour ? colour[i * 3 + c]! : srgbToLinear(rgba[i * 4 + c]!)) * a;
    first[i * 4 + 3] = a;
  }
  out.push(first);
  for (let k = 1; k < levels; k++) {
    const up = out[k - 1]!;
    const n = up.length / 8;
    const level = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) level[i * 4 + c] = 0.5 * (up[i * 8 + c]! + up[i * 8 + 4 + c]!);
    out.push(level);
  }
  return out;
}

/**
 * THE RINGS' SUNLIT FACE FROM PUBLISHED PHOTOMETRY (planet-render round 3, item 3; review 1's finding 2): the ring's
 * I/F where opaque, per texel, such that the rings' own law (the shader's lit face: single scattering of a layer of
 * the strip's optical depth, two Henyey-Greenstein lobes) gives, averaged over each published region, the published
 * I/F at the published geometry (phase `phaseDeg`, the eye and the Sun at one elevation, each of `elevationsDeg`,
 * the factors of the elevations averaged). Within a region the opaque I/F goes as (tau / mean tau)^`tauExponent`
 * (the denser ring the brighter: the structure of the opaque B ring, which the saturated law alone cannot show), the
 * region's mean kept. A region without its own photometry (`scaleOf`) takes another's times a factor.
 */
/** `RingRenderDef.photometry` and one of its regions. */
export type RingPhotometry = RingRenderDef['photometry'];
export type RingRegion = RingPhotometry['regions'][number];

/** Henyey-Greenstein in the cosine of the scattering angle (the shader's ringHg). */
const hg = (c: number, g: number): number => (1 - g * g) / Math.pow(Math.max(1 + g * g - 2 * g * c, 1e-5), 1.5);

/** The lit face's I/F of a layer of optical depth tau whose I/F where opaque is 1 (the shader's law), the eye and Sun at mu. */
export function litFaceIF(tau: number, mu: number, phaseDeg: number, phase: { backwardG: number; forwardG: number; forwardShare: number }): number {
  const pf = (c: number): number => (1 - phase.forwardShare) * hg(c, phase.backwardG) + phase.forwardShare * hg(c, phase.forwardG);
  // Scattering angle between the sunlight's direction of travel and the way to the eye: 180 deg less the phase.
  const c = -Math.cos((phaseDeg * Math.PI) / 180);
  return (pf(c) / pf(-1)) * (1 - Math.exp(-2 * tau / mu));
}

/**
 * Per texel of a strip `width` long from `innerKm` to `outerKm` with normal opacity `alpha` (0..1, 1 - exp(-tau)
 * before the definition's opticalDepthScale `tauScale`): linear RGB, the ring's I/F where opaque.
 */
export function ringColours(alpha: ArrayLike<number>, width: number, innerKm: number, outerKm: number, tauScale: number, p: RingPhotometry, phase: { backwardG: number; forwardG: number; forwardShare: number }): Float32Array {
  const r = (i: number): number => innerKm + ((i + 0.5) / width) * (outerKm - innerKm);
  const tau = Array.from({ length: width }, (_, i) => -Math.log(Math.max(1 - alpha[i]!, Math.exp(-8))) * tauScale);
  const out = new Float32Array(width * 3);
  const regionOf = (km: number): RingRegion | undefined => p.regions.find((g) => km >= g.fromKm && km < g.toKm);
  const factor = new Map<string, [number, number, number]>();
  const meanTau = new Map<string, number>();
  for (const g of p.regions) {
    const idx = Array.from({ length: width }, (_, i) => i).filter((i) => r(i) >= g.fromKm && r(i) < g.toKm);
    if (idx.length === 0) throw new Error(`ring region ${g.name} (${g.fromKm}-${g.toKm} km) holds no texel of the strip`);
    meanTau.set(g.name, idx.reduce((s, i) => s + tau[i]!, 0) / idx.length);
  }
  const shape = (g: RingRegion, i: number): number => Math.pow(Math.max(tau[i]!, 1e-4) / meanTau.get(g.name)!, p.tauExponent);
  for (const g of p.regions) {
    if (!g.iF) continue;
    const idx = Array.from({ length: width }, (_, i) => i).filter((i) => r(i) >= (g.sampleFromKm ?? g.fromKm) && r(i) < (g.sampleToKm ?? g.toKm));
    if (idx.length === 0) throw new Error(`ring region ${g.name}: its sample holds no texel of the strip`);
    const f: [number, number, number] = [0, 0, 0];
    p.elevationsDeg.forEach((el, e) => {
      const mu = Math.sin((el * Math.PI) / 180);
      const model = idx.reduce((s, i) => s + shape(g, i) * litFaceIF(tau[i]!, mu, p.phaseDeg, phase), 0) / idx.length;
      for (let c = 0; c < 3; c++) f[c]! += g.iF![e]![c]! / model / p.elevationsDeg.length;
    });
    factor.set(g.name, f);
  }
  for (const g of p.regions) {
    if (g.iF) continue;
    const base = factor.get(g.scaleOf?.region ?? '');
    if (!base) throw new Error(`ring region ${g.name}: no photometry and no region to scale`);
    factor.set(g.name, base.map((v) => v * g.scaleOf!.factor) as [number, number, number]);
  }
  for (let i = 0; i < width; i++) {
    const g = regionOf(r(i));
    if (!g) continue;
    const f = factor.get(g.name)!;
    const s = shape(g, i);
    for (let c = 0; c < 3; c++) out[i * 3 + c] = f[c]! * s;
  }
  return out;
}

/** What the rings tell the meter (`addLitHint`): the mean luminance of their visible pixels and their share of the frame. */
export interface RingsHint {
  luminance: number;
  coverage: number;
}

/**
 * THE RINGS' HINT TO THE METER (review 1's finding 5; the core's `addLitHint`): the frame sampled by a
 * grid of `nx` x `ny` view rays; a ray counts where it meets the ring plane between the radii, in front of the eye and
 * not behind the planet (the ellipsoid as the sphere R of its sphere space); there the ring's luminance by the shader's
 * own law (lit face single scattering, unlit face diffuse transmission, the planet's shadow as a hard cylinder), from
 * level 0 of the strip (`premult`: r a, g a, b a, a with a the normal opacity; `phase`, the optical-depth `tauScale`).
 * `sunLux`: the sun's illuminance per channel at the body (lux); vectors in ROOT axes relative to the camera.
 */
export function ringsHint(o: {
  centre: Vec3Like;
  axis: Vec3Like;
  sunDir: Vec3Like;
  right: Vec3Like;
  up: Vec3Like;
  forward: Vec3Like;
  tanX: number;
  tanY: number;
  inner: number;
  outer: number;
  premult: Float32Array;
  tauScale: number;
  phase: { backwardG: number; forwardG: number; forwardShare: number };
  sunLux: [number, number, number];
  /** The spheroid: R / a across the axis, R / c along it, R. */
  sphere: [number, number, number];
  nx?: number;
  ny?: number;
}): RingsHint {
  const nx = o.nx ?? 32;
  const ny = o.ny ?? 18;
  const dot = (a: Vec3Like, b: Vec3Like): number => a.x * b.x + a.y * b.y + a.z * b.z;
  const width = o.premult.length / 4;
  const toS = (v: Vec3Like): Vec3Like => {
    const al = dot(v, o.axis);
    return { x: (v.x - o.axis.x * al) * o.sphere[0] + o.axis.x * al * o.sphere[1], y: (v.y - o.axis.y * al) * o.sphere[0] + o.axis.y * al * o.sphere[1], z: (v.z - o.axis.z * al) * o.sphere[0] + o.axis.z * al * o.sphere[1] };
  };
  const eyeS = toS({ x: -o.centre.x, y: -o.centre.y, z: -o.centre.z });
  const sunS = toS(o.sunDir);
  const sunSn = Math.hypot(sunS.x, sunS.y, sunS.z);
  const R = o.sphere[2];
  const pf = (c: number): number => (1 - o.phase.forwardShare) * hg(c, o.phase.backwardG) + o.phase.forwardShare * hg(c, o.phase.forwardG);
  const pOpp = pf(-1);
  const mu0 = Math.max(Math.abs(dot(o.sunDir, o.axis)), 1e-3);
  const cz = dot(o.centre, o.axis);
  let hits = 0;
  let sum = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const sx = ((i + 0.5) / nx) * 2 - 1;
      const sy = 1 - ((j + 0.5) / ny) * 2;
      const d0 = { x: o.forward.x + o.right.x * sx * o.tanX + o.up.x * sy * o.tanY, y: o.forward.y + o.right.y * sx * o.tanX + o.up.y * sy * o.tanY, z: o.forward.z + o.right.z * sx * o.tanX + o.up.z * sy * o.tanY };
      const dn = Math.hypot(d0.x, d0.y, d0.z);
      const d = { x: d0.x / dn, y: d0.y / dn, z: d0.z / dn };
      const dz = dot(d, o.axis);
      if (Math.abs(dz) < 1e-9) continue;
      const t = cz / dz;
      if (!(t > 0)) continue;
      const rel = { x: d.x * t - o.centre.x, y: d.y * t - o.centre.y, z: d.z * t - o.centre.z };
      const r = Math.hypot(rel.x, rel.y, rel.z);
      if (r < o.inner || r > o.outer) continue;
      // Behind the planet: the ray meets the sphere (sphere space) before the ring.
      const dS = toS(d);
      const a2 = dot(dS, dS);
      const b = dot(eyeS, dS);
      const disc = b * b - a2 * (dot(eyeS, eyeS) - R * R);
      if (disc > 0) {
        const tp = (-b - Math.sqrt(disc)) / a2;
        if (tp > 0 && tp < t) continue;
      }
      const k = Math.min(width - 1, Math.max(0, Math.floor(((r - o.inner) / (o.outer - o.inner)) * width)));
      const al = o.premult[k * 4 + 3]!;
      if (!(al > 0)) continue;
      const tau = -Math.log(Math.max(1 - al, 1e-4)) * o.tauScale;
      const mu = Math.max(Math.abs(dz), 1e-3);
      const v = { x: -d.x, y: -d.y, z: -d.z };
      const k0 = (pf(dot({ x: -o.sunDir.x, y: -o.sunDir.y, z: -o.sunDir.z }, v)) / pOpp) * (2 / Math.PI);
      let law: number;
      if (dot(v, o.axis) * dot(o.sunDir, o.axis) > 0) law = (mu0 / (mu0 + mu)) * (1 - Math.exp(-tau * (1 / mu + 1 / mu0)));
      else {
        const e0 = Math.exp(-tau / mu0);
        const e = Math.exp(-tau / mu);
        law = Math.abs(mu0 - mu) > 1e-4 ? (mu0 * (e0 - e)) / (mu0 - mu) : (tau * e0) / mu0;
      }
      // The planet's shadow: the ring point within the sphere's cylinder behind it from the Sun (sphere space).
      const pS = toS(rel);
      const along = dot(pS, sunS) / sunSn;
      const perp2 = dot(pS, pS) - along * along;
      const lit = along < 0 && perp2 < R * R ? 0 : 1;
      // (What the shader adds over the scene: the layer's own light, its opacity already in its law.)
      const y = LUMA_RING[0] * (o.premult[k * 4]! / al) * o.sunLux[0] + LUMA_RING[1] * (o.premult[k * 4 + 1]! / al) * o.sunLux[1] + LUMA_RING[2] * (o.premult[k * 4 + 2]! / al) * o.sunLux[2];
      sum += y * k0 * Math.max(law, 0) * lit;
      hits++;
    }
  }
  return { luminance: hits ? sum / hits : 0, coverage: hits / (nx * ny) };
}

type Vec3Like = { x: number; y: number; z: number };
const LUMA_RING = [0.2126, 0.7152, 0.0722] as const;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE half of a float (round to nearest even; overflow to infinity, subnormals kept). */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  const e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let half = mant >>> shift;
    const rest = mant & ((1 << shift) - 1);
    const mid = 1 << (shift - 1);
    if (rest > mid || (rest === mid && (half & 1))) half++;
    return sign | half;
  }
  let half = (e << 10) | (mant >>> 13);
  const rest = mant & 0x1fff;
  // (A carry out of the mantissa steps the exponent, and from the largest finite value to infinity.)
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1))) half++;
  return sign | half;
}

/** A level as rgba16float texels. */
export function halfTexels(level: Float32Array): Uint16Array<ArrayBuffer> {
  const out = new Uint16Array(level.length);
  for (let i = 0; i < level.length; i++) out[i] = toHalf(level[i]!);
  return out;
}
