/** What anybody sees who watches people walk, climb, sit and float: feet that stay where they stand, hands on what they hold, no jerks. */
import { describe, expect, it } from 'vitest';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { BODY, HUMAN_SIZE, LADDER_AHEAD, PIECES, PIECE_SIZE, newHuman, poseHuman, type HumanInput, type HumanSeat, type Piece } from '@/render/shared/human';
import { gaitOf, newGait } from '@/render/shared/human/gait';

const DEG = Math.PI / 180;
const EARTH = 9.81;
const MOON = 1.62;
const FRAME = 1 / 60;

const calm = (over: Partial<HumanInput> = {}): HumanInput => ({
  mode: 'stand', suited: false, v: v3.zero(), moved: v3.zero(), turned: 0, g: EARTH, down: v3.new(0, 0, -1), look: { yaw: 0, pitch: 0 },
  hold: null, path: null, seat: null, reach: null, floor: [0, 0], seed: 5, t: 0, dt: FRAME, ...over,
});

interface Placed { p: Vec3; q: Quat }
const pieceOf = (out: Float32Array, piece: Piece): Placed => {
  const k = PIECES.indexOf(piece) * PIECE_SIZE;
  return { p: v3.new(out[k], out[k + 1], out[k + 2]), q: { x: out[k + 3]!, y: out[k + 4]!, z: out[k + 5]!, w: out[k + 6]! } };
};
const pointOf = (out: Float32Array, piece: Piece, x: number, y: number, z: number): Vec3 => {
  const { p, q } = pieceOf(out, piece);
  return v3.add(p, quat.rotate(q, v3.new(x, y, z)));
};
const palm = (out: Float32Array, side: 'L' | 'R'): Vec3 => pointOf(out, `hand${side}`, 0, 0, -BODY.palm);
/** Heel, and the end of the toe a raised foot stands on. */
const sole = (out: Float32Array, side: 'L' | 'R', end: 'heel' | 'toe'): Vec3 => pointOf(out, `boot${side}`, end === 'heel' ? -BODY.heel : 0.17, 0, -BODY.ankle);

/** Somebody who is drawn at sixty pictures a second. */
function person(seed = 5): { draw(over?: Partial<HumanInput>): Float32Array; probe: Float64Array; struck(): number } {
  const m = newHuman();
  const out = new Float32Array(HUMAN_SIZE);
  let t = 0;
  return {
    probe: m.probe,
    struck: () => m.struck,
    draw(over = {}) {
      const i = calm({ seed, t, ...over });
      if (!over.moved) i.moved = v3.scale(v3.new(i.v.x, i.v.y, 0), i.dt);
      poseHuman(i, m, out);
      t += i.dt;
      return out;
    },
  };
}

/** A way over a floor: where they are, which way they face, how fast they go, picture by picture. */
interface Way { x: number; y: number; facing: number; v: Vec3 }
function strolls(ahead: (t: number) => number, aside: (t: number) => number, turn: (t: number) => number, seconds: number, nudge: (t: number) => number = () => 0): Way[] {
  const way: Way[] = [];
  let x = 0, y = 0, facing = 0;
  for (let n = 0; n < seconds * 60; n++) {
    const t = n * FRAME;
    const v = v3.new(ahead(t), aside(t), 0);
    const c = Math.cos(facing), s = Math.sin(facing);
    x += (c * v.x - s * v.y) * FRAME + nudge(t) * FRAME;
    y += (s * v.x + c * v.y) * FRAME;
    facing += turn(t) * FRAME;
    way.push({ x, y, facing, v });
  }
  return way;
}

const PARENT: Partial<Record<Piece, Piece>> = {
  chest: 'hips', head: 'chest', armL: 'chest', armR: 'chest', foreL: 'armL', foreR: 'armR', thighL: 'hips', thighR: 'hips', shinL: 'thighL', shinR: 'thighR', bootL: 'shinL', bootR: 'shinR',
};

/** Degrees the joint turned that turned the most between two pictures, and which one and when that was. */
function joints(): { see(out: Float32Array, when: number | string): void; angle: number; where: string } {
  const last = new Map<Piece, Quat>();
  const worst = {
    angle: 0, where: '',
    see(out: Float32Array, when: number | string) {
      for (const [piece, parent] of Object.entries(PARENT) as [Piece, Piece][]) {
        const bent = quat.mul(quat.conj(pieceOf(out, parent).q), pieceOf(out, piece).q);
        const angle = last.has(piece) ? quat.angleBetween(last.get(piece)!, bent) / DEG : 0;
        if (angle > worst.angle) {
          worst.angle = angle;
          worst.where = `${piece} at ${typeof when === 'number' ? `${when.toFixed(2)} s` : when}`;
        }
        last.set(piece, bent);
      }
    },
  };
  return worst;
}

