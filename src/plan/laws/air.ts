/**
 * THROUGH THE AIR ON WINGS, as a plan reckons it and a leg steers it: where a craft is over the ground that turns with its body, the
 * shortest way of two turns and a straight line on to a course, a circle about a place, how high over what lies below, and what it burns.
 * All of it goes by where the craft is now, so whoever takes over half way goes on with the same answer.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { BodyId, DefLibrary } from '@/core/contracts/defs';
import type { Capabilities, LegOutput, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { tangentFrame } from '@/core/geo/tangentPlane';
import { quat, type Quat, type QuatTuple } from '@/core/math/quat';
import { clamp, DEG, G0, wrapPi, wrapTwoPi } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { utOfTick } from '@/sim/clock';

export type Wings = NonNullable<Capabilities['air']>;

/** How a body turns, for a leg that has no universe to ask. */
export interface Turns {
  /** Its axes at `tick`, and rad/s of them. */
  tick: number;
  q: QuatTuple;
  spin: Vec3Tuple;
  radius: number;
}

export function turnsOf(w: PlanWorld, body: BodyId, tick: number): Turns {
  const system = w.system as BodySystem;
  return { tick, q: quat.toTuple(system.orientation(body, utOfTick(tick))), spin: v3.toTuple(system.spin(body)), radius: system.body(body).radius };
}

/** The axes that turn with the body at a tick. */
export const axesAt = ({ tick, q, spin }: Turns, now: number): Quat => quat.normalize(quat.mul(quat.fromRotVec(v3.scale(v3.fromTuple(spin), (now - tick) / TICKS_PER_SECOND)), quat.fromTuple(q)));

/** A craft over the ground: in the axes that turn with the body, which the air does too. */
export interface Over {
  p: Vec3;
  v: Vec3;
  up: Vec3;
  /** m over the reference radius. */
  height: number;
  /** Through the air, and up, m/s. */
  speed: number;
  climb: number;
  /** Where it goes, by the compass, rad. */
  course: number;
}

export function overGround(turns: Turns, { tick, r, v }: Pick<PlanState, 'tick' | 'r' | 'v'>): Over {
  const axes = axesAt(turns, tick);
  const p = quat.rotateInv(axes, r);
  const own = quat.rotateInv(axes, v3.sub(v, v3.cross(v3.fromTuple(turns.spin), r)));
  const up = v3.normalize(p);
  return { p, v: own, up, height: v3.len(p) - turns.radius, speed: v3.len(own), climb: v3.dot(own, up), course: compass(up, own) };
}

/** With less than this under its wheels it is on them, m. */
const ROLLS = 0.2;
/** It stands or rolls on the ground. (A state is `landed` only once a craft has come to rest.) */
export const onWheels = ({ landed, alt }: Pick<PlanState, 'landed' | 'alt'>): boolean => landed || alt < ROLLS;

/** The other way: a place and a speed over the ground as the plan's axes have them. */
export function inSpace(turns: Turns, tick: number, p: Vec3, v: Vec3): Pick<PlanState, 'r' | 'v'> {
  const axes = axesAt(turns, tick);
  const r = quat.rotate(axes, p);
  return { r, v: v3.add(quat.rotate(axes, v), v3.cross(v3.fromTuple(turns.spin), r)) };
}

/** Of a direction at a place, from north to east, rad. */
export function compass(up: Vec3, way: Vec3): number {
  const { east, north } = tangentFrame(up);
  return Math.atan2(v3.dot(way, east), v3.dot(way, north));
}

/** The level way from a place to another along the round of the body, unit. */
export const towards = (from: Vec3, to: Vec3): Vec3 => v3.normalize(v3.reject(v3.sub(to, from), v3.normalize(from)));

/** m along the round of the body. */
export const between = (a: Vec3, b: Vec3, radius: number): number => radius * v3.angle(a, b);

/** The place so far along the round from `from`, at so many m over the reference radius. */
export function onward(from: Vec3, way: Vec3, m: number, radius: number, height: number): Vec3 {
  const a = m / radius;
  return v3.scale(v3.addScaled(v3.scale(v3.normalize(from), Math.cos(a)), way, Math.sin(a)), radius + height);
}

// ------------------------------------------------------------------------------------------------ turns

/** The banks a way is reckoned with, rad: less than the assist leans to, so that it always can. */
const PLANNED_BANK = 20 * DEG;

export const turnRadius = (speed: number): number => (speed * speed) / (G0 * Math.tan(PLANNED_BANK));

/** Two turns and the straight line between them. */
export interface Joining {
  /** Side of the first turn (1: to the right) and how far it goes; rad. */
  side: 1 | -1;
  first: number;
  /** The course of the line, rad, and its length, m. */
  course: number;
  straight: number;
  /** m of the first turn, and of the last. */
  bend: number;
  last: number;
}

