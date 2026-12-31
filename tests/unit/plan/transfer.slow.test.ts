/**
 * The way from one body to another: found from any orbit, left when the way is short, and kept on the low point it was aimed at although
 * no burn ends quite as it should.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, Leg, LegOutput, PlanState, PlanWorld } from '@/core/contracts/plan';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { conicPosition, conicVelocity, type ConicElements } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { apsidesOf, floorOf, lowOf } from '@/plan/body';
import { LADDERS, nextLeg } from '@/plan/ladder';
import { INBOUND, ROUTE } from '@/plan/ladder/route';
import { climb, type LegDraft, type Rung } from '@/plan/ladder/rung';
import { LEGS } from '@/plan/legs';
import { plan } from '@/plan/plan';
import { capabilitiesOf, planStateOf } from '@/plan/state';
import { createBodySystem, type BodySystem } from '@/sim/bodies';
import { makeOrbit, predictPatchesWithOrbits, propagate, type Orbit } from '@/sim/orbit';
import { assembleVessel, computeMassProps, fireNextStage, setRcsEnabled, stepVessel, type Vessel } from '@/sim/vessel';
import { applyStageInstant } from '@/sim/vessel/staging';
import { controls, loadLibrary, makeEnv, type FakeEnv } from '../sim-vessel/helpers';
import { Ship as Rocket } from './climbs';

const DAY = 86400;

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
const anyWay = (d: Dice): Vec3 => v3.normalize({ x: d(-1, 1), y: d(-1, 1), z: d(-1, 1) });

/** Any orbit a craft is left in near a body, some time in the first years; the high point up to `oval` m over the low one. */
function anyOrbit(body: string, d: Dice, oval = 300e3): Orbit {
  const { mu, radius, def } = system.body(body);
  const W = anyWay(d);
  const P = quat.rotate(quat.fromAxisAngle(W, d(0, 6.28)), v3.normalize(v3.anyOrthogonal(W)));
  const rp = radius + floorOf(def) + d(10e3, 300e3);
  const ra = rp + d(0, oval);
  const e = (ra - rp) / (ra + rp);
  const c = { mu, p: rp * (1 + e), e, P, Q: v3.cross(W, P), W } as ConicElements;
  const nu = d(-Math.PI, Math.PI);
  return makeOrbit(body, mu, conicPosition(c, nu), conicVelocity(c, nu), d(0, 1000) * DAY);
}

interface Ship {
  vessel: Vessel;
  env: FakeEnv;
  caps: Capabilities;
}
/** A ship that goes to other bodies, in space: by itself with its thrusters, or the last stage of a rocket that has only its engine. */
const EXPLORER = { vehicle: 'meridian-egret', fired: 5 };
const KICK_STAGE = { vehicle: 'azimuth-pathfinder', fired: 4 };
function shipOn(o: Orbit, { vehicle, fired } = EXPLORER): Ship {
  const vessel = assembleVessel(defs, vehicle, { stagesAlreadyFired: 0 });
  for (let k = 0; k < fired; k++) applyStageInstant(vessel, k);
  vessel.hold = null;
  vessel.surface = 'none';
  computeMassProps(vessel);
  const x = { vessel, env: makeEnv({ mu: o.mu, radius: system.body(o.bodyId).radius }), caps: capabilitiesOf(defs, vessel) };
  put(x, o, o.t0);
  return x;
}
/** Puts it where a path leads, under the pull of whatever body has hold of it there. */
function put({ vessel, env }: Ship, o: Orbit, ut: number): void {
  const path = predictPatchesWithOrbits(system, { bodyId: o.bodyId, r: o.r0, v: o.v0 }, o.t0, []).current;
  const { orbit } = [...path].reverse().find(({ patch }) => patch.tStart <= ut) ?? { orbit: o };
  const s = propagate(orbit, ut);
  const { mu, radius } = system.body(orbit.bodyId);
  Object.assign(env, { bodyId: orbit.bodyId, mu, radius, ut });
  vessel.r = v3.sub(s.r, quat.rotate(vessel.q, vessel.mp.com));
  vessel.v = v3.sub(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, vessel.mp.com)));
}
const stateOf = ({ vessel, env }: Ship): PlanState => planStateOf(vessel, env, Math.round(env.ut * TICKS_PER_SECOND));
/** As if its propellant did `times` as much. */
const plenty = (s: PlanState, times: number): PlanState => ({ ...s, stages: s.stages.map((x) => ({ ...x, exhaust: times * x.exhaust })) });

