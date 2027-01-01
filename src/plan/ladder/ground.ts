/**
 * ON WHEELS. Read backwards: it stands where it was to; straight before its stand, or straight beyond it, it rolls in; else it drives
 * there, by road where there is one, with the turns that takes. What rolls and cannot go on from there is stopped first.
 */
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { tangentFrame } from '@/core/geo/tangentPlane';
import { quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { latLonAlt } from '@/sim/frames/bodyFrames';
import { bodyOf } from '../body';
import { endOf, type Pace, pacedOn, signed, trackOf } from '../laws/path';
import { type Driving, OVER, type Stretch } from '../legs/drive';
import { craftOf } from '../requirements';
import { metres } from '../say';
import { ON_GROUND, ON_ROAD } from '../way';
import { leg, type Ladder, type LegDraft, type No, type Rung } from './rung';

/** It stands on a stand, m and rad, as well as the ground lets it; it is at a place without one; it came by one. */
const ON_STAND = 0.3;
const SQUARE = 3 * DEG;
const SQUARE_ON_SLIDES = 6 * DEG;
const AT_PLACE = 3;
const PASSED = 10;
/** Nearer than this to its end a way without turns is rolled, m; a longer one is driven up to so far before the stand. */
const ROLLED = 15;
const LEAD = 7;
/** On a slope of loose ground it does not stop before the stand, for it slides aside as it sets out again; from so near, m, it only sets itself right. */
const SETS_RIGHT = 60;
const STRAIGHT = 15 * DEG;
/** No faster than this backwards and coming by, m/s. */
const BACKWARDS = 2;
const COMES_BY = 10;
/** Stones and hollows of so much of its clearance do not slow it down; worse ones do, by this power of them. */
const EVEN = 0.165;
const JOLTS = 1.5;
/** On loose ground it answers the wheel late, the later the less it weighs and the faster it goes: no more than so many seconds of its fall, or it weaves. */
const LATE = 0.9;
/** Backwards there, and so far before a stand, m, it is slower still: the slower it goes, the shorter the way on which it comes back onto its line. */
const CREEPS = 0.4;
const LEAD_ON_LOOSE = 18;
/** Of its weight: pushed aside in bends, on loose ground too, slowed before them, slowed for what is in its way, brought to a stop, and to gather speed. */
const IN_BENDS = 0.25;
const ON_LOOSE = 0.1;
const EASY = 0.12;
const FIRM = 0.2;
const STOPS = 0.3;
const GATHERS = 0.15;
/** Onto a stand, m/s and m/s^2. */
const ROLLS_IN = 1;
const GENTLE = 0.1;
/** Slower than this over the ground, m/s, it stands; and may turn and go back as it likes. */
const STANDS = 0.1;
const CRAWLS = 1;
/** Higher over the ground than this, m, it stands on no ground: what is felt there is level over some way. */
const DECK = 6;
/** m of room between two craft that stand beside one another. */
const APART = 2;
/** Of what its tanks take it, nobody plans with the last. */
const IN_HAND = 0.95;
/** Where the way ends short of a place, as shares of it from here; and no nearer than this, m. */
const SHORT = [0.8, 0.55, 0.3] as const;
const WORTH = 50;
/** Points of the line on which it is stopped. */
const POINTS = 8;

const GONE = 'That place is not there any more.';
const AWAITED = 'Nobody can say where that is yet.';
const ALOFT = 'That cannot be driven to.';
const MOVING = 'That is under way: it can only be driven to where it stands.';
const ON_DECK = 'It stands on a deck: it can only be driven off that by hand.';
const BY_HAND = 'It can only be hitched and unhitched by hand.';

/** A place on the ground of a body, in the axes that turn with it. `heading`: how it is to stand there, by the compass; null: as it comes. */
interface Place {
  p: Vec3;
  heading: number | null;
  /** m: nearer it is there. */
  within: number;
}

/** How it is on the ground. */
interface On {
  body: BodyInfo;
  /** Its own place and its axle. */
  own: Vec3;
  axle: Vec3;
  /** Over the ground, m/s, ahead or backwards. */
  speed: number;
  heading: number;
  /** Of its up against the vertical, rad. */
  leans: number;
  /** rad/s to the left. */
  turns: number;
  /** m/s^2. */
  pull: number;
  /** Something carries it over the ground and may be under way. */
  onDeck: boolean;
  lies: Driving['lies'];
}

const headingOf = (p: Vec3, way: Vec3): number => {
  const { east, north } = tangentFrame(v3.normalize(p));
  return Math.atan2(v3.dot(way, east), v3.dot(way, north));
};
const along = (p: Vec3, heading: number): Vec3 => {
  const { east, north } = tangentFrame(v3.normalize(p));
  return v3.addScaled(v3.scale(east, Math.sin(heading)), north, Math.cos(heading));
};
/** m between two places seen from above. */
const between = (a: Vec3, b: Vec3): number => v3.len(v3.reject(v3.sub(a, b), v3.normalize(b)));

function onGround(s: PlanState, caps: Capabilities, w: PlanWorld): On {
  const body = bodyOf(w, s.body)!;
  const lies = (w.system as BodySystem).orientation(s.body, s.tick / TICKS_PER_SECOND);
  const fixed = (x: Vec3): Vec3 => quat.rotateInv(lies, x);
  const nose = quat.rotate(s.q, v3.unitY());
  const own = v3.add(s.r, quat.rotate(s.q, s.origin));
  const { latitude, longitude, altitude } = latLonAlt(fixed(own), body.radius);
  const ground = w.ground(s.body, latitude, longitude);
  return {
    body,
    onDeck: ground !== null && altitude - caps.ground!.over - ground.height > DECK,
    own: fixed(own),
    axle: fixed(v3.addScaled(own, nose, caps.ground!.axle)),
    speed: v3.dot(v3.sub(s.v, v3.cross(body.spin, s.r)), nose),
    heading: headingOf(fixed(own), fixed(nose)),
    leans: v3.angle(quat.rotate(s.q, v3.unitZ()), own),
    turns: v3.dot(v3.sub(quat.rotate(s.q, s.w), body.spin), v3.normalize(own)),
    pull: body.mu / body.radius ** 2,
    lies: quat.toTuple(lies),
  };
}

/** Whether a vehicle on the ground still goes: nobody leaves it so. */
export function rolls(s: PlanState, caps: Capabilities, w: PlanWorld): boolean {
  if (caps.ground === null || bodyOf(w, s.body) === null) return false;
  const { speed, onDeck } = onGround(s, caps, w);
  return !onDeck && Math.abs(speed) > STANDS;
}

function placeOf(at: PlaceRef, s: PlanState, w: PlanWorld): Place | No {
  const there = w.resolve(at, s.tick);
  if (there === null) return { no: GONE };
  if ('wait' in there) return { no: AWAITED };
  if (there.frame.kind !== 'body') return { no: ALOFT };
  if (there.moving) return { no: MOVING };
  const stand = at.kind === 'point' || at.kind === 'place' || at.kind === 'slot' || there.strip?.role === 'parking';
  return { p: there.p, heading: stand ? there.heading : null, within: AT_PLACE };
}

/** Beside another craft, on the side it comes from. */
function besideOf(id: string, distance: number, s: PlanState, caps: Capabilities, w: PlanWorld, on: On): Place | No {
  const other = w.craft(id, s.tick);
  if (other === null) return { no: GONE };
  if (other.body !== s.body) return { no: ALOFT };
  if (v3.dist(other.v, v3.cross(on.body.spin, other.r)) > STANDS) return { no: MOVING };
  const p = quat.rotateInv(quat.fromTuple(on.lies), other.r);
  const least = other.radius + caps.size.radius + APART;
  const from = v3.reject(v3.sub(on.own, p), v3.normalize(p));
  const far = v3.len(from);
  const off = Math.max(distance, least);
  // (Who is that near already need not come nearer.)
  if (far <= off + AT_PLACE) return { p: on.own, heading: null, within: AT_PLACE };
  return { p: v3.addScaled(p, from, off / far), heading: null, within: AT_PLACE };
}

function goalOf(goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld, on: On): Place | No | null {
  if (goal.kind === 'hold') return null;
  if (goal.kind === 'meet') {
    const other = craftOf(goal.with, s);
    return 'no' in other ? other : besideOf(other.id, goal.distance, s, caps, w, on);
  }
  if (goal.kind !== 'reach') return { no: BY_HAND };
  const { at } = goal;
  if (at.kind !== 'craft' || at.offset !== undefined || at.drive !== undefined) return placeOf(at, s, w);
  const other = craftOf(at.craft, s);
  return 'no' in other ? other : besideOf(other.id, 0, s, caps, w, on);
}

/** (Across a slope of loose ground wheels roll aslant: there it stands askew by as much.) */
const isThere = ({ own, heading, leans }: On, place: Place, square = SQUARE): boolean =>
  place.heading === null ? between(own, place.p) <= place.within : between(own, place.p) <= ON_STAND && Math.abs(signed(heading - place.heading)) <= square + leans;

const inPlace = (x: number): number => Number(x.toFixed(3));

/** A stretch as the leg takes it: its last point as far beyond the stop as the assist stops before one. */
function stretchOf(points: readonly Vec3[], most: readonly number[], pace: Pace, back: boolean): Stretch {
  const line = [...points];
  const [a, b] = [line[line.length - 2]!, line[line.length - 1]!];
  const length = v3.dist(a, b);
  line[line.length - 1] = v3.addScaled(b, v3.sub(b, a), OVER / Math.max(length, OVER));
  const { points: at, speeds } = pacedOn(line, most, pace);
  return { points: at.map(({ x, y, z }) => [inPlace(x), inPlace(y), inPlace(z)]), speeds: speeds.map(inPlace), back };
}

const drivingOf = (s: PlanState, caps: Capabilities, on: On, stretches: Stretch[], more: Pick<Driving, 'ends' | 'unseen'>): Driving => {
  const { axle, ahead, behind, width, over } = caps.ground!;
  return { body: s.body, at: s.tick, lies: on.lies, spin: v3.toTuple(on.body.spin), stretches, size: { axle, ahead, behind, width, over }, slow: FIRM * on.pull, gathers: GATHERS * on.pull, ...more };
};

const NEEDS = ['steer', 'drive'];
const frameOf = (s: PlanState) => ({ frame: { kind: 'body', body: s.body } as const });

/** Round the bend it is in, slower and slower. */
function halt(s: PlanState, caps: Capabilities, on: On): LegDraft {
  const v = Math.abs(on.speed);
  const back = on.speed < 0;
  const far = v ** 2 / (2 * STOPS * on.pull) + 1;
  const points = [on.axle];
  let heading = back ? on.heading + Math.PI : on.heading;
  for (let i = 0; i < POINTS; i++) {
    const step = far / POINTS;
    heading -= (on.turns * step) / Math.max(v, CRAWLS);
    points.push(v3.addScaled(points[i]!, along(points[i]!, heading), step));
  }
  const stretch = stretchOf(points, points.map(() => v), { side: Infinity, slow: STOPS * on.pull, end: 0 }, back);
  return leg('drive', 'Stopping', 'Stop', { needs: NEEDS, params: { ...drivingOf(s, caps, on, [stretch], { ends: 'parked', unseen: false }) }, entry: frameOf(s), exit: frameOf(s) });
}

/** How far what is in its tanks takes it, m. */
function rangeOf(s: PlanState, { ground }: Capabilities): number {
  const { range, fuel } = ground!;
  return fuel === null || fuel.kg <= 0 ? Infinity : (range * (s.resources[fuel.id] ?? 0)) / fuel.kg;
}

/** As near to the place as there is a way, on the straight line there. */
function shortOf(on: On, place: Place, route: (to: Vec3) => ReturnType<PlanWorld['route']>): Goal | undefined {
  for (const share of SHORT) {
    const p = v3.lerp(on.own, place.p, share);
    if (between(on.own, p) < WORTH) return undefined;
    if ('why' in route(p)) continue;
    const { latitude, longitude } = latLonAlt(p, on.body.radius);
    return { kind: 'reach', at: { kind: 'point', body: on.body.id, lat: latitude, lon: longitude }, arrive: 'stop' };
  }
  return undefined;
}

const toThere: Rung = (s, caps, w, goal, began) => {
  const ground = caps.ground!;
  if (bodyOf(w, s.body) === null) return { no: 'Nobody here knows that body.' };
  const on = onGround(s, caps, w);
  if (on.onDeck) return { no: ON_DECK };
  const place = goalOf(goal, s, caps, w, on);
  const moves = Math.abs(on.speed) > STANDS;
  if (place === null) return moves ? halt(s, caps, on) : 'done';
  if ('no' in place) return place;
  const passes = goal.kind === 'reach' && goal.arrive === 'pass';
  if (passes ? between(on.own, place.p) <= PASSED : !moves && isThere(on, place)) return 'done';

  const quick = Math.abs(on.speed) > CRAWLS;
  const route = (p: Vec3, heading: number | null): ReturnType<PlanWorld['route']> =>
    w.route('road', s.body, on.axle, heading === null ? p : v3.addScaled(p, along(p, heading), ground.axle), caps, { craft: s.craft, from: on.heading, to: heading, rolls: quick ? on.speed ** 2 / (IN_BENDS * on.pull) : null });
  const way = route(place.p, place.heading);
  if ('why' in way) {
    // (At its speed there may be no room for what it can do from a stop.)
    if (quick) return halt(s, caps, on);
    const instead = s.tick === began ? shortOf(on, place, (p) => route(p, null)) : undefined;
    return { no: way.why, ...(instead && { instead }) };
  }
  const { points, widths, back = [], rough = [], loose = [], slides = false } = way;
  if (!moves && !passes && slides && isThere(on, place, SQUARE_ON_SLIDES)) return 'done';
  const { at: gone } = trackOf(points, widths);
  const far = gone[gone.length - 1]!;
  const range = IN_HAND * rangeOf(s, caps);
  if (far > range) return { no: `It has fuel for ${metres(range)}, and it is ${metres(far)} to there.` };

  const top = (goal.kind === 'reach' ? goal.speed : undefined) ?? Infinity;
  const [paved, bare] = [Math.min(top, ON_ROAD * ground.road), Math.min(top, ON_GROUND * ground.rough * Math.min(1, Math.sqrt(on.pull / G0)))];
  const rollsIn = Math.min(ROLLS_IN, top, loose[points.length - 2] ? CREEPS * on.pull : Infinity);
  const overAt = (i: number): number => Math.min(1, (EVEN * ground.clearance) / (rough[i] ?? 0)) ** JOLTS;
  const mostAt = (i: number): number => {
    if (loose[i] && (back[i] || (place.heading !== null && far - gone[i]! < LEAD_ON_LOOSE))) return rollsIn;
    if (back[i]) return Math.min(BACKWARDS, top);
    if (widths[i]! > 0 && widths[i + 1]! > 0) return paved;
    return Math.max(Math.min(bare, CRAWLS), Math.min(loose[i] ? LATE * on.pull : Infinity, bare * overAt(i)));
  };

  const turns = points.length < 3 ? 0 : Math.max(...points.slice(1, -1).map((p, i) => (back[i] !== back[i + 1] ? Math.PI : v3.angle(v3.sub(p, points[i]!), v3.sub(points[i + 2]!, p)))));
  const at = goal.kind === 'reach' ? goal.at : null;
  if (place.heading !== null && far <= ROLLED && turns < STRAIGHT) {
    const stretch = stretchOf(points, points.map(() => rollsIn), { side: Infinity, slow: GENTLE, end: 0 }, back[0] ?? false);
    return leg('park', 'Rolling onto its stand', 'Roll onto its stand', { at, needs: NEEDS, params: { ...drivingOf(s, caps, on, [stretch], { ends: 'parked', unseen: false }) }, entry: frameOf(s), exit: frameOf(s) });
  }

  const stretches: Stretch[] = [];
  const less = place.heading === null || slides ? 0 : LEAD;
  for (let from = 0; from < points.length - 1; ) {
    let to = from + 1;
    while (to < points.length - 1 && back[to] === back[from]) to++;
    const last = to === points.length - 1;
    const line = last && less > 0 ? shortened(points.slice(from), less) : points.slice(from, to + 1);
    const most = line.map((_, i) => mostAt(Math.min(from + i, points.length - 2)));
    const pace: Pace = { side: (loose.slice(from, to).includes(true) ? ON_LOOSE : IN_BENDS) * on.pull, slow: EASY * on.pull, end: last && passes ? Math.min(COMES_BY, paved) : 0 };
    if (line.length > 1 && endOf(trackOf(line, most)) > OVER) stretches.push(stretchOf(line, most, pace, back[from] ?? false));
    from = to;
  }
  if (stretches.length === 0) return { no: 'I find no way from here.' };
  const driving = { at, needs: NEEDS, params: { ...drivingOf(s, caps, on, stretches, { ends: passes ? 'passing' : less > 0 ? 'stopped' : 'parked', unseen: way.unseen > 0 }) }, entry: frameOf(s), exit: frameOf(s) };
  if (slides && far <= SETS_RIGHT) return leg('park', 'Setting itself right on its stand', 'Set itself right on its stand', driving);
  return leg('drive', passes ? 'Driving by there' : 'Driving there', `Drive ${metres(far)}`, driving);
};

/** A line without its last metres. */
function shortened(points: readonly Vec3[], less: number): Vec3[] {
  const { at } = trackOf(points, []);
  const end = at[at.length - 1]! - less;
  const i = at.findIndex((s) => s > end);
  if (end <= 0 || i < 1) return [];
  return [...points.slice(0, i), v3.lerp(points[i - 1]!, points[i]!, (end - at[i - 1]!) / (at[i]! - at[i - 1]!))];
}

/** On wheels, to a place, a stand or another craft; for a stay to a stop. */
export const GROUND: Ladder = [toThere];
