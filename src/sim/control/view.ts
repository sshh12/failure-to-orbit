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

/** Nothing is taken from the vessel but what its law asks: most stand at a level that asks nothing, at every control tick. */
class View implements AssistView {
  private known: Readonly<Record<string, number>> | undefined;
  private stood: Stance | null | undefined;

  constructor(
    private readonly vessel: Vessel,
    private readonly craft: number,
    readonly profile: AssistView['profile'],
    private readonly env: () => VesselEnvironment,
    private readonly frames: Frames,
    readonly dt: number,
  ) {}

  private place(): Vec3 {
    const { origin } = this.env();
    return origin ? v3.add(this.vessel.r, origin.r) : this.vessel.r;
  }
  private inAxes(x: Vec3): Vec3 {
    return quat.rotateInv(this.vessel.q, x);
  }
  private stance(): Stance | null {
    return this.stood === undefined ? (this.stood = stanceOf(this.vessel, structureOf(this.vessel), this.craft)) : this.stood;
  }

  get body(): FrameRef {
    return { kind: 'body', body: this.env().bodyId };
  }
  get axes(): AssistView['axes'] {
    return this.vessel.q;
  }
  get com(): Vec3 {
    return this.vessel.mp.com;
  }
  get velocity(): Vec3 {
    return this.stance()?.over ?? this.inAxes(this.vessel.aero.airVelocity);
  }
  get attitude(): AssistView['attitude'] {
    const axis = (x: number, y: number, z: number): Vec3 => quat.rotate(this.vessel.q, { x, y, z });
    const enu = enuBasis(this.env().qFixedToInertial, this.place());
    const nose = axis(0, 1, 0);
    return {
      pitch: Math.asin(Math.max(-1, Math.min(1, v3.dot(nose, enu.up)))),
      heading: Math.atan2(v3.dot(nose, enu.east), v3.dot(nose, enu.north)),
      bank: Math.atan2(-v3.dot(axis(1, 0, 0), enu.up), v3.dot(axis(0, 0, 1), enu.up)),
    };
  }
  get rate(): Vec3 {
    return this.vessel.w;
  }
  get altitude(): number {
    return v3.len(this.place()) - this.env().radius;
  }
  get height(): number {
    return this.vessel.groundClearance;
  }
  get climb(): number {
    return v3.dot(this.vessel.aero.airVelocity, v3.normalize(this.place()));
  }
  get authority(): Vec3 {
    const { authority } = this.vessel;
    return { x: authority[0], y: authority[1], z: authority[2] };
  }
  get mass(): number {
    return this.vessel.mp.mass;
  }
  get inertia(): Vec3 {
    const { i } = this.vessel.mp;
    return { x: i[0], y: i[1], z: i[2] };
  }
  get gravity(): Vec3 {
    const { mu, spin } = this.env();
    const r = this.place();
    const l = v3.len(r);
    return this.inAxes(v3.sub(v3.scale(r, -mu / (l * l * l)), v3.cross(spin, v3.cross(spin, r))));
  }
  get felt(): Vec3 {
    return this.vessel.properAccel;
  }
  effect(channel: string): Effect | null {
    const { vessel, craft } = this;
    const out: Effect = { force: v3.zero(), torque: v3.zero(), lag: 0, min: 0 };
    const st = structureOf(vessel);
    const slide = SLIDES[channel];
    const has = channelEffect(vessel, st, craft, channel, out) || (channel === 'throttle' ? engineEffect(st, out) : slide !== undefined && thrusterEffect(vessel, st, slide, out));
    return has ? out : null;
  }
  get support(): AssistView['support'] {
    const { vessel } = this;
    const on = this.stance();
    if (on === null && !vessel.contact.anyContact && vessel.hold === null) return null;
    const { surfaceFriction, bodyId } = this.env();
    // (What it rolls over is known by its frame once it rests on it.)
    return { mu: on?.grip ?? surfaceFriction, frame: vessel.hold?.frame ?? { kind: 'body', body: bodyId }, speed: v3.len(on?.over ?? vessel.aero.airVelocity), way: on?.way ?? 0, tips: on?.tips ?? null };
  }
  get ports(): readonly Vec3[] {
    return freePorts(this.vessel);
  }
  get caught(): boolean {
    return this.vessel.parts.some((part) => portModulesOf(part).some(({ index }) => portStateAt(part, index).state === 'soft'));
  }
  frame(ref: FrameRef, ahead = 0): ReturnType<AssistView['frame']> {
    const f = this.frames(ref, ahead);
    if (f === null) return null;
    const { mp, r, v, w, q } = this.vessel;
    // (Of the centre of mass: it is that which goes straight on.)
    const own = v3.cross(w, mp.com);
    const turn = quat.mul(quat.conj(q), f.r);
    return {
      p: v3.addScaled(v3.sub(this.inAxes(v3.sub(f.o, v3.addScaled(r, v, ahead))), mp.com), own, -ahead),
      v: v3.sub(this.inAxes(v3.sub(f.v, v)), own),
      q: turn,
      w: quat.rotate(turn, f.w),
    };
  }
  get handling(): Readonly<Record<string, number>> {
    return (this.known ??= handlingOf(this.vessel, this.craft));
  }
  get air(): AssistView['air'] {
    return airView(this.vessel, this.env(), this.handling);
  }
}

/** `craft`: whose station it is, by its place in the vessel. */
export const assistView = (vessel: Vessel, craft: number, profile: AssistView['profile'], env: () => VesselEnvironment, frames: Frames, dt: number): AssistView => new View(vessel, craft, profile, env, frames, dt);
