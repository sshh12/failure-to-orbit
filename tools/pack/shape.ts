/**
 * A shape as the bakers hold it: triangles with a material each, and what can be asked of them: how far a point is from
 * them, how far two shapes are apart, which of them anybody can see.
 */
import type { QuatTuple } from '../../src/core/math/quat';
import type { Vec3Tuple } from '../../src/core/math/vec3';

export interface Shape {
  /** Per vertex: xyz, normal, repeats of the maps (u, v), occlusion, soot, frost 0..1. */
  p: Float64Array;
  n: Float32Array;
  uv: Float32Array;
  mask: Float32Array;
  index: Uint32Array;
  /** Per triangle, a number in the list its owner keeps. */
  material: Uint16Array;
}

export const trianglesOf = (s: Shape): number => s.material.length;

/** The triangles of `keep`, in that order, and the vertices they need. */
export function partOf(s: Shape, keep: ArrayLike<number>): Shape {
  const index = new Uint32Array(keep.length * 3);
  const material = new Uint16Array(keep.length);
  for (let i = 0; i < keep.length; i++) {
    for (let c = 0; c < 3; c++) index[i * 3 + c] = s.index[keep[i]! * 3 + c]!;
    material[i] = s.material[keep[i]!]!;
  }
  return packed({ ...s, index, material });
}

/** Without the vertices no triangle uses; the rest in the order the triangles meet them. */
export function packed(s: Shape): Shape {
  const place = new Int32Array(s.p.length / 3).fill(-1);
  const from: number[] = [];
  const index = Uint32Array.from(s.index, (v) => {
    if (place[v]! < 0) {
      place[v] = from.length;
      from.push(v);
    }
    return place[v]!;
  });
  const pick = <T extends Float64Array | Float32Array>(a: T, out: T, k: number): T => {
    from.forEach((v, i) => {
      for (let c = 0; c < k; c++) out[i * k + c] = a[v * k + c]!;
    });
    return out;
  };
  const m = from.length;
  return { p: pick(s.p, new Float64Array(m * 3), 3), n: pick(s.n, new Float32Array(m * 3), 3), uv: pick(s.uv, new Float32Array(m * 2), 2), mask: pick(s.mask, new Float32Array(m * 3), 3), index, material: s.material };
}

/** Several shapes as one, each where `at` puts it. */
export function joined(parts: readonly { shape: Shape; at: { p: Vec3Tuple; q: QuatTuple } }[]): Shape {
  const nv = parts.reduce((s, x) => s + x.shape.p.length / 3, 0);
  const nt = parts.reduce((s, x) => s + trianglesOf(x.shape), 0);
  const out: Shape = { p: new Float64Array(nv * 3), n: new Float32Array(nv * 3), uv: new Float32Array(nv * 2), mask: new Float32Array(nv * 3), index: new Uint32Array(nt * 3), material: new Uint16Array(nt) };
  let v = 0;
  let t = 0;
  for (const { shape: s, at } of parts) {
    const turn = turning(at.q);
    const k = s.p.length / 3;
    for (let i = 0; i < k; i++) {
      const o = (v + i) * 3;
      turn(s.p, i * 3, out.p, o);
      for (let c = 0; c < 3; c++) out.p[o + c]! += at.p[c]!;
      turn(s.n, i * 3, out.n, o);
    }
    out.uv.set(s.uv, v * 2);
    out.mask.set(s.mask, v * 3);
    for (let i = 0; i < s.index.length; i++) out.index[t * 3 + i] = s.index[i]! + v;
    out.material.set(s.material, t);
    v += k;
    t += trianglesOf(s);
  }
  return out;
}

type Numbers = Float64Array | Float32Array;

export function turning([x, y, z, w]: QuatTuple): (from: Numbers, i: number, to: Numbers, o: number) => void {
  return (from, i, to, o) => {
    const [a, b, c] = [from[i]!, from[i + 1]!, from[i + 2]!];
    const tx = 2 * (y * c - z * b);
    const ty = 2 * (z * a - x * c);
    const tz = 2 * (x * b - y * a);
    to[o] = a + w * tx + (y * tz - z * ty);
    to[o + 1] = b + w * ty + (z * tx - x * tz);
    to[o + 2] = c + w * tz + (x * ty - y * tx);
  };
}

