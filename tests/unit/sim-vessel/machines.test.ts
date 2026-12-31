/**
 * A craft with every kind of machine aboard: what a save and a rollback bring back is what was there, and until a machine does
 * something the craft flies as it did without it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { ModuleDef } from '@/core/contracts/modules';
import { moduleProblem } from '@/core/defs/moduleKinds';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, captureVessel, decodeVessel, encodeVessel, libraryResolver, restoreVessel, stepVessel, type Vessel } from '@/sim/vessel';
import { dockingLibrary } from './dockingFixtures';
import { controls, DT, loadLibrary, makeEnv } from './helpers';
import { MACHINES, use } from './machineSet';

let bare: DefLibrary;
let fitted: DefLibrary;
beforeAll(async () => {
  bare = dockingLibrary(await loadLibrary());
  const core = bare.parts['heron-ascent-stage']!;
  const part: PartDef = { ...core, modules: [...core.modules, ...Object.values(MACHINES)] };
  fitted = { ...bare, parts: { ...bare.parts, [part.id]: part } };
});

const modulesOf = (v: Vessel): unknown => structuredClone(v.parts.map((p) => p.modules));
const drift = (lib: DefLibrary): Vessel => {
  const v = assembleVessel(lib, 'test-hub');
  v.r = v3.new(7e6, 0, 0);
  v.v = v3.new(0, 7500, 0);
  v.w = v3.new(0.01, 0.02, 0.03);
  return v;
};

describe('a craft with every machine aboard', () => {
  it('takes each of them from its file, and refuses a misspelt field by its name', () => {
    for (const def of Object.values(MACHINES) as ModuleDef[]) {
      expect(moduleProblem(def), def.type).toBeNull();
      expect(moduleProblem({ ...def, colour: 1 }), def.type).toContain('"colour"');
    }
    expect(moduleProblem({ ...MACHINES.battery, kWh: 'lots' })).toMatch(/"battery".*"kWh"/);
    const { nozzle, ...mute } = MACHINES.airEngine;
    expect(moduleProblem(mute)).toContain('"nozzle"');
    expect(moduleProblem({ ...mute, nozzle: { ...nozzle, pressureRatio: 0.9 } })).toContain('"nozzle.pressureRatio" must be a number over 1');
    expect(moduleProblem({ ...mute, nozzle: { ...nozzle, exit: 0.5 } })).toContain('"nozzle.exit"');
    expect(moduleProblem({ ...mute, nozzle: { ...nozzle, exitDiameter: 0.4 } })).toContain('throat');
    const lamp = { type: 'light', id: 'lamps', params: {} };
    expect(moduleProblem({ ...lamp, bind: { on: { channel: 'lights' } } })).toBeNull();
    expect(moduleProblem({ ...lamp, bind: { on: { chanel: 'lights' } } })).toContain('"bind.on.channel"');
  });

  it('comes back from a save as it was left', () => {
    const v = drift(fitted);
    use(v);
    const bytes = encodeVessel(v, { defsHash: 'test', refs: libraryResolver(fitted) });
    const back = decodeVessel(bytes, { resolver: libraryResolver(fitted) });
    expect(modulesOf('vessel' in back ? (back.vessel as Vessel) : (back as Vessel))).toEqual(modulesOf(v));
  });

  it('comes back from a correction as it was', () => {
    const v = drift(fitted);
    use(v);
    const before = modulesOf(v);
    const capture = captureVessel(v);
    use(v);
    expect(modulesOf(v)).not.toEqual(before);
    restoreVessel(v, capture);
    expect(modulesOf(v)).toEqual(before);
  });

  it('flies as it did without them', () => {
    const fly = (lib: DefLibrary): number[] => {
      const v = drift(lib);
      const env = makeEnv();
      for (let k = 0; k < 240; k++) {
        stepVessel(v, env, controls({}), DT);
        env.advance(DT);
      }
      return [v.r.x, v.r.y, v.r.z, v.v.x, v.v.y, v.v.z, v.q.x, v.q.y, v.q.z, v.q.w, v.w.x, v.w.y, v.w.z];
    };
    expect(fly(fitted)).toEqual(fly(bare));
  });
});

describe('a craft whose inertia is published', () => {
  it('turns with those moments, the tilt of its axes included', () => {
    const core = bare.parts['test-port']!;
    const shape = { kind: 'tensor' as const, i: [120, 300, 380] as [number, number, number], yz: 25 };
    const vehicle = { ...bare.vehicles['test-hub']!, id: 'glider', parts: [{ id: 'core', def: 'test-port', parent: null, stageGroup: 'core' }] };
    const lib: DefLibrary = { ...bare, parts: { ...bare.parts, 'test-port': { ...core, modules: [{ type: 'command' } as never], inertiaShape: shape } }, vehicles: { ...bare.vehicles, glider: vehicle } };
    const v = assembleVessel(lib, 'glider');
    const [xx, yy, zz, xy, xz, yz] = v.mp.i;
    expect([xx, yy, zz].map((x) => Number(x.toFixed(6)))).toEqual([120, 300, 380]);
    expect(yz).toBeCloseTo(25, 6);
    expect(Math.abs(xy) + Math.abs(xz)).toBeLessThan(1e-9);
  });

  it('is heavier to turn with full tanks by as much as it is heavier, whatever room its wings take up', () => {
    let seen = 0;
    for (const { id } of Object.values(bare.vehicles)) {
      const v = assembleVessel(bare, id);
      const { def } = v.parts[0]!;
      const { inertiaShape: shape } = def;
      if (shape.kind !== 'tensor' || v.parts.length > 1) continue;
      seen++;
      const heavier = v.mp.mass / def.dryMass;
      // About the nose: where the tanks lie along it adds nothing.
      expect(v.mp.i[1] / shape.i[1], id).toBeCloseTo(heavier, 2);
      for (const k of [0, 2]) expect(v.mp.i[k]! / shape.i[k]!, id).toBeGreaterThan(0.99 * heavier);
    }
    expect(seen).toBeGreaterThan(0);
  });
});
