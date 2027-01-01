/**
 * A SHIP ON HER WAY: where she is and how she goes over the water, the line she is led along, how fast she may still go to come to rest
 * where it ends, and how she lies to a berth. Numbers in, numbers out. Places are in the axes that turn with the body, headings by the
 * compass, rad; what she does with rudder, screws and tugs is the assist's business.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState } from '@/core/contracts/plan';
import { tangentFrame } from '@/core/geo/tangentPlane';
import { quat, type Quat, type QuatTuple } from '@/core/math/quat';
import { clamp, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { HARBOUR_ASSIST, stoppable } from '@/sim/hull/assist';
import { lengthOf } from '@/sim/world/strips';

export type Ship = NonNullable<Capabilities['sea']>;

/** How the body of the sea lay at a tick, and how it turns, rad/s in the axes of the sky. */
export interface Turning {
  at: number;
  lies: QuatTuple;
  spin: Vec3Tuple;
}

/** The middle of a line of fenders, the ways along it and off it to where ships lie, both level, and m from its middle to its ends. */
export interface Quay {
  p: Vec3Tuple;
  along: Vec3Tuple;
  out: Vec3Tuple;
  half: number;
}

export interface Afloat {
  p: Vec3;
  heading: number;
  /** Over the ground, m/s. */
  v: Vec3;
}

export const turnedAt = ({ at, lies, spin }: Turning, tick: number): Quat => quat.normalize(quat.mul(quat.fromRotVec(v3.scale(v3.fromTuple(spin), (tick - at) / TICKS_PER_SECOND)), quat.fromTuple(lies)));

export function headingOf(p: Vec3, way: Vec3): number {
  const { east, north } = tangentFrame(v3.normalize(p));
  return Math.atan2(v3.dot(way, east), v3.dot(way, north));
}
export function wayOf(p: Vec3, heading: number): Vec3 {
  const { east, north } = tangentFrame(v3.normalize(p));
  return v3.addScaled(v3.scale(east, Math.sin(heading)), north, Math.cos(heading));
}

export function afloatAt({ tick, r, v, q }: Pick<PlanState, 'tick' | 'r' | 'v' | 'q'>, sea: Turning): Afloat {
  const turned = turnedAt(sea, tick);
  const bow = quat.rotate(q, v3.unitY());
  const over = v3.sub(v, v3.cross(v3.fromTuple(sea.spin), r));
  const p = quat.rotateInv(turned, r);
  return { p, heading: headingOf(p, quat.rotateInv(turned, bow)), v: quat.rotateInv(turned, over) };
}

// ------------------------------------------------------------------------------------------------ along a line

/** Ship lengths ahead of her to the place of the line she steers for: the end of the line from so far off, and never nearer than that. In a harbour it is the first: she cuts no corner of a pier. */
const LOOK = [0.5, 2] as const;

export interface Course {
  /** m along the line, and from there to its end. */
  at: number;
  left: number;
  heading: number;
}

/** Where on a line she is who was `from` m along it, and what she steers to come on to it and along it. Beyond its end it goes on as it ends. */
export function courseOn(line: readonly Vec3[], from: number, p: Vec3, { length }: Pick<Ship, 'length'>, harbour = false): Course {
  const up = v3.normalize(p);
  const look = LOOK[harbour ? 0 : 1] * length;
  const ends = [0];
  for (let i = 1; i < line.length; i++) ends.push(ends[i - 1]! + v3.dist(line[i - 1]!, line[i]!));
  const whole = ends[ends.length - 1]!;
  let [at, off] = [from, Infinity];
  for (let i = 0; i + 1 < line.length && ends[i]! <= from + look; i++) {
    if (ends[i + 1]! < from) continue;
    const d = v3.reject(v3.sub(line[i + 1]!, line[i]!), up);
    const e = v3.reject(v3.sub(p, line[i]!), up);
    const t = clamp(v3.dot(d, e) / Math.max(v3.lenSq(d), 1e-9), 0, 1);
    const is = v3.len(v3.addScaled(e, d, -t));
    if (is < off) [at, off] = [Math.max(from, ends[i]! + t * (ends[i + 1]! - ends[i]!)), is];
  }
  const aim = at + clamp(whole - at, LOOK[0] * length, look);
  let i = 0;
  while (i < line.length - 2 && ends[i + 1]! < aim) i++;
  const [a, b] = [line[i]!, line[i + 1]!];
  const to = v3.lerp(a, b, (aim - ends[i]!) / Math.max(ends[i + 1]! - ends[i]!, 1e-6));
  return { at, left: whole - at, heading: headingOf(p, v3.sub(to, p)) };
}

/** What she slows down with is that part of what her screws can, which answer so late: a share of the time she takes to stop from full speed. */
const CARE = 0.6;
const LATE = 0.6;
/** Her last way she loses ever more slowly: what is left takes her so many times that time. */
const FADES = 1.2;

