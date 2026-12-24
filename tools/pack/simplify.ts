/**
 * Fewer triangles for the same picture. `simplified` takes corners away one at a time, the ones that matter least first, and
 * keeps the edges of materials, of the maps on them and of hard bends; `outline` may do anything and makes the few triangles
 * of a thing at the horizon.
 *
 * Both keep to a distance, m, at every step: the triangles carry points of the shape they stand for, and no step is taken
 * that would leave one of them farther than that from what is left, or a new triangle farther than that from the shape.
 */
import { apart2, Nearest, packed, partOf, sightOf, trianglesOf, type Shape } from './shape';

type Corners = readonly [number, number, number];

function apart(at: Float64Array, a: number, b: number): number {
  return Math.sqrt((at[a * 3]! - at[b * 3]!) ** 2 + (at[a * 3 + 1]! - at[b * 3 + 1]!) ** 2 + (at[a * 3 + 2]! - at[b * 3 + 2]!) ** 2);
}

/** Points on a triangle between its corners, as many as it is large. False as soon as `each` says no. */
function between(at: Float64Array, [a, b, c]: Corners, reach: number, each: (x: number, y: number, z: number) => boolean): boolean {
  const long = Math.max(apart(at, a, b), apart(at, b, c), apart(at, c, a));
  if (long < reach * 0.7) return true;
  const n = Math.min(5, Math.max(2, Math.ceil(long / (3 * reach))));
  for (let i = 0; i < n; i++) {
    for (let j = i === 0 ? 1 : 0; i + j <= n && j < n; j++) {
      const [u, v] = [i / n, j / n];
      const w = 1 - u - v;
      if (!each(at[a * 3]! * w + at[b * 3]! * u + at[c * 3]! * v, at[a * 3 + 1]! * w + at[b * 3 + 1]! * u + at[c * 3 + 1]! * v, at[a * 3 + 2]! * w + at[b * 3 + 2]! * u + at[c * 3 + 2]! * v)) return false;
    }
  }
  return true;
}

// ------------------------------------------------------------------------------------------------- welding

/** The place of every vertex: those within `reach` of each other (an edge drawn twice) are one. */
function placesOf(p: Float64Array, reach: number): { of: Uint32Array; count: number } {
  const n = p.length / 3;
  const of = new Uint32Array(n);
  const known = new Map<string, number>();
  let count = 0;
  for (let i = 0; i < n; i++) {
    const c = [0, 1, 2].map((a) => p[i * 3 + a]! / reach);
    const lo = c.map((x) => Math.floor(x - 0.25));
    const hi = c.map((x) => Math.floor(x + 0.25));
    let found = -1;
    for (let k = 0; k < 8 && found < 0; k++) {
      const key = `${k & 1 ? hi[0] : lo[0]},${k & 2 ? hi[1] : lo[1]},${k & 4 ? hi[2] : lo[2]}`;
      found = known.get(key) ?? -1;
    }
    if (found < 0) {
      found = count++;
      known.set(c.map(Math.floor).join(), found);
    }
    of[i] = found;
  }
  return { of, count };
}

/** Which piece each triangle hangs together with. */
function piecesOf(index: Uint32Array, place: Uint32Array, count: number): { of: Uint32Array; count: number } {
  const root = Uint32Array.from({ length: count }, (_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) i = root[i] = root[root[i]!]!;
    return i;
  };
  for (let i = 0; i < index.length; i += 3) {
    const a = find(place[index[i]!]!);
    root[find(place[index[i + 1]!]!)] = a;
    root[find(place[index[i + 2]!]!)] = a;
  }
  const names = new Map<number, number>();
  const of = new Uint32Array(index.length / 3);
  for (let t = 0; t < of.length; t++) {
    const r = find(place[index[t * 3]!]!);
    let k = names.get(r);
    if (k === undefined) names.set(r, (k = names.size));
    of[t] = k;
  }
  return { of, count: names.size };
}

const weldReach = (s: Shape): number => {
  let far = 1e-3;
  for (const x of s.p) far = Math.max(far, Math.abs(x));
  return Math.max(4e-5, far * 2e-6);
};

