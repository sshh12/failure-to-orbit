/** A definition of every kind of machine, and what makes each of them something it was not when new. */
import type { MachineKinds } from '@/core/contracts/machines';
import type { Vessel } from '@/sim/vessel';

const wheel = (id: string, x: number) => ({ id, at: [x, 0, 1], up: [0, 1, 0], spring: 6e4, stroke: 0.3, compress: 4e3, rebound: 6e3, steer: 1, drive: true, brake: 8e3, park: true });
export const MACHINES: { [K in keyof MachineKinds]: MachineKinds[K]['def'] } = {
  wheels: { type: 'wheels', tyre: 'road', wheels: [wheel('fl', -1), wheel('fr', 1)] as never, lateral: 0.7, tread: { id: 'road', radius: 0.4, width: 0.25, stiffness: 2e5, load: 5e3, grip: 1, slipStiffness: 10, relaxation: 0.4, inertia: 2 } },
  surface: { type: 'surface', channel: 'elevator', rate: 3 },
  airEngine: { type: 'airEngine', cycle: 'jet', at: [0, 0, 0], dir: [0, 1, 0], mil: 6e4, max: 9e4, idle: 3e3, milAt: 0.8, TR: 1.05, tau: 1.2, sfc: 2.4e-5, needs: 'oxygen', fuel: 'kerosene', nozzle: { marks: ['tail'], throatDiameter: 0.45, exitDiameter: 0.5, pressureRatio: 2.7, look: 'jet' } },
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
  pad: { type: 'pad', at: 'foot', crash: 2 },
  stand: { type: 'stand', gear: 'suit', count: 4 },
  battery: { type: 'battery', kWh: 40 },
  generator: { type: 'generator', source: 'sun', kW: 10 },
  load: { type: 'load', kW: 2, shed: 'light' },
  air: { type: 'air', zone: 'cabin', supply: 0.001, own: 0.5 },
  valve: { type: 'valve', joint: 'vent' },
};

/** Every number, flag and word of the machines something it was not when they were new. */
export function use(v: Vessel): void {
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
      if (m.type === 'drive') m.next = n += 1;
    }
  }
  // (A latch that holds nothing opens when the vessel is put together anew, as it is when it comes back from its bytes.)
  v.struct = null;
}
