/**
 * PEOPLE, FROM WHAT A SNAPSHOT SAYS OF THEM: where the origin of a body is drawn, which way it is turned, and what `poseHuman` has to know
 * of the last picture. The simulation puts a point on a floor, a rung or a line; what is drawn holds on to the ladder, rail or seat that is
 * drawn there, and where one rule takes over from another the body goes over instead of jumping. No renderer and no simulation in here.
 *
 * `follow` is called for every picture, `pose` for those in which the limbs move too: what lies between two of its calls is added up.
 */
import type { FormDef, JointDef, LadderDef, PartChannels, RailDef, StationDef } from '@/core/contracts/form';
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { channelValue, jointPose, jointPosition } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG, lerp, saturate, smoothstep } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { FORGOTTEN, HIPS, LADDER_AHEAD, LEG, newHuman, poseHuman, WEIGHTLESS, type HumanInput, type HumanMemory, type HumanSeat } from './human';
import { seedOf } from './outfits';

/** Seconds of one step of a person. */
const STEP = 1 / 30;
/** Where one rule takes over from another, half of what lies between them is gone after this many seconds, and so many more for each radian; further than this, m, nobody goes over: they are there. */
const GOES_OVER = 0.12;
const TURNS_OVER = 0.08;
const JUMP = 1;
/** Along a line the told place is caught up with half way in this many seconds: it comes in steps, and a hand that goes to its next rung is several times as fast. */
const CATCHES_UP = 0.05;
/** How hard the pace along a line is drawn to the one told, 1/s: those hands do not set off, or come onto it, in one picture. */
const PULLS = 25;
/** Metres between two grips on a rail; metres to either side over which it goes round a corner: more than the body is off it, or that would go backwards there. */
const GRIP = 0.35;
const BEND = 0.45;
/** A head turns no faster, rad/s, and no further, rad; looking back further than the last of these it stays on the side it is on. */
const NECK = 8;
const FURTHEST = 1.6;
const BEHIND = 2.5;
/** A wheel that turns further than this takes the hands along so far, rad, and they are put back while it goes on. */
const TAKES_ALONG = 50 * DEG;
/** Nobody takes a higher stair than this in one step, m. */
const STAIR = 0.6;
/** Ground this near to the soles, m, is what they stand on; else it is a deck or a slab, and flat. (Said so, and not left unsaid, a foot that stands stays where it is when a stair takes them up.) */
const NATURAL = 0.12;
const FLAT: readonly [number, number] = [0, 0];

/** What carries people, as it is drawn in this picture. */
export interface Carrier {
  /** Of the part itself, whichever of its joints they are on, or of the body whose ground it is; in ROOT. */
  pose: Pose;
  form?: FormDef | null;
  channels?: PartChannels | null;
  /** Of a body: metres from its centre to the ground in a unit direction of its own axes; null = not known. Left out where nobody could tell a slope from a floor. */
  ground?: (dir: Vec3) => number | null;
}
/** Null: it is not in this picture, and nor is anybody on it. */
export type CarrierOf = (ref: FrameRef) => Carrier | null;

export interface Moment {
  /** Seconds, any zero, of the time people live by: that of the clock on the wall. */
  t: number;
  /** The picture is what one's own person sees with their eyes. */
  eyes: boolean;
}

/** What holds somebody. */
const NOTHING = 0;
const LADDER = 1;
const RAIL = 2;
const WAY = 3;
const SEAT = 4;

/** One for everybody who is drawn, for as long as they are. */
export interface PersonMemory {
  /** What `poseHuman` gets, and where the origin of its body axes is in ROOT. */
  readonly input: HumanInput;
  readonly place: Pose;
  readonly human: HumanMemory;

