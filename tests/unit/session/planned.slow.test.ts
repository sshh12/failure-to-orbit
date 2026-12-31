/** A planned burn as a pilot flies it: by the countdown, under the hold on the node. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { Patch } from '@/core/contracts/sim';
import { conicPosition } from '@/core/math/conic';
import { v3 } from '@/core/math/vec3';
import { controls, flatTerrain, loadLibrary, makeSim, orbitScenario, stepUntil } from './fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const inOrbit = (): Promise<LocalSession> => makeSim(defs, orbitScenario(defs.scenarios['lunar-direct']!, 't-planned', 'earth', 300e3, 320e3, 4), flatTerrain(defs));
const steps = (sim: LocalSession, seconds: number): void => {
  for (let i = 0; i < Math.round(seconds / PHYSICS_DT); i++) sim.step();
};
/** More than the hold's own thrusters give, and far less than an engine, N. */
const THRUSTERS = 5e3;
const apoapsis = (p: Patch | undefined): number => p!.conic.p / (1 - p!.conic.e) - defs.bodies['earth']!.radius;
const hold = (sim: LocalSession): void => {
  sim.commands.setSasEnabled(true);
  sim.commands.setRcsEnabled(true);
  expect(sim.commands.setSasMode('maneuver').ok).toBe(true);
};

