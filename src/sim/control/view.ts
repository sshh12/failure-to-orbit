/** What a vessel says of itself to the law of a station. Worked out as it is asked: most laws ask little. */
import type { AssistView } from '@/core/contracts/control';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import { portModulesOf, portStateAt } from '../modules/dockingPortState';
import { engineEffect } from '../modules/engine';
import type { Effect } from '../modules/kind';
import { thrusterEffect } from '../modules/rcs';
import { channelEffect } from '../modules/registry';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { airView } from './airView';

const NO_HANDLING: Readonly<Record<string, number>> = Object.freeze({});
const SLIDES: Readonly<Record<string, 'x' | 'y' | 'z'>> = { slideX: 'x', slideY: 'y', slideZ: 'z' };

/** Its docking ports that nothing is on, from the centre of mass. */
function freePorts(vessel: Vessel): Vec3[] {
  return vessel.parts.flatMap((part) =>
    portModulesOf(part).flatMap(({ index }) => {
      const { state } = portStateAt(part, index);
      const node = part.def.attachNodes.find((n) => n.kind === 'dock');
      if (state === 'hard' || state === 'occupied' || node === undefined) return [];
      return [v3.sub(v3.add(part.pos, quat.rotate(part.rot, v3.fromTuple(node.pos))), vessel.mp.com)];
    }),
  );
}

/** `craft`: whose station it is, by its place in the vessel. `frames`: where things are in the axes of the vessel's own state, at its instant. */
export function assistView(vessel: Vessel, craft: number, profile: AssistView['profile'], env: () => VesselEnvironment, frames: (ref: FrameRef) => FrameState | null, dt: number): AssistView {
  const place = (): Vec3 => {
    const { origin } = env();
    return origin ? v3.add(vessel.r, origin.r) : vessel.r;
  };
  const axis = (x: number, y: number, z: number): Vec3 => quat.rotate(vessel.q, { x, y, z });
  const handling = vessel.crafts[craft]?.vehicle.handling ?? NO_HANDLING;
  return {
    dt,
    profile,
    get body() {
      return { kind: 'body' as const, body: env().bodyId };
    },
    axes: vessel.q,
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
    get gravity() {
      const { mu, spin } = env();
      const r = place();
      const l = v3.len(r);
      return quat.rotateInv(vessel.q, v3.sub(v3.scale(r, -mu / (l * l * l)), v3.cross(spin, v3.cross(spin, r))));
    },
    effect(channel) {
      const out: Effect = { force: v3.zero(), torque: v3.zero(), lag: 0, min: 0 };
      const st = structureOf(vessel);
      const slide = SLIDES[channel];
      const has = channelEffect(vessel, st, craft, channel, out) || (channel === 'throttle' ? engineEffect(st, out) : slide !== undefined && thrusterEffect(vessel, st, slide, out));
      return has ? out : null;
    },
    get support(): AssistView['support'] {
      return vessel.contact.anyContact || vessel.hold !== null ? { mu: env().surfaceFriction, frame: { kind: 'body', body: env().bodyId }, speed: v3.len(vessel.aero.airVelocity) } : null;
    },
    get ports() {
      return freePorts(vessel);
    },
    get caught() {
      return vessel.parts.some((part) => portModulesOf(part).some(({ index }) => portStateAt(part, index).state === 'soft'));
    },
    frame(ref, ahead = 0) {
      const f = frames(ref);
      if (f === null) return null;
      const { com } = vessel.mp;
      const v = v3.sub(quat.rotateInv(vessel.q, v3.sub(f.v, vessel.v)), v3.cross(vessel.w, com));
      const q = quat.mul(quat.conj(vessel.q), f.r);
      return { p: v3.addScaled(v3.sub(quat.rotateInv(vessel.q, v3.sub(f.o, vessel.r)), com), v, ahead), v, q, w: quat.rotate(q, f.w) };
    },
    handling,
    get air() {
      return airView(vessel, env(), handling);
    },
  };
}
