/**
 * The Armed tier as events (ARCHITECTURE 6.2; src/sim/island/armed.ts): an Armed member is not stepped and
 * not placed, and no wake-up is missed. The oracle of these tests is the rule itself, evaluated here on
 * every pair at every test tick from the members' states: a member that was Armed and is inside a margin at
 * a test tick has left the tier in that very tick, and none has left it without a reason.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { comStateOf, decodeIsland, type Island } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit/kepler';
import { assembleVessel, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, TICK0, VEHICLE, type Setup } from './helpers';

const TEST_TICKS = 12;

describe('the Armed tier', () => {
  let s: Setup;
  let mu: number;
  let radius: number;
  let leo: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    radius = s.system.body('earth').radius;
    leo = radius + 400_000;
  });

  /** The rule (6.2), on two vessels' own states. */
  function inside(a: Vessel, b: Vessel): boolean {
    const claim = s.deps.rules.claim;
    const d = v3.sub(b.r, a.r);
    const range = v3.len(d);
    const gap = range - structureOf(a).boundingRadius - structureOf(b).boundingRadius;
    let margin = claim.armedMarginBase;
    if (gap >= margin && range > 0) {
      const closing = -v3.dot(d, v3.sub(b.v, a.v)) / range;
      if (closing > 0) margin += claim.armedClosingTime * closing;
    }
    return gap < margin;
  }

  /** One step, judged by the oracle. `conic`: members that may leave the tier for an event of their conic. Returns the ids that left the tier. */
  function stepChecked(island: Island, conic: ReadonlySet<string> = new Set()): string[] {
    const before = new Map(island.members.map((m) => [m.vessel.id, m.mode]));
    island.step();
    const members = island.members.filter((m) => m.vessel.hold === null);
    const due = new Set<string>();
    if (island.tick % TEST_TICKS === 0) {
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const a = members[i]!;
          const b = members[j]!;
          const armedA = before.get(a.vessel.id) === 'armed';
          const armedB = before.get(b.vessel.id) === 'armed';
          if ((!armedA && !armedB) || !inside(a.vessel, b.vessel)) continue;
          if (armedA) due.add(a.vessel.id);
          if (armedB) due.add(b.vessel.id);
        }
      }
    }
    const left: string[] = [];
    for (const m of members) {
      if (before.get(m.vessel.id) !== 'armed') continue;
      const woke = m.mode !== 'armed';
      if (due.has(m.vessel.id)) expect(woke, `${m.vessel.id} is inside a margin at tick ${island.tick - TICK0} and still Armed`).toBe(true);
      else if (woke) expect(conic.has(m.vessel.id), `${m.vessel.id} left the tier at tick ${island.tick - TICK0} without a reason`).toBe(true);
      if (woke) left.push(m.vessel.id);
    }
    return left;
  }

  const capsule = (id: string, offset: Vec3, dv: Vec3 = v3.zero()): Vessel => orbiter(s.defs, id, 7, mu, leo, offset, dv);

  function arm(island: Island, ids: readonly string[]): void {
    for (const id of ids) island.settle(id);
    island.refreshMargins();
  }

  it('a cluster of sixteen coasting craft with relative speeds up to 10 m/s: over ten minutes every wake-up is the rule\'s, at its tick, and most ticks cost no test', () => {
    const island = islandAt(s, 'earth');
    let seed = 12345;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 - 0.5;
    };
    const ids: string[] = [];
    for (let k = 0; k < 16; k++) {
      const id = `c${String(k).padStart(2, '0')}`;
      ids.push(id);
      // Each falls toward the middle of the cluster, to pass it about 300 s from now.
      const at = { x: 3000 * rnd(), y: 3000 * rnd(), z: 3000 * rnd() };
      island.add(capsule(id, at, v3.add(v3.scale(at, -1 / 300), { x: 2 * rnd(), y: 2 * rnd(), z: 2 * rnd() })));
    }
    arm(island, ids);
    expect(island.members.filter((m) => m.mode === 'armed').length).toBeGreaterThan(8);
    let wakes = 0;
    for (let k = 0; k < 72_000; k++) wakes += stepChecked(island).length;
    expect(wakes).toBeGreaterThan(6);
    // 6,000 test ticks and 120 pairs: testing every pair every time would be 720,000 evaluations.
    expect(island.counters.armedTests).toBeLessThan(40_000);
    expect(island.counters.armedSweeps).toBeLessThan(12);
  });

  it('a piece that re-enters: by steps and by a rails advance it leaves the tier in the tick its conic meets the air, in the same state', () => {
    const make = (): Island => {
      const island = islandAt(s, 'earth');
      island.add(orbiter(s.defs, 'piece', 7, mu, radius + 200_000, v3.zero(), { x: -200, y: 0, z: 0 }));
      arm(island, ['piece']);
      return island;
    };
    const stepped = make();
    const advanced = make();
    expect(stepped.member('piece')!.mode).toBe('armed');
    const ev = stepped.nextEvent()!;
    expect(ev.kind).toBe('atmosphere');
    expect(ev.vesselId).toBe('piece');
    const simTop = s.defs.bodies['earth']!.atmosphere!.simTop;
    while (stepped.tick < ev.tick - 1) expect(stepChecked(stepped)).toEqual([]);
    expect(stepped.member('piece')!.mode).toBe('armed');
    expect(v3.len(stepped.stateOf('piece')!.r) - radius).toBeGreaterThan(simTop);
    expect(stepChecked(stepped, new Set(['piece']))).toEqual(['piece']);
    expect(stepped.member('piece')!.mode).toBe('integrated');
    expect(stepped.mustIntegrate()).toBe(true);
    expect(Math.abs(v3.len(stepped.stateOf('piece')!.r) - radius - simTop)).toBeLessThan(5);
    advanced.advanceTo(TICK0 + 10_000_000);
    expect(advanced.tick).toBe(ev.tick);
    expect(advanced.member('piece')!.mode).toBe('integrated');
    expect(v3.dist(comStateOf(advanced.member('piece')!.vessel).r, comStateOf(stepped.member('piece')!.vessel).r)).toBeLessThan(1e-6);
  });

  it('a closer at 300 m/s: the pair wakes at the first test tick inside 200 m + 2 s x 300 m/s, 2.6 s before the meeting, by steps and by a rails advance alike', () => {
    const make = (): Island => {
      const island = islandAt(s, 'earth');
      const station = capsule('station', v3.zero());
      // The closer's conic meets the station's 100 s from now at 300 m/s along the track.
      const meet = utOfTick(TICK0) + 100;
      const there = propagate(makeOrbit('earth', mu, station.r, station.v, utOfTick(TICK0)), meet);
      const back = propagate(makeOrbit('earth', mu, there.r, v3.add(there.v, v3.scale(v3.normalize(there.v), -300)), meet), utOfTick(TICK0));
      const closer = capsule('closer', v3.zero());
      closer.r = back.r;
      closer.v = back.v;
      island.add(station);
      island.add(closer);
      arm(island, ['station', 'closer']);
      return island;
    };
    const stepped = make();
    const advanced = make();
    expect(stepped.members.every((m) => m.mode === 'armed')).toBe(true);
    let left: string[] = [];
    while (left.length === 0 && stepped.tick < TICK0 + 12_100) left = stepChecked(stepped);
    expect(left.sort()).toEqual(['closer', 'station']);
    const gap = v3.dist(stepped.stateOf('closer')!.r, stepped.stateOf('station')!.r);
    expect(gap).toBeLessThan(820);
    expect(gap).toBeGreaterThan(820 - 300 * 0.1 - 5);
    expect((TICK0 + 12_000 - stepped.tick) / 120).toBeGreaterThan(2.5);
    expect((TICK0 + 12_000 - stepped.tick) / 120).toBeLessThan(2.8);
    // The advance is asked to pass the meeting: it lands on the tick of the wake-up, and the island must integrate from there.
    advanced.advanceTo(TICK0 + 1_000_000);
    expect(advanced.tick).toBe(stepped.tick);
    expect(advanced.members.every((m) => m.mode === 'rails' && m.tier === 'full')).toBe(true);
    expect(advanced.mustIntegrate()).toBe(true);
    expect(advanced.counters.armedTests).toBeLessThan(50);
  });

  it('a neighbour that ignites, and two that end their burns in one tick: the parked craft wakes when the rule says, never later', () => {
    const island = islandAt(s, 'earth');
    island.add(capsule('station', v3.zero()));
    island.add(orbiter(s.defs, 'ferry-a', 4, mu, leo, { x: 0, y: -1500, z: 0 }), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'ferry-b', 4, mu, leo, { x: 0, y: 1700, z: 0 }), { pilot: 'pilot-b', attended: true });
    arm(island, ['station', 'ferry-a', 'ferry-b']);
    expect(island.member('station')!.mode).toBe('armed');
    for (let k = 0; k < 600; k++) expect(stepChecked(island)).toEqual([]);
    // Ferry a burns along its nose, toward the station; ferry b, nose the same way, backs off under translation and comes back. Both stop in one tick.
    const burn = island.tick + 3;
    island.applyInput(input(burn, { kind: 'controls', vesselId: 'ferry-a', controls: controls({ throttle: 1 }), sasHold: null }));
    island.applyInput(input(burn, { kind: 'controls', vesselId: 'ferry-b', controls: controls({ translate: { x: 0, y: -1, z: 0 } }), sasHold: null }, 'pilot-b'));
    island.applyInput(input(burn + 420, { kind: 'controls', vesselId: 'ferry-a', controls: controls(), sasHold: null }));
    island.applyInput(input(burn + 420, { kind: 'controls', vesselId: 'ferry-b', controls: controls(), sasHold: null }, 'pilot-b'));
    let wokeAt = -1;
    for (let k = 0; k < 36_000 && wokeAt < 0; k++) if (stepChecked(island).includes('station')) wokeAt = island.tick;
    expect(wokeAt).toBeGreaterThan(burn);
    expect(island.member('ferry-a')!.vessel.id).toBe('ferry-a');
    const station = island.member('station')!.vessel;
    expect(inside(station, island.member('ferry-a')!.vessel) || inside(station, island.member('ferry-b')!.vessel)).toBe(true);
  });

  it('a conic that goes under the ground of an airless body: a rails advance does not carry the member through it', () => {
    const moon = s.system.body('moon');
    const island = islandAt(s, 'moon');
    const piece = assembleVessel(s.defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId: 'piece', joinedTick: TICK0, ids: seededCraftIds() } });
    const r0 = moon.radius + 100_000;
    piece.r = { x: r0, y: 0, z: 0 };
    piece.v = { x: 0, y: 0.9 * Math.sqrt(moon.mu / r0), z: 0 };
    piece.hold = null;
    piece.surface = 'none';
    piece.anchor = null;
    island.add(piece);
    arm(island, ['piece']);
    expect(island.member('piece')!.mode).toBe('armed');
    const gate = island.nextEvent()!;
    expect(gate.kind).toBe('wake');
    island.advanceTo(TICK0 + 100_000_000);
    expect(island.tick).toBe(gate.tick);
    // At the terrain gate it is on rails in the Full tier (the terrain work of the control tick is its), well above the ground.
    expect(island.member('piece')!.mode).toBe('rails');
    const gateAltitude = v3.len(island.stateOf('piece')!.r) - moon.radius;
    expect(gateAltitude).toBeGreaterThan(s.defs.bodies['moon']!.terrain!.maxElevation);
    expect(gateAltitude).toBeLessThan(s.defs.bodies['moon']!.terrain!.maxElevation + 2200);
    for (let guard = 0; guard < 4 && !island.mustIntegrate(); guard++) island.advanceTo(TICK0 + 100_000_000);
    expect(island.mustIntegrate()).toBe(true);
    expect(island.member('piece')!.mode).toBe('integrated');
    expect(v3.len(island.stateOf('piece')!.r) - moon.radius).toBeGreaterThan(-1);
  });

  it('an Armed member\'s state is a function of the tick: reading it changes nothing, and an island restored from its codec goes on to the same hash', () => {
    const make = (): Island => {
      const island = islandAt(s, 'earth');
      island.add(orbiter(s.defs, 'alpha', 4, mu, leo), { pilot: PILOT, attended: true });
      island.add(capsule('bravo', { x: 300, y: 900, z: 0 }, { x: 0, y: 0.4, z: 0 }));
      island.add(capsule('charlie', { x: -200, y: -1100, z: 300 }, { x: 0.2, y: 0, z: 0 }));
      arm(island, ['alpha', 'bravo', 'charlie']);
      return island;
    };
    const quiet = make();
    const read = make();
    expect(quiet.tierOf('bravo')).toBe('armed');
    expect(quiet.tierOf('charlie')).toBe('armed');
    let restored: Island | null = null;
    for (let k = 0; k < 900; k++) {
      quiet.step();
      read.step();
      void read.members;
      void read.stateOf('bravo');
      restored?.step();
      if (k === 333) restored = decodeIsland(s.deps, read.encode());
    }
    expect(quiet.tierOf('bravo')).toBe('armed');
    expect(read.hash()).toBe(quiet.hash());
    expect(restored!.hash()).toBe(quiet.hash());
    // A rails advance does not touch an Armed member either: stepped or advanced to a tick, it is in the same state there.
    const before = quiet.member('bravo')!.vessel;
    const q = { ...before.q };
    const advanced = decodeIsland(s.deps, quiet.encode());
    for (let k = 0; k < 480; k++) quiet.step();
    while (advanced.tick < quiet.tick) advanced.advanceTo(quiet.tick);
    const a = advanced.member('bravo')!.vessel;
    const b = quiet.member('bravo')!.vessel;
    expect(advanced.tierOf('bravo')).toBe('armed');
    expect(v3.dist(a.r, b.r)).toBe(0);
    expect(v3.dist(a.v, b.v)).toBe(0);
    expect(a.q).toEqual(q);
    expect(a.sun).toEqual(b.sun);
    expect(a.age).toBe(b.age);
  });

  it('300 coasting members in a train 400 m apart: 1,200 steps evaluate the rule a few times per member and place nobody', () => {
    const island = islandAt(s, 'earth');
    const ids: string[] = [];
    const base = capsule('base', v3.zero());
    const orbit = makeOrbit('earth', mu, base.r, base.v, utOfTick(TICK0));
    const speed = v3.len(base.v);
    for (let k = 0; k < 300; k++) {
      const id = `t${String(k).padStart(3, '0')}`;
      const at = propagate(orbit, utOfTick(TICK0) + (k * 400) / speed);
      const v = capsule(id, v3.zero());
      v.r = at.r;
      v.v = at.v;
      island.add(v);
      ids.push(id);
    }
    arm(island, ids);
    for (let k = 0; k < 1200; k++) island.step();
    expect(island.members.every((m) => m.mode === 'armed')).toBe(true);
    expect(island.counters.armedTests).toBeLessThan(300 * 8);
    expect(island.counters.armedSweeps).toBeLessThanOrEqual(2);
  });
});
