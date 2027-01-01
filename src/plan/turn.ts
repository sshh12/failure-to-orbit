/**
 * THE CORNERS OF A WAY, made into curves that a vehicle can go round. On a paving that is known to be wide enough it cuts a corner as far
 * as the paving goes. Over open ground and water it turns on its own circle, inside the corner or beyond it, and only where that was felt
 * to be free: a ship is not led across the land it has just been led round.
 */
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { away, CORNER, type Xy } from './country';
import type { Mover, Open } from './open';

export interface Point {
  at: Xy;
  p: Vec3;
  /** Of the paving, m; 0: open ground. */
  width: number;
}

const EASE = 10 * DEG;
/** Half of a turn that is as good as turning round. */
const SHARPEST = 80 * DEG;
/** Points of a way closer than this, m, are one. */
const SAME = 0.3;
/** A curve inside a corner begins no further from it than so many times the turning circle: a sharper turn is made beyond it. */
const LONGEST = 4;
/** m a line may leave the straight on which a curve is laid. */
const STRAIGHT = 0.3;

/** m the middle of a vehicle may come off the corner of two ways to its inside. */
const cutOf = (half: number, width: number, own: number): number => (width / Math.cos(half) - own) / 2;

/**
 * Whether a corner is passed without leaving a paving `width` wide by whoever comes to it on the outside, cuts it on the inside and
 * leaves it on the outside again. `radius`: that of the bend itself. Where two ways meet the paving of both is there.
 */
export function rounds(m: Mover, turn: number, radius: number, width: number, meets: boolean): boolean {
  const half = Math.abs(turn) / 2;
  if (half >= SHARPEST) return false;
  const c = Math.cos(half);
  const room = (width - m.width) / 2;
  return Math.max(0, m.radius - radius) * (1 / c - 1) <= room / c + (meets ? cutOf(half, width, m.width) : room);
}

const ahead = (a: Xy, b: Xy): Xy => {
  const l = away(a, b) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
};
const plus = (p: Xy, u: Xy, s: number): Xy => [p[0] + u[0] * s, p[1] + u[1] * s];
const cross = (u: Xy, v: Xy): number => u[0] * v[1] - u[1] * v[0];
const dot = (u: Xy, v: Xy): number => u[0] * v[0] + u[1] * v[1];
const turnOf = (a: Xy, b: Xy, c: Xy): number => {
  const [u, v] = [ahead(a, b), ahead(b, c)];
  return Math.atan2(cross(u, v), dot(u, v));
};

/** The point `s` metres along a line, and how many of the line's points lie before it. */
function along(line: readonly Point[], s: number): { point: Point; passed: number } | null {
  for (let i = 0; i + 1 < line.length; i++) {
    const [a, b] = [line[i]!, line[i + 1]!];
    const l = away(a.at, b.at);
    if (s <= l && l > 0) {
      const t = s / l;
      return { point: { at: plus(a.at, ahead(a.at, b.at), s), p: v3.lerp(a.p, b.p, t), width: Math.min(a.width, b.width) }, passed: i + 1 };
    }
    s -= l;
  }
  return null;
}

/** Points of a circle from one of its points on, by so much of a turn (counter-clockwise above 0). */
function arc(middle: Xy, from: Xy, sweep: number): Xy[] {
  const [x, y] = [from[0] - middle[0], from[1] - middle[1]];
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / EASE));
  return Array.from({ length: n + 1 }, (_, j) => {
    const [c, s] = [Math.cos((sweep * j) / n), Math.sin((sweep * j) / n)];
    return [middle[0] + x * c - y * s, middle[1] + x * s + y * c];
  });
}

/** Round a circle from a place and a heading until it points at another place; null: that lies within the circle. `sense`: 1 left, -1 right. */
function towards(from: Xy, heading: Xy, sense: number, radius: number, to: Xy): Xy[] | null {
  const middle = plus(from, [-heading[1], heading[0]], sense * radius);
  const off = away(middle, to);
  if (off <= radius) return null;
  const leaves = Math.atan2(to[1] - middle[1], to[0] - middle[0]) - sense * Math.acos(radius / off);
  const begins = Math.atan2(from[1] - middle[1], from[0] - middle[0]);
  const sweep = (sense * (leaves - begins)) % (2 * Math.PI);
  return arc(middle, from, sense * (sweep < 0 ? sweep + 2 * Math.PI : sweep));
}

