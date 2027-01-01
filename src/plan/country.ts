/**
 * WHAT A PLACE IS LIKE for whoever comes through on wheels or by water: its lanes as one net, what is paved, levelled or dug, and its walls,
 * seen from above on one plane. Made once from the files of the sites and the modules of the towns there, and kept.
 */
import type { BodyDef, EarthworkDef, LaunchSiteDef } from '@/core/contracts/defs';
import type { PlanWorld, Strip } from '@/core/contracts/plan';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { overPlane, tangentFrame, type TangentFrame } from '@/core/geo/tangentPlane';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { joinLanes, type LaneNet, type Run, stripsOfSite, upFromGround } from '@/sim/world/strips';
import { type Wall, wallsOfSite } from '@/sim/world/walls';

export type Use = Parameters<PlanWorld['route']>[0];

/** m east and north on the plane of a country. */
export type Xy = readonly [e: number, n: number];

/** What people have built beside a site, in the axes that turn with the body. */
export interface Built {
  lanes: readonly Strip[];
  walls: readonly Wall[];
}

/** The most room that is looked for beside a road, m. Walls are found at once within that; only a ship asks for more. */
export const WIDEST = 12;
/** Corners sharper than this, rad, are rounded; at a vertex of a line that turns more it is a corner and no bend. */
export const CORNER = 12 * DEG;
/** The longest piece of a round bend, m: what turns after a longer one is another bend. */
const CHORD = 6;

export interface Lane extends Run {
  xy: Xy[];
  /** m from its middle to the nearest wall. */
  clear: number;
  /** The steepest of it, rad. */
  grade: number;
  bends: { turn: number; radius: number }[];
}

/** A rectangle that somebody has levelled, paved or dug. */
export interface Yard {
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
  /** The yards a point may lie on. */
  yards(p: Xy): readonly Yard[];
  walls: Walls;
  /** Somebody may have shaped the ground within `reach` m of a point: there it is as fine as what they made. */
  worked(p: Xy, reach: number): boolean;
}

export const onPlane = ({ east, north }: TangentFrame, radius: number, p: Vec3): Xy => {
  const l = radius / v3.len(p);
  return [v3.dot(p, east) * l, v3.dot(p, north) * l];
};

export const away = (a: Xy, b: Xy): number => Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2);

