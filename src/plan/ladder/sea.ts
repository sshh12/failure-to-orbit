/**
 * AFLOAT. Read backwards: she is made fast at her berth, or lies where she was to; held by lines or an anchor anywhere else she is cast
 * off; before her berth and slow she is laid alongside; else she steams there, round what is in the way. Who has just let go of her
 * may have left her anywhere and under way: each of these begins from how she is. Beside a pier she is stopped first, taken aside by the
 * tugs or turned where she lies, as far as she has no room to come round.
 */
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld, Resolved } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { cut, lengthOf } from '@/sim/world/strips';
import { bodyOf } from '../body';
import { NO_SEA } from '../laws/helm';
import { type Afloat, afloatAt, comesOn, courseOn, exactly, harbourOf, hasTugs, headingOf, IN_HARBOUR, isAt, isBefore, keelOf, keeps, type Lie, lieAt, offAt, passes, type Quay, runsOn, type Ship, sweeps, type Turning, TURNS, wayOf } from '../laws/sea';
import type { Berthing } from '../legs/berth';
import type { CastingOff } from '../legs/cast-off';
import type { Steaming } from '../legs/steam';
import { craftOf } from '../requirements';
import { metres } from '../say';
import { leg, type Ladder, type LegDraft, type No, type Rung } from './rung';

/** Of her top speed, what she goes at when nobody says how fast. */
const CRUISE = 0.85;
/** She is at a place when her middle is as near to it as this, m and ship lengths; she passes one at that distance. */
const THERE = [20, 0.5] as const;
const PASSED = [50, 1] as const;
/** Slower than this, m/s, she lies still; slower than that before her berth she is handed to the tugs. */
const LIES = 0.4;
const HANDS = 1;
/** Who steams to a place ends so much nearer to it than she must, as a share. */
const SURE = 0.7;
/** She has cast off when there is so much water between her and the quay, m and ship lengths beyond what she takes to turn. */
const SWINGS = [10, 0.1] as const;
/** No way over water is looked for that is longer than this, m. */
const FARTHEST = 100e3;
/** A way whose water is not all known is asked for again half way, or after so many m. */
const ASKS = 10e3;
/** m between two ships that lie beside one another. */
const APART = 30;
/** Places aside she may be taken to for room to turn, in ship lengths: so far from one to the next, and so many. */
const ASIDE = [0.125, 6] as const;
/** A place is no farther from what is built when it is so much nearer, m. */
const AS_FAR = 0.5;
/** Times the room she likes to have beside her: less where there is no more, and more where she would cut the corner too close. So many m, or ship lengths, from either end of a way that is looked at. */
const SHARES = [1, 2, 3, 0.5, 0] as const;
const LOOKED = [1000, 4] as const;
/** Where no tug helps her she comes to nothing that lies inside her turning circle, by this much wider: she goes that far on first, in turning circles. */
const WIDER = 1.3;
const AWAY = 2.5;

const GONE = 'That place is not there any more.';
const AWAITED = 'Nobody can say where that is yet.';
const ALOFT = 'That is not at sea.';
const MOVING = 'That ship is under way: it can only be sailed to where it lies.';
const TAKEN = 'Another ship lies at that berth.';
const NO_PORTS = 'A ship does not dock: it is laid at a berth.';
const CANNOT = 'A ship cannot do that.';

const least = ([m, lengths]: readonly [number, number], { length }: Ship): number => Math.max(m, lengths * length);

/** How she is, and her sea. */
interface At extends Afloat {
  body: BodyInfo;
  sea: Turning;
  /** From the middle of the body to still water, m. */
  level: number;
  ship: Ship;
}

function atSea(s: PlanState, caps: Capabilities, w: PlanWorld): At | null {
  const body = bodyOf(w, s.body);
  const ocean = body?.def.ocean;
  if (body === null || !ocean || !caps.sea) return null;
  const sea: Turning = { at: s.tick, lies: quat.toTuple((w.system as BodySystem).orientation(s.body, s.tick / TICKS_PER_SECOND)), spin: v3.toTuple(body.spin) };
  return { ...afloatAt(s, sea), body, sea, level: body.radius + ocean.seaLevel, ship: caps.sea };
}