/** A line whose corners a vehicle can go round; null: there is no room for that somewhere. `lay`: a point of open ground as high as that is. */
export function turned(line: readonly Point[], m: Mover, open: Open, lay: (at: Xy) => Vec3): Point[] | null {
  // (The ends are where they were asked for.)
  const [first, last] = [line[0]!, line[line.length - 1]!];
  const pts = [first];
  for (const x of line.slice(1, -1)) if (away(pts[pts.length - 1]!.at, x.at) > SAME) pts.push(x);
  if (pts.length > 1 && away(pts[pts.length - 1]!.at, last.at) <= SAME) pts.pop();
  pts.push(last);

  const out = [pts[0]!];
  /** Where in `out` the last curve ends: the next begins no sooner. */
  let since = 0;
  const free = (curve: readonly Xy[], paved: readonly boolean[] = []): boolean =>
    curve.every((q, j) => j === 0 || (paved[j] && paved[j - 1] ? open.passes(curve[j - 1]!, q) : open.straight(curve[j - 1]!, q) !== null));
  const laid = (curve: readonly Xy[], widths: readonly number[] = []): Point[] => curve.map((at, j) => ({ at, p: lay(at), width: widths[j] ?? 0 }));

  for (let i = 1; i < pts.length - 1; i++) {
    const [before, q, after] = [out[out.length - 1]!, pts[i]!, pts[i + 1]!];
    const turn = turnOf(before.at, q.at, after.at);
    if (Math.abs(turn) <= CORNER) {
      out.push(q);
      continue;
    }
    const half = Math.abs(turn) / 2;
    const behind = [q, ...out.slice(since).reverse()];
    const onward = pts.slice(i);
    const come = Math.min(before.width, q.width);
    const go = Math.min(q.width, after.width);
    /** The curve takes the place of the corner and of what lies beside it, `t` metres to each side. */
    const lies = (curve: readonly Point[], t: number): void => {
      out.length -= along(behind, t)!.passed - 1;
      out.push(...(away(out[out.length - 1]!.at, curve[0]!.at) < SAME ? curve.slice(1) : curve));
      since = out.length - 1;
      i += along(onward, t)!.passed - 1;
    };
    const room = lengthOf(behind);

    if (come > 0 && go > 0) {
      const cut = (2 * Math.max(0, cutOf(Math.min(half, SHARPEST), Math.min(come, go), m.width))) / Math.sin(half);
      const sharp = Math.min(half, SHARPEST);
      let t = Math.min((m.radius * Math.sin(sharp)) / Math.cos(sharp) ** 2, cut, 0.98 * room, 0.49 * toCorner(onward));
      const steps = Math.ceil((2 * half) / EASE);
      let curve: Point[] | null = null;
      for (let tries = 0; tries < 4 && curve === null; tries++) {
        const [a, b] = [along(behind, t)!.point, along(onward, t)!.point];
        const bent = Array.from({ length: steps + 1 }, (_, j): Point => {
          const s = j / steps;
          const at = plus(plus([0, 0], a.at, (1 - s) ** 2), plus(plus([0, 0], q.at, 2 * s * (1 - s)), b.at, s * s), 1);
          return { at, p: v3.lerp(v3.lerp(a.p, q.p, s), v3.lerp(q.p, b.p, s), s), width: q.width };
        });
        if (bent.every((x, j) => j === 0 || open.passes(bent[j - 1]!.at, x.at))) curve = bent;
        else t /= 2;
      }
      if (curve !== null) lies(curve, t);
      else out.push(q);
      continue;
    }

    const [u, v] = [ahead(before.at, q.at), ahead(q.at, after.at)];
    const sense = Math.sign(turn);
    /** The paving on which the whole vehicle still is at a point beside the corner, m. */
    const paving = (p: Xy): number => {
      const d: Xy = [p[0] - q.at[0], p[1] - q.at[1]];
      const on = (width: number, way: Xy, side: number): boolean => width > 0 && dot(d, way) * side >= -1e-6 && Math.abs(cross(d, way)) + m.width / 2 <= width / 2;
      return on(come, u, -1) ? come : on(go, v, 1) ? go : 0;
    };
    const lie = (curve: readonly Xy[]): Point[] | null => {
      const widths = curve.map(paving);
      return free(curve, widths.map((w) => w > 0)) ? laid(curve, widths) : null;
    };

    // Inside the corner, where it is not too sharp and both sides are long and straight enough.
    const t = m.radius * Math.tan(half);
    if (half < SHARPEST && t <= LONGEST * m.radius && t <= room && t <= reach(onward, m)) {
      const [a, b] = [along(behind, t)!.point, along(onward, t)!.point];
      const [from, to] = [plus(q.at, u, -t), plus(q.at, v, t)];
      if (away(a.at, from) < STRAIGHT && away(b.at, to) < STRAIGHT) {
        const curve = lie(arc(plus(from, [-u[1], u[0]], sense * m.radius), from, turn));
        if (curve !== null) {
          curve[0] = { ...a, width: curve[0]!.width };
          curve[curve.length - 1] = { ...b, width: curve[curve.length - 1]!.width };
          lies(curve, t);
          continue;
        }
      }
    }
    // Beyond it, and from there straight on to the next.
    if (go === 0) {
      const way = towards(q.at, u, sense, m.radius, after.at);
      const curve = way && open.straight(way[way.length - 1]!, after.at) !== null ? lie(way) : null;
      if (curve !== null) {
        out.push(...curve);
        since = out.length - 1;
        continue;
      }
    }
    // Or before it, so as to come to it on the heading it is left on.
    if (come === 0) {
      const way = towards(q.at, [-v[0], -v[1]], -sense, m.radius, before.at)?.reverse();
      const held = out.length < 2 || (way && Math.abs(turnOf(out[out.length - 2]!.at, before.at, way[0]!)) <= CORNER);
      const curve = way && held && open.straight(before.at, way[0]!) !== null ? lie(way) : null;
      if (curve !== null) {
        out.push(...curve);
        since = out.length - 1;
        continue;
      }
    }
    // Whoever stands close beside a road comes to it at a slant, further on, and leaves it so.
    const s = 2 * Math.max(m.radius, come === 0 ? room : away(q.at, after.at));
    if (come === 0 && go > 0 && out.length === 1 && s <= toCorner(onward)) {
      const { point, passed } = along(onward, s)!;
      if (open.straight(before.at, point.at) !== null) {
        pts.splice(i--, passed, point);
        continue;
      }
    }
    if (go === 0 && come > 0 && s <= room) {
      const { point, passed } = along(behind, s)!;
      if (open.straight(point.at, after.at) !== null) {
        out.length -= passed - 1;
        pts[i--] = point;
        continue;
      }
    }
    return null;
  }
  if (out.length > 1 && away(out[out.length - 1]!.at, last.at) < SAME) out.pop();
  out.push(last);
  return out;
}

function lengthOf(line: readonly Point[]): number {
  let l = 0;
  for (let i = 1; i < line.length; i++) l += away(line[i - 1]!.at, line[i]!.at);
  return l;
}

/** m to the next corner of a line, or to its end. */
function toCorner(line: readonly Point[]): number {
  let l = 0;
  for (let i = 1; i < line.length; i++) {
    l += away(line[i - 1]!.at, line[i]!.at);
    if (i + 1 < line.length && Math.abs(turnOf(line[i - 1]!.at, line[i]!.at, line[i + 1]!.at)) > CORNER) return l;
  }
  return l;
}

/** m that a curve may take of a line up to its next corner, which has a curve of its own. */
function reach(line: readonly Point[], m: Mover): number {
  const l = toCorner(line);
  const next = along(line, l);
  const i = line.findIndex((x, k) => k > 0 && next !== null && away(x.at, next.point.at) < 1e-6);
  if (i < 1 || i + 1 >= line.length) return l;
  const half = Math.min(SHARPEST, Math.abs(turnOf(line[i - 1]!.at, line[i]!.at, line[i + 1]!.at)) / 2);
  return Math.max(l / 2, l - clamp(m.radius * Math.tan(half), 0, LONGEST * m.radius));
}
