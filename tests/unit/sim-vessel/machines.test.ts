/**
 * A craft with every kind of machine aboard: what a save and a rollback bring back is what was there, and until a machine does
 * something the craft flies as it did without it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { MachineKinds } from '@/core/contracts/machines';
import type { ModuleDef } from '@/core/contracts/modules';
import { moduleProblem } from '@/core/defs/moduleKinds';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, captureVessel, decodeVessel, encodeVessel, libraryResolver, restoreVessel, stepVessel, type Vessel } from '@/sim/vessel';
import { dockingLibrary } from './dockingFixtures';
import { controls, DT, loadLibrary, makeEnv } from './helpers';

const wheel = (id: string, x: number) => ({ id, at: [x, 0, 1], up: [0, 1, 0], spring: 6e4, stroke: 0.3, compress: 4e3, rebound: 6e3, steer: 1, drive: true, brake: 8e3, park: true });
const MACHINES: { [K in keyof MachineKinds]: MachineKinds[K]['def'] } = {
  wheels: { type: 'wheels', tyre: 'road', wheels: [wheel('fl', -1), wheel('fr', 1)] as never, lateral: 0.7 },
  surface: { type: 'surface', channel: 'elevator', rate: 3 },
  airEngine: { type: 'airEngine', cycle: 'jet', at: [0, 0, 0], dir: [0, 1, 0], mil: 6e4, max: 9e4, idle: 3e3, milAt: 0.8, TR: 1.05, tau: 1.2, sfc: 2.4e-5, needs: 'oxygen', fuel: 'kerosene' },
  disc: { type: 'disc', at: [0, 0, 0], axis: [0, 1, 0], radius: 1.2, driven: 'shaft', eta: 0.8, fom: 0.7, ctMax: 0.2, revs: 40 },
  hull: {
    type: 'hull', waterline: { length: 40, beam: 8, draught: 2, depth: 5, cwp: 0.8 }, gm: 1, kg: 3, period: { heave: 5, pitch: 5, roll: 9 },
    damping: { heave: 0.3, pitch: 0.3, roll: 0.05, rollWithSpeed: 0.1, rollQuadratic: 0.1 }, addedMass: { surge: 0.05, sway: 0.8, yaw: 0.7 }, yawRadius: 0.25,
    hullForce: { Yb: 0.3, Yr: 0.1, Nb: 0.1, Nr: 0.05, crossFlowCd: 0.8 }, wetted: 380, residuary: [[0, 0], [0.4, 0.002]], windArea: { front: 40, side: 150 }, columns: [12, 4],
  } as never,
  screw: { type: 'screw', at: [0, 0, -20], diameter: 2, kt0: 0.4, kt1: 0.4, revsAhead: 5, revsAstern: 4, spool: 4, wake: 0.2, deduction: 0.15, astern: 0.6, power: 2e6 },
  rudder: { type: 'rudder', at: [0, 0, -21], area: 4, aspect: 1.6, inSlipstream: 0.8, maxDeg: 35, rateDeg: 3 },
  fender: { type: 'fender', from: 'a', to: 'b', count: 5, k: 1e6, damping: 0.4, max: 1e6 },
  line: { type: 'line', at: 'bow', length: 60, k: 1e5, max: 3e5 },
  hook: { type: 'hook', at: [0, -1, -5], pivot: [0, 0, -3], speed: [40, 80], offCentre: 10 },
  wire: { type: 'wire', from: 'a', to: 'b', runout: 100, maxForce: 4e5, maxEnergy: 6e7, reset: 45, height: 0.1 },
  catapult: { type: 'catapult', from: 'a', to: 'b', maxAccel: 35, endSpeed: [50, 80], maxEnergy: 1e8, jerkTime: 0.3, capture: { distance: 0.5, angleDeg: 5 }, reset: 60 },
  launchBar: { type: 'launchBar', at: [0, -1, 5] },
  drive: { type: 'drive', joint: 'door', rate: 0.5, soft: 0.4 },
  latch: { type: 'latch', at: 'bed', cls: 'crate', reach: { distance: 0.4, angleDeg: 10, speed: 0.3 }, load: 2e3 },
  stand: { type: 'stand', gear: 'suit', count: 4 },
  battery: { type: 'battery', kWh: 40 },
  generator: { type: 'generator', source: 'sun', kW: 10 },
  load: { type: 'load', kW: 2, shed: 'light' },
  air: { type: 'air', zone: 'cabin', supply: 0.001, own: 0.5 },
  valve: { type: 'valve', joint: 'vent' },
};

let bare: DefLibrary;
let fitted: DefLibrary;
beforeAll(async () => {
  bare = dockingLibrary(await loadLibrary());
  const core = bare.parts['heron-ascent-stage']!;
  const part: PartDef = { ...core, modules: [...core.modules, ...Object.values(MACHINES)] };
  fitted = { ...bare, parts: { ...bare.parts, [part.id]: part } };
});

/** Every number, flag and word of the machines something it was not when they were new. */
function use(v: Vessel): void {
  let n = 1;
  for (const p of v.parts) {
    for (const m of p.modules) {
      if (!(m.type in MACHINES)) continue;
      const s = m as unknown as Record<string, unknown>;
      for (const k of Object.keys(s)) {
        const x = s[k];
        if (k === 'type' || k === 'phase' || k === 'moor') continue;
        if (Array.isArray(x)) s[k] = x.map((y) => (typeof y === 'boolean' ? !y : (n += 1) / 8));
        else if (typeof x === 'number') s[k] = n += 1;
        else if (typeof x === 'boolean') s[k] = !x;
        else s[k] = `x#${n}`;
      }
      if (m.type === 'hull') m.moor = 'berth';
      if (m.type === 'launchBar') m.phase = 'stroke';
    }
  }
}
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
});
