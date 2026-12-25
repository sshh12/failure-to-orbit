/** Down to a place on a body without air: every craft that can stand there does, on the spot, whatever its engines really give and whatever happens on the way. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Goal, GoalRecord } from '@/core/contracts/plan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { floorOf, lowOf } from '@/plan/body';
import { dvLeft } from '@/plan/state';
import { createLocalSession } from '@/session';
import { PracticeGoals } from '@/session/practiceGoal';
import { createBodySystem, type BodySystem } from '@/sim/bodies';
import { makeOrbit, propagate } from '@/sim/orbit';
import { padScenario } from '../ascent/handOver';
import { fleetTerrain } from '../fleet/flights';
import { orbitScenario, withScenario } from '../session/fixtures';
import { loadLibrary } from '../sim-vessel/helpers';
import { Descent, type Start } from './descents';

/** Two that stand on legs, down to the stages they land with, and what is in their tanks after the way there, kg. */
const LANDERS = [
  { vehicle: 'meridian-egret', fired: 5, tanks: { 'sc-tank': { LOX: 25672, CH4: 7131, RCSProp: 560 } } },
  { vehicle: 'meridian-lunar', fired: 5 },
] as const;
const [ONE_STAGE] = LANDERS;

const DAY = 86400;
const EPOCH = 938240818;

let defs: DefLibrary;
let system: BodySystem;
beforeAll(async () => {
  defs = await loadLibrary();
  system = createBodySystem(defs);
});

