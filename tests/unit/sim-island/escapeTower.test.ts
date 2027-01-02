/** The escape tower takes the crew off a ship that breaks up, unless the pilot switched it off; nothing else sets it off. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp, type Island, type SeatCommand } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { applyStamped, controls, input, islandAt, loadLibrary, PILOT, setup, TICK0, VEHICLE, type Setup } from './helpers';

describe('the escape tower of a ship on its way up', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  /** The ship after `fired` stagings, `lean` radians off the wind of a fast climb. */
  function climbing(lean: number, fired = 1, altitude = 10_000): Vessel {
    const v = assembleVessel(s.defs, VEHICLE, { stagesAlreadyFired: fired, craft: { craftId: 'x', joinedTick: TICK0, ids: seededCraftIds() } });
    v.hold = null;
    v.surface = 'none';
    computeMassProps(v);
    v.sas.enabled = false;
    const earth = s.system.body('earth');
    v.r = { x: earth.radius + altitude, y: 0, z: 0 };
    v.v = v3.add(v3.cross(earth.spin, v.r), { x: 390, y: 225, z: 0 });
    v.q = quat.mul(quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, lean), quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 390, y: 225, z: 0 }));
    return v;
  }

  /** The flight on the server and on the pilot's page: what each saw happen, by tick. */
  function fly(v: Vessel, seconds: number, commands: SeatCommand[] = [], stageAt = -1): { server: Island; ticks: { server: number[]; page: number[] }; broke: number; events: SimEvent[] } {
    const server = islandAt(s, 'earth');
    server.recordOps = true;
    server.add(v, { pilot: PILOT, attended: true });
    const page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    let seq = 1;
    const both = (i: ReturnType<typeof input>): void => {
      for (const island of [server, page]) island.applyInput({ ...i, seq });
      seq++;
    };
    both(input(server.tick, { kind: 'controls', vesselId: 'x', controls: controls({ throttle: 1 }), sasHold: null }));
    for (const command of commands) both(input(server.tick, { kind: 'command', vesselId: 'x', command }));
    const pending: AppliedOp[] = [];
    const ticks = { server: [] as number[], page: [] as number[] };
    const events: SimEvent[] = [];
    let broke = -1;
    for (let k = 0; k < seconds * 120; k++) {
      if (k === stageAt) both(input(server.tick, { kind: 'command', vesselId: 'x', command: { kind: 'stage' } }));
      const report = server.step();
      events.push(...report.events);
      if (broke < 0 && report.events.some((e) => e.type === 'jointBroken')) broke = k;
      if (report.events.some((e) => e.type === 'escape')) ticks.server.push(k);
      pending.push(...report.ops);
      applyStamped(page, pending);
      page.step();
      applyStamped(page, pending);
      const tower = page.member('x')?.vessel.crafts[0]!.pending.some((p) => p.stageIndex < 0);
      if (tower && ticks.page.length === 0) ticks.page.push(k);
    }
    return { server, ticks, broke, events };
  }

  it('fires in the step the stack breaks, on the server and on the page, and the crew lives', () => {
    const { server, ticks, broke } = fly(climbing(0.35), 20);
    expect(broke).toBeGreaterThanOrEqual(0);
    expect(ticks.server).toHaveLength(1);
    expect(ticks.page).toEqual(ticks.server);
    expect(ticks.server[0]! - broke).toBeLessThan(12);
    expect(server.member('x')!.vessel.crewAlive).toBe(true);
  });

  it('stays where it is for a pilot who switched it off', () => {
    const { ticks, broke } = fly(climbing(0.35), 5, [{ kind: 'tower', on: false }]);
    expect(broke).toBeGreaterThanOrEqual(0);
    expect(ticks.server).toEqual([]);
  });

  it('leaves a sound stage for no single engine, and a stage that goes after all its engines at once', () => {
    const server = islandAt(s, 'earth');
    server.add(climbing(0, 1, 80_000), { pilot: PILOT, attended: true });
    const { slot, vessel } = server.member('x')!;
    const lightsWithout = (ids: readonly string[]): boolean => {
      server.applyOp({ op: 'destroy', slot, parts: vessel.parts.flatMap((p, i) => (ids.includes(p.instanceId) ? [i] : [])), cause: 'collision' });
      return Array.from({ length: 30 }, () => server.step().events).some((events) => events.some((e) => e.type === 'lesFired'));
    };
    const enginesOf = (at: number): string[] => vessel.parts.flatMap((p) => (p.parent === at && p.modules.some((m) => m.type === 'engine') ? [p.instanceId] : []));
    const stage = vessel.parts.findLast((_, i) => enginesOf(i).length > 1)!;
    const engines = enginesOf(vessel.parts.indexOf(stage));
    expect(lightsWithout(engines.slice(0, 1))).toBe(false);
    expect(lightsWithout(engines)).toBe(false);
    expect(lightsWithout([stage.instanceId])).toBe(true);
    expect(vessel.crewAlive).toBe(true);
  });

  it('is not set off by a stage that is dropped', () => {
    const { ticks, events } = fly(climbing(0, 1, 80_000), 12, [], 60);
    expect(events.some((e) => e.type === 'decoupled')).toBe(true);
    expect(ticks.server).toEqual([]);
  });
});
