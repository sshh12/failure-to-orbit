/**
 * WHAT A FORM AND A LOOK ARE AS BODIES IN SPACE: its solids as convex bodies, the skin of its meshes as triangles one can ask for the
 * nearest or shoot through. For the check of a thing and its picture (./check.ts, tools/things); nothing in play asks here.
 */
import type { FormDef, JointDef, PartChannels, SolidDef } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import { jointPose, jointPosition } from '@/core/form/pose';
import { DEG } from '@/core/math/scalar';
import type { Vec3Tuple as V } from '@/core/math/vec3';
import { xf, type Xf } from '../geom/builder';

export const add = (a: V, b: V, k = 1): V => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const long = (a: V): number => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: V): V => {
  const l = long(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** Two directions at right angles to `n` and to each other. */
export function across(n: V): [V, V] {
  const u = unit(cross(Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0], n));
  return [u, cross(n, u)];
}
/** Directions spread evenly over a globe. */
export const around = (n: number): V[] =>
  Array.from({ length: n }, (_, i): V => {
    const z = 1 - (2 * i + 1) / n;
    const [r, a] = [Math.sqrt(1 - z * z), i * 2.399963];
    return [r * Math.cos(a), r * Math.sin(a), z];
  });

// --------------------------------------------------------------------------------------------- joints and states

/** What is published: channel -> value. Whatever is not named stands as at rest. */
export type State = Readonly<Record<string, number>>;

/** The way from a joint's own axes into the thing's. */
export function placeAt(form: FormDef, joint: string | null | undefined, state: State): Xf {
  if (!joint) return xf.identity();
  const channels: PartChannels = { names: Object.keys(state), values: Float64Array.from(Object.values(state)) };
  const { p, q } = jointPose(form, joint, channels, { p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 } } satisfies Pose);
  const { x, y, z, w } = q;
  return new Float64Array([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), p.x, 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), p.y, 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), p.z]);
}

/** The values of its channel that take a joint to its two ends; none for what turns without end. */
export function endsOf(j: JointDef): [number, number] | null {
  if (j.curve) return [j.curve[0]![0], j.curve[j.curve.length - 1]![0]];
  return j.range ?? null;
}
/** The value that opens what a joint shuts: the end it does not rest at. */
export function farEnd(form: FormDef, j: JointDef): number {
  const rest = form.rest[j.channel] ?? 0;
  const [a, b] = endsOf(j) ?? [rest, rest];
  const off = (x: number): number => Math.abs(jointPosition(j, x) - jointPosition(j, rest));
  return off(a) > off(b) ? a : b;
}
/** Whether `joint` hangs on `on`, by way of its parents. */
export function hangsOn(form: FormDef, joint: string | null | undefined, on: string): boolean {
  for (let id = joint ?? ''; id !== ''; id = form.joints.find((j) => j.id === id)?.parent ?? '') if (id === on) return true;
  return false;
}

// -------------------------------------------------------------------------------------------------- convex bodies

/** A side of a convex body: its plane and its corners, anticlockwise from outside. */
export interface Face {
  n: V;
  d: number;
  corners: V[];
}
export interface Body {
  points: V[];
  faces: Face[];
  min: V;
  max: V;
}

const SIDES = 24;

export const boundsOf = (points: Iterable<V>): { min: V; max: V } => {
  const min: V = [Infinity, Infinity, Infinity];
  const max: V = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let a = 0; a < 3; a++) {
      if (p[a]! < min[a]!) min[a] = p[a]!;
      if (p[a]! > max[a]!) max[a] = p[a]!;
    }
  }
  return { min, max };
};

/** The corners of a side in order round their middle. */
function round(corners: readonly V[], n: V): V[] {
  const mid = corners.reduce<V>((s, p) => add(s, p, 1 / corners.length), [0, 0, 0]);
  const [u, v] = across(n);
  return corners.map((p) => ({ p, a: Math.atan2(dot(sub(p, mid), v), dot(sub(p, mid), u)) })).sort((a, b) => a.a - b.a).map((c) => c.p);
}

/** The convex body of a cloud of points: every plane through three of them that has all the others behind it. */
export function bodyOf(points: V[]): Body {
  const faces: Face[] = [];
  const near = 1e-3;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      for (let k = j + 1; k < points.length; k++) {
        const c = cross(sub(points[j]!, points[i]!), sub(points[k]!, points[i]!));
        const l = long(c);
        if (l < 1e-6) continue;
        for (const s of [1, -1]) {
          const n: V = [(s * c[0]) / l, (s * c[1]) / l, (s * c[2]) / l];
          const d = dot(n, points[i]!);
          if (faces.some((f) => dot(f.n, n) > 1 - 1e-6 && Math.abs(f.d - d) < near)) break;
          if (!points.every((p) => dot(n, p) < d + near)) continue;
          faces.push({ n, d, corners: round(points.filter((p) => dot(n, p) > d - near), n) });
          break;
        }
      }
    }
  }
  return { points, faces, ...boundsOf(points) };
}

