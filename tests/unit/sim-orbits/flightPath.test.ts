import { beforeAll, describe, expect, it } from 'vitest';
import type { ManeuverNode } from '../../../src/core/contracts/sim';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import type { BodySystem } from '../../../src/sim/bodies/bodySystem';
import { flyBurn, missingTo, planBurn, pushOnto, stagesAfter, type BurnStage, type PushState, type Surroundings } from '../../../src/sim/nav/burn';
import { flightPath } from '../../../src/sim/nav/flightPath';
import { makeOrbit, propagate, type Orbit } from '../../../src/sim/orbit/kepler';
import { nodeDeltaVInertial } from '../../../src/sim/orbit/maneuver';
import { patchOrbit, predictPatches, stateOnPatches } from '../../../src/sim/orbit/patches';
import { loadWorld, mainIds, utOf } from './fixtures';

let sys: BodySystem;
let HOME = '';
const T0 = utOf(2028, 3, 1);

beforeAll(async () => {
  ({ system: sys } = await loadWorld());
  ({ root: HOME } = mainIds(sys));
});

const node = (id: string, ut: number, prograde: number, normal = 0, radial = 0): ManeuverNode => ({ id, ut, dv: { prograde, normal, radial } });
/** A strong stage, and a weak one that pushes for the better part of an hour. */
const STRONG: BurnStage = { kg: 120e3, thrust: 1e6, exhaust: 4400, left: 90e3, rise: 0.8, fade: 0.5 };
const WEAK: BurnStage = { kg: 400e3, thrust: 750e3, exhaust: 8800, left: 200e3, rise: 6.7, fade: 10 };

const low = (): { bodyId: string; r: Vec3; v: Vec3 } => {
  const { mu, radius } = sys.body(HOME);
  const r = radius + 400e3;
  return { bodyId: HOME, r: { x: r, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(mu / r), z: 0 } };
};

/** An engine as the ship has it, in steps of a hundredth of a second: its thrust comes and goes by its time constants, it burns what it pushes with. */
function fly(from: { r: Vec3; v: Vec3; ut: number }, dir: Vec3, stages: BurnStage[], lights: { on: number; off: number }[], until: number): { r: Vec3; v: Vec3 } {
  const { mu } = sys.body(HOME);
  const h = 0.01;
  let { r, v } = from;
  let thrust = 0;
  let stage = 0;
  let kg = stages[0]!.kg;
  const pull = (p: Vec3): Vec3 => v3.scale(p, -mu / v3.len(p) ** 3);
  for (let ut = from.ut; ut < until; ut += h) {
    const now = lights.findIndex((l) => ut >= l.on && ut < l.off);
    if (now > stage) {
      stage = now;
      kg = stages[now]!.kg;
      thrust = 0;
    }
    const s = stages[stage]!;
    const goal = now === stage ? s.thrust : 0;
    const next = goal + (thrust - goal) * Math.exp(-h / (goal > 0 ? s.rise : s.fade));
    const push = (thrust + next) / 2;
    const a = v3.scale(dir, push / (kg - ((push / s.exhaust) * h) / 2));
    const half = v3.addScaled(v, v3.add(pull(r), a), h / 2);
    r = v3.addScaled(r, half, h);
    v = v3.addScaled(half, v3.add(pull(r), a), h / 2);
    kg -= (push / s.exhaust) * h;
    thrust = next;
  }
  return { r, v };
}