/** Without the small pieces that lie within `reach` of the rest: a bolt on a flange, a rung close to a wall. */
function withoutTrifles(s: Shape, reach: number): Shape {
  const n = trianglesOf(s);
  const { of: place, count } = placesOf(s.p, weldReach(s));
  const pieces = piecesOf(s.index, place, count);
  if (pieces.count < 2) return s;
  const list = Array.from({ length: pieces.count }, () => ({ tris: [] as number[], lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity], size: 0 }));
  for (let t = 0; t < n; t++) {
    const k = list[pieces.of[t]!]!;
    k.tris.push(t);
    for (let c = 0; c < 3; c++) {
      for (let a = 0; a < 3; a++) {
        const x = s.p[s.index[t * 3 + c]! * 3 + a]!;
        k.lo[a] = Math.min(k.lo[a]!, x);
        k.hi[a] = Math.max(k.hi[a]!, x);
      }
    }
  }
  for (const k of list) k.size = Math.hypot(...k.hi.map((h, a) => h - k.lo[a]!));
  const order = list.map((_, i) => i).sort((a, b) => list[b]!.size - list[a]!.size || a - b);
  const kept: number[] = [];
  // Judged against the larger ones already kept; the tree is made anew as they double.
  let tree: Nearest | null = null;
  let inTree = 0;
  let loose: { tree: Nearest; k: (typeof list)[number] }[] = [];
  const treeOf = (tris: readonly number[]): Nearest => new Nearest(s.p, tris.flatMap((t) => [s.index[t * 3]!, s.index[t * 3 + 1]!, s.index[t * 3 + 2]!]));
  const near = (x: number, y: number, z: number): boolean =>
    (tree !== null && tree.distance(x, y, z, reach * 1.001) <= reach) ||
    loose.some(({ tree: l, k }) => x > k.lo[0]! - reach && x < k.hi[0]! + reach && y > k.lo[1]! - reach && y < k.hi[1]! + reach && z > k.lo[2]! - reach && z < k.hi[2]! + reach && l.distance(x, y, z, reach * 1.001) <= reach);
  for (const i of order) {
    const k = list[i]!;
    const lost =
      kept.length > 0 &&
      k.tris.every((t) => {
        const p = [s.index[t * 3]!, s.index[t * 3 + 1]!, s.index[t * 3 + 2]!] as const;
        return p.every((v) => near(s.p[v * 3]!, s.p[v * 3 + 1]!, s.p[v * 3 + 2]!)) && between(s.p, p, reach, near);
      });
    if (lost) continue;
    for (const t of k.tris) kept.push(t);
    loose.push({ tree: treeOf(k.tris), k });
    if (loose.length > 16 && kept.length > inTree * 1.3) {
      tree = treeOf(kept);
      inTree = kept.length;
      loose = [];
    }
  }
  return kept.length === n ? s : partOf(s, kept.sort((a, b) => a - b));
}

// ------------------------------------------------------------------------------------------------- quadrics

/** Ten sums of squares of distances to planes, and their weight. */
const Q = 11;

function addPlane(q: Float64Array, at: number, a: number, b: number, c: number, d: number, w: number): void {
  q[at]! += w * a * a;
  q[at + 1]! += w * a * b;
  q[at + 2]! += w * a * c;
  q[at + 3]! += w * a * d;
  q[at + 4]! += w * b * b;
  q[at + 5]! += w * b * c;
  q[at + 6]! += w * b * d;
  q[at + 7]! += w * c * c;
  q[at + 8]! += w * c * d;
  q[at + 9]! += w * d * d;
  q[at + 10]! += w;
}

/** Mean distance of a point from the planes of two corners, m. */
function costAt(q: Float64Array, a: number, b: number, x: number, y: number, z: number): number {
  const s = (i: number): number => q[a * Q + i]! + q[b * Q + i]!;
  const e = x * (s(0) * x + 2 * (s(1) * y + s(2) * z + s(3))) + y * (s(4) * y + 2 * (s(5) * z + s(6))) + z * (s(7) * z + 2 * s(8)) + s(9);
  return Math.sqrt(Math.max(0, e) / Math.max(s(10), 1e-30));
}

