/**
 * TWO LINES OF THE HUD THAT SAID SOMETHING FALSE (flight-view round 2; round 1 read them in the mission's pictures,
 * out/screens/mission-menu/sheets/):
 *  (a) the burn panel read "BURNING T+ 2:56" with the throttle at 0 % after the injection had ended (07-tli-complete,
 *      09-lunar-orbit): its word followed the node's start time alone. Now it follows what the burn is doing
 *      (src/ui/model.ts `nodeBurnPhase`): coasting to it, burning, done, overdue;
 *  (b) the launch panel read "LAUNCH · Moon" while standing on the Moon (10-lunar-touchdown): the target set since the
 *      injection was the body underfoot. Now a launch panel names a target one can launch to from here
 *      (`launchPanelView`): the body underfoot reads as no target, with the way to pick one.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { NodeBurnInfo, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { buildMfdPage } from '@/ui/mfd/mfdPainter';
import { altitudeSource, describeFlight, describeNodeBurn, launchPanelView, NO_RADAR, NODE_BURN_DONE_SHARE, nodeBurnPhase, TERRAIN_NOTICE_DELAY, terrainPendingFor } from '@/ui/model';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

/** A scene's snapshot with a 1,000 m/s prograde node and the burn bookkeeping and thrust given. */
function withBurn(burn: { left: number; toStart: number | null; thrust: number }, planned = 1000): SimSnapshot {
  const s = createFakeSim(defs, { scene: 'lowOrbit' }).snapshot();
  const node = { id: 'n1', ut: s.ut + 600, dv: { prograde: planned, normal: 0, radial: 0 } };
  const nb: NodeBurnInfo = {
    nodeId: node.id,
    dvRemaining: { x: burn.left, y: 0, z: 0 },
    dvRemainingMag: burn.left,
    burnTime: burn.toStart === null ? null : burn.left / 10,
    timeToBurnStart: burn.toStart,
    timeToNode: burn.toStart ?? 0,
    insufficientDeltaV: false,
  };
  const stages = s.staging.stages.map((stage, i) => (i === 0 ? { ...stage, fired: true, propellantFraction: 0.5, thrustVac: 5e5 } : stage));
  return { ...s, nodes: [node], staging: { ...s.staging, stages, nextStage: 1 }, readouts: { ...s.readouts, nodeBurn: nb, thrust: burn.thrust, throttle: burn.thrust > 0 ? 1 : 0 } };
}

