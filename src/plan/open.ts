/**
 * OPEN GROUND AND OPEN WATER as one vehicle finds them on one errand: whether it can go straight, and the way round what is in between.
 * A search looks ahead coarsely; whatever it takes is felt at full detail before it goes on from there, over the whole width of the
 * vehicle, so what it finds can be driven. All that is asked for one way comes out of one allowance: somebody waits for the answer.
 */
import { away, type Country, toLine, type Use, WIDEST, within, type Xy } from './country';
import type { Lie } from './lie';

export type No = 'wall' | 'water' | 'steep' | 'rough' | 'runway' | 'shallow';

/** Who comes through. */
export interface Mover {
  use: Use;
  width: number;
  /** Of its turning circle, m. */
  radius: number;
  grade: number;
  /** The roughest ground it comes over (`Lie.rough`), m; Infinity: nobody asks. */
  rough: number;
  /** What a metre over ground that nobody has made costs, by the metre on a road. */
  bare: number;
  /** Lowest ground a ship does not pass over. */
  bed: number;
}

export interface Leg {
  points: Xy[];
  cost: number;
}

/** Room between the side of a vehicle and a wall, m. */
const ROOM = 0.5;
/** Who stands beside something does not get away from there without coming closer to it by a little, m. */
const LEEWAY = 0.15;
/** m over the sea from which ground is dry: the small bumps that are not felt go no deeper. */
const DRY = 0.25;
/** What a metre costs on an apron. Slopes cost by the square. */
const PAVED = 1.2;
const STEEP = 0.17;
/** Ground as rough as this share of the roughest it comes over costs twice as much, for it goes slowly there. */
const JOLTS = 0.5;
/** Whoever stands on ground that is too rough for them gets off it within so many metres, or not at all. */
const OUT = 60;
/**
 * Points that all searches for one way may feel together before it counts as not found; and places looked at from its far end before the
 * search begins at the near one, for no more than that share of what is left.
 */
const ALLOWANCE = { road: 100_000, taxi: 100_000, sea: 250_000 };
const PEEK = 300;
const PEEKED = 0.25;
/** Who is led round rough ground finds more in the way, and may feel so many times as much. */
const WINDING = 2;
/** The share of it that goes to the best of several places at the most: where that is hard to find, straight to the end of the way may not be. */
const TO_ONE = 0.25;
/** The most cells between the ends of a search: a longer way has larger ones. */
const CELLS = 60;
/** What a stretch may cost beside the cells it stands for. */
const AS_GOOD = 1.03;

export interface Allowance {
  /** What is left of it. */
  left: number;
  /** Ends of the way from which no road was come to, round whatever: with more in the way there is none either. */
  readonly roadless: Set<'begins' | 'ends'>;
}
export const allowanceOf = ({ use, rough }: Mover): Allowance => ({ left: (rough < Infinity ? WINDING : 1) * ALLOWANCE[use], roadless: new Set() });

/** m between the corners of the grid the ground is felt at: what is wider than one and a half of them is not missed. */
export const pitchFor = (use: Use, width: number): number => (use === 'sea' ? Math.min(16, Math.max(4, 2 ** Math.floor(Math.log2(width / 2)))) : 4);

const SPAN = 0x200000;
const START = -1;

export class Open {
  /** What was in the way so far. */
  readonly met = new Set<No>();
  private readonly rooms: Map<number, number>;
  private readonly clear: number;
  /** One of its ends is on a runway: then it has business there. */
  private readonly runway: boolean;
  private readonly sea: number;
  private readonly dry: number;
  /** How rough it is where it stands. */
  private readonly begins: number;

  constructor(
    private readonly c: Country,
    private readonly m: Mover,
    private readonly lie: Lie,
    private readonly from: Xy,
    private readonly to: Xy,
    /** Shared by all that are made for one way. */
    private readonly allowance: Allowance,
  ) {
    this.clear = m.width / 2 + ROOM;
    this.sea = c.body.ocean?.seaLevel ?? -Infinity;
    this.dry = this.sea + DRY;
    this.begins = m.rough < Infinity ? lie.rough(from) : 0;
    // Whoever stands close to a wall may leave it, and come as close to one as they are to stand.
    this.rooms = c.walls.around(from, this.clear);
    for (const [wall, d] of c.walls.around(to, this.clear)) if (d >= 0) this.rooms.set(wall, Math.min(d, this.rooms.get(wall) ?? Infinity));
    for (const wall of c.walls.open(to)) this.rooms.set(wall, -1);
    this.runway = [from, to].some((p) => c.yards(p).some((y) => y.kind === 'runway' && within(y, p, 0) !== null));
  }