/** A queue by cost. */
class Heap {
  private readonly cost: number[] = [];
  private readonly item: number[][] = [];
  get size(): number {
    return this.cost.length;
  }
  get least(): number {
    return this.cost[0] ?? Infinity;
  }
  push(cost: number, item: number[]): void {
    let i = this.cost.length;
    this.cost.push(cost);
    this.item.push(item);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (this.cost[up]! <= cost) break;
      this.cost[i] = this.cost[up]!;
      this.item[i] = this.item[up]!;
      i = up;
    }
    this.cost[i] = cost;
    this.item[i] = item;
  }
  pop(): number[] {
    const out = this.item[0]!;
    const cost = this.cost.pop()!;
    const item = this.item.pop()!;
    const n = this.cost.length;
    if (n === 0) return out;
    let i = 0;
    for (;;) {
      let k = 2 * i + 1;
      if (k >= n) break;
      if (k + 1 < n && this.cost[k + 1]! < this.cost[k]!) k++;
      if (this.cost[k]! >= cost) break;
      this.cost[i] = this.cost[k]!;
      this.item[i] = this.item[k]!;
      i = k;
    }
    this.cost[i] = cost;
    this.item[i] = item;
    return out;
  }
}

/** The triangles round each place, as they change, and the points of the shape each of them stands for. */
class Web {
  readonly alive: Uint8Array;
  readonly round: number[][];
  private readonly held: number[][];
  /** Points of the shape, xyz. */
  private readonly points: Float64Array;
  private readonly shape: Nearest;

  constructor(
    /** Corners of the triangles. */
    readonly T: Uint32Array,
    /** Where a corner is: a number into `at`. */
    readonly place: (corner: number) => number,
    readonly at: Float64Array,
    private readonly reach: number,
  ) {
    const n = T.length / 3;
    this.alive = new Uint8Array(n).fill(1);
    this.round = Array.from({ length: at.length / 3 }, () => []);
    this.held = Array.from({ length: n }, () => []);
    const points: number[] = [];
    const taken = new Uint8Array(at.length / 3);
    const point = (t: number, x: number, y: number, z: number): void => {
      this.held[t]!.push(points.length / 3);
      points.push(x, y, z);
    };
    for (let t = 0; t < n; t++) {
      const p = this.places(t);
      if (p[0] === p[1] || p[1] === p[2] || p[2] === p[0]) {
        this.alive[t] = 0;
        continue;
      }
      for (const k of p) {
        this.round[k]!.push(t);
        if (taken[k]) continue;
        taken[k] = 1;
        point(t, at[k * 3]!, at[k * 3 + 1]!, at[k * 3 + 2]!);
      }
      between(at, p, reach, (x, y, z) => (point(t, x, y, z), true));
    }
    this.points = Float64Array.from(points);
    this.shape = new Nearest(at.slice(), Uint32Array.from(this.left().flatMap((t) => this.places(t))));
  }

  places(t: number): [number, number, number] {
    return [this.place(this.T[t * 3]!), this.place(this.T[t * 3 + 1]!), this.place(this.T[t * 3 + 2]!)];
  }

  neighbours(a: number): Set<number> {
    const out = new Set<number>();
    for (const t of this.round[a]!) for (const k of this.places(t)) if (k !== a) out.add(k);
    return out;
  }

  left(): number[] {
    const out: number[] = [];
    for (let t = 0; t < this.alive.length; t++) if (this.alive[t]) out.push(t);
    return out;
  }

  /** Unit normal and area. */
  normal([a, b, c]: Corners): [number, number, number, number] {
    const { at } = this;
    const [ex, ey, ez] = [at[b * 3]! - at[a * 3]!, at[b * 3 + 1]! - at[a * 3 + 1]!, at[b * 3 + 2]! - at[a * 3 + 2]!];
    const [fx, fy, fz] = [at[c * 3]! - at[a * 3]!, at[c * 3 + 1]! - at[a * 3 + 1]!, at[c * 3 + 2]! - at[a * 3 + 2]!];
    const [x, y, z] = [ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx];
    const l = Math.sqrt(x * x + y * y + z * z);
    return l > 0 ? [x / l, y / l, z / l, l / 2] : [0, 0, 0, 0];
  }

