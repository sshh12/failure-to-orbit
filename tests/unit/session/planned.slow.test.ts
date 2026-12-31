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
    expect(s.readouts.thrust).toBe(0);
    expect(Math.abs(s.readouts.apoapsisAltitude / promised - 1)).toBeLessThan(0.002);
    lever(1, 2);
    expect(sim.peek().readouts.thrust).toBe(0);
    // On its way back to closed the lever lights nothing.
    for (let at = 0.95; at > 0; at -= 0.05) lever(at, 1 / 30);
    expect(sim.peek().readouts.thrust).toBe(0);
    lever(0, 1 / 30);
    lever(0.6, 1);
    s = sim.peek();
    expect(s.readouts.thrust).toBeGreaterThan(0);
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
    expect(sim.peek().readouts.thrust).toBeGreaterThan(0);
  }, 60_000);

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
    expect(sim.peek().patches.planned[0]!.burn!.tStart).toBeCloseTo(sim.peek().simUt, 0);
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
