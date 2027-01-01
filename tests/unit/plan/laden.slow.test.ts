/** A lander with a load on its hoist, or on its nose: Auto flies the two as one until the load is taken off, and leaves only what the lander hangs on itself. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { Goal, GoalRecord } from '@/core/contracts/plan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { v3 } from '@/core/math/vec3';
import { apsidesOf } from '@/plan/body';
import { dvLeft } from '@/plan/state';
import { createLocalSession } from '@/session';
import { PracticeGoals } from '@/session/practiceGoal';
import { createBodySystem, type BodySystem } from '@/sim/bodies';
import { bcbfToBci } from '@/sim/frames/bodyFrames';
import { computeMassProps, type Vessel } from '@/sim/vessel';
import { dockMerge, snapPose } from '@/sim/vessel/dock';
import { padScenario } from '../ascent/handOver';
import { armPort } from '@/sim/modules/dockingPortState';
import { portOf } from '../docking/dockScenes';
import { craft, lowOrbit, STATION } from '../docking/scenes';
import { fleetTerrain } from '../fleet/flights';
import { type Setup, setup, TICK0 } from '../sim-island/helpers';
import { loadLibrary } from '../sim-vessel/helpers';
import { putAboard } from '../vehicle/aboard';
import { anywhere, DAY, Descent, flown, landAt, stands } from './descents';
import { Sky } from './sky';

const LANDER = 'heavy-lander';
const LOAD = 'module-hab';
/** Up to the lander on its own engines. */
const FIRED = 5;

let defs: DefLibrary;
let system: BodySystem;
beforeAll(async () => {
  defs = await loadLibrary();
  system = createBodySystem(defs);
});

const laden = (i: number): { ship: Descent; spot: ReturnType<typeof latLonToDir> } => {
  const { goal, spot, ...start } = anywhere(system, 'moon', i);
  return { ship: new Descent(defs, system, { vehicle: LANDER, load: LOAD, fired: FIRED, ...start }, goal), spot };
};
const inHoist = ({ vessel }: Descent): boolean => vessel.links.some((l) => l.join === 'latch') && vessel.crafts.some((c) => c.craftId === 'load');

describe('with a load on the hoist', () => {
  it('stands on its spot with the load still there from ten orbits out of ten, and leaves without it', { timeout: 400e3 }, () => {
    let climbed = 0;
    for (let i = 0; i < 10; i++) {
      const { ship, spot } = laden(i);
      ship.fly(40 * DAY, (d) => {
        if (!inHoist(d)) throw new Error(`${i}: it has lost its load: ${flown(d)}`);
        return false;
      });
      expect(stands(ship), `${i} ${flown(ship)}`).toBe(true);
      expect(ship.end?.kind, `${i} ${flown(ship)}`).toBe('done');
      expect(ship.from(spot), `${i} ${flown(ship)}`).toBeLessThan(10);
      expect(ship.legs, String(i)).not.toContain('configure');
      // (Lighter by the load it gets up again, where the way there did not take a large turn first.)
      if (dvLeft(ship.state) < 1200) continue;
      climbed++;
      ship.unload();
      ship.asks({ kind: 'orbit', body: 'moon', pe: 60e3, ap: 60e3, plane: 'any' }).fly(DAY);
      expect(ship.end?.kind, `${i} ${flown(ship)}`).toBe('done');
      expect(ship.events).toEqual([]);
      expect(apsidesOf(ship.state, system.body('moon')).pe).toBeGreaterThan(55e3);
    }
    expect(climbed).toBeGreaterThan(7);
  });

  /** What the hands do to it, by the seconds since they took it; null: they have let go. */
  const tumbled = (t: number): Descent['hand'] => (t < 4 ? { yaw: 0.8, pitch: -0.5 } : null);
  const nudged = (t: number): Descent['hand'] => (t < 3 ? { yaw: t < 1.5 ? 0.4 : -0.4 } : null);
  /** Start `i`, taken by `hands` once it brakes under `height` m, and given back 6 s later. */
  function handedOver(i: number, height: number, hands: (t: number) => Descent['hand']): Descent {
    const { ship } = laden(i);
    let since = Infinity;
    let isBack = false;
    ship.fly(40 * DAY, (d) => {
      const t = d.env.ut;
      if (since === Infinity && d.legs.at(-1) === 'brake' && d.state.alt < height) since = t;
      d.hand = t >= since ? hands(t - since) : null;
      if (!isBack && t > since + 6) {
        isBack = true;
        d.asks(d.record.tasks[0]!.goal);
      }
      return false;
    });
    expect(isBack, `${i} ${flown(ship)}`).toBe(true);
    return ship;
  }

  // (This lander needs some 20 s to right itself after such a tumble, and falls more than a kilometre meanwhile: from much lower nothing saves it.)
  it.each([12_000, 6000, 3000])('lands whole from ten starts out of ten when somebody tumbles it %i m up while it brakes, and gives it back', { timeout: 400e3 }, (height) => {
    for (let i = 0; i < 10; i++) {
      const ship = handedOver(i, height, tumbled);
      expect(stands(ship), `${i} ${flown(ship)}`).toBe(true);
      expect(inHoist(ship), String(i)).toBe(true);
    }
  });

  it.each([700, 200])('lands whole when somebody only nudges it %i m up, where it could not right itself from a tumble', { timeout: 400e3 }, (height) => {
    for (let i = 0; i < 10; i++) {
      const ship = handedOver(i, height, nudged);
      expect(stands(ship), `${i} ${flown(ship)}`).toBe(true);
      expect(inHoist(ship), String(i)).toBe(true);
    }
  });

  it('is delivered from the pad: one order, and it stands on the Moon with the load on the hoist', { timeout: 400e3 }, async () => {
    const session = createLocalSession(defs, padScenario(defs, LANDER), { terrain: fleetTerrain(defs) });
    await session.ready;
    putAboard(defs, session.island.members[0]!.vessel, LOAD);
    const goals = new PracticeGoals(session);
    const [lat, lon] = [0.1, 0.4];
    goals.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal: landAt('moon', lat, lon) }, { craft: 'mine', goal: { kind: 'home' } }], after: [], coast: 'soon' }, null);
    const goal = (): GoalRecord => goals.goals[0]!;
    const legs = new Set<string>();
    for (let t = 0; t < 12_000 && goal().state !== 'done' && goal().state !== 'failed'; t += 1 / 30) {
      await session.terrainPending();
      session.advance(1 / 30, () => goals.tick());
      if (goal().leg) legs.add(goal().leg!.kind);
    }
    expect(goal().state, goal().reason ?? '').toBe('done');
    expect(legs).not.toContain('configure');
    const ship = session.active!;
    expect(ship.surface).toBe('landed');
    expect(ship.crafts.map((c) => c.craftId)).toContain('load');
    const { island } = session;
    const there = bcbfToBci(system, 'moon', session.ut, latLonToDir(lat, lon));
    expect(v3.angle(island.stateOf(ship.id)!.r, there) * system.body('moon').radius).toBeLessThan(20);
  });
});

