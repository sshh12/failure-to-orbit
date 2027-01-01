/**
 * A LINE THAT IS FOLLOWED, by whatever turns no shorter than so many metres: how to come from one place and heading to another on circles
 * and straight lines, how fast each place of a line may be passed, and what of it somebody who steers along it is to look at next. Numbers
 * in, numbers out: no craft and no ground. Angles counter-clockwise from the first axis, rad; `p`, `at`: m along a line.
 */
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';

export type Flat = readonly [x: number, y: number];
export interface Pose {
  at: Flat;
  th: number;
}

/** A piece of a manoeuvre: the wheel straight (0), to the left (1) or to the right (-1), m long, and backwards or not. */
export interface Move {
  sense: -1 | 0 | 1;
  length: number;
  back: boolean;
}
/** A pose on the way, and whether one comes to it backwards. */
export interface Spot extends Pose {
  back: boolean;
}

const TURN = 2 * Math.PI;
const whole = (a: number): number => {
  const x = a % TURN;
  // (A hair less than a whole turn is none at all.)
  return x < 0 ? (x > -1e-9 ? 0 : x + TURN) : x > TURN - 1e-9 ? 0 : x;
};
/** An angle between -pi and pi. */
export const signed = (a: number): number => {
  const x = whole(a);
  return x > Math.PI ? x - TURN : x;
};
/** Between two points of a circle, rad. */
const EASE = (10 * Math.PI) / 180;

/** Every shortest way of its kind from one pose to another, ahead all along, the wheel over or straight: two turns with a line or a third turn between them. */
export function curves(from: Pose, to: Pose, radius: number): Move[][] {
  const [x, y] = [(to.at[0] - from.at[0]) / radius, (to.at[1] - from.at[1]) / radius];
  const d = Math.hypot(x, y);
  const th = Math.atan2(y, x);
  const [a, b] = [whole(from.th - th), whole(to.th - th)];
  const [sa, sb, ca, cb, c] = [Math.sin(a), Math.sin(b), Math.cos(a), Math.cos(b), Math.cos(a - b)];
  const out: Move[][] = [];
  const add = (one: -1 | 1, t: number, middle: -1 | 0 | 1, p: number, two: -1 | 1, q: number): void => {
    out.push([{ sense: one, length: t * radius, back: false }, { sense: middle, length: p * radius, back: false }, { sense: two, length: q * radius, back: false }].filter((m) => m.length > 1e-6) as Move[]);
  };
  const line = (square: number, then: (p: number) => void): void => void (square >= 0 && then(Math.sqrt(square)));
  line(2 + d * d - 2 * c + 2 * d * (sa - sb), (p) => {
    const u = Math.atan2(cb - ca, d + sa - sb);
    add(1, whole(u - a), 0, p, 1, whole(b - u));
  });
  line(2 + d * d - 2 * c + 2 * d * (sb - sa), (p) => {
    const u = Math.atan2(ca - cb, d - sa + sb);
    add(-1, whole(a - u), 0, p, -1, whole(u - b));
  });
  line(d * d - 2 + 2 * c + 2 * d * (sa + sb), (p) => {
    const u = Math.atan2(-ca - cb, d + sa + sb) - Math.atan2(-2, p);
    add(1, whole(u - a), 0, p, -1, whole(u - b));
  });
  line(d * d - 2 + 2 * c - 2 * d * (sa + sb), (p) => {
    const u = Math.atan2(ca + cb, d - sa - sb) - Math.atan2(2, p);
    add(-1, whole(a - u), 0, p, 1, whole(b - u));
  });
  for (const one of [-1, 1] as const) {
    const u = (6 - d * d + 2 * c - 2 * one * d * (sa - sb)) / 8;
    if (Math.abs(u) > 1) continue;
    const p = TURN - Math.acos(u);
    const t = whole(one * (Math.atan2(one * (cb - ca), d + one * (sa - sb)) - a) + p / 2);
    add(one, t, one === 1 ? -1 : 1, p, one, whole(one * (b - a) - t + p));
  }
  return out;
}

/** The same gone backwards all along. */
export const curvesBack = (from: Pose, to: Pose, radius: number): Move[][] =>
  // (Who goes backwards with the wheel to the left goes as one who looks the other way goes ahead with it to the right.)
  curves({ ...from, th: from.th + Math.PI }, { ...to, th: to.th + Math.PI }, radius).map((moves) => moves.map(({ sense, length }) => ({ sense: -sense as Move['sense'], length, back: true })));