  /** From here on `follow`'s own. All places and turns are in the axes of `frame`. */
  t: number;
  frame: FrameRef | null;
  /** The body as it was last drawn. */
  p: Vec3;
  q: Quat;
  /** The attitude they are told in. */
  told: Quat;
  /** Speed told last. */
  v: Vec3;
  /** How far along their ladder or rail they are and how fast they go there, how far the rail is over the soles, and the place on a timed way. */
  s: number;
  pace: number;
  over: number;
  at: Vec3;
  /** What holds them: which rule, which item, and whether they hang by the hips. */
  way: number;
  item: string;
  afloat: boolean;
  /** Seconds into a timed way; share of the turn to the ladder at its end that was done when it began. */
  clock: number;
  turnedTo: number;
  /** What was still to turn to where a timed way leads: axis times angle. */
  rest: Vec3;
  /** On which side of its rail the body is, unit. */
  side: Vec3;
  /** What was drawn minus where the rule of now has them, when it took over, and seconds since. */
  offP: Vec3;
  offR: Vec3;
  since: number;
  floor: [number, number];
}

export const newPerson = (id: string): PersonMemory => ({
  input: {
    mode: 'stand', suited: false, v: v3.zero(), moved: v3.zero(), turned: 0, g: 0, down: v3.new(0, 0, -1), look: { yaw: 0, pitch: 0 }, hold: null, path: null, seat: null, reach: null, floor: null, seed: seedOf(id), t: 0, dt: 0,
  },
  place: { p: v3.zero(), q: quat.identity() }, human: newHuman(),
  t: 0, frame: null, p: v3.zero(), q: quat.identity(), told: quat.identity(),
  v: v3.zero(), s: 0, pace: 0, over: 0, at: v3.zero(), way: NOTHING, item: '', afloat: false, clock: 0, turnedTo: 0, rest: v3.zero(), side: v3.zero(), offP: v3.zero(), offR: v3.zero(), since: Infinity, floor: [0, 0],
});

const X = v3.unitX();
const Y = v3.unitY();
const Z = v3.unitZ();
const point = v3.fromTuple;
const level = (a: Vec3, up: Vec3): Vec3 => v3.normalize(v3.reject(a, up));
/** The axes of a body that looks along `ahead` as far as `up` lets it. */
function upright(ahead: Vec3, up: Vec3): Quat {
  const x = level(ahead, up);
  return quat.fromBasis(x, v3.cross(up, x), up);
}

function sameFrame(a: FrameRef, b: FrameRef): boolean {
  if (a.kind === 'part') return b.kind === 'part' && a.craft === b.craft && a.part === b.part && (a.joint ?? '') === (b.joint ?? '');
  return a.kind === b.kind && a.body === (b as { body: string }).body;
}

/** The frame itself in ROOT: a part, or the piece of it that a joint moves. */
function frameOn(ref: FrameRef, { pose, form, channels }: Carrier): Pose {
  if (ref.kind === 'orbit') return { p: pose.p, q: quat.identity() };
  if (ref.kind !== 'part' || ref.joint === undefined || !form?.joints.some((j) => j.id === ref.joint)) return pose;
  const joint = jointPose(form, ref.joint, channels ?? null, { p: v3.zero(), q: quat.identity() });
  return { p: v3.add(pose.p, quat.rotate(pose.q, joint.p)), q: quat.mul(pose.q, joint.q) };
}

// ------------------------------------------------------------------------------------------------------------- what holds them

interface Held {
  way: number;
  item: string;
  /** The seat they are in, or that a timed way leads into or out of; `inward`: into it, or onto the ladder. */
  station: StationDef | null;
  inward: boolean;
  /** The ladder they are on, or that such a way leads onto or off. */
  ladder: LadderDef | null;
  rail: RailDef | null;
}
const FREE: Held = { way: NOTHING, item: '', station: null, inward: false, ladder: null, rail: null };

const byId = <T extends { id: string }>(list: readonly T[] | undefined, id: string): T | null => list?.find((x) => x.id === id) ?? null;

