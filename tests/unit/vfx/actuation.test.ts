/**
 * A PLUME IS DRAWN ONLY WHILE THE SIMULATION APPLIES ITS FORCE (src/render/vfx/actuation.ts): nothing of
 * a vessel on rails whatever its module states read; a residual flame aged by the universe's seconds since the cut, the
 * same at x1, under physics warp and on rails.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { firstPresentableVehicleId } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { appliesForce, drawnPlumeClusters, loadVfxData, ShutdownClock, statesWouldDraw, type VfxData } from '@/render/vfx';
import { assembleVessel, setModuleStateForLab, vesselPartSnapshots } from '@/sim/vessel/public';

let defs: DefLibrary;
let data: VfxData;

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  data = loadVfxData(defs);
});

/** The first presentable vehicle with `stagesAlreadyFired` stages gone, as a vessel snapshot (integrated unless said). */
const vesselOf = (stagesAlreadyFired: number, mode: VesselSnapshot['translationMode'] = 'integrated'): VesselSnapshot => {
  const vehicleId = firstPresentableVehicleId(defs)!;
  const parts = vesselPartSnapshots(assembleVessel(defs, vehicleId, { stagesAlreadyFired }));
  const base = createFakeSim(defs, { scene: 'pad' }).peek().vessels[0]!;
  return { ...base, parts, q: quat.identity(), translationMode: mode };
};

/** The lander stage's RCS at `level` on its first thruster (the mission's trim as rails began: 0.075). */
const rcsAt = (vessel: VesselSnapshot, level: number): void => {
  const part = vessel.parts.find((p) => p.def === 'heron-descent-stage')!;
  const idx = defs.parts[part.def]!.modules.findIndex((m) => m.type === 'rcs');
  const levels = new Array(16).fill(0);
  levels[0] = level;
  setModuleStateForLab(vessel.parts, part.instanceId, idx, { enabled: true, levels });
};

/** Every engine of the part type stated so (an engine cut `shutdownAge` seconds ago, as the module says). */
const engineState = (vessel: VesselSnapshot, partDef: string, patch: Record<string, unknown>): void => {
  for (const p of vessel.parts) {
    if (p.def !== partDef) continue;
    const idx = defs.parts[p.def]!.modules.findIndex((m) => m.type === 'engine');
    setModuleStateForLab(vessel.parts, p.instanceId, idx, { active: true, throttleActual: 0, thrust: 0, massFlow: 0, ambientPressure: 0, ignitionAge: 30, shutdownAge: -1, ...patch });
  }
};

const withAge = (vessel: VesselSnapshot, partDef: string, shutdownAge: number): VesselSnapshot => {
  const v = { ...vessel, parts: vessel.parts.map((p) => ({ ...p, modules: p.modules.map((m) => ({ ...m })) })) } as VesselSnapshot;
  engineState(v, partDef, { shutdownAge });
  return v;
};

describe('on rails nothing fires and nothing is drawn firing (rule 1)', () => {
  it('the rule reads the vessel: rails no, integrated and landed yes', () => {
    expect(appliesForce(vesselOf(0, 'rails'))).toBe(false);
    expect(appliesForce(vesselOf(0, 'integrated'))).toBe(true);
    expect(appliesForce(vesselOf(0, 'landed'))).toBe(true);
  });

  it("the mission's coast home: an RCS level of 0.075 frozen by rails draws nothing; the same level integrated is a jet", () => {
    const clock = new ShutdownClock();
    const coasting = vesselOf(6, 'rails');
    rcsAt(coasting, 0.075);
    expect(statesWouldDraw(coasting, data.rcs.minLevel)).toBe(true);
    clock.begin(938685832.667);
    clock.observe(coasting);
    expect(drawnPlumeClusters(defs, data, coasting, 0, clock)).toHaveLength(0);
    const firing = { ...coasting, translationMode: 'integrated' as const };
    const jets = drawnPlumeClusters(defs, data, firing, 0, clock);
    expect(jets).toHaveLength(1);
    expect(jets[0]!.kind).toBe('rcs');
    expect(jets[0]!.nozzles[0]!.throttle).toBeCloseTo(0.075, 9);
  });

  it('an engine whose throttle stands over 0 on rails draws no flame; a vessel with nothing lit has nothing to draw', () => {
    const clock = new ShutdownClock();
    const v = vesselOf(0, 'rails');
    engineState(v, 'atlas-9m', { throttleActual: 1, thrust: 3.9e6, massFlow: 1200, ambientPressure: 101325 });
    clock.begin(1e8);
    clock.observe(v);
    expect(drawnPlumeClusters(defs, data, v, 0, clock)).toHaveLength(0);
    expect(drawnPlumeClusters(defs, data, { ...v, translationMode: 'integrated' }, 0, clock)).toHaveLength(1);
    const idle = vesselOf(0, 'rails');
    expect(statesWouldDraw(idle, data.rcs.minLevel)).toBe(false);
  });
});