/** The fastest she may go to come to rest `left` m on, m/s. */
export const stopsIn = (left: number, { max, stop }: Ship): number => Math.min(stoppable(left, (CARE * max * max) / (2 * stop), (LATE * stop) / max), (Math.max(0, left) * max) / (FADES * stop));

/** In a harbour no ship goes faster than this, m/s: the tugs still have her. It is one so near a pier, m and ship lengths. */
export const IN_HARBOUR = 2.5;
const HARBOUR = [300, 3] as const;
/** What is left between her and a limit before she is slowed down to it, m. */
export const harbourOf = ({ length }: Ship): number => Math.max(HARBOUR[0], HARBOUR[1] * length);

/** Whether tugs come to where a pier is so far off. */
export const hasTugs = (quay: number): boolean => quay < HARBOUR_ASSIST.reach - 100;

/** The fastest she goes `quay` m off a pier, so that she comes into its harbour slowly. */
export const byQuay = (quay: number, ship: Ship): number => IN_HARBOUR + stopsIn(quay - harbourOf(ship), ship);

/** Off her course by more than this, rad, she stops and is turned on the spot where tugs are, until it is less than that; or than that, where she has no room to come round under way. */
export const TURNS = [0.8, 0.3, 0.1] as const;

// ------------------------------------------------------------------------------------------------ room to turn

/** Under way she answers her rudder after so many of her lengths, and comes round with that part of her fastest turn. */
const ANSWERS = 0.8;
const TURNS_WITH = 0.8;
/** On her course, rad; and for so many lengths after that she is still looked at, who comes back to the line. So many turning circles are the most she takes for it. */
const ON = 0.1;
const AFTER = 2;
const ROUNDS = 1;
/** Ship lengths and rad from one look at her to the next. */
const PACE = 0.25;
const SWEEP = 0.15;

/** Places along her keel from bow to stern, as close as she is wide. */
export function keelOf({ p, heading }: Pick<Afloat, 'p' | 'heading'>, { length, beam }: Pick<Ship, 'length' | 'beam'>): Vec3[] {
  const way = wayOf(p, heading);
  const n = Math.ceil(length / beam);
  return Array.from({ length: n + 1 }, (_, k) => v3.addScaled(p, way, (k / n - 0.5) * length));
}

/** Where her keel passes over while she comes on to a line under way, or goes `through` to its end: it is the same at any speed, for a faster ship turns as much faster. */
export function comesOn(line: readonly Vec3[], from: Pick<Afloat, 'p' | 'heading'>, ship: Ship, through = false): Vec3[] {
  const pace = PACE * ship.length;
  const turns = (pace * TURNS_WITH) / ship.turnRadius;
  const out = keelOf(from, ship);
  let { p, heading } = from;
  let at = 0;
  const most = (through ? 2 * lengthOf(line) : 0) + AFTER * ship.length + (ROUNDS * 2 * Math.PI * ship.turnRadius) / TURNS_WITH;
  for (let [s, on] = [0, 0]; (through || on < AFTER * ship.length) && s < most; s += pace) {
    const course = courseOn(line, at, p, ship, true);
    at = course.at;
    if (course.left < ship.length / 2) break;
    const left = wrapPi(course.heading - heading);
    const turn = s < ANSWERS * ship.length ? 0 : clamp(left, -turns, turns);
    p = v3.addScaled(p, wayOf(p, heading + turn / 2), pace);
    heading += turn;
    on = Math.abs(left) < ON ? on + pace : 0;
    out.push(...keelOf({ p, heading }, ship));
  }
  return out;
}

/** Where her bow and her stern pass over while she is turned by so much on the spot. */
export function sweeps({ p, heading }: Pick<Afloat, 'p' | 'heading'>, turn: number, { length }: Pick<Ship, 'length'>): Vec3[] {
  const n = Math.max(1, Math.ceil(Math.abs(turn) / SWEEP));
  return Array.from({ length: n + 1 }, (_, k) => wayOf(p, heading + (k / n) * turn)).flatMap((way) => [v3.addScaled(p, way, length / 2), v3.addScaled(p, way, -length / 2)]);
}

/** m she runs on who is stopped. */
export const runsOn = (speed: number, { max, stop }: Ship): number => stop * (speed / max) ** 2 + (LATE * stop * speed) / max;

/** Water between her and what is built, where there is more than she has already, m and ship lengths. */
const KEEPS = [5, 0.05] as const;
export const keeps = ({ length }: Ship): number => Math.max(KEEPS[0], KEEPS[1] * length);

// ------------------------------------------------------------------------------------------------ at a berth

export interface Lie {
  /** m from the middle of the berth to hers, along it and off it. */
  along: number;
  off: number;
  /** rad she has to turn to lie along it, bow to one end or the other, whichever is nearer. */
  turn: number;
  /** m between the berth's line, as far as it may go on, and the corner of her that is nearest. */
  clear: number;
}

