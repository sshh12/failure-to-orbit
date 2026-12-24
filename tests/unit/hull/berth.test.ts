import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { assistAllowed, assistPull, closingSpeed, HARBOUR_ASSIST, turningSpeed } from '@/sim/hull/assist';
import { alongside, mayMoor, type Alongside } from '@/sim/hull/berth';
import { answerSwell, levelled, newAnswer, stillWater, swellPose } from '@/sim/hull/response';
import { newSea } from '@/sim/hull/sea';
import { addSwing, swingFrom } from '@/sim/hull/swing';
import { deg, DT, heading, irregularSea, KNOT, Ship, type Pier } from './ship';

/** A pier of 300 m that runs north and south, its fenders' faces on the line x = 0. */
const PIER: Pier = { a: { x: 0, y: -150, z: 0 }, b: { x: 0, y: 150, z: 0 }, fender: { count: 4, k: 1.1e7, damping: 0.6, max: 6.67e6 } };

interface Berthing {
  ship: Ship;
  lie: Alongside;
  /** Speed towards the pier when the first fender was touched, m/s; hardest press of one, N; seconds until her lines were fast. */
  touched: number;
  took: number;
  pressed: number;
}

/** Brings a ship to the pier with the tugs alone, by the speeds the assist allows. */
function berth(name: string, gap: number, askew: number, pier = PIER): Berthing {
  const s = new Ship(name);
  s.pier = pier;
  s.tugs = true;
  s.waves = irregularSea(1.88, 8.8, 8);
  s.calm = 0.1;
  const half = s.hull.def.waterline.beam / 2;
  s.p = { x: -half - gap, y: 0, z: s.hull.massHeight };
  s.q = quat.fromAxisAngle(v3.unitZ(), askew);
  const lie: Alongside = { fenders: 0, gap: 0, angle: 0 };
  let touched = 0;
  let pressed = 0;
  const took = s.until(() => {
    alongside(s.hull, s.look(), s.pierLine(), pier.fender.count, lie);
    const off = -s.p.x - half;
    const wanted = Math.min(closingSpeed(s.hull, Math.max(0, off - 0.3), HARBOUR_ASSIST), 1.5);
    const angle = heading(s.q);
    const turn = -Math.sign(angle) * turningSpeed(s.hull, Math.max(0, Math.abs(angle) - 0.1 * DEG), HARBOUR_ASSIST);
    s.sideways = clamp(6 * (wanted - s.v.x), -1, 1);
    s.turning = clamp(((turn - s.w.z) / (0.2 * DEG)) * 2, -1, 1);
    const most = Math.max(0, ...s.pressed);
    if (touched === 0 && most > 0) touched = s.v.x;
    pressed = Math.max(pressed, most * pier.fender.k);
    return mayMoor(s.hull, lie, s.motion);
  }, 1200);
  return { ship: s, lie, touched, took, pressed };
}

