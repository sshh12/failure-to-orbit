/**
 * WHICH FACES OF A THING LOOK INTO ITS ROOMS. A wall is round a room and outside at once, a deck goes on past the door of a cabin:
 * each side of them has its own light, and what is of a room is drawn only while somebody sees into it. So a face is of a room when a
 * straight way leads from before it into the room, and nobody sees it from outside while the doors are shut; what crosses the edge of
 * a room, its panes or its doors is cut there.
 */
import type { FormDef, ZoneDef } from '../../src/core/contracts/form';
import type { Vec3Tuple } from '../../src/core/math/vec3';
import { beforeSocket, PARENT } from '../../src/render/shared/rooms';
import { Nearest, packed, trianglesOf, type Shape } from './shape';

/** A face is at the edge of a room when what lies this far before it is in the room, m. */
const BEFORE = 0.1;
/** A way begins this far before a face, m, and ends so far within a room. */
const OFF = 0.02;
const WITHIN = 0.05;
/** The inner side of a wall is this near to the room it is round, m: a drum's stands off from the boxes its room is made of. */
const BEHIND = 1.2;
/** What is over an edge by less is not cut, m. */
const SLACK = 0.05;
/** The sides of a doorway or a window stand this near to it, m, and so across to it (a cosine). */
const FRAME = 0.3;
const ACROSS = 0.5;
/** Of so many ways outwards from before a face this many have to be free for it to be seen from outside: one may be a chink beside a door. */
const WAYS = 32;
const FREE = 2;
/** Corners of the disc that stands for what is mounted at a socket. */
const ROUND = 16;
/** A side this narrow is not cut at the glass or the door in it, m. */
const THIN = 0.004;
/** So deep is the room behind a part's own door looked for, m. */
const DEEP = 1;

const AXES = [0, 1, 2] as const;
const add = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>, k = 1): Vec3Tuple => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const sub = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): Vec3Tuple => add(a, b, -1);
const dot = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): Vec3Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Readonly<Vec3Tuple>): Vec3Tuple => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const aside = (out: Readonly<Vec3Tuple>): Vec3Tuple => unit(cross(out, Math.abs(out[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]));

interface Box {
  at: Vec3Tuple;
  half: Vec3Tuple;
  /** Its own directions; those of the thing for a box of a zone. */
  axes: readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple];
}
const UPRIGHT: Box['axes'] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

interface Target {
  zone: string;
  boxes: Box[];
  /** Whether what is seen from outside can be of it all the same: it is behind what this thing is mounted on. */
  covered: boolean;
}

/** A doorway or a window: what stands round it has one side before it and one behind. */
interface Frame {
  at: Vec3Tuple;
  way: Vec3Tuple;
  up: Vec3Tuple;
  width: number;
  height: number;
}

const middleOf = ({ pieces }: ZoneDef): Vec3Tuple => pieces[0]!.at;
const boxOf = ({ at, size }: ZoneDef['pieces'][number]): Box => ({ at, half: [size[0] / 2, size[1] / 2, size[2] / 2], axes: UPRIGHT });

/** How far a point is past the sides of a box along its directions, m. */
const over = ({ at, half, axes }: Box, p: Vec3Tuple): number => {
  const o = sub(p, at);
  return Math.hypot(...axes.map((a, i) => Math.max(0, Math.abs(dot(o, a)) - half[i]!)));
};
/** The place in a box nearest to a point, `WITHIN` its sides. */
const into = ({ at, half, axes }: Box, p: Vec3Tuple): Vec3Tuple => {
  const o = sub(p, at);
  return axes.reduce<Vec3Tuple>((q, a, i) => {
    const h = Math.max(0, half[i]! - WITHIN);
    return add(q, a, Math.max(-h, Math.min(h, dot(o, a))));
  }, at);
};

/** Whether the way from one point to another leads through a box. */
function passes({ at, half, axes }: Box, from: Vec3Tuple, to: Vec3Tuple): boolean {
  let [near, far] = [0, 1];
  const [o, d] = [sub(from, at), sub(to, from)];
  axes.forEach((a, i) => {
    const [x, k] = [dot(o, a), dot(d, a) || 1e-9];
    const [s, t] = [(-half[i]! - x) / k, (half[i]! - x) / k];
    near = Math.max(near, Math.min(s, t));
    far = Math.min(far, Math.max(s, t));
  });
  return near < far;
}