describe('a plan with an engine', () => {
  for (const [name, stage, dv] of [
    ['four minutes at full power', STRONG, 3000],
    ['forty minutes with a weak engine', WEAK, 3500],
  ] as const) {
    it(`leads where the ship is after it: ${name}`, () => {
      const from = low();
      const n = node('n', T0 + 3000, dv, 0, dv / 10);
      const path = flightPath(sys, from, T0, [n], [stage], null);
      const [f] = path.nodes;
      const start = stateOnPatches(path.current, f!.lit)!;
      const at = stateOnPatches(path.current, n.ut)!;
      const dir = v3.normalize(nodeDeltaVInertial(n.dv, at.r, at.v));
      // The engine fades: some of the push comes after the cut.
      const end = f!.out + 8 * stage.fade;
      const real = fly({ ...start, ut: f!.lit }, dir, [stage], [{ on: f!.lit, off: f!.cut }], end);
      const plan = propagate(path.planned[0]!.orbit, end);
      const kick = propagate(patchOrbit(predictPatches(sys, from, T0, [n]).planned[0]!), end);
      const off = v3.dist(real.v, plan.v);
      expect(off).toBeLessThan(0.5);
      expect(v3.dist(real.r, plan.r)).toBeLessThan(500);
      expect(v3.dist(real.v, kick.v)).toBeGreaterThan(30 * off);
    });
  }

  it('lets the next stage finish what the first one cannot, and counts the pause between them', () => {
    const next: BurnStage = { kg: 20e3, thrust: 100e3, exhaust: 4400, left: 12e3, rise: 0.8, fade: 0.5 };
    const first = { ...STRONG, left: 40e3 };
    const has = first.exhaust * Math.log(first.kg / (first.kg - first.left));
    const n = node('n', T0 + 3000, has + 1000);
    const path = flightPath(sys, low(), T0, [n], [first, next], null);
    const [f] = path.nodes;
    expect(f!.short).toBe(0);
    const [a, b] = planBurn([first, next], has + 1000)!.pieces;
    const start = stateOnPatches(path.current, f!.lit)!;
    const at = stateOnPatches(path.current, n.ut)!;
    const lit = f!.lit;
    const lights = [
      { on: lit, off: lit + a!.from + a!.seconds - first.fade },
      { on: lit + b!.from - next.rise, off: f!.cut },
    ];
    const real = fly({ ...start, ut: lit }, v3.normalize(nodeDeltaVInertial(n.dv, at.r, at.v)), [first, next], lights, f!.out + 8);
    const plan = propagate(path.planned[0]!.orbit, f!.out + 8);
    expect(v3.dist(real.v, plan.v)).toBeLessThan(2);
  });

  it('says what the tanks do not hold', () => {
    const small = { ...STRONG, left: 10e3 };
    const has = small.exhaust * Math.log(small.kg / (small.kg - small.left));
    const [f] = flightPath(sys, low(), T0, [node('n', T0 + 3000, has + 250)], [small], null).nodes;
    expect(f!.short).toBeCloseTo(250, 6);
  });

  it('leads to what was asked for however far beyond the tanks that is', () => {
    for (const dv of [30e3, 60e3, 5e6]) {
      const path = flightPath(sys, low(), T0, [node('n', T0 + 3000, dv)], [STRONG], null);
      const { orbit } = path.planned[0]!;
      expect(Math.abs(v3.len(orbit.v0) / dv - 1)).toBeLessThan(0.3);
      expect(path.nodes[0]!.short).toBeGreaterThan(dv - 8e3);
    }
  });

  it('ends where the burn itself comes down into the air, with nothing planned behind it', () => {
    const path = flightPath(sys, low(), T0, [node('n', T0 + 3000, -3000), node('m', T0 + 6000, 100)], [WEAK], null);
    const { patch } = path.planned.at(-1)!;
    expect(path.planned).toHaveLength(1);
    expect(patch.endReason).toBe('atmosphere');
    expect(patch.burn!.tEnd).toBe(patch.tEnd);
    expect(path.nodes[0]!.out).toBeLessThan(T0 + 6000);
    const [mark] = patch.markers;
    expect(mark!.kind).toBe('atmosphereEntry');
    expect(mark!.altitudeAsl! / sys.body(HOME).def.atmosphere!.simTop).toBeCloseTo(1, 3);
  });

  it('flies a node whose moment passes while the engine burns for the one before right after that burn', () => {
    const a = node('a', T0 + 3000, 2500);
    const b = node('b', T0 + 3300, 200);
    const c = node('c', T0 + 12_000, 300);
    const path = flightPath(sys, low(), T0, [a, b, c], [WEAK], null);
    expect(path.nodes.map((n) => n.nodeId)).toEqual(['a', 'b', 'c']);
    const [first, second, third] = path.nodes;
    expect(second!.lit).toBeGreaterThanOrEqual(first!.out);
    expect(second!.lit - first!.out).toBeLessThan(1);
    expect(third!.lit).toBeGreaterThan(second!.out);
    // The push of the second is in what the plan leads to.
    const without = flightPath(sys, low(), T0, [a, c], [WEAK], null);
    const [one, other] = [path, without].map((x) => propagate(x.planned.at(-1)!.orbit, c.ut + 3000));
    expect(v3.dist(one!.v, other!.v)).toBeGreaterThan(50);
  });

  it('flies the burn in hand to its end when another is planned before it', () => {
    const from = low();
    const hand = { nodeId: 'n', left: { x: 0, y: 800, z: 0 }, begun: true, up: 1 };
    const path = flightPath(sys, from, T0, [node('n', T0 + 60, 900), node('stray', T0 + 5, 50)], [STRONG], hand);
    expect(path.nodes[0]).toMatchObject({ nodeId: 'n', lit: T0 });
    expect(path.planned[0]!.patch.afterNodeId).toBe('n');
  });

  /** A craft on its way to a small moon, whose sphere it enters during the burn that stops it there. */
  const arrival = (moonId: string, speed: number, height: number): { from: { bodyId: string; r: Vec3; v: Vec3 }; pass: number; stop: number } => {
    const moon = sys.body(moonId);
    const pass = T0 + 7200;
    const at = sys.stateRelParent(moonId, pass);
    const low = moon.radius + height;
    const fast = Math.sqrt(speed * speed + (2 * moon.mu) / low);
    const own = makeOrbit(moonId, moon.mu, v3.scale(v3.normalize(at.r), low), v3.scale(v3.normalize(at.v), fast), pass);
    let ut = pass;
    while (v3.len(propagate(own, ut).r) < moon.soiRadius!) ut -= 0.5;
    const edge = propagate(own, ut);
    const there = sys.stateRelParent(moonId, ut);
    const way = makeOrbit(moon.parentId!, sys.body(moon.parentId!).mu, v3.add(edge.r, there.r), v3.add(edge.v, there.v), ut);
    const now = propagate(way, T0);
    return { from: { bodyId: moon.parentId!, r: now.r, v: now.v }, pass, stop: Math.sqrt(moon.mu / low) - fast };
  };

  it('feels the pull of a small moon from the edge of its sphere on, in the middle of the burn', () => {
    const { from, pass, stop } = arrival('dione', 3000, 100e3);
    const path = flightPath(sys, from, T0, [node('n', pass, stop)], [WEAK], null);
    const [f] = path.nodes;
    const end = path.planned[0]!;
    expect(stateOnPatches(path.current, f!.lit)!.bodyId).toBe(from.bodyId);
    expect(end.patch.bodyId).toBe('dione');
    // The same burn in short steps, one body's pull at a time.
    const at = stateOnPatches(path.current, pass)!;
    const dir = v3.normalize(nodeDeltaVInertial({ prograde: stop, normal: 0, radial: 0 }, at.r, at.v));
    let { bodyId, r, v } = stateOnPatches(path.current, f!.lit)!;
    const h = 0.05;
    for (let t = 0; t < f!.out - f!.lit; t += h) {
      const push = t < WEAK.rise ? 0 : WEAK.thrust / (WEAK.kg - (WEAK.thrust / WEAK.exhaust) * (t - WEAK.rise));
      const pull = (p: Vec3): Vec3 => v3.addScaled(v3.scale(p, -sys.body(bodyId).mu / v3.len(p) ** 3), dir, push);
      const half = v3.addScaled(v, pull(r), h / 2);
      r = v3.addScaled(r, half, h);
      v = v3.addScaled(half, pull(r), h / 2);
      const moon = sys.stateRelParent('dione', f!.lit + t + h);
      if (bodyId !== 'dione' && v3.dist(r, moon.r) < sys.body('dione').soiRadius!) [bodyId, r, v] = ['dione', v3.sub(r, moon.r), v3.sub(v, moon.v)];
    }
    expect(v3.dist(r, end.orbit.r0)).toBeLessThan(3000);
    expect(v3.dist(v, end.orbit.v0)).toBeLessThan(1);
  });

  it('keeps the place and the directions of a node behind the edge of a sphere that its engine is lit before', () => {
    const { from, pass, stop } = arrival('deimos', 1000, 3e3);
    const nodes = [node('a', T0 + 600, 0.001), node('b', pass, stop)];
    const path = flightPath(sys, from, T0, nodes, [STRONG], null);
    expect(path.nodes[1]!.lit).toBeLessThan(path.planned.find((x) => x.patch.bodyId === 'deimos')!.patch.tStart);
    const place = path.planned.filter((x) => x.patch.markers.some((m) => m.nodeId === 'b'));
    expect(place).toHaveLength(1);
    expect(place[0]!.patch).toMatchObject({ bodyId: 'deimos', tStart: pass, tEnd: pass });
  });

  it('goes on leading to the same place while the burn is flown, and elsewhere when it is late', () => {
    const from = low();
    const n = node('n', T0 + 3000, 2500);
    const whole = flightPath(sys, from, T0, [n], [WEAK], null);
    const [f] = whole.nodes;
    const at = stateOnPatches(whole.current, n.ut)!;
    const push = nodeDeltaVInertial(n.dv, at.r, at.v);
    const start = stateOnPatches(whole.current, f!.lit)!;
    const ut = f!.lit + 0.6 * (f!.cut - f!.lit);
    const mid = fly({ ...start, ut: f!.lit }, v3.normalize(push), [WEAK], [{ on: f!.lit, off: Infinity }], ut);
    const pace = WEAK.thrust / WEAK.exhaust;
    const burnt = pace * (ut - f!.lit - WEAK.rise);
    const left = v3.scale(push, 1 - (WEAK.exhaust * Math.log(WEAK.kg / (WEAK.kg - burnt))) / v3.len(push));
    const rest = flightPath(sys, { bodyId: HOME, ...mid }, ut, [n], [{ ...WEAK, kg: WEAK.kg - burnt, left: WEAK.left - burnt }], { nodeId: 'n', left, begun: true, up: 1 });
    const after = f!.out + 100;
    const plan = propagate(whole.planned[0]!.orbit, after);
    expect(v3.dist(propagate(rest.planned[0]!.orbit, after).v, plan.v)).toBeLessThan(1);
    // A minute after its time with the engine still out, the path is that of a burn lit now.
    const then = stateOnPatches(predictPatches(sys, from, T0, []).current, f!.lit + 60)!;
    const late = flightPath(sys, then, f!.lit + 60, [n], [WEAK], { nodeId: 'n', left: push, begun: false, up: null });
    expect(late.nodes[0]!.lit).toBe(f!.lit + 60);
    expect(v3.dist(propagate(late.planned[0]!.orbit, after).v, plan.v)).toBeGreaterThan(20);
  });

  it('has the push at the node, at once, for a craft without an engine', () => {
    const from = low();
    const nodes = [node('a', T0 + 1500, 120), node('b', T0 + 4000, 0, 80)];
    const path = flightPath(sys, from, T0, nodes, [], null);
    const kicks = predictPatches(sys, from, T0, nodes);
    expect(path.planned.map((x) => [x.patch.bodyId, x.patch.tStart, x.patch.tEnd, x.patch.afterNodeId])).toEqual(kicks.planned.map((x) => [x.bodyId, x.tStart, x.tEnd, x.afterNodeId]));
    expect(v3.dist(propagate(path.planned.at(-1)!.orbit, T0 + 5000).r, propagate(patchOrbit(kicks.planned.at(-1)!), T0 + 5000).r)).toBeLessThan(1e-3);
  });

  it('leads to the same place when somebody else flies the burn, and says whose it is', () => {
    const mine = node('n', T0 + 3000, 900, 40, -20);
    const own = flightPath(sys, low(), T0, [mine, node('m', T0 + 9000, 100)], [STRONG], null);
    const at = stateOnPatches(own.current, mine.ut)!;
    const theirs = { id: 'n', ut: mine.ut, dv: nodeDeltaVInertial(mine.dv, at.r, at.v), done: false, by: 'Auto' };
    const told = flightPath(sys, low(), T0, [theirs, node('m', T0 + 9000, 100)], [STRONG], null);
    const [a, b] = [own, told].map((x) => stateOnPatches(x.planned, T0 + 15_000)!);
    expect(v3.dist(a!.r, b!.r)).toBeLessThan(1);
    const marks = told.current.flatMap((x) => x.patch.markers).filter((m) => m.kind === 'maneuverNode');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ by: 'Auto' });
    expect(marks[0]!.value).toBeCloseTo(Math.hypot(900, 40, 20), 6);
  });
});

