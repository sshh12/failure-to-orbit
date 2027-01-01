/** Home through the air: a capsule comes down alive where it was asked to, from a low orbit and from the Moon, whoever had a hand in it on the way. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, GoalRecord } from '@/core/contracts/plan';
import { dirToLatLon, latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { floorOf, lowOf } from '@/plan/body';
import { createLocalSession } from '@/session';
import { PracticeGoals } from '@/session/practiceGoal';
import { createBodySystem, type BodySystem } from '@/sim/bodies';
import { atmosphereFunction } from '@/sim/bodies/atmosphere';
import { makeOrbit, propagate } from '@/sim/orbit';
import { fleetTerrain } from '../fleet/flights';
import { loadLibrary } from '../sim-vessel/helpers';
import { Descent, type Start } from './descents';

/** Capsules and what is still behind their shields: in orbit, and on the way home from the Moon with what is left in the tanks by then, kg. */
const IN_ORBIT = { vehicle: 'solstice-kestrel', fired: 4 };
const FROM_THE_MOON = { vehicle: 'meridian-lunar', fired: 7, tanks: { 'ascent-stage': { LOX: 891.777, CH4: 247.716, RCSProp: 212.025 } } };
const WITHOUT_SHIELD = { vehicle: 'solstice-egret', fired: 4 };

const HOME = 'earth';
const HOUR = 3600;
const EPOCH = 938240818;
const NEAR = 30e3;
/** What a crew bears for a while, g. */
const BORNE = 10;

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

const comeHome = (lat: number, lon: number): Goal => ({ kind: 'reach', at: { kind: 'point', body: HOME, lat, lon }, arrive: 'stop' });

interface Trip {
  ship: Descent;
  spot: Vec3;
}

/** How high the ground is, m: everywhere, or along a direction in the axes of the body; null: it is all sea. */
type Ground = number | null | ((dir: Vec3) => number);

/** A craft in the air of its body. */
function trip(start: Omit<Start, 'body' | 'ground'>, lat: number, lon: number, ground: Ground, goal = comeHome(lat, lon)): Trip {
  const info = system.body(HOME);
  const ship = new Descent(defs, system, { ...start, body: HOME, ground: typeof ground === 'function' ? ground : () => ground ?? -3000 }, goal);
  const { atmosphere, ocean } = info.def;
  Object.assign(ship.env, { atmosphereAt: atmosphereFunction(info.def), heating: atmosphere!.heating });
  if (ground === null) Object.assign(ship.env, { ocean: { density: ocean!.density, waterHeight: () => 0 }, surfaceKind: () => 'water' });
  return { ship, spot: latLonToDir(lat, lon) };
}

/** In some low orbit, either way round, on the way to some place under it. */
function fromOrbit(i: number, start: Pick<Start, 'vehicle' | 'fired'> = IN_ORBIT): Trip {
  const d = random(7919 * (i + 1));
  const info = system.body(HOME);
  const tilt = d(5, 85) * DEG;
  const W = quat.rotate(quat.fromAxisAngle(v3.unitZ(), d(0, 6.28)), { x: 0, y: -Math.sin(tilt), z: Math.cos(tilt) * (i % 5 === 0 ? -1 : 1) });
  const P = quat.rotate(quat.fromAxisAngle(W, d(0, 6.28)), v3.normalize(v3.anyOrthogonal(W)));
  const pe = info.radius + d(floorOf(info.def) + 1e3, 1.5 * lowOf(info.def));
  const ap = pe + d(0, i % 4 === 0 ? 3000e3 : 150e3);
  const orbit = makeOrbit(HOME, info.mu, v3.scale(P, pe), v3.scale(v3.cross(W, P), Math.sqrt((2 * info.mu * ap) / (pe * (pe + ap)))), 0);
  const { r, v } = propagate(orbit, d(0, orbit.period!));
  return trip({ ...start, r, v, ut: EPOCH + d(0, 30 * 24) * HOUR }, d(-0.95, 0.95) * tilt, d(-Math.PI, Math.PI), i % 3 === 0 ? 700 : null);
}

