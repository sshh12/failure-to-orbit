/**
 * A BURN: a push that turns one orbit into another. It is held along one direction, lit so that its middle falls on `tick`, and reckoned
 * as the engines make it (src/sim/nav/burn.ts, by which the map draws the plans of a pilot as well). What is left of it is the push that ends
 * on the orbit it is to end in. That is read from the state alone: whoever takes over in the middle, after a restart or a hand on the stick,
 * goes on with the same burn.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState, PlanWorld } from '@/core/contracts/plan';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { flyBurn, missingTo, planBurn as reckon, pushOnto, SEPARATION, type BurnStage, type PushState, type Surroundings } from '@/sim/nav/burn';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit';
import { afterBurn } from '../state';

/** What a burn is for: the word for the player, and the name its record stands under. */
export type Why = 'raise' | 'lower' | 'turn' | 'transfer' | 'meet' | 'correct' | 'capture' | 'deorbit' | 'match';

export interface BurnPlan {
  why: Why;
  /** The middle of the burn: when the whole push would come at once. */
  tick: number;
  /** Unit vector of the push at `tick`, its size, m/s, and the axis of the craft that is turned to it. */
  dir: Vec3Tuple;
  dv: number;
  axis: Vec3Tuple;
  /** Mass when it is done, kg, and how long it takes, s. */
  massEnd: number;
  seconds: number;
  /** Small pushes are made with the thrusters. */
  by: 'main' | 'rcs';
  /** kg by resource, of a burn by the thrusters. */
  kg: Record<string, number>;
  /** The orbit it ends in, reckoned back to `tick`: its state then, about a body of this pull. */
  onto: { mu: number; r: Vec3Tuple; v: Vec3Tuple };
}

/** Less than this is a matter for the thrusters, m/s. */
export const SMALL = 1;
/** Less than this is not worth lighting the engine for, m/s: it would be cut too late. */
export const TINY = 0.4;
/** Share of a tank that is rounding, not propellant. */
const DREGS = 1e-9;

type Stage = PlanState['stages'][number];
type Tanks = Pick<PlanState, 'kg' | 'stages'>;

const burns = (stage: Stage): boolean => stage.thrust > 0 && stage.left > DREGS * stage.propellant;

/** The stage that burns next, how many come after it and the mass it starts with: empty ones are thrown away first. Null: nothing is left to burn. */
export function burning(s: Tanks): { stage: Stage; after: number; kg: number } | null {
  let kg = s.kg;
  for (const [i, stage] of s.stages.entries()) {
    if (burns(stage)) return { stage, after: s.stages.length - 1 - i, kg };
    kg -= stage.left + stage.dry;
  }
  return null;
}

/** Seconds the engines need for `dv`, with what it takes to drop stages. Beyond the last drop the last engine is reckoned to go on; with none, the push comes at once. */
export function burnTime(s: Tanks, dv: number): number {
  let { kg } = s;
  let want = dv;
  let time = 0;
  let last: { kg: number; stage: Stage } | null = null;
  for (const stage of s.stages) {
    if (burns(stage)) {
      if (last) time += SEPARATION;
      const flow = stage.thrust / stage.exhaust;
      const burnt = kg * (1 - Math.exp(-want / stage.exhaust));
      if (burnt <= stage.left) return time + burnt / flow;
      time += stage.left / flow;
      want -= stage.exhaust * Math.log(kg / (kg - stage.left));
      last = { kg: kg - stage.left, stage };
    }
    kg -= stage.left + stage.dry;
  }
  return last ? time + (want * last.kg) / last.stage.thrust : 0;
}

/** The body axis the thrusters push along hardest, the nose if it is nearly as good, and N along it. */
export function bestThrust(caps: Capabilities): { axis: Vec3; force: number } {
  const rcs = caps.space?.rcs ?? [0, 0, 0, 0, 0, 0];
  const most = Math.max(...rcs);
  const i = rcs[2] >= 0.5 * most ? 2 : rcs.indexOf(most);
  const sign = i % 2 === 0 ? 1 : -1;
  const k = i >> 1;
  return { axis: { x: k === 0 ? sign : 0, y: k === 1 ? sign : 0, z: k === 2 ? sign : 0 }, force: rcs[i]! };
}

