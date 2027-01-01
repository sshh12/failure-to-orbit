/**
 * THE WAY THERE for what rolls or floats: along roads and taxiways where there are any, over open ground to the nearest and off it again,
 * over water that is deep enough. Worked out on the plane of the place, seen from above, from what the files of a site and the modules of
 * a town say; the ground is asked about only where no road is.
 */
import type { Capabilities, PlanWorld } from '@/core/contracts/plan';
import { overPlane } from '@/core/geo/tangentPlane';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { cut, lengthOf } from '@/sim/world/strips';
import { away, CORNER, type Country, type Lane, onPlane, type Use, type Xy } from './country';
import type { Lie } from './lie';
import { type Leg, type Mover, type No, Open } from './open';
import { type Point, rounds, turned } from './turn';

export type Way = ReturnType<PlanWorld['route']>;

/** The furthest a road is looked for, and a way over open ground, m. */
const TO_ROAD = 3000;
const OVERLAND = 5000;
const AT_SEA = 100e3;
/** As near as this, m, nobody takes the road only because something stands in between. */
const CLOSE = 300;
/** Roads looked at from one place, and those of them that are compared. */
const LOOKS = 12;
const FREE = 3;
/** Water under a keel, m. */
const KEEL = 2;
/** What a metre over ground that nobody has made costs beside one on a road. */
const BARE = [1.3, 10] as const;
/** Room to each side with which a vehicle can go round what has a corner, by its turning circle. */
const WIDE = 1.25;
/** Points this far apart are asked whether their ground is in, m. */
const LOOK = 50;

/** Said of the first of these that was met: where that closes the way, and where no way round it was found. */
const WHY: readonly (readonly [No, closed: string, lost: string])[] = [
  ['wall', 'A wall closes the way there.', 'There is a wall in the way there, and no way round it was found.'],
  ['shallow', 'The water on the way there is too shallow for it.', 'The water on the way there is too shallow for it, and no way round was found.'],
  ['water', 'There is water in the way there.', 'There is water in the way there, and no way round it was found.'],
  ['runway', 'There is a runway in the way there.', 'There is a runway in the way there, and no way round it was found.'],
  ['steep', 'The ground on the way there is too steep for it.', 'The ground on the way there is too steep for it, and no way round was found.'],
];
const NO_WAY = 'There is no way there from here.';
const NOT_FOUND = 'No way there was found.';
const TOO_FAR = 'There is no road there, and it is too far over open ground.';
const TOO_TIGHT = 'There is no room for it to turn on the way there.';

function moverOf(use: Use, { ground, sea, size }: Capabilities, level: number): Mover {
  if (use === 'sea') return { use, width: sea?.beam ?? size.width, radius: sea?.turnRadius ?? size.length, grade: Infinity, bare: 1, bed: level - (sea?.draught ?? size.below) - KEEL };
  const bare = ground && ground.rough > 0 ? clamp(ground.road / ground.rough, ...BARE) : BARE[1];
  return { use, width: size.width, radius: ground?.turnRadius ?? size.length, grade: ground?.grade ?? 0.1, bare, bed: -Infinity };
}

/** What a vehicle takes up across, m. */
export const widthOf = (use: Use, { sea, size }: Capabilities): number => (use === 'sea' ? (sea?.beam ?? size.width) : size.width);

const LIMITS: readonly (readonly [say: string, bars: (l: Lane, m: Mover) => boolean])[] = [
  ['A wall stands too close to the road there.', (l, m) => l.clear < m.width / 2],
  ['The road there is too narrow for it.', (l, m) => l.width < m.width],
  ['The road there is too steep for it.', (l, m) => l.grade > m.grade],
  ['The road there bends too sharply for it.', (l, m) => l.bends.some((b) => !rounds(m, b.turn, b.radius, l.width, false))],
];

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

