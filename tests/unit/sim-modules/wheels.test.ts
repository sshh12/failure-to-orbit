/** Cars as they are driven: parked on a slope and on a deck, stopped, thrown into a bend, up a ramp and onto a ship, on the server and on a page. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type AppliedOp, decodeIsland, type Island } from '@/sim/island';
import { holdHere } from '@/sim/support/hold';
import { box, DECK, DECK_TOP, floatingHull, hullOf, seenFrom, withBoxes, yardSetup } from '../docking/stacks';
import { islandAt, loadLibrary, replicaAgrees, type Setup, stepBoth } from '../sim-island/helpers';
import { form } from '../support/scene';
import { type Country, carOn, countrySetup, Driver, onDeck, parked, type Spot } from './roads';

const CARS = ['jeep', 'pickup'];
let lib: DefLibrary;
/** The same cars with a motor that does without air. */
let onCharge: DefLibrary;
beforeAll(async () => {
  lib = await loadLibrary();
  onCharge = structuredClone(lib);
  for (const id of CARS) {
    const { drive } = onCharge.parts[id]!.modules.find((m) => m.type === 'wheels')!;
    Object.assign(drive!, { needs: 'charge', burn: 0, fuel: undefined });
  }
});

/** Nobody falls asleep in it: what stands still does so by its wheels. */
const awake = (s: Setup): Setup => ({ ...s, deps: { ...s.deps, rules: { ...s.deps.rules, support: { ...s.deps.rules.support, restTime: Infinity } } } });
const slope = (deg: number): Country => ({ height: (_east, north) => north * Math.tan(deg * DEG) });
const on = (s: Setup, bodyId: string, vehicle: string, spot?: Spot): Driver => {
  const island = islandAt(s, bodyId);
  island.add(parked(s, bodyId, vehicle, spot));
  return new Driver(s, island);
};

describe('left standing', () => {
  it.each(CARS.flatMap((car) => [0, 90, 180].map((heading) => [car, heading] as const)))('a %s on a concrete slope of 20 degrees, %d degrees from straight up it, does not move by a millimetre in a minute', (car, heading) => {
    const d = on(awake(countrySetup(lib, 'earth', slope(20))), 'earth', car, { heading: heading * DEG }).run(6);
    const at = d.place;
    d.run(60);
    expect(d.vessel.hold).toBeNull();
    expect(v3.dist(d.place, at)).toBeLessThan(1e-3);
  });

  it('it falls asleep there', () => {
    const d = carOn(lib, 'earth', 'jeep', slope(20)).run(6);
    expect(d.vessel.hold).toMatchObject({ kind: 'asleep', frame: { kind: 'body', body: 'earth' } });
  });
});

/** A ship of 100,000 t afloat, with a deck to drive on; whoever pushes her at each tick has her roll some five degrees each way. */
const shipYard = (rules: (s: Setup) => Setup = (s) => s): Setup => {
  const [x, y, z] = DECK;
  const deck = { form: form({ solids: [{ kind: 'box', at: [0, 0, DECK_TOP - z / 2], size: [x, y, z], surface: 'deck-nonskid' }] }) };
  return rules(yardSetup(lib, { hull: { ...hullOf(1e8), part: deck } }));
};
function rocked(island: Island, ticks: number, each?: () => void): number {
  const hull = island.member('hull')!.vessel;
  let most = 0;
  for (let i = 0; i < ticks; i++) {
    const roll = Math.asin(v3.dot(quat.rotate(hull.q, { x: 1, y: 0, z: 0 }), v3.normalize(hull.r)));
    if (Math.abs(roll) < 3 * DEG) hull.w = v3.add(hull.w, { x: 0, y: 6e-3 * hull.w.y, z: 0 });
    most = Math.max(most, Math.abs(roll));
    island.step();
    each?.();
  }
  return most;
}