describe('docked to a station', () => {
  const PORTED = 'ported-lander';
  /** The lander with a bay for a load on its nose, and a port at its side. */
  function withPorts(lib: DefLibrary): DefLibrary {
    const base = lib.vehicles[LANDER]!;
    const { stageGroup } = base.parts.find((p) => p.id === 'sc-frame')!;
    const port = { def: 'dock-port-h', parent: 'sc-frame', stageGroup };
    const vehicle: VehicleDef = {
      ...base,
      id: PORTED,
      parts: [...base.parts, { ...port, id: 'nose', position: [0, 8.3, 0] }, { ...port, id: 'side', position: [0, 5, -3], rotationDeg: [-90, 0, 0] }],
      bays: [{ id: 'nose', port: 'nose', join: 'mated', takes: { slotClass: null, maxKg: 14_000, box: { min: [-3, -1, -3], max: [3, 7, 3] } } }],
    };
    return { ...lib, vehicles: { ...lib.vehicles, [PORTED]: vehicle } };
  }
  let s: Setup;
  beforeAll(() => {
    s = setup(withPorts(defs));
  });

  /** Round the Moon, `own` port on the station of the same owner; `bearer`: the craft that port is of. */
  function docked(own: string, load: boolean, bearer = 0, vehicle = PORTED): Sky {
    const orbit = lowOrbit(s.defs, 'moon', 100e3);
    const mine = craft(s.defs, vehicle, 'mine', orbit, v3.zero(), v3.zero(), undefined, FIRED);
    if (load) putAboard(s.defs, mine, LOAD);
    const host: Vessel = craft(s.defs, STATION, 'station', orbit, v3.zero());
    host.crafts[0]!.ownerId = mine.crafts[0]!.ownerId;
    const [a, b] = [{ part: mine.parts.findIndex((p) => p.craft === bearer && p.instanceId === own) }, portOf(host, 'sc-fwd-port')];
    dockMerge(mine, host, a.part, b.part, TICK0, snapPose(mine, host, a.part, b.part));
    mine.v = v3.clone(orbit.v);
    mine.w = v3.zero();
    return new Sky(s, [mine], 'moon');
  }

  it.each([
    ['nose', false],
    ['side', false],
    ['side', true],
  ] as const)('by its %s port (with a load on its nose: %s) it lets go of the station, backs away and goes down with what is its own', { timeout: 200e3 }, (own, load) => {
    const sky = docked(own, load);
    const pilot = sky.auto('mine', landAt('moon', 0.1, 0.4));
    sky.run(1200, () => {
      if (sky.vessel('mine') !== sky.vessel('station') && !['configure', 'clear-off'].includes(pilot.legs.at(-1)!)) pilot.end ??= { kind: 'done' };
    });
    const [first] = pilot.plans;
    expect(first?.ok && first.plan.legs.at(-1)!.kind, first?.ok === false ? first.reason : '').toBe('touchdown');
    expect(pilot.legs.slice(0, 2)).toEqual(['configure', 'clear-off']);
    expect(sky.refused).toEqual([]);
    expect(sky.vessel('station')).not.toBe(sky.vessel('mine'));
    expect(v3.dist(sky.craft('mine')!.r, sky.craft('station')!.r)).toBeGreaterThan(100);
    if (load) expect(sky.vessel('load')).toBe(sky.vessel('mine'));
  });

  it('by the port of what hangs in its hoist it lets go there, and goes on with the load', { timeout: 200e3 }, () => {
    const sky = docked('b', true, 1, LANDER);
    const pilot = sky.auto('mine', { kind: 'orbit', body: 'moon', pe: 130e3, ap: 130e3, plane: 'any' });
    sky.run(3 * 3600);
    expect(pilot.end, pilot.legs.join(' ')).toMatchObject({ kind: 'done' });
    expect(pilot.legs.slice(0, 2)).toEqual(['configure', 'clear-off']);
    expect(sky.refused).toEqual([]);
    expect(sky.vessel('load')).toBe(sky.vessel('mine'));
    expect(v3.len(sky.craft('station')!.r) - s.system.body('moon').radius).toBeLessThan(102e3);
  });

  it('puts the load on its nose down when told to, and stays on the station', { timeout: 200e3 }, () => {
    const sky = docked('side', true);
    const pilot = sky.auto('mine', { kind: 'undock', own: { craft: 'mine', part: 'nose' } });
    sky.run(300);
    expect(pilot.end?.kind).toBe('done');
    expect(pilot.legs).toEqual(['configure']);
    const [first] = pilot.plans;
    expect(first?.ok && first.plan.legs.map((l) => l.kind)).toEqual(['configure']);
    expect(sky.vessel('load')).not.toBe(sky.vessel('mine'));
    expect(sky.vessel('station')).toBe(sky.vessel('mine'));
  });
});

