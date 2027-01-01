import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEG, RAD } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { FlightPlan, Goal, PlanState } from '@/core/contracts/plan';
import { apsidesOf, bodyOf, floorOf } from '@/plan/body';
import { ascend, climbTo } from '@/plan/legs/ascend';
import { plan } from '@/plan/plan';
import { dvLeft } from '@/plan/state';
import { loadLibrary } from '../session/fixtures';
import { Ship, troubled, troubles } from './climbs';

/** Two light ones and two heavy ones, with and without a crew; the third has the least to spare. */
const ROCKETS = ['azimuth-pathfinder', 'meridian-lunar', 'solstice-atoll', 'solstice-kestrel'];
const INTERRUPTIONS = 12;
/** A plan with these odds is a promise. */
const PROMISE = 0.9;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const planOf = (ship: Ship, ...normal: Parameters<Ship['plan']>) => {
  const answer = ship.plan(...normal);
  if (!answer.ok) throw new Error(answer.reason);
  return answer.plan;
};

describe('the climb to orbit', () => {
  const promised: string[] = [];
  const arrived: string[] = [];

  it.each(ROCKETS)('%s: costs what the plan says from the pad, and is taken over in the middle of anything without breaking', { timeout: 900_000 }, async (rocket) => {
    const pad = await Ship.onPad(defs, rocket);
    const plan = planOf(pad);
    const full = dvLeft(pad.state());
    const { path, state, dv, damage, strain } = await pad.fly(plan);
    const floor = floorOf(defs.bodies[state.body]!);
    expect(damage).toEqual([]);
    expect(path.pe).toBeGreaterThan(floor);
    expect(state.stages[0]?.lit ?? false).toBe(false);
    expect(v3.len(state.w) * RAD).toBeLessThan(1);
    expect(strain).toBeLessThan(0.6);
    expect(Math.abs(full - dv - plan.legs[0]!.need.dv.mean)).toBeLessThan(200);
    pad.session.dispose();

    for (const trouble of troubles(ROCKETS.indexOf(rocket) + 1, INTERRUPTIONS)) {
      const ship = await Ship.onPad(defs, rocket);
      if (await troubled(ship, trouble)) {
        const answer = ship.plan();
        if (answer.ok && answer.plan.legs.length > 0 && answer.plan.odds.p >= PROMISE) {
          const name = `${rocket}: ${trouble.what} at ${trouble.at.toFixed(2)} for ${trouble.lasts.toFixed(0)} s`;
          const end = await ship.fly(answer.plan);
          expect(end.damage, name).toEqual([]);
          promised.push(name);
          if (end.path.pe > floor) arrived.push(name);
        }
      }
      ship.session.dispose();
    }
  });

  it('brings at least 95 of 100 to orbit that it promised to', () => {
    expect(promised.length).toBeGreaterThan(ROCKETS.length * INTERRUPTIONS * 0.6);
    expect(arrived.length / promised.length, promised.filter((x) => !arrived.includes(x)).join('; ')).toBeGreaterThanOrEqual(0.95);
  });

  // The engines that are left push so far beside the middle that nothing holds the craft: only without that stage is there a way up.
  const losses = ['meridian-lunar', 'meridian-egret'].flatMap((rocket) => [0.4, 0.43, 0.46, 0.48].map((at) => [rocket, at] as const));
  it.each(losses)('%s: reaches orbit though half of its engines die in the middle of the climb, at %d of it', { timeout: 150_000 }, async (rocket, at) => {
    const ship = await Ship.onPad(defs, rocket);
    expect(await troubled(ship, { what: 'engineOut', at, lasts: 0.15, dice: [0.7, 0.5, 0.5] })).toBe(true);
    const end = await ship.fly(planOf(ship));
    expect(end.damage).toEqual([]);
    expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
    ship.session.dispose();
  });

  it('after its engines were out for minutes it climbs out of the hot air before it is fast, or says that the air would burn it', { timeout: 300_000 }, async () => {
    for (const [lasts, burns] of [[147, false], [160, true]] as const) {
      const ship = await Ship.onPad(defs, 'azimuth-pathfinder');
      expect(await troubled(ship, { what: 'cut', at: 0.33, lasts, dice: [0.5, 0.5, 0.5] })).toBe(true);
      const answer = ship.plan();
      if (burns) expect(answer).toMatchObject({ ok: false, reason: 'The air would burn it up on the way: it is too low for its speed.' });
      else {
        if (!answer.ok) throw new Error(answer.reason);
        const end = await ship.fly(answer.plan);
        expect(end.damage).toEqual([]);
        expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
      }
      ship.session.dispose();
    }
  });

  it.each([
    ['azimuth-pathfinder', 0.2],
    ['solstice-pelican', 0.12],
  ] as const)('%s: falls back on its engines at 250 m/s and is brought to orbit by them', { timeout: 300_000 }, async (rocket, at) => {
    const ship = await Ship.onPad(defs, rocket);
    const up = planOf(ship);
    await ship.fly(up, at * up.legs[0]!.need.time);
    const { body, r, q } = ship.state();
    const { space } = ship.capabilities(ship.state());
    ship.session.debug.setVesselState(ship.vessel.id, body, r, v3.addScaled(v3.cross(ship.session.system.body(body).spin, r), quat.rotate(q, { x: 0, y: 1, z: 0 }), -250));
    await ship.run(0.2, () => ({ controls: NEUTRAL_CONTROLS }));
    // (Across the wind it would break here.)
    expect((ship.vessel.aero.q * Math.PI) / 2).toBeGreaterThan(space!.qAlpha);
    const end = await ship.fly(planOf(ship));
    expect(end.damage).toEqual([]);
    expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
    ship.session.dispose();
  });

  it('a rocket whose dying engines throw its nose round while it still climbs is not held there under thrust: it goes on to orbit', { timeout: 300_000 }, async () => {
    const ship = await Ship.onPad(defs, 'azimuth-pathfinder');
    const up = planOf(ship);
    await ship.fly(up, 0.21 * up.legs[0]!.need.time);
    ship.killEngines(0.8);
    await ship.run(20, () => ({ controls: { ...NEUTRAL_CONTROLS, throttle: 1 } }));
    const end = await ship.fly(up);
    expect(end.damage).toEqual([]);
    expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
    ship.session.dispose();
  });

  it('a fall that is left with engines too weak to stop it is given up high, not burnt out on the way down', { timeout: 120_000 }, async () => {
    const ship = await Ship.onPad(defs, 'meridian-albatross');
    const up = planOf(ship);
    await ship.fly(up, 0.07 * up.legs[0]!.need.time);
    ship.killEngines(0.9);
    await ship.run(17, () => ({ controls: { ...NEUTRAL_CONTROLS, throttle: 1 } }));
    const from = ship.state().alt;
    const end = await ship.fly(up);
    expect(end.path.pe).toBeLessThan(0);
    expect(end.damage).toEqual([]);
    expect(end.state.alt).toBeGreaterThan(0.8 * from);
    ship.session.dispose();
  });

  it('takes a slow climb through thick air for no danger of burning', { timeout: 120_000 }, async () => {
    const ship = await Ship.onPad(defs, 'meridian-lunar');
    expect(await troubled(ship, troubles(94014, 18)[9]!)).toBe(true);
    const end = await ship.fly(planOf(ship));
    expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
    ship.session.dispose();
  });

  it('knows what it needs when it is taken over with a burnt-out stage still on it', { timeout: 120_000 }, async () => {
    const ship = await Ship.onPad(defs, 'solstice-kestrel');
    const { need } = planOf(ship).legs[0]!;
    await ship.fly(planOf(ship), 0.36 * need.time);
    await ship.run(60, (x) => x.stages[0]!.left > 0 && { controls: { ...NEUTRAL_CONTROLS, throttle: 1 } });
    await ship.run(1, () => ({ controls: NEUTRAL_CONTROLS }));
    expect(ship.state().stages[0]!.left).toBe(0);
    const have = dvLeft(ship.state());
    const { dv } = planOf(ship).legs[0]!.need;
    const end = await ship.fly(planOf(ship));
    expect(end.path.pe).toBeGreaterThan(floorOf(defs.bodies[end.state.body]!));
    expect(Math.abs(have - end.dv - dv.mean)).toBeLessThan(200);
    ship.session.dispose();
  });

  it('says in the middle of a climb what the craft will weigh in orbit, with its tower gone and its engines out', { timeout: 120_000 }, async () => {
    const ship = await Ship.onPad(defs, 'solstice-kestrel');
    const all = planOf(ship);
    await ship.fly(all, 0.36 * all.legs[0]!.need.time);
    // By hand over the parting of the stages, to where the second one burns and the tower is still on.
    let s = ship.state();
    const onward = { controls: { ...NEUTRAL_CONTROLS, throttle: 1 } };
    await ship.run(60, (x) => x.stages[0]!.left > 0 && onward);
    ship.session.commands.stage();
    await ship.run(20, (x) => ((s = x), x.shell === undefined && onward));
    expect(s.shell).toBeGreaterThan(0);
    const plan = planOf(ship);
    const { after } = ascend.predict(s, plan.legs[0]!, ship.world);
    const { state } = await ship.fly(plan);
    expect(Math.abs(after.kg / state.kg - 1)).toBeLessThan(0.01);
    expect(after.stages.map((x) => x.lit)).toEqual(state.stages.map((x) => x.lit));
    expect(after.shell).toBe(state.shell);
    ship.session.dispose();
  });

  it('leads from the pad to the orbit a player asked for, its height and its tilt, leg after leg', { timeout: 300_000 }, async () => {
    const ship = await Ship.onPad(defs, 'solstice-kestrel');
    const { body } = ship.state();
    const goal: Goal = { kind: 'orbit', body, pe: 400e3, ap: 400e3, plane: { incl: 51 * DEG } };
    const flown: string[] = [];
    const next = (): FlightPlan => {
      const s = ship.state();
      const answer = plan(s, ship.capabilities(s), ship.world, goal, s.tick);
      if (!answer.ok) throw new Error(`after ${flown.join(', ')}: ${answer.reason}`);
      return answer.plan;
    };
    const first = next();
    const [full, asked] = [dvLeft(ship.state()), first.legs.reduce((sum, l) => sum + l.need.dv.mean, 0)];
    expect(first.odds.p).toBeGreaterThan(PROMISE);
    for (let go = first; go.legs.length > 0; go = next()) {
      flown.push(go.legs[0]!.kind);
      expect(flown.length, flown.join(', ')).toBeLessThan(12);
      expect((await ship.fly(go)).damage, flown.join(', ')).toEqual([]);
    }
    expect(flown[0]).toBe('ascend');
    const s = ship.state();
    const { pe, ap } = apsidesOf(s, bodyOf(ship.world, body)!);
    for (const h of [pe, ap]) expect(Math.abs(h - 400e3), flown.join(', ')).toBeLessThan(5e3);
    expect(v3.angle(v3.cross(s.r, s.v), bodyOf(ship.world, body)!.spin) * RAD).toBeCloseTo(51, 0);
    expect(Math.abs(full - dvLeft(s) - asked)).toBeLessThan(200);
    ship.session.dispose();
  });

  it('off its pad an hour late it still ends in the plane of a tanker for under 150 m/s', { timeout: 300_000 }, async () => {
    const straight = await Ship.onPad(defs, 'solstice-kestrel');
    const left = (await straight.fly(planOf(straight))).dv;
    straight.session.dispose();

    const late = await Ship.onPad(defs, 'solstice-kestrel');
    const { r, body } = late.state();
    const { spin } = late.session.system.body(body);
    const then = quat.rotate(quat.fromRotVec(v3.scale(spin, -3600)), r);
    const normal: Vec3 = v3.normalize(v3.cross(then, v3.cross(spin, then)));
    const end = await late.fly(planOf(late, v3.toTuple(normal)));
    expect(end.damage).toEqual([]);
    // What the climb left of the turn is still to be flown.
    const beside = v3.angle(v3.cross(end.state.r, end.state.v), normal);
    expect(left - end.dv + 2 * v3.len(end.state.v) * Math.sin(beside / 2)).toBeLessThan(150);
    late.session.dispose();
  });
});