function doorwaysOf(form: FormDef): Frame[] {
  const zone = (id: string): ZoneDef | undefined => form.zones.find((z) => z.id === id);
  return form.doors.flatMap((d): Frame[] => {
    const room = zone(d.zoneA) ?? zone(d.zoneB);
    if (!room) return [];
    const middle = add(d.at, d.up, d.height / 2);
    // (No door says which way one goes through it: into the room it is at the edge of.)
    const off = sub(middle, room.pieces.reduce((best, x) => (over(boxOf(x), middle) < over(boxOf(best), middle) ? x : best)).at);
    const level = add(off, d.up, -dot(off, d.up));
    const side = Math.abs(level[0]) > Math.abs(level[1]) && Math.abs(level[0]) > Math.abs(level[2]) ? 0 : Math.abs(level[1]) > Math.abs(level[2]) ? 1 : 2;
    return [{ at: middle, way: AXES.map((a) => (a === side ? Math.sign(level[a]) || 1 : 0)) as Vec3Tuple, up: d.up, width: d.width, height: d.height }];
  });
}

/** A point of a triangle by the shares of its corners; a polygon in it by those of its own. */
type Share = Vec3Tuple;
type Poly = Share[];
const WHOLE: Poly = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** The parts of a polygon before and behind a plane; `s`: how far the corners of its triangle are before it. */
function cut(poly: Poly, s: Vec3Tuple): [before: Poly, behind: Poly] {
  const [before, behind]: [Poly, Poly] = [[], []];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]!;
    const [x, y] = [dot(a, s), dot(b, s)];
    if (x >= 0) before.push(a);
    if (x <= 0) behind.push(a);
    if (x * y < 0) {
      const at = add(a, sub(b, a), x / (x - y));
      before.push(at);
      behind.push(at);
    }
  });
  return [before, behind];
}

interface Corners {
  p: readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple];
  n: Vec3Tuple;
}
const spot = ({ p }: Corners, w: Share): Vec3Tuple => add(add(add([0, 0, 0], p[0], w[0]), p[1], w[1]), p[2], w[2]);
const reachOver = (s: readonly number[]): [low: number, high: number] => [Math.min(...s), Math.max(...s)];

/** A polygon by what of it is before a box and what goes on beside it. */
function atBox(t: Corners, poly: Poly, { at, half, axes }: Box): Poly[] {
  let rest = poly;
  const beside: Poly[] = [];
  for (const [i, a] of axes.entries()) {
    for (const sign of [1, -1]) {
      const s = t.p.map((p) => sign * dot(add(sub(p, at), t.n, BEFORE), a) - half[i]!) as Vec3Tuple;
      const [low, high] = reachOver(rest.map((w) => dot(w, s)));
      if (low > -SLACK) return [poly];
      if (high < SLACK) continue;
      const [out, inside] = cut(rest, s);
      beside.push(out);
      rest = inside;
    }
  }
  return [rest, ...beside];
}

/** The same at a doorway or a window, for what stands round it. */
function atFrame(t: Corners, poly: Poly, { at, way, up, width, height }: Frame): Poly[] {
  if (Math.abs(dot(t.n, way)) > ACROSS) return [poly];
  const s = t.p.map((p) => dot(sub(p, at), way)) as Vec3Tuple;
  const side = cross(up, way);
  const [low, high] = reachOver(poly.map((w) => dot(w, s)));
  const near = poly.every((w) => {
    const o = sub(spot(t, w), at);
    return Math.abs(dot(o, side)) < width / 2 + FRAME && Math.abs(dot(o, up)) < height / 2 + FRAME;
  });
  return near && low < -THIN && high > THIN ? cut(poly, s) : [poly];
}

/** Points in a polygon: its middle, and one towards every corner. */
function spotsOf(t: Corners, poly: Poly): Vec3Tuple[] {
  const middle = poly.reduce<Share>((sum, w) => add(sum, w, 1 / poly.length), [0, 0, 0]);
  return [middle, ...poly.map((w) => add(middle, sub(w, middle), 0.7))].map((w) => add(spot(t, w), t.n, OFF));
}

export class RoomFaces {
  private readonly targets: Target[];
  private readonly frames: Frame[];
  private readonly walls: Nearest;
  private readonly far: number;
  private readonly ways: readonly Vec3Tuple[];

