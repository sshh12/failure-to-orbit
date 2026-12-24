/**
 * The way to another orbit: found from anywhere, not much dearer than it must be, and flown by the engines of the ships there are,
 * whatever happens on the way.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, Leg, LegOutput, PlanState, PlanWorld } from '@/core/contracts/plan';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { conicPosition, conicVelocity, type ConicElements } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { apsidesOf, bodyOf, floorOf, lowOf } from '@/plan/body';
import { inTime, missingTo, ontoOrbit, type BurnPlan } from '@/plan/laws/burn';
import { apsesOf, idealTo, toShip, trailing, type Shape } from '@/plan/laws/meet';
import { LADDERS, nextLeg } from '@/plan/ladder';
import { LEGS } from '@/plan/legs';
import { plan } from '@/plan/plan';
import { capabilitiesOf, dvLeft, planStateOf } from '@/plan/state';
import { createBodySystem, type BodySystem } from '@/sim/bodies';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit';
import { assembleVessel, computeMassProps, fireNextStage, setRcsEnabled, setSasEnabled, stepVessel, type Vessel } from '@/sim/vessel';
import { applyStageInstant } from '@/sim/vessel/staging';
import { controls, loadLibrary, makeEnv, type FakeEnv } from '../sim-vessel/helpers';

let defs: DefLibrary;
let system: BodySystem;
let world: PlanWorld;
beforeAll(async () => {
  defs = await loadLibrary();
  system = createBodySystem(defs);
  world = fakePlanWorld({ system });
});

/** The same numbers in every run. */
function dice(seed: number): (from: number, to: number) => number {
  let x = seed;
  return (from, to) => from + ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * (to - from);
}
type Dice = ReturnType<typeof dice>;

const anyNormal = (d: Dice): Vec3 => v3.normalize({ x: d(-1, 1), y: d(-1, 1), z: d(-1, 1) });
/** `n` turned by `angle` about a line anywhere in its plane. */
const leaned = (n: Vec3, angle: number, d: Dice): Vec3 => quat.rotate(quat.fromAxisAngle(quat.rotate(quat.fromAxisAngle(n, d(0, 6.28)), v3.normalize(v3.anyOrthogonal(n))), angle), n);

function orbitOf(body: string, rp: number, ra: number, W: Vec3, d: Dice): Orbit {
  const P = quat.rotate(quat.fromAxisAngle(W, d(0, 6.28)), v3.normalize(v3.anyOrthogonal(W)));
  const e = (ra - rp) / (ra + rp);
  const c = { mu: system.body(body).mu, p: rp * (1 + e), e, P, Q: v3.cross(W, P), W } as ConicElements;
  const nu = d(-Math.PI, Math.PI);
  return makeOrbit(body, c.mu, conicPosition(c, nu), conicVelocity(c, nu), 0);
}

interface Ship {
  vessel: Vessel;
  env: FakeEnv;
  caps: Capabilities;
}
/** A vehicle in space with so many of its stages fired, far from any air. */
function ship(id: string, fired: number, body = 'earth'): Ship {
  const vessel = assembleVessel(defs, id, { stagesAlreadyFired: 0 });
  for (let k = 0; k < fired; k++) applyStageInstant(vessel, k);
  vessel.hold = null;
  vessel.surface = 'none';
  computeMassProps(vessel);
  const { mu, radius } = system.body(body);
  const env = makeEnv({ mu, radius });
  env.bodyId = body;
  return { vessel, env, caps: capabilitiesOf(defs, vessel) };
}
function put({ vessel, env }: Ship, o: Orbit, ut: number): void {
  const s = propagate(o, ut);
  const com = quat.rotate(vessel.q, vessel.mp.com);
  vessel.r = v3.sub(s.r, com);
  vessel.v = v3.sub(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, vessel.mp.com)));
  env.ut = ut;
}
const stateOf = ({ vessel, env }: Ship): PlanState => planStateOf(vessel, env, Math.round(env.ut * TICKS_PER_SECOND));

