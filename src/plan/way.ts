/**
 * THE WAY THERE for what rolls or floats: along roads and taxiways where there are any, over open ground to the nearest and off it again,
 * over water that is deep enough. Worked out on the plane of the place, seen from above, from what the files of a site and the modules of
 * a town say; the ground is asked about only where no road is.
 */
import type { Capabilities, PlanWorld, Turning } from '@/core/contracts/plan';
import { overPlane, tangentFrame } from '@/core/geo/tangentPlane';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { cut, lengthOf } from '@/sim/world/strips';
import { away, CORNER, type Country, type Lane, onPlane, type Use, Walls, type Xy } from './country';
import type { Pose } from './laws/path';
import { type Lie, STEP } from './lie';
import { type Allowance, allowanceOf, type Leg, type Mover, type No, Open } from './open';
import { Road } from './roadside';
import { type Point, rounds, turned } from './turn';
import { Turnabout, type Turned } from './turnabout';
import { standsOn, underfoot } from './underfoot';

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
/** And this far apart it is felt how high and how rough open ground is, m. */
const FELT = 15;

/** Said of the first of these that was met: where that closes the way, and where no way round it was found. */
const ROUGH_THERE = 'The ground on the way there is too rough for it.';
const ROUGH_ROUND = 'The ground on the way there is too rough for it, and no way round was found.';
const TOO_ROUGH = 'The ground there is too rough for it.';
const WALLED = 'A wall closes the way there.';
const WHY: readonly (readonly [No, closed: string, lost: string])[] = [
  ['rough', ROUGH_THERE, ROUGH_ROUND],
  ['wall', WALLED, 'There is a wall in the way there, and no way round it was found.'],
  ['shallow', 'The water on the way there is too shallow for it.', 'The water on the way there is too shallow for it, and no way round was found.'],
  ['water', 'There is water in the way there.', 'There is water in the way there, and no way round it was found.'],
  ['runway', 'There is a runway in the way there.', 'There is a runway in the way there, and no way round it was found.'],
  ['steep', 'The ground on the way there is too steep for it.', 'The ground on the way there is too steep for it, and no way round was found.'],
];
const NO_WAY = 'There is no way there from here.';
const NOT_FOUND = 'No way there was found.';
const TOO_FAR = 'There is no road there, and it is too far over open ground.';
const TOO_TIGHT = 'There is no room for it to turn on the way there.';
const TURNLESS = 'There is no room for it to turn round there.';
/** A road that costs so many times what the straight line over open ground would is no way to begin with. */
const DETOUR = 1.5;
/** Of its turning circle, what it is led round: nobody drives a whole way with the wheel hard over, and on loose ground its wheels slide in a turn. */
const ROOMY = 1.1;
const ROOMY_ON_LOOSE = 1.5;
/** Loose ground that slopes more than this, rad, over so many metres each way, lets it slide aside. */
const SLIDES = 2 * DEG;
const ON = 3;
/** What it goes at of its best on a road and on ground nobody has made: that is known as it is driven over, and some of it is worse than it is felt. */
export const ON_ROAD = 0.65;
export const ON_GROUND = 0.25;
/** Of its clearance: stones and hollows that it still comes over (`Lie.rough`). */
const STONES = 0.34;
/** So many ways are gone over for what hides on them. */
const AGAIN = 6;
/** By so much, m, its nose swings out of a turn. */
const SWING = 1;

function moverOf(use: Use, caps: Capabilities, level: number, turns: boolean): Mover {
  const { ground, sea, size } = caps;
  if (use === 'sea') return { use, width: sea?.beam ?? size.width, radius: sea?.turnRadius ?? size.length, grade: Infinity, rough: Infinity, bare: 1, bed: level - (sea?.draught ?? size.below) - KEEL };
  const bare = ground && ground.rough > 0 ? clamp(((turns ? ON_ROAD / ON_GROUND : 1) * ground.road) / ground.rough, ...BARE) : BARE[1];
  return { use, width: widthOf(use, caps), radius: ground?.turnRadius ?? size.length, grade: ground?.grade ?? 0.1, rough: turns && ground ? STONES * ground.clearance : Infinity, bare, bed: -Infinity };
}