describe("what fades by age fades by the universe's seconds since the cut (rule 2)", () => {
  /** The age the clock gives the booster's engines after observing a vessel whose stated age is `stated` at `ut`. */
  const ageAt = (clock: ShutdownClock, v: VesselSnapshot, ut: number): number => {
    clock.begin(ut);
    clock.observe(v);
    clock.end();
    const part = v.parts.find((p) => p.def === 'atlas-9m')!;
    const mi = defs.parts[part.def]!.modules.findIndex((m) => m.type === 'engine');
    const m = part.modules[mi]!;
    if (m.type !== 'engine') throw new Error('expected an engine');
    return clock.age(v, part, mi, m.shutdownAge);
  };

  it('integrated (the simulation counts): the age is the stated one; on rails (the count stands): the universe goes on', () => {
    const base = vesselOf(0);
    const clock = new ShutdownClock();
    const ut0 = 9.3e8;
    // x1: the simulation's count goes with the clock (to the float64 resolution of a time of 9e8 s: 1e-7 s).
    for (let k = 0; k <= 60; k++) expect(ageAt(clock, withAge(base, 'atlas-9m', k / 60), ut0 + k / 60)).toBeCloseTo(k / 60, 6);
    // Rails begin 1 s after the cut: the stated age stands at 1 s for an hour, a day.
    for (const s of [5, 60, 3600, 86400]) expect(ageAt(clock, withAge(base, 'atlas-9m', 1), ut0 + s)).toBeCloseTo(s, 6);
    // Off rails again, the simulation counts on from where it stood: the universe's count is kept.
    expect(ageAt(clock, withAge(base, 'atlas-9m', 1 + 1 / 60), ut0 + 86400 + 1 / 60)).toBeCloseTo(86400 + 1 / 60, 6);
  });

  it('N seconds after the cut are the same at x1, under physics warp, on rails and in one step', () => {
    const base = vesselOf(0);
    const ut0 = 9.3e8;
    const ends: number[] = [];
    for (const [stepsPerSecond, counts] of [
      [60, true], // x1, the simulation counting
      [15, true], // x4: a quarter as many frames, each four times as long
      [60, false], // rails at once: the count stands at 0
      [0, false], // one step: the cut, then 60 s later
    ] as const) {
      const clock = new ShutdownClock();
      ageAt(clock, withAge(base, 'atlas-9m', 0), ut0);
      const n = stepsPerSecond * 60;
      for (let k = 1; k < n; k++) ageAt(clock, withAge(base, 'atlas-9m', counts ? k / stepsPerSecond : 0), ut0 + k / stepsPerSecond);
      ends.push(ageAt(clock, withAge(base, 'atlas-9m', counts ? 60 : 0), ut0 + 60));
    }
    for (const e of ends) expect(e).toBeCloseTo(60, 6);
  });

  it('a relit engine is counted from its new cut; a vessel out of view is forgotten', () => {
    const base = vesselOf(0);
    const clock = new ShutdownClock();
    ageAt(clock, withAge(base, 'atlas-9m', 0), 100);
    expect(ageAt(clock, withAge(base, 'atlas-9m', 0), 200)).toBeCloseTo(100, 9);
    // Burning again (-1), then cut again at 300.
    expect(ageAt(clock, withAge(base, 'atlas-9m', -1), 250)).toBe(-1);
    expect(ageAt(clock, withAge(base, 'atlas-9m', 0), 300)).toBeCloseTo(0, 9);
    // Relit and cut again between two frames: the stated age went back.
    ageAt(clock, withAge(base, 'atlas-9m', 50), 350);
    expect(ageAt(clock, withAge(base, 'atlas-9m', 0.5), 400)).toBeCloseTo(0.5, 9);
    expect(clock.size).toBeGreaterThan(0);
    clock.begin(500);
    clock.end();
    expect(clock.size).toBe(0);
  });

  it("a residual flame ends by the universe's seconds: young it is drawn, the same stated age a minute later is not", () => {
    const base = vesselOf(0);
    const clock = new ShutdownClock();
    const young = withAge(base, 'atlas-9m', 0.1);
    clock.begin(1000);
    clock.observe(young);
    const drawn = drawnPlumeClusters(defs, data, young, 0, clock);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.nozzles[0]!.residual).toBeGreaterThan(0.5);
    // The count stood (the Reduced tier, a held clock of the simulation's) while the universe went on a minute.
    clock.begin(1060);
    clock.observe(young);
    expect(drawnPlumeClusters(defs, data, young, 0, clock)).toHaveLength(0);
  });
});