/** Every vehicle at every stage with which it can go somewhere from orbit. */
const movers = (least: number): [string, number][] =>
  Object.values(defs.vehicles).flatMap((v) =>
    v.stages.flatMap((_, k): [string, number][] => {
      if (k < 1) return [];
      const x = ship(v.id, k + 1);
      put(x, orbitOf('earth', 6.8e6, 6.8e6, v3.unitZ(), dice(1)), 0);
      const s = stateOf(x);
      const engine = s.stages[0];
      return x.caps.space && engine && engine.left > 0 && engine.thrust / s.kg > 1 && s.kg < 400e3 && dvLeft(s) > least ? [[v.id, k + 1]] : [];
    }),
  );


/** What the legs ask for, done to the ship as a station does it: 30 times a second, a jump along the orbit when one is asked for. */
interface Flight {
  ship: Ship;
  /** Speed still missing at the end of each burn, m/s. */
  missed: number[];
  legs: string[];
  /** Why it did not get there. */
  why: string | null;
}
const TICK = 4;
const blank = (): LegOutput => ({ channels: {}, setPoints: [], acts: [], time: null });

function act(x: Ship, out: LegOutput): void {
  const { vessel, env } = x;
  for (const { action } of out.acts) {
    if (action === 'rcs') setRcsEnabled(vessel, !vessel.rcsEnabled);
    if (action === 'stage') fireNextStage(vessel, env);
  }
  const c = (name: string): number => out.channels[name] ?? 0;
  const stick = controls({ throttle: c('throttle'), pitch: c('pitch'), yaw: c('yaw'), roll: c('roll'), translate: { x: c('slideX'), y: c('slideY'), z: c('slideZ') } });
  for (let i = 0; i < TICK; i++) {
    stepVessel(vessel, env, stick, 1 / TICKS_PER_SECOND);
    env.advance(1 / TICKS_PER_SECOND);
  }
}

/** Flies one leg to its end, or for `most` seconds; false when it was broken off. `last`: what it asked for then. */
function flyLeg(x: Ship, l: Leg, most = Infinity): { done: boolean; last: LegOutput } {
  const law = LEGS.get(l.kind)!.fly(l);
  const { vessel, env } = x;
  let stages = vessel.parts.length;
  let last = blank();
  for (let t = 0; t < most && t < 5000; t += TICK / TICKS_PER_SECOND) {
    if (vessel.parts.length !== stages) {
      stages = vessel.parts.length;
      x.caps = capabilitiesOf(defs, vessel);
    }
    const state = stateOf(x);
    last = blank();
    if (law.step({ tick: state.tick, state, caps: x.caps, drivers: [], value: () => 0 }, last) === 'done') return { done: true, last };
    if (last.time?.kind === 'jump') put(x, makeOrbit(env.bodyId, env.mu, state.r, state.v, env.ut), last.time.tick / TICKS_PER_SECOND);
    else act(x, last);
  }
  return { done: false, last };
}

const missing = (x: Ship, l: Leg): number => {
  const s = stateOf(x);
  return v3.len(missingTo(ontoOrbit(l.params as unknown as BurnPlan), s.r, s.v, x.env.ut));
};

function flyTo(x: Ship, goal: Goal, w: PlanWorld, upset?: (l: Leg, burns: number, flight: Flight) => boolean): Flight {
  const flight: Flight = { ship: x, missed: [], legs: [], why: null };
  let burns = 0;
  for (let i = 0; i < 24; i++) {
    const s = stateOf(x);
    const a = plan(s, x.caps, w, goal, s.tick);
    if (!a.ok) return { ...flight, why: a.reason };
    const l = a.plan.legs[0];
    if (!l) return flight;
    flight.legs.push(l.kind === 'burn' ? `${String(l.params['why'])} ${Number(l.params['dv']).toFixed(0)}` : l.kind);
    if (l.kind === 'burn' && upset?.(l, burns++, flight)) continue;
    if (!flyLeg(x, l).done) return { ...flight, why: `${l.kind} did not end` };
    if (l.kind === 'burn') flight.missed.push(missing(x, l));
  }
  return { ...flight, why: 'it goes in circles' };
}


const percentile = (values: number[], q: number): number => [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1]!;