/** What a vehicle takes up across, m. */
export const widthOf = (use: Use, { ground, sea, size }: Capabilities): number => (use === 'sea' ? sea?.beam : ground?.width) ?? size.width;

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
function accessRound(open: Open, end: 'begins' | 'ends', lanes: readonly Near[]): Access[] {
  const near = lanes.slice(0, LOOKS);
  const leg = near.length === 0 ? null : open.toRoad(end, near.map((x) => x.p));
  if (leg === null) return [];
  const { lane, at } = near[leg.goal]!;
  return [{ lane, at, leg: { cost: leg.cost, points: end === 'begins' ? leg.points : leg.points.reverse() } }];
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

/** The way from one place to another, both in the axes that turn with the body. `as`: with its turns, for who stands and arrives so. */
export function wayOver(c: Country, lie: Lie, use: Use, from: Vec3, to: Vec3, caps: Capabilities, as?: Turning): Way {
  lie.begin();
  const m = moverOf(use, caps, c.body.ocean?.seaLevel ?? 0, as !== undefined);
  const allowance = allowanceOf(m);
  if (as === undefined || !caps.ground) return wayFor(c, lie, m, allowance, from, to, caps, null);
  const flat = (p: Vec3): Xy => onPlane(c.plane, c.body.radius, p);
  const stands = standsOn(lie, underAt(to, as.to, m, caps.ground).map(flat), m.rough);
  let { walls } = c;
  let none = ROUGH_THERE;
  // (What it does not come over is found on the way that leads over it: each time it is led round all that is known by then.)
  for (let n = 0; n < AGAIN; n++) {
    const way = wayFor({ ...c, walls }, lie, m, allowance, from, to, caps, { as, stands });
    if ('why' in way) return n === 0 ? way : { why: none };
    const { rough, loose, bad } = underfoot(lie, way.points.map((p, i) => ({ p, at: flat(p), width: way.widths[i]! })), m);
    if (bad.length === 0) return { ...way, rough, loose };
    none = ROUGH_ROUND;
    walls = new Walls(bad.map((ring) => ({ line: ring.map((at) => overPlane(c.plane, c.body.radius, ...at)), solid: true, bridged: false, into: [] })), flat, walls);
  }
  return { why: none };
}

/** Points under a vehicle that stands with its axle at a place, from its tail to its nose; with no heading, round the axle. */
function underAt(p: Vec3, heading: number | null, { width }: Mover, { ahead, behind }: NonNullable<Capabilities['ground']>): Vec3[] {
  const { east, north } = tangentFrame(v3.normalize(p));
  const [s, c] = [Math.sin(heading ?? 0), Math.cos(heading ?? 0)];
  const [nose, right] = [v3.addScaled(v3.scale(east, s), north, c), v3.addScaled(v3.scale(east, c), north, -s)];
  const [from, to] = heading === null ? [-width / 2, width / 2] : [-behind, ahead];
  const n = Math.max(1, Math.ceil((to - from) / STEP));
  return Array.from({ length: n + 1 }, (_, i) => v3.addScaled(p, nose, from + ((to - from) * i) / n)).flatMap((at) => [-width / 2, 0, width / 2].map((x) => v3.addScaled(at, right, x)));
}

/** `turning`: how it stands and is to stand, and whether the ground at its end bears it as it is to stand. */
function wayFor(c: Country, lie: Lie, m: Mover, allowance: Allowance, from: Vec3, to: Vec3, caps: Capabilities, turning: { as: Turning; stands: boolean } | null): Way {
  const { use } = m;
  const { radius, ocean } = c.body;
  const flat = (p: Vec3): Xy => onPlane(c.plane, radius, p);
  const [a, b] = [flat(from), flat(to)];
  if (use === 'sea' && ocean === undefined) return { why: 'There is no sea there.' };
  const open = new Open(c, m, lie, a, b, allowance);
  const lay = (at: Xy): Vec3 => v3.scale(overPlane(c.plane, radius, ...at), radius + open.height(at));
  const { ground } = caps;
  if (turning === null || !ground) {
    const line = lineOver(c, open, m, from, to, [a, b], lay, null);
    return 'why' in line ? line : { points: line.map((x) => v3.clone(x.p)), widths: line.map((x) => x.width), unseen: unseenOf(line, lie) };
  }

  const { as, stands } = turning;
  const pose = (p: Vec3, at: Xy, heading: number): Pose => {
    const { east, north } = tangentFrame(v3.normalize(p));
    const [e, n] = flat(v3.add(p, v3.addScaled(v3.scale(east, Math.sin(heading)), north, Math.cos(heading))));
    return { at, th: Math.atan2(n - at[1], e - at[0]) };
  };
  const [begins, ends] = [pose(from, a, as.from), as.to === null ? b : pose(to, b, as.to)];
  const [e, n] = b;
  const slides = as.to !== null && lie.loose(b) && Math.hypot(lie.at([e + ON, n]) - lie.at([e - ON, n]), lie.at([e, n + ON]) - lie.at([e, n - ON])) > 2 * ON * Math.tan(SLIDES);
  const circle = (lie.loose(a) || lie.loose(b) ? ROOMY_ON_LOOSE : ROOMY) * ground.turnRadius;
  const turns = new Turnabout(open, m, { radius: circle, ahead: ground.ahead, behind: ground.behind, rolls: as.rolls, slides }, lay);
  for (const end of [begins, ends]) if ('th' in end) turns.stands(end);
  const answer = (way: Turned): Way => {
    const { points, back } = felt(way, lay);
    return { points: points.map((x) => v3.clone(x.p)), widths: points.map((x) => x.width), unseen: unseenOf(points, lie), back, slides };
  };
  if (c.walls.held(b)) return { why: 'Something stands there already.' };
  const near = turns.between(begins, ends);
  if (near !== null) return stands ? answer(near) : { why: TOO_ROUGH };
  let why = TURNLESS;
  // (Where its nose would swing into something beside the way, one for a wider vehicle has the room.)
  for (const room of [0, SWING]) {
    const wide = { ...m, width: m.width + room };
    const line = lineOver(c, room === 0 ? open : new Open(c, wide, lie, a, b, allowance), wide, from, to, [a, b], lay, stands);
    if ('why' in line) {
      why = room === 0 ? line.why : why;
      break;
    }
    const way = turns.along(begins, ends, line);
    if (way !== null) return answer(way);
  }
  return { why };
}

/** The line of a way, with the corners rounded; or why there is none. `stands`: null for who has no turns; else it keeps to the right on the roads, and past what stands there, if the ground at its end bears it. */
function lineOver(c: Country, open: Open, m: Mover, from: Vec3, to: Vec3, [a, b]: readonly [Xy, Xy], lay: (at: Xy) => Vec3, stands: boolean | null): Point[] | { why: string } {
  const { use } = m;
  const distance = away(a, b);
  const over = ({ points }: Leg): Point[] => points.map((at, i) => ({ at, p: i === 0 && at === a ? from : i === points.length - 1 && at === b ? to : lay(at), width: 0 }));
  const answer = (points: readonly Point[]): Point[] | null =>
    turned([{ at: a, p: from, width: points[0]!.width }, ...points, { at: b, p: to, width: points[points.length - 1]!.width }], m, open, lay);
  const inside = c.walls.open(b);
  if (use !== 'sea' && [...c.walls.around(b, 0)].some(([wall, d]) => d < 0 && !inside.includes(wall) && !c.walls.around(a, 0).has(wall))) return { why: WALLED };
  const there = open.feel(b);
  if (typeof there === 'string') return { why: there === 'steep' ? 'It is too steep to stand there.' : there === 'rough' ? TOO_ROUGH : there === 'shallow' ? 'The water there is too shallow for it.' : 'That place is under water.' };
  if (stands === false) return { why: TOO_ROUGH };
  const drives = stands !== null;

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
      // (Rough ground is gone round on the way to a road even by who could go straight on over what there is.)
      if (road === null && (straight === null || m.rough < Infinity) && near.length > 0 && far.length > 0) {
        const begins = firsts.length > 0 ? firsts : accessRound(open, 'begins', near);
        const ends = begins.length === 0 ? [] : lasts.length > 0 ? lasts : accessRound(open, 'ends', far);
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
  const round = (most: number): Point[] | 'enclosed' | 'lost' => {
    for (const room of [0, WIDE * m.radius]) {
      const there = open.round(a, b, room, most);
      if (typeof there === 'string') return there;
      const way = answer(over(there));
      if (way !== null) return way;
      tight = true;
    }
    return 'lost';
  };
  // (Nobody who drives takes to the road for what stands in the middle of a field.)
  const nearby = distance <= CLOSE || (m.rough < Infinity && distance <= OVERLAND && road !== null && road.cost > DETOUR * m.bare * distance);
  const beside = straight === null && road !== null && nearby ? round(road.cost) : 'lost';
  if (typeof beside === 'object') return beside;
  const byRoad = (on: Drive): Point[] | null => {
    // (Where the open ground meets the road, the road says how high it is.)
    const joined = (line: readonly Point[]): Point[] | null => answer([...over(on.first.leg).slice(0, -1), ...line, ...over(on.last.leg).slice(1)]);
    const middle = alongRoad(c, on, !drives);
    if (!drives || middle.length < 2) return joined(middle);
    const isOn = ({ leg }: Access): boolean => leg.points.length === 0;
    const way = new Road(middle, m, isOn(on.first) ? a : null, isOn(on.last) ? b : null, (at, high) => v3.scale(overPlane(c.plane, c.body.radius, ...at), high));
    const blocked = way.blocked(open);
    for (const room of blocked.length === 0 ? [] : [0, WIDE * m.radius]) {
      const line = way.past(blocked, open, (p, q) => legOf(open.round(p, q, room)), lay);
      const free = line && joined(line);
      if (free !== null) return free;
    }
    // (Where nothing leads past it, it drives up to what stands there: that may be gone by then.)
    return joined(way.line);
  };
  const way = road && byRoad(road);
  if (way !== null) return way;
  if (straight !== null) return answer(ahead)!;
  if (road === null && distance > (use === 'sea' ? AT_SEA : OVERLAND)) return { why: refused ?? TOO_FAR };
  const other = distance > (use === 'sea' ? AT_SEA : OVERLAND) ? 'lost' : round(Infinity);
  if (typeof other === 'object') return other;
  // (A ship meets the fences of a land it cannot reach anyway.)
  const why = WHY.find(([no]) => open.met.has(no) && !(no === 'wall' && open.met.has('shallow')));
  return { why: refused ?? (tight || road !== null ? TOO_TIGHT : other === 'enclosed' ? (why?.[1] ?? NO_WAY) : (why?.[2] ?? NOT_FOUND)) };
}

/** The same with so many points on open ground that it lies on it, and is told how rough it is. */
function felt({ points, back }: Turned, lay: (at: Xy) => Vec3): Turned {
  const out: Turned = { points: [], back: [] };
  points.forEach((a, i) => {
    out.points.push(a);
    out.back.push(back[i]!);
    const b = points[i + 1];
    if (b === undefined || (a.width > 0 && b.width > 0)) return;
    const n = Math.ceil(away(a.at, b.at) / FELT);
    for (let k = 1; k < n; k++) {
      const at: Xy = [a.at[0] + ((b.at[0] - a.at[0]) * k) / n, a.at[1] + ((b.at[1] - a.at[1]) * k) / n];
      out.points.push({ at, p: lay(at), width: 0 });
      out.back.push(back[i]!);
    }
  });
  return out;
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

const legOf = (found: ReturnType<Open['round']>): Leg | null => (typeof found === 'string' ? null : found);

/** The middle of the lanes from the first to the last. `slants`: whoever stands beside it comes to it at a slant and does not turn on the spot. */
function alongRoad(c: Country, { stretches, first, last }: Drive, slants: boolean): Point[] {
  const flat = (p: Vec3): Xy => onPlane(c.plane, c.body.radius, p);
  return stretches.flatMap(({ lane, from, to }, i): Point[] => {
    const { points, width } = c.lanes[lane]!;
    const length = lengthOf(points);
    const forth = to >= from ? 1 : -1;
    const room = Math.abs(to - from) / 2;
    const slant = (at: Access | null): number => (slants && at !== null && at.leg.points.length === 0 ? Math.min(room, 4 * at.leg.cost) : 0);
    const [s, e] = [from + forth * slant(i === 0 ? first : null), to - forth * slant(i === stretches.length - 1 ? last : null)];
    const [low, high] = [clamp(Math.min(s, e), 0, length), clamp(Math.max(s, e), 0, length)];
    if (high - low < 1e-6) return [];
    const line = cut(points, low, high).map((p) => ({ at: flat(p), p, width }));
    return forth > 0 ? line : line.reverse();
  });
}