  apart(a: number, b: number): number {
    return apart(this.at, a, b);
  }

  /** Has a triangle become a line? It would lie where it should and not be seen. */
  shrunk(was: number, is: number, [a, b, c]: Corners): boolean {
    const long = Math.max(this.apart(a, b), this.apart(b, c), this.apart(c, a));
    return is <= 0 || is < Math.min(long * this.reach * 0.05, was / 4);
  }

  /**
   * May the triangles `was` become the triangles `now` (each with the places of its corners as they will be)? If so the
   * points go over to them.
   */
  hand(was: readonly number[], now: readonly { t: number; p: Corners }[]): boolean {
    const { at, reach, points } = this;
    const corners = now.map(({ p }) => p.map((k) => k * 3));
    const moved: number[] = [];
    for (const t of was) {
      for (const i of this.held[t]!) {
        let best = Infinity;
        let whose = -1;
        for (let k = 0; k < corners.length; k++) {
          const c = corners[k]!;
          const d = apart2(points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!, at, c[0]!, c[1]!, c[2]!);
          if (d < best) {
            best = d;
            whose = k;
          }
        }
        if (best > reach * reach) return false;
        moved.push(i, whose);
      }
    }
    for (const { p } of now) if (!between(at, p, reach, (x, y, z) => this.shape.distance(x, y, z, reach * 1.001) <= reach)) return false;
    for (const t of was) this.held[t] = [];
    for (let i = 0; i < moved.length; i += 2) this.held[now[moved[i + 1]!]!.t]!.push(moved[i]!);
    return true;
  }
}

/** A plane's share in the costs of its corners. */
function planesOf(web: Web, pull: number): Float64Array {
  const { at } = web;
  const q = new Float64Array((at.length / 3) * Q);
  for (const t of web.left()) {
    const p = web.places(t);
    const [x, y, z, area] = web.normal(p);
    const d = -(x * at[p[0] * 3]! + y * at[p[0] * 3 + 1]! + z * at[p[0] * 3 + 2]!);
    for (const k of p) {
      addPlane(q, k * Q, x, y, z, d, area);
      for (let a = 0; a < 3 && pull > 0; a++) addPlane(q, k * Q, a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0, -at[k * 3 + a]!, area * pull);
    }
  }
  return q;
}

// ------------------------------------------------------------------------------------------- corner by corner

/** Cosine a normal may turn by when its corner goes, where that is large enough to be seen. */
const BEND = 0.6;
/** Cosine a face may turn by. */
const TURN = 0.25;
const TURN_SHORT = -0.1;

