/**
 * HOW A ROAD IS DRIVEN: on its right, where two can pass each other, in its middle where they cannot and at its corners; and past what
 * stands on it, on the paving where there is room and round over the open ground beside it where there is none.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { clamp } from '@/core/math/scalar';
import { away, CORNER, type Xy } from './country';
import type { Leg, Mover, Open } from './open';
import type { Point } from './turn';

/** m between two that meet, half of it, and to the edge of the paving. */
const APART = 0.6;
const EDGE = 0.3;
/** m along a road for each m across it: as one drives on, and past something that stands there. */
const EASY = 12;
const PAST = 6;
/** So many turning circles before and behind a corner it is in the middle. */
const CORNERS = 2;
/** Where something stands is looked for so closely, m; and only on stretches, so many m long, that it is no farther from than that. */
const STEP = 2;
const LONG = 12;
const NEAR = 6;
/** Points closer than this, m, are one. */
const SAME = 0.3;
/** What stands no farther apart than this, m, is passed in one go; it is clear of it so far before and behind it, and leaves the road so many turning circles before it. */
const TOGETHER = 20;
const CLEAR = 3;
const LEAVES = 3;

/** It keeps so far to the right of the middle from one place to another, and comes to that by 1 m in so many. */
interface Keep {
  from: number;
  to: number;
  right: number;
  by: number;
}

/** A line over roads, by metres along it. */
export class Road {
  private readonly s: number[] = [0];
  readonly length: number;
  /** m to the right of the middle at which it drives where it is not kept from it. */
  private readonly own: number;
  private readonly keeps: Keep[];
  private readonly middle: readonly Point[];

  /**
   * `middle`: of the lanes, two points at the least. `begins`, `ends`: whoever stands on the road there sets out from where they are, and
   * comes to where they are to. `lay`: a place so high over the middle of the body.
   */
  constructor(
    points: readonly Point[],
    private readonly m: Mover,
    begins: Xy | null,
    ends: Xy | null,
    private readonly lay: (at: Xy, high: number) => Vec3,
  ) {
    const last = points[points.length - 1]!;
    const middle = (this.middle = [...points.slice(0, -1).filter((p, i) => i === 0 || (away(points[i - 1]!.at, p.at) > SAME && away(p.at, last.at) > SAME)), last]);
    for (let i = 1; i < middle.length; i++) this.s.push(this.s[i - 1]! + away(middle[i - 1]!.at, middle[i]!.at));
    this.length = this.s[middle.length - 1]!;
    this.own = m.width / 2 + APART;
    const aside = (p: Xy | null, s: number): number => {
      if (p === null) return 0;
      const { at, right } = this.place(s);
      return (p[0] - at[0]) * right[0] + (p[1] - at[1]) * right[1];
    };
    this.keeps = [
      { from: 0, to: 0, right: aside(begins, 0), by: EASY },
      { from: this.length, to: this.length, right: aside(ends, this.length), by: EASY },
      ...middle.slice(1, -1).flatMap((_, i): Keep[] => {
        const s = this.s[i + 1]!;
        return Math.abs(this.turnAt(i + 1)) > CORNER ? [{ from: s - CORNERS * m.radius, to: s + CORNERS * m.radius, right: 0, by: EASY }] : [];
      }),
      ...middle.slice(1).flatMap((b, i): Keep[] => (Math.min(middle[i]!.width, b.width) / 2 < this.own + m.width / 2 + EDGE ? [{ from: this.s[i]!, to: this.s[i + 1]!, right: 0, by: EASY }] : [])),
    ];
  }

  /** The line it drives. */
  get line(): Point[] {
    return this.between(0, this.length, this.keeps);
  }

  /** Stretches of that line on which something stands. */
  blocked(open: Open): [from: number, to: number][] {
    const out: [number, number][] = [];
    for (let s = 0; s < this.length; ) {
      const far = Math.min(this.length, s + LONG);
      if (open.isClear(this.on(s, this.keeps), this.on(far, this.keeps), NEAR)) {
        s = far;
        continue;
      }
      for (let was = this.on(s, this.keeps); s < far; s = Math.min(far, s + STEP)) {
        const is = this.on(Math.min(far, s + STEP), this.keeps);
        if (!open.isClear(was, is)) {
          const last = out[out.length - 1];
          if (last && s - last[1] < TOGETHER) last[1] = s + STEP;
          else out.push([s, s + STEP]);
        }
        was = is;
      }
    }
    return out;
  }