/** Middle and radius of the ball round a shape's box. */
export function ballOf(p: ArrayLike<number>): { centre: Vec3Tuple; radius: number } {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3]!, p[i]!);
    hi[i % 3] = Math.max(hi[i % 3]!, p[i]!);
  }
  const centre = lo.map((l, a) => (l + hi[a]!) / 2) as Vec3Tuple;
  let r2 = 0;
  for (let i = 0; i < p.length; i += 3) r2 = Math.max(r2, (p[i]! - centre[0]) ** 2 + (p[i + 1]! - centre[1]) ** 2 + (p[i + 2]! - centre[2]) ** 2);
  return { centre, radius: Math.max(Math.sqrt(r2), 1e-3) };
}

// ------------------------------------------------------------------------------------------------ distance

/** Square of the distance from a point to a triangle. */
export function apart2(px: number, py: number, pz: number, P: Numbers, a: number, b: number, c: number): number {
  const [ax, ay, az] = [P[a]!, P[a + 1]!, P[a + 2]!];
  const abx = P[b]! - ax;
  const aby = P[b + 1]! - ay;
  const abz = P[b + 2]! - az;
  const acx = P[c]! - ax;
  const acy = P[c + 1]! - ay;
  const acz = P[c + 2]! - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u = 0;
  let v = 0;
  if (!(d1 <= 0 && d2 <= 0)) {
    const bb = abx * abx + aby * aby + abz * abz;
    const cc = acx * acx + acy * acy + acz * acz;
    const bc = abx * acx + aby * acy + abz * acz;
    const d3 = d1 - bb;
    const d4 = d2 - bc;
    const d5 = d1 - bc;
    const d6 = d2 - cc;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) u = 1;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) u = d1 / (d1 - d3 || 1);
    else if (d6 >= 0 && d5 <= d6) v = 1;
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) v = d2 / (d2 - d6 || 1);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      v = (d4 - d3) / (d4 - d3 + (d5 - d6) || 1);
      u = 1 - v;
    } else {
      const s = 1 / (va + vb + vc || 1);
      u = vb * s;
      v = vc * s;
    }
  }
  return (apx - abx * u - acx * v) ** 2 + (apy - aby * u - acy * v) ** 2 + (apz - abz * u - acz * v) ** 2;
}

const LEAF = 4;

/** Asks how far points are from a set of triangles. */
export class Nearest {
  private readonly order: Uint32Array;
  /** Per node: box (6), then first triangle and count of a leaf, or 0 and the place of the second child. */
  private readonly box: Float64Array;
  private readonly node: Int32Array;
  private readonly corners: Uint32Array;

