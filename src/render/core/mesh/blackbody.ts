import type { Vec3Tuple } from '@/core/math';

/** CIE 1931 colour matching functions, Wyman-Sloan-Shirley multi-lobe fit (wavelength in nm). */
function cieXyz(l: number): [number, number, number] {
  const g = (x: number, mu: number, s1: number, s2: number): number => {
    const t = (x - mu) / (x < mu ? s1 : s2);
    return Math.exp(-0.5 * t * t);
  };
  return [
    1.056 * g(l, 599.8, 37.9, 31.0) + 0.362 * g(l, 442.0, 16.0, 26.7) - 0.065 * g(l, 501.1, 20.4, 26.2),
    0.821 * g(l, 568.8, 46.9, 40.5) + 0.286 * g(l, 530.9, 16.3, 31.1),
    1.217 * g(l, 437.0, 11.8, 36.0) + 0.681 * g(l, 459.0, 26.0, 13.8),
  ];
}

/** Black-body luminance (cd/m^2) and linear-sRGB colour normalised to luminance 1 at temperature T (K). */
export function blackbodyRadiance(T: number): { luminance: number; color: Vec3Tuple } {
  const h = 6.62607015e-34;
  const c = 2.99792458e8;
  const k = 1.380649e-23;
  let X = 0;
  let Y = 0;
  let Z = 0;
  for (let nm = 380; nm <= 780; nm += 5) {
    const l = nm * 1e-9;
    const B = (2 * h * c * c) / l ** 5 / Math.expm1((h * c) / (l * k * T));
    const [x, y, z] = cieXyz(nm);
    X += B * x;
    Y += B * y;
    Z += B * z;
  }
  const d = 5e-9 * 683;
  X *= d;
  Y *= d;
  Z *= d;
  const r = Math.max(0, 3.2406 * X - 1.5372 * Y - 0.4986 * Z);
  const g = Math.max(0, -0.9689 * X + 1.8758 * Y + 0.0415 * Z);
  const b = Math.max(0, 0.0557 * X - 0.204 * Y + 1.057 * Z);
  const lum = Math.max(0.2126 * r + 0.7152 * g + 0.0722 * b, 1e-30);
  return { luminance: Y, color: [r / lum, g / lum, b / lum] };
}