interface Walked { slid: number; air: number[]; under: number; hips: number; joint: { angle: number; where: string } }
/** Walks a way and says how far any part of a sole slid while it was on the floor, how high the lower foot was, how low the hips came and how fast a joint turned. */
function tread(way: readonly Way[], over: Partial<HumanInput> | ((n: number) => Partial<HumanInput>) = {}, every = 1): Walked {
  const p = person();
  const last = new Map<string, Vec3>();
  const joint = joints();
  const result = { slid: 0, air: [] as number[], under: 0, hips: 9, joint };
  for (let n = every; n < way.length; n += every) {
    const now = way[n]!, was = way[n - every]!;
    const c = Math.cos(now.facing), s = Math.sin(now.facing);
    const dx = now.x - was.x, dy = now.y - was.y;
    const out = p.draw({ dt: every * FRAME, v: now.v, moved: v3.new(c * dx + s * dy, c * dy - s * dx, 0), turned: now.facing - was.facing, ...(typeof over === 'function' ? over(n) : over) });
    joint.see(out, n * FRAME);
    result.hips = Math.min(result.hips, pieceOf(out, 'hips').p.z);
    let lowest = 9;
    for (const side of ['L', 'R'] as const) {
      for (const end of ['heel', 'toe'] as const) {
        const at = sole(out, side, end);
        lowest = Math.min(lowest, at.z);
        const here = v3.new(now.x + c * at.x - s * at.y, now.y + s * at.x + c * at.y, at.z);
        const before = last.get(side + end);
        if (before && before.z < 1e-4 && here.z < 1e-4) result.slid = Math.max(result.slid, Math.hypot(here.x - before.x, here.y - before.y));
        last.set(side + end, here);
      }
    }
    result.air.push(lowest);
    result.under = Math.max(result.under, -lowest);
  }
  return result;
}

const ramp = (t: number, from: number, to: number, a: number, b: number): number => a + (b - a) * Math.min(1, Math.max(0, (t - from) / (to - from)));