function heldBy({ mode, hold }: PersonSnapshot, form: FormDef | null): Held {
  if (hold === null) return FREE;
  const { item, then } = hold;
  if (mode === 'station') return { ...FREE, way: SEAT, item, station: byId(form?.stations, item) };
  if (mode === 'ladder') {
    const ladder = byId(form?.ladders, item), rail = ladder ? null : byId(form?.rails, item);
    return { ...FREE, way: ladder ? LADDER : rail ? RAIL : NOTHING, item, ladder, rail };
  }
  if (mode !== 'path' || then === undefined) return FREE;
  // At a ladder a way has the ladder's own name; at a seat its own, and the seat's stands in `then`. Without either somebody gets up.
  const seat = then.do === 'station' || then.item !== item;
  return { ...FREE, way: WAY, item: `${item} ${then.do} ${then.item}`, station: seat ? byId(form?.stations, then.item) : null, inward: then.do !== 'stand', ladder: seat ? null : byId(form?.ladders, item) };
}

const seats = new WeakMap<StationDef, { q: Quat; seat: HumanSeat }>();
/** A station in the axes of who sits in it. */
function seatOf(def: StationDef): { q: Quat; seat: HumanSeat } {
  let known = seats.get(def);
  if (known === undefined) {
    const q = upright(point(def.look), v3.normalize(point(def.up)));
    const own = (at: Vec3Tuple): Vec3 => quat.rotateInv(q, v3.sub(point(at), point(def.at)));
    const pair = (x: [Vec3Tuple, Vec3Tuple] | null): [Vec3, Vec3] | null => x && [own(x[0]), own(x[1])];
    known = { q, seat: { pose: def.pose ?? 'sit', back: def.back, hands: pair(def.hands), feet: pair(def.feet) } };
    seats.set(def, known);
  }
  return known;
}

/** The seat with hands on what they move: they go along with a lever or a yoke, and a wheel is let slip through them. */
function seatNow(def: StationDef, form: FormDef, channels: PartChannels | null): HumanSeat {
  const { q, seat } = seatOf(def);
  const joint: JointDef | null = def.handsOn === undefined ? null : byId(form.joints, def.handsOn);
  if (joint === null || def.hands === null) return seat;
  const to = jointPosition(joint, channelValue(form, channels, joint.channel));
  if (to === 0) return seat;
  const axis = point(joint.axis), hinge = point(joint.at), angle = to * DEG;
  const wheel = joint.range === undefined || Math.max(-joint.range[0], joint.range[1]) > 90;
  const by = quat.fromAxisAngle(axis, wheel ? TAKES_ALONG * Math.sin(angle / TAKES_ALONG) : angle);
  const own = (tuple: Vec3Tuple): Vec3 => {
    const at = point(tuple), now = joint.type === 'slide' ? v3.addScaled(at, axis, to) : v3.add(hinge, quat.rotate(by, v3.sub(at, hinge)));
    return quat.rotateInv(q, v3.sub(now, point(def.at)));
  };
  return { ...seat, hands: [own(def.hands[0]), own(def.hands[1])] };
}

const upOf = (l: LadderDef): Vec3 => v3.normalize(v3.sub(point(l.to), point(l.from)));
/** Where a ladder has a body `s` metres up: the same distance before all of its rungs, and turned to them. */
function onLadder(l: LadderDef, s: number): Pose {
  const up = upOf(l), out = v3.normalize(point(l.out));
  return { p: v3.addScaled(v3.addScaled(point(l.from), up, s), out, LADDER_AHEAD), q: upright(v3.neg(out), up) };
}