  /** Another place of a vehicle that stands at one end of its way: what it is close to there it may leave, or come as close to. */
  stands(p: Xy): void {
    for (const [wall, d] of this.c.walls.around(p, this.clear)) if (d >= 0) this.rooms.set(wall, Math.min(Math.max(0.05, d - LEEWAY), this.rooms.get(wall) ?? Infinity));
  }

  /** What a metre costs at a point, or why nobody comes by there. `middle`: under the middle of the vehicle, not its sides. */
  feel(p: Xy, middle = true): number | No {
    const { m, c, lie, dry } = this;
    let made: number | null = null;
    let paved = false;
    for (const yard of c.yards(p)) {
      const s = within(yard, p, 0);
      if (s === null) continue;
      if (middle && yard.kind === 'runway' && m.use === 'road' && !this.runway) return 'runway';
      paved ||= yard.kind !== 'dug';
      if (yard.heights) made = yard.heights[0] + (yard.heights[1] - yard.heights[0]) * s;
    }
    if (m.use === 'sea' && made !== null) return made > m.bed ? 'shallow' : 1;
    if (paved && m.use !== 'sea') return PAVED;
    // (The coarse map has nothing between two corners of the grid.)
    if (m.use === 'sea' && lie.step(p) > lie.pitch) return lie.at(p) > m.bed ? 'shallow' : 1;
    const i = Math.floor(p[0] / lie.pitch);
    const k = Math.floor(p[1] / lie.pitch);
    const a = lie.corner(i, k);
    const b = lie.corner(i + 1, k);
    const d = lie.corner(i, k + 1);
    const e = lie.corner(i + 1, k + 1);
    // (Where only some of the corners are bad the point itself decides.)
    if (m.use === 'sea') return Math.max(a, b, d, e) > m.bed && (Math.min(a, b, d, e) > m.bed || lie.at(p) > m.bed) ? 'shallow' : 1;
    if (Math.min(a, b, d, e) < dry && (Math.max(a, b, d, e) < dry || lie.at(p) < dry)) return 'water';
    if (!middle) return m.bare;
    const slope = Math.atan(Math.hypot(b + e - a - d, d + e - a - b) / (2 * lie.pitch));
    if (slope > m.grade) return 'steep';
    if (m.rough === Infinity) return m.bare * (1 + (slope / STEEP) ** 2);
    const rough = lie.rough(p);
    // (Who stands on such ground already gets off it where it is no worse.)
    const leaves = away(p, this.from) < OUT;
    if (rough > m.rough && !(leaves && rough <= this.begins)) return 'rough';
    if (!leaves && slope > lie.holds(p)) return 'steep';
    return m.bare * (1 + (slope / STEEP) ** 2 + (rough / (JOLTS * m.rough)) ** 2);
  }

  /** m over the reference radius of what it goes on. */
  height(p: Xy): number {
    if (this.m.use === 'sea') return this.sea;
    let made: number | null = null;
    for (const yard of this.c.yards(p)) {
      const s = within(yard, p, 0);
      if (s !== null && yard.kind !== 'dug' && yard.heights) made = yard.heights[0] + (yard.heights[1] - yard.heights[0]) * s;
    }
    return made ?? this.lie.exact(p);
  }

  /** No wall is too close to a straight stretch. */
  passes(a: Xy, b: Xy, room = 0): boolean {
    const clear = room === 0 ? this.clear : Math.max(this.clear, Math.min(room, WIDEST, toLine(this.from, a, b), toLine(this.to, a, b)));
    if (this.c.walls.near(a, b, clear, this.rooms) >= clear) return true;
    this.met.add('wall');
    return false;
  }

  /** Nothing that only stands there is too close to a straight stretch, or closer than `room`, m. */
  isClear(a: Xy, b: Xy, room = this.clear): boolean {
    return this.c.walls.nearStanding(a, b, room, this.rooms) >= room;
  }

  /** Straight on, whatever that takes: it is done once and first. */
  ahead(): number | null {
    const { left } = this.allowance;
    const cost = this.straight(this.from, this.to);
    this.allowance.left = left;
    return cost;
  }

