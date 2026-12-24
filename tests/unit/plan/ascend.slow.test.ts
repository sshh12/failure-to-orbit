import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { RAD } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { floorOf } from '@/plan/body';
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
