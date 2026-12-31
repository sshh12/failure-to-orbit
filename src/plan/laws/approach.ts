/**
 * THE LAST KILOMETRES TO ANOTHER CRAFT, made with the thrusters. Far out the craft coasts along the path that ends where it is to be, and
 * pushes only at what that path misses. Round the other craft lies a sphere nobody flies into but by the corridor before a port: the way
 * there leads round it. In the corridor everything is measured in the axes of the port, which may turn.
 */
import type { PartKey } from '@/core/contracts/ids';
import type { Capabilities, Leg, LegOutput, PlanState, PlanView, PlanWorld, SeenCraft, SeenPort } from '@/core/contracts/plan';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { makeOrbit, type Orbit, propagate, timeOfTrueAnomaly, trueAnomalyAt } from '@/sim/orbit';
import { bodyOf } from '../body';
import { spendKg, thrusterResource, turnRate } from './burn';

type Mover = Pick<PlanState, 'r' | 'v'>;
type Size = Capabilities['size'];

// ------------------------------------------------------------------------------------------------ where nobody flies

const LEAST_ROOM = 50;
/** The way round leads this much outside the sphere: the straight line between two points of it stays clear of it. */
const ROUND = 1.25;
/** So much of the turn round the sphere is made at once, of what can be seen from here, and at most, rad. */
const SEEN = 0.8;
const HOP = 60 * DEG;

/** Radius of the sphere round a craft that another keeps out of, from centre of mass to centre of mass, m. */
export const keepOut = (target: Pick<SeenCraft, 'radius'>, size: Size): number => Math.max(LEAST_ROOM, 3 * Math.max(target.radius, size.radius) + size.length);

/** Where it is safe to wait, m from the other craft. */
export const outside = (target: Pick<SeenCraft, 'radius'>, size: Size): number => ROUND * keepOut(target, size);

/** Least distance between the origin and the line from `a` to `b`. */
function clearance(a: Vec3, b: Vec3): number {
  const way = v3.sub(b, a);
  const long = v3.lenSq(way);
  const share = long > 0 ? clamp(-v3.dot(a, way) / long, 0, 1) : 0;
  return v3.len(v3.addScaled(a, way, share));
}

/** From `from` to `to`, both from the middle of a sphere of radius `clear`: the point to fly to now, and how far it is by way of it, m. */
export function wayRound(from: Vec3, to: Vec3, clear: number): { aim: Vec3; left: number } {
  if (clearance(from, to) >= Math.min(clear, v3.len(to))) return { aim: to, left: v3.dist(from, to) };
  const r = v3.len(from);
  const up = v3.scale(from, 1 / r);
  const angle = v3.angle(up, to);
  const across = v3.cross(up, to);
  const axis = v3.len(across) > 1e-6 * v3.len(to) ? v3.normalize(across) : v3.normalize(v3.anyOrthogonal(up));
  const sees = Math.acos(Math.min(1, clear / r)) + Math.acos(1 / ROUND);
  const hop = Math.min(HOP, SEEN * sees, angle);
  const high = ROUND * clear;
  const aim = v3.scale(quat.rotate(quat.fromAxisAngle(axis, hop), up), high);
  return { aim, left: v3.dist(from, aim) + (angle - hop) * high + Math.abs(v3.len(to) - high) };
}

// ------------------------------------------------------------------------------------------------ pushes

/** Speeds nearer to each other than this are one, m/s; what is missing is made up in about this long, s; less of a lever than this moves nothing. */
const SAME_SPEED = 0.004;
const ANSWER = 1;
const LEAST_LEVER = 0.1;

/** m/s^2 the thrusters are sure to give whichever way it is, with the craft kept from turning. */
export const weakest = (s: Pick<PlanState, 'kg'>, caps: Capabilities): number => (caps.space ? Math.min(...caps.space.held) / s.kg : 0);

/** What a ladder tells a leg of its craft: a prediction is made without it. */
export interface Thrusters {
  size: Size;
  /** m/s^2 whichever way it is; m/s it goes at most on a long way. */
  a: number;
  cruise: number;
  /** s it coasts on one path at most, from the orbit it is in. */
  longest: number;
  /** What they burn, and m/s of their exhaust. */
  resource: string | null;
  exhaust: number;
}

/** A long way is begun with this share of what the thrusters have left, within these bounds, m/s. */
const CRUISE_SHARE = 0.06;
const SLOWEST = 0.7;
const FASTEST = 5;
export function thrustersOf(s: PlanState, caps: Capabilities, w: PlanWorld): Thrusters {
  const resource = thrusterResource(caps, w);
  const exhaust = caps.space?.rcsExhaust ?? 0;
  const aboard = resource === null ? 0 : Math.min(0.9 * s.kg, s.resources[resource] ?? 0, caps.space!.rcsKg);
  const body = bodyOf(w, s.body);
  return { size: caps.size, a: weakest(s, caps), longest: body === null ? ENDLESS : longestCoast(makeOrbit(s.body, body.mu, s.r, s.v, 0)), cruise: clamp(CRUISE_SHARE * exhaust * Math.log(s.kg / (s.kg - aboard)), SLOWEST, FASTEST), resource, exhaust };
}

