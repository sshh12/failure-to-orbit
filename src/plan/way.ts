/**
 * THE WAY THERE for what rolls or floats: along roads and taxiways where there are any, over open ground to the nearest and off it again,
 * over water that is deep enough. Worked out on the plane of the place, seen from above, from what the files of a site and the modules of
 * a town say; the ground is asked about only where no road is.
 */
import type { BodyDef, EarthworkDef, LaunchSiteDef } from '@/core/contracts/defs';
import type { Capabilities, PlanWorld, Strip } from '@/core/contracts/plan';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { overPlane, tangentFrame, type TangentFrame } from '@/core/geo/tangentPlane';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { cut, joinLanes, lengthOf, type LaneNet, type Run, stripsOfSite, upFromGround } from '@/sim/world/strips';
import { type Wall, wallsOfSite } from '@/sim/world/walls';

export type Use = Parameters<PlanWorld['route']>[0];
export type Way = ReturnType<PlanWorld['route']>;

/**
 * The ground under a direction: m over the reference radius, and radians it leans; `slope` null: only the coarse map is there, which knows
 * none. Null: nobody knows anything.
 */
export type Lie = (dir: Vec3) => { height: number; slope: number | null } | null;

/** What people have built beside a site, in the axes that turn with the body. */
export interface Built {
  lanes: readonly Strip[];
  walls: readonly Wall[];
}

/** Room between the side of a vehicle and a wall, m, and the most that is ever looked for. */
const ROOM = 0.5;
const WIDEST = 12;
/** A cell of open ground, m, and the most that are looked into before a way counts as not found. */
const CELL = 8;
const MOST_CELLS = 5000;
/** The furthest a road is looked for, and a way over open ground, m. */
const TO_ROAD = 3000;
const OVERLAND = 5000;
const AT_SEA = 100e3;
/** As near as this, m, nobody takes the road only because something stands in between. */
const CLOSE = 300;
/** Roads looked at from one place, and those of them a way is worked out to where none can be driven to straight. */
const LOOKS = 12;
const FREE = 3;
/** Water under a keel, m. */
const KEEL = 2;
/** What a metre costs beside one on a road: on an apron, and on ground nobody has made. Slopes cost by the square. */
const PAVED = 1.2;
const BARE = [1.3, 10] as const;
const STEEP = 0.17;
/** Corners sharper than this, rad, are rounded; at a vertex of a line that turns more it is a corner and no bend. */
const CORNER = 12 * DEG;
const EASE = 10 * DEG;
/** Half of a turn that is as good as turning round. */
const SHARPEST = 80 * DEG;
/** The longest piece of a round bend, m: what turns after a longer one is another bend. */
const CHORD = 6;
/** Points of a way closer than this, m, are one. */
const SAME = 0.3;

type Xy = readonly [e: number, n: number];
type No = 'wall' | 'water' | 'steep' | 'runway' | 'shallow';

/** Said of the first of these that was met. */
const WHY: readonly (readonly [No, string])[] = [
  ['wall', 'A wall closes the way there.'],
  ['shallow', 'The water on the way there is too shallow for it.'],
  ['water', 'There is water in the way there.'],
  ['runway', 'There is a runway in the way there.'],
  ['steep', 'The ground on the way there is too steep for it.'],
];
const NO_WAY = 'There is no way there from here.';
const TOO_FAR = 'There is no road there, and it is too far over open ground.';

// ------------------------------------------------------------------------------------------------ the country

interface Lane extends Run {
  xy: Xy[];
  /** m from its middle to the nearest wall. */
  clear: number;
  /** The steepest of it, rad. */
  grade: number;
  bends: { turn: number; radius: number }[];
}

/** A rectangle that somebody has levelled, paved or dug. */
interface Yard {
  kind: 'paved' | 'runway' | 'dug';
  at: Xy;
  along: Xy;
  half: Xy;
  /** At its beginning and its end, m over the reference radius; null: as the ground is. */
  heights: readonly [number, number] | null;
}

export interface Country {
  body: BodyDef;
  plane: TangentFrame;
  net: LaneNet;
  lanes: Lane[];
  yards: Yard[];
  walls: Walls;
}

const onPlane = ({ east, north }: TangentFrame, radius: number, p: Vec3): Xy => {
  const l = radius / v3.len(p);
  return [v3.dot(p, east) * l, v3.dot(p, north) * l];
};