/** So little of a whole circle is none: whoever has just come round is there. */
const ROUND = 0.03;
const circled = (a: number): number => {
  const x = wrapTwoPi(a);
  return x > 2 * Math.PI - ROUND ? 0 : x;
};

/**
 * The shortest way from a place `off` m to the right of a line and `along` m on it, flown at `course` from its direction, to its beginning
 * and along it. `first` and `second`: the radius of the turn now and there.
 */
export function joining(off: number, along: number, course: number, first: number, second: number): Joining {
  let best: Joining | null = null;
  for (const [a, b] of [[1, 1], [-1, -1], [1, -1], [-1, 1]] as const) {
    const [s1, s2] = [a * first, b * second];
    // From the middle of one circle to that of the other.
    const x = s2 - off - s1 * Math.cos(course);
    const y = -along + s1 * Math.sin(course);
    const d = Math.hypot(x, y);
    if (Math.abs(s2 - s1) > d) continue;
    const lies = Math.atan2(x, y);
    const line = lies - Math.asin((s2 - s1) / Math.max(d, 1e-9));
    const turn = circled(a * (line - course));
    const way: Joining = { side: a, first: turn, course: wrapPi(line), straight: d * Math.cos(lies - line), bend: turn * first, last: circled(-b * line) * second };
    if (best === null || lengthOf(way) < lengthOf(best)) best = way;
  }
  // (Two circles of which one lies in the other have no line in common: those of the same size always have.)
  return best ?? joining(off, along, course, second, second);
}

export const lengthOf = ({ bend, straight, last }: Joining): number => bend + straight + last;

/** An assist takes the shorter way round to a heading: one that is to go the long way is led round by so much at a time, rad. */
const LED = 90 * DEG;
export const courseNow = (course: number, { side, first, course: line }: Joining): number => (first < LED ? line : wrapPi(course + side * LED));

/** The assist is on a heading by so many s after it turns steadily: a circle is asked for so much ahead. */
const LAGS = 1 / 0.3;
/** Beside its circle by a radius, a craft comes to it at this angle, rad. */
const COMES_IN = 75 * DEG;

/** Course for a circle to the right of `radius` m about a place. */
export function circling({ p, up, speed }: Over, middle: Vec3, radius: number, body: number): number {
  const away = between(p, middle, body);
  const bearing = compass(up, towards(p, middle));
  const wrong = clamp((away - radius) / radius, -1, 1);
  return wrapPi(bearing - 90 * DEG + COMES_IN * wrong + (Math.abs(wrong) < 0.3 ? (speed / radius) * LAGS : 0));
}

// ------------------------------------------------------------------------------------------------ heights

/** The highest ground on the way, in even pieces of it, m over the reference radius. */
export interface Corridor {
  from: Vec3Tuple;
  length: number;
  tops: number[];
}

/** Pieces the ground on a way is looked at in, and how far to each side of it, m. */
const PIECES = 24;
const BESIDE = 1500;

/** The ground on the way from a place to another. Sea is none, and neither is what nobody has a map of. */
export function corridor(w: PlanWorld, body: BodyId, radius: number, from: Vec3, to: Vec3, beside = BESIDE): Corridor {
  const length = between(from, to, radius);
  const way = length > 1 ? towards(from, to) : tangentFrame(v3.normalize(from)).north;
  const side = v3.cross(way, v3.normalize(from));
  const rows = Array.from({ length: PIECES + 1 }, (_, i) =>
    [-beside, 0, beside].map((aside) => dirToLatLon(v3.normalize(v3.addScaled(onward(from, way, (length * i) / PIECES, radius, 0), side, aside)))),
  );
  w.expect?.(body, rows.flat());
  const highest = rows.map((row) => Math.max(0, ...row.map(({ lat, lon }) => w.ground(body, lat, lon)?.height ?? 0)));
  return { from: v3.toTuple(from), length, tops: highest.slice(1).map((h, i) => Math.max(h, highest[i]!)) };
}

/** A craft looks so far ahead for what is higher, s. */
const LOOKS_AHEAD = 60;

/** The highest ground from here on for the next minute. */
export function groundAhead({ from, length, tops }: Corridor, { p, speed }: Over, radius: number): number {
  const at = (m: number): number => clamp(Math.floor((m / Math.max(1, length)) * tops.length), 0, tops.length - 1);
  const gone = between(v3.fromTuple(from), p, radius);
  return Math.max(...tops.slice(at(gone), at(gone + speed * LOOKS_AHEAD) + 1));
}