describe('on a deck', () => {
  it.each(CARS)('a %s on a ship that rolls three degrees each way and more is after a minute where it was, to a centimetre', (car) => {
    const s = shipYard(awake);
    const island = floatingHull(s, 20);
    island.add(onDeck(s, island.member('hull')!.vessel, DECK_TOP, car, 12, 60, 0.6));
    // (It sways on its springs: where it stands is where it is on the whole.)
    const mean = (): Vec3 => {
      const sum = v3.zero();
      const n = 14 * 120;
      expect(rocked(island, n, () => void v3.addScaledTo(sum, sum, seenFrom(island, 'hull', 'car'), 1 / n))).toBeGreaterThan(3 * DEG);
      return sum;
    };
    rocked(island, 4 * 120);
    const at = mean();
    rocked(island, 32 * 120);
    expect(v3.dist(mean(), at)).toBeLessThan(0.01);
    expect(island.member('car')!.vessel.hold).toBeNull();
  });

  it('it falls asleep on her and goes where she goes', () => {
    const s = shipYard();
    const island = floatingHull(s, 20);
    island.add(onDeck(s, island.member('hull')!.vessel, DECK_TOP, 'jeep', 12, 60, 0.6));
    rocked(island, 15 * 120);
    expect(island.member('car')!.vessel.hold).toMatchObject({ kind: 'asleep', frame: { kind: 'part', craft: 'hull' } });
    const at = seenFrom(island, 'hull', 'car');
    rocked(island, 5 * 120);
    expect(v3.dist(seenFrom(island, 'hull', 'car'), at)).toBeLessThan(1e-6);
  });
});