/** Take corners away as long as it cannot be told. */
function thinned(s: Shape, reach: number): Shape {
  const { of: place, count } = placesOf(s.p, weldReach(s));
  const V = s.p.length / 3;
  // Corners that are the same in every respect are one.
  const same = new Map<string, number>();
  const corner = new Uint32Array(s.index.length);
  const vertex: number[] = [];
  const looks = Array.from({ length: V }, (_, v) => `${place[v]}|${[0, 1, 2].map((a) => Math.round(s.n[v * 3 + a]! * 40)).join()}|${[0, 1].map((a) => Math.round(s.uv[v * 2 + a]! * 2000)).join()}`);
  for (let i = 0; i < corner.length; i++) {
    const v = s.index[i]!;
    const k = `${looks[v]}|${s.material[(i / 3) | 0]}`;
    let c = same.get(k);
    if (c === undefined) {
      same.set(k, (c = same.size));
      vertex.push(v);
    }
    corner[i] = c;
  }
  const at = new Float64Array(count * 3);
  for (let v = 0; v < V; v++) for (let a = 0; a < 3; a++) at[place[v]! * 3 + a] = s.p[v * 3 + a]!;
  const home = Uint32Array.from(vertex, (v) => place[v]!);
  const web = new Web(corner, (c) => home[c]!, at, reach);
  const q = planesOf(web, 0);

  /** Places on an open edge, and those edges; an edge where the look changes is held in place by a plane across it. */
  const rim = new Set<number>();
  const onRim = new Uint8Array(count);
  const nameOf = (a: number, b: number): number => Math.min(a, b) * count + Math.max(a, b);
  const wall = (t: number, a: number, b: number): void => {
    const [x, y, z] = web.normal(web.places(t));
    const d = [0, 1, 2].map((k) => at[b * 3 + k]! - at[a * 3 + k]!);
    const m = [d[1]! * z - d[2]! * y, d[2]! * x - d[0]! * z, d[0]! * y - d[1]! * x];
    const l = Math.hypot(...m);
    if (l === 0) return;
    const [mx, my, mz] = m.map((c) => c / l) as [number, number, number];
    const h = -(mx * at[a * 3]! + my * at[a * 3 + 1]! + mz * at[a * 3 + 2]!);
    for (const k of [a, b]) addPlane(q, k * Q, mx, my, mz, h, Math.hypot(...d) ** 2);
  };
  const edges = new Map<number, { t: number; a: number; b: number; ca: number; cb: number; n: number }>();
  for (const t of web.left()) {
    const p = web.places(t);
    for (let i = 0; i < 3; i++) {
      const [a, b] = [p[i]!, p[(i + 1) % 3]!];
      const [ca, cb] = [corner[t * 3 + i]!, corner[t * 3 + ((i + 1) % 3)]!];
      const e = edges.get(nameOf(a, b));
      if (!e) {
        edges.set(nameOf(a, b), { t, a, b, ca, cb, n: 1 });
        continue;
      }
      e.n++;
      if (a === e.b ? ca === e.cb && cb === e.ca : ca === e.ca && cb === e.cb) continue;
      wall(t, a, b);
      wall(e.t, e.a, e.b);
    }
  }
  for (const [name, e] of edges) {
    if (e.n !== 1) continue;
    wall(e.t, e.a, e.b);
    rim.add(name);
    onRim[e.a] = onRim[e.b] = 1;
  }

  const stamp = new Uint32Array(count);
  const gone = new Uint8Array(count);
  const heap = new Heap();
  const offer = (a: number, b: number): void => {
    const cost = costAt(q, a, b, at[b * 3]!, at[b * 3 + 1]!, at[b * 3 + 2]!) + 1e-3 * web.apart(a, b);
    if (cost <= reach) heap.push(cost, [a, b, stamp[a]!, stamp[b]!]);
  };

  /** Move the corner a onto b if nothing tears, folds or turns over. */
  const take = (a: number, b: number): boolean => {
    const to = new Map<number, number>();
    let shared = 0;
    const around = web.round[a]!;
    for (const t of around) {
      const p = web.places(t);
      const ib = p.indexOf(b);
      if (ib < 0) continue;
      shared++;
      to.set(corner[t * 3 + p.indexOf(a)]!, corner[t * 3 + ib]!);
    }
    if (shared === 0 || (onRim[a] && !rim.has(nameOf(a, b)))) return false;
    // A step too short to be seen may carry a seam or a bend along with it.
    const short = web.apart(a, b) < reach;
    if (!short) {
      for (const [ca, cb] of to) {
        const [u, v] = [vertex[ca]! * 3, vertex[cb]! * 3];
        if (s.n[u]! * s.n[v]! + s.n[u + 1]! * s.n[v + 1]! + s.n[u + 2]! * s.n[v + 2]! < BEND) return false;
      }
    }
    const mine = web.neighbours(a);
    let common = 0;
    for (const k of web.neighbours(b)) if (mine.has(k)) common++;
    if (common > shared) return false;
    const now: { t: number; i: number; p: [number, number, number] }[] = [];
    for (const t of around) {
      const p = web.places(t);
      if (p.includes(b)) continue;
      const i = p.indexOf(a);
      if (!short && !to.has(corner[t * 3 + i]!)) return false;
      const was = web.normal(p);
      p[i] = b;
      const is = web.normal(p);
      if (was[0] * is[0] + was[1] * is[1] + was[2] * is[2] < (short ? TURN_SHORT : TURN) || web.shrunk(was[3], is[3], p)) return false;
      now.push({ t, i, p });
    }
    if (now.length === 0 || !web.hand(around, now)) return false;
    for (const t of around) {
      const p = web.places(t);
      if (p.includes(b)) {
        web.alive[t] = 0;
        for (const k of p) if (k !== a) web.round[k] = web.round[k]!.filter((x) => x !== t);
      }
    }
    for (const { t, i, p } of now) {
      for (const k of p) if (onRim[a] && k !== b && rim.delete(nameOf(a, k))) rim.add(nameOf(b, k));
      const c = corner[t * 3 + i]!;
      // (One that has no like on b goes there as it is.)
      if (to.has(c)) corner[t * 3 + i] = to.get(c)!;
      else home[c] = b;
      web.round[b]!.push(t);
    }
    web.round[a] = [];
    gone[a] = 1;
    for (let i = 0; i < Q; i++) q[b * Q + i]! += q[a * Q + i]!;
    stamp[b]!++;
    return true;
  };

  // What was refused may go once its surroundings have: again, until little changes.
  for (let pass = 0, taken = count; pass < 5 && taken > count / 200; pass++) {
    taken = 0;
    for (let a = 0; a < count; a++) if (!gone[a]) for (const b of web.neighbours(a)) offer(a, b);
    while (heap.size > 0) {
      const [a, b, sa, sb] = heap.pop() as [number, number, number, number];
      if (gone[a] || gone[b] || stamp[a] !== sa || stamp[b] !== sb || !take(a, b)) continue;
      taken++;
      for (const c of web.neighbours(b)) {
        offer(b, c);
        offer(c, b);
      }
    }
  }
  const left = web.left();
  const pick = (from: Float32Array, k: number): Float32Array => Float32Array.from({ length: vertex.length * k }, (_, i) => from[vertex[(i / k) | 0]! * k + (i % k)]!);
  const p = Float64Array.from({ length: vertex.length * 3 }, (_, i) => at[home[(i / 3) | 0]! * 3 + (i % 3)]!);
  return packed({ p, n: pick(s.n, 3), uv: pick(s.uv, 2), mask: pick(s.mask, 3), index: Uint32Array.from(left.flatMap((t) => [...corner.subarray(t * 3, t * 3 + 3)])), material: Uint16Array.from(left, (t) => s.material[t]!) });
}

