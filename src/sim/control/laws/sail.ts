/**
 * A SHIP: a heading kept by the rudder as gently as so much way allows, a speed kept by the screws, and in harbour the tugs, who turn her
 * with the rudder's order and lay her along a berth. The lowest level hands on what is asked as it is.
 *
 * Turning and coming alongside are one law (`pull`): as fast as can still be stopped with half of what the tugs have.
 */
import type { AssistLaw, AssistView, ControlProfile, SetPoint, StationState } from '@/core/contracts/control';
import { stepsOf, valueOf } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { clamp, TWO_PI } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { HARBOUR_ASSIST, stoppable } from '../../hull/assist';

/**
 * `rudder`, `bells`: where the hands left them. `steady`: how long the rudder has been amidships, s. `trim`: what a kept speed has turned
 * out to need beside the lever for it. `aside`, `round`: what the tugs give by now, to starboard, -1..1.
 */
const MEMORY = ['rudder', 'bells', 'steady', 'trim', 'aside', 'round'] as const;
type Memory = Record<(typeof MEMORY)[number], number>;

/** `length`, `beam` m; `sideAccel` m/s^2 and `turnAccel` rad/s^2: what all the tugs give her. */
const NEEDS = ['length', 'beam', 'topSpeed', 'stoppingDistance', 'turnDiameter', 'sideAccel', 'turnAccel'] as const;
type Handling = Record<(typeof NEEDS)[number], number>;

/** A lever has been moved once it is this far from where it was left. */
const MOVED = 0.03;
/** The rudder amidships for so long: she keeps the heading she has, s; but not when she hardly goes, m/s. */
const STEADY = 1;
const UNDER_WAY = 0.5;
/** Under this speed the rudder is worked as at it, m/s: what is left to turn her is the race of her screws. */
const STEERAGE = 1;
/** Of her fastest turn, what a heading is come to with. */
const MOST_TURN = 0.8;
/** A quarter of her top speed too slow asks for everything her screws have. */
const KEEN = 4;
/** A wrong speed is made good in so many seconds, and the tugs' pull is brought to what that takes in so many. */
const SETTLES = 5;
const FOLLOWS = 4;
/** Closer than this she comes on more and more slowly, m. */
const LAST = 0.5;
/** So near her berth, m, and so slow, m/s, she is left to her lines. */
const NEAR = 0.8;
const GENTLY = 0.14;

const { lag: LAG, brake: BRAKE, touch: TOUCH } = HARBOUR_ASSIST;

const pointOf = (state: StationState, id: string): SetPoint | undefined => state.setPoints.find((p) => p.id === id);
const turnTo = (from: number, to: number): number => to - from - TWO_PI * Math.round((to - from) / TWO_PI);

/** The rate at which she shall come to what is `left`, signed, and no slower than `least`. */
const closing = (left: number, accel: number, least: number): number => Math.sign(left) * Math.max(least * Math.min(1, Math.abs(left) / LAST), stoppable(Math.abs(left), BRAKE * accel, LAG));

/** What to ask of the tugs, -1..1, who give `now`: she goes at `rate`, has `left` to go and would be moved with `accel` by all they have. */
function pull(now: number, left: number, rate: number, accel: number, least: number): number {
  const wanted = closing(left, accel, least);
  // (Half a second on the wanted rate is another one: what it takes to follow that comes on top.)
  const falls = 2 * (closing(left - 0.5 * rate, accel, least) - wanted);
  const need = clamp(((wanted - rate) / SETTLES + falls) / accel, -1, 1);
  return clamp(now + ((need - now) * LAG) / FOLLOWS, -1, 1);
}

/** Where a berth is: how far her side is from its line, signed, and how far she has to turn to lie along it, both to starboard; how fast she comes to it. */
function berthAt(point: SetPoint | undefined, view: AssistView, { length, beam }: Handling): { aside: number; turn: number; rate: number } | null {
  if (point?.kind !== 'path') return null;
  const f = view.frame(point.frame);
  if (f === null) return null;
  const [a, b] = [point.points[0]!, point.points[point.points.length - 1]!].map((p) => v3.add(f.p, quat.rotate(f.q, v3.fromTuple(p)))) as [typeof f.p, typeof f.p];
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  // (Bow to one end or to the other, whichever is nearer.)
  const turn = Math.atan(dx / dy);
  const off = (a.x * dy - a.y * dx) / Math.hypot(dx, dy);
  const starboard = off * Math.sign(dy) >= 0 ? 1 : -1;
  // The end of her that is nearest touches first.
  const clear = Math.abs(off) - beam / 2 - (length / 2) * Math.abs(Math.sin(turn));
  return { aside: starboard * clear, turn, rate: -f.v.x };
}

const places = new WeakMap<ControlProfile, ReadonlyMap<string, { readonly at: number; readonly group: number }>>();
/** Of each channel its place, and that of its group among the drivers. */
function placesOf(profile: ControlProfile) {
  let known = places.get(profile);
  if (known === undefined) {
    const groups = [...new Set(profile.channels.map((c) => c.group))];
    places.set(profile, (known = new Map(profile.channels.map((c, at) => [c.id, { at, group: groups.indexOf(c.group) }]))));
  }
  return known;
}