/** m/s a second that holding a place and an attitude costs. */
const KEEPING = 0.004;
/** What `after` is with `dv` m/s spent on the way and what keeping still for `time` s takes, and the need of the leg. */
export function having(after: PlanState, by: Thrusters, dv: number, time: number): { after: PlanState; need: Leg['need'] } {
  const kg = by.resource === null || !(by.exhaust > 0) ? {} : { [by.resource]: after.kg * (1 - Math.exp(-(dv + KEEPING * time) / by.exhaust)) };
  return { after: spendKg(after, kg, 1), need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg } };
}

/** What the corridor and the port take, s, and m/s with something left to come away again. */
const CORRIDOR = 600;
const PUSHES = 6.5;
/** kg that it takes from `away` m off to the port: with nothing more to come than the way in, no more than the two last legs ask for. */
export function kgToDock(s: Pick<PlanState, 'kg'>, by: Thrusters, away: number): number {
  const far = Math.max(0, away - GATE);
  const pace = Math.min(Math.max(by.cruise, far / by.longest), far / LAST);
  return by.exhaust > 0 ? s.kg * (1 - Math.exp(-(2 * pace + PUSHES + KEEPING * (CORRIDOR + (far > 0 ? far / pace : 0))) / by.exhaust)) : Infinity;
}

/** The levers that change the speed by `dv`. */
export function slide(s: PlanState, caps: Capabilities, dv: Vec3, out: LegOutput): void {
  const held = caps.space?.held ?? [0, 0, 0, 0, 0, 0];
  const to = quat.rotateInv(s.q, dv);
  const lever = (x: number, force: number): number => (Math.abs(x) < SAME_SPEED || !(force > 0) ? 0 : Math.sign(x) * clamp((Math.abs(x) * s.kg) / force / ANSWER, LEAST_LEVER, 1));
  out.channels['slideX'] = lever(to.x, held[to.x > 0 ? 0 : 1]);
  out.channels['slideY'] = lever(to.y, held[to.y > 0 ? 2 : 3]);
  out.channels['slideZ'] = lever(to.z, held[to.z > 0 ? 4 : 5]);
}

/** Share of the turning force that a stop is planned with, s to close the last of an angle and to come to a rate; nearer and slower than this the craft's own hold has it. */
const STOPPING = 0.3;
const CLOSING = 1.5;
const TO_RATE = 0.4;
const STILL = 0.3 * DEG;
const STILL_RATE = 0.04 * DEG;

/** The stick that brings the craft to stand as `want` while that turns at `spin`, rad/s; `error`: what is missing, rad. */
export function turnTo(s: PlanState, caps: Capabilities, want: Quat, spin: Vec3, out: LegOutput): number {
  const off = quat.toRotVec(quat.mul(quat.conj(s.q), want));
  const turned = quat.rotateInv(s.q, spin);
  const [fastest, still] = [turnRate(caps), v3.len(spin) < STILL_RATE];
  const one = (theta: number, rate: number, goes: number, a: number): number => {
    if (!(a > 0) || (still && Math.abs(theta) < STILL && Math.abs(rate) < STILL_RATE)) return 0;
    const brisk = Math.sign(theta) * Math.min(fastest, Math.sqrt(2 * STOPPING * a * Math.abs(theta)), Math.abs(theta) / CLOSING);
    return clamp((goes + brisk - rate) / (a * TO_RATE), -1, 1);
  };
  const turn: Vec3Tuple = caps.space?.turn ?? [0, 0, 0];
  out.channels['pitch'] = one(off.x, s.w.x, turned.x, turn[0]);
  out.channels['roll'] = one(off.y, s.w.y, turned.y, turn[1]);
  out.channels['yaw'] = -one(off.z, s.w.z, turned.z, turn[2]) || 0;
  out.aims = { axis: [0, 1, 0], dir: v3.toTuple(quat.rotate(want, v3.unitY())) };
  return v3.len(off);
}

/** Its thrusters on, and its sticks given in full: pressed again only when nothing has come of it, s. */
const AGAIN = 2;
export function thrustersOn(): (view: PlanView, out: LegOutput) => void {
  let asked = -Infinity;
  return ({ tick, state, value }, out) => {
    if (tick - asked < AGAIN * TICKS_PER_SECOND) return;
    const press = (action: string, x: number): void => {
      out.acts.push({ action, arg: { kind: 'number', value: x } });
      asked = tick;
    };
    if (state.configuration['rcs'] === false) press('rcs', 1);
    if (value('fine') === 1) press('fine', 0);
  };
}

