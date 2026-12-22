/**
 * THE DECK's HINT TO THE METER (the lead's ruling of 2026-12-15; written by the core's builder of round
 * picture-stability 9 by the lead's leave). A giant's whole lit disc is cloud top, a world whose every pixel is its
 * brightest ground: it tells the meter its sunlit surface as the rings do (`addLitHint`), so that rule 10 of the meter
 * seats it - its incident reading, a white card at 0.59 pre-exposed - and not the general
 * incident bound at the camera. The deck is opaque geometry the meter's histogram already holds: the hint is told as such
 * (`geometry`) and adds no pixel. What it tells is THE LIT DISC: its share of the frame and the mean luminance of its lit
 * pixels, of a Lambert sphere of the equatorial radius whose geometric albedo is the body's `meanColor` (the deck's mean
 * visible colour) - its normal albedo 1.5 times that - lit by the sun's light at the body.
 */

type Vec3Like = { x: number; y: number; z: number };
const LUMA = [0.2126, 0.7152, 0.0722] as const;

export interface DeckHint {
  luminance: number;
  coverage: number;
}

/** Samples across the disc (a G x G grid over the unit disc seen along the line of sight). */
export const DECK_HINT_GRID = 24;
/** The frame's rays for a large disc, and how many must meet the lit disc for them to tell it (5 % of the frame). */
const FRAME_GRID_X = 48;
const FRAME_GRID_Y = 27;
const FRAME_GRID_ENOUGH = 64;

/**
 * The lit disc of a sphere of `radius` about `centre` (relative to the camera, ROOT axes; `sunDir` the unit direction to
 * the star) in the frame of the camera basis with half-tangents `tanX`, `tanY`: each sample of the visible hemisphere
 * weighted by its area in the frame's tangent plane, counted where it is lit, in front of the eye and in the frame.
 * `sunLux` the sun's illuminance per channel at the body (lux), `albedo` the geometric albedo per channel.
 */
export function deckHint(o: {
  centre: Vec3Like;
  radius: number;
  sunDir: Vec3Like;
  right: Vec3Like;
  up: Vec3Like;
  forward: Vec3Like;
  tanX: number;
  tanY: number;
  sunLux: readonly [number, number, number];
  albedo: readonly [number, number, number];
  grid?: number;
}): DeckHint {
  const dot = (a: Vec3Like, b: Vec3Like): number => a.x * b.x + a.y * b.y + a.z * b.z;
  const D = Math.hypot(o.centre.x, o.centre.y, o.centre.z);
  if (!(D > o.radius) || !(o.radius > 0)) return { luminance: 0, coverage: 0 };
  const w = { x: o.centre.x / D, y: o.centre.y / D, z: o.centre.z / D };
  // Two axes across the line of sight.
  const a = Math.abs(w.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
  const uRaw = { x: w.y * a.z - w.z * a.y, y: w.z * a.x - w.x * a.z, z: w.x * a.y - w.y * a.x };
  const un = Math.hypot(uRaw.x, uRaw.y, uRaw.z);
  const u = { x: uRaw.x / un, y: uRaw.y / un, z: uRaw.z / un };
  const v = { x: w.y * u.z - w.z * u.y, y: w.z * u.x - w.x * u.z, z: w.x * u.y - w.y * u.x };
  // (The lit disc's luminance per unit cosine of incidence: a Lambert sphere whose geometric albedo is `albedo`.)
  let perMu0 = 0;
  for (let c = 0; c < 3; c++) perMu0 += LUMA[c]! * 1.5 * o.albedo[c]! * o.sunLux[c]!;
  perMu0 /= Math.PI;
  // A large disc (a near view: the visible cap a few cells of the disc's own grid wide in the frame) is sampled by the
  // frame's own rays; a small one by its own grid, which holds its share however few pixels it covers.
  const fx = FRAME_GRID_X;
  const fy = FRAME_GRID_Y;
  let rays = 0;
  let raySum = 0;
  for (let j = 0; j < fy; j++) {
    for (let i = 0; i < fx; i++) {
      const sx = (((i + 0.5) / fx) * 2 - 1) * o.tanX;
      const sy = (1 - ((j + 0.5) / fy) * 2) * o.tanY;
      const d0 = { x: o.forward.x + o.right.x * sx + o.up.x * sy, y: o.forward.y + o.right.y * sx + o.up.y * sy, z: o.forward.z + o.right.z * sx + o.up.z * sy };
      const dn = Math.hypot(d0.x, d0.y, d0.z);
      const b = dot(d0, o.centre) / dn;
      const disc = b * b - (D * D - o.radius * o.radius);
      if (!(disc >= 0)) continue;
      const t = b - Math.sqrt(disc);
      if (!(t > 0)) continue;
      const n = { x: ((d0.x / dn) * t - o.centre.x) / o.radius, y: ((d0.y / dn) * t - o.centre.y) / o.radius, z: ((d0.z / dn) * t - o.centre.z) / o.radius };
      const mu0 = dot(n, o.sunDir);
      if (!(mu0 > 0)) continue;
      rays++;
      raySum += perMu0 * mu0;
    }
  }
  if (rays >= FRAME_GRID_ENOUGH) return { luminance: raySum / rays, coverage: rays / (fx * fy) };
  const G = o.grid ?? DECK_HINT_GRID;
  const cell = (2 / G) * (2 / G);
  let area = 0;
  let sum = 0;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const x = ((i + 0.5) / G) * 2 - 1;
      const y = ((j + 0.5) / G) * 2 - 1;
      const r2 = x * x + y * y;
      if (r2 >= 1) continue;
      const h = Math.sqrt(1 - r2);
      // The outward normal on the hemisphere that faces the eye, and the point (relative to the camera).
      const n = { x: x * u.x + y * v.x - h * w.x, y: x * u.y + y * v.y - h * w.y, z: x * u.z + y * v.z - h * w.z };
      const mu0 = dot(n, o.sunDir);
      if (!(mu0 > 0)) continue;
      const p = { x: o.centre.x + o.radius * n.x, y: o.centre.y + o.radius * n.y, z: o.centre.z + o.radius * n.z };
      const pl = Math.hypot(p.x, p.y, p.z);
      const facing = -dot(n, p) / pl;
      if (!(facing > 0)) continue;
      const z = dot(p, o.forward);
      if (!(z > 0)) continue;
      const tx = dot(p, o.right) / z;
      const ty = dot(p, o.up) / z;
      if (Math.abs(tx) > o.tanX || Math.abs(ty) > o.tanY) continue;
      // The cell's area on the sphere, its solid angle from the eye, its area in the tangent plane.
      const dA = (o.radius * o.radius * cell) / Math.max(h, 0.02);
      const t = ((dA * facing) / (pl * pl)) * (pl / z) ** 3;
      area += t;
      sum += t * perMu0 * mu0;
    }
  }
  if (!(area > 0)) return { luminance: 0, coverage: 0 };
  return { luminance: sum / area, coverage: Math.min(1, area / (4 * o.tanX * o.tanY)) };
}
