/**
 * HOW WHAT ROLLS ON WHEELS SETS OUT ON A WAY, AND COMES TO STAND AS IT IS TO: it turns no shorter than its wheels let it, has a nose and a
 * tail that swing, and may go backwards. Tried are the ways a driver knows, the cheapest first, and the first that is free is taken: round
 * at once; back a little, straight or on a curve, and then round; ahead and back on two curves and then round. What comes to a stand is
 * what sets out from it seen backwards, but that it is straight before it gets there.
 */
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { away, type Xy } from './country';
import { curves, curvesBack, type Flat, type Move, type Pose, reversed, signed, type Spot, spotsOf } from './laws/path';
import type { Mover, Open } from './open';
import type { Point } from './turn';

export interface Turns {
  /** m: of its turning circle, and from the axle it turns about to its front and its back. */
  radius: number;
  ahead: number;
  behind: number;
  /** It goes already: it turns no shorter than this, m, and not backwards. */
  rolls: number | null;
  /** It is to stand on a slope of loose ground: backwards it slides down that farther than it can see to, so it comes onto its stand ahead. */
  slides: boolean;
}

/** m of a way, and whether it goes backwards from each point to the next. */
export interface Turned {
  points: Point[];
  back: boolean[];
}

/** Straight before a stand, m: the more the better it stands; where it slides aside as it sets out it needs its time to come back. */
const LEADS = [12, 8] as const;
const LEADS_ON_SLIDES = [18, 12] as const;
/** What a driver begins with who cannot turn at once: back so far, m, or so far round a curve, rad. */
const BACK = [4, 8, 14] as const;
const ROUND = [45 * DEG, 85 * DEG] as const;
/** Where on the way one may come onto it, in turning circles. */
const ONTO = [0.5, 1, 1.5, 2, 3, 4, 6, 9, 13] as const;
/** In as many turning circles as this nobody looks for a road first. */
const NEAR = 12;
/** What a metre backwards costs beside one ahead, a metre with the wheel over, and each stop, m. */
const BACKWARDS = 2.5;
const CURVED = 1.2;
const STOPS = 8;
/** Ways that are felt before it is said that there is no room. */
const TRIES = 300;
/** So nearly on the line of a stand it goes straight there: m beside it for each metre before it, and rad; and no nearer than this, m. */
const BESIDE = 0.08;
const ASKEW = 10 * DEG;
const SHORTEST = 2;
/** It sets out along its way if that leads off no further from where it looks. */
const ALONG = 20 * DEG;
/** Shares of the circle it turns on at its speed over which it is led back to a way. */
const SOON = 0.12;
/** Headings that are tried at a place where any will do. */
const LOOKS = 12;
/** A nose farther beside the way than this, m, is felt for itself. */
const SWINGS = 0.3;
/** m by which its nose may be farther beyond a place than its sides are beside it. */
const SHORT = 0.2;
/** Share of a way on which its last curves may begin. */
const MOST = 0.6;
const SIDES = [1, -1] as const;

const ahead = ({ at, th }: Pose, by: number): Xy => [at[0] + by * Math.cos(th), at[1] + by * Math.sin(th)];
const thOf = (a: Flat, b: Flat): number => Math.atan2(b[1] - a[1], b[0] - a[0]);
const round = ({ at, th }: Pose): Pose => ({ at, th: th + Math.PI });

/** The line of a way, by metres along it. */
class Line {
  readonly length: number;
  readonly s: number[] = [0];
  constructor(readonly points: readonly Point[]) {
    for (let i = 1; i < points.length; i++) this.s.push(this.s[i - 1]! + away(points[i - 1]!.at, points[i]!.at));
    this.length = this.s[points.length - 1]!;
  }
  at(s: number): Pose {
    const end = this.points.length - 2;
    let i = 0;
    while (i < end && this.s[i + 1]! <= s) i++;
    const [a, b] = [this.points[i]!.at, this.points[i + 1]!.at];
    const l = this.s[i + 1]! - this.s[i]!;
    const t = l > 0 ? (s - this.s[i]!) / l : 0;
    return { at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], th: thOf(a, b) };
  }
  /** What it costs from a place on, a metre on a road for one and beside it for `bare`. */
  rest(s: number, bare: number): number {
    let cost = 0;
    for (let i = this.points.length - 1; i > 0 && this.s[i]! > s; i--) cost += (this.s[i]! - Math.max(s, this.s[i - 1]!)) * (this.points[i]!.width > 0 && this.points[i - 1]!.width > 0 ? 1 : bare);
    return cost;
  }
  /** Its points between two places. */
  between(from: number, to: number): Point[] {
    return this.points.filter((_, i) => this.s[i]! > from + SWINGS && this.s[i]! < to - SWINGS);
  }
}