/** How long a ship under way takes to answer her rudder, and turns on when it is amidships again, s. */
const lateness = (way: number, { length }: Pick<Handling, 'length'>): number => (0.8 * length) / Math.max(Math.abs(way), STEERAGE);

/** The rudder, -1..1, that brings her round by `left` to starboard, by Nomoto's model of a ship that answers it late. */
function rudderFor(left: number, view: AssistView, { length, turnDiameter }: Handling): number {
  const way = view.velocity.y;
  const most = (2 * Math.max(Math.abs(way), STEERAGE)) / turnDiameter;
  const late = lateness(way, { length });
  const wanted = clamp(left / Math.max(1.4 * late, 7), -MOST_TURN * most, MOST_TURN * most);
  const rudder = (wanted + ((wanted + view.rate.z) * late) / Math.max(3, 0.3 * late)) / most;
  // Astern the water comes from behind it.
  return way < -STEERAGE / 2 ? -rudder : rudder;
}

function step(state: StationState, view: AssistView, applied: number[]): void {
  const { channels, assist } = view.profile;
  const known = placesOf(view.profile);
  state.controls.values.forEach((asked, i) => void (applied[i] = asked));
  const asked = (name: string): number => {
    const p = known.get(name);
    return p === undefined ? 0 : valueOf(channels[p.at]!, state.controls.values[p.at]!);
  };
  const set = (name: string, value: number): number => {
    const p = known.get(name);
    if (p === undefined) return 0;
    applied[p.at] = stepsOf(channels[p.at]!, value);
    return valueOf(channels[p.at]!, applied[p.at]!);
  };
  const ends = (...ids: string[]): void => {
    if (state.setPoints.some((p) => ids.includes(p.id))) state.setPoints = state.setPoints.filter((p) => !ids.includes(p.id));
  };
  const m = state.memory as Memory;
  const handling = view.handling as Partial<Handling>;
  const { heading } = view.attitude;
  const { x: across, y: way } = view.velocity;

  const [rudder, bells, sway] = [asked('rudder'), asked('bells'), asked('sway')];
  if (Math.abs(rudder - m.rudder) > MOVED) {
    m.rudder = rudder;
    ends('heading', 'berth');
  }
  if (Math.abs(bells - m.bells) > MOVED) {
    m.bells = bells;
    ends('speed');
  }
  if (sway !== 0 && state.drivers[known.get('sway')?.group ?? -1] === 'hand') ends('berth');
  const given = (now: number, order: number): number => now + (order - now) * (1 - Math.exp(-view.dt / LAG));
  if (state.level === assist?.levels[0] || !NEEDS.every((name) => handling[name] !== undefined)) {
    m.steady = m.trim = 0;
    m.aside = given(m.aside, sway);
    m.round = given(m.round, set('twist', 0));
    return;
  }
  const ship = handling as Handling;
  const berth = berthAt(pointOf(state, 'berth'), view, ship);

  // Where she comes to by herself when nobody turns her any more is the heading to keep.
  const kept = pointOf(state, 'heading');
  m.steady = Math.abs(rudder) > MOVED || kept !== undefined || berth !== null || Math.abs(way) < UNDER_WAY ? 0 : m.steady + view.dt;
  if (m.steady >= STEADY) {
    m.steady = 0;
    state.setPoints = [...state.setPoints, { kind: 'value' as const, id: 'heading', value: turnTo(0, heading - view.rate.z * lateness(way, ship)) }].sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  const left = berth !== null ? berth.turn : kept?.kind === 'value' ? turnTo(heading, kept.value) : null;
  // (At rest nothing goes by the rudder.)
  if (left !== null) set('rudder', Math.abs(way) < UNDER_WAY && Math.abs(bells) <= MOVED ? 0 : rudderFor(left, view, ship));

  const harbour = Math.hypot(across, way) < (assist?.params?.['harbourSpeed'] ?? HARBOUR_ASSIST.speed);
  m.round = given(m.round, set('twist', !harbour ? 0 : left === null ? rudder : pull(m.round, left, -view.rate.z, ship.turnAccel, 0)));
  m.aside = given(m.aside, berth !== null && harbour ? set('sway', Math.abs(berth.aside) < NEAR && Math.abs(berth.rate) < GENTLY ? 0 : pull(m.aside, berth.aside, berth.rate, ship.sideAccel, TOUCH)) : sway);

  const speed = pointOf(state, 'speed');
  if (speed?.kind !== 'value') {
    m.trim = 0;
    return;
  }
  const short = (speed.value - way) / ship.topSpeed;
  const lever = speed.value / ship.topSpeed + KEEN * short + m.trim;
  // (Not while she does all she can already.)
  if (Math.abs(lever) < 1) m.trim += (short * view.dt * ship.topSpeed) / ship.stoppingDistance;
  set('bells', lever);
}

export const sail: AssistLaw = { id: 'sail', setPoints: ['heading', 'speed', 'berth'], memory: MEMORY, needs: NEEDS, step };