/** Goals a player might set from an orbit: near it, some oval, some tilted. */
function anyGoal(body: string, own: Orbit, d: Dice): { goal: Goal; to: Shape } {
  const { def, radius } = bodyOf(world, body)!;
  const pole = quat.rotate(system.orientation(body, 0), v3.unitZ());
  const normal = v3.normalize(v3.cross(own.r0, own.v0));
  const pe = lowOf(def) + d(0, 400e3);
  const ap = pe + (d(0, 1) < 0.6 ? 0 : d(0, 500e3));
  const at = { rp: radius + pe, ra: radius + ap };
  if (d(0, 1) < 0.25) return { goal: { kind: 'orbit', body, pe, ap, plane: 'any' }, to: { ...at, normal } };
  const incl = Math.min(Math.PI, Math.max(0, v3.angle(normal, pole) + d(-2, 2) * DEG));
  const lean = v3.normalize(v3.reject(normal, pole));
  return { goal: { kind: 'orbit', body, pe, ap, plane: { incl } }, to: { ...at, normal: v3.addScaled(v3.scale(pole, Math.cos(incl)), lean, Math.sin(incl)) } };
}

const isThere = (s: PlanState, body: string, to: Shape): void => {
  const { radius } = system.body(body);
  const { pe, ap } = apsidesOf(s, system.body(body));
  for (const [h, want] of [[pe, to.rp - radius], [ap, to.ra - radius]] as const) expect(Math.abs(h - want)).toBeLessThanOrEqual(Math.max(2e3, 0.01 * want));
  expect(v3.angle(v3.cross(s.r, s.v), to.normal)).toBeLessThan(0.11 * DEG);
};

describe('from one orbit to another', () => {
  it('finds a way from any of 200 orbits, and it costs little more than it must', () => {
    const d = dice(3);
    const over: number[] = [];
    for (let i = 0; i < 200; i++) {
      const body = ['earth', 'moon', 'mars'][i % 3]!;
      const { def, radius } = bodyOf(world, body)!;
      const x = ship('meridian-egret', 5, body);
      const rp = radius + floorOf(def) + d(10e3, 500e3);
      const own = orbitOf(body, rp, rp + d(0, 700e3), anyNormal(d), d);
      put(x, own, 0);
      const { goal, to } = anyGoal(body, own, d);
      const a = plan(stateOf(x), x.caps, world, goal, 0);
      expect(a.ok, a.ok ? '' : `${i}: ${a.reason} ${JSON.stringify(goal)}`).toBe(true);
      if (!a.ok) continue;
      isThere(a.plan.legs.length > 0 ? a.plan.legs.reduce((s, l) => LEGS.get(l.kind)!.predict(s, l, world).after, stateOf(x)) : stateOf(x), body, to);
      over.push(a.plan.legs.reduce((sum, l) => sum + l.need.dv.mean, 0) - idealTo(own, to));
    }
    console.log('orbits, m/s over ideal, p50 p95 max', [0.5, 0.95, 1].map((q) => percentile(over, q).toFixed(0)).join(' '));
    expect(percentile(over, 0.95)).toBeLessThan(150);
  }, 300_000);

  it('finds a way to a craft in any of 200 orbits, and is beside it when it says', () => {
    const d = dice(5);
    const over: number[] = [];
    const { radius, def } = bodyOf(world, 'earth')!;
    const x = ship('meridian-egret', 5);
    for (let i = 0; i < 200; i++) {
      const W = anyNormal(d);
      const rp = radius + d(200e3, 500e3);
      const own = orbitOf('earth', rp, rp + d(0, 200e3), W, d);
      const rt = radius + d(300e3, 600e3);
      const target = orbitOf('earth', rt, rt + d(0, 60e3), leaned(W, d(0, 1.5) * DEG, d), d);
      put(x, own, 0);
      const bounds = { from: 0, floor: radius + floorOf(def), ceiling: radius + 3e6, slack: 1e3, patience: 0.5, can: inTime(stateOf(x), x.caps) };
      let path = own;
      let spent = 0;
      let end = 0;
      let latest: number | undefined;
      // (Asked again after each push, as a craft under way asks: it must never find itself without a way.)
      for (let k = 0; k < 8; k++) {
        const way = toShip(path, target, { ...bounds, from: end }, latest);
        expect(way, `${i}, push ${k}`).not.toBeNull();
        const { ut, dv } = way!.first;
        const s = propagate(path, ut);
        path = makeOrbit('earth', path.mu, s.r, v3.add(s.v, dv), ut);
        spent += v3.len(dv);
        end = ut + 1;
        latest = way!.end;
        const goal = propagate(target, way!.end);
        if (v3.dist(propagate(path, way!.end).r, goal.r) < 2e3) {
          spent += v3.dist(propagate(path, way!.end).v, goal.v);
          end = -1;
          break;
        }
      }
      expect(end, `${i} is not beside it`).toBe(-1);
      const { rp: tp, ra: ta } = apsesOf(target);
      over.push(spent - idealTo(own, { rp: tp, ra: ta, normal: v3.normalize(v3.cross(target.r0, target.v0)) }));
    }
    console.log('to a craft, m/s over ideal, p50 p95 max', [0.5, 0.95, 1].map((q) => percentile(over, q).toFixed(0)).join(' '));
    expect(percentile(over, 0.95)).toBeLessThan(150);
  }, 300_000);
});