function prism(at: V, axis: V, radius: number, height: number): Body {
  const n = unit(axis);
  const [u, v] = across(n);
  const ring = (e: number): V[] => Array.from({ length: SIDES }, (_, i) => add(add(add(at, n, (e * height) / 2), u, radius * Math.cos((i / SIDES) * 2 * Math.PI)), v, radius * Math.sin((i / SIDES) * 2 * Math.PI)));
  const [low, high] = [ring(-1), ring(1)];
  const plane = (m: V, corners: V[]): Face => ({ n: m, d: dot(m, corners[0]!), corners });
  const faces = [plane(n, high), plane(add([0, 0, 0], n, -1), [...low].reverse())];
  for (let i = 0; i < SIDES; i++) {
    const k = (i + 1) % SIDES;
    faces.push(plane(unit(cross(sub(low[k]!, low[i]!), n)), [low[i]!, low[k]!, high[k]!, high[i]!]));
  }
  const points = [...low, ...high];
  return { points, faces, ...boundsOf(points) };
}

function brick(at: V, size: V, rotDeg: V): Body {
  const [rx, ry, rz] = rotDeg.map((d) => d * DEG) as V;
  // Turned about x first, then y, then z.
  const turn = xf.chain(xf.rotZ(rz), xf.rotY(ry), xf.rotX(rx));
  const axes = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as V[]).map((a) => xf.dir(turn, a));
  const corner = (s: V): V => axes.reduce<V>((p, a, i) => add(p, a, (s[i]! * size[i]!) / 2), at);
  const faces: Face[] = [];
  for (let a = 0; a < 3; a++) {
    for (const s of [1, -1]) {
      const n = add([0, 0, 0], axes[a]!, s);
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => {
        const k: V = [0, 0, 0];
        k[a] = s;
        k[(a + 1) % 3] = s * x!;
        k[(a + 2) % 3] = y!;
        return corner(k);
      });
      faces.push({ n, d: dot(n, corners[0]!), corners });
    }
  }
  const points = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => corner([i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1]));
  return { points, faces, ...boundsOf(points) };
}

const made = new WeakMap<SolidDef, Body>();
/** A solid in the axes it is stated in. */
export function solidBody(s: SolidDef): Body {
  let b = made.get(s);
  if (!b) made.set(s, (b = s.kind === 'box' ? brick(s.at, s.size, s.rotDeg ?? [0, 0, 0]) : s.kind === 'cylinder' ? prism(s.at, s.axis, s.radius, s.height) : bodyOf(s.points)));
  return b;
}
export function moved(b: Body, m: Xf): Body {
  const points = b.points.map((p) => xf.apply(m, p));
  const faces = b.faces.map((f): Face => {
    const n = xf.dir(m, f.n);
    const corners = f.corners.map((p) => xf.apply(m, p));
    return { n, d: dot(n, corners[0]!), corners };
  });
  return { points, faces, ...boundsOf(points) };
}

/** The part of a straight line, from `from` along `dir`, that lies in a body, with the sides it goes in and out by. */
export function through(b: Body, from: V, dir: V): { near: number; far: number; into: Face | null; outOf: Face | null } | null {
  let [near, far] = [0, Infinity];
  let [into, outOf]: (Face | null)[] = [null, null];
  for (const f of b.faces) {
    const [gap, speed] = [f.d - dot(f.n, from), dot(f.n, dir)];
    if (Math.abs(speed) < 1e-12) {
      if (gap < 0) return null;
    } else if (speed < 0) {
      if (gap / speed > near) [near, into] = [gap / speed, f];
    } else if (gap / speed < far) [far, outOf] = [gap / speed, f];
  }
  return near < far ? { near, far, into: into!, outOf: outOf! } : null;
}

