/** People on their feet: floors, stairs, walls, jumps, falls, lifts, and decks that move under them. */
import { describe, expect, it } from 'vitest';
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { SurfaceDef } from '@/core/contracts/defs';
import type { Person, PersonRules, SuitDef } from '@/core/contracts/person';
import { fakeFrames, type FakeFrame } from '@/core/fakes/frames';
import { fakeSupport, still, type FakeBox } from '@/core/fakes/support';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { handOver, placeIn, speedIn } from '@/sim/person/frames';
import { facing, headingOf } from '@/sim/person/heading';
import { stepPerson } from '@/sim/person/step';
import type { BodyInput, PersonEvents, PersonWorld } from '@/sim/person/stride';
import { sinCos, stepsOf } from '@/sim/person/turns';

const DT = 1 / 30;
const EARTH = 9.81;
const MOON = 1.62;
const DEG = Math.PI / 180;

const RULES: PersonRules = {
  profile: 'body',
  size: { r: 0.28, h: 1.8, step: 0.4, slope: 50, mass: 80, eye: 1.68, afloat: 0.35 },
  speed: { walk: 1.5, run: 3.5, sprint: 5.5, duck: 0.8, jump: 2.7, airSteer: 0.5, coyote: 0.12, snap: 0.35 },
  low: { below: 3, walk: 1.5, run: 3 },
  weight: { stand: 0.4, letGo: 0.25, upWithin: 30, upRate: 180 },
  sway: { lean: 0.12, noRun: 0.25, push: 0.5, mean: 0.3, downG: 2.5, downFor: 1, rail: 0.7 },
  fall: { fine: 6.5, hurt: 9, down: 13, waterTimes: 2 },
  ladder: { up: 0.9, down: 1.3, slide: 3, letGoG: 3 },
  path: { start: 0.5, speed: 1.2, hurry: 2, turning: 20 },
  sit: {},
  reach: { hand: 2, slack: 0.3 },
  float: { speed: 0.8, push: 1.5, near: 0.7, anywhere: 0.3 },
  swim: { speed: 1, accel: 1.5, depth: 1.2 },
  tether: { length: 30, pull: 0.05 },
  edge: { drop: 1.5, ahead: 0.35 },
  rescue: { after: 60, mark: 'overboard' },
  down: { still: 0.3, for: 1.5 },
  wake: 1,
  outOfSight: 120,
  energy: { still: 120, walk: 270, run: 450, o2PerKJ: 0.071e-3 },
};
const SUIT: SuitDef = { id: 'heavy', kind: 'suit', look: '', mass: 96, r: 0.4, h: 1.95, afloat: 0.45, step: 0.3, slope: 35, speed: { walk: 1.2, run: 2.8, jump: 1.2, climb: 0.4 }, o2: 1, pack: 0, packAccel: 0, on: 1 };
const surface = (friction: number): SurfaceDef => ({ id: '', name: '', friction, rollingResistance: 0, look: 'natural', frictionWet: friction / 2, slide: 1, sound: '', dust: null });
const SURFACES = [surface(0.8), surface(0.15)];

const EARTHLY: FrameRef = { kind: 'body', body: 'rock' };
const part = (craft: string, name = 'hull'): FrameRef => ({ kind: 'part', craft, part: name });
const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };

const newPerson = (p: Partial<Person> = {}): Person => ({
  id: 'p', account: 'a', frame: EARTHLY, mode: 'stand', p: v3.zero(), v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...p,
});

interface Scene extends PersonWorld {
  frames: PersonWorld['frames'] & { t: number };
}
/** Boxes that ride in frames over a flat floor at height 0, under a plain weight along -Z. On the still ground a person at heading 0 looks along +X. */
function scene(o: { g?: number; frames?: FakeFrame[]; boxes?: FakeBox[]; floor?: boolean; water?: number } = {}): Scene {
  const frames = fakeFrames([still(EARTHLY), ...(o.frames ?? [])]);
  return {
    body: 'rock',
    frames,
    support: fakeSupport(frames, o.boxes ?? [], o.floor === false ? null : { body: 'rock', surface: 0, water: o.water ?? 0 }),
    gravity: () => v3.new(0, 0, -(o.g ?? EARTH)),
    surfaces: SURFACES,
    gear: () => SUIT,
    room: () => null,
    thing: () => null,
    others: () => [],
    outside: () => 0,
    craftAt: () => null,
    height: () => ({ ground: 1, air: true }),
  };
}
const box = (at: [number, number, number], half: [number, number, number], turn?: ReturnType<typeof quat.identity>, frame: FrameRef = EARTHLY, surf = 0): FakeBox => ({ frame, at: v3.fromTuple(at), half: v3.fromTuple(half), surface: surf, ...(turn ? { turn } : {}) });
const yaw = (a: number) => quat.fromAxisAngle(v3.unitZ(), a);

/** Steps for `t` seconds; the clock stands at the end of the last step. */
function run(w: Scene, p: Person, input: Partial<BodyInput>, t: number, each?: (e: PersonEvents, i: number) => void): void {
  for (let i = 0; i < Math.round(t / DT); i++) {
    w.frames.t += DT;
    // The fake's clock is the start of a tick; a step looks back 12 sub-steps and ends 4 ahead.
    w.frames.t -= 4 / 480;
    const e = stepPerson(p, { ...IDLE, turn: p.seenTurn, tilt: p.seenTilt, ...input }, w, RULES, DT);
    w.frames.t += 4 / 480;
    each?.(e, i);
  }
}
/** Stick for a level direction of the island axes, on the ground at heading 0. */
const towards = (x: number, y: number, more: Partial<BodyInput> = {}): Partial<BodyInput> => ({ moveY: x, moveX: -y, ...more });
const WALK = 1.5;
const stateOf = (p: Person) => JSON.stringify(p);

/** Where a person is and how they move, in island axes at the end of the last step. */
function inIsland(w: Scene, p: Person): { x: Vec3; v: Vec3; ahead: Vec3; f: FrameState } {
  w.frames.t -= 4 / 480;
  const f = w.frames.at(p.frame, 4)!;
  w.frames.t += 4 / 480;
  return { x: placeIn(f, p.p), v: speedIn(f, p.p, p.v), ahead: quat.rotate(f.r, facing(p)), f };
}