const away = (a: Xy, b: Xy): number => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** What a place is like for whoever comes through, made once from its files. `middle`: any point near it. */
export function countryOf(body: BodyDef, middle: Vec3, sites: readonly LaunchSiteDef[], built: Built, use: Use): Country {
  const plane = tangentFrame(v3.normalize(middle));
  const flat = (p: Vec3): Xy => onPlane(plane, body.radius, p);
  const yards = sites.flatMap((site) => yardsOf(body, site, flat));
  const strips = use === 'sea' ? [] : sites.flatMap((site) => stripsOfSite(body, site));
  const lanes: Strip[] = [
    ...strips.filter((s) => (use === 'road' ? s.way === 'road' : s.way !== 'road')).map((s) => ({ ...s, role: 'lane' as const })),
    ...(use === 'sea' ? [] : built.lanes),
  ];
  // Whoever comes to the end of a road on an apron goes on over the apron to the next.
  const ends = lanes.flatMap((l) => [l.axis[0]!, l.axis[l.axis.length - 1]!]).map((p) => ({ p, at: flat(p) }));
  for (const yard of yards) {
    if (yard.kind !== 'paved') continue;
    const here = ends.filter(({ at }) => within(yard, at, 3) !== null);
    here.forEach((a, i) => {
      for (const b of here.slice(i + 1)) if (away(a.at, b.at) > 1) lanes.push({ id: 'across', role: 'lane', axis: [a.p, b.p], width: 2 * Math.min(...yard.half), aim: 0, glide: 0 });
    });
  }
  const all = [...sites.flatMap((site) => wallsOfSite(body, site)), ...built.walls];
  const walls = new Walls(all, flat);
  const bridged = new Map(all.flatMap((w, i) => (w.bridged ? [[i, -1] as const] : [])));
  const net = joinLanes(lanes, upFromGround);
  return {
    body, plane, net, yards, walls,
    lanes: net.runs.map((run) => {
      const xy = run.points.map(flat);
      let [clear, grade] = [WIDEST, 0];
      for (let i = 0; i + 1 < xy.length; i++) {
        clear = walls.near(xy[i]!, xy[i + 1]!, clear, bridged);
        const l = away(xy[i]!, xy[i + 1]!);
        if (l > 1) grade = Math.max(grade, Math.atan(Math.abs(v3.len(run.points[i + 1]!) - v3.len(run.points[i]!)) / l));
      }
      return { ...run, xy, clear, grade, bends: bendsOf(xy) };
    }),
  };
}

function yardsOf(body: BodyDef, site: LaunchSiteDef, flat: (p: Vec3) => Xy): Yard[] {
  const of = (works: readonly EarthworkDef[] | undefined, latDeg: number, lonDeg: number, datum: number | null): Yard[] => {
    const own = tangentFrame(latLonToDir(latDeg * DEG, lonDeg * DEG));
    return (works ?? []).flatMap((w): Yard[] => {
      if (w.kind !== 'area') return [];
      const at = flat(overPlane(own, body.radius, w.east, w.north));
      const end = flat(overPlane(own, body.radius, w.east + Math.sin(w.headingDeg * DEG), w.north + Math.cos(w.headingDeg * DEG)));
      const l = away(at, end);
      const heights = w.heights && datum !== null ? ([datum + w.heights[0], datum + w.heights[1]] as const) : null;
      return [{ kind: w.mode === 'cut' ? 'dug' : w.markings?.kind === 'runway' ? 'runway' : 'paved', at, along: [(end[0] - at[0]) / l, (end[1] - at[1]) / l], half: [w.length / 2, w.width / 2], heights }];
    });
  };
  return [
    ...of(site.earthworks, site.location.latDeg, site.location.lonDeg, 0),
    ...padsOf(site).flatMap((pad) => {
      const { latDeg, lonDeg, padElevation } = padLocationOf(site, pad.id);
      return of(pad.earthworks, latDeg, lonDeg, typeof padElevation === 'number' ? padElevation : null);
    }),
  ];
}

/** Share of the way from the beginning of a yard to its end at a point of it; null: the point is not within `beyond` m of it. */
function within({ at, along, half }: Yard, [e, n]: Xy, beyond: number): number | null {
  const [x, y] = [e - at[0], n - at[1]];
  const s = x * along[0] + y * along[1];
  return Math.abs(s) <= half[0] + beyond && Math.abs(x * along[1] - y * along[0]) <= half[1] + beyond ? clamp(0.5 + s / (2 * half[0]), 0, 1) : null;
}

/** Where a line bends: by how much, and round what radius; a bare corner has none, and a line that turns by a little now and then has no bend. */
function bendsOf(xy: readonly Xy[]): Lane['bends'] {
  const out: (Lane['bends'][number] & { length: number })[] = [];
  let since = Infinity;
  for (let i = 1; i + 1 < xy.length; i++) {
    const [a, b, c] = [xy[i - 1]!, xy[i]!, xy[i + 1]!];
    const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
    since += Math.hypot(ux, uy);
    const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    if (Math.abs(turn) < 1e-3) continue;
    const before = out[out.length - 1];
    if (before && since <= CHORD && before.turn > 0 === turn > 0) {
      before.turn += turn;
      before.length += since;
      before.radius = before.length / Math.abs(before.turn);
    } else out.push({ turn, length: 0, radius: 0 });
    since = 0;
  }
  return out.filter((x) => Math.abs(x.turn) > CORNER);
}

// ------------------------------------------------------------------------------------------------ walls

const BUCKET = 32;