describe('feet', () => {
  it('stay where they stand while somebody walks about a deck in a sea, changes pace, turns, sidesteps and stops', () => {
    const way = strolls(
      (t) => (t < 1 ? 0 : t < 6 ? ramp(t, 1, 1.3, 0, 1.5) : t < 9 ? ramp(t, 6, 6.5, 1.5, 3.4) : t < 12 ? ramp(t, 9, 9.4, 3.4, 0.7) : t < 14 ? ramp(t, 12, 12.2, 0.7, 0) : t < 17 ? -1.1 : 0),
      (t) => (t > 10 && t < 12 ? 0.8 : t > 14 && t < 15 ? 0.6 : 0),
      (t) => (t > 3 && t < 5 ? 1.2 : t > 7 && t < 8.5 ? -1.4 : t > 12.5 && t < 13.5 ? 2.5 : 0.1 * Math.sin(t)),
      19,
      // What a correction adds to the way that is drawn.
      (t) => (t % 2 < 0.15 ? 0.13 : 0),
    );
    const roll = (n: number): Partial<HumanInput> => {
      const a = 0.12 * Math.sin((2 * Math.PI * n) / 600);
      return { down: v3.new(0.5 * Math.sin(a), Math.sin(a), -Math.cos(a)) };
    };
    const { slid, under } = tread(way, roll);
    expect(slid).toBeLessThan(0.002);
    expect(under).toBeLessThan(0.004);
  });

  it('stay where they stand on the Moon, in a suit, and for somebody far away who is drawn fifteen times a second', () => {
    const way = strolls((t) => ramp(t, 0.5, 1, 0, 1.3), () => 0, (t) => 0.5 * Math.sin(t), 10);
    expect(tread(way, { g: MOON, down: v3.new(0, 0, -1), suited: true }).slid).toBeLessThan(0.002);
    expect(tread(way, {}, 4).slid).toBeLessThan(0.002);
  });

  it('stay where they stand in the long bounds of a small moon, ahead, aside and backwards', () => {
    for (const [x, y] of [[1.4, 0], [3.3, 0], [4.5, 0], [-3, 0], [0, 3], [2.3, 2.3]] as const) {
      const way = strolls((t) => ramp(t, 0, 0.5, 0, x), (t) => ramp(t, 0, 0.5, 0, y), () => 0, 14);
      expect(tread(way, { g: 0.35 }).slid, `${x} m/s ahead, ${y} aside`).toBeLessThan(0.002);
    }
  });

  it('carry a walker all the time, and let a runner fly', () => {
    const steady = (speed: number, g: number): number[] => tread(strolls(() => speed, () => 0, () => 0, 10), { g }).air.slice(240);
    expect(Math.max(...steady(1.3, EARTH))).toBeLessThan(0.004);
    const aloft = (heights: number[]): number => heights.filter((z) => z > 0.01).length / heights.length;
    expect(aloft(steady(3.3, EARTH))).toBeGreaterThan(0.15);
    expect(aloft(steady(3.3, MOON))).toBeGreaterThan(0.55);
  });

  it('come to rest under the body after a stop, side by side', () => {
    const p = person();
    let out = p.draw();
    for (let n = 0; n < 240; n++) out = p.draw({ v: v3.new(n < 90 ? 1.5 : 0, 0, 0) });
    const left = pieceOf(out, 'bootL').p, right = pieceOf(out, 'bootR').p;
    expect(Math.abs(left.x)).toBeLessThan(0.08);
    expect(Math.abs(right.x)).toBeLessThan(0.08);
    expect(left.y - right.y).toBeGreaterThan(0.12);
    expect(left.y - right.y).toBeLessThan(0.3);
  });

  it('stand on the stairs, not in them', () => {
    const p = person();
    const stair = (x: number): number => Math.min(8, Math.max(0, Math.floor(x / 0.28) + 1)) * 0.18;
    let x = -1.5, z = 0, deepest = 0, rested = 0;
    for (let n = 0; n < 300; n++) {
      x += FRAME;
      const up = stair(x) - z;
      z += up;
      const floor: [number, number] = [stair(x + p.probe[0]!) - z, stair(x + p.probe[2]!) - z];
      const out = p.draw({ v: v3.new(1, 0, 0), moved: v3.new(FRAME, 0, up), floor });
      for (const side of ['L', 'R'] as const) {
        // With the heel up a boot may lean over the edge of the next stair.
        if (Math.abs(sole(out, side, 'heel').z - sole(out, side, 'toe').z) > 0.03) continue;
        const boot = pieceOf(out, `boot${side}`).p;
        const over = boot.z + z - stair(x + boot.x) - BODY.ankle;
        deepest = Math.max(deepest, -over);
        if (Math.abs(over) < 0.01) rested++;
      }
    }
    expect(rested).toBeGreaterThan(150);
    expect(deepest).toBeLessThan(0.03);
  });

  it('are heard once a step', () => {
    const p = person();
    let steps = 0;
    for (let n = 0; n < 900; n++) {
      p.draw({ v: v3.new(1.22, 0, 0) });
      if (n >= 300) steps += (p.struck() & 1) + (p.struck() >> 1);
    }
    expect(steps / 10).toBeGreaterThan(1.5);
    expect(steps / 10).toBeLessThan(1.75);
  });
});

describe('gaits', () => {
  it('have the steps and strides people were measured with, at one g and at a sixth', () => {
    const seen: [number, number, number, number][] = [
      // speed, weight, steps a second, metres of two steps
      [1.22, EARTH, 1.6, 1.52],
      [1.25, MOON, 1.2, 2.1],
      [3.3, MOON, 1.05, 6.3],
    ];
    for (const [speed, g, rate, stride] of seen) {
      const q = gaitOf(speed, g, false, newGait());
      expect(q.rate / rate).toBeGreaterThan(0.93);
      expect(q.rate / rate).toBeLessThan(1.07);
      expect(q.stride / stride).toBeGreaterThan(0.9);
      expect(q.stride / stride).toBeLessThan(1.1);
    }
  });

  it('leave the body to gravity between two steps', () => {
    const p = person();
    const heights: number[] = [];
    for (let n = 0; n < 900; n++) heights.push(pieceOf(p.draw({ v: v3.new(3.3, 0, 0), g: MOON }), 'hips').p.z);
    const pull = heights.slice(600).map((_z, k) => (heights[600 + k - 1]! + heights[600 + k + 1]! - 2 * heights[600 + k]!) * 3600).slice(0, -1);
    const falling = pull.filter((a) => Math.abs(a + MOON) < 0.15).length / pull.length;
    expect(falling).toBeGreaterThan(0.6);
    expect(Math.max(...heights.slice(600)) - Math.min(...heights.slice(600))).toBeGreaterThan(0.08);
  });
});