  /** The line past what stands on it. `round`: a way over open ground from one place to another. Null: there is none. */
  past(blocked: readonly (readonly [from: number, to: number])[], open: Open, round: (from: Xy, to: Xy) => Leg | null, lay: (at: Xy) => Vec3): Point[] | null {
    const out: Point[] = [];
    let since = 0;
    let { keeps } = this;
    for (const [from, to] of blocked) {
      const keep = this.beside(from, to, keeps, open);
      if (keep !== null) {
        keeps = [...keeps, keep];
        const [a, b] = this.reach(keep).map((s) => Math.max(since, s)) as [number, number];
        // (Nobody drives by so close as fast as on a free road.)
        out.push(...this.between(since, a, keeps), ...this.between(a, b, keeps).map((p) => ({ ...p, width: 0 })));
        since = b;
        continue;
      }
      const [a, b] = [Math.max(since, from - LEAVES * this.m.radius), Math.min(this.length, to + LEAVES * this.m.radius)];
      const way = round(this.on(a, keeps), this.on(b, keeps));
      if (way === null) return null;
      out.push(...this.between(since, a, keeps), ...way.points.slice(1, -1).map((at) => ({ at, p: lay(at), width: 0 })));
      since = b;
    }
    return [...out, ...this.between(since, this.length, keeps)];
  }

  /** Where on the paving it comes past a stretch: on the right if it can. */
  private beside(from: number, to: number, before: readonly Keep[], open: Open): Keep | null {
    const width = Math.min(...this.middle.filter((_, i) => this.s[i]! >= from - TOGETHER && this.s[i]! <= to + TOGETHER).map((p) => p.width), this.place(from).width, this.place(to).width);
    const most = width / 2 - this.m.width / 2 - EDGE;
    if (most <= 0) return null;
    for (const right of [most, -most]) {
      const keep: Keep = { from: from - CLEAR, to: to + CLEAR, right, by: PAST };
      const keeps = [...before, keep];
      const [a, b] = this.reach(keep);
      if (Math.abs(this.rightAt(from, keeps) - right) > 0.01 || Math.abs(this.rightAt(to, keeps) - right) > 0.01) continue;
      const line = this.between(a, b, keeps);
      if (line.every((p, i) => i === 0 || open.isClear(line[i - 1]!.at, p.at))) return keep;
    }
    return null;
  }

  /** From where on and up to where it gives way to that. */
  private reach({ from, to, right, by }: Keep): [number, number] {
    const over = (Math.abs(right) + this.own) * by;
    return [Math.max(0, from - over), Math.min(this.length, to + over)];
  }

  private rightAt(s: number, keeps: readonly Keep[]): number {
    let [low, high] = [-Infinity, Infinity];
    for (const { from, to, right, by } of keeps) {
      const off = Math.max(0, from - s, s - to) / by;
      low = Math.max(low, right - off);
      high = Math.min(high, right + off);
    }
    return Math.min(high, Math.max(low, this.own));
  }

  private turnAt(i: number): number {
    const [a, b, c] = [this.middle[i - 1]!.at, this.middle[i]!.at, this.middle[i + 1]!.at];
    const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
    return Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  }

  /** A place of the middle, the way to the right there (longer at a bend, so that the line keeps its distance), and the paving. */
  private place(s: number): { at: Xy; right: Xy; width: number; high: number } {
    const end = this.middle.length - 2;
    let [low, high] = [0, end];
    while (low < high) {
      const i = (low + high + 1) >> 1;
      if (this.s[i]! <= s) low = i;
      else high = i - 1;
    }
    const [a, b] = [this.middle[low]!, this.middle[low + 1]!];
    const l = this.s[low + 1]! - this.s[low]!;
    const t = l > 0 ? clamp((s - this.s[low]!) / l, 0, 1) : 0;
    const normal = (i: number): Xy => {
      const [p, q] = [this.middle[clamp(i, 0, end)]!.at, this.middle[clamp(i, 0, end) + 1]!.at];
      const d = away(p, q) || 1;
      return [(q[1] - p[1]) / d, (p[0] - q[0]) / d];
    };
    const own = normal(low);
    // (Only at the corner itself.)
    const other = t < 1e-6 ? normal(low - 1) : t > 1 - 1e-6 ? normal(low + 1) : own;
    const k = 1 / Math.max(0.5, 1 + own[0] * other[0] + own[1] * other[1]);
    return {
      at: [a.at[0] + (b.at[0] - a.at[0]) * t, a.at[1] + (b.at[1] - a.at[1]) * t], right: [(own[0] + other[0]) * k, (own[1] + other[1]) * k],
      width: Math.min(a.width, b.width), high: v3.len(a.p) + (v3.len(b.p) - v3.len(a.p)) * t,
    };
  }

  private on(s: number, keeps: readonly Keep[]): Xy {
    const { at, right } = this.place(s);
    const by = this.rightAt(s, keeps);
    return [at[0] + right[0] * by, at[1] + right[1] * by];
  }

  /** The line between two places of it, with a point wherever it bends. */
  private between(from: number, to: number, keeps: readonly Keep[]): Point[] {
    const bends = keeps.flatMap((k) => [k.from, k.to, k.from - Math.abs(k.right - this.own) * k.by, k.to + Math.abs(k.right - this.own) * k.by]);
    const at = [...new Set([from, ...[...this.s, ...bends].filter((s) => s > from + 0.01 && s < to - 0.01), to])].sort((a, b) => a - b);
    return at.map((s) => {
      const { width, high } = this.place(s);
      const on = this.on(s, keeps);
      return { at: on, p: this.lay(on, high), width };
    });
  }
}