  /** `all`: everything that is there while the doors are shut, in the thing's axes; `glass`: which of its triangles are. */
  constructor(
    private readonly form: FormDef,
    all: Shape,
    glass: (triangle: number) => boolean,
  ) {
    this.targets = form.zones.filter((z) => !z.canopy).map((z) => ({ zone: z.id, boxes: z.pieces.map(boxOf), covered: false }));
    this.frames = [...doorwaysOf(form), ...form.panes.map((pane) => ({ at: pane.at, way: pane.normal, up: pane.up, width: pane.width, height: pane.height }))];
    for (const { at, out, size } of form.sockets) this.frames.unshift({ at, way: out, up: aside(out), width: size, height: size });
    // (The glass is somewhere in the thickness of its wall.)
    const deep = form.panes.map(() => [] as number[]);
    for (let i = 0; i < trianglesOf(all); i++) {
      const middle = glass(i) ? AXES.reduce<Vec3Tuple>((sum, k) => add(sum, AXES.map((a) => all.p[all.index[i * 3 + k]! * 3 + a]!) as Vec3Tuple, 1 / 3), [0, 0, 0]) : null;
      const pane = middle ? this.paneAt(middle) : -1;
      if (pane >= 0) deep[pane]!.push(dot(sub(middle!, form.panes[pane]!.at), form.panes[pane]!.normal));
    }
    form.panes.forEach(({ at, normal }, i) => {
      const d = deep[i]!;
      if (d.length > 0) this.frames[this.frames.length - form.panes.length + i]!.at = add(at, normal, d.reduce((sum, x) => sum + x, 0) / d.length);
    });
    for (const d of form.doors) {
      const lip = form.zones.find((z) => z.id === (d.zoneA === PARENT ? d.zoneB : d.zoneB === PARENT ? d.zoneA : null));
      if (!lip) continue;
      const middle = add(d.at, d.up, d.height / 2);
      const off = sub(middle, middleOf(lip));
      const way = unit(add(off, d.up, -dot(off, d.up)));
      this.targets.push({ zone: PARENT, boxes: [{ at: add(middle, way, DEEP / 2), half: [d.width / 2, DEEP / 2, d.height / 2], axes: [cross(way, d.up), way, d.up] }], covered: true });
    }
    // What is mounted at a socket shuts the hole that is there for it.
    const p = [...all.p];
    const index = [...all.index];
    for (const { at, out, size } of form.sockets) {
      const [u, first] = [aside(out), p.length / 3];
      const v = cross(out, u);
      for (let i = 0; i < ROUND; i++) p.push(...add(add(at, u, (Math.cos((i / ROUND) * 2 * Math.PI) * size) / 2), v, (Math.sin((i / ROUND) * 2 * Math.PI) * size) / 2));
      for (let i = 2; i < ROUND; i++) index.push(first, first + i - 1, first + i);
    }
    this.walls = new Nearest(Float64Array.from(p), index);
    const [lo, hi] = [0, 1].map((k) => AXES.map((a) => all.p.reduce((m, c, i) => (i % 3 !== a ? m : k ? Math.max(m, c) : Math.min(m, c)), k ? -Infinity : Infinity)));
    this.far = Math.hypot(...AXES.map((a) => hi![a]! - lo![a]!)) + 1;
    this.ways = Array.from({ length: WAYS }, (_, i) => {
      const h = (i + 0.5) / WAYS;
      const r = Math.sqrt(1 - h * h);
      return [r * Math.cos(i * 2.399963), r * Math.sin(i * 2.399963), h] as Vec3Tuple;
    });
  }

  /**
   * The triangles of a shape in the thing's axes by the room they look into, PARENT for the one behind its own door and
   * `beforeSocket` for that of what is mounted there; null: seen from outside. Of `glass`: by the room they are a window of.
   */
  split(shape: Shape, glass = false): Map<string | null, Shape> {
    const [p, n, uv, mask] = [[...shape.p], [...shape.n], [...shape.uv], [...shape.mask]];
    const out = new Map<string | null, { index: number[]; material: number[] }>();
    const put = (zone: string | null, index: readonly number[], material: number): void => {
      const list = out.get(zone) ?? { index: [], material: [] };
      out.set(zone, list);
      list.index.push(...index);
      list.material.push(material);
    };
    for (let i = 0; i < trianglesOf(shape); i++) {
      const [a, b, c] = AXES.map((k) => shape.index[i * 3 + k]!) as [number, number, number];
      const corners = [a, b, c].map((v): Vec3Tuple => [shape.p[v * 3]!, shape.p[v * 3 + 1]!, shape.p[v * 3 + 2]!]) as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
      const t: Corners = { p: corners, n: unit(cross(sub(corners[1], corners[0]), sub(corners[2], corners[0]))) };
      const parts = glass ? [{ zone: this.windowOf(t), poly: WHOLE }] : this.partsOf(t);
      if (parts.length === 1) {
        put(parts[0]!.zone, [a, b, c], shape.material[i]!);
        continue;
      }
      for (const { zone, poly } of parts) {
        const first = p.length / 3;
        const mixed = (from: ArrayLike<number>, k: number, w: Share): number[] => Array.from({ length: k }, (_, x) => from[a * k + x]! * w[0] + from[b * k + x]! * w[1] + from[c * k + x]! * w[2]);
        for (const w of poly) {
          p.push(...mixed(shape.p, 3, w));
          n.push(...unit(mixed(shape.n, 3, w) as Vec3Tuple));
          uv.push(...mixed(shape.uv, 2, w));
          mask.push(...mixed(shape.mask, 3, w));
        }
        for (let k = 2; k < poly.length; k++) put(zone, [first, first + k - 1, first + k], shape.material[i]!);
      }
    }
    const all = { p: Float64Array.from(p), n: Float32Array.from(n), uv: Float32Array.from(uv), mask: Float32Array.from(mask) };
    return new Map([...out].map(([zone, { index, material }]) => [zone, packed({ ...all, index: Uint32Array.from(index), material: Uint16Array.from(material) })]));
  }