describe('on foot', () => {
  it('walks at walking pace, stops, and then stands without creeping', () => {
    const w = scene();
    const p = newPerson({ p: v3.new(0, 0, 0.5), mode: 'air' });
    run(w, p, {}, 1);
    expect(p.mode).toBe('stand');
    expect(p.p.z).toBeCloseTo(0, 9);
    run(w, p, towards(1, 0), 3);
    expect(p.p.x).toBeCloseTo(3 * WALK, 0);
    expect(p.v.x).toBeCloseTo(WALK, 9);
    run(w, p, {}, 1);
    const at = stateOf(p);
    run(w, p, {}, 60);
    expect(stateOf(p)).toBe(at);
  });

  it('takes longer to stop where people weigh less, and on ice', () => {
    const stop = (g: number, surf: number): number => {
      const w = scene({ g, boxes: [box([0, 0, -0.5], [500, 50, 0.501], undefined, EARTHLY, surf)] });
      const p = newPerson({ v: v3.new(3.3, 0, 0) });
      run(w, p, {}, 25);
      expect(Math.abs(p.v.x)).toBeLessThan(1e-9);
      return p.p.x;
    };
    // v^2 / (2 mu g), and half a step of the braking.
    for (const [g, surf, mu] of [[EARTH, 0, 0.8], [MOON, 0, 0.8], [EARTH, 1, 0.15]] as const) {
      const d = 3.3 ** 2 / (2 * mu * g);
      expect(Math.abs(stop(g, surf) - d)).toBeLessThan(3.3 * DT);
    }
  });

  it('gets from a run to a sprint in some seconds, and not in a bend', () => {
    const w = scene();
    const p = newPerson();
    run(w, p, towards(1, 0, { run: true }), 1);
    expect(p.v.x).toBeLessThan(4.5);
    run(w, p, towards(1, 0, { run: true }), 4);
    expect(p.v.x).toBeCloseTo(5.5, 6);
    run(w, p, towards(0, 1, { run: true }), 1);
    expect(Math.hypot(p.v.x, p.v.y)).toBeLessThan(4.5);
  });

  it('climbs stairs and comes down them without leaving the steps', () => {
    const boxes = Array.from({ length: 15 }, (_, i) => box([2.125 + 0.25 * i, 0, (0.19 * (i + 1)) / 2], [0.125, 1, (0.19 * (i + 1)) / 2]));
    boxes.push(box([7.75, 0, (0.19 * 15) / 2], [2, 1, (0.19 * 15) / 2]));
    const w = scene({ boxes });
    const p = newPerson();
    let air = 0;
    const count = (): void => void (p.mode === 'stand' || air++);
    run(w, p, towards(1, 0), 5, count);
    expect(p.p.z).toBeCloseTo(2.85, 3);
    run(w, p, towards(-1, 0), 5, count);
    expect(p.p.z).toBeCloseTo(0, 3);
    expect(p.p.x).toBeLessThan(1.5);
    expect(air).toBe(0);
  });

  it.each([10, 30, 45])('walks up a slope of %i degrees', (deg) => {
    const { p, air } = uphill(deg);
    expect(p.p.x).toBeGreaterThan(3);
    // A sole on a slope touches with its rim: up to 4 cm over the line of the slope at 45 degrees.
    expect(p.p.z - (p.p.x - 1) * Math.tan(deg * DEG)).toBeGreaterThan(-0.005);
    expect(p.p.z - (p.p.x - 1) * Math.tan(deg * DEG)).toBeLessThan(0.05);
    expect(air).toBe(0);
  });
  it.each([55, 70])('does not walk up a slope of %i degrees, and stays on the feet before it', (deg) => {
    const { p, air } = uphill(deg);
    expect(p.p.x).toBeLessThan(1.3);
    expect(p.p.z).toBeLessThan(0.1);
    expect(air).toBe(0);
  });
  function uphill(deg: number): { p: Person; air: number } {
    const a = deg * DEG;
    const turn = quat.fromAxisAngle(v3.unitY(), -a);
    const mid = v3.add(v3.new(1, 0, 0), quat.rotate(turn, v3.new(4, 0, -0.5)));
    const w = scene({ boxes: [box([mid.x, 0, mid.z], [4, 1, 0.5], turn)] });
    const p = newPerson({ p: v3.new(-1, 0, 0) });
    let air = 0;
    run(w, p, towards(1, 0), 3.4, () => void (p.mode === 'stand' || air++));
    return { p, air };
  }

  it('walks along a bank too steep to climb when it is met aslant', () => {
    const turn = quat.fromAxisAngle(v3.unitY(), -60 * DEG);
    const mid = v3.add(v3.new(1, 0, 0), quat.rotate(turn, v3.new(4, 0, -0.5)));
    const p = newPerson();
    run(scene({ boxes: [box([mid.x, 0, mid.z], [4, 30, 0.5], turn)] }), p, towards(0.7, 0.7), 10);
    expect(p.p.x).toBeLessThan(1.2);
    expect(p.p.y).toBeGreaterThan(8);
    expect(p.p.z).toBeLessThan(0.1);
  });

  it.each([[0.2, true], [0.35, true], [0.45, true], [0.6, false]])('a kerb of %f m is stepped on: %s', (h, up) => {
    const w = scene({ boxes: [box([2, 0, h / 2], [0.5, 1, h / 2])] });
    const p = newPerson();
    run(w, p, towards(1, 0), 1.4);
    expect(p.p.z).toBeCloseTo(up ? h : 0, 3);
    if (!up) expect(p.p.x).toBeLessThan(1.5 - 0.25);
  });

  it('is stopped by a corner without a tremble, and slides along one wall', () => {
    const w = scene({ boxes: [box([2, 0, 1.5], [0.1, 5, 1.5]), box([0, 3, 1.5], [5, 0.1, 1.5])] });
    const p = newPerson();
    run(w, p, towards(0.7, 0.7), 2.5);
    expect(p.p.x).toBeCloseTo(1.62, 2);
    expect(p.p.y).toBeGreaterThan(2.2);
    run(w, p, towards(0.7, 0.7), 3);
    const at = v3.clone(p.p);
    run(w, p, towards(0.7, 0.7), 1, () => expect(v3.dist(p.p, at)).toBeLessThan(1e-3));
    expect(p.p.y).toBeCloseTo(2.62, 2);
  });

  it('is stopped by a beam at the height of the brow, and does not get under it', () => {
    const w = scene({ boxes: [box([3, 0, 2.2], [1, 2, 0.5])] });
    const p = newPerson();
    run(w, p, towards(1, 0), 3);
    expect(p.p.x).toBeLessThan(2);
    expect(p.p.z).toBeCloseTo(0, 6);
    run(w, p, towards(-1, 0), 1);
    expect(p.p.x).toBeLessThan(0.7);
  });

  it('wades slower the deeper the water', () => {
    const p = newPerson();
    run(scene({ water: 0.6 }), p, towards(1, 0), 2);
    expect(p.v.x).toBeCloseTo(WALK * 0.7, 6);
  });

  it('takes smaller steps up in a stiff suit', () => {
    const climb = (suit: string | null): number => {
      const p = newPerson();
      p.body.suit = suit;
      run(scene({ boxes: [box([2, 0, 0.19], [0.5, 1, 0.19])] }), p, towards(1, 0), 1.6);
      return p.p.z;
    };
    expect(climb(null)).toBeCloseTo(0.38, 3);
    expect(climb('heavy')).toBeCloseTo(0, 3);
  });

  it.each([['in one place', v3.new(0.1, 0.05, 0)], ['on the very same spot', v3.zero()]])('two people %s walk apart by themselves', (_name, at) => {
    const w = scene();
    const a = newPerson();
    const b = newPerson({ id: 'q', p: at });
    together(w, a, {}, b, {}, 1.4);
    expect(v3.dist(a.p, b.p)).toBeGreaterThan(0.45);
    expect(v3.dist(a.p, b.p)).toBeLessThan(0.7);
  });
});