/** How far along a rail somebody is, and how far under it their soles are. It is straight over them; where it goes up like a pole `s` says it. */
function under(points: readonly Vec3[], soles: Vec3, up: Vec3, s: number): { s: number; over: number } {
  let best = Infinity, there = 0, over = 0, long = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, way = v3.sub(points[i]!, a), l = v3.len(way), flat = v3.reject(way, up), wide = v3.lenSq(flat);
    const k = l === 0 ? 0 : saturate(wide > 1e-4 * l * l ? v3.dot(v3.sub(soles, a), flat) / wide : (s - long) / l);
    const to = v3.sub(v3.addScaled(a, way, k), soles), far = v3.len(v3.reject(to, up)) + 1e-3 * Math.abs(long + k * l - s);
    if (far < best) {
      best = far;
      there = long + k * l;
      over = v3.dot(to, up);
    }
    long += l;
  }
  return { s: there, over };
}
function railAt(points: readonly Vec3[], s: number): Vec3 {
  let rest = Math.max(0, s);
  for (let i = 1; i < points.length; i++) {
    const l = v3.dist(points[i - 1]!, points[i]!);
    if (rest <= l) return l === 0 ? points[i]! : v3.lerp(points[i - 1]!, points[i]!, rest / l);
    rest -= l;
  }
  return points[points.length - 1]!;
}
/** The way it goes there, unit: over a corner it turns. */
function wayAt(points: readonly Vec3[], s: number, up: Vec3): Vec3 {
  const way = v3.sub(railAt(points, s + BEND), railAt(points, s - BEND));
  return v3.lenSq(way) > 0 ? v3.normalize(way) : v3.cross(up, X);
}
const lengthOf = (points: readonly Vec3[]): number => points.reduce((l, x, i) => (i === 0 ? 0 : l + v3.dist(points[i - 1]!, x)), 0);

/** The part of `a` that leads straight away from a rail, of length 1; null: none of it does. */
function awayFrom(a: Vec3, along: Vec3, up: Vec3): Vec3 | null {
  const flat = v3.reject(along, up), away = v3.reject(a, up);
  const out = v3.lenSq(flat) > 1e-4 ? v3.reject(away, v3.normalize(flat)) : away;
  return v3.lenSq(out) > 1e-6 ? v3.normalize(out) : null;
}

// ---------------------------------------------------------------------------------------------------------------- one picture

/** What is left of a difference that starts at rest and is half gone after `half` seconds. */
function left(since: number, half: number): number {
  const x = (1.678 * since) / half;
  return x < 14 ? (1 + x) * Math.exp(-x) : 0;
}

/** Whoever goes from one frame to another is where they were: all that is remembered of them in the axes of the new one. False: the old one is not there any more. */
function takeOver(m: PersonMemory, into: Pose, carrierOf: CarrierOf): boolean {
  const carrier = carrierOf(m.frame!);
  if (carrier === null) return false;
  const old = frameOn(m.frame!, carrier);
  const turn = quat.mul(quat.conj(into.q), old.q);
  for (const k of ['p', 'at'] as const) m[k] = v3.add(quat.rotateInv(into.q, v3.sub(old.p, into.p)), quat.rotate(turn, m[k]));
  for (const k of ['q', 'told'] as const) m[k] = quat.mul(turn, m[k]);
  for (const k of ['side', 'offP', 'offR', 'v'] as const) m[k] = quat.rotate(turn, m[k]);
  return true;
}

/** Along their ladder or rail to where they are told, which is `s` at `pace`; `came`: they take hold of it in this picture, and went so fast along it before. */
function goAlong(m: PersonMemory, s: number, pace: number, came: number | null, dt: number): void {
  if (came !== null) {
    m.s = s;
    m.pace = came;
    return;
  }
  const off = m.s + pace * dt - s, slow = m.pace - pace, pull = slow + PULLS * off, fade = Math.exp(-PULLS * dt);
  m.s = s + (off + pull * dt) * fade;
  m.pace = pace + (slow - PULLS * pull * dt) * fade;
}

/**
 * Where somebody is drawn in this picture, and what has become of them since the last one. False: they are not to be drawn, for nothing
 * carries them here, or the part they sit in does not say where.
 */