  /**
   * What it costs to go straight; null: it cannot be done. `room`: m to each side that shall be free, where that is more than the vehicle
   * takes up; less near the ends of the way, for who lies in a harbour must come out of it. What it stands on already is not asked about.
   */
  straight(a: Xy, b: Xy, room = 0): number | null {
    if (!this.passes(a, b, room)) return null;
    const { lie, m, from, to } = this;
    const l = away(a, b);
    if (l < 1e-6) return 0;
    const [ue, un] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
    const own = m.width / 2;
    let cost = 0;
    for (let [s, p] = [0, a]; s < l; ) {
      const step = Math.min(l - s, lie.step(p));
      s = l - s - step < 1e-6 ? l : s + step;
      p = [a[0] + ue * s, a[1] + un * s];
      this.allowance.left--;
      const gone = away(p, from);
      const here = gone < lie.pitch ? m.bare : this.feel(p);
      if (typeof here === 'string') return this.no(here);
      cost += here * step;
      const ends = Math.min(gone, away(p, to));
      if (ends < m.width) continue;
      const half = Math.max(own, Math.min(room, ends));
      const lines = Math.ceil(half / (1.5 * lie.pitch));
      for (let side = 1; side <= lines; side++) {
        const off = (half * side) / lines;
        const same = off < lie.pitch;
        for (const q of [[p[0] - un * off, p[1] + ue * off], [p[0] + un * off, p[1] - ue * off]] as const) {
          if (same && Math.floor(q[0] / lie.pitch) === Math.floor(p[0] / lie.pitch) && Math.floor(q[1] / lie.pitch) === Math.floor(p[1] / lie.pitch)) continue;
          this.allowance.left--;
          const there = this.feel(q, false);
          if (typeof there === 'string') return this.no(there);
        }
      }
    }
    return cost;
  }

  private no(why: No): null {
    this.met.add(why);
    return null;
  }

  /** Round what is in the way. 'enclosed': there is no way; 'lost': none was found. */
  round(a: Xy, b: Xy, room = 0, most = Infinity): Leg | 'enclosed' | 'lost' {
    for (let finer = 1; ; finer *= 2) {
      // (Whoever wants to a place that is walled in would search the whole country for its gate. From within that is soon known.)
      const back = this.search(b, [a], finer, room, most, PEEK, (1 - PEEKED) * this.allowance.left);
      if (typeof back === 'object') return { points: back.points.reverse(), cost: back.cost };
      const there = back === 'enclosed' ? back : this.search(a, [b], finer, room, most);
      if (there !== 'enclosed' || this.cellOf(away(a, b), finer * 2) < this.lie.pitch) return there;
    }
  }

  /** From an end of the way to the best of several places on the roads. */
  toRoad(end: 'begins' | 'ends', goals: readonly Xy[]): (Leg & { goal: number }) | null {
    const { left, roadless } = this.allowance;
    if (roadless.has(end)) return null;
    const there = this.search(end === 'begins' ? this.from : this.to, goals, 1, 0, Infinity, Infinity, (1 - TO_ONE) * left);
    if (typeof there === 'object') return there;
    roadless.add(end);
    return null;
  }

  private cellOf(l: number, finer: number): number {
    let cell = 2 * this.lie.pitch;
    while (cell < l / CELLS) cell *= 2;
    return cell / finer;
  }

  private search(a: Xy, goals: readonly Xy[], finer: number, room: number, most: number, looks = Infinity, spare = 0): (Leg & { goal: number }) | 'enclosed' | 'lost' {
    const { m } = this;
    const cell = this.cellOf(Math.min(...goals.map((g) => away(a, g))), finer);
    const idOf = (i: number, k: number): number => (i + SPAN / 2) * SPAN + k + SPAN / 2;
    const place = (id: number): Xy => (id === START ? a : id < START ? goals[START - 1 - id]! : [(Math.floor(id / SPAN) - SPAN / 2) * cell, ((id % SPAN) - SPAN / 2) * cell]);
    const left = (p: Xy): number => {
      let off = Infinity;
      for (const g of goals) off = Math.min(off, away(p, g));
      return m.bare * off;
    };
    /** Places come to, and from where. */
    const cost = new Map<number, number>();
    const from = new Map<number, number>();
    /** The cheapest a place that was not come to yet seems to be, and from where it cannot be come to. */
    const seems = new Map<number, number>();
    const shut = new Map<number, number[]>();
    /** What each of them costs: it is come to from all sides. */
    const felt = new Map<number, number | No>();
    const feels = (id: number, p: Xy): number | No => {
      let each = felt.get(id);
      if (each === undefined) felt.set(id, (each = this.feel(p)));
      return each;
    };
    let dear = false;
    const queue = new Queue();
    const offer = (id: number, by: number, now: number, p: Xy): void => {
      if (now >= (seems.get(id) ?? Infinity)) return;
      const at = now + left(p);
      if (at > most) dear = true;
      else {
        seems.set(id, now);
        queue.push({ id, from: by, cost: now, sure: false, at });
      }
    };
    /** Where one goes on to from a place: the cells around it, and what is searched for when that is near. */
    const beside = (id: number, p: Xy): number[] => {
      const [i, k] = [Math.floor(p[0] / cell + 1e-9), Math.floor(p[1] / cell + 1e-9)];
      const out: number[] = [];
      const last = id <= START ? 2 : 1;
      for (let x = -1; x <= last; x++) for (let y = -1; y <= last; y++) if (id <= START || x !== 0 || y !== 0) out.push(idOf(i + x, k + y));
      if (id >= 0) goals.forEach((g, n) => away(p, g) <= 2 * cell && out.push(START - 1 - n));
      if (id !== START && away(p, a) <= 3 * cell) out.push(START);
      return out;
    };
    queue.push({ id: START, from: START, cost: 0, sure: true, at: left(a) });
    for (let next = queue.pop(); next !== null; next = queue.pop()) {
      const { id } = next;
      if (cost.has(id) || (!next.sure && next.cost > seems.get(id)!)) continue;
      const p = place(id);
      if (!next.sure) {
        const real = this.straight(place(next.from), p, room);
        if (this.allowance.left <= spare) return 'lost';
        if (real === null) {
          const not = shut.get(id) ?? [];
          not.push(next.from);
          shut.set(id, not);
          seems.delete(id);
          const each = feels(id, p);
          if (typeof each === 'string') continue;
          let [by, least] = [0, Infinity];
          for (const other of beside(id, p)) {
            const spent = cost.get(other);
            if (spent === undefined || not.includes(other)) continue;
            const now = spent + each * away(place(other), p);
            if (now < least) [by, least] = [other, now];
          }
          if (least < Infinity) offer(id, by, least, p);
          continue;
        }
        const now = cost.get(next.from)! + real;
        if (now > next.cost * AS_GOOD) {
          seems.set(id, now);
          queue.push({ ...next, cost: now, sure: true, at: now + left(p) });
          continue;
        }
        next.cost = now;
      }
      cost.set(id, next.cost);
      from.set(id, next.from);
      if (id < START) return { ...this.pulled(id, from, cost, place, room), goal: START - 1 - id };
      if (cost.size > looks) return 'lost';
      for (const other of beside(id, p)) {
        if (cost.has(other)) continue;
        const q = place(other);
        this.allowance.left--;
        const each = feels(other, q);
        if (typeof each === 'string') this.met.add(each);
        else offer(other, id, next.cost + each * away(p, q), q);
      }
    }
    return dear ? 'lost' : 'enclosed';
  }