/** Where one comes to on the way, from the first pose on: the ends of straight pieces, and points enough of each circle. */
export function spotsOf(from: Pose, moves: readonly Move[], radius: number): Spot[] {
  const out: Spot[] = [{ ...from, back: moves[0]?.back ?? false }];
  let { at, th } = from;
  for (const { sense, length, back } of moves) {
    const way = back ? -1 : 1;
    const n = sense === 0 ? 1 : Math.max(1, Math.ceil(length / radius / EASE));
    const step = length / n;
    const turn = (sense * way * step) / radius;
    for (let i = 0; i < n; i++) {
      // (The chord of an arc, along the heading in its middle.)
      const chord = sense === 0 ? step : 2 * radius * Math.sin(step / radius / 2);
      const along = th + turn / 2;
      at = [at[0] + way * chord * Math.cos(along), at[1] + way * chord * Math.sin(along)];
      th += turn;
      out.push({ at, th, back });
    }
  }
  return out;
}

/** What comes to a pose is what sets out from it, seen backwards: the same places with the heads turned round. */
export const reversed = (spots: readonly Spot[]): Spot[] => spots.map(({ at, th }, i) => ({ at, th: th + Math.PI, back: spots[i + 1]?.back ?? spots[i]!.back })).reverse();

export const lengthOf = (moves: readonly Move[]): number => moves.reduce((sum, m) => sum + m.length, 0);

// ------------------------------------------------------------------------------------------------ along a line

export interface Track {
  points: readonly Vec3[];
  /** m from its beginning to each of them. */
  at: readonly number[];
  /** m/s at each. */
  speeds: readonly number[];
}

export function trackOf(points: readonly Vec3[], speeds: readonly number[]): Track {
  const at = [0];
  for (let i = 1; i < points.length; i++) at.push(at[i - 1]! + v3.dist(points[i - 1]!, points[i]!));
  return { points, at, speeds };
}

export const endOf = ({ at }: Track): number => at[at.length - 1]!;

/** The stretch of a line that a place of it lies on. */
function legAt({ at }: Track, s: number): number {
  let i = 0;
  while (i < at.length - 2 && at[i + 1]! <= s) i++;
  return i;
}

/** A place of a line, and how fast it is passed. */
export function placeOn(track: Track, s: number): { p: Vec3; speed: number } {
  const i = legAt(track, s);
  const [from, to] = [track.at[i]!, track.at[i + 1]!];
  const t = to > from ? clamp((s - from) / (to - from), 0, 1) : 0;
  return { p: v3.lerp(track.points[i]!, track.points[i + 1]!, t), speed: track.speeds[i]! + (track.speeds[i + 1]! - track.speeds[i]!) * t };
}

/** The place of a line between `from` and `to` m along it that is nearest to a point seen from above, and how far beside it that lies. */
export function nearestOn(track: Track, p: Vec3, from = 0, to = Infinity): { at: number; off: number } {
  const up = v3.normalize(p);
  let best = { at: from, off: Infinity };
  for (let i = legAt(track, from); i < track.points.length - 1 && track.at[i]! <= to; i++) {
    const [a, b] = [track.points[i]!, track.points[i + 1]!];
    const d = v3.reject(v3.sub(b, a), up);
    const e = v3.reject(v3.sub(p, a), up);
    const t = clamp(v3.dot(d, e) / Math.max(v3.lenSq(d), 1e-12), 0, 1);
    const at = clamp(track.at[i]! + t * (track.at[i + 1]! - track.at[i]!), from, to);
    const off = v3.len(v3.addScaled(e, d, -t));
    if (off < best.off - 1e-6) best = { at, off };
  }
  return best;
}

/** What bounds the speed on a line: m/s^2 to the side in its bends, and for slowing down; m/s at its end. `last`: over so many m before that, no faster than so much, and slowing down more gently. */
export interface Pace {
  side: number;
  slow: number;
  end: number;
  last?: { over: number; most: number; slow: number };
}

/** Points of a line lie no farther apart than this, m, while its speeds are worked out, and ever closer before its end. */
const CLOSE = 10;
const CLOSEST = 0.5;
/** m of a line over which its bend is taken. */
const BEND = 8;
/** What of a line may be left out: m beside it, m over or under it, and share of the speed. */
const ASIDE = 0.04;
const HIGH = 0.4;
const SHARE = 0.07;