/** The point of a simplex nearest to the origin, and the corners it lies between. */
function nearestOf(s: readonly V[]): { p: V; keep: V[] } {
  let best: { p: V; keep: V[] } = { p: s[0]!, keep: [s[0]!] };
  let least = dot(s[0]!, s[0]!);
  const offer = (p: V, keep: V[]): void => {
    const l = dot(p, p);
    if (l < least) [least, best] = [l, { p, keep }];
  };
  for (let i = 0; i < s.length; i++) {
    const a = s[i]!;
    offer(a, [a]);
    for (let j = i + 1; j < s.length; j++) {
      const b = s[j]!;
      const ab = sub(b, a);
      const t = -dot(a, ab) / (dot(ab, ab) || 1);
      if (t > 0 && t < 1) offer(add(a, ab, t), [a, b]);
      for (let k = j + 1; k < s.length; k++) {
        const c = s[k]!;
        const n = cross(ab, sub(c, a));
        const nn = dot(n, n);
        if (nn < 1e-18) continue;
        const p = add([0, 0, 0], n, dot(a, n) / nn);
        const inside = dot(cross(ab, sub(p, a)), n) >= 0 && dot(cross(sub(c, b), sub(p, b)), n) >= 0 && dot(cross(sub(a, c), sub(p, c)), n) >= 0;
        if (inside) offer(p, [a, b, c]);
      }
    }
  }
  return best;
}
function holdsOrigin([a, b, c, d]: readonly V[]): boolean {
  const side = (p: V, q: V, r: V, s: V): boolean => {
    const n = cross(sub(q, p), sub(r, p));
    const over = dot(n, sub(s, p));
    // Four points in one plane hold nothing.
    return Math.abs(over) > 1e-12 && over * -dot(n, p) >= 0;
  };
  return side(a!, b!, c!, d!) && side(b!, c!, d!, a!) && side(c!, d!, a!, b!) && side(d!, a!, b!, c!);
}

/**
 * How far a body is from a straight piece of line, m; 0 = they meet. A capsule of that line is clear of the body when it is thinner than
 * this. What is over `enough` may be answered with less than the truth, but never with less than `enough`.
 */
export function gapTo(b: Body, p: V, q: V, enough = Infinity): number {
  // The box round it, and then its sides, settle nearly every question.
  for (let a = 0; a < 3; a++) {
    const g = Math.max(b.min[a]! - Math.max(p[a]!, q[a]!), Math.min(p[a]!, q[a]!) - b.max[a]!);
    if (g >= enough) return g;
  }
  let out = false;
  for (const f of b.faces) {
    const g = Math.min(dot(f.n, p), dot(f.n, q)) - f.d;
    if (g >= enough) return g;
    if (g > 0) out = true;
  }
  if (!out && p === q) return 0;
  const support = (d: V): V => {
    let [best, at] = [Infinity, b.points[0]!];
    for (const x of b.points) if (dot(x, d) < best) [best, at] = [dot(x, d), x];
    return sub(at, dot(p, d) > dot(q, d) ? p : q);
  };
  let simplex: V[] = [sub(b.points[0]!, p)];
  let v = simplex[0]!;
  for (let i = 0; i < 40; i++) {
    const w = support(v);
    const vv = dot(v, v);
    if (vv < 1e-14) return 0;
    if (vv - dot(v, w) <= 1e-8 * vv || simplex.some((s) => long(sub(s, w)) < 1e-9)) break;
    simplex.push(w);
    if (simplex.length === 4 && holdsOrigin(simplex)) return 0;
    const n = nearestOf(simplex);
    [v, simplex] = [n.p, n.keep];
  }
  return long(v);
}

/** Points spread over a side, about `apart` metres from one another and at most `most`, with its middle. */
export function spread(f: Pick<Face, 'corners'>, apart: number, most: number): V[] {
  const c = f.corners;
  const mid = c.reduce<V>((s, p) => add(s, p, 1 / c.length), [0, 0, 0]);
  const out: V[] = [mid];
  const areas = c.map((p, i) => long(cross(sub(p, mid), sub(c[(i + 1) % c.length]!, mid))) / 2);
  const whole = areas.reduce((s, x) => s + x, 0);
  const n = Math.min(most, Math.ceil(whole / (apart * apart)));
  c.forEach((p, i) => {
    const [q, m] = [c[(i + 1) % c.length]!, Math.round((n * areas[i]!) / whole)];
    for (let k = 0; k < m; k++) {
      let [s, t] = [(k * 0.7548776662 + 0.5) % 1, (k * 0.5698402909 + 0.5) % 1];
      if (s + t > 1) [s, t] = [1 - s, 1 - t];
      out.push(add(add(mid, sub(p, mid), 0.995 * s), sub(q, mid), 0.995 * t));
    }
  });
  return out;
}

// --------------------------------------------------------------------------------------------------------- the skin

/** A box of the tree: its bounds, and either its two halves or its triangles. */
interface Node {
  min: V;
  max: V;
  halves: [Node, Node] | null;
  from: number;
  to: number;
}
const LEAF = 6;

/** Triangles of many meshes, each where it stands. `of` is what the maker called it. */
export class Skin {
  private readonly tris: Float64Array;
  private readonly order: Uint32Array;
  private readonly owner: Uint32Array;
  private readonly root: Node | null;