/** Where a place meets the roads: on one it stands on, else straight to the nearest. */
function accessTo(c: Country, open: Open, p: Xy, lanes: readonly Near[], outward: boolean): Access[] {
  const on = lanes.filter((x) => x.off <= c.lanes[x.lane]!.width / 2 && open.passes(p, x.p));
  if (on.length > 0) return on.map((x) => ({ lane: x.lane, at: x.at, leg: { points: [], cost: x.off } }));
  const out: Access[] = [];
  let closest = Infinity;
  for (const { lane, at, off, p: q } of lanes.slice(0, LOOKS)) {
    if (out.length >= FREE || off > 2 * closest + 100) break;
    const cost = outward ? open.straight(p, q) : open.straight(q, p);
    if (cost === null) continue;
    closest = Math.min(closest, off);
    out.push({ lane, at, leg: { points: outward ? [p, q] : [q, p], cost } });
  }
  return out;
}

/** The same round what is in the way. */
function accessRound(open: Open, p: Xy, lanes: readonly Near[], outward: boolean): Access[] {
  const near = lanes.slice(0, LOOKS);
  const leg = near.length === 0 ? null : open.toOne(p, near.map((x) => x.p), Infinity);
  if (leg === null) return [];
  const { lane, at } = near[leg.goal]!;
  return [{ lane, at, leg: { cost: leg.cost, points: outward ? leg.points : leg.points.reverse() } }];
}

type Near = { lane: number } & ReturnType<typeof nearest>;

/** The lanes one can come to from a place, the nearest first. */
const lanesNear = (c: Country, p: Xy, usable: readonly boolean[]): Near[] =>
  c.lanes.flatMap((lane, i) => (usable[i] ? [{ lane: i, ...nearest(lane.xy, p) }] : [])).filter((x) => x.off <= TO_ROAD).sort((x, y) => x.off - y.off || x.lane - y.lane);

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
  lie.begin();
  const open = new Open(c, m, lie, a, b);
  const distance = away(a, b);
  const lay = (at: Xy): Vec3 => v3.scale(overPlane(c.plane, radius, ...at), radius + open.height(at));
  const over = ({ points }: Leg): Point[] => points.map((at, i) => ({ at, p: i === 0 && at === a ? from : i === points.length - 1 && at === b ? to : lay(at), width: 0 }));
  const answer = (points: readonly Point[]): Way | null => {
    const way = turned([{ at: a, p: from, width: points[0]!.width }, ...points, { at: b, p: to, width: points[points.length - 1]!.width }], m, open, lay);
    return way && { points: way.map((x) => v3.clone(x.p)), widths: way.map((x) => x.width), unseen: unseenOf(way, lie) };
  };
  const inside = c.walls.open(b);
  if (use !== 'sea' && [...c.walls.around(b, 0)].some(([wall, d]) => d < 0 && !inside.includes(wall) && !c.walls.around(a, 0).has(wall))) return { why: WHY[0]![1] };
  const there = open.feel(b);
  if (typeof there === 'string') return { why: there === 'steep' ? 'It is too steep to stand there.' : there === 'shallow' ? 'The water there is too shallow for it.' : 'That place is under water.' };

  const straight = distance <= (use === 'sea' ? AT_SEA : TO_ROAD) ? open.ahead() : null;
  const ahead: Point[] = [{ at: a, p: from, width: 0 }, { at: b, p: to, width: 0 }];
  let road: Drive | null = null;
  let refused: string | null = null;
  if (c.lanes.length > 0) {
    const usable = c.lanes.map((l) => LIMITS.every(([, bars]) => !bars(l, m)));
    const [near, far] = [lanesNear(c, a, usable), lanesNear(c, b, usable)];
    const off = (near[0]?.off ?? Infinity) + (far[0]?.off ?? Infinity);
    // (No road is shorter than straight on, nor its beginning or its end nearer than the nearest.)
    if (straight === null || Math.max(off, distance) < straight) {
      const [firsts, lasts] = [accessTo(c, open, a, near, true), accessTo(c, open, b, far, false)];
      road = drive(c, m, firsts, lasts, usable, true);
      if (road === null && straight === null && near.length > 0 && far.length > 0) {
        const begins = firsts.length > 0 ? firsts : accessRound(open, a, near, true);
        const ends = begins.length === 0 ? [] : lasts.length > 0 ? lasts : accessRound(open, b, far, false);
        if (firsts.length === 0 || lasts.length === 0) road = drive(c, m, begins, ends, usable, true);
      }
    }
    if (road === null && straight === null) {
      // Is it the vehicle, for which this road was not made, or is there none?
      const any = c.lanes.map((l) => l.clear > 0);
      const other = drive(c, m, accessTo(c, open, a, lanesNear(c, a, any), true), accessTo(c, open, b, lanesNear(c, b, any), false), any, false);
      if (other !== null) refused = LIMITS.find(([, bars]) => other.stretches.some((s) => bars(c.lanes[s.lane]!, m)))?.[0] ?? LIMITS[LIMITS.length - 1]![0];
    }
  }
  if (straight !== null && (road === null || straight <= road.cost)) return answer(ahead)!;
  let tight = false;
  /** Round what is in the way; where its corners are too close for the vehicle, once more with room to turn. */
  const round = (most: number): Way | 'enclosed' | 'lost' => {
    for (const room of [0, WIDE * m.radius]) {
      const there = open.round(a, b, room, most);
      if (typeof there === 'string') return there;
      const way = answer(over(there));
      if (way !== null) return way;
      tight = true;
    }
    return 'lost';
  };
  const beside = straight === null && road !== null && distance <= CLOSE ? round(road.cost) : 'lost';
  if (typeof beside === 'object') return beside;
  // (Where the open ground meets the road, the road says how high it is.)
  const way = road && answer([...over(road.first.leg).slice(0, -1), ...alongRoad(c, road), ...over(road.last.leg).slice(1)]);
  if (way !== null) return way;
  if (straight !== null) return answer(ahead)!;
  if (road === null && distance > (use === 'sea' ? AT_SEA : OVERLAND)) return { why: refused ?? TOO_FAR };
  const other = distance > (use === 'sea' ? AT_SEA : OVERLAND) ? 'lost' : round(Infinity);
  if (typeof other === 'object') return other;
  // (A ship meets the fences of a land it cannot reach anyway.)
  const why = WHY.find(([no]) => open.met.has(no) && !(no === 'wall' && open.met.has('shallow')));
  return { why: refused ?? (tight || road !== null ? TOO_TIGHT : other === 'enclosed' ? (why?.[1] ?? NO_WAY) : (why?.[2] ?? NOT_FOUND)) };
}

