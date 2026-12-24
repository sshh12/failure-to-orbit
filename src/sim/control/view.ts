/** What a vessel says of itself to the law of a station. Worked out as it is asked: most laws ask little. */
import type { AssistView } from '@/core/contracts/control';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import type { Vessel } from '../vessel/types';

const NO_HANDLING: Readonly<Record<string, number>> = Object.freeze({});

export function assistView(vessel: Vessel, env: () => VesselEnvironment, dt: number): AssistView {
  const place = (): Vec3 => {
    const { origin } = env();
    return origin ? v3.add(vessel.r, origin.r) : vessel.r;
  };
  const axis = (x: number, y: number, z: number): Vec3 => quat.rotate(vessel.q, { x, y, z });
  return {
    dt,
    get velocity() {
      return quat.rotateInv(vessel.q, vessel.aero.airVelocity);
    },
    get attitude() {
      const enu = enuBasis(env().qFixedToInertial, place());
      const nose = axis(0, 1, 0);
      return {
        pitch: Math.asin(Math.max(-1, Math.min(1, v3.dot(nose, enu.up)))),
        heading: Math.atan2(v3.dot(nose, enu.east), v3.dot(nose, enu.north)),
        bank: Math.atan2(-v3.dot(axis(1, 0, 0), enu.up), v3.dot(axis(0, 0, 1), enu.up)),
      };
    },
    rate: vessel.w,
    get altitude() {
      return v3.len(place()) - env().radius;
    },
    height: vessel.groundClearance,
    get climb() {
      return v3.dot(vessel.aero.airVelocity, v3.normalize(place()));
    },
    authority: { x: vessel.authority[0], y: vessel.authority[1], z: vessel.authority[2] },
    mass: vessel.mp.mass,
    inertia: { x: vessel.mp.i[0], y: vessel.mp.i[1], z: vessel.mp.i[2] },
    gravity: vessel.properAccel,
    // (What a throw gives, what carries the craft and what the air would do are told by the modules a law is written for.)
    effect: () => null,
    support: null,
    frame: () => null,
    handling: NO_HANDLING,
    air: null,
  };
}