/** Two people who see each other. */
function together(w: Scene, a: Person, ia: Partial<BodyInput>, b: Person, ib: Partial<BodyInput>, t: number): void {
  for (let i = 0; i < Math.round(t / DT); i++) {
    const [sa, sb] = [{ id: a.id, p: v3.clone(a.p) }, { id: b.id, p: v3.clone(b.p) }];
    run({ ...w, others: () => [sb] }, a, ia, DT);
    run({ ...w, others: () => [sa] }, b, ib, DT);
  }
}

describe('looking about', () => {
  it('turns clockwise like a compass, and a whole turn of the hand comes back to where it was', () => {
    const w = scene();
    const p = newPerson();
    expect(facing(p).x).toBeCloseTo(1, 12);
    run(w, p, { turn: 16384 }, DT);
    expect(facing(p).y).toBeCloseTo(-1, 12);
    run(w, p, { turn: 65536 }, DT);
    expect(facing(p).x).toBeCloseTo(1, 12);
  });

  it('walks where it looks', () => {
    const w = scene();
    const p = newPerson();
    run(w, p, { turn: 8192, moveY: 1 }, 2);
    expect(p.p.y / p.p.x).toBeCloseTo(-1, 9);
  });

  it('looks no further than straight up, and comes down from there at once', () => {
    const w = scene();
    const p = newPerson();
    for (let i = 1; i <= 6; i++) run(w, p, { tilt: 5000 * i }, DT);
    expect(p.pitch).toBe(32767);
    run(w, p, { tilt: 30000 - 100 }, DT);
    expect(p.pitch).toBe(32767 - 200);
  });

  it('has sines and directions good to a thousandth of a step', () => {
    const out = { s: 0, c: 0 };
    for (let h = 0; h < 65536; h += 7) {
      sinCos(h, out);
      expect(Math.abs(out.s - Math.sin((h * 2 * Math.PI) / 65536))).toBeLessThan(1e-8);
      expect(Math.abs(out.c - Math.cos((h * 2 * Math.PI) / 65536))).toBeLessThan(1e-8);
      expect(stepsOf(out.s * 3, out.c * 3)).toBe(h);
    }
  });
});

