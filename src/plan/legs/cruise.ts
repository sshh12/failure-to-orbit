import type { Leg, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import {
  between, burnt, circling, compass, type Corridor, courseNow, groundAhead, inSpace, joining, keep, later, lengthOf, needs, onward, type Over, overGround, Switches, towards, turnRadius, type Turns, type Wings,
} from '../laws/air';
import { inFunnel, joinSpeed, type Lie, lieOn, mouthAt, mouthOf, strips, type Way } from '../laws/funnel';

/** What a flight from one place to another is told; one of `way`, `to` and `circle` is where it goes. */
export interface Cruising {
  turns: Turns;
  air: Wings;
  /** To the mouth of the funnel over a strip. */
  way: Way | null;
  /** To within so many m of a place. */
  to: { p: Vec3Tuple; near: number } | null;
  /** About a place, until the tick of its clock or until no more than this is in its tanks, kg. */
  circle: { p: Vec3Tuple; radius: number; least: number } | null;
  /** What lies under its way; and how high it flies there at the most, m over the reference radius, and how fast, m/s. */
  over: Corridor;
  height: number;
  speed: number;
  /** What it burns. */
  fuel: string | null;
}

/** It keeps so far over the ground, m; less on the last stretch before a strip, which it has to come down to. */
const CLEAR = 300;
/** Nearer to the ground than this it goes up before anything else, m. */
const LOW = 120;
/** It comes down and slows down so that it is low and slow where the last turn begins: so steeply, and by so much, m/s^2, with this much in hand, m. */
const DOWN = 0.05;
const SLOWS = 0.8;
const GATHERS = 2;
const IN_HAND = 800;
/** Of its best climb. */
const CLIMBS = 0.5;
/** Further than this a strip is flown for as the crow flies, m. */
const FAR = 150e3;
/** Slower than this over its stall it needs its flaps: the assist has them in all the way where they are of no use. */
const SLOW = 2;

/** The last turn begins so many s before its circle does, and goes on until the strip is no further than so many s. */
const BEGINS = 3;
const LAST_JOIN = 25;
/** While it has to turn by more than this, rad, it is no faster than so many times its stall: fast, a turn takes a whole country. */
const TURNING = 30 * DEG;
const TURNS_AT = 2.2;

/** What is still to fly: the course now, m in all and m of the last turn. */
interface Ahead {
  course: number;
  length: number;
  last: number;
  /** How high and how fast it ends; the place where it does and the way it goes there then. */
  height: number;
  speed: number;
  p: Vec3;
  along: Vec3;
  /** rad it has still to turn before it goes straight. */
  turns: number;
  /** To a strip: how the craft lies to that. */
  lie: Lie | null;
}

/** `seconds`: how long it will take, as far as that is known. */
function ahead(c: Cruising, s: PlanState, own: Over, seconds: number, craft?: PlanView['craft']): Ahead {
  const { turns, air, way, to, circle, height, speed } = c;
  if (way !== null) {
    const lie = lieOn(way, own, strips(way, s.tick, craft));
    const mouth = mouthAt(way, lie, mouthOf(air), seconds);
    const join = { height: mouth.height, speed: joinSpeed(air), p: mouth.p, along: lie.along, lie };
    const away = between(own.p, mouth.p, turns.radius);
    if (away > FAR) return { ...join, course: compass(own.up, towards(own.p, mouth.p)), length: away + 2 * turnRadius(join.speed), last: 2 * turnRadius(join.speed), turns: 0 };
    const from = v3.sub(own.p, mouth.p);
    const level = v3.reject(own.v, own.up);
    const goes = Math.atan2(v3.dot(level, lie.side), v3.dot(level, lie.along));
    const turn = joining(v3.dot(from, lie.side), v3.dot(from, lie.along), goes, Math.max(turnRadius(own.speed), 100), turnRadius(join.speed));
    return { ...join, course: besides(own, lie, courseNow(goes, turn)), length: lengthOf(turn), last: turn.last, turns: turn.first };
  }
  const p = v3.fromTuple((to ?? circle)!.p);
  const along = towards(own.p, p);
  const end = { height, speed, p, along, turns: 0, lie: null };
  if (circle !== null) return { ...end, course: circling(own, p, circle.radius, turns.radius), length: 0, last: 0 };
  return { ...end, course: compass(own.up, along), length: Math.max(0, between(own.p, p, turns.radius) - to!.near), last: 0 };
}

/** The heading of a course against the direction of a strip, by the compass where the craft is. */
const besides = (own: Over, { along, side }: Lie, course: number): number => compass(own.up, v3.addScaled(v3.scale(along, Math.cos(course)), side, Math.sin(course)));

/** As fast as it may be with so much way left before the last turn. */
const speedAt = (left: number, { speed }: Cruising, end: number): number => Math.min(speed, Math.sqrt(end * end + 2 * SLOWS * Math.max(0, left - IN_HAND)));

const STEPS = 60;
/** s it takes. */
function timeFor(c: Cruising, from: number, { length, last, speed }: Ahead): number {
  const piece = length / STEPS;
  let [v, t] = [Math.max(from, 1), 0];
  for (let i = 0; i < STEPS && piece > 0; i++) {
    v = Math.min(Math.sqrt(v * v + 2 * GATHERS * piece), speedAt(length - last - i * piece, c, speed));
    t += piece / v;
  }
  return t;
}

class Cruiser {
  private readonly switches = new Switches();
  private seconds = 0;
  /** It is in its last turn: on to the line of the strip, wherever that turn takes it. */
  private joins = false;

  constructor(
    private readonly c: Cruising,
    private readonly until: number | null,
  ) {}

  step(view: PlanView, out: LegOutput): 'going' | 'again' | 'done' {
    const { c, switches } = this;
    const { state: s } = view;
    if (s.landed) return 'again';
    const { air } = c;
    const own = overGround(c.turns, s);
    if (c.way !== null && inFunnel(lieOn(c.way, own, strips(c.way, s.tick, (id) => view.craft(id))), own.speed, air)) return 'done';
    if (c.to !== null && between(own.p, v3.fromTuple(c.to.p), c.turns.radius) < c.to.near) return 'done';
    if (c.circle !== null && ((this.until !== null && s.tick >= this.until) || (c.fuel !== null && (s.resources[c.fuel] ?? 0) <= c.circle.least))) return 'done';
    const to = ahead(c, s, own, this.seconds, (id) => view.craft(id));
    this.seconds = to.length / Math.max(own.speed, air.stall);
    const left = this.joins ? 0 : to.length - to.last;
    if (to.lie !== null) this.joins = to.lie.left > LAST_JOIN * air.approach && (this.joins || left < BEGINS * own.speed);
    const speed = c.circle !== null ? c.speed : Math.min(speedAt(left, c, to.speed), to.turns > TURNING ? Math.max(to.speed, TURNS_AT * air.stall) : Infinity);
    const course = this.joins ? besides(own, to.lie!, -90 * DEG * clamp(to.lie!.off / (1.5 * turnRadius(own.speed)), -1, 1)) : to.course;
    keep(out, 'heading', course);
    keep(out, 'speed', speed);
    keep(out, 'altitude', this.heightAt(own, s, left, to));
    keep(out, 'climb', Math.max(2, CLIMBS * air.climb));
    switches.want(view, out, 'engine', true);
    switches.want(view, out, 'gear', true);
    switches.want(view, out, 'hook', false);
    if (own.speed > SLOW * air.stall) switches.flaps(view, out, 0);
    else if (speed < SLOW * air.stall) switches.flaps(view, out, 2);
    return 'going';
  }

  private heightAt(own: Over, s: PlanState, left: number, to: Ahead): number {
    const { c } = this;
    const clear = groundAhead(c.over, own, c.turns.radius) + (c.way !== null ? Math.min(CLEAR, (to.height - lowest(c.over)) / 2) : Math.min(CLEAR, c.height));
    if (this.joins) return own.height - to.lie!.height + Math.min(mouthOf(c.air), to.lie!.left) * Math.tan(c.way!.glide);
    const wanted = Math.max(Math.min(Math.max(c.height, to.height), to.height + DOWN * Math.max(0, left - IN_HAND)), c.circle === null ? clear : 0);
    return s.alt < LOW ? Math.max(wanted, own.height + 2 * LOW - s.alt) : wanted;
  }
}
const lowest = ({ tops }: Corridor): number => tops[tops.length - 1]!;

const told = (leg: Leg): Cruising => leg.params as unknown as Cruising;

/** Through the air to where the way down begins, over a place, or round and round one. */
export const cruise: LegModel = {
  kind: 'cruise',
  applies: (s, caps) => (caps.air === null ? 'It has no wings.' : s.landed ? 'It stands on the ground.' : null),
  predict: (s, leg) => {
    const c = told(leg);
    const own = overGround(c.turns, s);
    const first = ahead(c, s, own, 0);
    let [to, seconds] = [first, timeFor(c, own.speed, first)];
    if (c.way !== null) {
      to = ahead(c, s, own, seconds);
      seconds = timeFor(c, own.speed, to);
    }
    const have = c.fuel === null ? Infinity : (s.resources[c.fuel] ?? 0);
    const until = leg.clock.until;
    if (c.circle !== null) seconds = Math.max(0, Math.min(until === null ? Infinity : (until - s.tick) / TICKS_PER_SECOND, c.fuel === null ? Infinity : (have - c.circle.least) / c.air.burn));
    const kg = burnt(c.air, s.kg, seconds, Math.min(c.height, to.height + DOWN * to.length) - own.height);
    const gone = later(s, c.fuel, kg, seconds);
    const { radius } = c.turns;
    const end = c.to !== null ? onward(own.p, to.along, to.length + 1, radius, to.height) : c.circle !== null ? onward(to.p, v3.neg(to.along), c.circle.radius, radius, c.height) : v3.scale(v3.normalize(to.p), radius + to.height);
    const along = v3.normalize(v3.reject(c.to !== null ? towards(end, v3.addScaled(end, to.along, 1e3)) : to.along, v3.normalize(end)));
    const after: PlanState = { ...gone, ...inSpace(c.turns, gone.tick, end, v3.scale(along, to.speed)), alt: to.height, landed: false, frame: { kind: 'orbit', body: s.body } };
    return { after, need: needs(c.fuel, Math.min(kg, have), seconds) };
  },
  fly: (leg) => {
    const pilot = new Cruiser(told(leg), leg.clock.until);
    return { step: (view, out) => pilot.step(view, out) };
  },
};
