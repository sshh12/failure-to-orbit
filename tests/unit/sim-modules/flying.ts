/** An aircraft in the air or on its wheels, over flat ground. */
import type { DefLibrary, TyreDef } from '@/core/contracts/defs';
import type { WheelsModuleDef } from '@/core/contracts/machines';
import type { ModuleDefBase } from '@/core/contracts/modules';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { groundOf } from '@/sim/ground/tyre';
import { newWheelForce, stepWheel, type Footing, type WheelAsk, type WheelMotion, type WheelPlace } from '@/sim/ground/wheel';
import { registerKinds } from '@/sim/modules';
import { inner, type ModuleKind } from '@/sim/modules/kind';
import { getSection } from '@/core/defs/loader';
import { flatTerrain } from '../session/fixtures';
import { Flight, type Start } from '../../../tools/plan/flying';

interface RollingDef extends ModuleDefBase {
  type: 'rolling';
  of: WheelsModuleDef;
  tread: TyreDef;
  ground: ReturnType<typeof groundOf>;
}
interface RollingState {
  type: 'rolling';
  travel: number[];
  travelRate: number[];
  spin: number[];
  ux: number[];
  uy: number[];
  steer: number;
}
const out = newWheelForce();

/** Wheels on hard level ground: what an aircraft rolls on in a test, whatever the game's own wheels can. */
const rolling: ModuleKind<RollingDef, RollingState, null> = {
  type: 'rolling',
  create: ({ of }) => {
    const none = (): number[] => of.wheels.map(() => 0);
    return { type: 'rolling', travel: none(), travelRate: none(), spin: none(), ux: none(), uy: none(), steer: 0 };
  },
  fields: () => [...(['travel', 'travelRate', 'spin', 'ux', 'uy'] as const).map((name) => inner(name, 'f32', { length: -1 })), inner('steer', 'f32')],
  phases: ['contact'],
  forces(c, { of, tread, ground }, state, _phase, sink) {
    const b = c.body!;
    const { m } = b;
    const turn = (a: Vec3): Vec3 => ({ x: m[0]! * a.x + m[1]! * a.y + m[2]! * a.z, y: m[3]! * a.x + m[4]! * a.y + m[5]! * a.z, z: m[6]! * a.x + m[7]! * a.y + m[8]! * a.z });
    const back = (a: Vec3): Vec3 => ({ x: m[0]! * a.x + m[3]! * a.y + m[6]! * a.z, y: m[1]! * a.x + m[4]! * a.y + m[7]! * a.z, z: m[2]! * a.x + m[5]! * a.y + m[8]! * a.z });
    const motion: WheelMotion = { v: { x: b.vx, y: b.vy, z: b.vz }, w: turn({ x: b.wx, y: b.wy, z: b.wz }) };
    const centre = { x: b.rx, y: b.ry, z: b.rz };
    if (of.steer) state.steer += Math.max(-of.steer.rate * c.dt, Math.min(of.steer.rate * c.dt, c.input('steer') * of.steer.max - state.steer));
    of.wheels.forEach((w, i) => {
      const angle = state.steer * w.steer;
      const hub = v3.sub(v3.add(c.part.pos, quat.rotate(c.part.rot, v3.fromTuple(w.at))), c.vessel.mp.com);
      const up = v3.fromTuple(w.up);
      const place: WheelPlace = { hub: turn(hub), up: turn(up), heading: turn({ x: Math.sin(angle), y: Math.cos(angle), z: 0 }) };
      const at = v3.add(centre, place.hub);
      const n = v3.normalize(at);
      const height = v3.len(at) - c.env.radius - c.env.terrainHeight(quat.rotateInv(c.qf, n));
      const lean = v3.dot(place.up, n);
      const distance = height / lean;
      const met = v3.addScaled(at, place.up, -distance);
      const on: Footing | null = lean > 0.2 && distance < tread.radius ? { distance, n, v: v3.cross(c.env.spin, v3.addScaled(met, v3.cross(c.env.spin, met), -c.dt / 2)), ground, wet: false } : null;
      const ask: WheelAsk = { drive: 0, brake: w.brake * Math.max(c.input('brake'), w.park ? c.input('park') : 0), limit: true, mass: c.vessel.mp.mass / 3, pairTravel: 0 };
      stepWheel(tread, w, place, motion, on, ask, state, i, c.dt, out);
      if (out.load > 0) sink.force(v3.add(c.vessel.mp.com, back(out.at)), back(out.force));
    });
  },
};
registerKinds([rolling]);

export function onWheels(defs: DefLibrary, vehicle: string): DefLibrary {
  const parts = { ...defs.parts };
  for (const { def } of defs.vehicles[vehicle]!.parts) {
    const part = parts[def]!;
    const modules = (part.modules as ModuleDefBase[]).map((m) => {
      if (m.type !== 'wheels') return m;
      const of = m as WheelsModuleDef;
      return { type: 'rolling', id: of.id, bind: of.bind, of, tread: getSection<TyreDef>(defs, `tyres/${of.tyre}`), ground: groundOf(defs.surfaces.classes[defs.surfaces.default]!) } as RollingDef;
    });
    parts[def] = { ...part, modules: modules as typeof part.modules };
  }
  return { ...defs, parts };
}

export const flight = (defs: DefLibrary, vehicle: string, start: Start): Flight => new Flight(defs, vehicle, start, flatTerrain);
