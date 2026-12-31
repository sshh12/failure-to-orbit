/**
 * A BURN: a push that turns one orbit into another. It is planned as if it came all at once at `tick`, lit so that half of it is done
 * then, and steered by what is missing to the orbit it is to end in. That is read from the state alone: whoever takes over in the
 * middle, after a restart or a hand on the stick, goes on with the same burn.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState, PlanWorld } from '@/core/contracts/plan';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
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
  /** The orbit it ends in: its state at `tick`, about a body of this pull. */
  onto: { mu: number; r: Vec3Tuple; v: Vec3Tuple };
}

/** Less than this is a matter for the thrusters, m/s. */
export const SMALL = 1;
/** Less than this is not worth lighting the engine for, m/s: it would be cut too late. */
export const TINY = 0.4;
/** After a stage is dropped the next engine waits until the empty one is out of its way, s. */
export const SEPARATION = 8;
/** Longest step the burn is reckoned in, s, and how many of them at most. */
const STEP = 2;
const STEPS = 400;
/** What is left of a burn that is done, m/s. */
const NOTHING = 0.01;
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

/** The push `dv` at `ut`, where the craft will then be at `r` with `v`, as a burn. */
export function planBurn(s: PlanState, caps: Capabilities, w: PlanWorld, at: { why: Why; ut: number; mu: number; r: Vec3; v: Vec3; dv: Vec3 }): BurnPlan {
  const dv = v3.len(at.dv);
  const { by, resource, kg, seconds } = meansOf(s, caps, w)(dv);
  return {
    why: at.why,
    tick: Math.round(at.ut * TICKS_PER_SECOND),
    dir: v3.toTuple(dv > 0 ? v3.scale(at.dv, 1 / dv) : v3.normalize(at.v)),
    dv,
    axis: by === 'rcs' ? v3.toTuple(bestThrust(caps).axis) : [0, 1, 0],
    massEnd: by === 'rcs' ? s.kg - kg : afterBurn(s, dv).after.kg,
    seconds,
    by,
    kg: resource === null ? {} : { [resource]: kg },
    onto: { mu: at.mu, r: v3.toTuple(at.r), v: v3.toTuple(v3.add(at.v, at.dv)) },
  };
}

/** Seconds before `tick` the engine is lit: half of the push is then done at `tick`. */
export const leadOf = (s: Tanks, b: BurnPlan): number => (b.by === 'rcs' ? b.seconds / 2 : Math.min(b.seconds, burnTime(s, b.dv / 2)));

/** Whether a push could be begun in time for its middle to come at `ut`: the craft has to be turned to it first. */
export function inTime(s: PlanState, caps: Capabilities, w: PlanWorld): (ut: number, dv: Vec3) => boolean {
  const now = s.tick / TICKS_PER_SECOND;
  const { axis } = bestThrust(caps);
  const means = meansOf(s, caps, w);
  return (ut, dv) => {
    const size = v3.len(dv);
    const { by, seconds } = means(size);
    const lead = by === 'rcs' ? seconds / 2 : burnTime(s, size / 2);
    const room = ut - lead - now;
    return room >= 0 && room >= turnTime(caps, v3.angle(quat.rotate(s.q, by === 'rcs' ? axis : v3.unitY()), dv));
  };
}

export const ontoOrbit = (b: BurnPlan): Orbit => makeOrbit('', b.onto.mu, v3.fromTuple(b.onto.r), v3.fromTuple(b.onto.v), b.tick / TICKS_PER_SECOND);

/**
 * What `v` lacks at `r` to go on along `onto`. Compared where the craft is, not where it should be by now: one that burnt late is some way
 * behind, and the speed of the place it should be at would lead it onto another orbit.
 */
export function missingTo(onto: Orbit, r: Vec3, v: Vec3, ut: number): Vec3 {
  let at = propagate(onto, ut);
  let t = ut;
  for (let i = 0; i < 4; i++) {
    const angle = Math.atan2(v3.dot(v3.cross(at.r, r), onto.conic.W), v3.dot(at.r, r));
    const rate = v3.len(v3.cross(at.r, at.v)) / v3.lenSq(at.r);
    if (Math.abs(angle) < 1e-9 || !(rate > 0)) break;
    t += angle / rate;
    at = propagate(onto, t);
  }
  return v3.sub(at.v, v);
}