/** Whether a ship still goes over the water: nobody leaves it so. */
export function sails(s: PlanState, caps: Capabilities, w: PlanWorld): boolean {
  const on = s.afloat && s.afloat.held === null ? atSea(s, caps, w) : null;
  return on !== null && v3.len(on.v) > LIES;
}

const between = (a: Vec3, b: Vec3, { level }: At): number => level * v3.angle(a, b);
const onWater = (p: Vec3, { level }: At): Vec3 => v3.scale(v3.normalize(p), level);
const frameOf = (s: PlanState) => ({ frame: { kind: 'body', body: s.body } }) as const;

function aside(s: PlanState, { ship, sea }: At, m: number, now: string, next: string, needs: string[] = ['side']): LegDraft {
  const params: CastingOff = { ...sea, aside: m, ship };
  return leg('cast-off', now, next, { needs, params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
}

function castOff(s: PlanState, at: At): LegDraft {
  const { length, beam } = at.ship;
  const { held, quay: [port, starboard] } = s.afloat!;
  if (held === 'anchor') return aside(s, at, 0, 'Heaving the anchor up', 'Heave the anchor up', ['switch']);
  return aside(s, at, (length / 2 + least(SWINGS, at.ship) - beam / 2) * (port < starboard ? 1 : -1), 'Casting off', 'Cast off');
}

/** What a line leads to, and how she is there. */
type Arrival = Pick<Steaming, 'ends' | 'within' | 'slow'> & { at: PlaceRef | null; quay?: Quay; now: string; next: string };
interface Line {
  line: readonly Vec3[];
  unseen: number;
}

function steamed(s: PlanState, on: At, { line, unseen }: Line, goal: Goal, { at, now, next, quay, ...arrival }: Arrival, turns = false): LegDraft {
  const { ship, sea } = on;
  const whole = lengthOf(line);
  const top = (goal.kind === 'reach' ? goal.speed : undefined) ?? CRUISE * ship.max;
  const params: Steaming = {
    ...sea, ...arrival, quay: quay ?? null, turns, ship,
    line: line.map((p) => v3.toTuple(onWater(p, on))),
    most: Math.min(Math.max(top, 1), ship.max),
    again: unseen > 0 ? Math.min(whole / 2, ASKS) : null,
  };
  return leg('steam', now, next, { at, needs: ['course', 'way'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
}

/** Her way off, so far that she goes no faster than `slow`, m/s. She goes on ahead until then. */
function stopped(s: PlanState, on: At, goal: Goal, slow = SURE * LIES): LegDraft {
  const to = v3.addScaled(on.p, wayOf(on.p, on.heading), Math.max(1, runsOn(v3.len(on.v), on.ship)));
  return steamed(s, on, { line: [on.p, to], unseen: 0 }, goal, { at: null, ends: 'here', within: 0, slow, now: 'Stopping', next: 'Stop' });
}

const toPier = (s: PlanState): number => Math.min(...s.afloat!.quay);

/** How far to starboard she is taken, or to port, until she can be turned all round; 0: she is not nearer to anything than that, or nothing helps. */
function roomBeside(s: PlanState, { p, heading, ship }: At, w: PlanWorld): number {
  const beside = wayOf(p, heading + Math.PI / 2);
  const wanted = ship.length / 2 + keeps(ship);
  const [step, count] = [ASIDE[0] * ship.length, ASIDE[1]];
  const places = [1, -1].map((side) => Array.from({ length: count + 1 }, (_, k) => side * k * step));
  const rooms = w.room('sea', s.body, places.flat().map((m) => v3.addScaled(p, beside, m)), wanted);
  const found = places.flatMap((all, side) => {
    const of = rooms.slice(side * (count + 1));
    // (Towards what is built, and out behind it, is no way.)
    const k = all.findIndex((_, i) => of[i]! >= wanted || (i > 0 && of[i]! < of[i - 1]! - AS_FAR));
    return k > 0 && of[k]! >= wanted ? [all[k]!] : [];
  });
  return found.sort((a, b) => Math.abs(a) - Math.abs(b))[0] ?? 0;
}

/**
 * She sets out along a line. Where tugs are she may do that from any heading: under way, if nothing is built where she comes round, else
 * she is stopped first and turned where she lies, or a little aside.
 */
function setsOut(s: PlanState, on: At, way: Line, w: PlanWorld, goal: Goal, arrival: Arrival): LegDraft {
  if (!hasTugs(toPier(s))) return steamed(s, on, way, goal, arrival);
  const { p, heading, ship } = on;
  const speed = v3.len(on.v);
  const turn = wrapPi(courseOn(way.line, 0, p, ship, toPier(s) < harbourOf(ship)).heading - heading);
  const keel = keelOf(on, ship);
  const free = (places: readonly Vec3[]): boolean => {
    const wanted = ship.beam / 2 + keeps(ship);
    const rooms = w.room('sea', s.body, [...keel, ...places], wanted);
    return Math.min(...rooms) >= Math.min(...rooms.slice(0, keel.length)) - AS_FAR;
  };
  if (Math.abs(turn) <= TURNS[0]) {
    if (free(comesOn(way.line, on, ship))) return steamed(s, on, way, goal, arrival);
  } else {
    const round = ship.length / 2 + keeps(ship) + runsOn(speed, ship);
    if (w.room('sea', s.body, [p], round)[0]! >= round) return speed > SLOWED * IN_HARBOUR ? stopped(s, on, goal, IN_HARBOUR) : steamed(s, on, way, goal, arrival);
  }
  if (speed > LIES) return stopped(s, on, goal);
  const away = free(sweeps(on, turn, ship)) ? 0 : roomBeside(s, on, w);
  return away === 0 ? steamed(s, on, way, goal, arrival, true) : aside(s, on, away, 'Moving clear', 'Move clear, to turn there');
}
const SLOWED = 1.1;

/** The nearest she comes to what is built, m, or as near as she likes, who follows a line that begins or ends in a harbour. */
function besides(s: PlanState, line: readonly Vec3[], ship: Ship, w: PlanWorld): number {
  const [whole, end] = [lengthOf(line), least(LOOKED, ship)];
  const pieces = whole > 2 * end ? [cut(line, 0, end), cut(line, whole - end, whole)] : [line];
  const places = pieces.flatMap((piece) => comesOn(piece, { p: piece[0]!, heading: courseOn(piece, 0, piece[0]!, ship, true).heading }, ship, true));
  return Math.min(...w.room('sea', s.body, places, ship.beam / 2 + keeps(ship)));
}

/**
 * Over water wide enough to pass everything well clear; where that is nowhere, nearer to it. `tugs`: those at one of its ends help her round
 * corners that are too close for her.
 */
function seaway(s: PlanState, from: Vec3, to: Vec3, caps: Capabilities, w: PlanWorld, tugs: boolean): ReturnType<PlanWorld['route']> {
  const sea = caps.sea!;
  const { length, beam, turnRadius } = sea;
  const wanted = beam / 2 + keeps(sea);
  let best: { way: ReturnType<PlanWorld['route']>; room: number } | null = null;
  for (const share of SHARES) {
    for (const radius of tugs ? [turnRadius, length / 2, beam] : [turnRadius]) {
      const way = w.route('sea', s.body, from, to, { ...caps, sea: { ...sea, beam: beam + 2 * share * passes(sea), turnRadius: radius } });
      const room = 'why' in way ? -1 : besides(s, way.points, sea, w);
      if (room >= wanted) return way;
      if (best === null || room > best.room || best.room < 0) best = { way, room };
    }
  }
  return best!.way;
}

/** The line to a place: round what is in the way, and with room to turn towards it where nobody turns her. */
function lineTo(s: PlanState, on: At, to: Vec3, caps: Capabilities, w: PlanWorld, berth = false): { line: Vec3[]; unseen: number } | No {
  const far = between(on.p, to, on);
  if (far > FARTHEST) return { no: `It is ${metres(far)} to there: no longer way than ${metres(FARTHEST)} can be sailed at once.` };
  const here = hasTugs(toPier(s));
  const way = seaway(s, on.p, to, caps, w, here || berth);
  if ('why' in way) return { no: way.why };
  if (here) return { line: way.points, unseen: way.unseen };
  const radius = WIDER * on.ship.turnRadius;
  const bow = wayOf(on.p, on.heading);
  const beside = wayOf(on.p, on.heading + Math.PI / 2);
  const first = way.points.find((p) => between(on.p, p, on) > 1) ?? to;
  if (![1, -1].some((side) => between(v3.addScaled(on.p, beside, side * radius), first, on) < radius)) return { line: way.points, unseen: way.unseen };
  const out = v3.addScaled(on.p, bow, AWAY * on.ship.turnRadius);
  const [there, back] = [seaway(s, on.p, out, caps, w, false), seaway(s, out, to, caps, w, berth)];
  if ('why' in there || 'why' in back) return { line: way.points, unseen: way.unseen };
  return { line: [...there.points, ...back.points.slice(1)], unseen: there.unseen + back.unseen };
}

// ------------------------------------------------------------------------------------------------ to a berth

interface Berth {
  quay: Quay;
  part: Berthing['part'];
  ends: Berthing['ends'];
}

function berthOf(there: Resolved): Berth | null {
  const { berth, deck, strip, p, up } = there;
  if (!berth || !deck || !strip) return null;
  const [a, b] = [strip.axis[0]!, strip.axis[strip.axis.length - 1]!];
  const along = v3.normalize(v3.reject(quat.rotate(deck.at.q, v3.sub(b, a)), up));
  return { quay: { p: v3.toTuple(p), along: v3.toTuple(along), out: v3.toTuple(berth.out), half: v3.dist(a, b) / 2 }, part: deck.part, ends: [v3.toTuple(a), v3.toTuple(b)] };
}

/** Somebody else's ship lies still where she would lie, or so close before it that she is not laid there. */
function isTaken(s: PlanState, { ship, sea }: At, { quay }: Berth, w: PlanWorld): boolean {
  const own = w.craft(s.craft, s.tick);
  if (own === null) return false;
  const turned = quat.fromTuple(sea.lies);
  const at = quat.rotate(turned, v3.fromTuple(quay.p));
  // (What is as far off as the longest there is, lying along the pier, still reaches there.)
  const all = w.around(s.craft, s.tick, v3.dist(own.r, at) + ship.length / 2 + LONGEST);
  return all.some(({ craft }) => {
    const other = w.craft(craft, s.tick);
    if (other === null || v3.len(v3.sub(other.v, v3.cross(v3.fromTuple(sea.spin), other.r))) > HANDS) return false;
    const { length, beam } = other.waterline ?? { length: 2 * other.radius, beam: 2 * other.radius };
    const p = quat.rotateInv(turned, other.r);
    const lie: Lie = lieAt({ p, heading: headingOf(p, quat.rotateInv(turned, quat.rotate(other.q, v3.unitY()))) }, quay, { length, beam });
    const half = (length * Math.cos(lie.turn) + beam * Math.abs(Math.sin(lie.turn))) / 2;
    return lie.off > 0 && lie.clear < offAt(0, ship) + ship.beam / 2 && Math.abs(lie.along) < half + ship.length / 2 + exactly({ ...quay, half: 0 }, ship);
  });
}
/** Half of the longest ship, and more, m. */
const LONGEST = 250;

function toBerth(s: PlanState, on: At, berth: Berth, caps: Capabilities, w: PlanWorld, goal: Goal, at: PlaceRef): LegDraft | No | 'done' {
  const { ship, sea } = on;
  const { quay } = berth;
  const { held } = s.afloat!;
  const lie = lieAt(on, quay, ship);
  if (held === 'berth' && isAt(lie, quay, ship)) return 'done';
  if (isTaken(s, on, berth, w)) return { no: TAKEN };
  if (held !== null) return castOff(s, on);
  if (isBefore(lie, ship) && v3.len(on.v) <= IN_HARBOUR) {
    const params: Berthing = { ...sea, ...berth, ship };
    return leg('berth', 'Coming alongside', 'Come alongside', { at, needs: ['course', 'way', 'side'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
  }
  const within = SURE * least(THERE, ship);
  /** Before the berth, as far off as it takes to turn her there who comes `askew` to it; `outward`: from behind it, where she who stops short is not so far off yet. */
  const before = ({ askew, outward }: { askew: number; outward: number }): Vec3 => v3.addScaled(v3.fromTuple(quay.p), v3.fromTuple(quay.out), offAt(askew, ship) + within * outward);
  const comes = (line: readonly Vec3[]): { askew: number; outward: number } => {
    const [a, b] = [line.at(-2)!, line.at(-1)!];
    const way = v3.sub(b, a);
    return { askew: lieAt({ ...on, heading: headingOf(b, way) }, quay, ship).turn, outward: Math.max(0, v3.dot(v3.normalize(way), v3.fromTuple(quay.out))) };
  };
  let way = lineTo(s, on, before({ askew: Math.PI / 2, outward: 0 }), caps, w, true);
  // (Who comes along the pier need not stay so far off; and where there is no room for that, she comes as near as she must.)
  const first = 'no' in way ? { askew: 0, outward: 0 } : comes(way.line);
  if ('no' in way || offAt(first.askew, ship) < offAt(Math.PI / 2, ship) - ship.beam) {
    const nearer = lineTo(s, on, before(first), caps, w, true);
    if (!('no' in nearer) && ('no' in way || offAt(comes(nearer.line).askew, ship) <= offAt(first.askew, ship) + ship.beam)) way = nearer;
  }
  if ('no' in way) return way;
  return setsOut(s, on, way, w, goal, { at, quay, ends: 'rest', within, slow: HANDS, now: 'Sailing to the berth', next: `Sail ${metres(lengthOf(way.line))} to the berth` });
}

// ------------------------------------------------------------------------------------------------ to a place

/** Beside another craft that lies still, on the side she comes from. */
function besideOf(id: string, distance: number, s: PlanState, caps: Capabilities, w: PlanWorld, on: At): Vec3 | No {
  const other = w.craft(id, s.tick);
  if (other === null) return { no: 'That craft is not there any more.' };
  if (other.body !== s.body) return { no: ALOFT };
  if (v3.dist(other.v, v3.cross(on.body.spin, other.r)) > HANDS) return { no: MOVING };
  const p = quat.rotateInv(quat.fromTuple(on.sea.lies), other.r);
  const off = Math.max(distance, other.radius + caps.size.radius + APART);
  const from = v3.reject(v3.sub(on.p, p), v3.normalize(p));
  const far = v3.len(from);
  return far <= off ? on.p : v3.addScaled(p, from, off / far);
}

function placeOf(goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld, on: At): Vec3 | Berth | No {
  if (goal.kind === 'meet') {
    const other = craftOf(goal.with, s);
    return 'no' in other ? other : besideOf(other.id, goal.distance, s, caps, w, on);
  }
  if (goal.kind === 'dock') return { no: NO_PORTS };
  if (goal.kind !== 'reach') return { no: CANNOT };
  const { at } = goal;
  const there = w.resolve(at, s.tick);
  if (there === null) return { no: GONE };
  if ('wait' in there) return { no: AWAITED };
  if (there.frame.kind !== 'body') return { no: ALOFT };
  const berth = berthOf(there);
  if (berth !== null) return there.moving ? { no: MOVING } : berth;
  if (at.kind === 'craft' && at.offset === undefined && at.drive === undefined) {
    const other = craftOf(at.craft, s);
    if ('no' in other) return other;
    if (w.craft(other.id, s.tick) !== null) return besideOf(other.id, 0, s, caps, w, on);
  }
  return there.moving ? { no: MOVING } : there.p;
}

const toThere: Rung = (s, caps, w, goal) => {
  const on = s.afloat ? atSea(s, caps, w) : null;
  if (on === null) return { no: NO_SEA };
  const { held } = s.afloat!;
  if (goal.kind === 'undock') return held === null ? 'done' : castOff(s, on);
  const moves = v3.len(on.v) > LIES;
  if (goal.kind === 'hold') return held === null && moves ? stopped(s, on, goal) : 'done';
  const place = placeOf(goal, s, caps, w, on);
  if ('no' in place) return place;
  if ('quay' in place) return toBerth(s, on, place, caps, w, goal, (goal as Extract<Goal, { kind: 'reach' }>).at);

  const { ship } = on;
  const by = goal.kind === 'reach' && goal.arrive === 'pass';
  const within = least(by ? PASSED : THERE, ship);
  if (between(on.p, place, on) <= within) {
    if (by || held !== null || !moves) return 'done';
    return stopped(s, on, goal);
  }
  if (held !== null) return castOff(s, on);
  const way = lineTo(s, on, onWater(place, on), caps, w);
  if ('no' in way) return way;
  const at = goal.kind === 'reach' ? goal.at : null;
  return setsOut(s, on, way, w, goal, { at, ends: by ? 'passing' : 'rest', within: SURE * within, slow: SURE * LIES, now: by ? 'Sailing by there' : 'Sailing there', next: `Sail ${metres(lengthOf(way.line))}` });
};

/** Afloat, to a point, to a berth, off it again, or to where she can be left. */
export const SEA: Ladder = [toThere];