/** What the thrusters of this vehicle burn; null when it has none. */
export function thrusterResource(caps: Capabilities, w: PlanWorld): string | null {
  const defs = (w.system as BodySystem | null)?.defs;
  for (const part of defs?.vehicles[caps.vehicle]?.parts ?? []) {
    for (const m of defs!.parts[part.def]!.modules) if (m.type === 'rcs') return m.resource;
  }
  return null;
}

interface Means {
  /** Small pushes are made with the thrusters, and those of a craft that has no engine. */
  by: 'main' | 'rcs';
  /** What the thrusters burn for it, and how much, kg. */
  resource: string | null;
  kg: number;
  seconds: number;
}

/**
 * What a push of `dv` m/s is made with. One that the tanks do not hold is reckoned as if it came at once, from the engines if the craft
 * has any: the plan then goes on to its end and can say what is missing for all of it.
 */
function meansOf(s: PlanState, caps: Capabilities, w: PlanWorld): (dv: number) => Means {
  const { force } = bestThrust(caps);
  const exhaust = caps.space?.rcsExhaust ?? 0;
  const resource = force > 0 && exhaust > 0 ? thrusterResource(caps, w) : null;
  const aboard = resource === null ? 0 : (s.resources[resource] ?? 0);
  const engine = burning(s) !== null;
  return (dv) => {
    const kg = resource === null ? Infinity : s.kg * (1 - Math.exp(-dv / exhaust));
    const thrusters = resource !== null && (s.stages.length === 0 || ((!engine || dv < SMALL) && kg <= aboard));
    return thrusters ? { by: 'rcs', resource, kg, seconds: kg <= aboard ? (dv * s.kg) / force : 0 } : { by: 'main', resource: null, kg: 0, seconds: burnTime(s, dv) };
  };
}

/**
 * The smallest push this craft is sure to make, m/s: by thrusters any, by the engine a little more than it is lit for. (What is missing
 * when the burn begins is never quite what was asked for; one that then comes to nothing would be asked for again and again.)
 */
export const leastPush = (s: PlanState, caps: Capabilities, w: PlanWorld): number => (meansOf(s, caps, w)(TINY).by === 'rcs' ? 0 : 1.25 * TINY);

/** The stages that burn, as a burn is reckoned with them. */
function engines(s: Tanks): BurnStage[] {
  let { kg } = s;
  return s.stages.flatMap((x) => {
    const whole = kg;
    kg -= x.left + x.dry;
    return burns(x) ? [{ kg: whole, thrust: x.thrust, exhaust: x.exhaust, left: x.left, rise: x.spool, fade: x.fade }] : [];
  });
}

/** What makes a burn that `seconds` are reckoned for: the engines, or the thrusters as if they were one. */
const makers = (s: Tanks, b: Pick<BurnPlan, 'by' | 'dv' | 'seconds' | 'massEnd'>): BurnStage[] =>
  b.by === 'main' ? engines(s) : b.seconds > 0 ? [{ kg: s.kg, thrust: (b.dv * s.kg) / b.seconds, exhaust: b.dv / Math.log(s.kg / b.massEnd), left: s.kg / 2, rise: 0, fade: 0 }] : [];

const isLit = (s: Tanks): boolean => s.stages[0] !== undefined && s.stages[0].lit && burns(s.stages[0]);

/** The share of its thrust that the engine has: all of it, once it is lit; what is wrong with that is made good on the way. */
const upOf = (s: Tanks): number | null => (isLit(s) ? 1 : null);

/** A burn is over long before the craft comes to another body, and none is begun that goes into the air. */
const around = (mu: number): Surroundings => ({ mu: () => mu, clear: () => Infinity, about: (s) => s, met: () => null, looks: () => 1 });