/** m of a way over ground or water that is not in yet. */
function unseenOf(way: readonly Point[], lie: Lie): number {
  let sum = 0;
  for (let i = 0; i + 1 < way.length; i++) {
    const [{ at: a, width }, { at: b, width: next }] = [way[i]!, way[i + 1]!];
    if (width > 0 && next > 0) continue;
    const l = away(a, b);
    const n = Math.ceil(l / LOOK);
    for (let k = 0; k < n; k++) if (!lie.whole([a[0] + ((b[0] - a[0]) * (k + 0.5)) / n, a[1] + ((b[1] - a[1]) * (k + 0.5)) / n])) sum += l / n;
  }
  return sum;
}

/** The middle of the lanes from the first to the last. Whoever stands beside it comes to it at a slant and does not turn on the spot. */
function alongRoad(c: Country, { stretches, first, last }: Drive): Point[] {
  const flat = (p: Vec3): Xy => onPlane(c.plane, c.body.radius, p);
  return stretches.flatMap(({ lane, from, to }, i): Point[] => {
    const { points, width } = c.lanes[lane]!;
    const length = lengthOf(points);
    const forth = to >= from ? 1 : -1;
    const room = Math.abs(to - from) / 2;
    const slant = (at: Access | null): number => (at !== null && at.leg.points.length === 0 ? Math.min(room, 4 * at.leg.cost) : 0);
    const [s, e] = [from + forth * slant(i === 0 ? first : null), to - forth * slant(i === stretches.length - 1 ? last : null)];
    const [low, high] = [clamp(Math.min(s, e), 0, length), clamp(Math.max(s, e), 0, length)];
    if (high - low < 1e-6) return [];
    const line = cut(points, low, high).map((p) => ({ at: flat(p), p, width }));
    return forth > 0 ? line : line.reverse();
  });
}