interface Try {
  spots: () => Spot[];
  cost: number;
  /** m along the way at which it is on it. */
  onto: number;
}

const costOf = (moves: readonly Move[]): number =>
  moves.reduce((sum, m, i) => sum + m.length * (m.back ? BACKWARDS : 1) * (m.sense === 0 ? 1 : CURVED) + (i > 0 && m.back !== moves[i - 1]!.back ? STOPS : 0), 0);

export class Turnabout {
  private readonly nose: number;
  private readonly tail: number;
  private readonly radius: number;
  /** A place where it may stand as it comes is not come to with the axle: then its nose would be far beyond. */
  private readonly short: number;

  constructor(
    private readonly open: Open,
    private readonly m: Mover,
    private readonly turns: Turns,
    private readonly lay: (at: Xy) => Vec3,
  ) {
    // (The corners in front lie within half a width and the room beside a wall of these.)
    this.nose = Math.max(0, turns.ahead - m.width / 2);
    this.tail = Math.max(0, turns.behind - m.width / 2);
    this.short = Math.max(0, this.nose - SHORT);
    this.radius = Math.max(turns.radius, turns.rolls ?? 0);
  }

  /** It stands so at an end of its way, whatever is beside it there. */
  stands(pose: Pose): void {
    for (const by of [this.nose, -this.tail]) this.open.stands(ahead(pose, by));
  }

  /** From one place to another that is near; `to` may have no heading. Null: there is no room, or it is not near. */
  between(from: Pose, to: Pose | Xy): Turned | null {
    const { radius } = this;
    const goal = 'th' in to ? to.at : to;
    if (away(from.at, goal) > NEAR * radius || this.turns.rolls !== null) return null;
    const tries: Try[] = 'th' in to ? this.straightTo(from, to) : [];
    /** Where its last curve ends, and how it goes on from there. */
    const ends = 'th' in to
      ? this.arrivals().map((lead) => {
          const last = reversed(spotsOf(round(to), lead, radius));
          return { pose: last[0]!, last: last.slice(1), back: lead[lead.length - 1]!.back, cost: costOf(lead) };
        })
      : [from.th, ...Array.from({ length: LOOKS }, (_, i) => (2 * Math.PI * i) / LOOKS)].map((th) => ({ pose: { at: ahead({ at: goal, th }, -this.short), th }, last: [], back: null, cost: 0 }));
    for (const first of this.departures()) {
      const begins = spotsOf(from, first, radius).at(-1)!;
      for (const { pose, last, back, cost } of ends) {
        for (const middle of [...curves(begins, pose, radius), ...curvesBack(begins, pose, radius)]) {
          const moves = [...first, ...middle];
          const stops = back !== null && moves.length > 0 && moves[moves.length - 1]!.back !== back ? STOPS : 0;
          tries.push({ cost: costOf(moves) + cost + stops, onto: 0, spots: () => [...spotsOf(from, moves, radius), ...last] });
        }
      }
    }
    const found = this.freeOf(tries);
    return found && this.laid(found.spots(), [], []);
  }

  /** From one place to another along a way between the two. */
  along(from: Pose, to: Pose | Xy, points: readonly Point[]): Turned | null {
    const line = new Line(points);
    if (!this.swingsFree(line)) return null;
    if (!('th' in to)) {
      const length = Math.max(line.length - this.short, Math.min(1, line.length));
      const { at } = line.at(length);
      const less = new Line([points[0]!, ...line.between(0, length), { at, p: this.lay(at), width: 0 }]);
      const out = this.onto(from, less, less.length);
      return out && this.laid(out.spots(), less.between(out.onto, Infinity), []);
    }
    const into = this.onto(round(to), new Line([...points].reverse()), MOST * line.length, this.arrivals());
    const out = into && this.onto(from, line, line.length - into.onto);
    return into && out && this.laid(out.spots(), line.between(out.onto, line.length - into.onto), reversed(into.spots()));
  }

  /** On the line of a stand, or nearly, it goes straight there. */
  private straightTo(from: Pose, to: Pose): Try[] {
    const [dx, dy, c, s] = [to.at[0] - from.at[0], to.at[1] - from.at[1], Math.cos(to.th), Math.sin(to.th)];
    const [x, y] = [dx * c + dy * s, dy * c - dx * s];
    const off = Math.abs(x);
    if (off < SHORTEST || off > LEADS[0] + 2 * SHORTEST || Math.abs(y) > BESIDE * off || Math.abs(signed(from.th - to.th)) > ASKEW) return [];
    const back = x < 0;
    if (back && this.turns.slides) return [];
    return [{ cost: off * (back ? BACKWARDS : 1), onto: 0, spots: () => [{ ...from, back }, { at: ahead(to, -0.5 * x), th: to.th, back }, { ...to, back }] }];
  }