export function follow(person: PersonSnapshot, carrierOf: CarrierOf, m: PersonMemory, now: Moment): boolean {
  const carrier = carrierOf(person.frame);
  if (carrier === null) return false;
  const form = carrier.form ?? null;
  const held = heldBy(person, form);
  if (person.mode === 'station' && held.station === null) return false;
  const { mode, hold, frame } = person;
  const root = frameOn(frame, carrier);
  const dt = now.t - m.t;
  let anew = m.frame === null || !(dt >= 0 && dt <= FORGOTTEN);
  const met = !anew;
  const crossed = !anew && !sameFrame(m.frame!, frame);
  // (Where the old frame has gone nobody knows where they were in this one, only how they held themselves.)
  if (crossed && !takeOver(m, root, carrierOf)) anew = true;

  const soles = quat.rotateInv(root.q, v3.sub(person.poseRoot.p, root.p));
  const told = quat.normalize(quat.mul(quat.conj(root.q), person.poseRoot.q));
  m.told = told;
  const felt = v3.len(person.felt);
  // (As `poseHuman` has it: whoever only goes along a line or a rail floats where nothing weighs.)
  const afloat = mode === 'float' || ((mode === 'path' || (mode === 'ladder' && held.ladder === null)) && felt < WEIGHTLESS);

  const other = anew || held.way !== m.way || held.item !== m.item || (hold !== null && held.way === WAY && hold.s < m.clock - 2 * STEP);
  let begun = other || afloat !== m.afloat;
  // The seconds of a way go by in steps, and the picture between them.
  if (hold !== null) m.clock = other ? hold.s : clamp(m.clock + dt, hold.s - STEP, hold.s + STEP);
  if (other) m.turnedTo = m.way === LADDER && held.inward && held.ladder !== null ? 1 : 0;
  const done = held.way === WAY ? saturate(m.clock / Math.max(hold!.length ?? 0, STEP)) : 0;
  const into = held.station !== null && !held.inward ? 1 - done : done;
  const hips = afloat || mode === 'station' || (held.way === WAY && held.station !== null && into > 0.5);

  // Where the rule that holds them now has the body.
  let p = soles;
  let q = told;
  let v = frame.kind === 'orbit' ? v3.zero() : person.velocity;
  const keeps = begun ? 0 : Math.pow(2, -dt / CATCHES_UP);
  let grip: HumanInput['hold'] = null;
  if (held.way === LADDER) {
    const l = held.ladder!, up = upOf(l);
    goAlong(m, v3.dot(v3.sub(soles, point(l.from)), up), v3.dot(v, up), begun ? v3.dot(m.v, up) : null, dt);
    ({ p, q } = onLadder(l, m.s));
    grip = { rung: l.rung, s: m.s, rail: null };
  } else if (held.way === RAIL) {
    const up = quat.rotate(told, Z), points = held.rail!.points.map(point);
    const now = under(points, soles, up, hold!.s), pace = v3.dot(v, wayAt(points, now.s, up)) < 0 ? -v3.len(v) : v3.len(v);
    goAlong(m, now.s, pace, begun ? v3.dot(m.v, wayAt(points, now.s, up)) : null, dt);
    m.over = lerp(now.over, m.over, keeps);
    const at = railAt(points, m.s), along = wayAt(points, m.s, up);
    // They stay on the side they came from, and stand off it as from a ladder: it would go through them.
    m.side = (begun && anew ? null : awayFrom(begun ? v3.sub(m.p, at) : m.side, along, up)) ?? awayFrom(v3.neg(quat.rotate(told, X)), along, up) ?? v3.cross(up, along);
    p = v3.addScaled(v3.addScaled(at, up, -m.over), m.side, LADDER_AHEAD);
    q = upright(v3.neg(m.side), up);
    // Round a corner the body has the shorter way, or the longer one.
    const turns = points.length < 3 ? 0 : 10 * v3.dot(v3.sub(wayAt(points, m.s + 0.05, up), wayAt(points, m.s - 0.05, up)), m.side);
    v = v3.scale(along, pace * (1 - LADDER_AHEAD * turns));
    // Told from the end on their right: so the hands lie side by side on it and do not cross.
    const back = v3.dot(along, quat.rotate(q, Y)) < 0;
    grip = { rung: GRIP, s: back ? lengthOf(points) - m.s : m.s, rail: { at, along: back ? v3.neg(along) : along } };
  }
  if (held.way === WAY) p = m.at = v3.lerp(soles, v3.addScaled(m.at, v, dt), keeps);
  if (held.way === WAY && (held.station !== null || held.ladder !== null)) {
    // On the way the body turns to how it will sit or climb, or from there to where they look; the head goes on looking.
    const goal = held.station !== null ? seatOf(held.station).q : onLadder(held.ladder!, 0).q;
    const there = held.station !== null ? smoothstep(0, 1, into) : held.inward ? lerp(m.turnedTo, 1, smoothstep(0, 1, done)) : 1 - smoothstep(0, 1, done);
    const rest = quat.toRotVec(quat.mul(quat.conj(goal), told));
    // Who looks past what is straight behind that turns the other way from now on.
    if (v3.dist(rest, m.rest) > Math.PI) begun = true;
    m.rest = rest;
    q = quat.mul(goal, quat.fromRotVec(v3.scale(rest, 1 - there)));
  }
  if (afloat && mode !== 'float') {
    // The simulation goes on telling the soles.
    const up = quat.rotate(q, Z);
    p = v3.addScaled(p, up, LEG * (1 - (held.station !== null ? smoothstep(0, 1, into) : 0)));
  }

  if (begun && !anew) {
    // It takes over from where they were drawn, that is: the hips do. Their origin may be another one from now on.
    const { human } = m;
    let was = v3.addScaled(m.p, crossed || held.way === LADDER || held.way === RAIL ? m.v : person.velocity, dt);
    if (!human.fresh && human.hips !== hips) {
      const last = v3.new(human.last[HIPS]!, human.last[HIPS + 1]!, human.last[HIPS + 2]!);
      was = v3.add(was, quat.rotate(m.q, hips ? last : v3.sub(last, v3.new(0, 0, LEG - 0.03))));
    }
    m.offP = v3.sub(was, p);
    m.offR = quat.toRotVec(quat.mul(m.q, quat.conj(q)));
    m.since = 0;
    if (v3.len(m.offP) > JUMP) m.human.fresh = anew = true;
  } else m.since += dt;
  if (anew) m.since = Infinity;
  const k = left(m.since, GOES_OVER + TURNS_OVER * v3.len(m.offR));
  if (k > 0) {
    p = v3.addScaled(p, m.offP, k);
    q = quat.mul(quat.fromRotVec(v3.scale(m.offR, k)), q);
  }

  const i = m.input;
  if (anew) {
    i.moved = v3.zero();
    i.turned = i.dt = 0;
    m.human.fresh ||= !met;
  } else {
    const by = quat.mul(quat.conj(m.q), q), yaw = 2 * Math.atan2(by.w < 0 ? -by.z : by.z, Math.abs(by.w));
    let gone = frame.kind === 'orbit' ? v3.zero() : v3.sub(p, m.p);
    if (crossed) {
      // Going over to another frame is no movement: what counts is their way in it, and the step up or down that took them there.
      const step = v3.addScaled(gone, m.v, -dt), up = quat.rotate(q, Z);
      // (Others are told how they went in a step, and so the height of that step once more.)
      gone = v3.len(step) < STAIR ? v3.addScaled(v3.addScaled(step, v, dt), up, v3.dot(v3.sub(m.v, v), up) * dt) : v3.scale(v, dt);
    }
    const c = Math.cos(yaw), s = Math.sin(yaw), way = quat.rotateInv(q, gone);
    i.moved = v3.new(c * i.moved.x + s * i.moved.y + way.x, c * i.moved.y - s * i.moved.x + way.y, i.moved.z + way.z);
    i.turned += yaw;
    i.dt += dt;
  }
  m.t = now.t;
  m.frame = frame;
  m.p = p;
  m.q = q;
  // (Nobody is under way in free space, but the frame they are told in stays behind them.)
  m.v = frame.kind === 'orbit' ? person.velocity : v;
  m.way = held.way;
  m.item = held.item;
  m.afloat = afloat;
  m.place.p = v3.add(root.p, quat.rotate(root.q, p));
  m.place.q = quat.mul(root.q, q);

  i.mode = mode;
  i.suited = person.suit !== null;
  i.t = now.t;
  // (Hands that begin to pull or stop do so from one step to the next, and legs that trail would jump; so would the arms of others, who
  // are told how far they fell in a step and not how fast they fall.)
  i.v = held.way === NOTHING && (mode !== 'air' || person.own) ? quat.rotateInv(q, v) : v3.lerp(quat.rotateInv(q, v), i.v, keeps);
  i.g = felt;
  i.down = felt > 1e-6 ? v3.scale(quat.rotateInv(q, quat.rotate(told, person.felt)), -1 / felt) : v3.new(0, 0, -1);
  turnHead(m, anew, dt);
  // (Whoever looks through their own eyes has them where the simulation does: a chest that bent under them would only be in the way.)
  i.look.pitch = person.q !== null || (person.own && now.eyes) ? 0 : person.pitch;
  i.path = held.way === WAY ? { u: into } : null;
  i.seat = held.station !== null && (mode === 'station' || mode === 'path') ? seatNow(held.station, form!, carrier.channels ?? null) : null;
  i.hold = grip?.rail ? { ...grip, rail: { at: quat.rotateInv(q, v3.sub(grip.rail.at, p)), along: quat.rotateInv(q, grip.rail.along) } } : grip;
  i.floor = mode !== 'stand' ? null : frame.kind === 'body' && carrier.ground !== undefined ? floorUnder(m, carrier.ground) : FLAT;
  return true;
}