/** What a place is like for whoever comes through, made once from its files. `middle`: any point near it. */
export function countryOf(body: BodyDef, middle: Vec3, sites: readonly LaunchSiteDef[], built: Built, use: Use): Country {
  const plane = tangentFrame(v3.normalize(middle));
  const flat = (p: Vec3): Xy => onPlane(plane, body.radius, p);
  const works = sites.flatMap((site) => worksOf(body, site, flat));
  const stretches = works.flatMap(({ line, beside }) =>
    line.slice(0, Math.max(1, line.length - 1)).map((a, i) => {
      const b = line[i + 1] ?? a;
      return { a, b, middle: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as const, half: away(a, b) / 2, beside };
    }),
  );
  const furthest = Math.max(-Infinity, ...stretches.map(({ middle, half, beside }) => Math.hypot(...middle) + half + beside));
  const yards = works.flatMap(({ yard }) => yard ?? []);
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
    body, plane, net, walls,
    yards: byPlace(yards),
    worked: (p, reach) => Math.hypot(...p) <= furthest + reach && stretches.some(({ a, b, middle, half, beside }) => away(p, middle) <= half + beside + reach && toLine(p, a, b) <= beside + reach),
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

/** Everything that shapes the ground of a site: its line on the plane and how far to its sides it reaches, and what of it is a yard. */
function worksOf(body: BodyDef, site: LaunchSiteDef, flat: (p: Vec3) => Xy): { line: Xy[]; beside: number; yard: Yard | null }[] {
  const of = (works: readonly EarthworkDef[] | undefined, latDeg: number, lonDeg: number, datum: number | null): { line: Xy[]; beside: number; yard: Yard | null }[] => {
    const own = tangentFrame(latLonToDir(latDeg * DEG, lonDeg * DEG));
    const at = (e: number, n: number): Xy => flat(overPlane(own, body.radius, e, n));
    return (works ?? []).map((w) => {
      const beside = w.width / 2 + (w.shoulder?.width ?? 0) + (w.blend ?? 0);
      if (w.kind === 'ribbon') return { line: w.points.map(([e, n]) => at(e, n)), beside: beside + w.bend, yard: null };
      const [e, n] = [Math.sin(w.headingDeg * DEG), Math.cos(w.headingDeg * DEG)];
      const end = (s: number): Xy => at(w.east + (e * w.length * s) / 2, w.north + (n * w.length * s) / 2);
      const [middle, ahead] = [at(w.east, w.north), at(w.east + e, w.north + n)];
      const l = away(middle, ahead);
      const heights = w.heights && datum !== null ? ([datum + w.heights[0], datum + w.heights[1]] as const) : null;
      const kind = w.mode === 'cut' ? 'dug' : w.markings?.kind === 'runway' ? 'runway' : 'paved';
      return { line: [end(-1), end(1)], beside, yard: { kind, at: middle, along: [(ahead[0] - middle[0]) / l, (ahead[1] - middle[1]) / l], half: [w.length / 2, w.width / 2], heights } };
    });
  };
  return [
    ...of(site.earthworks, site.location.latDeg, site.location.lonDeg, 0),
    ...padsOf(site).flatMap((pad) => {
      const { latDeg, lonDeg, padElevation } = padLocationOf(site, pad.id);
      const at = flat(latLonToDir(latDeg * DEG, lonDeg * DEG));
      return [{ line: [at], beside: pad.blendRadius, yard: null }, ...of(pad.earthworks, latDeg, lonDeg, typeof padElevation === 'number' ? padElevation : null)];
    }),
  ];
}

/** The yards by the squares they touch: most points are on none. */
function byPlace(yards: readonly Yard[]): Country['yards'] {
  const at = new Map<number, Yard[]>();
  for (const yard of yards) {
    const reach = Math.hypot(...yard.half);
    squares(yard.at, yard.at, reach, YARDS, (key) => {
      const all = at.get(key);
      if (all) all.push(yard);
      else at.set(key, [yard]);
    });
  }
  const none: Yard[] = [];
  return ([e, n]) => at.get(squareAt(e, n, YARDS)) ?? none;
}

/** Share of the way from the beginning of a yard to its end at a point of it; null: the point is not within `beyond` m of it. */
export function within({ at, along, half }: Yard, [e, n]: Xy, beyond: number): number | null {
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
/** Side of a square yards are found by, m. */
const YARDS = 128;

const squareAt = (e: number, n: number, side: number): number => Math.floor(e / side) * 0x1000000 + Math.floor(n / side);

/** The squares a stretch, `beyond` m wide to each side, may touch. */
function squares(a: Xy, b: Xy, beyond: number, side: number, each: (key: number) => void): void {
  const [x0, x1] = [Math.floor((Math.min(a[0], b[0]) - beyond) / side), Math.floor((Math.max(a[0], b[0]) + beyond) / side)];
  const [y0, y1] = [Math.floor((Math.min(a[1], b[1]) - beyond) / side), Math.floor((Math.max(a[1], b[1]) + beyond) / side)];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) each(x * 0x1000000 + y);
}

export function toLine([px, py]: Xy, [ax, ay]: Xy, [bx, by]: Xy): number {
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
export class Walls {
  private readonly pieces: { a: Xy; b: Xy; wall: number }[] = [];
  private readonly at = new Map<number, number[]>();
  private readonly rings: (Xy[] | null)[];
  /** Grounds within walls that can be come to. */
  private readonly grounds: { wall: number; ring: Xy[] }[];
  /** Walls up to this number are those of `others`. */
  private readonly first: number;
  readonly count: number;

  /** `others`: these are there besides, for the one way that is asked for. `stand`: they are craft and things that stand about and may be gone tomorrow. */
  constructor(walls: readonly Wall[], flat: (p: Vec3) => Xy, private readonly others: Walls | null = null, private readonly stand = false) {
    const first = (this.first = others?.count ?? 0);
    this.count = first + walls.length;
    this.grounds = walls.flatMap(({ into }, i) => into.map((ring) => ({ wall: first + i, ring: ring.map(flat) })));
    this.rings = walls.map(({ solid, line }, i) => {
      const wall = first + i;
      const xy = line.map(flat);
      const ends = solid ? [...xy, xy[0]!] : xy;
      for (let i = 0; i + 1 < ends.length; i++) {
        const [a, b] = [ends[i]!, ends[i + 1]!];
        const n = Math.max(1, Math.ceil(away(a, b) / BUCKET));
        const point = (k: number): Xy => [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
        for (let k = 0; k < n; k++) {
          const piece = this.pieces.push({ a: point(k), b: point(k + 1), wall }) - 1;
          squares(point(k), point(k + 1), WIDEST, BUCKET, (key) => {
            const all = this.at.get(key);
            if (all) all.push(piece);
            else this.at.set(key, [piece]);
          });
        }
      }
      return solid ? xy : null;
    });
  }

  /** The nearest a straight stretch comes to a wall, m, or `most`. `rooms`: walls that may be passed closer than others, or, below 0, through. */
  near(a: Xy, b: Xy, most: number, rooms?: ReadonlyMap<number, number>): number {
    return this.toOwn(a, b, this.others === null ? most : this.others.near(a, b, most, rooms), rooms);
  }

  /** The same to what only stands there. */
  nearStanding(a: Xy, b: Xy, most: number, rooms?: ReadonlyMap<number, number>): number {
    const least = this.others === null ? most : this.others.nearStanding(a, b, most, rooms);
    return this.stand ? this.toOwn(a, b, least, rooms) : least;
  }

  private toOwn(a: Xy, b: Xy, least: number, rooms: ReadonlyMap<number, number> | undefined): number {
    const n = Math.max(1, Math.ceil(away(a, b) / BUCKET));
    for (let k = 0; k < n; k++) {
      const p: Xy = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      const q: Xy = [a[0] + ((b[0] - a[0]) * (k + 1)) / n, a[1] + ((b[1] - a[1]) * (k + 1)) / n];
      squares(p, q, Math.max(0, least - WIDEST), BUCKET, (key) => {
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
    const out = this.others?.around(p, most) ?? new Map<number, number>();
    squares(p, p, Math.max(0, most - WIDEST), BUCKET, (key) => {
      for (const i of this.at.get(key) ?? []) {
        const { a, b, wall } = this.pieces[i]!;
        const d = toLine(p, a, b);
        if (d < Math.min(most, out.get(wall) ?? Infinity)) out.set(wall, d);
      }
    });
    this.rings.forEach((ring, wall) => {
      if (ring && holds(ring, p)) out.set(this.first + wall, -1);
    });
    return out;
  }

  /** Something stands on a point. */
  held(p: Xy): boolean {
    return (this.stand && this.rings.some((ring) => ring !== null && holds(ring, p))) || this.others?.held(p) === true;
  }

  /** The walls that let in whoever is bound for that point. */
  open(p: Xy): number[] {
    return [...(this.others?.open(p) ?? []), ...this.grounds.filter(({ ring }) => holds(ring, p)).map(({ wall }) => wall)];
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