const heldBy = (s: PlanState): Orbit => makeOrbit(s.body, system.body(s.body).mu, s.r, s.v, s.tick / TICKS_PER_SECOND);
const lowPoint = (o: Orbit): number => o.conic.p / (1 + o.conic.e);

/** What becomes of a craft that asks for its next leg again and again, each burn of which ends a little beside what was planned. */
interface Journey {
  end: PlanState;
  why: string;
  legs: LegDraft[];
  dv: number;
  /** m between the low point it came to the body with at last and the one wanted, and its path there. */
  miss: number;
  came: Orbit | null;
}
function travel(from: PlanState, caps: Capabilities, ask: Rung, goal: Goal, to: string, low: number, d: Dice): Journey {
  const out: Journey = { end: from, why: 'it goes in circles', legs: [], dv: 0, miss: Infinity, came: null };
  for (let i = 0; i < 60; i++) {
    const s = out.end;
    const own = heldBy(s);
    if (s.body === to && v3.dot(s.r, s.v) < 0 && (own.period === null || own.period > 5 * DAY)) Object.assign(out, { miss: Math.abs(lowPoint(own) - low), came: own });
    const next = ask(s, caps, world, goal, from.tick);
    if (next === null || next === 'done') return { ...out, why: '' };
    if ('no' in next) return { ...out, why: next.no };
    const l: Leg = { ...next, need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} }, odds: 1 };
    const { after, need } = LEGS.get(l.kind)!.predict(s, l, world);
    out.legs.push(next);
    out.dv += need.dv.mean;
    // (An engine leaves a few cm/s more or less than thrusters do.)
    const off = l.kind !== 'burn' ? 0 : l.params['by'] === 'rcs' ? 0.02 : 0.1;
    out.end = { ...after, v: v3.addScaled(after.v, anyWay(d), d(0, off)) };
  }
  return out;
}

const TICK = 4;
const blank = (): LegOutput => ({ channels: {}, setPoints: [], acts: [], time: null });