describe('what is left of a burn', () => {
  const EARTH = { mu: 3.986004418e14, radius: 6.371e6 };
  const around: Surroundings = { mu: () => EARTH.mu, clear: () => Infinity, about: (s) => s, met: () => null, looks: () => 1 };
  /** A third of a g and less: a quarter of an hour of thrust. */
  const stage: BurnStage = { kg: 120e3, thrust: 2.5e5, exhaust: 4430, left: 80e3, rise: 0, fade: 0 };
  const SIZE = 3130;

  it.each([
    ['lit in time', 0, 1, 0],
    ['lit half a minute late', 30, 1, 0],
    ['with an engine that gives less than it should', 0, 0.97, 0],
    ['after ten seconds in which nobody steered', 0, 1, 10],
  ])('leads to where the whole of it was to end, for hardly more: %s', (_what, late, strength, lost) => {
    const r = EARTH.radius + 300e3;
    const own = makeOrbit('b', EARTH.mu, { x: r, y: 0, z: 0 }, { x: 0, y: Math.sqrt(EARTH.mu / r), z: 0 }, 0);
    const node = propagate(own, 900);
    const dir = v3.normalize(node.v);
    const whole = planBurn([stage], SIZE)!;
    const lit = 900 - whole.middle;
    const { at: end } = flyBurn(around, { bodyId: 'b', ...propagate(own, lit), ut: lit }, dir, whole);
    const onto = makeOrbit('b', EARTH.mu, end.r, end.v, end.ut);

    let at: PushState = { bodyId: 'b', ...propagate(own, lit + late), ut: lit + late };
    let tanks: BurnStage[] = [{ ...stage, thrust: strength * stage.thrust }];
    let left: Vec3 | null = null;
    let spent = 0;
    for (let i = 0; i < 2000; i++) {
      left = pushOnto(around, at, onto, tanks.map((x) => ({ ...x, thrust: stage.thrust })), { up: 1, guess: left, ...(left && { looks: 1 }) });
      const size = v3.len(left);
      if (size < 0.02) break;
      const alone = i >= 100 && i < 100 + lost;
      const burn = planBurn(tanks, Math.min(alone ? Infinity : size, tanks[0]!.thrust / tanks[0]!.kg), 1)!;
      at = flyBurn(around, at, alone ? v3.normalize(v3.add(dir, { x: 0, y: 0, z: 0.4 })) : v3.scale(left, 1 / size), burn).at;
      tanks = stagesAfter(tanks, burn);
      spent += burn.dv;
    }
    expect(v3.len(missingTo(onto, at.r, at.v, at.ut))).toBeLessThan(0.1);
    expect(spent).toBeLessThan(1.01 * SIZE);
    const low = (o: Orbit): number => o.conic.p / (1 + o.conic.e);
    expect(Math.abs(low(makeOrbit('b', EARTH.mu, at.r, at.v, at.ut)) - low(onto))).toBeLessThan(15e3);
  });
});