describe('hands', () => {
  const near = (a: Vec3, b: Vec3): number => v3.dist(a, b);

  it('are on the rungs, two feet and at least one hand at a time, up and down', () => {
    for (const rung of [0.25, 0.3, 0.33]) {
      const p = person();
      let holding = 0, pictures = 0;
      for (let n = 0; n < 600; n++) {
        const t = n * FRAME;
        const s = 1 + (t < 5 ? 0.9 * t : 4.5 - 1.3 * (t - 5));
        const out = p.draw({ mode: 'ladder', floor: null, hold: { rung, s, rail: null } });
        if (n < 40) continue;
        const onRung = (at: Vec3): boolean => Math.abs(at.x - LADDER_AHEAD) < 0.01 && Math.abs((at.z + s) / rung - Math.round((at.z + s) / rung)) * rung < 0.01;
        const hands = (['L', 'R'] as const).filter((side) => onRung(palm(out, side))).length;
        const feet = (['L', 'R'] as const).filter((side) => onRung(pointOf(out, `boot${side}`, BODY.ball, 0, -BODY.ankle))).length;
        expect(hands).toBeGreaterThanOrEqual(1);
        expect(feet).toBeGreaterThanOrEqual(1);
        holding += hands + feet;
        pictures++;
      }
      expect(holding / pictures).toBeGreaterThan(2.2);
    }
  });

  it('are on the grips of every seat, and feet on its pedals', () => {
    const pair = (x: number, y: number, z: number): [Vec3, Vec3] => [v3.new(x, y, z), v3.new(x, -y, z)];
    const seats: HumanSeat[] = [
      { pose: 'sit', back: 0.3, hands: pair(0.45, 0.17, 0.4), feet: pair(0.78, 0.12, -0.2) },
      { pose: 'sit', back: 0.31, hands: [v3.new(0.3, 0.32, 0.12), v3.new(0.32, -0.3, 0.14)], feet: pair(0.8, 0.12, -0.12) },
      { pose: 'sit', back: 0, hands: pair(0.62, 0.3, 0.3), feet: pair(0.45, 0.12, -0.5) },
      { pose: 'sit', back: 1.2, hands: pair(0.12, 0.28, 0.12), feet: pair(0.45, 0.12, 0.3) },
      { pose: 'stand', back: 0, hands: pair(0.4, 0.28, 0.1), feet: null },
    ];
    for (const seat of seats) {
      const p = person();
      let out = p.draw();
      for (let n = 0; n < 60; n++) out = p.draw({ mode: 'station', floor: null, seat, look: { yaw: 0.8 * Math.sin(n), pitch: 0.2 } });
      expect(near(palm(out, 'L'), seat.hands![0])).toBeLessThan(0.01);
      expect(near(palm(out, 'R'), seat.hands![1])).toBeLessThan(0.01);
      if (!seat.feet) continue;
      expect(near(pointOf(out, 'bootL', BODY.ball, 0, -BODY.ankle), seat.feet[0])).toBeLessThan(0.02);
      expect(near(pointOf(out, 'bootR', BODY.ball, 0, -BODY.ankle), seat.feet[1])).toBeLessThan(0.02);
    }
  });

  it('go along a rail, and to a button and back', () => {
    const rail = { at: v3.new(0.4, 0, 0.35), along: v3.new(0, 0, 1) };
    const p = person();
    for (let n = 0; n < 240; n++) {
      const out = p.draw({ mode: 'ladder', g: 0, floor: null, hold: { rung: 0.35, s: 0.6 * n * FRAME, rail } });
      if (n < 40) continue;
      expect((['L', 'R'] as const).some((side) => Math.hypot(palm(out, side).x - 0.4, palm(out, side).y) < 0.01)).toBe(true);
    }
    const button = v3.new(0.45, -0.25, 1.25);
    const q = person();
    for (let n = 0; n < 30; n++) q.draw();
    let out = q.draw();
    for (let n = 0; n < 20; n++) out = q.draw({ reach: button });
    expect(near(palm(out, 'R'), button)).toBeLessThan(0.01);
    for (let n = 0; n < 30; n++) out = q.draw();
    expect(palm(out, 'R').z).toBeLessThan(0.95);
  });
});