  constructor(
    private readonly p: Numbers,
    index: ArrayLike<number>,
  ) {
    const n = index.length / 3;
    this.corners = Uint32Array.from(index, (v) => v * 3);
    this.order = Uint32Array.from({ length: n }, (_, i) => i);
    this.box = new Float64Array(Math.max(1, 2 * n) * 6);
    this.node = new Int32Array(Math.max(1, 2 * n) * 2);
    const mid = new Float64Array(n * 3);
    for (let t = 0; t < n; t++) for (let a = 0; a < 3; a++) mid[t * 3 + a] = (p[this.corners[t * 3]! + a]! + p[this.corners[t * 3 + 1]! + a]! + p[this.corners[t * 3 + 2]! + a]!) / 3;
    let free = 0;
    const build = (from: number, to: number): number => {
      const at = free++;
      const b = this.box.subarray(at * 6, at * 6 + 6).fill(Infinity, 0, 3);
      b.fill(-Infinity, 3, 6);
      const m = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = from; i < to; i++) {
        const t = this.order[i]!;
        for (let a = 0; a < 3; a++) {
          for (let c = 0; c < 3; c++) {
            const x = p[this.corners[t * 3 + c]! + a]!;
            if (x < b[a]!) b[a] = x;
            if (x > b[a + 3]!) b[a + 3] = x;
          }
          m[a] = Math.min(m[a]!, mid[t * 3 + a]!);
          m[a + 3] = Math.max(m[a + 3]!, mid[t * 3 + a]!);
        }
      }
      if (to - from <= LEAF) {
        this.node[at * 2] = from;
        this.node[at * 2 + 1] = to - from;
        return at;
      }
      const w = [0, 1, 2].map((a) => m[a + 3]! - m[a]!);
      const axis = w[0]! >= w[1]! && w[0]! >= w[2]! ? 0 : w[1]! >= w[2]! ? 1 : 2;
      const cut = (m[axis]! + m[axis + 3]!) / 2;
      let half = from;
      for (let i = from; i < to; i++) {
        const t = this.order[i]!;
        if (mid[t * 3 + axis]! < cut) {
          this.order[i] = this.order[half]!;
          this.order[half++] = t;
        }
      }
      if (half === from || half === to) half = (from + to) >> 1;
      build(from, half);
      this.node[at * 2] = -build(half, to);
      return at;
    };
    if (n > 0) build(0, n);
  }

  private readonly stack = new Int32Array(256);

  /** Distance to the nearest triangle, m; `most` when none is nearer. */
  distance(x: number, y: number, z: number, most = Infinity): number {
    if (this.order.length === 0) return most;
    let best = most * most;
    const { stack, box, node, order, corners, p } = this;
    let top = 0;
    stack[top++] = 0;
    const away = (k: number): number => {
      const o = k * 6;
      const dx = Math.max(box[o]! - x, 0, x - box[o + 3]!);
      const dy = Math.max(box[o + 1]! - y, 0, y - box[o + 4]!);
      const dz = Math.max(box[o + 2]! - z, 0, z - box[o + 5]!);
      return dx * dx + dy * dy + dz * dz;
    };
    while (top > 0) {
      const k = stack[--top]!;
      if (away(k) >= best) continue;
      const first = node[k * 2]!;
      const count = node[k * 2 + 1]!;
      if (count > 0) {
        for (let i = first; i < first + count; i++) {
          const t = order[i]! * 3;
          best = Math.min(best, apart2(x, y, z, p, corners[t]!, corners[t + 1]!, corners[t + 2]!));
        }
        continue;
      }
      const a = k + 1;
      const b = -first;
      if (away(a) < away(b)) {
        stack[top++] = b;
        stack[top++] = a;
      } else {
        stack[top++] = a;
        stack[top++] = b;
      }
    }
    return Math.sqrt(best);
  }

  /** Whether any triangle, from whichever side, is between two points. */
  meets(from: Readonly<Vec3Tuple>, to: Readonly<Vec3Tuple>): boolean {
    if (this.order.length === 0) return false;
    const { stack, box, node, order, corners, p } = this;
    const [ox, oy, oz] = from;
    const [dx, dy, dz] = [to[0] - ox, to[1] - oy, to[2] - oz];
    const crosses = (k: number): boolean => {
      let [near, far] = [0, 1];
      for (let a = 0; a < 3; a++) {
        const o = from[a]!;
        const d = to[a]! - o;
        const [lo, hi] = [box[k * 6 + a]! - 1e-9, box[k * 6 + a + 3]! + 1e-9];
        if (Math.abs(d) < 1e-12) {
          if (o < lo || o > hi) return false;
          continue;
        }
        const [s, t] = [(lo - o) / d, (hi - o) / d];
        near = Math.max(near, Math.min(s, t));
        far = Math.min(far, Math.max(s, t));
      }
      return near <= far;
    };
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const k = stack[--top]!;
      if (!crosses(k)) continue;
      const first = node[k * 2]!;
      const count = node[k * 2 + 1]!;
      if (count === 0) {
        stack[top++] = k + 1;
        stack[top++] = -first;
        continue;
      }
      for (let i = first; i < first + count; i++) {
        const t = order[i]! * 3;
        const [a, b, c] = [corners[t]!, corners[t + 1]!, corners[t + 2]!];
        const [ax, ay, az] = [p[a]!, p[a + 1]!, p[a + 2]!];
        const [ex, ey, ez] = [p[b]! - ax, p[b + 1]! - ay, p[b + 2]! - az];
        const [fx, fy, fz] = [p[c]! - ax, p[c + 1]! - ay, p[c + 2]! - az];
        const [hx, hy, hz] = [dy * fz - dz * fy, dz * fx - dx * fz, dx * fy - dy * fx];
        const det = ex * hx + ey * hy + ez * hz;
        if (Math.abs(det) < 1e-14) continue;
        const [sx, sy, sz] = [ox - ax, oy - ay, oz - az];
        const u = (sx * hx + sy * hy + sz * hz) / det;
        if (u < 0 || u > 1) continue;
        const [qx, qy, qz] = [sy * ez - sz * ey, sz * ex - sx * ez, sx * ey - sy * ex];
        const v = (dx * qx + dy * qy + dz * qz) / det;
        if (v < 0 || u + v > 1) continue;
        const at = (fx * qx + fy * qy + fz * qz) / det;
        if (at >= 0 && at <= 1) return true;
      }
    }
    return false;
  }
}

