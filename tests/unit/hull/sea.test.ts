import { describe, expect, it } from 'vitest';
import { oceanSwellHeight, type SwellComponent } from '@/core/geo/oceanSwell';
import { quat, type Quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { buildHull } from '@/sim/hull/build';
import { answerSwell, levelled, newAnswer, stillWater, swellPose, SwellAnswers, type SwellAnswer, type Swayed } from '@/sim/hull/response';
import { aimSea, newSea } from '@/sim/hull/sea';
import { addSwing, swingFrom } from '@/sim/hull/swing';
import { deg, DT, hullFile, irregularSea, KNOT, SEA_WATER, Ship } from './ship';

const SWELL: SwellComponent[] = [
  { dir: [0.176164367263, -0.574250460737, -0.799501422169], wavelength: 200, amplitude: 0.3526, phase: 0.691 },
  { dir: [-0.027623465092, -0.374006041893, -0.927014792117], wavelength: 150, amplitude: 0.2842, phase: 4.574 },
  { dir: [0.390797901856, -0.735738649651, -0.553141608736], wavelength: 115, amplitude: 0.2329, phase: 2.174 },
  { dir: [0.644520007107, -0.604981687241, 0.467537291071], wavelength: 90, amplitude: 0.1937, phase: 6.058 },
];
const RADIUS = 6371000;
const GRAVITY = 9.82;
const place = (lat: number, lon: number): Vec3 => ({ x: Math.cos(lat * DEG) * Math.cos(lon * DEG), y: Math.cos(lat * DEG) * Math.sin(lon * DEG), z: Math.sin(lat * DEG) });
/** Level, bow `course` degrees from north to east: the vessel's axes to the body-fixed ones. */
function lying(n: Vec3, course: number): { q: Quat; bow: Vec3 } {
  const east = v3.normalize({ x: -n.y, y: n.x, z: 0 });
  const north = v3.cross(n, east);
  const bow = v3.addScaled(v3.scale(north, Math.cos(course * DEG)), east, Math.sin(course * DEG));
  return { q: quat.fromBasis(v3.cross(bow, n), bow, n), bow };
}

const heading = (psi: number): Quat => quat.fromAxisAngle(v3.unitZ(), psi);
/** The deck's corners and middle: bow, stern ramp, both sides, the island's top. */
const deckOf = (s: Ship): Vec3[] => {
  const { length, beam, depth, draught } = s.hull.def.waterline;
  const z = depth - draught;
  return [
    { x: 0, y: length / 2, z },
    { x: 0, y: -length / 2, z },
    { x: beam, y: 0, z },
    { x: -beam, y: 0, z },
    { x: 0.1 * length, y: -0.1 * length, z: 0.16 * length },
  ];
};

describe('the closed form of a ship in a seaway', () => {
  it.each([
    ['head to the sea at 20 knots', 20 * KNOT, 30],
    ['beam to it, stopped', 0, 90],
  ])('is where the stepped fleet carrier is in sea state 5, %s', (_, speed, askew) => {
    const s = new Ship('fleet-carrier');
    s.waves = irregularSea(3.25, 9.7, 12);
    // The sea runs along +x.
    const q = heading((90 + askew) * DEG);
    const bow = quat.rotate(q, v3.unitY());
    s.q = q;
    s.v = v3.scale(bow, speed);
    const answer = answerSwell(s.hull, s.swell(newSea(12), q), speed, newAnswer(12));
    const pose = stillWater();
    const square = { heave: 0, pitch: 0, roll: 0 };
    let moves = 0;
    let n = 0;
    s.run(700, () => {
      // Held on her line, as the closed form has her: what is compared is how she rides.
      const along = v3.scale(bow, speed);
      s.p = { ...v3.scale(along, s.t), z: s.p.z };
      s.v = { ...along, z: s.v.z };
      const now = s.sway();
      s.q = quat.normalize(quat.mul(q, quat.fromRotVec({ x: -now.pitch, y: now.roll, z: 0 })));
      s.w = { ...s.w, z: 0 };
      if (s.t < 400) return;
      swellPose(answer, s.swell(newSea(12), q), pose);
      n++;
      moves += pose.heave ** 2;
      for (const k of ['heave', 'pitch', 'roll'] as const) {
        square[k] += (now[k] - pose[k]) ** 2;
      }
    });
    const apart = (k: 'heave' | 'pitch' | 'roll'): number => Math.sqrt(square[k] / n);
    expect(Math.sqrt(moves / n)).toBeGreaterThan(0.1);
    expect(apart('heave')).toBeLessThan(0.005);
    expect(deg(apart('pitch'))).toBeLessThan(0.01);
    expect(deg(apart('roll'))).toBeLessThan(0.15);
  });
});

/** Farthest any corner of her deck is from where it was heading a tick ago, m. */
function jump(deck: Vec3[], s: Ship, move: () => void): number {
  const at = deck.map((d) => s.deck(d));
  const speed = deck.map((d) => v3.add(s.v, quat.rotate(s.q, v3.cross(s.w, { x: d.x, y: d.y, z: d.z - s.hull.massHeight }))));
  move();
  return Math.max(...deck.map((d, i) => v3.dist(s.deck(d), v3.addScaled(at[i]!, speed[i]!, DT))));
}

describe('a ship left at sea and taken again', () => {
  it.each([
    ['fleet-carrier', 3.25, 9.7],
    ['ramp-carrier', 3.25, 9.7],
    ['light-carrier', 3.25, 9.7],
    ['harbour-tug', 1, 9.7],
    ['patrol-boat', 1, 9.7],
  ])('%s: her deck never jumps a millimetre between two ticks', (name, height, period) => {
    const s = new Ship(name);
    s.waves = irregularSea(height, period, 8);
    s.q = heading(1.2);
    s.run(120);
    const deck = deckOf(s);

    // Left: the anchor holds her where she is, and what she did beside the swell dies away.
    const still = { p: { x: s.p.x, y: s.p.y, z: s.hull.massHeight }, q: levelled(s.q, v3.unitZ()) };
    const sea = newSea(8);
    const answer = answerSwell(s.hull, s.swell(sea, still.q), 0, newAnswer(8));
    const at = (): Swayed => swellPose(answer, s.swell(sea, still.q), stillWater());
    const swing = swingFrom(s.sway(), at());
    const from = s.t;
    s.v = { x: 0, y: 0, z: s.v.z };
    s.w = { x: s.w.x, y: s.w.y, z: 0 };
    let worst = 0;
    let swings = true;
    let gone = Infinity;
    // Until the swing is forgotten and ten seconds more: the tick it is dropped on is one of them.
    while (s.t < Math.min(gone, 400) + from + 10) {
      worst = Math.max(
        worst,
        jump(deck, s, () => {
          s.t += DT;
          const pose = at();
          if (swings) {
            swings = addSwing(s.hull, swing, s.t - from, pose);
            if (!swings) gone = s.t - from;
          }
          s.place(still, v3.zero(), pose);
        }),
      );
    }
    expect(worst).toBeLessThan(0.001);
    expect(gone).toBeLessThan(300);

    // Taken again: she is stepped from where the formula has her.
    worst = 0;
    for (let i = 0; i < 60 / DT; i++) worst = Math.max(worst, jump(deck, s, () => s.step()));
    expect(worst).toBeLessThan(0.001);
  });

  it('meets no jolt in the ticks of the change itself', () => {
    const s = new Ship('fleet-carrier');
    s.waves = irregularSea(3.25, 9.7, 8);
    s.q = heading(0.7);
    s.t = 1234;
    const still = { p: { x: 0, y: 0, z: s.hull.massHeight }, q: s.q };
    const answer = answerSwell(s.hull, s.swell(newSea(8), still.q), 0, newAnswer(8));
    s.place(still, v3.zero(), swellPose(answer, s.swell(newSea(8), still.q), stillWater()));
    const deck = deckOf(s);
    // The step's own acceleration is all that parts her from a straight line.
    expect(jump(deck, s, () => s.step())).toBeLessThan(0.0002);
  });
});

describe('the sea a ship feels', () => {
  it('is the sea that is drawn, from her bow to her stern', () => {
    const n = place(18.95, -155.65);
    const { q } = lying(n, 200);
    const t = 8.3e8 + 0.25;
    const sea = aimSea(newSea(4), SWELL, GRAVITY, RADIUS, n, q, t, 1);
    for (const l of [v3.zero(), { x: 0, y: 158, z: 0 }, { x: 0, y: -158, z: 0 }, { x: 20, y: 60, z: 0 }]) {
      let eta = 0;
      for (let i = 0; i < 4; i++) eta += sea.a[i]! * Math.cos(sea.phase[i]! + sea.kx[i]! * l.x + sea.ky[i]! * l.y + sea.kz[i]! * l.z);
      const drawn = oceanSwellHeight(SWELL, GRAVITY, RADIUS, v3.normalize(v3.addScaled(n, quat.rotate(q, l), 1 / RADIUS)), t);
      expect(Math.abs(eta - drawn)).toBeLessThan(0.001);
    }
  });

  it('moves a carrier by millimetres behind the pier', () => {
    const n = place(18.95, -155.65);
    const { q } = lying(n, 180);
    const { def, mass } = hullFile('fleet-carrier');
    const hull = buildHull(def, { mass }, { density: 1025, gravity: G0 });
    const sea = newSea(4);
    const answer = answerSwell(hull, aimSea(sea, SWELL, GRAVITY, RADIUS, n, q, 0, 1), 0, newAnswer(4));
    let sheltered = 0;
    let open = 0;
    for (let t = 0; t < 600; t += 0.5) {
      const edge = (s: Swayed): number => Math.abs(s.heave) + Math.abs(s.roll) * 20.4;
      sheltered = Math.max(sheltered, edge(swellPose(answer, aimSea(sea, SWELL, GRAVITY, RADIUS, n, q, t, 0.1), stillWater())));
      open = Math.max(open, edge(swellPose(answer, aimSea(sea, SWELL, GRAVITY, RADIUS, n, q, t, 1), stillWater())));
    }
    expect(open).toBeGreaterThan(0.05);
    expect(sheltered).toBeLessThan(0.015);
  });
});

describe('answers kept for a ship under way', () => {
  const { def, mass } = hullFile('fleet-carrier');
  const hull = buildHull(def, { mass }, SEA_WATER);
  /** Around a bend of 1,000 m at 12 knots, across many knots of the table. */
  const bend = (answers: SwellAnswers, i: number, out: SwellAnswer): Swayed => {
    const speed = 12 * KNOT;
    const t = i * DT;
    const psi = (speed * t) / 1000;
    const start = place(18.9, -155.6);
    const { bow, q } = lying(start, 10);
    const right = quat.rotate(q, v3.unitX());
    const n = v3.normalize(v3.addScaled(v3.addScaled(start, bow, (1000 * Math.sin(psi)) / RADIUS), right, (1000 * (1 - Math.cos(psi))) / RADIUS));
    const course = v3.normalize(v3.reject(v3.addScaled(v3.scale(bow, Math.cos(psi)), right, Math.sin(psi)), n));
    answers.at(n, course, speed, out);
    const level = quat.fromBasis(v3.cross(course, n), course, n);
    return swellPose(out, aimSea(newSea(4), SWELL, GRAVITY, RADIUS, n, level, t, 1), stillWater());
  };

  it('carry her round a bend without a jump of her deck', () => {
    const answers = new SwellAnswers(hull, SWELL, GRAVITY, RADIUS);
    const out = newAnswer(4);
    let last = bend(answers, 0, out);
    let worst = 0;
    for (let i = 1; i < 300 / DT; i++) {
      const now = bend(answers, i, out);
      worst = Math.max(worst, Math.abs(now.heave - last.heave - last.heaveRate * DT) + Math.abs(now.pitch - last.pitch - last.pitchRate * DT) * 158 + Math.abs(now.roll - last.roll - last.rollRate * DT) * 38);
      last = now;
    }
    expect(worst).toBeLessThan(0.001);
  });

  it('are the same whoever asks first, and near those worked out for her very course', () => {
    const one = new SwellAnswers(hull, SWELL, GRAVITY, RADIUS);
    const other = new SwellAnswers(hull, SWELL, GRAVITY, RADIUS);
    for (let i = 0; i < 9000; i += 700) bend(one, i, newAnswer(4));
    const a = bend(one, 20000, newAnswer(4));
    expect(bend(other, 20000, newAnswer(4))).toEqual(a);

    const n = place(18.9, -155.6);
    const { bow, q } = lying(n, 33.4);
    const sea = aimSea(newSea(4), SWELL, GRAVITY, RADIUS, n, q, 77, 1);
    const exact = swellPose(answerSwell(hull, sea, 6.1, newAnswer(4)), sea, stillWater());
    const kept = swellPose(one.at(n, bow, 6.1, newAnswer(4)), sea, stillWater());
    expect(Math.abs(kept.heave - exact.heave)).toBeLessThan(0.003);
    expect(Math.abs(deg(kept.pitch - exact.pitch))).toBeLessThan(0.005);
    expect(Math.abs(deg(kept.roll - exact.roll))).toBeLessThan(0.05);
  });
});