export const atRest = (out: LegOutput): void => void Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });

// ------------------------------------------------------------------------------------------------ far out

/** What is left of the way is flown in this many s, faster than the thrusters can stop from never. */
const LAST = 150;
/** A path is judged by where it leads in no less than this, s. */
const LOOK = 10;
/** And in no more than two that go round a body together take for this much of a turn, rad: half a turn on, a push across their plane changes nothing of where it leads. */
const TURN = 2.4;
/** s, where nothing sets an end to it. */
const ENDLESS = 1e9;

function longestCoast(o: Orbit): number {
  const at = trueAnomalyAt(o, 0) + TURN;
  return timeOfTrueAnomaly(o, at > Math.PI ? at - 2 * Math.PI : at, 0) ?? ENDLESS;
}

/** m/s for a way of `left` m. */
export const paceOf = (left: number, cruise: number, a: number, last = LAST): number => Math.min(cruise, Math.sqrt(a * left), left / last);

/** A push of so much shows where any other leads, m/s: small enough that twice the push leads twice as far. */
const TRIED = 1;

/** The change of speed after which the craft coasts to `aim`, from the other as it will be `time` s from now, and how fast it then goes past it, m/s. `mu`: of the body both go round. */
function pathTo(own: Mover, target: Mover, mu: number, aim: Vec3, time: number): { dv: Vec3; past: number } {
  const theirs = propagate(makeOrbit('', mu, target.r, target.v, 0), time);
  const after = (dv: Vec3): Mover => propagate(makeOrbit('', mu, own.r, v3.add(own.v, dv), 0), time);
  const coasts = after(v3.zero()).r;
  const miss = v3.sub(v3.add(theirs.r, aim), coasts);
  const [x, y, z] = [v3.unitX(), v3.unitY(), v3.unitZ()].map((way) => v3.scale(v3.sub(after(v3.scale(way, TRIED)).r, coasts), 1 / TRIED)) as [Vec3, Vec3, Vec3];
  // (`miss` as so much of each of the three.)
  const [yz, zx, xy] = [v3.cross(y, z), v3.cross(z, x), v3.cross(x, y)];
  const all = v3.dot(x, yz);
  const dv = { x: v3.dot(miss, yz) / all, y: v3.dot(miss, zx) / all, z: v3.dot(miss, xy) / all };
  return { dv, past: v3.dist(after(dv).v, theirs.v) };
}

export const toPoint = (...at: Parameters<typeof pathTo>): Vec3 => pathTo(...at).dv;

/** s in which `away` m are flown on one path at that pace. */
export const pathTime = (target: Mover, mu: number, away: number, pace: number): number => Math.max(LOOK, Math.min(away / pace, longestCoast(makeOrbit('', mu, target.r, target.v, 0))));

/** Of that time so much is tried: what lies beside the orbit of the other comes to it by itself in a quarter of a turn, and what lies along it is gentler to reach the longer it takes. */
const SHARES = [1, 0.85, 0.7, 0.55, 0.4];
export function easiestTime(own: Mover, target: Mover, mu: number, aim: Vec3, most: number): number {
  const cost = (time: number): number => {
    const { dv, past } = pathTo(own, target, mu, aim, time);
    return v3.len(dv) + past + KEEPING * time;
  };
  const tried = SHARES.map((share) => ({ time: share * most, cost: cost(share * most) }));
  return tried.reduce((a, b) => (b.cost < a.cost ? b : a)).time;
}

/** The change of speed for a place near by: from `from` to `to`, both and `v` in axes that may turn with the place. */
const NEAR_GAIN = 0.15;
export function toPlace(from: Vec3, to: Vec3, v: Vec3, fastest: number, a: number): Vec3 {
  const way = v3.sub(to, from);
  const left = v3.len(way);
  const pace = Math.min(fastest, NEAR_GAIN * left, Math.sqrt(a * left));
  return v3.sub(left > 1e-6 ? v3.scale(way, pace / left) : v3.zero(), v);
}

// ------------------------------------------------------------------------------------------------ before a port

/** Two ports that are to come together, by name. */
export interface Pair {
  own: PartKey;
  port: PartKey;
}

/** How the craft is to stand to go on a port. */
export interface Berth {
  /** Its axes, and the way out of the port. */
  q: Quat;
  n: Vec3;
  /** Its centre of mass with the two faces touching, from that of the other craft. */
  base: Vec3;
}

