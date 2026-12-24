/** How far a vehicle needs to stop, what it climbs, when it tips, and that no landing is too hard for the numbers. */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math';
import { gripOf, newGrip, newPull, rollTread, slipForce } from '@/sim/ground/tyre';
import { Car, EARTH_G, H, PARKED, slope, SURFACES, TYRES, VEHICLES, type CarOptions, type Vehicle } from './car';

/** Brought to `speed`, then stopped with the brake full on: metres of way over v^2/(2 mu g). */
function stop(v: Vehicle, speed: number, mu: number, o: CarOptions, steer = 0): { way: number; car: Car } {
  const car = new Car(v, o).run(1, PARKED);
  for (let i = 0; car.speed < speed && i < 60 / H; i++) car.step({ throttle: 1 });
  const from = v3.clone(car.r);
  const v0 = car.speed;
  for (let i = 0; car.speed > 0.01 && i < 60 / H; i++) car.step({ brake: 1, steer });
  return { way: v3.dist(car.r, from) / ((v0 * v0) / (2 * mu * v.g)), car };
}
/** Speed along the nose after eight seconds of full throttle from a standstill on a hill, m/s. */
const climb = (v: Vehicle, degrees: number, o: CarOptions): number => new Car(v, { ...o, floor: slope(degrees) }).run(2, PARKED).run(8, (c) => ({ throttle: Math.min(1, c.t - 2) })).speed;

describe('a full stop', () => {
  const concrete = SURFACES['concrete']!;
  it.each(['light', 'heavy', 'truck', 'tractor'] as const)('%s needs the way its grip and its brakes allow, wet and dry, within a tenth', (name) => {
    const v = VEHICLES[name];
    for (const wet of [false, true]) {
      const mu = Math.min(v.tyre.grip * (wet ? concrete.wet : concrete.dry), v.brake / (v.mass * v.g));
      const { way } = stop(v, 0.9 * v.topSpeed, mu, { wet });
      expect(way).toBeGreaterThan(0.9);
      expect(way).toBeLessThan(1.1);
    }
  });

  it.each(['rover', 'cabin'] as const)('%s does so on the Moon, on a packed track and on loose ground', (name) => {
    const v = VEHICLES[name];
    for (const id of ['packed-regolith', 'regolith']) {
      const { way } = stop(v, 0.9 * v.topSpeed, SURFACES[id]!.dry, { ground: SURFACES[id]! });
      expect(way).toBeGreaterThan(0.9);
      expect(way).toBeLessThan(1.1);
    }
  });

  it('with brakes that do not lock is shorter than on locked wheels, and the car still answers the wheel', () => {
    const v = VEHICLES.light;
    const run = (limit: boolean, steer: number) => stop(v, 25, v.tyre.grip * concrete.wet, { wet: true, limit }, steer);
    expect(run(true, 0).way).toBeLessThan(0.9 * run(false, 0).way);
    const held = run(true, 0.12).car.r.x;
    expect(held).toBeGreaterThan(3);
    expect(Math.abs(run(false, 0.12).car.r.x)).toBeLessThan(0.5 * held);
  });
});

describe('a hill', () => {
  it('of regolith: the open rover climbs 15 degrees and not 30, whatever its motors do', () => {
    for (const locked of [false, true]) {
      const o = { ground: SURFACES['regolith']!, locked };
      expect(climb(VEHICLES.rover, 15, o)).toBeGreaterThan(0.5);
      expect(climb(VEHICLES.rover, 30, o)).toBeLessThan(0.05);
    }
  });

  it('of concrete: the heavy cross-country car climbs a 31 degree grade from a standstill', () => {
    expect(climb(VEHICLES.heavy, 31, {})).toBeGreaterThan(0.5);
  });

  it('is climbed further with traction control than with spinning wheels', () => {
    expect(climb(VEHICLES.light, 32, { limit: true })).toBeGreaterThan(0.5);
    expect(climb(VEHICLES.light, 32, { limit: false })).toBeLessThan(0.5);
  });
});