describe('a small station of the same owner', () => {
  const HIGH: Goal = { kind: 'orbit', body: 'earth', pe: 450e3, ap: 450e3, plane: 'any' };

  it.each([
    ['nothing on its nose', null],
    ['a module on its nose, which it brings', 'module-store'],
  ] as const)('stays where it is when a tug that docked there with %s goes on', { timeout: 300e3 }, (_what, load) => {
    const s = setup(defs);
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const tug = craft(s.defs, 'tug-medium', 'tug', orbit, v3.zero(), v3.zero(), undefined, s.defs.vehicles['tug-medium']!.stages.length);
    if (load !== null) putAboard(s.defs, tug, load);
    computeMassProps(tug);
    const node = craft(s.defs, 'module-node', 'node', orbit, { x: 0, y: 150, z: 0 }, v3.zero(), undefined, 0);
    node.crafts[0]!.ownerId = tug.crafts[0]!.ownerId;
    armPort(node, portOf(node, 'a').part, true);
    const sky = new Sky(s, [tug, node]);
    const own = load === null ? undefined : { craft: 'load', part: 'b' };
    const comes = sky.auto('tug', { kind: 'dock', with: { kind: 'port', key: { craft: 'node', part: 'a' } }, ...(own && { own }) });
    sky.run(3600);
    expect(comes.end, `${comes.legs.join(' ')} ${JSON.stringify(comes.plans.at(-1))}`).toMatchObject({ kind: 'done' });
    expect(sky.vessel('node')).toBe(sky.vessel('tug'));
    const goes = sky.auto('tug', HIGH);
    sky.run(4 * 3600);
    expect(goes.end, goes.legs.join(' ')).toMatchObject({ kind: 'done' });
    expect(goes.legs.slice(0, 2)).toEqual(['configure', 'clear-off']);
    const height = (id: string): number => v3.len(sky.craft(id)!.r) - s.system.body('earth').radius;
    expect(height('tug')).toBeGreaterThan(445e3);
    expect(height('node')).toBeLessThan(402e3);
    // (What it brought is delivered: it hangs on the station.)
    if (load !== null) expect(sky.vessel('load')).toBe(sky.vessel('node'));
  });
});