describe('edges', () => {
  const roof = (g: number) => scene({ g, boxes: [box([0, 0, 5], [4, 4, 5])] });

  it.each([['on Earth', EARTH], ['on the Moon', MOON]])('a walk ends at the edge of a roof, %s', (_name, g) => {
    const w = roof(g);
    const p = newPerson({ p: v3.new(0, 0, 10) });
    run(w, p, towards(1, 0), 8);
    expect(p.mode).toBe('stand');
    expect(p.p.x).toBeGreaterThan(3);
    expect(p.p.x).toBeLessThan(4);
  });

  /** Two blocks 10 m high, `gap` apart, the further one lower by `lower`. */
  const slit = (g: number, gap: number, lower = 0) => scene({ g, boxes: [box([-5, 0, 5], [5, 20, 5]), box([gap + 5, 0, 5 - lower], [5, 20, 5])] });
  const gaps = [EARTH, MOON].flatMap((g) => [0.05, 0.1, 0.15, 0.2].flatMap((gap) => [0, 20, 60].map((deg) => [gap, deg, g] as const)));
  it.each(gaps)('a walk passes over a gap of %f m that the soles bridge, at %i degrees, weight %f', (gap, deg, g) => {
    for (const from of [-1, -1.013, -1.031]) {
      const p = newPerson({ p: v3.new(from, 0, 10) });
      run(slit(g, gap), p, towards(Math.cos(deg * DEG), Math.sin(deg * DEG)), 5);
      expect(p.p.x).toBeGreaterThan(1);
      expect(p.p.z).toBeCloseTo(10, 3);
    }
  });
  it('a walk passes over a gap down to a floor somewhat lower, and not over one wider than the soles', () => {
    const p = newPerson({ p: v3.new(-1, 0, 10) });
    run(slit(EARTH, 0.1, 0.3), p, towards(1, 0), 4);
    expect(p.p.z).toBeCloseTo(9.7, 3);
    const q = newPerson({ p: v3.new(-1, 0, 10) });
    run(slit(EARTH, 0.35), q, towards(1, 0), 4);
    expect(q.p.x).toBeLessThan(0);
    expect(q.p.z).toBeCloseTo(10, 6);
  });

  it.each([['on Earth', EARTH, {}], ['on the Moon', MOON, {}], ['with the run button held', EARTH, { run: true }]])('nobody is pushed off a roof by somebody who walks at them, %s', (_name, g, held) => {
    const w = roof(g);
    const victim = newPerson({ p: v3.new(3.6, 0, 10) });
    const walker = newPerson({ id: 'q', p: v3.new(1, 0.02, 10) });
    together(w, victim, held, walker, towards(1, 0), 8);
    expect(victim.mode).toBe('stand');
    expect(victim.p.z).toBeCloseTo(10, 6);
    expect(walker.p.z).toBeCloseTo(10, 6);
  });

  it('goes on along the edge when walking at it aslant', () => {
    const p = newPerson({ p: v3.new(0, -3, 10) });
    run(roof(EARTH), p, towards(0.8, 0.6), 6);
    expect(p.p.z).toBeCloseTo(10, 6);
    expect(p.p.y).toBeGreaterThan(1.5);
  });

  it('a run goes over it, and so does a walk down a step', () => {
    const p = newPerson({ p: v3.new(0, 0, 10) });
    let blow = 0;
    run(roof(EARTH), p, towards(1, 0, { run: true }), 4, (e) => void (blow = Math.max(blow, e.blow)));
    expect(p.p.z).toBeCloseTo(0, 6);
    expect(blow).toBeCloseTo(Math.sqrt(2 * EARTH * 10), 0);
    const q = newPerson({ p: v3.new(0, 0, 1) });
    run(scene({ boxes: [box([0, 0, 0.5], [2, 2, 0.5])] }), q, towards(1, 0), 4);
    expect(q.p.z).toBeCloseTo(0, 6);
  });

  it('a jump pressed just after the edge still counts, a late one does not', () => {
    const over = (after: number): number => {
      const w = roof(EARTH);
      const p = newPerson({ p: v3.new(3.5, 0, 10) });
      while (p.mode === 'stand') run(w, p, towards(1, 0, { run: true }), DT);
      if (after > 0) run(w, p, towards(1, 0), after);
      run(w, p, { jump: true }, DT);
      return p.v.z;
    };
    expect(over(2 * DT)).toBeGreaterThan(2);
    expect(over(6 * DT)).toBeLessThan(0);
  });
});

describe('jumps', () => {
  it.each([[EARTH, null], [MOON, null], [MOON, 'heavy']] as const)('go as high and last as long as weight %f says', (g, suit) => {
    const w = scene({ g });
    const p = newPerson();
    p.body.suit = suit;
    const v = suit ? SUIT.speed.jump : RULES.speed.jump;
    run(w, p, { jump: true }, DT);
    let top = 0;
    let t = DT;
    while (p.mode === 'air') {
      top = Math.max(top, p.p.z);
      run(w, p, {}, DT);
      t += DT;
    }
    // The apex is seen once a step.
    expect(top).toBeLessThanOrEqual((v * v) / (2 * g) + 1e-9);
    expect(top).toBeGreaterThan((v * v) / (2 * g) - (g * DT * DT) / 8 - 1e-9);
    expect(Math.abs(t - (2 * v) / g)).toBeLessThan(DT + 1e-9);
  });

  it('a jump at 3.5 m/s keeps its speed over the ground', () => {
    const w = scene({ g: MOON });
    const p = newPerson({ v: v3.new(3, 0, 0) });
    run(w, p, towards(1, 0, { run: true, jump: true }), DT);
    run(w, p, towards(1, 0, { run: true }), 1);
    expect(p.v.x).toBeCloseTo(3, 9);
  });

  it('falling fast through a thin floor or into the ground does not happen', () => {
    const w = scene({ boxes: [box([0, 0, 20], [3, 3, 0.05])] });
    const p = newPerson({ mode: 'air', p: v3.new(0, 0, 60), v: v3.new(0, 0, -80) });
    run(w, p, {}, 3);
    expect(p.p.z).toBeCloseTo(20.05, 3);
    const q = newPerson({ mode: 'air', p: v3.new(9, 0, 300), v: v3.new(0, 0, -900) });
    run(w, q, {}, 1);
    expect(q.p.z).toBeCloseTo(0, 6);
  });
});

describe('floors and walls that move', () => {
  const LIFT = part('tower', 'shaft');
  const moving = (v: Vec3, g = EARTH) => scene({ g, frames: [{ ref: LIFT, at: (t) => ({ p: v3.scale(v, t), q: quat.identity() }) }], boxes: [box([0, 0, -0.1], [3, 3, 0.1], undefined, LIFT)], floor: false });

  it.each([['up', v3.new(0, 0, 3)], ['down', v3.new(0, 0, -3)], ['along', v3.new(2, 0, 0)]])('a floor that goes %s takes people along', (_name, v) => {
    const w = moving(v);
    const p = newPerson({ frame: LIFT });
    let air = 0;
    run(w, p, {}, 3, () => void (p.mode === 'stand' || air++));
    expect(v3.len(p.p)).toBeLessThan(1e-9);
    expect(air).toBe(0);
  });

  it('a lift that comes up under somebody lifts them, and they belong to it', () => {
    const w = scene({ frames: [{ ref: LIFT, at: (t) => ({ p: v3.new(0, 0, t), q: quat.identity() }) }], boxes: [box([0, 0, -0.1], [3, 3, 0.1], undefined, LIFT)] });
    const p = newPerson();
    run(w, p, {}, 2);
    expect(p.frame).toEqual(LIFT);
    expect(inIsland(w, p).x.z).toBeCloseTo(2, 3);
  });

  it.each([['a door at 2 m/s', 2], ['a car at 12 m/s', 12]])('%s pushes people along and says how hard it hit', (_name, u) => {
    const car = part('car');
    const w = scene({ frames: [{ ref: car, at: (t) => ({ p: v3.new(-3 + u * t, 0, 0), q: quat.identity() }) }], boxes: [box([0, 0, 0.8], [0.5, 1, 0.8], undefined, car)] });
    const p = newPerson();
    let blow = 0;
    run(w, p, {}, 1.6, (e) => {
      blow = Math.max(blow, e.blow);
      const inside = inIsland(w, p).x.x - 0.28 - (-3 + u * w.frames.t + 0.5);
      if (p.p.z < 1) expect(inside).toBeGreaterThan(-0.002);
    });
    expect(blow).toBeGreaterThan(u * 0.95);
    expect(blow).toBeLessThan(u * 1.05);
  });
});