/** `q`: how the craft stands now. Of the turns about the port's axis at which the two fit it is the nearest. */
export function berthOf(target: Pick<SeenCraft, 'q'>, port: SeenPort, own: SeenPort, q: Quat): Berth {
  const n = quat.rotate(target.q, v3.fromTuple(port.out));
  const keyed = port.up !== null && own.up !== null;
  const step = keyed ? 2 * Math.PI : Math.max(port.capture.rollStepDeg, own.capture.rollStepDeg) * DEG;
  const theirs = quat.rotate(target.q, v3.fromTuple(keyed ? port.up! : port.side));
  const facing = quat.mul(quat.fromTo(quat.rotate(q, v3.fromTuple(own.out)), v3.neg(n)), q);
  const mine = quat.rotate(facing, v3.fromTuple(keyed ? own.up! : own.side));
  const roll = Math.atan2(v3.dot(v3.cross(theirs, mine), n), v3.dot(theirs, mine));
  const want = quat.normalize(quat.mul(quat.fromAxisAngle(n, step > 0 ? Math.round(roll / step) * step - roll : 0), facing));
  return { q: want, n, base: v3.sub(quat.rotate(target.q, v3.fromTuple(port.at)), quat.rotate(want, v3.fromTuple(own.at))) };
}

/** Where the centre of mass is with the faces `gap` m apart, from that of the other craft. */
export const before = ({ base, n }: Berth, gap: number): Vec3 => v3.addScaled(base, n, gap);

/** m between the faces where a craft waits before it goes in: well outside the sphere. */
const GATE = 150;
export function gateOf(berth: Berth, clear: number): number {
  const along = v3.dot(berth.base, berth.n);
  const beside = v3.lenSq(berth.base) - along * along;
  return Math.max(GATE, Math.sqrt(Math.max(0, clear * clear - beside)) - along);
}

/** Of what the thrusters give whichever way, so much may go on being carried round with a port; and with moving in axes that turn, so much. */
const CARRIED = 0.5;
const MOVING = 0.9;

/** Whether a craft can be carried round `reach` m from the middle of one that turns at `rate`, rad/s, with thrusters that give `a`. */
export const keepsUp = (rate: number, reach: number, a: number): boolean => rate * rate * reach <= CARRIED * a;

/** m/s at most in axes that turn at `rate`, that far from their middle: a way straight in them is a bent one. */
export const paceIn = (rate: number, reach: number, a: number): number => (rate > 0 ? Math.max(0, MOVING * a - rate * rate * reach) / (2 * rate) : Infinity);

export interface Look {
  own: SeenPort;
  port: SeenPort;
  target: SeenCraft;
  berth: Berth;
  /** Where it is, from the centre of mass of the other. */
  at: Vec3;
  /** m between the faces along the way out of the port, and how far beside it, as if it stood right already. */
  gap: number;
  aside: Vec3;
  /** Its speed in the axes of the port, m/s, and how fast those turn, rad/s. */
  v: Vec3;
  spin: Vec3;
  /** rad between how it stands and how it is to stand. */
  tilt: number;
}

export const portNamed = (craft: SeenCraft | null, key: PartKey): SeenPort | null => craft?.ports.find((p) => p.key.part === key.part) ?? null;

/** Both ports as they are now. The turn it goes on at is chosen at the first look, and stays. Null: one of them is gone. */
export function watchPorts({ own, port }: Pair): (view: PlanView) => Look | null {
  let stands: Quat | null = null;
  return ({ state: s, craft }) => {
    const target = craft(port.craft);
    const mine = portNamed(craft(own.craft), own);
    const theirs = portNamed(target, port);
    if (target === null || mine === null || theirs === null || target.body !== s.body) return null;
    const berth = berthOf(target, theirs, mine, stands === null ? s.q : quat.mul(target.q, stands));
    stands ??= quat.mul(quat.conj(target.q), berth.q);
    const at = v3.sub(s.r, target.r);
    const spin = quat.rotate(target.q, target.w);
    const off = v3.sub(at, berth.base);
    const gap = v3.dot(off, berth.n);
    return {
      own: mine,
      port: theirs,
      target,
      berth,
      at,
      gap,
      aside: v3.addScaled(off, berth.n, -gap),
      v: v3.sub(v3.sub(s.v, target.v), v3.cross(spin, at)),
      spin,
      tilt: v3.len(quat.toRotVec(quat.mul(quat.conj(s.q), berth.q))),
    };
  };
}

/** The way into a port is this wide to each side, by the m still to go. */
export const halfWidth = (gap: number): number => clamp(gap / 30, 0.25, 1);

/** Sideways onto the line before the port, no faster than `fastest`, and along it with `closing` m/s. */
export function onLine(l: Look, closing: number, fastest: number, a: number): Vec3 {
  const beside = v3.len(l.aside);
  const pace = Math.min(fastest, NEAR_GAIN * beside, Math.sqrt(a * beside));
  const want = v3.addScaled(beside > 1e-6 ? v3.scale(l.aside, -pace / beside) : v3.zero(), l.berth.n, -closing);
  return v3.sub(want, l.v);
}