/** A line with the speed at every place: at most `most` there, slower in bends and before them, and with no more points than it takes. */
export function pacedOn(points: readonly Vec3[], most: readonly number[], { side, slow, end, last }: Pace): Track {
  const line: Vec3[] = [points[0]!];
  const cap: number[] = [most[0]!];
  const whole = trackOf(points, most);
  const all = endOf(whole);
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [whole.at[i - 1]!, whole.at[i]!];
    for (let s = a; s < b; ) {
      const step = clamp((all - s) / 2, CLOSEST, CLOSE);
      s = s + 1.5 * step > b ? b : s + step;
      line.push(s === b ? points[i]! : v3.lerp(points[i - 1]!, points[i]!, (s - a) / (b - a)));
      cap.push(Math.min(most[i - 1]!, most[i]!));
    }
  }
  const { at } = trackOf(line, cap);
  const turns = line.map((p, i) => (i === 0 || i === line.length - 1 ? 0 : bendAt(line[i - 1]!, p, line[i + 1]!)));
  for (let i = 1, low = 1, high = 0, sum = 0; i < line.length - 1; i++) {
    while (high + 1 < line.length - 1 && at[high + 1]! <= at[i]! + BEND / 2) sum += turns[++high]!;
    while (at[low]! < at[i]! - BEND / 2) sum -= turns[low++]!;
    cap[i] = Math.min(cap[i]!, Math.sqrt((side * BEND) / Math.max(sum, 1e-9)));
  }
  cap[line.length - 1] = Math.min(cap[line.length - 1]!, end);
  for (let i = line.length - 1; last && i >= 0 && at[line.length - 1]! - at[i]! <= last.over; i--) cap[i] = Math.min(cap[i]!, last.most, Math.sqrt(end ** 2 + 2 * last.slow * (at[line.length - 1]! - at[i]!)));
  for (let i = line.length - 2; i >= 0; i--) cap[i] = Math.min(cap[i]!, Math.sqrt(cap[i + 1]! ** 2 + 2 * slow * (at[i + 1]! - at[i]!)));
  return thinned(line, cap);
}

const bendAt = (a: Vec3, b: Vec3, c: Vec3): number => {
  const up = v3.normalize(b);
  return v3.angle(v3.reject(v3.sub(b, a), up), v3.reject(v3.sub(c, b), up));
};

/** The same line, within what may be left out of it. */
function thinned(line: readonly Vec3[], speeds: readonly number[]): Track {
  const keep = new Uint8Array(line.length);
  keep[0] = keep[line.length - 1] = 1;
  const stack: [number, number][] = [[0, line.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const d = v3.sub(line[b]!, line[a]!);
    const up = v3.normalize(line[a]!);
    const over = Math.max(v3.lenSq(d), 1e-12);
    let [worst, at] = [1, -1];
    for (let i = a + 1; i < b; i++) {
      const e = v3.sub(line[i]!, line[a]!);
      const t = clamp(v3.dot(e, d) / over, 0, 1);
      const off = v3.addScaled(e, d, -t);
      const high = v3.dot(off, up);
      const told = speeds[a]! + (speeds[b]! - speeds[a]!) * t;
      const astray = Math.max(v3.len(v3.addScaled(off, up, -high)) / ASIDE, Math.abs(high) / HIGH, Math.abs(told - speeds[i]!) / (SHARE * Math.max(speeds[i]!, 0.5)));
      if (astray > worst) [worst, at] = [astray, i];
    }
    if (at < 0) continue;
    keep[at] = 1;
    stack.push([a, at], [at, b]);
  }
  const kept = [...keep.keys()].filter((i) => keep[i] === 1);
  return trackOf(kept.map((i) => line[i]!), kept.map((i) => speeds[i]!));
}

/** So much of a line, slowed to a stop at its new end. */
export function cutAt(track: Track, from: number, to: number, slow: number): Track {
  const begins = placeOn(track, from);
  const ends = placeOn(track, to);
  const between = track.at.flatMap((s, i) => (s > from + 1e-3 && s < to - 1e-3 ? [i] : []));
  return pacedOn([begins.p, ...between.map((i) => track.points[i]!), ends.p], [begins.speed, ...between.map((i) => track.speeds[i]!), ends.speed], { side: Infinity, slow, end: 0 });
}

/** The next `n` points of a line from a place of it on, the last one it has passed among them. */
export function windowAt({ points, speeds }: Track, first: number, n: number): { points: Vec3[]; speeds: number[] } {
  const from = Math.max(0, Math.min(first, points.length - 2));
  return { points: points.slice(from, from + n), speeds: speeds.slice(from, from + n) };
}
export const passedOn = (track: Track, s: number): number => legAt(track, s);

/** Seconds from one place of a line to its end. Who stands sets out at `gathers` m/s^2. */
export function timeOn({ at, speeds }: Track, gathers: number, from = 0): number {
  let t = 0;
  let v = 0;
  for (let i = 1; i < at.length; i++) {
    const l = at[i]! - Math.max(from, at[i - 1]!);
    if (l <= 0) continue;
    const mean = (speeds[i - 1]! + speeds[i]!) / 2;
    t += l / Math.max(mean, 0.15);
    v = Math.max(v, mean);
  }
  return t + v / (2 * gathers);
}