/** A way is flown at so much over the ground, and higher the longer it is; never nearer to the ceiling than this share of it. */
const LEAST_OVER = 300;
const RISES = 0.12;
const OF_CEILING = 0.8;
export const cruiseHeight = (air: Wings, distance: number): number => Math.min(OF_CEILING * air.ceiling, LEAST_OVER + RISES * distance);

// ------------------------------------------------------------------------------------------------ what it burns

/** What its engines burn, and nothing else: null when it needs none. */
export function fuelOf(w: PlanWorld, vehicle: string): string | null {
  const { vehicles, parts } = (w.system as BodySystem).defs as DefLibrary;
  for (const { def } of vehicles[vehicle]?.parts ?? []) for (const m of parts[def]?.modules ?? []) if (m.type === 'airEngine' && m.fuel !== undefined) return m.fuel;
  return null;
}

/** Of what a craft burns in a cruise: with everything that hangs out on the way down, at full power off the ground. Climbing it burns what lifts its weight, at so many J a kg. */
export const BURNS = { down: 1.5, full: 6 } as const;
const LIFTS = 6e6;

/** kg for so many s of flight and so many m higher. */
export const burnt = (air: Wings, kg: number, seconds: number, rise = 0): number => air.burn * seconds + (kg * G0 * Math.max(0, rise)) / LIFTS;

/** The state with so much less in its tanks, and so much later. */
export function later(s: PlanState, fuel: string | null, kg: number, seconds: number): PlanState {
  const had = fuel === null ? 0 : (s.resources[fuel] ?? 0);
  const used = Math.min(had, kg);
  return { ...s, tick: s.tick + Math.round(seconds * TICKS_PER_SECOND), kg: s.kg - used, resources: fuel === null ? s.resources : { ...s.resources, [fuel]: had - used } };
}

/** What a leg takes, as the planner wants it. */
export const needs = (fuel: string | null, kg: number, seconds: number): { dv: { mean: number; sigma: number }; time: number; ignitions: number; kg: Record<string, number> } => ({
  dv: { mean: 0, sigma: 0 },
  time: seconds,
  ignitions: 0,
  kg: fuel === null ? {} : { [fuel]: kg },
});

// ------------------------------------------------------------------------------------------------ buttons

/** Between two presses of the same button, s: on a slow line the answer to the first takes its time. */
const AGAIN = 2;
/** One that changes nothing is pressed no more often than this. */
const TRIES = 3;
/** Flaps go in and out in so many steps. */
const FLAP_STEPS = 2;

/** The switches of a cockpit, thrown until they stand as a leg wants them. */
export class Switches {
  private readonly pressed = new Map<string, { tick: number; times: number }>();

  private press(view: PlanView, out: LegOutput, action: string, most: number): void {
    const { tick = -Infinity, times = 0 } = this.pressed.get(action) ?? {};
    if (times >= most || view.tick - tick < AGAIN * TICKS_PER_SECOND) return;
    this.pressed.set(action, { tick: view.tick, times: times + 1 });
    out.acts.push({ action, arg: { kind: 'none' } });
  }

  /** `on`: whether it is to be thrown. What has no such switch leaves it. */
  want(view: PlanView, out: LegOutput, channel: string, on: boolean): void {
    if (view.value(`switch:${channel}`) === Number(!on)) this.press(view, out, channel, TRIES);
  }

  /** Nought, half or all of them. (Nobody tells how far they are out, only whether they are: they are let out as often as it takes at the most.) */
  flaps(view: PlanView, out: LegOutput, steps: 0 | 1 | 2): void {
    const are = view.value('switch:flaps');
    if (steps === 0) {
      if (are === 1) this.press(view, out, 'flapsIn', FLAP_STEPS + 1);
    } else if (are === 0 || steps === FLAP_STEPS) this.press(view, out, 'flapsOut', steps);
  }

  /** Any other button. */
  push(view: PlanView, out: LegOutput, action: string): void {
    this.press(view, out, action, Infinity);
  }
}

/** What takes a craft up and away from the ground: this path, rad, or this share of the steepest it has; its wheels in from so many m. */
const AWAY = 8 * DEG;
const AWAY_SHARE = 0.6;
const WHEELS_IN = 20;

/** Full power, and up along a course. `over`: m over what it leaves. */
export function climbOut(view: PlanView, out: LegOutput, switches: Switches, course: number, over: number): void {
  const { stall, climb } = view.caps.air!;
  out.channels['power'] = 1;
  keep(out, 'heading', course);
  keep(out, 'path', Math.min(AWAY, AWAY_SHARE * Math.asin(Math.min(1, climb / (1.4 * stall)))));
  if (over > WHEELS_IN) switches.want(view, out, 'gear', true);
}

/** A number for the assist to keep. */
export const keep = (out: LegOutput, id: string, value: number): void => void out.setPoints.push({ kind: 'value', id, value });