export function lieAt({ p, heading }: Pick<Afloat, 'p' | 'heading'>, quay: Quay, { length, beam }: Pick<Ship, 'length' | 'beam'>): Lie {
  const [along, out] = [v3.fromTuple(quay.along), v3.fromTuple(quay.out)];
  const from = v3.sub(p, v3.fromTuple(quay.p));
  const turn = wrapPi(2 * (headingOf(p, along) - heading)) / 2;
  const off = v3.dot(from, out);
  return { along: v3.dot(from, along), off, turn, clear: off - (beam * Math.cos(turn)) / 2 - (length / 2) * Math.abs(Math.sin(turn)) };
}

/** m and ship lengths her middle may lie from that of the berth, unless all of her has room in it anyway. */
const EXACT = [2, 0.05] as const;
export const exactly = ({ half }: Quay, { length }: Ship): number => Math.max(EXACT[0], EXACT[1] * length, half - length / 2);

/** m from her side to the line at which she still lies at it. */
const TOUCHES = 2;
/** So many times as far from its middle as she is laid she still lies at a berth: nobody casts off for the rest. */
const NEARLY = 2.5;
/** Whether who is made fast is so at this berth: with her middle before it, or, where she is longer than that, not far from there. */
export const isAt = (lie: Lie, quay: Quay, ship: Ship): boolean => Math.abs(lie.along) <= Math.max(quay.half, NEARLY * exactly(quay, ship)) && lie.off > 0 && lie.off < ship.beam / 2 + TOUCHES;

/** Room between a ship that comes to her berth and the pier, m: as much as the widest that lies there takes up, and some. */
const ROOM = 60;
/** What is left of that, or so many of her lengths, is between her side and whatever she passes, m. */
const PASSES = [0.8 * ROOM, 0.6] as const;
export const passes = ({ length }: Ship): number => Math.min(PASSES[0], PASSES[1] * length);
/** How far off the line of a berth her middle is when she comes to rest before it at `askew` rad to it: there she can be turned along it. */
export const offAt = (askew: number, { length, beam }: Ship): number => ROOM + beam / 2 + (length / 2) * Math.abs(Math.sin(askew));

/** From here on she is laid alongside: so far along the pier, in ship lengths, and no farther off than there is to turn, and some, m. */
const BEFORE = 1;
const BEYOND = 60;
export const isBefore = (lie: Lie, ship: Ship): boolean => Math.abs(lie.along) <= Math.max(BEYOND, BEFORE * ship.length) && lie.off <= offAt(Math.PI / 2, ship) + Math.max(BEYOND, ship.length / 2) && lie.clear > 0;

/** m/s^2 tugs move her sideways with, who keep some of their pull for the end: the water she takes along weighs as much as most of her. */
const pulled = ({ sideForce }: Ship, kg: number): number => (HARBOUR_ASSIST.brake * sideForce) / (1.8 * kg);
const inAll = (left: number, accel: number): number => 2 * Math.sqrt(Math.abs(left) / accel) + 2 * HARBOUR_ASSIST.lag;
/** What tugs turn her with is so many times that at the end of a lever as long as she is. */
const LEVER = 6;

/** s it takes tugs to turn her on the spot; to bring her so far sideways; and from where she lies to her lines, abreast at so many m/s and the last metres slowly. */
export const turnedIn = (angle: number, ship: Ship, kg: number): number => inAll(angle, (LEVER * pulled(ship, kg)) / ship.length);
export const movedIn = (aside: number, ship: Ship, kg: number): number => inAll(aside, pulled(ship, kg));
const ABREAST = 1.5;
const LAST = 60;
export const laidIn = ({ turn, clear, along }: Lie, ship: Ship, kg: number): number => turnedIn(turn, ship, kg) + movedIn(Math.max(clear, 0), ship, kg) + Math.abs(along) / ABREAST + LAST;

// ------------------------------------------------------------------------------------------------ on paper

/** Her as she is `time` s later at a place, as high over the water as now. */
export function broughtTo(s: PlanState, sea: Turning, p: Vec3, heading: number, speed: number, time: number): PlanState {
  const tick = s.tick + Math.round(time * TICKS_PER_SECOND);
  const turned = turnedAt(sea, tick);
  const up = v3.normalize(p);
  const ahead = wayOf(p, heading);
  const r = quat.rotate(turned, v3.scale(up, v3.len(s.r)));
  return {
    ...s, tick, r,
    v: v3.addScaled(v3.cross(v3.fromTuple(sea.spin), r), quat.rotate(turned, ahead), speed),
    q: quat.normalize(quat.mul(turned, quat.fromBasis(v3.cross(ahead, up), ahead, up))),
    w: v3.fromTuple(sea.spin),
  };
}