/** Without what a leaning body adds: the compass direction. */
const level = (a: Vec3): Vec3 => v3.new(a.x, a.y, 0);

/** A carrier: a turn of 700 m radius at 15.4 m/s, rolling, pitching and heaving; its deck is 20 m over the origin. */
const SHIP = part('ship');
const shipAt = (t: number): Pose => {
  const om = 15.4 / 700;
  const roll = 2.5 * DEG * Math.sin((2 * Math.PI * t) / 15.8);
  const pitch = DEG * Math.sin((2 * Math.PI * t) / 8.8 + 1);
  return {
    p: v3.new(700 * Math.sin(om * t), 700 * (1 - Math.cos(om * t)), Math.sin((2 * Math.PI * t) / 10)),
    q: quat.mul(yaw(om * t), quat.mul(quat.fromAxisAngle(v3.unitY(), pitch), quat.fromAxisAngle(v3.unitX(), roll))),
  };
};
const deckScene = (more: FakeBox[] = [], up: Vec3 | null = v3.unitZ()): Scene => {
  const w = scene({ floor: false, frames: [{ ref: SHIP, at: shipAt }], boxes: [box([0, 0, 19], [160, 30, 1], undefined, SHIP), ...more] });
  w.room = (ref) => (ref.kind === 'part' && up ? { up } : null);
  return w;
};

describe('on a deck that turns, rolls and heaves', () => {
  it('a jump lands where free flight over the moving deck says, to a millimetre', () => {
    const w = deckScene();
    const p = newPerson({ frame: SHIP, p: v3.new(100, 5, 20), v: v3.new(0, 1.5, 0) });
    run(w, p, { moveX: 0, moveY: 1 }, 3);
    run(w, p, { jump: true, moveY: 1 }, DT);
    const from = inIsland(w, p);
    let t = 0;
    while (p.mode === 'air') {
      const free = v3.add(from.x, v3.add(v3.scale(from.v, t), v3.new(0, 0, (-EARTH * t * t) / 2)));
      expect(v3.dist(inIsland(w, p).x, free)).toBeLessThan(1e-3);
      run(w, p, {}, DT);
      t += DT;
    }
    expect(t).toBeGreaterThan(0.4);
    expect(p.frame).toEqual(SHIP);
    expect(p.p.z).toBeCloseTo(20, 2);
  });

  it('who stands still stays on the spot, and stairs are the same stairs', () => {
    const stairs = Array.from({ length: 10 }, (_, i) => box([102.125 + 0.25 * i, 0, 20 + (0.19 * (i + 1)) / 2], [0.125, 1, (0.19 * (i + 1)) / 2], undefined, SHIP));
    const w = deckScene([...stairs, box([106.5, 0, 20.95], [2, 1, 0.95], undefined, SHIP)]);
    const p = newPerson({ frame: SHIP, p: v3.new(100, 0, 20) });
    run(w, p, {}, 30);
    expect(v3.dist(p.p, v3.new(100, 0, 20))).toBeLessThan(1e-3);
    let air = 0;
    run(w, p, { moveX: 1 }, 4, () => void (p.mode === 'stand' || air++));
    expect(p.p.z).toBeCloseTo(21.9, 3);
    expect(air).toBe(0);
    expect(p.k).toBeGreaterThan(0.01);
    expect(p.k).toBeLessThan(0.12);
  });

  it('the look does not wander in ten minutes of standing, even where up follows every roll', () => {
    const w = deckScene([], null);
    const p = newPerson({ frame: SHIP, p: v3.new(100, 0, 20), base: 12345 });
    const look = facing(p);
    let worst = 0;
    run(w, p, {}, 600, () => void (worst = Math.max(worst, v3.angle(level(look), level(facing(p))) / DEG)));
    expect(worst).toBeLessThan(0.3);
  });

  it('thrown sideways harder than feet hold, people are carried off; with a hand on something they are not', () => {
    const jolt = part('truck');
    // 0.35 g sideways.
    const at = (t: number): Pose => ({ p: v3.new((0.35 * EARTH * t * t) / 2, 0, 0), q: quat.identity() });
    const go = (grip: boolean): number => {
      const w = scene({ floor: false, frames: [{ ref: jolt, at }], boxes: [box([0, 0, -0.1], [20, 3, 0.1], undefined, jolt), box([0, 0.8, 1], [20, 0.1, 1], undefined, jolt)] });
      const p = newPerson({ frame: jolt, up: v3.unitZ() });
      run({ ...w, room: () => ({ up: v3.unitZ() }) }, p, { grip }, 3);
      return p.p.x;
    };
    expect(go(false)).toBeLessThan(-1);
    expect(Math.abs(go(true))).toBeLessThan(0.05);
  });
});