describe('the burn panel says what the burn is doing', () => {
  it('coasting to it: "Burn in T-", pulsing in its last ten seconds', () => {
    const far = describeNodeBurn(withBurn({ left: 1000, toStart: 120, thrust: 0 }))!;
    expect(far).toMatchObject({ phase: 'coasting', word: 'Burn in', imminent: false });
    expect(far.startIn.startsWith('T−') || far.startIn.startsWith('T-')).toBe(true);
    expect(describeNodeBurn(withBurn({ left: 1000, toStart: 6, thrust: 0 }))).toMatchObject({ phase: 'coasting', imminent: true });
    // An engine burning for something else (an ascent with the node far ahead) delivers none of the node: still coasting to it.
    expect(nodeBurnPhase(withBurn({ left: 1000, toStart: 300, thrust: 5e5 }))).toBe('coasting');
  });

  it('burning: thrust on and the burn under way (its start come, or an early ignition that delivers)', () => {
    const on = describeNodeBurn(withBurn({ left: 600, toStart: -40, thrust: 5e5 }))!;
    expect(on).toMatchObject({ phase: 'burning', word: 'Burning', imminent: false });
    expect(on.startIn.startsWith('T+')).toBe(true);
    expect(nodeBurnPhase(withBurn({ left: 950, toStart: 3, thrust: 5e5 }))).toBe('burning');
    // The thrusters' last tenths on the main engine after the residual: still burning while thrust is on.
    expect(nodeBurnPhase(withBurn({ left: 0.4, toStart: -176, thrust: 2e4 }))).toBe('burning');
  });

  it('goes by the engines in use: not by the lever over dry tanks, nor by the thrusters that hold the nose, but as long as the thrust fades', () => {
    const inUse = (fraction: number, thrust: number, throttle: number, left: number): SimSnapshot => {
      const s = withBurn({ left, toStart: -65, thrust: 0 });
      const [any] = s.staging.stages;
      const stages = [{ ...any!, fired: true, propellantFraction: null, thrustVac: 37e6 }, { ...any!, fired: true, propellantFraction: fraction, thrustVac: 750e3 }];
      return { ...s, staging: { ...s.staging, stages, nextStage: 2 }, readouts: { ...s.readouts, thrust, throttle } };
    };
    expect(nodeBurnPhase(inUse(0.5, 749e3, 0, 28.9))).toBe('burning');
    expect(nodeBurnPhase(inUse(0.5, 1490, 0, 0.4))).toBe('done');
    expect(nodeBurnPhase(inUse(0, 0, 1, 300))).toBe('overdue');
    expect(nodeBurnPhase(inUse(0, 1490, 1, 300))).toBe('overdue');
  });

  it('done: thrust off and no more than the stated share left - the injection\'s 0.4 m/s and the orbit insertion\'s 0.3 m/s (THE FALSE LINE: it read "BURNING T+ 2:56")', () => {
    const tli = describeNodeBurn(withBurn({ left: 0.4, toStart: -176, thrust: 0 }, 3100))!;
    expect(tli).toMatchObject({ phase: 'done', word: 'Burn done', startIn: '' });
    expect(nodeBurnPhase(withBurn({ left: 0.3, toStart: -115, thrust: 0 }, 900))).toBe('done');
    expect(nodeBurnPhase(withBurn({ left: 0.9, toStart: -10, thrust: 0 }))).toBe('done');
    expect(nodeBurnPhase(withBurn({ left: NODE_BURN_DONE_SHARE * 10, toStart: -10, thrust: 0 }, 10))).toBe('done');
    // A hundredth of a long burn is still to be flown.
    expect(nodeBurnPhase(withBurn({ left: 9, toStart: -10, thrust: 0 }))).toBe('overdue');
    // A burn flown a little early and finished before its planned start is done too.
    expect(nodeBurnPhase(withBurn({ left: 0.2, toStart: 2, thrust: 0 }))).toBe('done');
  });

  it('overdue: thrust off, the start passed, more than that share left (never lit, or stopped short)', () => {
    const late = describeNodeBurn(withBurn({ left: 1000, toStart: -30, thrust: 0 }))!;
    expect(late).toMatchObject({ phase: 'overdue', word: 'Overdue', imminent: false });
    expect(late.startIn.startsWith('T+')).toBe(true);
    expect(nodeBurnPhase(withBurn({ left: 40, toStart: -200, thrust: 0 }))).toBe('overdue');
    // No engine: the node's own time stands for the start.
    expect(nodeBurnPhase(withBurn({ left: 1000, toStart: null, thrust: 0 }))).toBe('coasting');
  });
});

/** A scene's snapshot with the target set by the session's own command (null: none). */
function scene(name: FakeScene, target: string | null): SimSnapshot {
  const sim = createFakeSim(defs, { scene: name });
  if (target !== null) expect(sim.commands.setTarget({ kind: 'body', id: target }).ok, `target ${target}`).toBe(true);
  return sim.snapshot();
}