/** What of a shape can be seen, on a picture of `side` pixels. `open`: which materials hide nothing: gratings, fences, markings. */
export function visible(s: Shape, side: number, twoSided: (material: number) => boolean, open: (material: number) => boolean = () => false): Shape {
  const seen = sightOf(s, side, twoSided);
  const solid = [...s.material.keys()].filter((t) => !open(s.material[t]!));
  if (solid.length < seen.length) sightOf(partOf(s, solid), side, twoSided).forEach((n, i) => void (seen[solid[i]!] = n));
  const keep: number[] = [];
  for (let t = 0; t < seen.length; t++) if (seen[t]! > 0) keep.push(t);
  return keep.length === seen.length ? s : partOf(s, keep);
}

/** The same shape with as few triangles as stay within `reach` of it, m, both ways. */
export function simplified(s: Shape, reach: number): Shape {
  if (trianglesOf(s) === 0) return s;
  return thinned(withoutTrifles(s, reach * 0.4), reach * 0.6);
}

// ------------------------------------------------------------------------------------------------ the outline

/** Normals of corners whose faces meet at less than this are one. */
const CREASE = Math.cos((50 * Math.PI) / 180);

/**
 * The outline of a thing within `reach` of it, with at most `most` triangles if that can be: whatever is close together grows
 * together. Texture coordinates are lost: it is drawn with the mean of its maps.
 */