function random(seed: number): (from: number, to: number) => number {
  let x = seed;
  return (from, to) => from + ((x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * (to - from);
}

const landAt = (body: string, lat: number, lon: number): Goal => ({ kind: 'reach', at: { kind: 'point', body, lat, lon }, arrive: 'stop' });

/** In some low orbit, on the way to some place. */
function somewhere(body: string, i: number, more: Partial<Start> = {}): { ship: Descent; spot: Vec3 } {
  const rnd = random(7919 * (i + 1));
  const info = system.body(body);
  const [floor, low] = [floorOf(info.def), lowOf(info.def)];
  const normal = v3.normalize({ x: rnd(-1, 1), y: rnd(-1, 1), z: rnd(-1, 1) });
  const out = quat.rotate(quat.fromAxisAngle(normal, rnd(0, 2 * Math.PI)), v3.normalize(v3.anyOrthogonal(normal)));
  const pe = info.radius + rnd(floor + 1e3, 1.5 * low);
  const ap = pe + rnd(0, low);
  const orbit = makeOrbit(body, info.mu, v3.scale(out, pe), v3.scale(v3.cross(normal, out), Math.sqrt((2 * info.mu * ap) / (pe * (pe + ap)))), 0);
  const at = propagate(orbit, rnd(0, orbit.period!));
  const [lat, lon] = [Math.asin(rnd(-1, 1)), rnd(-Math.PI, Math.PI)];
  const strength = rnd(0.97, 1.03);
  const ship = new Descent(defs, system, { ...LANDERS[i % 2]!, body, r: at.r, v: at.v, ut: EPOCH + rnd(0, 30 * DAY), strength, ...more }, landAt(body, lat, lon));
  return { ship, spot: latLonToDir(lat, lon) };
}

/** Over the ground of a body `height` m up, so many m before a spot at zero degrees, with so many m/s toward it and up. */
function before(body: string, { height, range, flat, climb }: { height: number; range: number; flat: number; climb: number }, start: Omit<Start, 'body' | 'r' | 'v'>): Descent {
  const info = system.body(body);
  const turned = system.orientation(body, EPOCH);
  const up = quat.rotate(turned, latLonToDir(0, -range / info.radius));
  const east = v3.normalize(v3.cross(quat.rotate(turned, v3.unitZ()), up));
  const r = v3.scale(up, info.radius + height);
  const v = v3.add(v3.cross(info.spin, r), v3.addScaled(v3.scale(up, climb), east, flat));
  return new Descent(defs, system, { ...start, body, r, v, ut: EPOCH }, landAt(body, 0, 0));
}
const SPOT = latLonToDir(0, 0);

const height = (d: Descent): number => v3.len(d.state.r) - d.env.radius;
const stands = (d: Descent): boolean => d.vessel.surface === 'landed' && d.lean < 10 * DEG && d.events.length === 0;
const flown = (d: Descent): string => `${d.end?.kind} ${d.end?.why} ${d.refused ?? ''} ${d.legs.join(' ')} ${d.events.join(' ')}`;

describe('from a low orbit to a place on a body without air', () => {
  it('stands within ten metres of it 48 times out of 50, and never lies on its side', { timeout: 400e3 }, () => {
    const off: string[] = [];
    const fell: string[] = [];
    for (let i = 0; i < 50; i++) {
      const { ship, spot } = somewhere('moon', i);
      ship.fly(40 * DAY);
      if (!stands(ship)) fell.push(`${i} ${flown(ship)}`);
      else if (ship.end?.kind !== 'done' || ship.from(spot) > 10) off.push(`${i} ${ship.from(spot).toFixed(0)} m ${flown(ship)}`);
    }
    expect(fell).toEqual([]);
    expect(off.length, off.join('\n')).toBeLessThanOrEqual(2);
  });

  it.each([
    ['mercury', [0, 2]],
    ['ceres', [0, 1, 2, 3, 4, 5, 6, 7]],
    ['miranda', [0, 1]],
  ])('stands on %s as well, where the ground pulls more, or hardly at all and turns on during hours of falling', { timeout: 120e3 }, (body, ships) => {
    for (const i of ships) {
      const { ship, spot } = somewhere(body, i);
      ship.fly(40 * DAY);
      expect(stands(ship), flown(ship)).toBe(true);
      expect(ship.from(spot)).toBeLessThan(10);
    }
  });

  it('comes over mountains to a spot between them', { timeout: 120e3 }, () => {
    for (const i of [0, 1, 2, 3]) {
      const at = somewhere('moon', i);
      // Ranges 3 km high, 40 km from one to the next, and the spot in a valley.
      const ground = (dir: Vec3): number => 1500 * (1 - Math.cos((v3.angle(dir, at.spot) * system.body('moon').radius * 2 * Math.PI) / 40e3));
      const { ship, spot } = somewhere('moon', i, { ground });
      let least = Infinity;
      ship.fly(40 * DAY, (d) => {
        if (d.from(spot) > 2000) least = Math.min(least, d.state.alt);
        return false;
      });
      expect(stands(ship), flown(ship)).toBe(true);
      expect(ship.from(spot)).toBeLessThan(10);
      expect(least).toBeGreaterThan(100);
    }
  });

  it('comes over a range 8 km high that stands far before the spot, where it is still fast', { timeout: 120e3 }, () => {
    for (const i of [2, 3, 5]) {
      const at = somewhere('moon', i);
      const ground = (dir: Vec3): number => 8000 * Math.exp(-(((v3.angle(dir, at.spot) * system.body('moon').radius - 100e3) / 15e3) ** 2));
      const { ship, spot } = somewhere('moon', i, { ground });
      let least = Infinity;
      ship.fly(40 * DAY, (d) => {
        if (d.from(spot) > 50e3) least = Math.min(least, d.state.alt);
        return false;
      });
      expect(stands(ship), flown(ship)).toBe(true);
      expect(ship.from(spot)).toBeLessThan(10);
      expect(least).toBeGreaterThan(500);
    }
  });

  it.each([-500, -100, -40, 40, 100, 500])('stands on the spot when the map has the ground %i m higher than it is', { timeout: 60e3 }, (off) => {
    for (const i of [0, 1]) {
      const { ship, spot } = somewhere('moon', i, { world: { ground: () => ({ height: off, slope: 0, rough: 0 }) } });
      ship.fly(40 * DAY);
      expect(stands(ship), flown(ship)).toBe(true);
      expect(ship.end?.kind).toBe('done');
      expect(ship.refused).toBeNull();
      expect(ship.from(spot)).toBeLessThan(10);
    }
  });

  it('lands with an engine that can be lit only twice more, but not where it cannot hover', { timeout: 60e3 }, () => {
    const down = somewhere('moon', 3, { starts: 2 });
    down.ship.fly(40 * DAY);
    expect(stands(down.ship), flown(down.ship)).toBe(true);
    expect(down.ship.from(down.spot)).toBeLessThan(10);
    // (Hardly any weight: at its least it lifts the ship off.)
    const { ship } = somewhere('ceres', 1, { starts: 2 });
    ship.fly(60);
    expect(ship.end?.kind).toBe('failed');
    expect(ship.legs).toEqual([]);
  });
});

describe('something goes wrong on the way down', () => {
  it.each(['nothing that is sent arrives', 'the engine gives nothing'])('for 10 s at 5 km %s: it lands or climbs away', { timeout: 240e3 }, (what) => {
    for (let i = 0; i < 10; i++) {
      const { ship } = somewhere('moon', 100 + i);
      let since = Infinity;
      ship.fly(40 * DAY, (d) => {
        if (since === Infinity && d.legs.at(-1) === 'brake' && height(d) < 5000) since = d.env.ut;
        const off = d.env.ut >= since && d.env.ut < since + 10;
        if (what.startsWith('nothing')) d.cut = off;
        else d.dead = off;
        return false;
      });
      expect(since).toBeLessThan(Infinity);
      expect(ship.end?.kind, flown(ship)).toBe('done');
      expect(stands(ship), flown(ship)).toBe(true);
    }
  });

  it('goes on from the middle of a descent that somebody else began, also when it has flown past the place', { timeout: 60e3 }, () => {
    for (const lander of LANDERS) {
      for (const at of [
        { height: 6000, range: 25e3, flat: 420, climb: -60 },
        { height: 1500, range: 3000, flat: 60, climb: -20 },
        { height: 4000, range: 6000, flat: 300, climb: -40 },
        { height: 900, range: -400, flat: 80, climb: -10 },
      ]) {
        const ship = before('moon', at, lander).fly(3600);
        expect(stands(ship), `${JSON.stringify(at)} ${flown(ship)}`).toBe(true);
        expect(ship.from(SPOT)).toBeLessThan(10);
      }
    }
  });

  it('comes down beside its path when it is told to stay there and cannot get into orbit any more', { timeout: 60e3 }, () => {
    const tanks = { 'sc-tank': { LOX: 5000, CH4: 1389, RCSProp: 560 } };
    const ship = before('moon', { height: 6000, range: 25e3, flat: 420, climb: -60 }, { ...ONE_STAGE, tanks }).asks({ kind: 'hold', seconds: null }).fly(3600);
    expect(stands(ship), flown(ship)).toBe(true);
    expect(ship.end?.kind).toBe('done');
  });

  it('is set down where a hand at the stick has brought it, when Auto has the ship back', { timeout: 60e3 }, () => {
    const ship = before('moon', { height: 60, range: 5, flat: 0, climb: -4 }, ONE_STAGE);
    const from = ship.env.ut;
    let beside: number | null = null;
    ship.fly(600, (d) => {
      const t = d.env.ut - from;
      d.hand = t > 2 && t < 5 ? { yaw: t < 3.5 ? 0.6 : -0.6 } : null;
      if (t > 9 && beside === null) {
        beside = d.from(SPOT);
        d.asks(landAt('moon', 0, 0));
      }
      return false;
    });
    expect(stands(ship), flown(ship)).toBe(true);
    expect(ship.end?.kind).toBe('done');
    expect(beside).toBeGreaterThan(30);
    expect(ship.from(SPOT)).toBeGreaterThan(beside!);
    expect(ship.from(SPOT)).toBeLessThan(100);
    expect(ship.touch!.drift).toBeLessThan(0.5);
  });

  it('is left to the hand that took the stick and never gave it back', { timeout: 60e3 }, () => {
    const ship = before('moon', { height: 100, range: 5, flat: 0, climb: -4 }, ONE_STAGE);
    const from = ship.env.ut;
    ship.fly(600, (d) => {
      d.hand = d.env.ut - from > 2 && d.env.ut - from < 3 ? { yaw: 0.1 } : null;
      return false;
    });
    expect(ship.end?.kind).toBe('held');
    expect(ship.env.ut - from).toBeLessThan(12);
  });
});

describe('a place it has to be careful with', () => {
  it.each([
    [60, 100],
    [210, 300],
  ])('stands beside a spot that is too steep for %i m around, and says where', { timeout: 60e3 }, (steep, goes) => {
    const start = somewhere('moon', 0);
    const near = (lat: number, lon: number): number => v3.angle(latLonToDir(lat, lon), start.spot) * system.body('moon').radius;
    const world: Start['world'] = { ground: (_body, lat, lon) => ({ height: 0, slope: near(lat, lon) < steep ? 20 * DEG : 0, rough: 0 }) };
    const { ship, spot } = somewhere('moon', 0, { world });
    const said = new Set<string>();
    ship.fly(40 * DAY, (d) => {
      if (d.record.leg) said.add(d.record.leg.say);
      return false;
    });
    expect(stands(ship), flown(ship)).toBe(true);
    expect(ship.end?.kind).toBe('done');
    expect(Math.abs(ship.from(spot) - goes)).toBeLessThan(10);
    expect([...said].join('\n')).toMatch(new RegExp(`${goes} m (north|south|east|west)[a-z-]* of there: too steep there`));
  });

  it.each([12, 60])('stands beside a craft of %i m that it is sent to, with room between them', { timeout: 60e3 }, (size) => {
    const { ship: probe, spot } = somewhere('moon', 1);
    const { radius, spin } = system.body('moon');
    const craft: NonNullable<Start['world']>['craft'] = (id, tick) => {
      if (id !== 'other') return null;
      const q = system.orientation('moon', tick / TICKS_PER_SECOND);
      const r = quat.rotate(q, v3.scale(spot, radius + 5));
      return { r, v: v3.cross(spin, r), q, w: quat.rotateInv(q, spin), body: 'moon', radius: size, ports: [] };
    };
    const world: Start['world'] = {
      craft,
      near: (s) => (v3.dist(s.r, craft('other', s.tick)!.r) < 1000 ? 'other' : null),
      resolve: (at, tick) => {
        if (at.kind !== 'craft') return null;
        const { r, v } = craft('other', tick)!;
        return { frame: { kind: 'orbit', body: 'moon' }, p: r, v, up: v3.normalize(r), heading: null, strip: null, moving: true };
      },
    };
    const { ship } = somewhere('moon', 1, { world });
    ship.asks({ kind: 'reach', at: { kind: 'craft', craft: 'other' }, arrive: 'stop' }).fly(40 * DAY);
    expect(stands(ship), flown(ship)).toBe(true);
    expect(ship.end?.kind).toBe('done');
    expect(ship.from(spot)).toBeGreaterThan(size + probe.capabilities.size.radius);
    expect(ship.from(spot)).toBeLessThan(2 * size + 100);
  });

  it('says how much propellant is missing before it leaves its orbit', () => {
    const { ship } = somewhere('moon', 0, { tanks: { 'sc-tank': { LOX: 3000, CH4: 833, RCSProp: 560 } } });
    ship.fly(60);
    expect(ship.end).toEqual({ kind: 'failed', why: expect.stringMatching(/^Needs [\d,.]+ (kg|t) more propellant\.$/) });
    expect(ship.legs).toEqual([]);
  });

  it('flies from where it stands to a place 200 km away', { timeout: 60e3 }, () => {
    const ship = before('moon', { height: 40, range: 0, flat: 0, climb: -1 }, ONE_STAGE).fly(600);
    expect(stands(ship), flown(ship)).toBe(true);
    const away = 200e3 / system.body('moon').radius;
    ship.asks(landAt('moon', away, 0)).fly(40 * DAY);
    expect(stands(ship), flown(ship)).toBe(true);
    expect(ship.from(latLonToDir(away, 0))).toBeLessThan(10);
    expect(dvLeft(ship.state)).toBeGreaterThan(0);
  });
});

it('lands where a player asked for it in practice', { timeout: 300e3 }, async () => {
  const pad = defs.scenarios[padScenario(defs, ONE_STAGE.vehicle)]!;
  const session = createLocalSession(withScenario(defs, orbitScenario(pad, 'aloft', 'moon', 100e3, 100e3, ONE_STAGE.fired)), 'aloft', { terrain: fleetTerrain(defs) });
  await session.ready;
  const goals = new PracticeGoals(session);
  goals.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal: landAt('moon', 0.1, 0.4) }], after: [], coast: 'soon' }, null);
  const goal = (): GoalRecord => goals.goals[0]!;
  for (let t = 0; t < 7200 && goal().state !== 'done' && goal().state !== 'failed'; t += 1 / 30) {
    await session.terrainPending();
    session.advance(1 / 30, () => goals.tick());
  }
  expect(goal().state, goal().reason ?? '').toBe('done');
  expect(session.active!.surface).toBe('landed');
});