describe('from one thing to another', () => {
  // A pier that stands, and a deck beside it, level with it, that turns at 3 degrees a second.
  const turning = (t: number): Pose => ({ p: v3.new(0.3 * t, 11, 2), q: yaw(0.4 + 3 * DEG * t) });
  const PIER = part('pier');
  const quay = () => scene({
    frames: [still(PIER, v3.zero(), quat.fromAxisAngle(v3.new(1, 0, 0), 0)), { ref: SHIP, at: turning }],
    boxes: [box([0, 0, 1], [10, 3, 1], undefined, PIER), box([0, 0, -0.1], [9, 9, 0.1], undefined, SHIP)],
    floor: false,
  });

  it('stepping from the pier onto a turning ship while turning the head keeps the look to 0.01 degrees', () => {
    const w = quay();
    const p = newPerson({ frame: PIER, p: v3.new(0, 0, 2) });
    let turn = 0;
    let crossings = 0;
    for (let i = 0; i < 200; i++) {
      const before = inIsland(w, p);
      const step = i % 50 < 25 ? 37 : -37;
      const aboard = p.frame.kind === 'part' && p.frame.craft === 'ship';
      turn += step;
      run(w, p, { turn, moveY: 1 }, DT, (e) => void (e.crossed && crossings++));
      // What the hand did, and how far the thing they stood on turned in the step.
      const want = quat.rotate(yaw(-(step * 2 * Math.PI) / 65536 + (aboard ? 3 * DEG * DT : 0)), before.ahead);
      expect(v3.angle(level(want), level(inIsland(w, p).ahead)) / DEG).toBeLessThan(0.01);
    }
    expect(crossings).toBe(1);
    expect(p.frame).toEqual(SHIP);
    expect(p.mode).toBe('stand');
  });

  it('nothing jumps at the change: place and speed go on', () => {
    const w = quay();
    const p = newPerson({ frame: PIER, p: v3.new(0, 0, 2) });
    let last = inIsland(w, p);
    run(w, p, { moveY: 1 }, 5, () => {
      const now = inIsland(w, p);
      expect(v3.dist(now.x, last.x)).toBeLessThan(0.08);
      // No more than grip gives in one step.
      expect(v3.dist(now.v, last.v)).toBeLessThan(0.8 * EARTH * DT + 0.02);
      last = now;
    });
    expect(p.frame).toEqual(SHIP);
  });

  it('a frame that ends in the step leaves its people where they were, falling', () => {
    const w = quay();
    const p = newPerson({ frame: SHIP, p: v3.new(0, 0, 0) });
    run(w, p, {}, 1);
    const at = inIsland(w, p).x;
    const whole = w.frames.at.bind(w.frames);
    w.frames.at = (ref, sub) => (ref.kind === 'part' && ref.craft === 'ship' && sub > 0 ? null : whole(ref, sub));
    w.support = fakeSupport(w.frames, [], null);
    w.support.ground = (_r, _q, _s, out) => ((out.z = 0), (out.n = v3.unitZ()), true);
    run(w, p, {}, DT);
    expect(p.frame).toEqual(EARTHLY);
    expect(p.mode).toBe('air');
    expect(v3.dist(p.p, at)).toBeLessThan(0.05);
    run(w, p, {}, 2);
    expect(p.p.z).toBeCloseTo(0, 3);
    expect(p.mode).toBe('stand');
  });

  describe.each([15, 100, 7500])('when a deck at %i m/s comes apart', (u) => {
    const flying = () => {
      const deckAt = (t: number): Pose => ({ p: v3.new(u * t, 0, 500), q: quat.identity() });
      const WRECK = part('wreck');
      const w = scene({ floor: false, frames: [{ ref: SHIP, at: deckAt }, { ref: WRECK, at: deckAt }], boxes: [box([0, 0, -0.1], [3, 3, 0.1], undefined, SHIP)] });
      w.support.ground = (_r, q, _s, out) => ((out.z = q.z - 500), (out.n = v3.unitZ()), true);
      const p = newPerson({ frame: SHIP });
      run(w, p, {}, 0.5);
      const from = inIsland(w, p);
      const whole = w.frames.at.bind(w.frames);
      w.frames.at = (ref, sub) => (ref.kind === 'part' && ref.craft === 'ship' && sub > 0 ? null : whole(ref, sub));
      return { w, p, from, WRECK };
    };
    it('its people fly on as fast as they were', () => {
      const { w, p, from } = flying();
      run(w, p, {}, DT, (e) => expect(e.crossed).toBe(true));
      expect(p.frame).toEqual(EARTHLY);
      const free = v3.add(from.x, v3.new(u * DT, 0, (-EARTH * DT * DT) / 2));
      expect(v3.dist(inIsland(w, p).x, free)).toBeLessThan(1e-3);
      expect(inIsland(w, p).v.x).toBeCloseTo(u, 3);
    });
    it('whoever is inside a piece of it stays there', () => {
      const { w, p, WRECK } = flying();
      w.craftAt = () => WRECK;
      run(w, p, {}, DT);
      expect(p.frame).toEqual(WRECK);
      expect(v3.len(p.p)).toBeLessThan(0.01);
      expect(v3.len(p.v)).toBeLessThan(0.5);
    });
  });

  it('says so when a frame is gone that nobody saw going', () => {
    const w = scene();
    const p = newPerson({ frame: part('nowhere') });
    run(w, p, {}, 0.2, (e) => expect([e.frameLost, e.waits]).toEqual([true, false]));
  });

  it('who falls overboard belongs to the ship until well clear of it, then to the world', () => {
    const w = deckScene();
    w.outside = (_ref, at) => Math.max(0, -at.z);
    w.room = () => null;
    w.support.ground = (_r, q, _s, out) => ((out.z = q.z - 1e4), (out.n = v3.unitZ()), true);
    const p = newPerson({ frame: SHIP, p: v3.new(0, 31, 20), mode: 'air' });
    const from = inIsland(w, p);
    let left = 0;
    run(w, p, {}, 3, (_e, i) => void (p.frame.kind === 'part' && (left = i)));
    expect(p.frame).toEqual(EARTHLY);
    expect(left * DT).toBeGreaterThan(2);
    const free = v3.add(from.x, v3.add(v3.scale(from.v, 3), v3.new(0, 0, -EARTH * 4.5)));
    expect(v3.dist(inIsland(w, p).x, free)).toBeLessThan(1e-3);
  });

  it('there and back between frames changes nothing', () => {
    const w = quay();
    const p = newPerson({ frame: PIER, p: v3.new(3, 1, 2), v: v3.new(0.3, 1, 0), base: 777 });
    const [a, b] = [w.frames.at(PIER, 0)!, w.frames.at(SHIP, 0)!];
    handOver(p, SHIP, a, b);
    handOver(p, PIER, b, a);
    expect(v3.dist(p.p, v3.new(3, 1, 2))).toBeLessThan(1e-12);
    expect(v3.dist(p.v, v3.new(0.3, 1, 0))).toBeLessThan(1e-12);
    expect(Math.abs(headingOf(p) - 777)).toBeLessThanOrEqual(1);
  });
});