describe('from the ground', () => {
  it('waits until the ground has turned under the wanted plane', () => {
    const d = dice(17);
    const { radius, spin } = system.body('earth');
    const pole = v3.normalize(spin);
    const x = ship('meridian-lunar', 5);
    put(x, orbitOf('earth', 6.8e6, 6.8e6, v3.unitZ(), d), 0);
    let waited = 0;
    for (let i = 0; i < 40; i++) {
      const lat = d(0, 50) * DEG;
      const side = v3.normalize(v3.anyOrthogonal(pole));
      const up = quat.rotate(quat.fromAxisAngle(pole, d(0, 6.28)), v3.addScaled(v3.scale(side, Math.cos(lat)), pole, Math.sin(lat)));
      const s: PlanState = { ...stateOf(x), r: v3.scale(up, radius), v: v3.cross(spin, v3.scale(up, radius)), alt: 0, landed: true, frame: { kind: 'body', body: 'earth' } };
      const [incl, node] = [lat + d(5, 30) * DEG, d(0, 6.28)];
      const goal: Goal = { kind: 'orbit', body: 'earth', pe: 250e3, ap: 250e3, plane: { incl, node } };
      const next = nextLeg(LADDERS)(s, x.caps, world, goal, 0);
      if (next === 'done' || next === null || 'no' in next) throw new Error(JSON.stringify(next));
      if (next.kind !== 'wait-for') continue;
      waited++;
      const wait = next.clock.until! / TICKS_PER_SECOND;
      expect(wait).toBeLessThan((2 * Math.PI) / v3.len(spin));
      // Half of the climb later the place it stands on is in a plane of that tilt with that node.
      const then = quat.rotate(quat.fromAxisAngle(pole, v3.len(spin) * (wait + 240)), up);
      const flat = v3.normalize(v3.reject(v3.unitX(), pole));
      const rising = v3.addScaled(v3.scale(flat, Math.cos(node)), v3.cross(pole, flat), Math.sin(node));
      const normal = v3.addScaled(v3.scale(pole, Math.cos(incl)), v3.cross(rising, pole), Math.sin(incl));
      expect(Math.abs(v3.dot(then, normal))).toBeLessThan(Math.sin(1 * DEG));
      expect(v3.angle(normal, pole)).toBeCloseTo(incl, 6);
    }
    expect(waited).toBeGreaterThan(20);
  });
});

