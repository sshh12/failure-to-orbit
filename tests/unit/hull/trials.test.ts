import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { deg, DT, heading, KNOT, Ship, SHIPS } from './ship';

const LENGTH = 317;
const within = (x: number, wanted: number, share: number): void => {
  expect(x).toBeGreaterThan(wanted * (1 - share));
  expect(x).toBeLessThan(wanted * (1 + share));
};
function underWay(name: string, lever = 1, seconds = 600): Ship {
  const s = new Ship(name);
  s.v = { x: 0, y: 8, z: 0 };
  s.engines(lever);
  s.run(seconds);
  return s;
}

describe('the fleet carrier on trial in calm water', () => {
  it('makes 31 knots, and most of it in three minutes and a mile', () => {
    const full = underWay('fleet-carrier').way;
    expect(Math.abs(full / KNOT - 31)).toBeLessThan(1);
    const s = new Ship('fleet-carrier');
    s.engines(1);
    within(s.until(() => s.way >= 0.9 * full, 600), 180, 0.1);
    within(s.p.y, 1480, 0.1);
  });

  it('stops from full speed in five lengths', () => {
    const s = underWay('fleet-carrier');
    const from = s.p.y;
    s.engines(-1);
    within(s.until(() => s.way <= 0, 600), 192, 0.1);
    within(s.p.y - from, 1587, 0.1);
  });

  it.each([
    ['port', 1],
    ['starboard', -1],
  ])('turns to %s in three and a half lengths, a little outward, and hardly heels', (_, way) => {
    const s = underWay('fleet-carrier');
    const from = { ...s.p };
    s.rudder = way * 35 * DEG;
    let heel = 0;
    let turned = 0;
    s.until(() => {
      turned += s.w.z * DT;
      heel = Math.max(heel, Math.abs(deg(Math.asin(quat.rotate(s.q, { x: 1, y: 0, z: 0 }).z))));
      return Math.abs(turned) > Math.PI;
    }, 900);
    expect(Math.sign(turned)).toBe(way);
    within(Math.abs(s.p.x - from.x), 1062, 0.1);
    expect(Math.sign(from.x - s.p.x)).toBe(way);
    expect(heel).toBeGreaterThan(1);
    expect(heel).toBeLessThan(5);
    // The bow points into the turn and she slides outward: it is what turns her.
    expect(Math.sign(quat.rotateInv(s.q, s.v).x)).toBe(way);
  });

  it('turns on the spot with her screws against each other and the rudder over', () => {
    const s = new Ship('fleet-carrier');
    s.lever = [0.4, 0.4, -0.6, -0.6];
    s.rudder = 35 * DEG;
    within(s.until(() => heading(s.q) > 45 * DEG, 600), 130, 0.15);
    expect(Math.hypot(s.p.x, s.p.y)).toBeLessThan(0.25 * LENGTH);
  });

  it('answers a rudder put over going astern the other way', () => {
    const s = new Ship('fleet-carrier');
    s.engines(-0.6);
    s.run(200);
    s.engines(0);
    s.run(60);
    const before = s.w.z;
    s.rudder = 35 * DEG;
    s.run(40);
    expect(s.way).toBeLessThan(-1);
    expect(s.w.z).toBeLessThan(before - 1e-5);
  });
});