/** On a way in from as far as the Moon, some hours before the air, its low point up to 15 km off and the place somewhere beyond it. */
function fromTheMoon(i: number, hours: readonly [number, number] = [0.6, 40], fired = FROM_THE_MOON.fired, over?: (spot: Vec3) => Ground): Trip {
  const d = random(6101 * (i + 1));
  const info = system.body(HOME);
  const [lat, lon, ut] = [d(-0.9, 0.9), d(-Math.PI, Math.PI), EPOCH + d(0, 30 * 24) * HOUR];
  const arrives = ut + d(...hours) * HOUR;
  const { periapsis, beyond, after } = info.def.entry!;
  const place = quat.rotate(system.orientation(HOME, arrives + after), latLonToDir(lat, lon));
  const W = v3.normalize(v3.reject({ x: d(-1, 1), y: d(-1, 1), z: 1 }, place));
  const P = quat.rotate(quat.fromAxisAngle(W, -d(...beyond) * DEG), place);
  const low = info.radius + periapsis + d(-15e3, 15e3);
  const orbit = makeOrbit(HOME, info.mu, v3.scale(P, low), v3.scale(v3.cross(W, P), Math.sqrt((info.mu * (1 + d(0.95, 0.972))) / low)), arrives);
  return trip({ ...FROM_THE_MOON, fired, ...propagate(orbit, ut), ut }, lat, lon, over ? over(latLonToDir(lat, lon)) : i % 3 === 0 ? 700 : null);
}

/** Somewhere in a climb that has just lost its engine: m over the ground, m/s up and along it. */
const FALLS = [
  [60e3, 600, 1800],
  [90e3, 300, 3000],
  [120e3, -100, 4500],
] as const;

/** A stack that falls, all of it over what it has fired, on the way to a place some hundred kilometres ahead, or to none. */
function fromAClimb(start: Pick<Start, 'vehicle' | 'fired'>, [height, up, along]: readonly [number, number, number], ahead: number, goal?: Goal): Trip {
  const info = system.body(HOME);
  const over = v3.unitX();
  const r = v3.scale(over, info.radius + height);
  const v = v3.add(v3.cross(info.spin, r), { x: up, y: along, z: 0 });
  const { lat, lon } = dirToLatLon(quat.rotateInv(system.orientation(HOME, EPOCH), over));
  const one = trip({ ...start, r, v, ut: EPOCH }, lat, lon + ahead, null, goal ?? comeHome(lat, lon + ahead));
  one.ship.vessel.q = quat.fromTo(v3.unitY(), v3.normalize(v));
  return one;
}

const HOLD: Goal = { kind: 'hold', seconds: null };

/** (What has just met the ground may be a hand's breadth over it once more.) */
const alive = ({ vessel, state }: Descent): boolean => !vessel.destroyed && vessel.crewAlive && (state.landed || state.alt < 5);
const told = (i: number, { ship, spot }: Trip): string =>
  `${i}: ${ship.end?.kind} ${ship.end?.why || (ship.refused ?? '')} [${ship.legs.join(' ')}] ${ship.events.join(' ')} ${(ship.from(spot) / 1e3).toFixed(1)} km off, met the ground at ${ship.touch?.sink.toFixed(1)} m/s`;