/** One look of the station at the ship: what the leg asks for is done until the next. */
function act({ vessel, env }: Ship, out: LegOutput): void {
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

/** Flies one leg to its end; false when it does not come to one. */
function flyLeg(x: Ship, l: Leg): boolean {
  const law = LEGS.get(l.kind)!.fly(l);
  let stages = x.vessel.parts.length;
  for (let t = 0; t < 5000; t += TICK / TICKS_PER_SECOND) {
    if (x.vessel.parts.length !== stages) {
      stages = x.vessel.parts.length;
      x.caps = capabilitiesOf(defs, x.vessel);
    }
    const state = stateOf(x);
    const out = blank();
    if (law.step({ tick: state.tick, state, caps: x.caps, drivers: [], value: () => 0, craft: () => null }, out) === 'done') return true;
    if (out.time?.kind === 'jump') put(x, makeOrbit(x.env.bodyId, x.env.mu, state.r, state.v, x.env.ut), out.time.tick / TICKS_PER_SECOND);
    else act(x, out);
  }
  return false;
}

/** The whole journey with the real engines, planned anew after each leg. */
function flyThere(x: Ship, goal: Goal, to: string, low: number): { legs: string[]; why: string; miss: number } {
  const out = { legs: [] as string[], why: 'it goes in circles', miss: Infinity };
  for (let i = 0; i < 40; i++) {
    const s = stateOf(x);
    const own = heldBy(s);
    if (s.body === to && own.period === null) out.miss = Math.abs(lowPoint(own) - low);
    const a = plan(s, x.caps, world, goal, s.tick);
    if (!a.ok) return { ...out, why: a.reason };
    const l = a.plan.legs[0];
    if (!l) return { ...out, why: '' };
    out.legs.push(l.say.next + (l.kind === 'burn' ? ` ${Number(l.params['dv']).toFixed(1)}` : ''));
    if (!flyLeg(x, l)) return { ...out, why: `${l.kind} did not end` };
  }
  return out;
}

const whys = (legs: readonly LegDraft[]): string[] => legs.filter((l) => l.kind === 'burn').map((l) => String(l.params['why']));
const told = (j: Journey): string => `${j.why} ${j.legs.map((l) => l.say.next + (l.kind === 'burn' ? ` ${Number(l.params['dv']).toFixed(1)}` : '')).join('; ')}`;

const percentile = (values: number[], q: number): number => [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1]!;
const report = (what: string, values: number[]): void => console.log(what, 'p50 p95 max', [0.5, 0.95, 1].map((q) => percentile(values, q).toFixed(q === 1 ? 1 : 0)).join(' '));

/** Many of them to an orbit of another body. */
function toOrbits(from: string, to: string, times: number, seed: number, count = 50): Journey[] {
  const d = dice(seed);
  const { radius, def, parentId } = system.body(to);
  // (From one that goes round neither the same body nor this one it comes to another first, and leaves that.)
  const through = [parentId, to].includes(system.body(from).parentId) || parentId === from ? 1 : 2;
  const journeys = Array.from({ length: count }, (_, i) => {
    const x = shipOn(anyOrbit(from, d));
    const pe = lowOf(def) + (i % 2 === 0 ? 0 : d(0, 300e3));
    const ap = pe + (i % 3 === 0 ? d(0, 1000e3) : 0);
    const goal: Goal = { kind: 'orbit', body: to, pe, ap, plane: i % 5 === 0 ? { incl: d(20, 160) * DEG } : 'any' };
    const s = plenty(stateOf(x), times);
    // (The player is told the whole of it before the first leg is flown.)
    const a = plan(s, x.caps, world, goal, s.tick);
    expect(a.ok ? '' : a.reason, `${i}: planned at once`).toBe('');
    const j = travel(s, x.caps, nextLeg(LADDERS), goal, to, radius + pe, d);
    expect(j.why, `${i}: ${told(j)}`).toBe('');
    expect(j.end.body, `${i}: ${told(j)}`).toBe(to);
    expect(j.miss, `${i}: ${told(j)}`).toBeLessThan(10e3);
    const is = apsidesOf(j.end, system.body(to));
    expect(Math.abs(is.pe - pe), `${i}: ${told(j)}`).toBeLessThan(Math.max(5e3, 0.02 * pe));
    expect(Math.abs(is.ap - ap), `${i}: ${told(j)}`).toBeLessThan(Math.max(5e3, 0.02 * ap));
    if (typeof goal.plane === 'object' && 'incl' in goal.plane) {
      const pole = quat.rotate(system.orientation(to, j.end.tick / TICKS_PER_SECOND), v3.unitZ());
      expect(Math.abs(v3.angle(v3.cross(j.end.r, j.end.v), pole) - goal.plane.incl), `${i}: ${told(j)}`).toBeLessThan(0.2 * DEG);
    }
    // (It waits for one moment and takes that.)
    expect(whys(j.legs).filter((why) => why === 'transfer').length, `${i}: ${told(j)}`).toBe(through);
    // (What it has raised for the journey it does not lower again.)
    const away = whys(j.legs).slice(0, whys(j.legs).indexOf('transfer'));
    if (away.includes('raise')) expect(away.slice(away.indexOf('raise')), `${i}: ${told(j)}`).not.toContain('lower');
    return j;
  });
  // (Some start badly placed, but none has to pay for a way nobody would take.)
  const usual = percentile(journeys.map((j) => j.dv), 0.5);
  for (const [i, j] of journeys.entries()) expect(j.dv, `${i}: ${told(j)}`).toBeLessThan(1.6 * usual);
  report(`${from} to ${to}, m off the low point`, journeys.map((j) => j.miss));
  report(`${from} to ${to}, m/s`, journeys.map((j) => j.dv));
  report(`${from} to ${to}, m/s of corrections on the way`, journeys.map((j) => j.legs.reduce((sum, l) => sum + (l.kind === 'burn' && l.params['why'] === 'correct' ? Number(l.params['dv']) : 0), 0)));
  return journeys;
}

describe('from body to body', () => {
  it('goes from any of 50 orbits to an orbit of the moon', () => {
    const journeys = toOrbits('earth', 'moon', 1, 3);
    expect(percentile(journeys.map((j) => j.dv), 0.95)).toBeLessThan(4400);
  }, 300_000);

  it('goes from any of 50 orbits to an orbit of the next planet, and says how long it waits for that', () => {
    const journeys = toOrbits('earth', 'mars', 4, 7);
    expect(percentile(journeys.map((j) => j.dv), 0.5)).toBeLessThan(7000);
    for (const j of journeys) {
      const [first] = j.legs;
      if (first!.kind === 'coast') expect(first!.say.next).toMatch(/^Wait [\d.]+ (min|h|days?|years?).* until the way to Mars is short$/);
    }
  }, 300_000);

  it('comes back from any of 50 orbits of the moon into the corridor, over the place it is to come down at', () => {
    const d = dice(11);
    const { radius, def } = system.body('earth');
    const { periapsis, beyond, after } = def.entry!;
    let within = 0;
    const ask: Rung = (s, caps, w, goal, began) => (s.body === 'earth' ? INBOUND(s, caps, w, goal, began) : climb(ROUTE, s, caps, w, goal, began));
    const misses: number[] = [];
    const costs: number[] = [];
    for (let i = 0; i < 50; i++) {
      const x = shipOn(anyOrbit('moon', d));
      const [lat, lon] = [d(-0.9, 0.9), d(-Math.PI, Math.PI)];
      const goal: Goal = { kind: 'reach', at: { kind: 'point', body: 'earth', lat, lon }, arrive: 'stop' };
      const j = travel(stateOf(x), x.caps, ask, goal, 'earth', radius + periapsis, d);
      expect(j.why, `${i}: ${told(j)}`).toBe('');
      expect(j.end.body, `${i}: ${told(j)}`).toBe('earth');
      expect(j.miss, `${i}: ${told(j)}`).toBeLessThan(10e3);
      // (Where the place is when the craft is down: until then it turns on with its body.)
      const down = j.came!.conic.tPeriapsis + after;
      const place = quat.rotate(system.orientation('earth', down), latLonToDir(lat, lon));
      expect(Math.abs(v3.angle(place, j.came!.conic.W) - Math.PI / 2), `${i}: ${told(j)}`).toBeLessThan(2 * DEG);
      // (A capsule steers some way about where it would fall, no more: the hour it comes at has to be right as well.)
      const { P, Q } = j.came!.conic;
      const on = Math.atan2(v3.dot(place, Q), v3.dot(place, P)) / DEG;
      if (on > beyond[0] - 5 && on < beyond[1] + 5) within++;
      misses.push(j.miss);
      costs.push(j.dv);
    }
    report('moon to the air of earth, m off the low point', misses);
    report('moon to the air of earth, m/s', costs);
    expect(percentile(costs, 0.95)).toBeLessThan(1300);
    expect(within).toBeGreaterThanOrEqual(45);
  }, 300_000);

  it.each([
    { from: 'moon', to: 'earth', oval: 32e6, seed: 21, count: 200, times: 1, within: 40 },
    // (It has to wait until the planets stand well: that may be the time after the next, but not later.)
    { from: 'earth', to: 'mars', oval: 220e6, seed: 41, count: 150, times: 4, within: 2 * 780 },
  ])('leaves $from for $to from any oval orbit, however it lies, and does not wait pass after pass', ({ from, to, oval, seed, count, times, within }) => {
    const { def } = system.body(to);
    const goal: Goal = { kind: 'orbit', body: to, pe: lowOf(def), ap: lowOf(def), plane: 'any' };
    const d = dice(seed);
    const days: number[] = [];
    for (let i = 0; i < count; i++) {
      const x = shipOn(anyOrbit(from, d, oval));
      let s = plenty(stateOf(x), times);
      const began = s.tick;
      const legs: LegDraft[] = [];
      while (s.body === from && heldBy(s).period !== null && legs.length < 30) {
        const next = nextLeg(LADDERS)(s, x.caps, world, goal, began);
        if (next === null || next === 'done' || 'no' in next) break;
        legs.push(next);
        s = LEGS.get(next.kind)!.predict(s, { ...next, need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} }, odds: 1 }, world).after;
      }
      expect(whys(legs), `${i}: ${legs.map((l) => l.say.next).join('; ')}`).toContain('transfer');
      days.push((s.tick - began) / TICKS_PER_SECOND / DAY);
      expect(days.at(-1), `${i}: ${legs.map((l) => l.say.next).join('; ')}`).toBeLessThan(within);
    }
    report(`days until it leaves an oval orbit of ${from} for ${to}`, days);
  }, 300_000);

  it('goes from a moon to another planet, and from that to the moon, by way of the planet between', () => {
    toOrbits('moon', 'mars', 4, 13, 12);
    toOrbits('mars', 'moon', 4, 17, 12);
  }, 300_000);

  it('answers at once for the smallest and farthest of places as well', () => {
    const d = dice(19);
    const { def } = system.body('pluto');
    const goal: Goal = { kind: 'orbit', body: 'pluto', pe: lowOf(def), ap: lowOf(def), plane: 'any' };
    for (let i = 0; i < 10; i++) {
      const x = shipOn(anyOrbit('earth', d));
      const s = plenty(stateOf(x), 12);
      const began = performance.now();
      const a = plan(s, x.caps, world, goal, s.tick);
      expect(a.ok ? '' : a.reason, `${i}`).toBe('');
      // (A tenth of that on a machine with nothing else to do.)
      expect(performance.now() - began, `${i}`).toBeLessThan(2000);
    }
  }, 60_000);

  it('plans the whole way to the moon at once', () => {
    const x = shipOn(anyOrbit('earth', dice(5)));
    const s = stateOf(x);
    const { def } = system.body('moon');
    const a = plan(s, x.caps, world, { kind: 'orbit', body: 'moon', pe: lowOf(def), ap: lowOf(def), plane: 'any' }, s.tick);
    expect(a.ok, a.ok ? '' : a.reason).toBe(true);
    if (!a.ok) return;
    expect(whys(a.plan.legs)).toEqual(['transfer', 'capture']);
  });

  it.each(['meridian-lunar', 'meridian-egret'])('%s: is planned from its pad into any plane at the moon, for little more than into the nearest one, and does not wait pass after pass', async (vehicle) => {
    const pad = await Rocket.onPad(defs, vehicle);
    const s0 = pad.state();
    const caps = pad.capabilities(s0);
    const low = lowOf(system.body('moon').def);
    const d = dice(12345);
    for (let i = 0; i < 20; i++) {
      const s = { ...s0, tick: s0.tick + Math.round(d(0, 60) * DAY * TICKS_PER_SECOND) };
      const [near, asked] = (['any', { incl: d(20, 160) * DEG }] as const).map((plane) => {
        const a = plan(s, caps, pad.world, { kind: 'orbit', body: 'moon', pe: low, ap: low, plane }, s.tick);
        expect(a.ok ? '' : a.reason, `${i}: ${JSON.stringify(plane)}`).toBe('');
        return a.ok ? { dv: a.plan.total.dv, waits: a.plan.legs.filter((l) => l.say.next.startsWith('Wait')).length } : { dv: Infinity, waits: Infinity };
      });
      expect(asked!.waits, `${i}`).toBeLessThan(5);
      expect(asked!.dv - near!.dv, `${i}`).toBeLessThan(250);
    }
    pad.session.dispose();
  }, 120_000);

  it.each([
    { with: 'its thrusters', ship: EXPLORER, seed: 23, count: 5 },
    { with: 'nothing but its engine', ship: KICK_STAGE, seed: 99, count: 10 },
  ])('is flown to an orbit of the moon by a craft with $with', ({ ship, seed, count }) => {
    const d = dice(seed);
    const { radius, def } = system.body('moon');
    const low = lowOf(def);
    const goal: Goal = { kind: 'orbit', body: 'moon', pe: low, ap: low, plane: 'any' };
    for (let i = 0; i < count; i++) {
      const x = shipOn(anyOrbit('earth', d), ship);
      const { legs, why, miss } = flyThere(x, goal, 'moon', radius + low);
      console.log(`${i}: ${miss.toFixed(0)} m off the low point; ${legs.join('; ')}`);
      expect(why, `${i}: ${legs.join('; ')}`).toBe('');
      expect(x.env.bodyId).toBe('moon');
      expect(miss, `${i}: ${legs.join('; ')}`).toBeLessThan(10e3);
      const is = apsidesOf(stateOf(x), system.body('moon'));
      for (const h of [is.pe, is.ap]) expect(Math.abs(h - low), `${i}: ${legs.join('; ')}`).toBeLessThan(5e3);
    }
  }, 600_000);
});