/** The rest of what they look at the eyes do. */
function turnHead(m: PersonMemory, atOnce: boolean, dt: number): void {
  const { look } = m.input;
  const to = quat.rotateInv(m.q, quat.rotate(m.told, X));
  let yaw = Math.hypot(to.x, to.y) < 0.2 ? look.yaw : Math.atan2(to.y, to.x);
  if (Math.abs(yaw) > BEHIND && yaw * look.yaw < 0) yaw = -yaw;
  yaw = clamp(yaw, -FURTHEST, FURTHEST);
  look.yaw = atOnce ? yaw : clamp(yaw, look.yaw - NECK * dt, look.yaw + NECK * dt);
}

/** Natural ground under each foot against the plane of the soles. */
function floorUnder(m: PersonMemory, ground: (dir: Vec3) => number | null): readonly [number, number] {
  const over = (x: Vec3): number | null => {
    const r = v3.len(x), g = ground(v3.scale(x, 1 / r));
    return g === null ? null : g - r;
  };
  const here = over(m.p);
  if (here === null || Math.abs(here) > NATURAL) return FLAT;
  const { probe } = m.human;
  for (const side of [0, 1] as const) m.floor[side] = over(v3.add(m.p, quat.rotate(m.q, v3.new(probe[2 * side], probe[2 * side + 1], 0)))) ?? here;
  return m.floor;
}

/** The limbs of this moment, sixteen pieces in the axes of `place`. */
export function pose(m: PersonMemory, out: Float32Array): void {
  const { input } = m;
  poseHuman(input, m.human, out);
  input.moved = v3.zero();
  input.turned = input.dt = 0;
}