/** The push `dv` at `ut`, where the craft will then be at `r` with `v`, as a burn. */
export function planBurn(s: PlanState, caps: Capabilities, w: PlanWorld, at: { why: Why; ut: number; mu: number; r: Vec3; v: Vec3; dv: Vec3 }): BurnPlan {
  const dv = v3.len(at.dv);
  const { by, resource, kg, seconds } = meansOf(s, caps, w)(dv);
  const dir = dv > 0 ? v3.scale(at.dv, 1 / dv) : v3.normalize(at.v);
  const tick = Math.round(at.ut * TICKS_PER_SECOND);
  const massEnd = by === 'rcs' ? s.kg - kg : afterBurn(s, dv).after.kg;
  const push = dv > 0 ? reckon(makers(s, { by, dv, seconds, massEnd }), dv, null, SEPARATION) : null;
  let end: Omit<PushState, 'bodyId'> = { r: at.r, v: v3.add(at.v, at.dv), ut: at.ut };
  if (push) {
    const ut = at.ut - push.middle;
    end = flyBurn(around(at.mu), { bodyId: '', ...propagate(makeOrbit('', at.mu, at.r, at.v, at.ut), ut), ut }, dir, push).at;
  }
  const then = propagate(makeOrbit('', at.mu, end.r, end.v, end.ut), tick / TICKS_PER_SECOND);
  return {
    why: at.why,
    tick,
    dir: v3.toTuple(dir),
    dv,
    axis: by === 'rcs' ? v3.toTuple(bestThrust(caps).axis) : [0, 1, 0],
    massEnd,
    seconds,
    by,
    kg: resource === null ? {} : { [resource]: kg },
    onto: { mu: at.mu, r: v3.toTuple(then.r), v: v3.toTuple(then.v) },
  };
}

/** Seconds before `tick` the engine is lit: the middle of the push then falls on `tick`. */
export const leadOf = (s: Tanks, b: BurnPlan): number => reckon(makers(s, b), b.dv, upOf(s), SEPARATION)?.middle ?? 0;

/** Whether a push could be begun in time for its middle to come at `ut`: the craft has to be turned to it first. */
export function inTime(s: PlanState, caps: Capabilities, w: PlanWorld): (ut: number, dv: Vec3) => boolean {
  const now = s.tick / TICKS_PER_SECOND;
  const { axis } = bestThrust(caps);
  const means = meansOf(s, caps, w);
  return (ut, dv) => {
    const size = v3.len(dv);
    const { by, seconds } = means(size);
    const lead = by === 'rcs' ? seconds / 2 : (reckon(engines(s), size, upOf(s), SEPARATION)?.middle ?? 0);
    const room = ut - lead - now;
    return room >= 0 && room >= turnTime(caps, v3.angle(quat.rotate(s.q, by === 'rcs' ? axis : v3.unitY()), dv));
  };
}

export { missingTo, SEPARATION };
export const ontoOrbit = (b: BurnPlan): Orbit => makeOrbit('', b.onto.mu, v3.fromTuple(b.onto.r), v3.fromTuple(b.onto.v), b.tick / TICKS_PER_SECOND);

/**
 * What is left of the burn for a craft where it is, m/s, held along one direction to the end. `guess`: the answer of a moment ago, which is
 * then only kept right. Without any thrust it is what is missing now.
 */
export function leftOf(s: PlanState, b: BurnPlan, onto: Orbit, guess: Vec3 | null): Vec3 {
  return pushOnto(around(b.onto.mu), { bodyId: '', r: s.r, v: s.v, ut: s.tick / TICKS_PER_SECOND }, onto, makers(s, b), { up: upOf(s), staging: SEPARATION, guess, ...(guess && { looks: 1 }) });
}

/**
 * The state after the burn, flown with the thrust there is: what a long burn loses, and where it ends, is in it. When the tanks do not
 * hold it the state is the one it was planned for, with the tanks empty.
 */
export function flown(s: PlanState, b: BurnPlan): { after: PlanState; seconds: number; dv: number } {
  const { mu } = b.onto;
  const now = s.tick / TICKS_PER_SECOND;
  const ut = Math.max(now, b.tick / TICKS_PER_SECOND - leadOf(s, b));
  const from: PushState = { bodyId: '', ...propagate(makeOrbit('', mu, s.r, s.v, now), ut), ut };
  const by = makers(s, b);
  const how = { up: upOf(s), staging: SEPARATION };
  const push = pushOnto(around(mu), from, ontoOrbit(b), by, { ...how, guess: v3.scale(v3.fromTuple(b.dir), b.dv) });
  const dv = v3.len(push);
  const burn = dv > 0 ? reckon(by, dv, how.up, how.staging) : null;
  const end = burn ? flyBurn(around(mu), from, v3.scale(push, 1 / dv), burn).at : { ...from, v: v3.add(from.v, push) };
  const state = b.by === 'rcs' ? spendKg(s, b.kg, b.dv > 0 ? Math.min(1, dv / b.dv) : 0) : afterBurn(s, dv).after;
  const after: PlanState = { ...state, tick: Math.round(end.ut * TICKS_PER_SECOND), r: end.r, v: end.v, q: quat.fromTo(v3.fromTuple(b.axis), v3.fromTuple(b.dir)), w: v3.zero(), alt: s.alt + v3.len(end.r) - v3.len(s.r) };
  return { after, seconds: end.ut - now, dv };
}