/** A day of somebody's life in forty seconds: everything a player can do, one thing after the other. */
function aDay(seed: number, see: (out: Float32Array, t: number) => void): void {
  const p = person(seed);
  const seat: HumanSeat = { pose: 'sit', back: 0.3, hands: [v3.new(0.45, 0.17, 0.4), v3.new(0.45, -0.17, 0.4)], feet: [v3.new(0.78, 0.12, -0.2), v3.new(0.78, -0.12, -0.2)] };
  let t = 0;
  const go = (seconds: number, over: (u: number, t: number) => Partial<HumanInput>): void => {
    for (let n = 0; n < seconds * 60; n++, t += FRAME) see(p.draw(over(n / (seconds * 60), n * FRAME)), t);
  };
  go(1, () => ({}));
  go(2, (_u, s) => ({ v: v3.new(Math.min(1.5, 9 * s), 0, 0) }));
  go(2, (_u, s) => ({ v: v3.new(Math.min(3.5, 1.5 + 9 * s), 0, 0), turned: 1.5 * FRAME }));
  go(0.55, (_u, s) => ({ mode: 'air', floor: null, v: v3.new(3.4, 0, 2.7 - EARTH * s) }));
  go(1, () => ({ v: v3.new(3, 0, 0) }));
  go(1.5, (_u, s) => ({ v: v3.new(Math.max(0, 3 - 9 * s), 0, 0) }));
  go(1, () => ({ turned: 3 * FRAME }));
  go(1.5, () => ({ v: v3.new(0, 1.2, 0) }));
  go(1.5, () => ({ v: v3.new(-1, 0, 0) }));
  go(3, (_u, s) => ({ mode: 'ladder', floor: null, hold: { rung: 0.3, s: 0.9 * s, rail: null } }));
  go(1, () => ({ reach: v3.new(0.5, 0.2, 1.2) }));
  go(3, (u) => ({ mode: 'path', path: { u }, seat, v: v3.new(1, 0, 0) }));
  go(1.5, (_u, s) => ({ mode: 'station', floor: null, seat, look: { yaw: Math.sin(3 * s), pitch: 0 } }));
  go(2, (u) => ({ mode: 'path', path: { u: 1 - u }, seat, v: v3.new(1, 0, 0) }));
  go(1, () => ({}));
  go(2, () => ({ mode: 'float', floor: null, g: 0, down: v3.zero(), v: v3.new(0.8, 0, 0) }));
  go(2, (_u, s) => ({ mode: 'ladder', floor: null, g: 0, down: v3.zero(), hold: { rung: 0.35, s: 0.6 * s, rail: { at: v3.new(0.4, 0, 0.3), along: v3.new(0, 0, 1) } } }));
  go(1, () => ({ g: MOON, suited: true }));
  go(3, () => ({ g: MOON, suited: true, v: v3.new(1.3, 0, 0) }));
  go(3, (_u, s) => ({ mode: 'swim', floor: null, v: v3.new(Math.min(1, s), 0, 0) }));
  go(1, () => ({}));
}