export function outline(full: Shape, reach: number, most: number): Shape {
  if (trianglesOf(full) === 0) return full;
  const s = withoutTrifles(full, reach * 0.4);
  const near = reach * 0.6;
  const { of: place, count } = placesOf(s.p, weldReach(s));
  const at = new Float64Array(count * 3);
  const mask = new Float64Array(count * 4);
  for (let v = 0; v < place.length; v++) {
    for (let a = 0; a < 3; a++) at[place[v]! * 3 + a] = s.p[v * 3 + a]!;
    for (let a = 0; a < 3; a++) mask[place[v]! * 4 + a]! += s.mask[v * 3 + a]!;
    mask[place[v]! * 4 + 3]!++;
  }
  const web = new Web(Uint32Array.from(s.index, (v) => place[v]!), (c) => c, at, near);
  // A slight pull to where it is: along a flat face and along a thin bar the planes say nothing.
  const q = planesOf(web, 0.01);
  const stamp = new Uint32Array(count);
  const gone = new Uint8Array(count);
  const target: [number, number, number] = [0, 0, 0];
  /** The best place for both, into `target`, and what it costs. */
  const best = (a: number, b: number): number => {
    const m = (i: number): number => q[a * Q + i]! + q[b * Q + i]!;
    const [xx, xy, xz, xd, yy, yz, yd, zz, zd] = [m(0), m(1), m(2), m(3), m(4), m(5), m(6), m(7), m(8)];
    const c0 = yy * zz - yz * yz;
    const c1 = xz * yz - xy * zz;
    const c2 = xy * yz - xz * yy;
    const det = xx * c0 + xy * c1 + xz * c2;
    const long = web.apart(a, b);
    target[0] = -(c0 * xd + c1 * yd + c2 * zd) / det;
    target[1] = -(c1 * xd + (xx * zz - xz * xz) * yd + (xy * xz - xx * yz) * zd) / det;
    target[2] = -(c2 * xd + (xy * xz - xx * yz) * yd + (xx * yy - xy * xy) * zd) / det;
    const mid = (k: number): number => (at[a * 3 + k]! + at[b * 3 + k]!) / 2;
    const off = Math.hypot(target[0] - mid(0), target[1] - mid(1), target[2] - mid(2));
    if (!(off <= long)) for (let k = 0; k < 3; k++) target[k] = mid(k);
    return costAt(q, a, b, target[0], target[1], target[2]) + 0.02 * long;
  };
  const heap = new Heap();
  const offer = (a: number, b: number): void => {
    const cost = best(a, b);
    heap.push(cost, [a, b, stamp[a]!, stamp[b]!, target[0], target[1], target[2]]);
  };
  let left = web.left().length;

  const offerAll = (): void => {
    const cell = (k: number, a: number): number => Math.floor(at[k * 3 + a]! / near);
    const cells = new Map<string, number[]>();
    for (let k = 0; k < count; k++) {
      if (gone[k] || web.round[k]!.length === 0) continue;
      const name = `${cell(k, 0)},${cell(k, 1)},${cell(k, 2)}`;
      const list = cells.get(name);
      if (list) list.push(k);
      else cells.set(name, [k]);
    }
    for (let k = 0; k < count; k++) {
      if (gone[k] || web.round[k]!.length === 0) continue;
      const close: { o: number; d: number }[] = [];
      for (let i = 0; i < 27; i++) {
        for (const o of cells.get(`${cell(k, 0) + (i % 3) - 1},${cell(k, 1) + (((i / 3) | 0) % 3) - 1},${cell(k, 2) + ((i / 9) | 0) - 1}`) ?? []) {
          if (o > k && web.apart(k, o) < near) close.push({ o, d: web.apart(k, o) });
        }
      }
      for (const { o } of close.sort((x, y) => x.d - y.d).slice(0, 6)) offer(k, o);
      for (const o of web.neighbours(k)) if (o > k) offer(k, o);
    }
  };

  const take = (a: number, b: number, to: readonly [number, number, number]): boolean => {
    const round = [...new Set([...web.round[a]!, ...web.round[b]!])];
    const was = round.map((t) => web.normal(web.places(t)));
    const old = [0, 1, 2].map((k) => at[b * 3 + k]!);
    for (let k = 0; k < 3; k++) at[b * 3 + k] = to[k]!;
    const faces = new Set<string>();
    const now: { t: number; p: [number, number, number] }[] = [];
    let fits = true;
    round.forEach((t, i) => {
      const p = web.places(t).map((k) => (k === a ? b : k)) as [number, number, number];
      if (p[0] === p[1] || p[1] === p[2] || p[2] === p[0]) return;
      const low = p.indexOf(Math.min(...p));
      const name = `${p[low]},${p[(low + 1) % 3]},${p[(low + 2) % 3]}`;
      if (faces.has(name)) return;
      faces.add(name);
      const n = web.normal(p);
      // Nothing may turn its back.
      if (n[0] * was[i]![0] + n[1] * was[i]![1] + n[2] * was[i]![2] < TURN_SHORT || web.shrunk(was[i]![3], n[3], p)) fits = false;
      now.push({ t, p });
    });
    if (!fits || now.length === 0 || !web.hand(round, now)) {
      for (let k = 0; k < 3; k++) at[b * 3 + k] = old[k]!;
      return false;
    }
    const stays = new Set(now.map((x) => x.t));
    for (const t of round) {
      if (stays.has(t)) continue;
      web.alive[t] = 0;
      left--;
      for (const k of web.places(t)) web.round[k] = web.round[k]!.filter((x) => x !== t);
    }
    for (const { t, p } of now) web.T.set(p, t * 3);
    web.round[b] = [...stays];
    web.round[a] = [];
    for (let c = 0; c < 4; c++) mask[b * 4 + c]! += mask[a * 4 + c]!;
    for (let i = 0; i < Q; i++) q[b * Q + i]! += q[a * Q + i]!;
    gone[a] = 1;
    stamp[b]!++;
    return true;
  };

  for (let pass = 0, was = Infinity; pass < 8 && left > most && left < was; pass++) {
    was = left;
    offerAll();
    while (left > most && heap.size > 0) {
      const [a, b, sa, sb, x, y, z] = heap.pop() as [number, number, number, number, number, number, number];
      if (gone[a] || gone[b] || stamp[a] !== sa || stamp[b] !== sb || !take(a, b, [x, y, z])) continue;
      for (const c of web.neighbours(b)) offer(b, c);
    }
    while (heap.size > 0) heap.pop();
  }
  return shaded(web, mask, s);
}