/** Points all over a shape: corners and, by area, points of its faces. The same ones every time. */
export function samplesOf(s: Pick<Shape, 'p' | 'index'>, most: number): Float64Array {
  const n = s.index.length / 3;
  const out: number[] = [];
  const every = Math.max(1, Math.ceil((n * 3) / (most / 2)));
  for (let i = 0; i < n * 3; i += every) for (let a = 0; a < 3; a++) out.push(s.p[s.index[i]! * 3 + a]!);
  const area = new Float64Array(n);
  let sum = 0;
  for (let t = 0; t < n; t++) {
    const [a, b, c] = [s.index[t * 3]! * 3, s.index[t * 3 + 1]! * 3, s.index[t * 3 + 2]! * 3];
    const e = [0, 1, 2].map((k) => s.p[b + k]! - s.p[a + k]!);
    const f = [0, 1, 2].map((k) => s.p[c + k]! - s.p[a + k]!);
    sum += Math.hypot(e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!);
    area[t] = sum;
  }
  const faces = sum > 0 ? Math.floor(most / 2) : 0;
  for (let i = 0, t = 0; i < faces; i++) {
    const at = ((i + 0.5) / faces) * sum;
    while (area[t]! < at && t < n - 1) t++;
    let u = (i * 0.754877666) % 1;
    let v = (i * 0.569840296) % 1;
    if (u + v > 1) [u, v] = [1 - u, 1 - v];
    const [a, b, c] = [s.index[t * 3]! * 3, s.index[t * 3 + 1]! * 3, s.index[t * 3 + 2]! * 3];
    for (let k = 0; k < 3; k++) out.push(s.p[a + k]! * (1 - u - v) + s.p[b + k]! * u + s.p[c + k]! * v);
  }
  return Float64Array.from(out);
}

/** The farthest any of the points is from the triangles. Stops at `enough`. */
export function farthest(points: Float64Array, from: Nearest, enough = Infinity): number {
  let far = 0;
  for (let i = 0; i < points.length && far <= enough; i += 3) far = Math.max(far, from.distance(points[i]!, points[i + 1]!, points[i + 2]!));
  return far;
}

// --------------------------------------------------------------------------------------------------- sight

/** Six sides, eight corners and twelve edges of a cube. */
const DIRECTIONS: readonly Vec3Tuple[] = [-1, 0, 1].flatMap((x) => [-1, 0, 1].flatMap((y) => [-1, 0, 1].map((z): Vec3Tuple => [x, y, z]))).filter((d) => d.some((c) => c !== 0));

/**
 * In how many places each triangle is seen when the shape is drawn from all sides on a square of `side` pixels: what no
 * picture shows needs no triangles. `twoSided`: which materials show their back. `spot` is told every place seen.
 */