describe('the launch panel names a target one can launch to from here', () => {
  it('on the Moon with the Moon targeted (THE FALSE LINE: "LAUNCH · Moon"): no target, and the way to pick one is the map', () => {
    const s = scene('lunarSurface', 'moon');
    expect(s.vessels.find((v) => v.id === s.activeVesselId)?.bodyId).toBe('moon');
    const p = launchPanelView(s, defs, true)!;
    expect(p).toMatchObject({ none: true, name: null, chip: null, hint: 'map', offered: [], rows: false });
  });

  it('on the Moon with the Earth targeted (picked in the map): the Earth is named', () => {
    expect(launchPanelView(scene('lunarSurface', 'earth'), defs, true)).toMatchObject({ none: false, name: 'Earth', chip: null, hint: null });
  });

  it('on the Moon without a target: no panel (nothing to offer from there, nothing targeted)', () => {
    expect(launchPanelView(scene('lunarSurface', null), defs, true)).toBeNull();
  });

  it('on the pad: the Moon offered; targeted, its chip lit; not targeted, "No target" with the buttons', () => {
    const lit = launchPanelView(scene('pad', 'moon'), defs, true)!;
    expect(lit.offered).toContain('moon');
    expect(lit).toMatchObject({ chip: 'moon', name: null, none: false, hint: null, rows: true });
    expect(launchPanelView(scene('pad', null), defs, true)).toMatchObject({ chip: null, name: null, none: true, hint: 'buttons' });
    // Without the commands to set a target, nothing is offered and there is nothing to show.
    expect(launchPanelView(scene('pad', null), defs, false)).toBeNull();
  });

  it('in flight: no launch panel', () => {
    expect(launchPanelView(scene('lowOrbit', 'moon'), defs, true)).toBeNull();
  });
});

describe('the terrain notice (B19 of the trailer effort: it flashed for single frames)', () => {
  it('shows once the work has been pending TERRAIN_NOTICE_DELAY, never for a frame or two, and goes at once', () => {
    const run = (pattern: boolean[]): boolean[] => {
      let t = 0;
      return pattern.map((p) => (t = terrainPendingFor(t, p, 1 / 60)) >= TERRAIN_NOTICE_DELAY);
    };
    expect(run([false, true, true, false, true, false])).toEqual([false, false, false, false, false, false]);
    const long = run(Array.from({ length: 30 }, () => true));
    // (The frame that reaches 0.25 s, or the next where the sum of 1/60 falls a rounding short of it.)
    expect(long.indexOf(true)).toBeGreaterThanOrEqual(Math.ceil(TERRAIN_NOTICE_DELAY * 60) - 1);
    expect(long.indexOf(true)).toBeLessThanOrEqual(Math.ceil(TERRAIN_NOTICE_DELAY * 60));
    expect(run([...Array.from({ length: 30 }, () => true), false]).at(-1)).toBe(false);
  });
});

describe('the altimeter near the ground', () => {
  it('reads the radar altitude only over ground that is final: over coarse ground it reads the altitude it is sure of', () => {
    const s = createFakeSim(defs, { scene: 'lowOrbit' }).snapshot();
    const low = (complete: boolean): SimSnapshot => ({ ...s, readouts: { ...s.readouts, altitudeRadar: 800 }, terrain: { ...s.terrain, complete } });
    expect(altitudeSource(low(true))).toBe('radar');
    expect(altitudeSource(low(false))).toBe('asl');
    // A pilot who asked for the radar, and the landing page, are told that there is none, not a number over a coarse surface.
    expect(describeFlight(low(true), 'radar').altitude).toBe('800\u202fm');
    expect(describeFlight(low(false), 'radar').altitude).toBe(NO_RADAR);
    const page = (complete: boolean): Record<string, string> => Object.fromEntries(buildMfdPage('landing', low(complete), defs).rows.map((r) => [r.label, r.value]));
    expect(page(false)).toMatchObject({ 'Radar alt': NO_RADAR, Terrain: 'COARSE' });
    expect(page(true)).toMatchObject({ Terrain: 'FINAL' });
    // High up it reads the surface everybody has.
    const high: SimSnapshot = { ...low(false), readouts: { ...s.readouts, altitudeRadar: 9000 } };
    expect(describeFlight(high, 'radar').altitude).not.toBe(NO_RADAR);
  });
});