  /** A triangle by what its parts look into; one that looks into one thing all over is left as it is. */
  private partsOf(t: Corners): { zone: string | null; poly: Poly }[] {
    const near = this.targets.filter(({ boxes }) => boxes.some((b) => this.beside(t, b)));
    if (near.length === 0) return [{ zone: null, poly: WHOLE }];
    let polys = [WHOLE];
    for (const box of near.flatMap((x) => (x.covered ? [] : x.boxes))) polys = polys.flatMap((poly) => atBox(t, poly, box));
    for (const frame of this.frames) polys = polys.flatMap((poly) => atFrame(t, poly, frame));
    const parts = polys.map((poly) => ({ zone: this.roomOf(t, poly, near), poly }));
    return parts.every((x) => x.zone === parts[0]!.zone) ? [{ zone: parts[0]!.zone, poly: WHOLE }] : parts;
  }

  /** Whether a triangle comes near enough to a box for some of it to look into it. */
  private beside({ p }: Corners, { at, half, axes }: Box): boolean {
    return axes.every((a, i) => {
      const [low, high] = reachOver(p.map((x) => dot(sub(x, at), a)));
      return low < half[i]! + BEHIND && high > -half[i]! - BEHIND;
    });
  }

  private roomOf(t: Corners, poly: Poly, near: readonly Target[]): string | null {
    const spots = spotsOf(t, poly);
    let best: Target | null = null;
    let most = 0;
    for (const x of near) {
      const count = spots.filter((s) => this.leads(s, t.n, x.boxes)).length;
      if (count > most) [best, most] = [x, count];
    }
    return best && (best.covered || !spots.some((s) => this.outside(s, t.n, best!.boxes))) ? best.zone : this.inSocket(t, spots[0]!);
  }

  /** What stands round the way through a socket and out into what is mounted there is in the room of that. */
  private inSocket({ n }: Corners, from: Vec3Tuple): string | null {
    const socket = this.form.sockets.find(({ at, out, size }) => {
      const o = sub(from, at);
      const deep = dot(o, out);
      return deep > OFF && deep < DEEP && Math.abs(dot(n, out)) < ACROSS && Math.hypot(...add(o, out, -deep)) < size / 2 && !this.walls.meets(from, add(at, out, deep));
    });
    return socket ? beforeSocket(socket.id) : null;
  }

  /** Whether a straight way leads from a point into one of the boxes that is near. */
  private leads(from: Vec3Tuple, n: Vec3Tuple, boxes: readonly Box[]): boolean {
    return boxes.some((b) => {
      const d = over(b, from);
      if (d > BEHIND) return false;
      return d === 0 || [0, 0.5, 1.5].some((k) => !this.walls.meets(from, into(b, add(from, n, k))));
    });
  }

  /** Whether a point before a face is seen from outside, and not only by looking through the room: there its own opening shows both. */
  private outside(from: Vec3Tuple, n: Vec3Tuple, room: readonly Box[]): boolean {
    const u = aside(n);
    const v = cross(n, u);
    let free = 0;
    for (const [x, y, z] of this.ways) {
      const to = add(add(add(from, u, x * this.far), v, y * this.far), n, z * this.far);
      if (!room.some((b) => passes(b, from, to)) && !this.walls.meets(from, to) && ++free >= FREE) return true;
    }
    return false;
  }

  /** The room a triangle of glass is a window of; null: there is none behind it, as in a lamp. */
  private windowOf(t: Corners): string | null {
    const pane = this.form.panes[this.paneAt(spot(t, [1 / 3, 1 / 3, 1 / 3]))];
    return pane ? pane.zoneA || pane.zoneB : null;
  }

  /** The pane of the form a point of glass is of, by its number; -1: of none. */
  private paneAt(p: Vec3Tuple): number {
    return this.form.panes.findIndex(({ at, normal, up, width, height }) => {
      const o = sub(p, at);
      return Math.abs(dot(o, normal)) < FRAME && Math.abs(dot(o, up)) < height / 2 + SLACK && Math.abs(dot(o, cross(up, normal))) < width / 2 + SLACK;
    });
  }
}