describe('a planned burn', () => {
  it('leads where the map says, goes on saying so while it burns, and takes a change in the middle of it as a change of the rest', async () => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 260);
    sim.commands.setNode(id, { dv: { prograde: 1200 } });
    const promised = apoapsis(sim.peek().patches.planned[0]);
    expect(sim.peek().patches.kept).toBeUndefined();
    hold(sim);
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 0, 120 * 300);
    sim.setControls(controls({ throttle: 1 }));
    stepUntil(sim, (s) => s.readouts.nodeBurn!.dvRemainingMag < 500, 120 * 400);
    let s = sim.peek();
    expect(Math.abs(apoapsis(s.patches.planned[0]) / promised - 1)).toBeLessThan(0.002);
    expect(apoapsis(s.patches.current[0])).toBeLessThan(0.7 * promised);
    expect(apoapsis(s.patches.kept![0])).toBeCloseTo(promised, -4);
    // Where the plan began is behind the ship, and the burn that is left begins at the ship.
    expect(s.patches.planned[0]!.burn!.tStart).toBeCloseTo(s.simUt, 0);

    sim.commands.setNode(id, { dv: { prograde: 1300 } });
    s = sim.peek();
    expect(s.readouts.nodeBurn!.dvRemainingMag).toBeCloseTo(600, -1);
    const changed = apoapsis(s.patches.planned[0]);
    expect(changed).toBeGreaterThan(promised + 100e3);
    const fade = defs.parts['vela-2v']!.modules.find((m) => m.type === 'engine')!.spoolDown;
    stepUntil(sim, (x) => x.readouts.nodeBurn!.dvRemainingMag < (fade * x.readouts.thrust) / x.readouts.mass, 120 * 400);
    sim.setControls(controls());
    steps(sim, 4);
    s = sim.peek();
    expect(Math.abs(s.readouts.apoapsisAltitude / changed - 1)).toBeLessThan(0.005);
    const p = conicPosition(s.patches.current[0]!.conic, Math.PI);
    expect(v3.len(p)).toBeGreaterThan(defs.bodies['earth']!.radius + promised);
  }, 120_000);

  it('ends by itself where it was planned to, with the lever still open, and the lever counts again once it was closed', async () => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 260);
    sim.commands.setNode(id, { dv: { prograde: 400 }, cuts: true });
    const promised = apoapsis(sim.peek().patches.planned[0]);
    hold(sim);
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 0, 120 * 300);
    // The page says where its lever stands in every frame.
    const lever = (at: number, seconds: number): void => {
      for (let i = 0; i < seconds * 60; i++) {
        sim.setControls(controls({ throttle: at }));
        sim.step();
        sim.step();
      }
    };
    for (let at = 0.05; at < 1; at += 0.05) lever(at, 1 / 30);
    let ended = 0;
    for (let i = 0; i < 200 && ended === 0; i++) {
      lever(1, 1);
      ended = sim.peek().events.filter((e) => e.type === 'nodeCompleted').length;
    }
    expect(ended).toBe(1);
    let s = sim.peek();
    expect(s.nodes).toEqual([]);
    expect(s.readouts.thrust).toBeLessThan(THRUSTERS);
    expect(Math.abs(s.readouts.apoapsisAltitude / promised - 1)).toBeLessThan(0.002);
    lever(1, 2);
    expect(sim.peek().readouts.thrust).toBeLessThan(THRUSTERS);
    // On its way back to closed the lever lights nothing, though a finger does not draw it down evenly.
    for (let at = 0.95; at > 0; at -= 0.05) {
      lever(at, 1 / 30);
      lever(at + 0.01, 1 / 30);
    }
    expect(sim.peek().readouts.thrust).toBeLessThan(THRUSTERS);
    lever(0, 1 / 30);
    lever(0.6, 1);
    s = sim.peek();
    expect(s.readouts.thrust).toBeGreaterThan(THRUSTERS);
  }, 120_000);

  it('is the hand\'s to end once the lever was moved in it', async () => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 100);
    sim.commands.setNode(id, { dv: { prograde: 100 }, cuts: true });
    hold(sim);
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 0, 120 * 300);
    sim.setControls(controls({ throttle: 1 }));
    steps(sim, 3);
    expect(sim.peek().readouts.nodeBurn!.cuts).toBe(true);
    sim.setControls(controls({ throttle: 0.9 }));
    expect(sim.peek().readouts.nodeBurn!.cuts).toBeUndefined();
    stepUntil(sim, (s) => s.nodes.length === 0, 120 * 200);
    expect(sim.peek().readouts.thrust).toBeGreaterThan(THRUSTERS);
  }, 60_000);

  it('is not begun by a tap on the lever long before it', async () => {
    const sim = await inOrbit();
    sim.commands.setNode(sim.commands.addNode(sim.peek().simUt + 275), { dv: { prograde: 1500 } });
    hold(sim);
    sim.setControls(controls({ throttle: 1 }));
    steps(sim, 0.5);
    sim.setControls(controls());
    steps(sim, 5);
    const s = sim.peek();
    const light = s.patches.planned[0]!.burn!.tStart - s.simUt;
    expect(light).toBeGreaterThan(100);
    expect(Math.abs(s.readouts.nodeBurn!.timeToBurnStart! - light)).toBeLessThan(1);
  }, 60_000);

  it('goes to where a change in the middle of it leads, also when more was made of it than is asked now', async () => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 150);
    sim.commands.setNode(id, { dv: { prograde: 300 }, cuts: true });
    hold(sim);
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 0, 120 * 300);
    sim.setControls(controls({ throttle: 1 }));
    stepUntil(sim, (s) => s.readouts.nodeBurn!.dvRemainingMag < 50, 120 * 400);
    sim.setControls(controls());
    steps(sim, 3);
    sim.commands.setNode(id, { dv: { prograde: 200, normal: 90 } });
    const left = sim.peek().readouts.nodeBurn!.dvRemainingMag;
    expect(left).toBeGreaterThan(80);
    steps(sim, 1);
    expect(sim.peek().nodes.map((n) => n.id)).toEqual([id]);
    // (The ship turns round for it.)
    steps(sim, 40);
    const promised = apoapsis(sim.peek().patches.planned[0]);
    sim.setControls(controls({ throttle: 1 }));
    stepUntil(sim, (s) => s.nodes.length === 0, 120 * 200);
    expect(Math.abs(sim.peek().readouts.apoapsisAltitude / promised - 1)).toBeLessThan(0.005);
  }, 120_000);

  /** The page says where its lever stands in every frame. */
  const frames = (sim: LocalSession, throttle: number, seconds: number, until: () => boolean = () => false): void => {
    for (let i = 0; i < seconds * 60 && !until(); i++) {
      sim.setControls(controls({ throttle }));
      sim.step();
      sim.step();
    }
  };

  it('is flown whole though the nose points the other way when the engine is lit', async () => {
    const sim = await inOrbit();
    sim.commands.setNode(sim.commands.addNode(sim.peek().simUt + 200), { dv: { prograde: 300 }, cuts: true });
    const promised = apoapsis(sim.peek().patches.planned[0]);
    hold(sim);
    sim.commands.setNavballMode('orbit');
    sim.commands.setSasMode('retrograde');
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 5, 120 * 300);
    sim.commands.setSasMode('maneuver');
    frames(sim, 0, 5);
    frames(sim, 1, 150, () => sim.peek().nodes.length === 0);
    frames(sim, 1, 2);
    expect(Math.abs(sim.peek().readouts.apoapsisAltitude / promised - 1)).toBeLessThan(0.005);
    expect(sim.peek().readouts.thrust).toBeLessThan(THRUSTERS);
  }, 120_000);

  it.each([
    ['aside', 290, 12],
    ['back', 270, 0],
  ])('changed in its last seconds it is ended when the ship has turned to what is left: %s', async (_way, prograde, normal) => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 150);
    sim.commands.setNode(id, { dv: { prograde: 300 }, cuts: true });
    hold(sim);
    stepUntil(sim, (s) => s.readouts.nodeBurn!.timeToBurnStart! <= 0, 120 * 300);
    frames(sim, 1, 100, () => sim.peek().readouts.nodeBurn!.dvRemainingMag < 10);
    sim.commands.setNode(id, { dv: { prograde, normal } });
    const promised = apoapsis(sim.peek().patches.planned[0]);
    frames(sim, 1, 5);
    expect(sim.peek().readouts.thrust).toBeLessThan(THRUSTERS);
    expect(sim.peek().readouts.nodeBurn!.turns).toBe(true);
    frames(sim, 1, 200, () => sim.peek().nodes.length === 0);
    frames(sim, 1, 2);
    expect(sim.peek().readouts.thrust).toBeLessThan(THRUSTERS);
    expect(Math.abs(sim.peek().readouts.apoapsisAltitude - promised)).toBeLessThan(THRUSTERS);
  }, 120_000);

  it('is smaller by what was pushed minutes before it, ends by itself all the same, and comes after what is planned before it', async () => {
    const sim = await inOrbit();
    const later = sim.commands.addNode(sim.peek().simUt + 290);
    sim.commands.setNode(later, { dv: { prograde: 300 }, cuts: true });
    hold(sim);
    for (const [throttle, seconds] of [[0.2, 0.2], [0.4, 2], [0.2, 0.2], [0, 3]] as const) frames(sim, throttle, seconds);
    const { nodes, readouts } = sim.peek();
    expect(nodes[0]!.dv.prograde).toBeLessThan(298);
    expect(readouts.nodeBurn!.cuts).toBe(true);
    const sooner = sim.commands.addNode(sim.peek().simUt + 100);
    sim.commands.setNode(sooner, { dv: { normal: 40 }, cuts: true });
    steps(sim, 1);
    const s = sim.peek();
    expect(s.nodes.map((n) => n.id)).toEqual([sooner, later]);
    expect(s.readouts.nodeBurn!.nodeId).toBe(sooner);
    expect(s.patches.planned.map((p) => p.afterNodeId)).toEqual([sooner, later]);
  }, 60_000);

  it('made with the thrusters alone stays until it is made, however long that takes', async () => {
    const sim = await makeSim(defs, orbitScenario(defs.scenarios['lunar-direct']!, 't-thrusters', 'earth', 300e3, 320e3, 5), flatTerrain(defs));
    sim.commands.setNode(sim.commands.addNode(sim.peek().simUt + 60), { dv: { prograde: 5 } });
    hold(sim);
    steps(sim, 60);
    sim.setControls(controls({ translate: { x: 0, y: 1, z: 0 } }));
    let left = Infinity;
    stepUntil(sim, (s) => {
      left = s.readouts.nodeBurn?.dvRemainingMag ?? left;
      return s.nodes.length === 0;
    }, 120 * 400);
    expect(sim.peek().nodes).toEqual([]);
    expect(left).toBeLessThan(0.3);
  }, 120_000);

  it('that was not flown is over a minute later, and the hold is for the next one', async () => {
    const sim = await inOrbit();
    const now = sim.peek().simUt;
    const first = sim.commands.addNode(now + 30);
    const second = sim.commands.addNode(now + 2000);
    sim.commands.setNode(first, { dv: { prograde: 40 } });
    sim.commands.setNode(second, { dv: { prograde: 0, normal: 90 } });
    hold(sim);
    steps(sim, 60);
    // It can still be flown: the path shows where it leads if the engine is lit now.
    expect(sim.peek().nodes.map((n) => n.id)).toEqual([first, second]);
    expect(sim.peek().simUt - sim.peek().patches.planned[0]!.burn!.tStart).toBeLessThan(1.1);
    steps(sim, 45);
    const s = sim.peek();
    expect(s.nodes.map((n) => n.id)).toEqual([second]);
    expect(s.events.some((e) => e.type === 'nodeCompleted')).toBe(false);
    expect(s.readouts.nodeBurn!.nodeId).toBe(second);
    expect(s.readouts.sasMode).toBe('maneuver');
  }, 60_000);

  it('that has no push yet waits for one, however near its time is', async () => {
    const sim = await inOrbit();
    const id = sim.commands.addNode(sim.peek().simUt + 20);
    steps(sim, 10);
    expect(sim.peek().nodes).toHaveLength(1);
    sim.commands.setNode(id, { dv: { prograde: 5 } });
    steps(sim, 1);
    sim.commands.setNode(id, { dv: { prograde: 0 } });
    steps(sim, 1);
    expect(sim.peek().nodes).toHaveLength(1);
  }, 60_000);
});