describe('home through the air', () => {
  it('brings fifty capsules down alive, and nine of ten to where they were asked to be', { timeout: 1800e3 }, () => {
    const beside: number[] = [];
    const wrong: string[] = [];
    for (let i = 0; i < 50; i++) {
      const one = i % 2 === 0 ? fromOrbit(i) : fromTheMoon(i);
      one.ship.fly(40 * 24 * HOUR);
      expect(alive(one.ship), told(i, one)).toBe(true);
      const off = one.ship.from(one.spot);
      beside.push(off);
      if (off > NEAR || one.ship.end?.kind !== 'done') wrong.push(told(i, one));
    }
    console.info('km beside the place', beside.map((x) => (x / 1e3).toFixed(1)).join(' '));
    expect(beside.filter((x) => x <= NEAR).length, wrong.join('\n')).toBeGreaterThanOrEqual(45);
    expect(wrong.length, wrong.join('\n')).toBeLessThanOrEqual(5);
  });

  it('can be let go and taken up again at any moment, falling included', { timeout: 1200e3 }, () => {
    const wrong: string[] = [];
    const taken = new Set<string>();
    let [near, flown] = [0, 0];
    const COUNT = 24;
    for (let i = 0; i < COUNT; i++) {
      const d = random(4099 * (i + 1));
      const one = i % 2 === 0 ? fromOrbit(100 + i) : fromTheMoon(100 + i, [0.6, 3]);
      const { ship } = one;
      const { lat, lon } = dirToLatLon(one.spot);
      // Somewhere in one of its legs a hand takes the stick, turns it over and lets it go; some time later Auto is pressed again.
      const leg = ['burn', 'configure', 'coast', 'entry', 'entry', 'chutes'][i % 6]!;
      const [later, turns, waits] = [leg === 'entry' ? d(20, 600) : d(0, 20), d(3, 15), d(0, 40)];
      let since: number | null = null;
      ship.fly(40 * 24 * HOUR, ({ record, env }) => {
        if (record.leg?.kind === leg) since ??= env.ut;
        return since !== null && env.ut - since > later;
      });
      if (ship.end === null) {
        taken.add(ship.record.leg?.kind ?? '');
        ship.cut = true;
        ship.hand = { pitch: d(-1, 1), yaw: d(-1, 1), roll: d(-1, 1) };
        ship.fly(turns);
        ship.hand = {};
        ship.fly(waits);
        ship.hand = null;
        ship.cut = false;
        // (Whom the hand has brought into more than a crew bears nobody can promise anything any more.)
        if (ship.vessel.gLoad > BORNE) continue;
        flown++;
        ship.asks(comeHome(lat, lon)).fly(40 * 24 * HOUR);
      }
      if (!alive(ship)) wrong.push(told(i, one));
      if (ship.from(one.spot) <= NEAR) near++;
    }
    expect(wrong, wrong.join('\n')).toEqual([]);
    expect([...taken]).toEqual(expect.arrayContaining(['burn', 'coast', 'entry', 'chutes']));
    expect(flown).toBeGreaterThanOrEqual(20);
    expect(near).toBeGreaterThanOrEqual(0.8 * flown);
  });

  it('comes down alive where it can when it is asked in the middle of a fall for a place it cannot reach', { timeout: 300e3 }, () => {
    const { ship } = fromOrbit(3);
    ship.fly(40 * 24 * HOUR, (x) => x.record.leg?.kind === 'entry');
    expect(ship.record.leg?.kind).toBe('entry');
    ship.asks(comeHome(-1.2, 2)).fly(HOUR);
    expect(alive(ship), ship.refused ?? '').toBe(true);
    // Nor does one fall to its end that is told to do nothing at all.
    const other = fromOrbit(4).ship;
    other.fly(40 * 24 * HOUR, (x) => x.record.leg?.kind === 'configure');
    other.asks({ kind: 'hold', seconds: null }).fly(2 * HOUR, (x) => x.vessel.surface !== 'none');
    expect(alive(other), other.refused ?? '').toBe(true);
  });

  it('comes down with nothing behind its shield any more, on its thrusters alone', { timeout: 300e3 }, () => {
    const one = fromTheMoon(7, [5, 9], 8);
    one.ship.fly(24 * HOUR);
    expect(alive(one.ship), told(0, one)).toBe(true);
  });

  it('comes back from the Moon beside a highland too high for its parachutes when it is sent there, and says so', { timeout: 300e3 }, () => {
    const HIGHLAND = 250e3;
    for (const i of [1, 2, 5]) {
      const one = fromTheMoon(i, [3, 8], undefined, (spot) => (dir) => (v3.angle(dir, spot) * system.body(HOME).radius < HIGHLAND ? 4000 : 100));
      const said = new Set<string>();
      one.ship.fly(24 * HOUR, ({ record }) => said.add(record.leg?.say ?? '') && false);
      expect(alive(one.ship), told(i, one)).toBe(true);
      expect(one.ship.from(one.spot)).toBeGreaterThan(HIGHLAND);
      expect(one.ship.from(one.spot)).toBeLessThan(3 * HIGHLAND);
      expect([...said].join('\n')).toMatch(/Gliding down through the air, [\d,]+ km beside the place: too high there for its parachutes/);
    }
  });

  it('does not promise a landing where all the ground in reach is too high for its parachutes', () => {
    const { ship } = fromTheMoon(1, [3, 8], undefined, () => 4800);
    ship.fly(1);
    expect(ship.plan!.odds.p).toBeLessThan(0.2);
    expect(ship.plan!.legs.at(-1)!.say.next).toBe('Come down under its parachutes onto ground too high for them');
  });

  it('bares its shield of however many stages when a climb has failed, and brings its crew down', { timeout: 600e3 }, () => {
    for (const start of [{ vehicle: 'meridian-lunar', fired: 1 }, { vehicle: 'meridian-lunar', fired: 2 }, { vehicle: 'solstice-kestrel', fired: 1 }]) {
      for (const fall of FALLS) {
        const one = fromAClimb(start, fall, 0.2);
        // (Its engines give nothing and its tanks are empty: there is no way but down.)
        for (const p of one.ship.vessel.parts) p.resources = p.resources.map((kg, k) => (/^(LOX|CH4|LH2)$/.test(p.def.resources![k]!.resource) ? 0 : kg));
        one.ship.fly(2 * HOUR);
        expect(alive(one.ship), told(start.fired, one)).toBe(true);
        expect(one.ship.end?.why).not.toBe('It gets no further from here.');
      }
    }
  });

  it('comes down on its parachutes when it is to do nothing and its engines are too weak to take it up', { timeout: 600e3 }, () => {
    for (const [fired, falls] of [[4, FALLS.slice(0, 1)], [5, FALLS], [6, FALLS]] as const) {
      for (const fall of falls) {
        const one = fromAClimb({ vehicle: 'meridian-lunar', fired }, fall, 0, HOLD);
        one.ship.fly(2 * HOUR, ({ vessel }) => vessel.surface !== 'none');
        expect(alive(one.ship), told(fired, one)).toBe(true);
        expect(one.ship.end?.kind, told(fired, one)).not.toBe('failed');
      }
    }
  });

  it('goes on climbing when it is asked again half way up, and still comes to the place', { timeout: 900e3 }, () => {
    for (const later of [0, 90, 200, 300]) {
      const one = fromAClimb({ vehicle: 'solstice-kestrel', fired: 2 }, FALLS[0], -1);
      const { ship, spot } = one;
      ship.fly(later);
      const { lat, lon } = dirToLatLon(spot);
      ship.asks(comeHome(lat, lon)).fly(40 * 24 * HOUR);
      expect(alive(ship), told(later, one)).toBe(true);
      expect(['ascend', 'burn'], told(later, one)).toContain(ship.legs[0]);
      expect(ship.from(spot), told(later, one)).toBeLessThan(NEAR);
    }
  });

  it('refuses a craft without a heat shield while it is still in its orbit, and says why', () => {
    const one = fromOrbit(2, WITHOUT_SHIELD);
    const { mass } = one.ship.vessel.mp;
    one.ship.fly(60);
    expect(one.ship.refused).toBe('No heat shield: the air of Earth would burn it.');
    expect(one.ship.legs).not.toContain('burn');
    expect(one.ship.vessel.mp.mass).toBeCloseTo(mass, 0);
  });

  it('brings a player in practice home from an orbit of the Moon', { timeout: 900e3 }, async () => {
    const session = createLocalSession(defs, 'qa-lunar-orbit', { terrain: fleetTerrain(defs) });
    await session.ready;
    const [lat, lon] = [0.33, -2.717];
    const goals = new PracticeGoals(session);
    goals.ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal: comeHome(lat, lon) }], after: [], coast: 'soon' }, null);
    const goal = (): GoalRecord => goals.goals[0]!;
    for (let t = 0; t < 4 * HOUR && goal().state !== 'done' && goal().state !== 'failed'; t += 1 / 30) {
      await session.terrainPending();
      session.advance(1 / 30, () => goals.tick());
    }
    expect(goal().state, goal().reason ?? '').toBe('done');
    const ship = session.active!;
    expect(ship.crewAlive).toBe(true);
    expect(ship.surface).not.toBe('none');
    const over = quat.rotateInv(system.orientation(HOME, session.ut), v3.normalize(ship.r));
    expect(v3.angle(over, latLonToDir(lat, lon)) * system.body(HOME).radius).toBeLessThan(NEAR);
  });
});