/**
 * The state after the burn, flown with the thrust there is: what a long burn loses, and where it ends, is in it. When the tanks do not
 * hold it the state is the one it was planned for, with the tanks empty.
 */
export function flown(s: PlanState, b: BurnPlan): { after: PlanState; seconds: number; dv: number } {
  const onto = ontoOrbit(b);
  const { mu } = b.onto;
  const now = s.tick / TICKS_PER_SECOND;
  const start = Math.max(now, b.tick / TICKS_PER_SECOND - leadOf(s, b));
  const own = propagate(makeOrbit('', mu, s.r, s.v, now), start);
  let { r, v } = own;
  let t = start;
  let dv = 0;
  let state = s;
  const longest = Math.max(STEP, b.seconds / STEPS);
  const rcs = b.by === 'rcs';
  const thrusters = rcs && b.seconds > 0 ? { force: (b.dv * s.kg) / b.seconds, exhaust: b.dv / Math.log(s.kg / b.massEnd) } : null;
  const drift = (seconds: number): void => {
    t += seconds;
    ({ r, v } = propagate(makeOrbit('', mu, r, v, 0), seconds));
  };
  let stage: number | null = null;
  for (let i = 0; i < 4 * STEPS; i++) {
    const missing = missingTo(onto, r, v, t);
    const want = v3.len(missing);
    if (want < NOTHING) break;
    const engine = rcs ? null : burning(state);
    if (engine && stage !== null && engine.after !== stage) {
      stage = null;
      drift(SEPARATION);
      continue;
    }
    stage = engine?.after ?? null;
    const force = thrusters?.force ?? engine?.stage.thrust ?? 0;
    const exhaust = thrusters?.exhaust ?? engine?.stage.exhaust ?? 0;
    if (!(force > 0)) {
      v = v3.add(v, missing);
      dv += want;
      if (rcs) state = spendKg(state, b.kg, 1);
      break;
    }
    const m = engine?.kg ?? state.kg;
    const flow = force / exhaust;
    const left = engine?.stage.left ?? Infinity;
    const dt = Math.min(longest, (m * (1 - Math.exp(-want / exhaust))) / flow, left / flow);
    const dir = v3.scale(missing, 1 / want);
    ({ r, v } = push(mu, r, v, dir, force, m, flow, dt));
    t += dt;
    const gained = exhaust * Math.log(m / (m - flow * dt));
    dv += gained;
    if (rcs) state = spendKg(state, b.kg, (flow * dt) / (s.kg - b.massEnd));
    else state = afterBurn(state, gained).after;
  }
  const after: PlanState = { ...state, tick: Math.round(t * TICKS_PER_SECOND), r, v, q: quat.fromTo(v3.fromTuple(b.axis), v3.fromTuple(b.dir)), w: v3.zero(), alt: s.alt + v3.len(r) - v3.len(s.r) };
  return { after, seconds: t - now, dv };
}

/** One step under pull and thrust (Runge and Kutta, fourth order). */
function push(mu: number, r: Vec3, v: Vec3, dir: Vec3, force: number, m: number, flow: number, dt: number): { r: Vec3; v: Vec3 } {
  const pull = (p: Vec3, t: number): Vec3 => v3.addScaled(v3.scale(p, -mu / v3.len(p) ** 3), dir, force / (m - flow * t));
  const a1 = pull(r, 0);
  const v2 = v3.addScaled(v, a1, dt / 2);
  const a2 = pull(v3.addScaled(r, v, dt / 2), dt / 2);
  const v3_ = v3.addScaled(v, a2, dt / 2);
  const a3 = pull(v3.addScaled(r, v2, dt / 2), dt / 2);
  const v4 = v3.addScaled(v, a3, dt);
  const a4 = pull(v3.addScaled(r, v3_, dt), dt);
  const sum = (a: Vec3, b: Vec3, c: Vec3, d: Vec3): Vec3 => ({ x: a.x + 2 * (b.x + c.x) + d.x, y: a.y + 2 * (b.y + c.y) + d.y, z: a.z + 2 * (b.z + c.z) + d.z });
  return { r: v3.addScaled(r, sum(v, v2, v3_, v4), dt / 6), v: v3.addScaled(v, sum(a1, a2, a3, a4), dt / 6) };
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