describe('up is where the feet say', () => {
  it('in a room that lies on its side people walk on its floor', () => {
    const hab = part('hab');
    // The part's own long axis lies along the ground; its floor looks along its +Z, which is up here.
    const lying = quat.fromAxisAngle(v3.new(1, 1, 1), 120 * DEG);
    const floorUp = quat.rotateInv(lying, v3.unitZ());
    const half = v3.new(Math.abs(floorUp.x) > 0.5 ? 0.1 : 5, Math.abs(floorUp.y) > 0.5 ? 0.1 : 5, Math.abs(floorUp.z) > 0.5 ? 0.1 : 5);
    const w = scene({ floor: false, frames: [still(hab, v3.new(0, 0, 3), lying)], boxes: [{ frame: hab, at: v3.scale(floorUp, -0.1), half, surface: 0 }] });
    w.room = () => ({ up: floorUp });
    const p = newPerson({ frame: hab, up: floorUp, p: v3.zero() });
    run(w, p, { moveY: 1 }, 2);
    expect(p.mode).toBe('stand');
    expect(inIsland(w, p).x.z).toBeCloseTo(3, 6);
    expect(v3.len(p.p)).toBeGreaterThan(2.5);
  });

  it('thrown into another weight the body turns upright, and not in one jerk', () => {
    const w = scene();
    const p = newPerson({ mode: 'air', p: v3.new(0, 0, 50), up: v3.unitX() });
    run(w, p, {}, 0.25);
    expect(v3.angle(p.up, v3.unitZ()) / DEG).toBeGreaterThan(40);
    run(w, p, {}, 0.5);
    expect(v3.angle(p.up, v3.unitZ())).toBeLessThan(1e-9);
  });
});

describe('on a round world that turns', () => {
  const R = 1_737_400;
  const spin = (2 * Math.PI) / (27.3 * 86400);
  const MU = 4.9e12;
  /** Ground everywhere at R, seen from the body's own frame. */
  function globe(): Scene {
    const w = scene();
    w.frames = fakeFrames([{ ref: EARTHLY, at: (t) => ({ p: v3.zero(), q: yaw(spin * t) }) }]);
    w.gravity = (x) => v3.scale(x, -MU / v3.len(x) ** 3);
    w.support = {
      gather: () => 0,
      ground: (_ref, at, _sub, out) => {
        const r = v3.len(at);
        const n = v3.scale(at, 1 / r);
        // On the equator the frame's third axis lies along the ground and meets it far away.
        if (Math.abs(n.z) < 1e-9) n.z = 1e-9;
        Object.assign(out, { z: at.z - (r - R) / n.z, n, surface: 0, water: 0 });
        return true;
      },
    };
    return w;
  }
  it.each([['the equator', 0], ['mid latitudes', 45], ['the pole', 90]])('people walk north, stand and jump at %s', (_name, lat) => {
    const w = globe();
    const up = v3.new(Math.cos(lat * DEG), 0, Math.sin(lat * DEG));
    const p = newPerson({ p: v3.scale(up, R), up });
    run(w, p, { moveY: 1 }, 10);
    expect(v3.dist(p.p, v3.scale(up, R))).toBeGreaterThan(13);
    if (lat < 90) expect(p.p.z).toBeGreaterThan(R * Math.sin(lat * DEG) + 8);
    expect(v3.len(p.p) - R).toBeCloseTo(0, 5);
    run(w, p, {}, 3);
    const at = v3.clone(p.p);
    run(w, p, {}, 30);
    expect(v3.dist(p.p, at)).toBeLessThan(1e-6);
    run(w, p, { jump: true }, DT);
    run(w, p, {}, 1);
    expect(v3.len(p.p) - R).toBeGreaterThan(1.5);
    run(w, p, {}, 4);
    expect(p.mode).toBe('stand');
  });

  it('while the ground is not there yet people wait instead of falling', () => {
    const w = globe();
    w.support.ground = () => false;
    w.height = (_ref, at) => ({ ground: v3.len(at) - R, air: false });
    const p = newPerson({ p: v3.new(R, 0, 0), up: v3.unitX() });
    run(w, p, { moveY: 1 }, 1, (e) => expect(e.waits).toBe(true));
    expect(p.p).toEqual(v3.new(R, 0, 0));
  });
});

describe('high over the ground', () => {
  it('people fall from where the ground is out of sight down to it', () => {
    const w = scene();
    const ground = w.support.ground.bind(w.support);
    w.support.ground = (ref, at, sub, out) => at.z < 5000 && ground(ref, at, sub, out);
    w.height = (_ref, at) => ({ ground: at.z, air: true });
    const p = newPerson({ mode: 'air', p: v3.new(0, 0, 20_000), v: v3.new(100, 0, -50) });
    let blow = 0;
    run(w, p, {}, 10);
    expect(p.p.z).toBeCloseTo(20_000 - 500 - (EARTH * 100) / 2, 3);
    run(w, p, {}, 60, (e) => void (blow = Math.max(blow, e.blow)));
    expect(p.mode).toBe('stand');
    expect(p.p.z).toBeCloseTo(0, 6);
    expect(blow).toBeCloseTo(Math.sqrt(50 ** 2 + 2 * EARTH * 20_000), 0);
  });
});

describe('while the clock runs fast', () => {
  it('people walk through a turning ship as if it stood still, and still fall to its floor', () => {
    const w = scene({ floor: false, frames: [{ ref: SHIP, at: (t) => ({ p: v3.new(40 * t, 0, 0), q: yaw(0.05 * t) }) }], boxes: [box([0, 0, -0.1], [20, 20, 0.1], undefined, SHIP)] });
    w.room = () => ({ up: v3.unitZ() });
    const p = newPerson({ frame: SHIP, up: v3.unitZ() });
    const step = (input: Partial<BodyInput>): void => {
      w.frames.t += 50 * DT;
      stepPerson(p, { ...IDLE, ...input }, w, RULES, DT, true);
    };
    for (let i = 0; i < 60; i++) step({ moveY: 1 });
    expect(p.p.y).toBeGreaterThan(2.7);
    expect(Math.abs(p.p.x)).toBeLessThan(0.05);
    step({ jump: true });
    expect(p.mode).toBe('air');
    for (let i = 0; i < 20; i++) step({});
    expect(p.mode).toBe('stand');
  });
});