describe('driven', () => {
  /** The way of a stop from `speed` with the brake pedal all the way down, m. */
  function stopFrom(d: Driver, speed: number): { way: number; from: number } {
    d.sit().hands({ drive: -1 });
    const [at, from] = [d.place, d.over.y];
    expect(from).toBeGreaterThan(speed - 0.5);
    for (let i = 0; i < 60 * 120 && d.over.y > 0.02; i++) d.run(1 / 120);
    return { way: v3.dist(d.place, at), from };
  }

  it.each(CARS.flatMap((car) => [10, 20, 30].map((speed) => [car, speed] as const)))('a %s stops from %d m/s in the way its tyres allow, within a tenth', (car, speed) => {
    const { way, from } = stopFrom(carOn(lib, 'earth', car, {}, { speed }), speed);
    const least = (from * from) / (2 * 0.9 * 9.81);
    expect(way).toBeGreaterThan(0.9 * least);
    expect(way).toBeLessThan(1.1 * least);
  });

  it.each([
    ['earth', 'concrete'],
    ['earth', 'grass'],
    ['moon', 'regolith'],
    ['moon', 'concrete'],
  ])('on %s, on %s, nobody tips over with the wheel hard over, at any speed, with the pedal down, let go or braking', (bodyId, surface) => {
    for (const car of CARS) {
      for (const speed of [2, 4, 6, 8, 10, 14, 20, 28, 40]) {
        for (const drive of [1, 0, -1]) {
          const what = `${car} at ${speed} m/s, pedal ${drive}`;
          const d = carOn(bodyId === 'moon' ? onCharge : lib, bodyId, car, { surface }, { speed }).sit().hands({ steer: 1, drive });
          let lean = 0;
          let turned = 0;
          d.run(4, () => {
            lean = Math.max(lean, d.lean);
            turned -= d.vessel.w.z / 120;
          });
          expect(lean, what).toBeLessThan(10 * DEG);
          if (speed < 20 && drive === 0) expect(turned, what).toBeGreaterThan(5 * DEG);
          expect(d.vessel.destroyed, what).toBe(false);
        }
      }
    }
  });

  it('one that is loaded high goes over when its driver steers it by hand alone, and not when it helps them, hard over or from side to side', () => {
    const tall = structuredClone(lib);
    const pickup = tall.parts['pickup']!;
    const wheels = pickup.modules.find((m) => m.type === 'wheels')!;
    const high = 1.3;
    Object.assign(pickup, { comOffset: [0, pickup.comOffset![1], high] });
    // (The share of what tips it that is written with every vehicle.)
    Object.assign(wheels, { lateral: (0.7 * 0.815) / (high + 0.05) });
    const goesOver = (level: number, speed: number, side: number): boolean => {
      const d = carOn(tall, 'earth', 'pickup', { surface: 'asphalt' }, { speed }).sit().act('assist', { kind: 'number', value: level });
      for (let k = 0; k < 5; k++) {
        d.hands({ steer: k % 2 === 0 ? 1 : side, drive: 0.5 });
        for (let i = 0; i < 96; i++) if (d.run(1 / 120).island.member('car') === null || d.lean > 45 * DEG) return true;
      }
      return false;
    };
    for (const side of [1, -1]) {
      for (const speed of [6, 10, 14, 20, 28, 40]) expect(goesOver(1, speed, side), `${speed} m/s, then ${side}`).toBe(false);
      expect(goesOver(0, 14, side)).toBe(true);
    }
  });

  it('thrown from one side to the other at speed it stays on its wheels', () => {
    for (const car of CARS) {
      for (const speed of [10, 20, 30, 40]) {
        const d = carOn(lib, 'earth', car, {}, { speed }).sit();
        let lean = 0;
        for (let k = 0; k < 8; k++) d.hands({ steer: k % 2 === 0 ? 1 : -1, drive: 1 }).run(0.7, () => void (lean = Math.max(lean, d.lean)));
        expect(lean, `${car} at ${speed}`).toBeLessThan(12 * DEG);
      }
    }
  });

  it('one pedal: ahead, then brake, then, let go once, back; and let go on a hill it stands', () => {
    const d = carOn(lib, 'earth', 'jeep', slope(8)).run(3).sit().hands({ drive: 1 }).run(4);
    expect(d.over.y).toBeGreaterThan(8);
    d.hands({ drive: -1 }).run(4);
    // She has stopped, and the pedal held on does not start her backwards.
    expect(Math.abs(d.over.y)).toBeLessThan(0.05);
    d.hands({}).run(0.2).hands({ drive: -1 }).run(4);
    expect(d.over.y).toBeLessThan(-5);
    expect(d.over.y).toBeGreaterThan(-9);
    d.hands({ drive: 1 }).run(4).hands({}).run(1);
    const at = d.place;
    d.run(5);
    expect(v3.dist(d.place, at)).toBeLessThan(5e-3);
    expect(d.vessel.hold?.kind).toBe('asleep');
    d.hands({ drive: 0.6 }).run(2);
    expect(d.over.y).toBeGreaterThan(1);
  });

  it('let go of, it rolls straight on to a stop', () => {
    const d = carOn(lib, 'earth', 'jeep', {}, { speed: 15 }).sit().run(1);
    const { east, north } = d;
    d.run(60);
    expect(v3.len(d.over)).toBeLessThan(0.01);
    expect(d.north - north).toBeGreaterThan(50);
    expect(Math.abs(d.east - east)).toBeLessThan(0.5);
  });

  it('left by its driver at speed it brakes, stands and sleeps, with nobody in it', () => {
    const d = carOn(lib, 'earth', 'jeep', {}, { speed: 15 }).sit().hands({ drive: 1 }).run(1).leave().run(8);
    expect(d.vessel.hold?.kind).toBe('asleep');
    expect(d.vessel.parts[0]!.stations).toBeUndefined();
  });

  it('keeps the speed it is told, up a hill too, until a pedal is touched', () => {
    const hill: Country = { height: (_e, n) => (n < 150 ? 0 : 0.1 * (n - 150)) };
    const d = carOn(lib, 'earth', 'jeep', hill, { speed: 10 }).sit().act('cruise', { kind: 'number', value: 12 }).run(10);
    expect(d.over.y).toBeCloseTo(12, 0);
    d.run(10);
    expect(d.over.y).toBeCloseTo(12, 0);
    d.hands({ brake: 0.3 }).run(0.5).hands({}).run(1);
    const slower = d.over.y;
    d.run(3);
    expect(d.over.y).toBeLessThan(slower);
  });

  it('follows a road round its bends and stops at its end', () => {
    const d = carOn(lib, 'earth', 'pickup').run(3).sit();
    const { radius } = lib.bodies['earth']!;
    const road: [east: number, north: number, speed: number][] = [[0, 0, 8], [0, 40, 8], [10, 60, 8], [30, 70, 12], [80, 70, 12], [100, 60, 8], [105, 40, 0]];
    const points = road.map(([e, n]) => v3.toTuple(v3.scale(v3.normalize({ x: radius, y: e, z: n }), radius + 20)));
    d.follow({ kind: 'path', id: 'path', frame: { kind: 'body', body: 'earth' }, points, speeds: road.map((r) => r[2]) });
    let off = 0;
    d.run(45, () => {
      const { east, north } = d;
      let near = Infinity;
      for (let i = 0; i + 1 < road.length; i++) {
        const [a, b] = [road[i]!, road[i + 1]!];
        const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
        const t = Math.max(0, Math.min(1, ((east - a[0]) * dx + (north - a[1]) * dy) / (dx * dx + dy * dy)));
        near = Math.min(near, Math.hypot(east - a[0] - t * dx, north - a[1] - t * dy));
      }
      off = Math.max(off, near);
    });
    expect(off).toBeLessThan(2.5);
    expect(Math.hypot(d.east - 105, d.north - 40)).toBeLessThan(3);
    expect(v3.len(d.over)).toBeLessThan(0.02);
  });

  it('burns petrol for what it does, and without petrol, or where there is no air, it stays where it is', () => {
    const d = carOn(lib, 'earth', 'jeep').sit().hands({ drive: 1 }).run(5);
    const tank = d.vessel.parts[0]!.resources;
    // What the motor gave is in its motion, and a little more.
    const least = (0.5 * d.vessel.mp.mass * d.over.y ** 2 * 9e-8) / 0.85;
    expect(45 - tank[0]!).toBeGreaterThan(least);
    expect(45 - tank[0]!).toBeLessThan(1.5 * least);
    tank[0] = 0;
    d.hands({ drive: -1 }).run(5).hands({}).run(1).hands({ drive: 1 }).run(4);
    expect(d.over.y).toBeLessThan(0.01);
    expect(carOn(lib, 'moon', 'jeep', { surface: 'regolith' }).run(3).sit().hands({ drive: 1 }).run(4).over.y).toBeLessThan(0.01);
  });

  it('climbs ten degrees of loose dust on the Moon, and digs itself in on thirty', () => {
    const climb = (deg: number): number => carOn(onCharge, 'moon', 'jeep', { ...slope(deg), surface: 'regolith' }).run(3).sit().hands({ drive: 1 }).run(10).over.y;
    expect(climb(10)).toBeGreaterThan(0.5);
    expect(climb(30)).toBeLessThan(0.1);
  });

  it('dropped from three metres it bounces, and stands on its wheels', () => {
    const d = carOn(lib, 'earth', 'jeep', {}, { over: 3 });
    const said: string[] = [];
    for (let i = 0; i < 12 * 120; i++) for (const e of d.island.step().events) said.push(e.type);
    expect(said).toContain('touchdown');
    expect(d.vessel.hold?.kind).toBe('asleep');
    expect(d.lean).toBeLessThan(2 * DEG);
  });
});