describe('a body', () => {
  it('never comes apart, whatever it does', () => {
    const ends: [Piece, Vec3, Piece][] = [
      ['armL', v3.new(0, 0, -BODY.upper), 'foreL'], ['armR', v3.new(0, 0, -BODY.upper), 'foreR'], ['foreL', v3.new(0, 0, -BODY.fore), 'handL'], ['foreR', v3.new(0, 0, -BODY.fore), 'handR'],
      ['thighL', v3.new(0, 0, -BODY.thigh), 'shinL'], ['thighR', v3.new(0, 0, -BODY.thigh), 'shinR'], ['shinL', v3.new(0, 0, -BODY.shin), 'bootL'], ['shinR', v3.new(0, 0, -BODY.shin), 'bootR'],
      ['hips', v3.new(0, BODY.hipY, 0), 'thighL'], ['hips', v3.new(0, -BODY.hipY, 0), 'thighR'], ['chest', v3.new(0, 0, BODY.neck), 'head'],
      ['chest', v3.new(BODY.shoulderX, BODY.shoulderY, BODY.shoulderZ), 'armL'], ['chest', v3.new(BODY.shoulderX, -BODY.shoulderY, BODY.shoulderZ), 'armR'],
    ];
    let gap = 0;
    aDay(5, (out) => {
      for (const [piece, end, next] of ends) gap = Math.max(gap, v3.dist(pointOf(out, piece, end.x, end.y, end.z), pieceOf(out, next).p));
      expect(out.every(Number.isFinite)).toBe(true);
    });
    expect(gap).toBeLessThan(1e-5);
  });

  it('moves without a jerk from one thing to the next', () => {
    for (const seed of [5, 11]) {
      const worst = joints();
      aDay(seed, (out, t) => worst.see(out, t));
      expect(worst.angle, worst.where).toBeLessThan(25);
    }
  });

  it('goes up and down stairs without a jerk, at a walk and at a run', () => {
    const rise = 0.18, run = 0.28, stairs = 12;
    for (const [speed, hips, boots] of [[1.5, 0.06, 0.12], [3.5, 0.11, 0.17]] as const) {
      for (const way of [1, -1]) {
        for (let start = 0; start < 8; start++) {
          const stair = (x: number): number => way * rise * Math.min(stairs, Math.max(0, Math.floor(x / run) + 1));
          // Whoever is moved over them is held up by a ball, thirty times a second; the pictures between lie between.
          const held = (x: number): number => {
            let z = -99;
            for (let k = -10; k <= 10; k++) z = Math.max(z, stair(x + 0.01 * k) + Math.sqrt(0.0101 - (0.01 * k) ** 2) - 0.1);
            return z;
          };
          const soles = (n: number, from: number): number => {
            const at = (k: number): number => held(from + (k * speed) / 30);
            const k = Math.floor(n / 2);
            return n % 2 ? (at(k) + at(k + 1)) / 2 : at(k);
          };
          const p = person();
          const joint = joints();
          const from = -2.004 - 0.17 * start;
          let z = 0, lowest = 9;
          let were: number[] | null = null;
          const jumps = [0, 0, 0];
          for (let n = 1; from + n * speed * FRAME < stairs * run + 1.5; n++) {
            const x = from + n * speed * FRAME;
            const up = soles(n, from) - z;
            z += up;
            const out = p.draw({ v: v3.new(speed, 0, 0), moved: v3.new(speed * FRAME, 0, up), floor: [stair(x + p.probe[0]!) - z, stair(x + p.probe[2]!) - z] });
            joint.see(out, `${speed} m/s ${way > 0 ? 'up' : 'down'}, ${x.toFixed(2)} m`);
            const now = (['hips', 'bootL', 'bootR'] as const).map((piece) => pieceOf(out, piece).p.z + z);
            for (const k of [0, 1, 2]) jumps[k] = Math.max(jumps[k]!, Math.abs(now[k]! - (were ?? now)[k]!));
            lowest = Math.min(lowest, now[0]! - Math.min(now[1]!, now[2]!));
            were = now;
          }
          const what = `${speed} m/s ${way > 0 ? 'up' : 'down'}`;
          expect(jumps[0], `hips, ${what}`).toBeLessThan(hips);
          expect(Math.max(jumps[1]!, jumps[2]!), `boots, ${what}`).toBeLessThan(boots);
          expect(joint.angle, joint.where).toBeLessThan(25);
          expect(lowest).toBeGreaterThan(0.45);
        }
      }
    }
  });

  it('comes to a stop on the Moon without a jerk and without going down on its knees', () => {
    for (const [speed, suited] of [[2.8, true], [1.2, true], [3, false]] as const) {
      for (let phase = 0; phase < 24; phase++) {
        const stops = 4 + phase * 0.09;
        const way = strolls((t) => Math.max(0, Math.min(speed, 1.3 * t, speed - 1.3 * (t - stops))), () => 0, () => 0, stops + 4);
        const { joint, hips, slid } = tread(way, { g: MOON, suited });
        expect(joint.angle, `from ${speed} m/s, ${joint.where}`).toBeLessThan(25);
        expect(hips, `from ${speed} m/s after ${stops.toFixed(2)} s`).toBeGreaterThan(0.74);
        expect(slid).toBeLessThan(0.003);
      }
    }
  });

  it('is whirled round by a flick of the mouse without a jerk, and its soles do not slide', () => {
    for (const speed of [0, 1.5, 3.5]) {
      for (const [degrees, seconds] of [[90, 0.1], [180, 0.15], [360, 0.6]] as const) {
        for (let phase = 0; phase < 8; phase++) {
          const from = 3 + 0.07 * phase, frames = Math.round(seconds * 60);
          // Whoever keeps their key down goes where they look.
          const way = strolls(() => speed, () => 0, (t) => (t > from && t < from + (frames - 0.5) * FRAME ? (degrees * DEG) / seconds : 0), from + 2);
          const { joint, slid, hips } = tread(way);
          const what = `${degrees} degrees at ${speed} m/s`;
          expect(joint.angle, `${what}, ${joint.where}`).toBeLessThan(25);
          expect(slid, what).toBeLessThan(0.002);
          expect(hips, what).toBeGreaterThan(0.65);
        }
      }
    }
  });

  it('takes hold of a ladder anywhere and slides down it without a jerk', () => {
    const comes: Record<string, Partial<HumanInput>> = {
      stands: {}, walks: { v: v3.new(1.5, 0, 0) }, falls: { mode: 'air', floor: null, v: v3.new(1, 0, -3) }, 'comes over the edge': { mode: 'path', path: { u: 0.9 }, v: v3.new(0.8, 0, 0) },
    };
    for (const [how, before] of Object.entries(comes)) {
      for (const start of [0, 0.1, 0.3, 0.5, 1, 5.2]) {
        for (const speed of [0.9, -1.3, -3]) {
          const p = person();
          const joint = joints();
          for (let n = 0; n < 240; n++) {
            const s = start + (n - 100) * FRAME * speed;
            const out = p.draw(n < 100 ? before : { mode: 'ladder', floor: null, hold: { rung: 0.3, s, rail: null } });
            if (n > 0) joint.see(out, `${((n - 100) * FRAME).toFixed(2)} s`);
          }
          expect(joint.angle, `${how}, from ${start} m at ${speed} m/s, ${joint.where}`).toBeLessThan(25);
        }
      }
    }
  });

  it('holds still while time does', () => {
    const p = person();
    for (let n = 0; n < 100; n++) p.draw({ v: v3.new(1.4, 0, 0) });
    const before = Float32Array.from(p.draw({ v: v3.new(1.4, 0, 0), dt: 0 }));
    expect(p.draw({ v: v3.new(1.4, 0, 0), dt: 0 })).toEqual(before);
  });

  it('leans against the roll of a deck and stands upright again', () => {
    const p = person();
    const side = v3.normalize(v3.new(0, 0.17, -1));
    let out = p.draw();
    for (let n = 0; n < 60; n++) out = p.draw({ down: side });
    const head = pieceOf(out, 'head').p;
    expect(head.y).toBeLessThan(-0.15);
    for (let n = 0; n < 90; n++) out = p.draw();
    expect(Math.abs(pieceOf(out, 'head').p.y)).toBeLessThan(0.07);
  });

  it('is never quite still, and no two people do it alike', () => {
    const one = person(1), two = person(2);
    let least = 9, most = -9, apart = 0;
    for (let n = 0; n < 1200; n++) {
      const a = pieceOf(one.draw(), 'head').p, b = pieceOf(two.draw(), 'head').p;
      least = Math.min(least, a.y);
      most = Math.max(most, a.y);
      apart = Math.max(apart, v3.dist(a, b));
    }
    expect(most - least).toBeGreaterThan(0.01);
    expect(most - least).toBeLessThan(0.15);
    expect(apart).toBeGreaterThan(0.01);
  });

  it('lies on the floor when it was knocked over, not in it', () => {
    for (const suited of [false, true]) {
      for (const way of [1, -1]) {
        const p = person();
        let out = p.draw();
        for (let n = 0; n < 120; n++) out = p.draw({ mode: 'down', suited, down: v3.normalize(v3.new(way, 0, -0.5)) });
        for (const piece of PIECES) {
          if (piece === 'pack' && !suited) continue;
          const { p: at } = pieceOf(out, piece);
          expect(at.z, piece).toBeGreaterThan(piece === 'pack' ? 0.12 : 0.03);
          expect(at.z, piece).toBeLessThan(0.5);
        }
        expect(Math.sign(pieceOf(out, 'head').p.x)).toBe(way);
      }
    }
  });
});