describe('without weight', () => {
  const MU = 3.986004418e14;
  const a = 6.778e6;
  const n = Math.sqrt(MU / a ** 3);
  const orbit = (): Scene => {
    const w = scene({ floor: false, frames: [{ ref: SHIP, at: (t) => ({ p: v3.new(a * Math.cos(n * t), a * Math.sin(n * t), 0), q: quat.identity() }) }], boxes: [box([0, 0, -3], [3, 3, 0.1], undefined, SHIP), box([0, 0, 3], [3, 3, 0.1], undefined, SHIP)] });
    const whole = w.frames.at.bind(w.frames);
    // The orbit's own speed: a difference of two far places would shake.
    w.frames.at = function (this: { t: number }, ref, sub) {
      if (ref.kind !== 'part') return whole(ref, sub);
      const t = w.frames.t + sub / 480;
      return { o: v3.new(a * Math.cos(n * t), a * Math.sin(n * t), 0), r: quat.identity(), v: v3.new(-a * n * Math.sin(n * t), a * n * Math.cos(n * t), 0), w: v3.zero() };
    };
    w.gravity = (x) => v3.scale(x, -MU / v3.len(x) ** 3);
    w.room = () => ({ up: v3.unitZ() });
    return w;
  };
  it('somebody at rest in a coasting ship is there after ten minutes', () => {
    const w = orbit();
    const p = newPerson({ frame: SHIP, mode: 'air' });
    run(w, p, {}, DT);
    const at = v3.clone(p.p);
    run(w, p, {}, 600);
    expect(v3.dist(p.p, at)).toBeLessThan(0.01);
    expect(p.frame).toEqual(SHIP);
  });
  it('the floor lets go of the feet, and a wall in the way stops a drifting body', () => {
    const w = orbit();
    const p = newPerson({ frame: SHIP, p: v3.new(0, 0, -2.9), v: v3.new(0, 0, 2) });
    run(w, p, {}, 1);
    expect(p.mode).toBe('float');
    run(w, p, {}, 12);
    expect(p.p.z + RULES.size.afloat).toBeLessThan(2.91);
    expect(Math.abs(p.v.z)).toBeLessThan(0.02);
  });
});

describe('in closed rooms', () => {
  /** Two by two round rooms joined by tunnels, every way out shut. */
  function rooms(): FakeBox[] {
    const out: FakeBox[] = [];
    const wedges = 16;
    const half = 2.9 * Math.tan(Math.PI / wedges);
    for (const [cx, cy] of [[0, 0], [8, 0], [0, 8], [8, 8]] as const) {
      out.push(box([cx, cy, -0.1], [3, 3, 0.1]), box([cx, cy, 2.7], [3, 3, 0.1]));
      for (let i = 0; i < wedges; i++) {
        const at = (2 * Math.PI * i) / wedges;
        const [x, y] = [cx + 2.8 * Math.cos(at), cy + 2.8 * Math.sin(at)];
        const door = (i === 0 && cx === 0) || (i === 8 && cx === 8) || (i === 4 && cy === 0) || (i === 12 && cy === 8);
        if (!door) out.push(box([x, y, 1.3], [half, 0.1, 1.3], yaw(at - Math.PI / 2)));
        else out.push(box([x, y, 2.3], [half, 0.1, 0.3], yaw(at - Math.PI / 2)), box([x, y, 0.02], [half, 0.15, 0.02], yaw(at - Math.PI / 2)));
      }
      out.push(box([cx + 1.3, cy + 1.3, 0.375], [0.5, 0.3, 0.375]), box([cx - 1.7, cy - 0.7, 0.225], [0.2, 0.2, 0.225]), box([cx - 1.6, cy + 1.6, 0.9], [0.4, 0.2, 0.9], yaw(Math.PI / 4)));
    }
    for (const o of [0, 8]) {
      out.push(box([4, o, -0.1], [1.3, 0.7, 0.1]), box([4, o, 2.2], [1.3, 0.7, 0.1]), box([4, o - 0.65, 1.05], [1.3, 0.1, 1.05]), box([4, o + 0.65, 1.05], [1.3, 0.1, 1.05]));
      out.push(box([o, 4, -0.1], [0.7, 1.3, 0.1]), box([o, 4, 2.2], [0.7, 1.3, 0.1]), box([o - 0.65, 4, 1.05], [0.1, 1.3, 1.05]), box([o + 0.65, 4, 1.05], [0.1, 1.3, 1.05]));
    }
    return out;
  }
  /** Somebody who changes their mind every second or so and jumps now and then. */
  function wander(g: number, steps: number): { p: Person; seen: number } {
    const w = scene({ g, boxes: rooms(), floor: false });
    // Things that never move need no asking again.
    const near = w.support.gather.bind(w.support);
    w.support = { gather: near, ground: (_r, q, _s, out) => ((out.z = q.z - 1e3), (out.n = v3.unitZ()), true) };
    const p = newPerson();
    let seed = 7;
    const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let input: Partial<BodyInput> = {};
    const seen = new Set<string>();
    for (let i = 0; i < steps; i++) {
      if (i % 40 === 0) input = { turn: Math.floor(rnd() * 65536), moveY: 0.3 + 0.7 * rnd(), run: rnd() < 0.5 };
      run(w, p, { ...input, jump: rnd() < 0.02 }, DT);
      if (!(p.p.z > -0.05 && p.p.z < 1.3)) throw new Error(`step ${i}: ${stateOf(p)}`);
      const [cx, cy] = [Math.round(p.p.x / 8), Math.round(p.p.y / 8)];
      const [dx, dy] = [Math.abs(p.p.x - 8 * cx), Math.abs(p.p.y - 8 * cy)];
      // In a room, or in the tunnel between two.
      if (!(Math.hypot(dx, dy) < 2.7 || (Math.min(dx, dy) < 0.56 && p.p.x > -2.7 && p.p.x < 10.7 && p.p.y > -2.7 && p.p.y < 10.7))) throw new Error(`step ${i}: ${stateOf(p)}`);
      seen.add(`${cx} ${cy}`);
    }
    return { p, seen: seen.size };
  }
  it.each([['on the Moon', MOON], ['on Earth', EARTH]])('nobody gets out through a wall or a floor, and two runs are equal to the bit, %s', (_name, g) => {
    const a = wander(g, 8000);
    expect(a.seen).toBeGreaterThan(1);
    expect(stateOf(wander(g, 8000).p)).toBe(stateOf(a.p));
  });
});