describe('docking with the harbour\'s tugs', () => {
  it.each([
    ['fleet-carrier', 0],
    ['fleet-carrier', 4],
    ['ramp-carrier', -3],
    ['light-carrier', 3],
  ])('brings the %s from 200 m, %i degrees askew, to the pier in minutes and touches softly', (name, askew) => {
    const { ship, lie, touched, took, pressed } = berth(name, 200, askew * DEG);
    expect(took).toBeLessThan(420);
    expect(lie.fenders).toBeGreaterThanOrEqual(2);
    expect(Math.abs(deg(lie.angle))).toBeLessThan(2);
    // Her lines go fast within a metre; let her come on to the fenders and she still touches them softly.
    ship.sideways = 0.02;
    ship.turning = 0;
    let speed = touched;
    ship.until(() => {
      if (Math.max(0, ...ship.pressed) > 0) speed = Math.max(speed, ship.v.x);
      return Math.max(0, ...ship.pressed) > 0;
    }, 120);
    expect(speed).toBeLessThan(0.15);
    expect(pressed).toBeLessThan(PIER.fender.max);
  });

  it('then holds the carrier so still that the gangway may come down', () => {
    const { ship: s } = berth('fleet-carrier', 60, 0);
    const still = { p: { x: s.p.x, y: s.p.y, z: s.hull.massHeight }, q: levelled(s.q, v3.unitZ()) };
    const sea = newSea(8);
    const answer = answerSwell(s.hull, s.swell(sea, still.q), 0, newAnswer(8));
    const swell = (): ReturnType<typeof stillWater> => swellPose(answer, s.swell(sea, still.q), stillWater());
    const swing = swingFrom(s.sway(), swell());
    const from = s.t;
    const brow = { x: 20.4, y: 0, z: 8.5 };
    const sill = v3.add(still.p, quat.rotate(still.q, { ...brow, z: brow.z - s.hull.massHeight }));
    let moves = 0;
    let first = true;
    let swings = true;
    for (; s.t < from + 600; s.t += DT) {
      const pose = swell();
      swings &&= addSwing(s.hull, swing, s.t - from, pose);
      const was = s.deck(brow);
      s.place(still, v3.zero(), pose);
      if (first) expect(v3.dist(s.deck(brow), was)).toBeLessThan(0.001);
      first = false;
      if (s.t > from + 60) moves = Math.max(moves, v3.dist(s.deck(brow), sill));
    }
    expect(moves).toBeLessThan(0.03);
  });

  it('pushes a ship along at rest by tugs as fast as real ones do', () => {
    const s = new Ship('fleet-carrier');
    s.tugs = true;
    s.sideways = 1;
    const across = s.until(() => s.p.x > 25, 300);
    expect(across).toBeGreaterThan(50);
    expect(across).toBeLessThan(70);
    const turned = new Ship('fleet-carrier');
    turned.tugs = true;
    turned.turning = 1;
    const quarter = turned.until(() => heading(turned.q) > 45 * DEG, 300);
    expect(quarter).toBeGreaterThan(70);
    expect(quarter).toBeLessThan(95);
  });

  it('has no tugs for a ship that goes too fast or is far from any berth, and gentle ones for a boat', () => {
    expect(assistAllowed(2, 500, HARBOUR_ASSIST)).toBe(true);
    expect(assistAllowed(4, 500, HARBOUR_ASSIST)).toBe(false);
    expect(assistAllowed(2, 5000, HARBOUR_ASSIST)).toBe(false);
    const boat = new Ship('patrol-boat');
    expect(assistPull(boat.hull, HARBOUR_ASSIST) / boat.mass).toBeLessThan(0.1);
  });
});

describe('a ship on the fenders', () => {
  it('that drifts on at half a knot is stopped by them and stays off the pier', () => {
    const s = new Ship('fleet-carrier');
    s.pier = PIER;
    const half = s.hull.def.waterline.beam / 2;
    s.p.x = -half - 0.5;
    s.v = { x: 0.5 * KNOT, y: 0.2, z: 0 };
    let nearest = Infinity;
    s.run(60, () => (nearest = Math.min(nearest, -s.p.x - half)));
    // The bodies are more than two metres deep.
    expect(nearest).toBeGreaterThan(-1.5);
    expect(nearest).toBeLessThan(0);
    // They rub her way off, and do not throw her back out.
    expect(s.v.y).toBeLessThan(0.2);
    expect(Math.abs(s.v.x)).toBeLessThan(0.15);
  });

  it('may not make fast while she comes on, still turns, lies askew or has one fender alone', () => {
    const s = new Ship('fleet-carrier');
    s.pier = PIER;
    const lie: Alongside = { fenders: 0, gap: 0, angle: 0 };
    const at = (x: number, y: number, askew: number, speed: number, turning = 0): boolean => {
      s.p = { x: -s.hull.def.waterline.beam / 2 - x, y, z: s.hull.massHeight };
      s.q = quat.fromAxisAngle(v3.unitZ(), askew * DEG);
      s.v = { x: speed, y: 0, z: 0 };
      s.w = { x: 0, y: 0, z: turning * DEG };
      return mayMoor(s.hull, alongside(s.hull, s.look(), s.pierLine(), 4, lie), s.motion);
    };
    expect(at(0.3, 0, 0, 0.05)).toBe(true);
    expect(at(0.3, 0, 180, 0.05)).toBe(true);
    expect(at(0.3, 0, 0, 0.3)).toBe(false);
    // Her middle is at rest and her bow comes on at 0.8 m/s.
    expect(at(0.3, 0, 0, 0, 0.3)).toBe(false);
    expect(at(0.3, 0, 0, 0, -0.3)).toBe(false);
    expect(at(5, 0, 0, 0)).toBe(false);
    expect(at(0.3, 0, 3, 0)).toBe(false);
    expect(at(0.3, 200, 0, 0)).toBe(false);
  });
});