describe('the engines there are', () => {
  it('take every ship to the orbit it was sent to, for what the plan said', () => {
    const d = dice(7);
    const { radius } = system.body('earth');
    for (const [id, fired] of movers(1000)) {
      const x = ship(id, fired);
      const rp = radius + d(250e3, 600e3);
      const own = orbitOf('earth', rp, rp + d(0, 400e3), anyNormal(d), d);
      put(x, own, 0);
      const { goal, to } = anyGoal('earth', own, d);
      const before = stateOf(x);
      const a = plan(before, x.caps, world, goal, 0);
      const flight = flyTo(x, goal, world);
      const s = stateOf(x);
      expect(flight.why, `${id} ${fired}: ${flight.legs.join(', ')}`).toBeNull();
      isThere(s, 'earth', to);
      const planned = a.ok ? a.plan.legs.reduce((sum, l) => sum + l.need.dv.mean, 0) : NaN;
      expect(Math.abs(dvLeft(before) - dvLeft(s) - planned), `${id} ${fired}`).toBeLessThan(15 + 0.1 * planned);
    }
  }, 300_000);

  it('catch a ship that would fly past, or into the ground, and bring it to its orbit', () => {
    const d = dice(13);
    for (const body of ['moon', 'mars', 'earth']) {
      const { def, radius, mu } = bodyOf(world, body)!;
      const reach = system.body(body).soiRadius ?? 60 * radius;
      for (const low of [floorOf(def) + 60e3, floorOf(def) - 15e3]) {
        const x = ship('meridian-lunar', 5, body);
        const rp = radius + low;
        const e = 1 + (rp * d(300, 900) ** 2) / mu;
        const W = anyNormal(d);
        const P = v3.normalize(v3.anyOrthogonal(W));
        const c = { mu, p: rp * (1 + e), e, P, Q: v3.cross(W, P), W } as ConicElements;
        // (Well on its way in, a fifth of the way out to where the body lets go.)
        const nu = -Math.acos(Math.max(-1, (c.p / Math.min(0.2 * reach, 30 * radius) - 1) / e));
        put(x, makeOrbit(body, mu, conicPosition(c, nu), conicVelocity(c, nu), 0), 0);
        const h = lowOf(def) + 50e3;
        const flight = flyTo(x, { kind: 'orbit', body, pe: h, ap: h, plane: 'any' }, world);
        const what = `${body}, low point ${(low / 1e3).toFixed(0)} km: ${flight.legs.join(', ')}`;
        expect(flight.why, what).toBeNull();
        const s = stateOf(x);
        isThere(s, body, { rp: radius + h, ra: radius + h, normal: v3.normalize(v3.cross(s.r, s.v)) });
      }
    }
  }, 300_000);

  it('end a burn within 0.5 m/s though the computer was lost in the middle of it', () => {
    const d = dice(11);
    const { radius } = system.body('earth');
    const ended: number[] = [];
    for (const [id, fired] of movers(1000)) {
      for (let k = 0; k < 8; k++) {
        const x = ship(id, fired);
        const rp = radius + d(250e3, 600e3);
        put(x, orbitOf('earth', rp, rp + d(0, 300e3), anyNormal(d), d), 0);
        const pe = d(200e3, 700e3);
        const [at, lost, anew] = [d(0, 1), d(1, 3), k % 2 === 1];
        let end = NaN;
        const flight = flyTo(x, { kind: 'orbit', body: 'earth', pe, ap: pe, plane: 'any' }, world, (l, burns, f) => {
          if (burns !== 0) return false;
          const b = l.params as unknown as BurnPlan;
          const begin = b.tick / TICKS_PER_SECOND - b.seconds / 2 - x.env.ut;
          const { done, last } = flyLeg(x, l, Math.max(0.1, begin + at * b.seconds));
          // Nobody steers and the engine burns on as it was left.
          if (!done) for (let t = 0; t < lost; t += TICK / TICKS_PER_SECOND) act(x, { ...last, acts: [] });
          if (anew && !done) return true;
          if (!done) flyLeg(x, l);
          end = missing(x, l);
          f.missed.push(end);
          return true;
        });
        const what = `${id} ${fired}, lost at ${at.toFixed(2)} for ${lost.toFixed(1)} s, ${anew ? 'planned anew' : 'same burn'}: ${flight.legs.join(', ')}`;
        expect(flight.why, what).toBeNull();
        const first = anew ? flight.missed[0]! : end;
        expect(first, what).toBeLessThan(0.5);
        ended.push(first);
        const { pe: low, ap: high } = apsidesOf(stateOf(x), system.body('earth'));
        for (const h of [low, high]) expect(Math.abs(h - pe), what).toBeLessThanOrEqual(Math.max(2e3, 0.01 * pe));
      }
    }
    console.log('killed in mid-burn, m/s missing at the end, p50 p95 max', [0.5, 0.95, 1].map((q) => percentile(ended, q).toFixed(2)).join(' '));
  }, 600_000);
});
