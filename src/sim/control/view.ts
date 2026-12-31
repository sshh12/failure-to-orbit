/** What a vessel says of itself to the law of a station. Worked out as it is asked: most laws ask little. */
import type { AssistView, ControlProfile } from '@/core/contracts/control';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import type { Vessel } from '../vessel/types';

const NO_HANDLING: Readonly<Record<string, number>> = Object.freeze({});

/** Where a frame is `ahead` seconds from now, in the axes the vessel's state is in; null: it is not here. */
export type Frames = (ref: FrameRef, ahead: number) => FrameState | null;

/** `craft`: whose station it is, by its place in the vessel. */
export function assistView(vessel: Vessel, env: () => VesselEnvironment, dt: number, profile: ControlProfile, craft: number, frames: Frames): AssistView {
  const place = (): Vec3 => {
    const { origin } = env();
    return origin ? v3.add(vessel.r, origin.r) : vessel.r;
  };
  const axis = (x: number, y: number, z: number): Vec3 => quat.rotate(vessel.q, { x, y, z });
  const inAxes = (x: Vec3): Vec3 => quat.rotateInv(vessel.q, x);
  return {
    dt,
    profile,
    get velocity() {
      return inAxes(vessel.aero.airVelocity);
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
    frame(ref, ahead = 0) {
      const f = frames(ref, ahead);
      if (f === null) return null;
      const { r, v, q } = vessel;
      return { p: inAxes(v3.sub(f.o, v3.addScaled(r, v, ahead))), v: inAxes(v3.sub(f.v, v)), q: quat.mul(quat.conj(q), f.r), w: f.w };
    },
    handling: vessel.crafts[craft]?.vehicle.handling ?? NO_HANDLING,
    air: null,
  };
}