describe('every ship', () => {
  it.each([
    ['ramp-carrier', 25.7],
    ['light-carrier', 25.1],
    ['harbour-tug', 12.1],
    ['patrol-boat', 28.2],
  ])('%s makes %f knots', (name, knots) => {
    expect(Math.abs(underWay(name, 1, 400).way / KNOT - knots)).toBeLessThan(1);
  });

  it.each(SHIPS)('%s lies level at her waterline and rights herself', (name) => {
    const s = new Ship(name);
    s.q = quat.fromRotVec({ x: 0.03, y: 0.12, z: 0 });
    s.p.z += 0.3;
    let least = Infinity;
    s.run(300, () => (least = Math.min(least, s.sway().roll)));
    expect(least).toBeLessThan(0);
    expect(Math.abs(s.p.z - s.hull.massHeight)).toBeLessThan(0.01);
    expect(Math.abs(deg(s.sway().roll))).toBeLessThan(0.2);
    expect(Math.abs(deg(s.sway().pitch))).toBeLessThan(0.01);
    expect(Math.hypot(s.v.x, s.v.y)).toBeLessThan(0.05);
  });

  it.each(SHIPS)('%s comes back up from a heel of 40 degrees', (name) => {
    const s = new Ship(name);
    s.q = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, 40 * DEG);
    s.run(200);
    expect(Math.abs(deg(s.sway().roll))).toBeLessThan(3);
  });

  it.each(SHIPS)('%s swings in the periods of her file', (name) => {
    const { period } = new Ship(name).hull.def;
    const swing = (put: (s: Ship) => void, read: (s: Ship) => number): number => {
      const s = new Ship(name);
      put(s);
      const crossings: number[] = [];
      let last = read(s);
      s.until(() => {
        const now = read(s);
        if (now * last < 0) crossings.push(s.t);
        last = now;
        return crossings.length === 3;
      }, 100);
      return crossings[2]! - crossings[0]!;
    };
    // Damping makes them a little longer.
    const near = (x: number, wanted: number): void => {
      expect(x).toBeGreaterThan(wanted * 0.99);
      expect(x).toBeLessThan(wanted * 1.12);
    };
    near(swing((s) => (s.p.z += 0.2), (s) => s.sway().heave), period.heave);
    near(swing((s) => (s.q = quat.fromRotVec({ x: 0.005, y: 0, z: 0 })), (s) => s.sway().pitch), period.pitch);
    near(swing((s) => (s.q = quat.fromRotVec({ x: 0, y: 0.03, z: 0 })), (s) => s.sway().roll), period.roll);
  });
});

describe('the tug', () => {
  it('pulls sixty tons at rest', () => {
    const s = new Ship('harbour-tug');
    s.engines(1);
    s.run(20, () => (s.v = { x: 0, y: 0, z: s.v.z }));
    within(s.thrust, 60e3 * 9.80665, 0.1);
  });

  it('turns on the spot when both thrusters push across', () => {
    const s = new Ship('harbour-tug');
    s.engines(0.4);
    s.aim = -90 * DEG;
    expect(s.until(() => heading(s.q) > 180 * DEG - 0.05, 60)).toBeLessThan(40);
    expect(Math.hypot(s.p.x, s.p.y)).toBeLessThan(2 * 27);
  });
});

describe('what a ship meets', () => {
  it('sits deeper with a load aboard by the water it weighs', () => {
    const s = new Ship('patrol-boat', 160e3 + 8e3);
    s.run(60);
    const sunk = s.hull.massHeight - s.p.z;
    within(sunk, 8e3 / (1025 * s.hull.waterplane), 0.05);
  });

  it('has nothing of the water when she stands on land, and part of it with her bow on the beach', () => {
    const s = new Ship('patrol-boat');
    s.wet = new Uint8Array(s.hull.nx);
    s.engines(0);
    s.step();
    expect(s.v.z).toBeCloseTo(-9.80665 * DT, 9);
    expect(s.share).toBe(0);
    const half = new Ship('patrol-boat');
    half.wet = new Uint8Array(half.hull.nx).fill(1, 0, 5);
    half.step();
    expect(half.share).toBeCloseTo(0.5, 6);
    half.run(1);
    // The afloat stern is held up and the bow falls.
    expect(half.sway().pitch).toBeGreaterThan(0.01);
  });

  it('comes to rest at her waterline when dropped into the sea', () => {
    const s = new Ship('patrol-boat');
    s.p.z += 6;
    s.run(60);
    expect(Math.abs(s.p.z - s.hull.massHeight)).toBeLessThan(0.01);
    expect(Math.abs(s.sway().roll) + Math.abs(s.sway().pitch)).toBeLessThan(1e-3);
  });

  it('drifts before a beam wind that a tug or two could hold', () => {
    const s = new Ship('fleet-carrier');
    s.wind = { x: 25 * KNOT, y: 0, z: 0 };
    s.run(600);
    expect(s.v.x).toBeGreaterThan(0.3);
    expect(s.v.x).toBeLessThan(1.2);
    // And leans away from it.
    expect(deg(s.sway().roll)).toBeGreaterThan(0.05);
    expect(deg(s.sway().roll)).toBeLessThan(1);
  });
});