  /** The way through the cells with every corner taken out that need not be there. */
  private pulled(goal: number, from: ReadonlyMap<number, number>, cost: ReadonlyMap<number, number>, place: (id: number) => Xy, room: number): Leg {
    const ids = [goal];
    while (ids[ids.length - 1] !== START) ids.push(from.get(ids[ids.length - 1]!)!);
    ids.reverse();
    const at = ids.map(place);
    const points = [at[0]!];
    let total = 0;
    for (let i = 0; i < ids.length - 1; ) {
      let [k, spent] = [i + 1, cost.get(ids[i + 1]!)! - cost.get(ids[i]!)!];
      for (let step = 1; step >= 1 && k < ids.length - 1; ) {
        const further = Math.min(ids.length - 1, k + step);
        const there = this.straight(at[i]!, at[further]!, room);
        if (there !== null && there <= AS_GOOD * (cost.get(ids[further]!)! - cost.get(ids[i]!)!)) {
          [k, spent] = [further, there];
          step *= 2;
        } else step = step > 1 ? Math.floor(step / 4) || 1 : 0;
      }
      points.push(at[k]!);
      total += spent;
      i = k;
    }
    return { points, cost: total };
  }
}

/** A place that may be next. `sure`: the ground up to it has been felt. */
interface Step {
  id: number;
  from: number;
  cost: number;
  sure: boolean;
  /** What the whole way may cost through it. */
  at: number;
}

/** What is cheapest comes out first; of two that cost the same the one that went in first. */
class Queue {
  private readonly heap: (Step & { n: number })[] = [];
  private count = 0;

  private before(i: number, k: number): boolean {
    const [a, b] = [this.heap[i]!, this.heap[k]!];
    return a.at < b.at || (a.at === b.at && a.n < b.n);
  }

  private swap(i: number, k: number): void {
    [this.heap[i], this.heap[k]] = [this.heap[k]!, this.heap[i]!];
  }

  push(step: Step): void {
    let i = this.heap.push({ ...step, n: this.count++ }) - 1;
    for (let up = (i - 1) >> 1; i > 0 && this.before(i, up); i = up, up = (i - 1) >> 1) this.swap(i, up);
  }

  pop(): Step | null {
    if (this.heap.length === 0) return null;
    this.swap(0, this.heap.length - 1);
    const first = this.heap.pop()!;
    for (let i = 0; ; ) {
      let least = i;
      for (const k of [2 * i + 1, 2 * i + 2]) if (k < this.heap.length && this.before(k, least)) least = k;
      if (least === i) return first;
      this.swap(i, least);
      i = least;
    }
  }
}