/** The tanks with `share` of the kilograms named gone; what it is joined to keeps its own. */
export function spendKg<T extends Pick<PlanState, 'kg' | 'resources' | 'apart'>>(s: T, kg: Record<string, number>, share: number): T {
  let gone = 0;
  const resources = { ...s.resources };
  for (const [name, n] of Object.entries(kg)) {
    const used = Math.min(resources[name] ?? 0, n * share);
    resources[name] = (resources[name] ?? 0) - used;
    gone += used;
  }
  return { ...s, kg: s.kg - gone, resources, ...(s.apart && { apart: spendKg(s.apart, kg, share) }) };
}

// ------------------------------------------------------------------------------------------------ turning

/** Fastest turn, rad/s; share of the turning force a stop is planned with; s to close the last of an angle and to come to a rate. */
const FASTEST = 8 * DEG;
const STOPPING = 0.3;
const CLOSING = 1.2;
const ANSWER = 0.4;
/** Nearer and slower than this nothing is touched, rad and rad/s. */
const STILL_ANGLE = 0.03 * DEG;
const STILL_RATE = 0.02 * DEG;

/** Thrusters pay for every turn with propellant, by how fast it is: no faster than they reach in so many seconds, or than this, rad/s. */
const REACHED = 4;
const SLOWEST = 0.5 * DEG;
export function turnRate(caps: Capabilities): number {
  const turn = caps.space?.turn;
  return turn ? Math.min(FASTEST, Math.max(SLOWEST, REACHED * Math.min(turn[0], turn[2]))) : FASTEST;
}

/** Seconds a craft of this turning force needs through `angle`, at rest before and after. */
export function turnTime(caps: Capabilities, angle: number): number {
  const turn = caps.space?.turn;
  const a = STOPPING * (turn ? Math.min(turn[0], turn[2]) : 0);
  if (angle < 1 * DEG) return 0;
  if (!(a > 0)) return Infinity;
  const fast = Math.min(turnRate(caps), Math.sqrt(a * angle));
  return angle / fast + fast / a + 5 * CLOSING;
}

export interface Stick {
  pitch: number;
  yaw: number;
  roll: number;
  /** rad between the axis and where it is to point. */
  error: number;
}

/** The stick that brings the body axis `axis` to point along `dir` and holds it there, without a roll. `turn`: what the craft turns with, rad/s^2 about x, y, z; `fastest`: rad/s. */
export function steer(q: Quat, w: Vec3, axis: Vec3, dir: Vec3, turn: Vec3Tuple, fastest: number): Stick {
  const to = quat.rotateInv(q, dir);
  const across = v3.cross(axis, to);
  const sin = v3.len(across);
  const error = Math.atan2(sin, v3.dot(axis, to));
  // (Straight behind there is no nearest way round: any will do.)
  const about = v3.scale(sin > 1e-9 ? v3.scale(across, 1 / sin) : v3.anyOrthogonal(axis), error);
  const one = (theta: number, rate: number, a: number): number => {
    const angle = Math.abs(theta);
    if (!(a > 0) || (angle < STILL_ANGLE && Math.abs(rate) < STILL_RATE)) return 0;
    const want = Math.sign(theta) * Math.min(fastest, Math.sqrt(2 * STOPPING * a * angle), angle / CLOSING);
    return Math.max(-1, Math.min(1, (want - rate) / (a * ANSWER)));
  };
  return { pitch: one(about.x, w.x, turn[0]), roll: one(about.y, w.y, turn[1]), yaw: -one(about.z, w.z, turn[2]), error };
}