describe('a turn', () => {
  /** Held at a speed while the wheel is turned slowly to its end; the greatest lean, degrees. */
  const lean = (v: Vehicle, speed: number): number => {
    let most = 0;
    let steer = 0;
    new Car(v).run(1, PARKED).run(20, (c) => {
      most = Math.max(most, c.lean);
      if (most > 60) return {};
      if (c.speed > 0.95 * speed) steer = Math.min(1, steer + H / 12);
      return { throttle: Math.max(0, Math.min(1, (speed - c.speed) * 5)), steer };
    });
    return most;
  };
  it('at 50 km/h tips a laden truck over, and lets low cars slide', () => {
    expect(lean(VEHICLES.truck, 14)).toBeGreaterThan(60);
    expect(lean(VEHICLES.light, 14)).toBeLessThan(15);
    expect(lean(VEHICLES.heavy, 14)).toBeLessThan(15);
  });
});

describe('a hard landing', () => {
  it.each(Object.entries(VEHICLES))('%s dropped from 3 m rises less than half as high again and comes to rest upright', (_name, v) => {
    let down = false;
    let high = 0;
    const c = new Car(v, { ground: SURFACES[v.g < 5 ? 'regolith' : 'concrete']!, drop: 3 }).run(25, {}, (car) => {
      if (car.load > 0) down = true;
      else if (down) high = Math.max(high, car.r.z - v.comHeight);
    });
    expect(high).toBeLessThan(1.5);
    expect(v3.len(c.v)).toBeLessThan(0.03);
    expect(c.lean).toBeLessThan(5);
  });

  it('at a hundred times its load a tyre still brakes, with the grip left to it', () => {
    for (const tyre of Object.values(TYRES)) {
      for (const ground of [SURFACES['concrete']!, SURFACES['regolith']!]) {
        const s = { travel: [0], travelRate: [0], spin: [0], ux: [0], uy: [0] };
        const pull = newPull();
        const load = 100 * tyre.load;
        for (let i = 0; i < 480; i++) rollTread(tyre, ground, false, s, 0, { load, squash: tyre.radius, ahead: 20, side: 0, drive: 0, brake: 1e9, limit: false, mass: load / EARTH_G }, H, pull);
        // On soil the wave ahead of the wheel brakes with it.
        expect(-pull.ahead / load).toBeGreaterThan(0.2);
        if (!ground.soft) expect(-pull.ahead / load).toBeLessThan(ground.dry);
        expect(Number.isFinite(pull.ahead + s.ux[0]! + s.spin[0]!)).toBe(true);
      }
    }
  });

  it.each(['aero-290', 'aero-168', 'bush-300', 'bush-220'])('%s touching down at 70 m/s drags until it turns with the ground, within half a second, and never pushes', (id) => {
    const tyre = TYRES[id]!;
    const s = { travel: [0], travelRate: [0], spin: [0], ux: [0], uy: [0] };
    const pull = newPull();
    const most = gripOf(tyre, SURFACES['concrete']!, false, tyre.load, tyre.load / tyre.stiffness, newGrip()).most;
    for (let i = 0; i < 240; i++) {
      rollTread(tyre, SURFACES['concrete']!, false, s, 0, { load: tyre.load, squash: tyre.load / tyre.stiffness, ahead: 70, side: 0, drive: 0, brake: 0, limit: true, mass: tyre.load / EARTH_G }, H, pull);
      expect(pull.ahead).toBeLessThan(0);
      expect(-pull.ahead).toBeLessThan(1.06 * most);
    }
    expect((s.spin[0]! * tyre.radius) / 70).toBeGreaterThan(1);
    expect(-pull.ahead / tyre.load).toBeLessThan(0.02);
  });
});

describe('the tyres the game ships', () => {
  it.each(Object.entries(TYRES))('%s carries its load without coming near its rim, and slides with less than it grips', (_id, tyre) => {
    expect(tyre.load / tyre.stiffness).toBeLessThan(0.2 * tyre.radius);
    const g = gripOf(tyre, SURFACES['concrete']!, false, tyre.load, tyre.load / tyre.stiffness, newGrip());
    expect(g.peak).toBeLessThan(1);
    expect(slipForce(g, g.peak, 5)).toBeCloseTo(g.most, 6);
    expect(slipForce(g, 20, 5)).toBeLessThan(0.9 * g.most);
  });
});