function toLine([px, py]: Xy, [ax, ay]: Xy, [bx, by]: Xy): number {
  const [dx, dy] = [bx - ax, by - ay];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  return Math.hypot(ax + dx * t - px, ay + dy * t - py);
}

function between(a: Xy, b: Xy, c: Xy, d: Xy): number {
  const side = (p: Xy, q: Xy, r: Xy): number => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0;
  return Math.min(toLine(a, c, d), toLine(b, c, d), toLine(c, a, b), toLine(d, a, b));
}

/** The walls of a country, found by where they are. */
class Walls {
  private readonly pieces: { a: Xy; b: Xy; wall: number }[] = [];
  private readonly at = new Map<number, number[]>();
  private readonly rings: (Xy[] | null)[];

  constructor(walls: readonly Wall[], flat: (p: Vec3) => Xy) {
    this.rings = walls.map(({ solid, line }, wall) => {
      const xy = line.map(flat);
      const ends = solid ? [...xy, xy[0]!] : xy;
      for (let i = 0; i + 1 < ends.length; i++) {
        const [a, b] = [ends[i]!, ends[i + 1]!];
        const n = Math.max(1, Math.ceil(away(a, b) / BUCKET));
        const point = (k: number): Xy => [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
        for (let k = 0; k < n; k++) {
          const piece = this.pieces.push({ a: point(k), b: point(k + 1), wall }) - 1;
          this.buckets(point(k), point(k + 1), WIDEST, (key) => {
            const all = this.at.get(key);
            if (all) all.push(piece);
            else this.at.set(key, [piece]);
          });
        }
      }
      return solid ? xy : null;
    });
  }

  private buckets(a: Xy, b: Xy, beyond: number, each: (key: number) => void): void {
    const [x0, x1] = [Math.floor((Math.min(a[0], b[0]) - beyond) / BUCKET), Math.floor((Math.max(a[0], b[0]) + beyond) / BUCKET)];
    const [y0, y1] = [Math.floor((Math.min(a[1], b[1]) - beyond) / BUCKET), Math.floor((Math.max(a[1], b[1]) + beyond) / BUCKET)];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) each(x * 0x1000000 + y);
  }

  /** The nearest a straight stretch comes to a wall, m, or `most`. `rooms`: walls that may be passed closer than others, or, below 0, through. */
  near(a: Xy, b: Xy, most: number, rooms?: ReadonlyMap<number, number>): number {
    let least = most;
    const n = Math.max(1, Math.ceil(away(a, b) / BUCKET));
    for (let k = 0; k < n; k++) {
      const p: Xy = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      const q: Xy = [a[0] + ((b[0] - a[0]) * (k + 1)) / n, a[1] + ((b[1] - a[1]) * (k + 1)) / n];
      this.buckets(p, q, 0, (key) => {
        for (const i of this.at.get(key) ?? []) {
          const piece = this.pieces[i]!;
          const room = rooms?.get(piece.wall);
          if (room !== undefined && room < 0) continue;
          const d = between(p, q, piece.a, piece.b);
          if (d < least && (room === undefined || d < room)) least = d;
        }
      });
    }
    return least;
  }

  /** Walls closer to a point than `most`, and how close; below 0: it is within one. */
  around(p: Xy, most: number): Map<number, number> {
    const out = new Map<number, number>();
    this.buckets(p, p, 0, (key) => {
      for (const i of this.at.get(key) ?? []) {
        const { a, b, wall } = this.pieces[i]!;
        const d = toLine(p, a, b);
        if (d < Math.min(most, out.get(wall) ?? Infinity)) out.set(wall, d);
      }
    });
    this.rings.forEach((ring, wall) => {
      if (ring && holds(ring, p)) out.set(wall, -1);
    });
    return out;
  }
}