/** Vertices for faces that only know where their corners are: a normal over the faces that meet softly. */
function shaded(web: Web, mask: Float64Array, s: Shape): Shape {
  const { at } = web;
  const tris = web.left();
  const face = new Map<number, number[]>();
  for (const t of tris) {
    const [a, b, c] = web.places(t);
    const e = [0, 1, 2].map((k) => at[b * 3 + k]! - at[a * 3 + k]!);
    const f = [0, 1, 2].map((k) => at[c * 3 + k]! - at[a * 3 + k]!);
    face.set(t, [e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!]);
  }
  const p: number[] = [];
  const n: number[] = [];
  const m: number[] = [];
  const index: number[] = [];
  const known = new Map<string, number>();
  for (const t of tris) {
    const mine = face.get(t)!;
    const l = Math.hypot(...mine) || 1;
    for (const k of web.places(t)) {
      const sum = [0, 0, 0];
      for (const o of web.round[k]!) {
        const f = face.get(o)!;
        const lo = Math.hypot(...f) || 1;
        if ((mine[0]! * f[0]! + mine[1]! * f[1]! + mine[2]! * f[2]!) / (l * lo) >= CREASE) f.forEach((x, a) => (sum[a]! += x));
      }
      const ls = Math.hypot(...sum) || 1;
      const unit = sum.map((x) => x / ls);
      const name = `${k}|${unit.map((x) => Math.round(x * 100)).join()}|${s.material[t]}`;
      let v = known.get(name);
      if (v === undefined) {
        known.set(name, (v = known.size));
        p.push(at[k * 3]!, at[k * 3 + 1]!, at[k * 3 + 2]!);
        n.push(...unit);
        const w = Math.max(mask[k * 4 + 3]!, 1);
        m.push(mask[k * 4]! / w, mask[k * 4 + 1]! / w, mask[k * 4 + 2]! / w);
      }
      index.push(v);
    }
  }
  return packed({ p: Float64Array.from(p), n: Float32Array.from(n), uv: new Float32Array((p.length / 3) * 2), mask: Float32Array.from(m), index: Uint32Array.from(index), material: Uint16Array.from(tris, (t) => s.material[t]!) });
}
