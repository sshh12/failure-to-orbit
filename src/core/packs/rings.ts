/**
 * Ground to stand on before the tiles are here: nested square grids of heights round one place, each three times as wide
 * and as coarse as the one inside it. They lie in the tangent plane of the middle: the point (e, n) is the direction
 * `up * radius + east * e + north * n`, a height is counted from the radius.
 *
 * An entry holds, ring by ring from the inside: i32, the height of its south-west corner in steps of RING_STEP; then the
 * grid, south to north and west to east, as what is left of each height when its neighbours have been taken into account
 * (west + south - south-west), the low bytes of all and then the high bytes; then a byte a point, its surface class.
 */
import type { Vec3 } from '../math/vec3';
import type { RingsEntry } from './format';

/** Points along the edge of a grid. */
export const RING_POINTS = 97;
/** m. A height is within half of it. */
export const RING_STEP = 0.05;
const N = RING_POINTS;
const POINTS = N * N;
/** Bytes of one ring, with what brings the next to a multiple of 4. */
export const RING_BYTES = (4 + POINTS * 3 + 3) & ~3;

/** East and north at a direction. At a pole, east is the body's y axis. */
export function placeAxes(up: Vec3): { east: Vec3; north: Vec3 } {
  const l = Math.sqrt(up.x * up.x + up.y * up.y);
  const east = l < 1e-6 ? { x: 0, y: 1, z: 0 } : { x: -up.y / l, y: up.x / l, z: 0 };
  return { east, north: { x: up.y * east.z - up.z * east.y, y: up.z * east.x - up.x * east.z, z: up.x * east.y - up.y * east.x } };
}

/** Metres between the points of ring k. */
export const ringSpacing = (half: number, k: number): number => (2 * half * 3 ** k) / (N - 1);

/** The body-fixed direction of a point of the tangent plane. */
export function ringDirection(up: Vec3, axes: { east: Vec3; north: Vec3 }, radius: number, e: number, n: number): Vec3 {
  const { east, north } = axes;
  const x = up.x * radius + east.x * e + north.x * n;
  const y = up.y * radius + east.y * e + north.y * n;
  const z = up.z * radius + east.z * e + north.z * n;
  const l = Math.sqrt(x * x + y * y + z * z);
  return { x: x / l, y: y / l, z: z / l };
}

/** The bytes of rings; heights and classes of each, south to north and west to east. */
export function encodeRings(rings: readonly { heights: ArrayLike<number>; classes: ArrayLike<number> }[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(rings.length * RING_BYTES);
  const view = new DataView(out.buffer);
  rings.forEach(({ heights, classes }, r) => {
    const at = r * RING_BYTES;
    const q = Int32Array.from(heights, (h) => Math.round(h / RING_STEP));
    if (q.length !== POINTS || classes.length !== POINTS) throw new Error(`rings: ${q.length} heights and ${classes.length} classes, not ${POINTS}`);
    view.setInt32(at, q[0]!, true);
    for (let i = 0; i < POINTS; i++) {
      const d = q[i]! - guess(q, i, q[0]!);
      if (d < -32768 || d > 32767) throw new Error(`rings: ring ${r} is too steep to be written`);
      out[at + 4 + i] = d & 0xff;
      out[at + 4 + POINTS + i] = (d >> 8) & 0xff;
      out[at + 4 + 2 * POINTS + i] = classes[i]!;
    }
  });
  return out;
}

/** What a height is taken for before it is known, from those before it. */
function guess(q: Int32Array, i: number, first: number): number {
  const west = i % N > 0;
  const south = i >= N;
  if (west && south) return q[i - 1]! + q[i - N]! - q[i - N - 1]!;
  return west ? q[i - 1]! : south ? q[i - N]! : first;
}

export class GroundRings {
  readonly up: Vec3;
  readonly east: Vec3;
  readonly north: Vec3;
  /** Heights of each ring, m above the radius, south to north and west to east. */
  readonly heights: Float32Array[] = [];
  readonly classes: Uint8Array[] = [];

  constructor(
    readonly entry: RingsEntry,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    if (entry.n !== N || bytes.length !== entry.rings * RING_BYTES) throw new Error(`rings: ${bytes.length} bytes for ${entry.rings} rings of ${entry.n} points`);
    this.up = { x: entry.centre[0], y: entry.centre[1], z: entry.centre[2] };
    ({ east: this.east, north: this.north } = placeAxes(this.up));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let r = 0; r < entry.rings; r++) {
      const at = r * RING_BYTES;
      const first = view.getInt32(at, true);
      const q = new Int32Array(POINTS);
      const h = new Float32Array(POINTS);
      for (let i = 0; i < POINTS; i++) {
        q[i] = guess(q, i, first) + (((bytes[at + 4 + i]! | (bytes[at + 4 + POINTS + i]! << 8)) << 16) >> 16);
        h[i] = q[i]! * RING_STEP;
      }
      this.heights.push(h);
      this.classes.push(bytes.subarray(at + 4 + 2 * POINTS, at + 4 + 3 * POINTS));
    }
  }

  /** Where a direction meets the tangent plane, m east and north; null on the far side of the body. */
  plane(dir: Vec3): { e: number; n: number } | null {
    const { up, east, north } = this;
    const c = dir.x * up.x + dir.y * up.y + dir.z * up.z;
    if (c <= 0) return null;
    const k = this.entry.radius / c;
    return { e: k * (dir.x * east.x + dir.y * east.y + dir.z * east.z), n: k * (dir.x * north.x + dir.y * north.y + dir.z * north.z) };
  }

  /** The finest ring over a point of the plane; -1 = outside all. */
  ringAt(e: number, n: number): number {
    const far = Math.max(Math.abs(e), Math.abs(n));
    for (let k = 0, half = this.entry.half; k < this.entry.rings; k++, half *= 3) if (far <= half) return k;
    return -1;
  }

  /**
   * Height of the ground at a direction, m above the radius, on the flat triangles of the finest ring there (each square is
   * cut from its south-west to its north-east corner); null outside.
   */
  heightAt(dir: Vec3): number | null {
    const p = this.plane(dir);
    const k = p === null ? -1 : this.ringAt(p.e, p.n);
    return k < 0 ? null : this.heightIn(k, p!.e, p!.n);
  }

  heightIn(k: number, e: number, n: number): number {
    const half = this.entry.half * 3 ** k;
    const cell = ringSpacing(this.entry.half, k);
    const x = (e + half) / cell;
    const y = (n + half) / cell;
    const i = Math.min(N - 2, Math.max(0, Math.floor(x)));
    const j = Math.min(N - 2, Math.max(0, Math.floor(y)));
    const u = x - i;
    const v = y - j;
    const h = this.heights[k]!;
    const at = j * N + i;
    const sw = h[at]!;
    const ne = h[at + N + 1]!;
    if (u >= v) {
      const se = h[at + 1]!;
      return sw + (se - sw) * u + (ne - se) * v;
    }
    const nw = h[at + N]!;
    return sw + (nw - sw) * v + (ne - nw) * u;
  }

  /** The surface class at a direction (`RingsEntry.classes`): the nearest point's. */
  classAt(dir: Vec3): string | null {
    const p = this.plane(dir);
    const k = p === null ? -1 : this.ringAt(p.e, p.n);
    if (k < 0) return null;
    const half = this.entry.half * 3 ** k;
    const cell = ringSpacing(this.entry.half, k);
    const i = Math.round((p!.e + half) / cell);
    const j = Math.round((p!.n + half) / cell);
    return this.entry.classes[this.classes[k]![j * N + i]!] ?? null;
  }
}