describe('up a ramp and onto a deck, for a page as for the server', () => {
  it('goes up from the ground over the edges without a jolt that throws it, and is the same on both sides to the bit', () => {
    const plate = (size: [number, number, number]) => ({ mass: 1e5, size, part: { form: form({ solids: [{ kind: 'box', at: [0, 0, 0], size, surface: 'steel' }] }) } });
    const base = countrySetup(lib, 'earth');
    const defs = withBoxes(lib, { ramp: plate([4, 8, 0.2]), quay: plate([12, 30, 1.6]) });
    const s: Setup = { ...base, defs, deps: { ...base.deps, defs } };
    const server = islandAt(s, 'earth');
    const put = (kind: string, north: number, up: number, tilt: number): void => {
      const v = box(s, 'earth', kind, kind, 20 + up);
      const turn = quat.fromBasis({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 });
      v.q = quat.normalize(quat.mul(s.system.orientation('earth', server.ut), quat.mul(turn, quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, tilt))));
      v.r = v3.add(quat.rotate(s.system.orientation('earth', server.ut), { x: v.r.x, y: 0, z: 0 }), quat.rotate(s.system.orientation('earth', server.ut), { x: 0, y: 0, z: north }));
      v.v = v3.cross(s.system.spin('earth'), v.r);
      v.w = quat.rotateInv(v.q, s.system.spin('earth'));
      v.hold = holdHere('fixed');
      v.surface = 'landed';
      server.add(v);
    };
    const tilt = Math.asin(1.6 / 8);
    put('ramp', 18 - 4 * Math.cos(tilt), 0.8 - 0.1, tilt);
    put('quay', 33, 0.8, 0);
    server.add(parked(s, 'earth', 'jeep', { north: 0 }));
    server.recordOps = true;
    const d = new Driver(s, server);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const both = (seconds: number): void => {
      for (let i = 0; i < seconds * 120; i++) {
        stepBoth(server, replica, pending);
        if (i % 4 === 3) expect(replicaAgrees(server, replica), `+${i}`).toBeNull();
      }
    };
    const say = (h: Parameters<Driver['hands']>[0]): void => {
      d.hands(h);
      new Driver(s, replica).hands(h);
    };
    both(1);
    d.sit();
    new Driver(s, replica).sit();
    say({ drive: 0.25 });
    let high = 0;
    for (let k = 0; k < 120 && d.north < 30; k++) {
      both(0.1);
      high = Math.max(high, d.lean);
    }
    expect(d.north).toBeGreaterThan(30);
    expect(high).toBeLessThan(25 * DEG);
    say({ drive: -1 });
    both(3);
    say({});
    both(3);
    expect(d.vessel.r).toEqual(replica.member('car')!.vessel.r);
    expect(v3.len(d.place) - s.defs.bodies['earth']!.radius - 20).toBeGreaterThan(1.5);
    expect(d.vessel.hold?.kind).toBe('asleep');
  });

  it('on a ship in the swell too, driven about', () => {
    const s = shipYard();
    const server = floatingHull(s, 20);
    server.add(onDeck(s, server.member('hull')!.vessel, DECK_TOP, 'jeep', 0, -60));
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const sides = [new Driver(s, server), new Driver(s, replica)];
    for (const x of sides) x.sit();
    const turns = [{ drive: 0.5 }, { drive: 0.2, steer: 0.5 }, { drive: 0.2, steer: -1 }, { steer: -0.5 }, { drive: -1 }, {}, { drive: -0.5, steer: 0.4 }, {}];
    for (const h of turns) {
      for (const x of sides) x.hands(h);
      for (let i = 0; i < 240; i++) {
        stepBoth(server, replica, pending);
        if (i % 4 === 3) expect(replicaAgrees(server, replica), `${JSON.stringify(h)} +${i}`).toBeNull();
      }
    }
    const { y, z } = seenFrom(server, 'hull', 'car');
    expect(y).toBeGreaterThan(-40);
    expect(Math.abs(z - DECK_TOP)).toBeLessThan(0.1);
  });
});