  private departures(): Move[][] {
    if (this.turns.rolls !== null) return [[]];
    const arc = (sense: 1 | -1, by: number, back: boolean): Move => ({ sense, length: by * this.radius, back });
    return [
      [],
      ...BACK.map((length): Move[] => [{ sense: 0, length, back: true }]),
      ...SIDES.flatMap((side) => ROUND.flatMap((by): Move[][] => [[arc(side, by, true)], [arc(side, by, false), arc(side === 1 ? -1 : 1, by, true)]])),
    ];
  }

  /** The same from a stand, which it leaves straight. */
  private arrivals(): Move[][] {
    return (this.turns.slides ? LEADS_ON_SLIDES : LEADS).flatMap((length): Move[][] => [
      [{ sense: 0, length, back: false }],
      [{ sense: 0, length, back: true }],
      ...SIDES.map((sense): Move[] => [{ sense: 0, length, back: false }, { sense, length: ROUND[1] * this.radius, back: true }]),
    ]).filter(([lead]) => !(this.turns.slides && lead!.back));
  }

  /** From a place onto a way that begins there, within `most` m of it. */
  private onto(from: Pose, line: Line, most: number, firsts?: Move[][]): Try | null {
    const { radius, turns } = this;
    if (firsts === undefined) {
      const soon = line.at(Math.min(line.length, Math.max(turns.radius, SOON * (turns.rolls ?? 0))));
      if (Math.abs(signed(thOf(from.at, soon.at) - from.th)) <= ALONG) return { cost: 0, onto: 0, spots: () => [{ ...from, back: false }] };
    }
    const tries: Try[] = [];
    const { bare } = this.m;
    const rests = ONTO.map((by) => line.rest(by * radius, bare));
    for (const first of firsts ?? this.departures()) {
      const begins = spotsOf(from, first, radius).at(-1)!;
      for (const [i, by] of ONTO.entries()) {
        const onto = by * radius;
        if (onto > most) break;
        for (const rest of curves(begins, line.at(onto), radius)) {
          const moves = [...first, ...rest];
          tries.push({ cost: bare * costOf(moves) + rests[i]!, onto, spots: () => spotsOf(from, moves, radius) });
        }
      }
    }
    return this.freeOf(tries);
  }

  private freeOf(tries: Try[]): Try | null {
    tries.sort((a, b) => a.cost - b.cost);
    return tries.slice(0, TRIES).find((t) => this.isFree(t.spots())) ?? null;
  }

  private isFree(spots: readonly Spot[]): boolean {
    const { open, nose, tail } = this;
    return spots.every((s, i) => {
      if (i === 0) return true;
      const was = spots[i - 1]!;
      if (!open.passes(was.at, s.at) || !open.passes(ahead(was, nose), ahead(s, nose)) || (tail > 0 && !open.passes(ahead(was, -tail), ahead(s, -tail)))) return false;
      return typeof open.feel(ahead(s, nose), false) !== 'string' && open.straight(was.at, s.at) !== null;
    });
  }

  /** A way made for its axle has room for its nose in the bends too. */
  private swingsFree(line: Line): boolean {
    let was: Xy | null = null;
    for (let i = 1; i < line.points.length; i++) {
      const s = line.s[i]! + this.nose;
      const { at } = line.points[i]!;
      const nose = ahead({ at, th: thOf(line.points[i - 1]!.at, at) }, this.nose);
      if (s >= line.length || away(nose, line.at(s).at) <= SWINGS) was = null;
      else {
        if (!this.open.passes(was ?? nose, nose)) return false;
        was = nose;
      }
    }
    return true;
  }

  private laid(out: readonly Spot[], line: readonly Point[], into: readonly Spot[]): Turned {
    const points = (spots: readonly Spot[]): Point[] => spots.map(({ at }) => ({ at, p: this.lay(at), width: 0 }));
    /** Whether it comes to each of them backwards: onto the last curves it comes along the way. */
    const comes = [...out.map((s) => s.back), ...line.map(() => false), ...into.map((s, i) => i > 0 && s.back)];
    return { points: [...points(out), ...line, ...points(into)], back: comes.map((own, i) => comes[i + 1] ?? own) };
  }
}