describe('the climb off an airless ground', () => {
  let ship: Ship;
  let s: PlanState;
  beforeAll(async () => {
    ship = await Ship.on(defs, 'qa-lunar-surface');
    s = ship.state();
  });
  afterAll(() => ship.session.dispose());

  it('ends in an orbit of the tilt that was asked for, for what the plan says', { timeout: 120_000 }, async () => {
    const lander = await Ship.on(defs, 'qa-lunar-surface');
    const answer = lander.plan(null, 90 * DEG);
    if (!answer.ok) throw new Error(answer.reason);
    const { state, path, dv, damage } = await lander.fly(answer.plan);
    const body = bodyOf(lander.world, state.body)!;
    expect(damage).toEqual([]);
    expect(path.pe).toBeGreaterThan(floorOf(body.def));
    expect(v3.angle(v3.cross(state.r, state.v), body.spin) * RAD).toBeCloseTo(90, 0);
    expect(Math.abs(dvLeft(s) - dv - answer.plan.legs[0]!.need.dv.mean)).toBeLessThan(50);
    lander.session.dispose();
  });

  it('minds the mountains on the way it will take, not those on another', () => {
    const up = v3.normalize(s.r);
    const { spin, radius } = bodyOf(ship.world, s.body)!;
    const north = v3.normalize(v3.reject(spin, up));
    const site = 0.661471 * DEG;
    const ridge = { ...ship.world, ground: (_body: string, lat: number) => ({ height: (lat - site) * radius > 8e3 ? 5000 : 0, slope: 0, rough: 0 }) };
    const over = (way: Vec3): number => {
      const leg = climbTo(s, ship.capabilities(s), ridge, { height: Infinity, normal: v3.toTuple(v3.cross(up, way)), incl: null })!;
      // What is stored with the goal is read back as it was.
      expect(JSON.parse(JSON.stringify(leg))).toEqual(leg);
      return (leg.params['globe'] as { clear: number }).clear;
    };
    expect(over(north)).toBeGreaterThan(5000);
    expect(over(v3.neg(north))).toBeLessThan(1000);
    expect(over(v3.cross(north, up))).toBeLessThan(1000);
  });

  it('is refused in words to a craft that cannot make it', () => {
    const caps = ship.capabilities(s);
    const why = (x: Partial<PlanState>): string | null => ascend.applies({ ...s, ...x }, caps, ship.world);
    expect(why({})).toBeNull();
    expect(why({ q: quat.mul(s.q, quat.fromRotVec({ x: 80 * DEG, y: 0, z: 0 })) })).toBe('It lies on its side and cannot take off.');
    expect(why({ stages: s.stages.map((x) => ({ ...x, thrust: x.thrust / 20 })) })).toBe('Its engines are too weak to lift it off the ground.');
    expect(why({ stages: s.stages.map((x) => ({ ...x, left: 0 })) })).toBe('Its engines have nothing to burn.');
  });
});