export function sightOf(s: Shape, side: number, twoSided: (material: number) => boolean, spot?: (x: number, y: number, z: number) => void): Uint32Array {
  const n = trianglesOf(s);
  const seen = new Uint32Array(n);
  const { centre, radius } = ballOf(s.p);
  const scale = (side - 2) / (2 * radius);
  const depth = new Float64Array(side * side);
  const front = new Int32Array(side * side);
  const nv = s.p.length / 3;
  const X = new Float64Array(nv);
  const Y = new Float64Array(nv);
  const Z = new Float64Array(nv);
  for (const d of DIRECTIONS) {
    const l = Math.hypot(...d);
    const w = d.map((c) => c / l) as Vec3Tuple;
    const h: Vec3Tuple = Math.abs(w[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let u: Vec3Tuple = [h[1] * w[2] - h[2] * w[1], h[2] * w[0] - h[0] * w[2], h[0] * w[1] - h[1] * w[0]];
    const ul = Math.hypot(...u);
    u = u.map((c) => c / ul) as Vec3Tuple;
    const v: Vec3Tuple = [w[1] * u[2] - w[2] * u[1], w[2] * u[0] - w[0] * u[2], w[0] * u[1] - w[1] * u[0]];
    for (let i = 0; i < nv; i++) {
      const x = s.p[i * 3]! - centre[0];
      const y = s.p[i * 3 + 1]! - centre[1];
      const z = s.p[i * 3 + 2]! - centre[2];
      X[i] = (u[0] * x + u[1] * y + u[2] * z) * scale + side / 2;
      Y[i] = (v[0] * x + v[1] * y + v[2] * z) * scale + side / 2;
      Z[i] = w[0] * x + w[1] * y + w[2] * z;
    }
    depth.fill(-Infinity);
    front.fill(-1);
    for (let t = 0; t < n; t++) {
      const a = s.index[t * 3]!;
      let b = s.index[t * 3 + 1]!;
      let c = s.index[t * 3 + 2]!;
      let area = (X[b]! - X[a]!) * (Y[c]! - Y[a]!) - (Y[b]! - Y[a]!) * (X[c]! - X[a]!);
      if (area < 0 && twoSided(s.material[t]!)) {
        [b, c] = [c, b];
        area = -area;
      }
      if (!(area > 1e-9)) continue;
      const [ax, ay, bx, by, cx, cy] = [X[a]!, Y[a]!, X[b]!, Y[b]!, X[c]!, Y[c]!];
      const x0 = Math.floor(Math.min(ax, bx, cx));
      const x1 = Math.floor(Math.max(ax, bx, cx));
      const y0 = Math.floor(Math.min(ay, by, cy));
      const y1 = Math.floor(Math.max(ay, by, cy));
      let any = false;
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const wa = (bx - px - 0.5) * (cy - py - 0.5) - (by - py - 0.5) * (cx - px - 0.5);
          const wb = (cx - px - 0.5) * (ay - py - 0.5) - (cy - py - 0.5) * (ax - px - 0.5);
          const wc = area - wa - wb;
          if (wa < 0 || wb < 0 || wc < 0) continue;
          any = true;
          const z = (wa * Z[a]! + wb * Z[b]! + wc * Z[c]!) / area;
          const k = py * side + px;
          if (z > depth[k]!) {
            depth[k] = z;
            front[k] = t;
          }
        }
      }
      if (any) continue;
      // Between the middles of the pixels: it stands where its own middle is.
      const k = Math.floor((ay + by + cy) / 3) * side + Math.floor((ax + bx + cx) / 3);
      const z = (Z[a]! + Z[b]! + Z[c]!) / 3;
      if (z >= depth[k]!) seen[t]!++;
    }
    for (let i = 0; i < front.length; i++) {
      if (front[i]! < 0) continue;
      seen[front[i]!]!++;
      if (!spot) continue;
      const a = ((i % side) + 0.5 - side / 2) / scale;
      const b = (Math.floor(i / side) + 0.5 - side / 2) / scale;
      const c = depth[i]!;
      spot(centre[0] + u[0] * a + v[0] * b + w[0] * c, centre[1] + u[1] * a + v[1] * b + w[1] * c, centre[2] + u[2] * a + v[2] * b + w[2] * c);
    }
  }
  return seen;
}
