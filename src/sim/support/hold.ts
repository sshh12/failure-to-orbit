/**
 * WHY A VESSEL IS NOT INTEGRATED, AND AGAINST WHAT (`Hold`). What is held is a transform: it is where its frame carries it, for
 * the price of one product of two poses, and it moves with whatever it stands on.
 *
 * A HOLD IS NEVER WRITTEN INTO, only replaced: a saved state, a copy of the vessel and what was measured of how it stands share it.
 *
 * What stands on something that itself stands on the ground is held in the axes of the ground, whatever is between the two. So a
 * hold on a craft says that the craft moves, and `landed` needs to look at one hold only.
 */
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Hold } from '@/core/contracts/support';
import { mat3, type Mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { turnedBy } from '../frames/carriers';
import type { MassProps, Vessel } from '../vessel/types';
import { moored, rideSwell } from './moored';

export type HoldKind = Hold['kind'];

/** The body it is stepped about, not yet asked for by name. */
const HERE: FrameRef = { kind: 'body', body: '' };

/** Held where it stands: which place on the body that is, is taken from the vessel the next time somebody asks for it. */
export const holdHere = (kind: HoldKind): Hold => ({ kind, frame: HERE, p: v3.zero(), q: quat.identity(), grip: null, berth: null });

export const holdOn = (kind: HoldKind, frame: FrameRef, p: Vec3, q: Quat, grip: Hold['grip'] = null): Hold => ({ kind, frame, p, q, grip, berth: null });

const unplaced = (h: Hold): boolean => h.frame.kind === 'body' && h.frame.body === '';

/** The hold of a vessel whose place on the body is known; null = it is free, rides something that moves, or was held a moment ago. */
export const standsAt = (v: Pick<Vessel, 'hold'>): Hold | null => (landed(v) && !unplaced(v.hold!) ? v.hold : null);

/** It is held, and what it stands on stands still: the body, or what was built there. What only rides something else is under way with it. */
export const landed = (v: Pick<Vessel, 'hold'>): boolean => v.hold !== null && v.hold.frame.kind === 'body';

/** It lies where it is by itself, not by what it was built with: a blow, a loss or a new load sets it free. */
export const atRest = (h: Hold | null | undefined): boolean => h?.kind === 'asleep' || h?.kind === 'moored';

/** What stands on it stands on the body: it is held there, and no sea moves it. */
export const stock = (v: Pick<Vessel, 'hold'>): boolean => landed(v) && !moored(v);

/** The hold of what stood at `from`, for something at `to` beside it, both in one set of axes. */
export function beside(h: Hold, from: Pose, to: Pose): Hold {
  if (unplaced(h)) return h;
  const back = quat.conj(from.q);
  return { ...h, p: v3.add(h.p, quat.rotate(h.q, quat.rotate(back, v3.sub(to.p, from.p)))), q: quat.normalize(quat.mul(h.q, quat.mul(back, to.q))) };
}

/** Where a vessel is that is held on a frame, and how it is carried: written into it. */
export function ride(vessel: Vessel, h: Pick<Hold, 'p' | 'q'>, f: FrameState): void {
  const d = quat.rotate(f.r, h.p);
  vessel.r.x = f.o.x + d.x;
  vessel.r.y = f.o.y + d.y;
  vessel.r.z = f.o.z + d.z;
  const w = quat.rotate(f.r, f.w);
  vessel.v.x = f.v.x + (w.y * d.z - w.z * d.y);
  vessel.v.y = f.v.y + (w.z * d.x - w.x * d.z);
  vessel.v.z = f.v.z + (w.x * d.y - w.y * d.x);
  vessel.q = quat.normalize(quat.mul(f.r, h.q));
  const own = quat.rotateInv(vessel.q, w);
  vessel.w.x = own.x;
  vessel.w.y = own.y;
  vessel.w.z = own.z;
}

/** Where on its body a vessel stands that was told to be held where it stands; any other is held already. */
export function placeHold(vessel: Vessel, env: VesselEnvironment): Hold {
  const h = vessel.hold!;
  return unplaced(h) ? (vessel.hold = onBody(h.kind, vessel, env, env.qFixedToInertial)) : h;
}

function onBody(kind: HoldKind, vessel: Vessel, env: VesselEnvironment, turned: Quat): Hold {
  return holdOn(kind, { kind: 'body', body: env.bodyId }, quat.rotateInv(turned, vessel.r), quat.normalize(quat.mul(quat.conj(turned), vessel.q)));
}

/** Place a vessel held on the body where the body, and the sea for one that is moored, has carried it at `env.ut + dt`. */
export function rideBody(vessel: Vessel, env: VesselEnvironment, dt: number): void {
  const h = placeHold(vessel, env);
  if (moored(vessel)) {
    rideSwell(vessel, env, dt);
    return;
  }
  const sp = env.spin;
  const turned = turnedBy(env.qFixedToInertial, env.spin, dt);
  const r = quat.rotate(turned, h.p);
  vessel.r.x = r.x;
  vessel.r.y = r.y;
  vessel.r.z = r.z;
  vessel.v.x = sp.y * r.z - sp.z * r.y;
  vessel.v.y = sp.z * r.x - sp.x * r.z;
  vessel.v.z = sp.x * r.y - sp.y * r.x;
  vessel.q = quat.normalize(quat.mul(turned, h.q));
  const w = quat.rotateInv(vessel.q, sp);
  vessel.w.x = w.x;
  vessel.w.y = w.y;
  vessel.w.z = w.z;
}

/** Put a vessel to sleep on the body at the pose it reached at the end of the step from `env.ut` to `env.ut + dt`: it rides the body from there. */
export function fallAsleep(vessel: Vessel, env: VesselEnvironment, dt: number): void {
  vessel.hold = onBody('asleep', vessel, env, turnedBy(env.qFixedToInertial, env.spin, dt));
  vessel.surface = 'landed';
}

/** Let go of. What it was held on it still touches. */
export function letGo(vessel: Vessel): void {
  vessel.hold = null;
  vessel.restTimer = 0;
}

// ------------------------------------------------------------------------------------------- what weighs on what

/** What is tied down on a vessel, as it lies in the vessel's axes. */
export interface Burden {
  mp: Pick<MassProps, 'mass' | 'com' | 'i'>;
  p: Vec3;
  q: Quat;
}

/** What stands on a vessel by its legs or wheels lays on it: force and moment about the vessel's origin, in the vessel's axes, N and N m. */
export interface Laid {
  f: Vec3;
  m: Vec3;
}

const inertiaOf = ({ i }: Pick<MassProps, 'i'>, q: Quat): Mat3 => mat3.rotateTensor(mat3.fromQuat(q), [i[0], i[3], i[4], i[3], i[1], i[5], i[4], i[5], i[2]]);

/** The mass properties of a vessel with what is tied down on it: the two move as one. */
export function laden(own: MassProps, burden: readonly Burden[]): MassProps {
  const all = [{ mass: own.mass, c: own.com, I: inertiaOf(own, quat.identity()) }, ...burden.map(({ mp, p, q }) => ({ mass: mp.mass, c: v3.add(p, quat.rotate(q, mp.com)), I: inertiaOf(mp, q) }))];
  const mass = all.reduce((sum, x) => sum + x.mass, 0);
  const com = v3.scale(all.reduce((sum, x) => v3.addScaled(sum, x.c, x.mass), v3.zero()), 1 / mass);
  const T: Mat3 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const { mass: m, c, I } of all) {
    const { x, y, z } = v3.sub(c, com);
    const about = [y * y + z * z, -x * y, -x * z, -x * y, x * x + z * z, -y * z, -x * z, -y * z, x * x + y * y];
    for (let k = 0; k < 9; k++) T[k]! += I[k]! + m * about[k]!;
  }
  const J = mat3.invert(T);
  return { mass, com, i: [T[0], T[4], T[8], T[1], T[2], T[5]], inv: [J[0], J[4], J[8], J[1], J[2], J[5]] };
}