  constructor(meshes: readonly { positions: Float32Array; indices: Uint32Array | Uint16Array; at: Xf; of: number }[]) {
    const n = meshes.reduce((s, m) => s + m.indices.length / 3, 0);
    this.tris = new Float64Array(n * 9);
    this.order = Uint32Array.from({ length: n }, (_, i) => i);
    this.owner = new Uint32Array(n);
    let t = 0;
    for (const { positions: P, indices, at: m, of } of meshes) {
      for (let i = 0; i < indices.length; i += 3) {
        this.owner[t] = of;
        for (let k = 0; k < 3; k++) {
          const v = indices[i + k]! * 3;
          for (let a = 0; a < 3; a++) this.tris[t * 9 + k * 3 + a] = m[a * 4]! * P[v]! + m[a * 4 + 1]! * P[v + 1]! + m[a * 4 + 2]! * P[v + 2]! + m[a * 4 + 3]!;
        }
        t++;
      }
    }
    this.root = n === 0 ? null : this.grow(0, n);
  }

  private corner(t: number, k: number): V {
    const i = t * 9 + k * 3;
    return [this.tris[i]!, this.tris[i + 1]!, this.tris[i + 2]!];
  }

  private grow(from: number, to: number): Node {
    const min: V = [Infinity, Infinity, Infinity];
    const max: V = [-Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) {
      const t = this.order[i]! * 9;
      for (let k = 0; k < 9; k++) {
        const x = this.tris[t + k]!;
        const a = k % 3;
        if (x < min[a]!) min[a] = x;
        if (x > max[a]!) max[a] = x;
      }
    }
    const node: Node = { min, max, halves: null, from, to };
    if (to - from <= LEAF) return node;
    const size = sub(max, min);
    const axis = size.indexOf(Math.max(...size));
    const middle = (t: number): number => this.tris[t * 9 + axis]! + this.tris[t * 9 + 3 + axis]! + this.tris[t * 9 + 6 + axis]!;
    this.order.subarray(from, to).sort((a, b) => middle(a) - middle(b));
    const half = (from + to) >> 1;
    node.halves = [this.grow(from, half), this.grow(half, to)];
    return node;
  }

  /** Everything a straight line meets, nearest first; `leaves`: it comes out of what is solid there. */
  hits(from: V, dir: V, far = Infinity): { at: number; leaves: boolean; of: number; n: V }[] {
    const out: { at: number; leaves: boolean; of: number; n: V }[] = [];
    const visit = (b: Node): void => {
      let [t0, t1] = [0, far];
      for (let a = 0; a < 3; a++) {
        if (Math.abs(dir[a]!) < 1e-15) {
          if (from[a]! < b.min[a]! || from[a]! > b.max[a]!) return;
          continue;
        }
        const [x, y] = [(b.min[a]! - from[a]!) / dir[a]!, (b.max[a]! - from[a]!) / dir[a]!];
        t0 = Math.max(t0, Math.min(x, y));
        t1 = Math.min(t1, Math.max(x, y));
      }
      if (t0 > t1 + 1e-9) return;
      if (b.halves) return b.halves.forEach(visit);
      for (let i = b.from; i < b.to; i++) {
        const t = this.order[i]!;
        const p = this.corner(t, 0);
        const [e, f, s] = [sub(this.corner(t, 1), p), sub(this.corner(t, 2), p), sub(from, p)];
        const h = cross(dir, f);
        const det = dot(e, h);
        if (Math.abs(det) < 1e-14) continue;
        const q = cross(s, e);
        const [u, v, at] = [dot(s, h) / det, dot(dir, q) / det, dot(f, q) / det];
        if (u >= 0 && v >= 0 && u + v <= 1 && at > 0 && at <= far) out.push({ at, leaves: det < 0, of: this.owner[t]!, n: unit(cross(e, f)) });
      }
    };
    if (this.root) visit(this.root);
    return out.sort((a, b) => a.at - b.at);
  }

  /** Whether a point lies in what the skin closes round, as two of three lines out of it see it. */
  holds(p: V): boolean {
    return [[0.6, 0.48, 0.64], [-0.36, 0.8, -0.48], [0.28, -0.576, 0.768]].filter((d) => this.hits(p, d as V).reduce((n, h) => n + (h.leaves ? 1 : -1), 0) > 0).length > 1;
  }

  /** Metres to the nearest triangle, or `far` when none is nearer. */
  distance(p: V, far: number): number {
    let best = far * far;
    const visit = (b: Node): void => {
      let d = 0;
      for (let a = 0; a < 3; a++) d += Math.max(0, b.min[a]! - p[a]!, p[a]! - b.max[a]!) ** 2;
      if (d >= best) return;
      if (b.halves) return b.halves.forEach(visit);
      for (let i = b.from; i < b.to; i++) {
        const t = this.order[i]!;
        const s = nearestOf([sub(this.corner(t, 0), p), sub(this.corner(t, 1), p), sub(this.corner(t, 2), p)]).p;
        best = Math.min(best, dot(s, s));
      }
    };
    if (this.root) visit(this.root);
    return Math.sqrt(best);
  }
}