function holds(ring: readonly Xy[], [x, y]: Xy): boolean {
  let inside = false;
  for (let i = 0, k = ring.length - 1; i < ring.length; k = i++) {
    const [ax, ay] = ring[i]!;
    const [bx, by] = ring[k]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

// ------------------------------------------------------------------------------------------------ who comes through

interface Mover {
  use: Use;
  width: number;
  /** Of its turning circle, m. */
  radius: number;
  grade: number;
  bare: number;
  /** Lowest ground a ship passes over. */
  bed: number;
}

function moverOf(use: Use, { ground, sea, size }: Capabilities, level: number): Mover {
  if (use === 'sea') return { use, width: sea?.beam ?? size.width, radius: sea?.turnRadius ?? size.length, grade: Infinity, bare: 1, bed: level - (sea?.draught ?? size.below) - KEEL };
  const bare = ground && ground.rough > 0 ? clamp(ground.road / ground.rough, ...BARE) : BARE[1];
  return { use, width: size.width, radius: ground?.turnRadius ?? size.length, grade: ground?.grade ?? 0.1, bare, bed: -Infinity };
}

/**
 * Whether a corner is passed without leaving a paving `width` wide by whoever comes to it on the outside, cuts it on the inside and
 * leaves it on the outside again. `radius`: that of the bend itself. Where two ways meet the paving of both is there.
 */
function rounds(m: Mover, turn: number, radius: number, width: number, meets: boolean): boolean {
  const half = Math.abs(turn) / 2;
  if (half >= SHARPEST) return false;
  const c = Math.cos(half);
  const room = (width - m.width) / 2;
  return Math.max(0, m.radius - radius) * (1 / c - 1) <= room / c + (meets ? cutOf(half, width, m.width) : room);
}

/** m the middle of a vehicle may come off the corner of two ways to its inside. */
const cutOf = (half: number, width: number, own: number): number => (width / Math.cos(half) - own) / 2;

const LIMITS: readonly (readonly [say: string, bars: (l: Lane, m: Mover) => boolean])[] = [
  ['A wall stands too close to the road there.', (l, m) => l.clear < m.width / 2],
  ['The road there is too narrow for it.', (l, m) => l.width < m.width],
  ['The road there is too steep for it.', (l, m) => l.grade > m.grade],
  ['The road there bends too sharply for it.', (l, m) => l.bends.some((b) => !rounds(m, b.turn, b.radius, l.width, false))],
];

// ------------------------------------------------------------------------------------------------ open ground

interface Spot {
  height: number | null;
  /** What a metre here costs, by the metre on a road. */
  cost: number;
  no: No | null;
}

interface Leg {
  points: Xy[];
  cost: number;
}

/** Open ground as one vehicle finds it on one errand. */
class Open {
  /** What was in the way so far. */
  readonly met = new Set<No>();
  private readonly rooms: Map<number, number>;
  private readonly clear: number;

  constructor(
    private readonly c: Country,
    private readonly m: Mover,
    private readonly lie: Lie,
    from: Xy,
    to: Xy,
  ) {
    this.clear = m.width / 2 + ROOM;
    // Whoever stands close to a wall may leave it, and come as close to one as they are to stand.
    this.rooms = c.walls.around(from, this.clear);
    for (const [wall, d] of c.walls.around(to, this.clear)) if (d >= 0) this.rooms.set(wall, Math.min(d, this.rooms.get(wall) ?? Infinity));
    this.runway = [from, to].some((p) => c.yards.some((y) => y.kind === 'runway' && within(y, p, 0) !== null));
  }

  /** One of its ends is on a runway: then it has business there. */
  private readonly runway: boolean;

  private no(why: No): Spot {
    this.met.add(why);
    return { height: null, cost: Infinity, no: why };
  }

  spot(p: Xy): Spot {
    const { m, c } = this;
    let made: number | null = null;
    let paved = false;
    for (const yard of c.yards) {
      const s = within(yard, p, 0);
      if (s === null) continue;
      if (yard.kind === 'runway' && m.use === 'road' && !this.runway) return this.no('runway');
      paved ||= yard.kind !== 'dug';
      if (yard.heights) made = yard.heights[0] + (yard.heights[1] - yard.heights[0]) * s;
    }
    if (m.use === 'sea') {
      const bed = made ?? this.lie(overPlane(c.plane, c.body.radius, ...p))?.height ?? null;
      return bed !== null && bed > m.bed ? this.no('shallow') : { height: c.body.ocean?.seaLevel ?? 0, cost: 1, no: null };
    }
    if (paved && made !== null) return { height: made, cost: PAVED, no: null };
    const ground = this.lie(overPlane(c.plane, c.body.radius, ...p));
    if (paved || ground === null) return { height: ground?.height ?? null, cost: paved ? PAVED : m.bare, no: null };
    if (ground.height < (c.body.ocean?.seaLevel ?? -Infinity)) return this.no('water');
    const slope = ground.slope ?? 0;
    return slope > m.grade ? this.no('steep') : { height: ground.height, cost: m.bare * (1 + (slope / STEEP) ** 2), no: null };
  }

  /** No wall is too close to a straight stretch. */
  passes(a: Xy, b: Xy): boolean {
    if (this.c.walls.near(a, b, this.clear, this.rooms) >= this.clear) return true;
    this.met.add('wall');
    return false;
  }

  /** What it costs to go straight; null: it cannot be done. (What it stands on already is not asked about.) */
  straight(a: Xy, b: Xy, at: (p: Xy) => Spot = (p) => this.spot(p)): number | null {
    if (!this.passes(a, b)) return null;
    const l = away(a, b);
    const n = Math.max(1, Math.ceil(l / (this.m.use === 'sea' ? Math.max(3 * CELL, l / 200) : l > 25 * CELL ? 2 * CELL : CELL)));
    let cost = 0;
    for (let k = 1; k <= n; k++) {
      const s = at([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
      if (s.no !== null) return null;
      cost += (s.cost * l) / n;
    }
    return cost;
  }

  /** Round what is in the way. */
  round(a: Xy, b: Xy): Leg | null {
    const there = this.search(a, b);
    if (typeof there === 'object') return there;
    // (Out in the open a search never ends; from within the walls it does at once.)
    const back = there === 'enclosed' ? there : this.search(b, a);
    return typeof back === 'object' ? { points: back.points.reverse(), cost: back.cost } : null;
  }

  private search(a: Xy, b: Xy): Leg | 'enclosed' | 'lost' {
    const l = away(a, b);
    if (l < 1e-6) return { points: [a, b], cost: 0 };
    const n = Math.max(1, Math.round(l / Math.max(this.m.use === 'sea' ? 3 * CELL : CELL, l / 60)));
    const [ue, un] = [(b[0] - a[0]) / n, (b[1] - a[1]) / n];
    const cell = l / n;
    const SPAN = 4096;
    const key = (i: number, k: number): number => (i + SPAN / 2) * SPAN + k + SPAN / 2;
    const place = (id: number): Xy => {
      const [i, k] = [Math.floor(id / SPAN) - SPAN / 2, (id % SPAN) - SPAN / 2];
      return [a[0] + i * ue - k * un, a[1] + i * un + k * ue];
    };
    const spots = new Map<number, Spot>();
    const spotOf = (id: number): Spot => {
      let s = spots.get(id);
      if (s === undefined) spots.set(id, (s = this.spot(place(id))));
      return s;
    };
    const [first, goal] = [key(0, 0), key(n, 0)];
    const least = Math.min(PAVED, this.m.bare);
    const left = (id: number): number => {
      const [i, k] = [Math.abs(n - (Math.floor(id / SPAN) - SPAN / 2)), Math.abs((id % SPAN) - SPAN / 2)];
      return cell * least * (Math.max(i, k) + (Math.SQRT2 - 1) * Math.min(i, k));
    };
    const cost = new Map([[first, 0]]);
    const from = new Map<number, number>();
    const done = new Set<number>();
    const queue = new Queue();
    queue.push(first, left(first));
    for (let id = queue.pop(); id !== null; id = queue.pop()) {
      if (id === goal) return this.pulled(id, from, cost.get(id)!, place, [ue, un], a, spotOf, key);
      if (done.has(id)) continue;
      done.add(id);
      if (done.size > MOST_CELLS) return 'lost';
      const p = place(id);
      for (let i = -1; i <= 1; i++) {
        for (let k = -1; k <= 1; k++) {
          const next = id + i * SPAN + k;
          if ((i === 0 && k === 0) || done.has(next)) continue;
          const s = spotOf(next);
          if (s.no !== null) continue;
          const now = cost.get(id)! + s.cost * cell * (i !== 0 && k !== 0 ? Math.SQRT2 : 1);
          if (now >= (cost.get(next) ?? Infinity) || !this.passes(p, place(next))) continue;
          cost.set(next, now);
          from.set(next, id);
          queue.push(next, now + left(next));
        }
      }
    }
    return 'enclosed';
  }

  /** The way through the cells with every corner taken out that need not be there. */
  private pulled(goal: number, from: ReadonlyMap<number, number>, cost: number, place: (id: number) => Xy, [ue, un]: Xy, a: Xy, spotOf: (id: number) => Spot, key: (i: number, k: number) => number): Leg {
    const cells: Xy[] = [];
    for (let id: number | undefined = goal; id !== undefined; id = from.get(id)) cells.push(place(id));
    cells.reverse();
    const l2 = ue * ue + un * un;
    const at = ([e, n]: Xy): Spot => spotOf(key(Math.round(((e - a[0]) * ue + (n - a[1]) * un) / l2), Math.round(((n - a[1]) * ue - (e - a[0]) * un) / l2)));
    const points = [cells[0]!];
    for (let i = 0; i < cells.length - 1; ) {
      let k = i + 1;
      while (k + 1 < cells.length && this.straight(cells[i]!, cells[k + 1]!, at) !== null) k++;
      points.push(cells[k]!);
      i = k;
    }
    return { points, cost };
  }
}

/** What is cheapest comes out first; of two that cost the same the one that went in first. */
class Queue {
  private readonly heap: { id: number; at: number; n: number }[] = [];
  private count = 0;

  private before(i: number, k: number): boolean {
    const [a, b] = [this.heap[i]!, this.heap[k]!];
    return a.at < b.at || (a.at === b.at && a.n < b.n);
  }

  private swap(i: number, k: number): void {
    [this.heap[i], this.heap[k]] = [this.heap[k]!, this.heap[i]!];
  }

  push(id: number, at: number): void {
    let i = this.heap.push({ id, at, n: this.count++ }) - 1;
    for (let up = (i - 1) >> 1; i > 0 && this.before(i, up); i = up, up = (i - 1) >> 1) this.swap(i, up);
  }

  pop(): number | null {
    if (this.heap.length === 0) return null;
    this.swap(0, this.heap.length - 1);
    const { id } = this.heap.pop()!;
    for (let i = 0; ; ) {
      let least = i;
      for (const k of [2 * i + 1, 2 * i + 2]) if (k < this.heap.length && this.before(k, least)) least = k;
      if (least === i) return id;
      this.swap(i, least);
      i = least;
    }
  }
}

// ------------------------------------------------------------------------------------------------ along the roads

/** A place of a lane that is come to over open ground, and the way between. */
interface Access {
  lane: number;
  /** m along it. */
  at: number;
  leg: Leg;
}

/** The place of a line nearest to a point: how far off, and metres along. */
function nearest(xy: readonly Xy[], p: Xy): { off: number; at: number; p: Xy } {
  let best = { off: Infinity, at: 0, p };
  let s = 0;
  for (let i = 0; i + 1 < xy.length; i++) {
    const [a, b] = [xy[i]!, xy[i + 1]!];
    const l = away(a, b);
    const t = l === 0 ? 0 : clamp(((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (l * l), 0, 1);
    const q: Xy = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const off = away(p, q);
    if (off < best.off) best = { off, at: s + t * l, p: q };
    s += l;
  }
  return best;
}

/** Where a place meets the roads: on one it stands on, else straight to the nearest, else round what is in the way. */
function accessTo(c: Country, open: Open, p: Xy, usable: readonly boolean[], outward: boolean): Access[] {
  const all = c.lanes.flatMap((lane, i) => (usable[i] ? [{ lane: i, ...nearest(lane.xy, p) }] : [])).filter((x) => x.off <= TO_ROAD).sort((a, b) => a.off - b.off || a.lane - b.lane);
  const on = all.filter((x) => x.off <= c.lanes[x.lane]!.width / 2 && open.passes(p, x.p));
  if (on.length > 0) return on.map((x) => ({ lane: x.lane, at: x.at, leg: { points: [], cost: x.off } }));
  const out: Access[] = [];
  let closest = Infinity;
  for (const { lane, at, off, p: q } of all.slice(0, LOOKS)) {
    if (out.length >= FREE || off > 2 * closest + 100) break;
    const cost = outward ? open.straight(p, q) : open.straight(q, p);
    if (cost === null) continue;
    closest = Math.min(closest, off);
    out.push({ lane, at, leg: { points: outward ? [p, q] : [q, p], cost } });
  }
  if (out.length > 0) return out;
  for (const { lane, at, p: q } of all.slice(0, FREE)) {
    const leg = outward ? open.round(p, q) : open.round(q, p);
    if (leg !== null) return [{ lane, at, leg }];
  }
  return [];
}

interface Stretch {
  lane: number;
  from: number;
  to: number;
}

interface Drive {
  first: Access;
  last: Access;
  stretches: Stretch[];
  cost: number;
}

/** The cheapest way over the lanes between two places of them. A lane is left only by a turn the vehicle can make. */
function drive(c: Country, m: Mover, firsts: readonly Access[], lasts: readonly Access[], usable: readonly boolean[], turns: boolean): Drive | null {
  const { lanes } = c;
  /** By lane and direction (one way, the other): what it costs to come to its beginning, and from where. */
  const cost = new Float64Array(2 * lanes.length).fill(Infinity);
  const from = new Array<{ state: number } | { first: Access } | null>(2 * lanes.length).fill(null);
  const done = new Uint8Array(2 * lanes.length);
  const back = (state: number): boolean => state % 2 === 1;
  const laneOf = (state: number): Lane => lanes[state >> 1]!;
  const endOf = (state: number): number => (back(state) ? laneOf(state).from : laneOf(state).to);
  const startOf = (state: number): number => (back(state) ? laneOf(state).to : laneOf(state).from);
  /** The way it goes at its beginning and at its end. */
  const heading = (state: number, atEnd: boolean): Xy => {
    const { xy } = laneOf(state);
    const i = atEnd === back(state) ? 0 : xy.length - 2;
    const [a, b] = back(state) ? [xy[i + 1]!, xy[i]!] : [xy[i]!, xy[i + 1]!];
    const l = away(a, b) || 1;
    return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  };
  const byStart = new Map<number, number[]>();
  for (let state = 0; state < cost.length; state++) {
    if (!usable[state >> 1]) continue;
    const at = startOf(state);
    byStart.set(at, [...(byStart.get(at) ?? []), state]);
  }
  const leave = (state: number, spent: number, by: { state: number } | { first: Access }): void => {
    const [ex, ey] = heading(state, true);
    for (const next of byStart.get(endOf(state)) ?? []) {
      if (next >> 1 === state >> 1 || spent >= cost[next]!) continue;
      const [sx, sy] = heading(next, false);
      const turn = Math.atan2(ex * sy - ey * sx, ex * sx + ey * sy);
      if (turns && Math.abs(turn) > CORNER && !rounds(m, turn, 0, Math.min(laneOf(state).width, laneOf(next).width), true)) continue;
      cost[next] = spent;
      from[next] = by;
    }
  };
  let best: { cost: number; end: number | null; first: Access | null; last: Access } | null = null;
  for (const last of lasts) {
    for (const first of firsts) {
      if (first.lane !== last.lane) continue;
      const total = first.leg.cost + Math.abs(last.at - first.at) + last.leg.cost;
      if (!best || total < best.cost) best = { cost: total, end: null, first, last };
    }
  }
  // (Whoever sets out on a lane goes to either end of it.)
  for (const first of firsts) {
    leave(2 * first.lane, first.leg.cost + lanes[first.lane]!.length - first.at, { first });
    leave(2 * first.lane + 1, first.leg.cost + first.at, { first });
  }
  for (;;) {
    let state = -1;
    for (let i = 0; i < cost.length; i++) if (!done[i] && cost[i]! < (state < 0 ? Infinity : cost[state]!)) state = i;
    if (state < 0 || (best && cost[state]! >= best.cost)) break;
    done[state] = 1;
    const { length } = laneOf(state);
    for (const last of lasts) {
      if (last.lane !== state >> 1) continue;
      const total = cost[state]! + (back(state) ? length - last.at : last.at) + last.leg.cost;
      if (!best || total < best.cost) best = { cost: total, end: state, first: null, last };
    }
    leave(state, cost[state]! + length, { state });
  }
  if (best === null) return null;
  const { last } = best;
  if (best.end === null) return { first: best.first!, last, stretches: [{ lane: last.lane, from: best.first!.at, to: last.at }], cost: best.cost };
  const stretches: Stretch[] = [{ lane: last.lane, from: back(best.end) ? laneOf(best.end).length : 0, to: last.at }];
  for (let by = from[best.end]!; ; by = from[by.state]!) {
    const next = stretches[0]!;
    if ('first' in by) {
      const { first } = by;
      const begins = next.from === 0 ? lanes[next.lane]!.from : lanes[next.lane]!.to;
      stretches.unshift({ lane: first.lane, from: first.at, to: lanes[first.lane]!.to === begins && !(lanes[first.lane]!.from === begins && first.at < lanes[first.lane]!.length / 2) ? lanes[first.lane]!.length : 0 });
      return { first, last, stretches, cost: best.cost };
    }
    stretches.unshift({ lane: by.state >> 1, from: back(by.state) ? laneOf(by.state).length : 0, to: back(by.state) ? 0 : laneOf(by.state).length });
  }
}

// ------------------------------------------------------------------------------------------------ the way

/** The way from one place to another, both in the axes that turn with the body. */
export function wayOver(c: Country, lie: Lie, use: Use, from: Vec3, to: Vec3, caps: Capabilities): Way {
  const { radius, ocean } = c.body;
  const flat = (p: Vec3): Xy => onPlane(c.plane, radius, p);
  const [a, b] = [flat(from), flat(to)];
  if (use === 'sea' && ocean === undefined) return { why: 'There is no sea there.' };
  const m = moverOf(use, caps, ocean?.seaLevel ?? 0);
  const open = new Open(c, m, lie, a, b);
  const distance = away(a, b);
  const heightOf = (p: Xy): number => open.spot(p).height ?? v3.len(from) - radius;
  const raised = (p: Xy): Vec3 => {
    const dir = overPlane(c.plane, radius, ...p);
    return v3.scale(dir, radius + heightOf(p));
  };
  const over = ({ points }: Leg): Point[] => points.map((p, i) => ({ p: i === 0 && p === a ? from : i === points.length - 1 && p === b ? to : raised(p), width: 0 }));
  const answer = (points: Point[]): Way => {
    const eased = ease([{ p: from, width: points[0]!.width }, ...points, { p: to, width: points[points.length - 1]!.width }], m, (p, q) => open.passes(flat(p), flat(q)));
    return { points: eased.map((x) => v3.clone(x.p)), widths: eased.map((x) => x.width) };
  };
  if (use !== 'sea' && [...c.walls.around(b, 0)].some(([wall, d]) => d < 0 && !c.walls.around(a, 0).has(wall))) return { why: WHY[0]![1] };
  const there = open.spot(b);
  if (there.no !== null) return { why: there.no === 'steep' ? 'It is too steep to stand there.' : there.no === 'shallow' ? 'The water there is too shallow for it.' : 'That place is under water.' };

  const straight = distance <= (use === 'sea' ? AT_SEA : TO_ROAD) ? open.straight(a, b) : null;
  let road: Drive | null = null;
  let refused: string | null = null;
  if (c.lanes.length > 0) {
    const usable = c.lanes.map((l) => LIMITS.every(([, bars]) => !bars(l, m)));
    const [firsts, lasts] = [accessTo(c, open, a, usable, true), accessTo(c, open, b, usable, false)];
    road = drive(c, m, firsts, lasts, usable, true);
    if (road === null) {
      // Is it the vehicle, for which this road was not made, or is there none?
      const any = c.lanes.map((l) => l.clear > 0);
      const other = drive(c, m, accessTo(c, open, a, any, true), accessTo(c, open, b, any, false), any, false);
      if (other !== null) refused = LIMITS.find(([, bars]) => other.stretches.some((s) => bars(c.lanes[s.lane]!, m)))?.[0] ?? LIMITS[LIMITS.length - 1]![0];
    }
  }
  if (straight !== null && (road === null || straight <= road.cost)) return answer([{ p: from, width: 0 }, { p: to, width: 0 }]);
  const beside = straight === null && road !== null && distance <= CLOSE ? open.round(a, b) : null;
  if (beside !== null && beside.cost <= road!.cost) return answer(over(beside));
  // (Where the open ground meets the road, the road says how high it is.)
  if (road !== null) return answer([...over(road.first.leg).slice(0, -1), ...alongRoad(c, road), ...over(road.last.leg).slice(1)]);
  if (distance > (use === 'sea' ? AT_SEA : OVERLAND)) return { why: refused ?? TOO_FAR };
  const round = open.round(a, b);
  if (round !== null) return answer(over(round));
  return { why: refused ?? WHY.find(([no]) => open.met.has(no))?.[1] ?? NO_WAY };
}

interface Point {
  p: Vec3;
  width: number;
}

/** The middle of the lanes from the first to the last. Whoever stands beside it comes to it at a slant and does not turn on the spot. */
function alongRoad(c: Country, { stretches, first, last }: Drive): Point[] {
  return stretches.flatMap(({ lane, from, to }, i): Point[] => {
    const { points, width } = c.lanes[lane]!;
    const length = lengthOf(points);
    const forth = to >= from ? 1 : -1;
    const room = Math.abs(to - from) / 2;
    const slant = (at: Access | null): number => (at !== null && at.leg.points.length === 0 ? Math.min(room, 4 * at.leg.cost) : 0);
    const [s, e] = [from + forth * slant(i === 0 ? first : null), to - forth * slant(i === stretches.length - 1 ? last : null)];
    const [low, high] = [clamp(Math.min(s, e), 0, length), clamp(Math.max(s, e), 0, length)];
    if (high - low < 1e-6) return [];
    const line = cut(points, low, high).map((p) => ({ p, width }));
    return forth > 0 ? line : line.reverse();
  });
}

/** A line whose corners a vehicle can go round: each is cut by a curve no tighter than its turning circle, as far as there is room and paving. */
function ease(line: readonly Point[], m: Mover, free: (a: Vec3, b: Vec3) => boolean): Point[] {
  const up = v3.normalize(line[0]!.p);
  const level = (a: Vec3, b: Vec3): Vec3 => v3.reject(v3.sub(b, a), up);
  // (The ends are where they were asked for.)
  const [first, last] = [line[0]!, line[line.length - 1]!];
  const pts = [first];
  for (const x of line) if (v3.len(level(pts[pts.length - 1]!.p, x.p)) > SAME) pts.push(x);
  if (pts.length > 1 && v3.len(level(pts[pts.length - 1]!.p, last.p)) <= SAME) pts.pop();
  pts.push(last);
  const along = [0];
  for (let i = 1; i < pts.length; i++) along.push(along[i - 1]! + v3.dist(pts[i - 1]!.p, pts[i]!.p));
  const place = (s: number): Vec3 => {
    const i = clamp(along.findLastIndex((x) => x <= s), 0, pts.length - 2);
    return v3.lerp(pts[i]!.p, pts[i + 1]!.p, (s - along[i]!) / (along[i + 1]! - along[i]!));
  };
  const corners = pts.flatMap((x, i) => {
    if (i === 0 || i === pts.length - 1) return [];
    const turn = v3.angle(level(pts[i - 1]!.p, x.p), level(x.p, pts[i + 1]!.p));
    return turn > CORNER ? [{ i, half: Math.min(turn / 2, SHARPEST) }] : [];
  });
  const out: Point[] = [];
  let next = 0;
  corners.forEach(({ i, half }, k) => {
    const s = along[i]!;
    const before = s - (k === 0 ? 0 : along[corners[k - 1]!.i]!);
    const after = (k === corners.length - 1 ? along[along.length - 1]! : along[corners[k + 1]!.i]!) - s;
    const paving = Math.min(pts[i - 1]!.width, pts[i]!.width, pts[i + 1]!.width);
    const cut = paving > 0 ? (2 * Math.max(0, cutOf(half, paving, m.width))) / Math.sin(half) : Infinity;
    let t = Math.min((m.radius * Math.sin(half)) / Math.cos(half) ** 2, cut, 0.49 * before, 0.49 * after);
    const steps = Math.ceil((2 * half) / EASE);
    let curve: Vec3[] = [];
    for (let tries = 0; tries < 4 && curve.length === 0; tries++, t /= 2) {
      const [a, b, corner] = [place(s - t), place(s + t), pts[i]!.p];
      const line = Array.from({ length: steps + 1 }, (_, j) => v3.lerp(v3.lerp(a, corner, j / steps), v3.lerp(corner, b, j / steps), j / steps));
      if (!line.every((p, j) => j === 0 || free(line[j - 1]!, p))) continue;
      curve = line;
      for (; next < pts.length && along[next]! < s - t; next++) out.push(pts[next]!);
      out.push(...curve.map((p) => ({ p, width: pts[i]!.width })));
      while (next < pts.length && along[next]! <= s + t) next++;
    }
  });
  out.push(...pts.slice(next));
  return out;
}
