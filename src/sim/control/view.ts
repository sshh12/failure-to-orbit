/** What a vessel says of itself to the law of a station. Worked out as it is asked: most laws ask little. */
import type { AssistView } from '@/core/contracts/control';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import { portModulesOf, portStateAt } from '../modules/dockingPortState';
import { engineEffect } from '../modules/engine';
import type { Effect, Stance } from '../modules/kind';
import { thrusterEffect } from '../modules/rcs';
import { buildOf, channelEffect, stanceOf } from '../modules/registry';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { airView } from './airView';

const SLIDES: Readonly<Record<string, 'x' | 'y' | 'z'>> = { slideX: 'x', slideY: 'y', slideZ: 'z' };

/** Where a frame is `ahead` seconds from now, in the axes of the vessel's own state; null: it is not here. */
export type Frames = (ref: FrameRef, ahead: number) => FrameState | null;

/** What is known of a craft: measured, and by the build of its parts. */
const handlingOf = ({ crafts, parts }: Vessel, craft: number): Readonly<Record<string, number>> =>
  Object.assign({ ...crafts[craft]?.vehicle.handling }, ...parts.flatMap((p) => (p.craft === craft ? [buildOf(p.def)] : []))) as Record<string, number>;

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

/** `craft`: whose station it is, by its place in the vessel. */
export function assistView(vessel: Vessel, craft: number, profile: AssistView['profile'], env: () => VesselEnvironment, frames: Frames, dt: number): AssistView {
  const place = (): Vec3 => {
    const { origin } = env();
    return origin ? v3.add(vessel.r, origin.r) : vessel.r;
  };
  const axis = (x: number, y: number, z: number): Vec3 => quat.rotate(vessel.q, { x, y, z });
  const inAxes = (x: Vec3): Vec3 => quat.rotateInv(vessel.q, x);
  let known: Readonly<Record<string, number>> | undefined;
  const handling = (): Readonly<Record<string, number>> => (known ??= handlingOf(vessel, craft));
  let stood: Stance | null | undefined;
  const stance = (): Stance | null => (stood === undefined ? (stood = stanceOf(vessel, structureOf(vessel), craft)) : stood);
  return {
    dt,
    profile,
    get body() {
      return { kind: 'body' as const, body: env().bodyId };
    },
    axes: vessel.q,
    com: vessel.mp.com,
    get velocity() {
      return stance()?.over ?? inAxes(vessel.aero.airVelocity);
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
      return inAxes(v3.sub(v3.scale(r, -mu / (l * l * l)), v3.cross(spin, v3.cross(spin, r))));
    },
    felt: vessel.properAccel,
    effect(channel) {
      const out: Effect = { force: v3.zero(), torque: v3.zero(), lag: 0, min: 0 };
      const st = structureOf(vessel);
      const slide = SLIDES[channel];
      const has = channelEffect(vessel, st, craft, channel, out) || (channel === 'throttle' ? engineEffect(st, out) : slide !== undefined && thrusterEffect(vessel, st, slide, out));
      return has ? out : null;
    },
    get support(): AssistView['support'] {
      const on = stance();
      if (on === null && !vessel.contact.anyContact && vessel.hold === null) return null;
      const { surfaceFriction, bodyId } = env();
      // (What it rolls over is known by its frame once it rests on it.)
      return { mu: on?.grip ?? surfaceFriction, frame: vessel.hold?.frame ?? { kind: 'body', body: bodyId }, speed: v3.len(on?.over ?? vessel.aero.airVelocity), way: on?.way ?? 0, tips: on?.tips ?? null };
    },
    get ports() {
      return freePorts(vessel);
    },
    get caught() {
      return vessel.parts.some((part) => portModulesOf(part).some(({ index }) => portStateAt(part, index).state === 'soft'));
    },
    frame(ref, ahead = 0) {
      const f = frames(ref, ahead);
      if (f === null) return null;
      const { mp, r, v, w, q } = vessel;
      // (Of the centre of mass: it is that which goes straight on.)
      const own = v3.cross(w, mp.com);
      const turn = quat.mul(quat.conj(q), f.r);
      return {
        p: v3.addScaled(v3.sub(inAxes(v3.sub(f.o, v3.addScaled(r, v, ahead))), mp.com), own, -ahead),
        v: v3.sub(inAxes(v3.sub(f.v, v)), own),
        q: turn,
        w: quat.rotate(turn, f.w),
      };
    },
    get handling() {
      return handling();
    },
    get air() {
      return airView(vessel, env(), handling());
    },
  };
}
