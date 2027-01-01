/**
 * WHERE A VESSEL IS THROUGH ONE TICK, for whoever meets it in the same tick: its poses at the ends of the contact sub-steps, and the
 * three ticks behind for people, who are stepped once a control tick. A frame moves as its poses say, not as its rates do: what
 * stands on it is carried from one pose to the next with nothing left over, so it neither slips nor sinks.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FrameState } from '@/core/contracts/frames';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { turnRate } from './ref';

/** Contacts are solved this many times a tick. */
export const CONTACT_SUBSTEPS = 4;
/** The first sub-step a frame is asked for, counted from the start of the tick. */
export const FIRST_SUB = -3 * CONTACT_SUBSTEPS;

const h = PHYSICS_DT / CONTACT_SUBSTEPS;

/** A vessel, as far as it moves; the first of its parts is the one it is measured from. */
interface Moving {
  r: Vec3;
  q: Quat;
  v: Vec3;
  w: Vec3;
  parts: readonly object[];
}

/** One at the end of a sub-step: its centre of mass (r, v), its turn as a matrix and its rates in its own axes. */
interface Stepped {
  body: Record<'rx' | 'ry' | 'rz' | 'vx' | 'vy' | 'vz' | 'wx' | 'wy' | 'wz', number> & { m: ArrayLike<number> };
  q: Quat;
  vessel: { mp: { com: Vec3 }; parts: readonly object[] };
}

const stateOf = (m: Moving): FrameState => ({ o: v3.clone(m.r), r: quat.clone(m.q), v: v3.clone(m.v), w: v3.clone(m.w) });

/** `dt` from a state on, as it moves there. */
const gone = (s: FrameState, dt: number): FrameState => ({ o: v3.addScaled(s.o, s.v, dt), r: quat.normalize(quat.mul(s.r, quat.fromRotVec(v3.scale(s.w, dt)))), v: s.v, w: s.w });

/** A track as it stood when the vessel's step of a tick was over. */
export type Trodden = Readonly<{ tick: number; poses: FrameState[]; last: FrameState | null; past: FrameState[]; root: object | undefined }>;

export class Track {
  /** The tick that starts at the first pose. */
  tick = NaN;
  /** Whatever stood at the ends of the sub-steps, as far as they have been taken. */
  private poses: FrameState[] = [];
  /** At the end of a tick taken in one go. */
  private last: FrameState | null = null;
  /** The starts of the ticks behind, the latest first. */
  private past: FrameState[] = [];
  private readonly told: (FrameState | undefined)[] = [];
  /** The part whose axes the poses are in: a craft that lost it is measured from another. */
  private root: object | undefined;

  begin(tick: number, vessel: Moving): void {
    if (this.tick === tick - 1 && this.poses.length > 0) this.past = [this.poses[0]!, ...this.past.slice(0, 2)];
    else if (this.tick !== tick) this.past = [];
    if (vessel.parts[0] !== this.root) this.past = [];
    this.root = vessel.parts[0];
    this.tick = tick;
    this.poses = [stateOf(vessel)];
    this.last = null;
    this.told.length = 0;
  }

  /** A sub-step has been taken. */
  sub(run: Stepped): void {
    const b = run.body;
    const { com } = run.vessel.mp;
    const m = b.m;
    const at = (x: number, y: number, z: number): { x: number; y: number; z: number } => ({ x: m[0]! * x + m[1]! * y + m[2]! * z, y: m[3]! * x + m[4]! * y + m[5]! * z, z: m[6]! * x + m[7]! * y + m[8]! * z });
    const c = at(com.x, com.y, com.z);
    const u = at(b.wy * com.z - b.wz * com.y, b.wz * com.x - b.wx * com.z, b.wx * com.y - b.wy * com.x);
    const pose: FrameState = { o: { x: b.rx - c.x, y: b.ry - c.y, z: b.rz - c.z }, r: run.q, v: { x: b.vx - u.x, y: b.vy - u.y, z: b.vz - u.z }, w: { x: b.wx, y: b.wy, z: b.wz } };
    if (run.vessel.parts[0] !== this.root) this.turned(run.vessel, [gone(pose, -h)]);
    this.poses.push(pose);
    // (What was said of the pose before was said without knowing where it would go.)
    this.told.length = 0;
  }

  /** The vessel's step of the tick is over. */
  end(tick: number, vessel: Moving): void {
    if (this.tick !== tick) return;
    this.told.length = 0;
    const end = stateOf(vessel);
    if (vessel.parts[0] !== this.root) this.turned(vessel, [gone(end, -PHYSICS_DT)]);
    if (this.poses.length > CONTACT_SUBSTEPS) {
      this.poses.length = CONTACT_SUBSTEPS;
      this.poses.push(end);
      return;
    }
    this.poses.length = 1;
    this.last = end;
  }

  /** For whoever goes through the tick again later. (What is handed out is never written into: a new tick begins with lists of its own.) */
  trodden(): Trodden {
    const { tick, poses, last, past, root } = this;
    return { tick, poses, last, past, root };
  }

  /** It is again where it was then. */
  again({ tick, poses, last, past, root }: Trodden): void {
    Object.assign(this, { tick, poses, last, past, root });
    this.told.length = 0;
  }

  private turned(vessel: Pick<Moving, 'parts'>, poses: FrameState[]): void {
    this.root = vessel.parts[0];
    this.past = [];
    this.poses = poses;
  }

  /**
   * The state at sub-step `sub`, -12..4. Between two poses that are known the velocity is the one that leads from the one to the
   * other (`bodyOfFrame` takes it half way); what is still ahead is as it goes on from the last.
   */
  at(sub: number): FrameState {
    return (this.told[sub - FIRST_SUB] ??= this.made(sub));
  }

  private made(sub: number): FrameState {
    if (sub < 0) {
      const back = Math.ceil(-sub / CONTACT_SUBSTEPS);
      const known = this.past[back - 1];
      const s = known ?? this.past.at(-1) ?? this.poses[0]!;
      const from = known !== undefined ? -back : -this.past.length;
      return sub === from * CONTACT_SUBSTEPS ? s : gone(s, (sub - from * CONTACT_SUBSTEPS) * h);
    }
    const now = this.pose(sub);
    const ahead = sub < CONTACT_SUBSTEPS ? this.pose(sub + 1) : null;
    if (now === null) return gone(this.poses.at(-1)!, (sub - this.poses.length + 1) * h);
    if (ahead === null) return now;
    const w = turnRate(now.r, ahead.r, h);
    const d = v3.scale(v3.sub(ahead.o, now.o), 1 / h);
    return { o: now.o, r: now.r, v: v3.addScaled(d, v3.cross(quat.rotate(now.r, w), d), -h / 2), w };
  }

  private pose(sub: number): FrameState | null {
    const { last } = this;
    if (last === null || sub === 0) return this.poses[sub] ?? null;
    if (sub === CONTACT_SUBSTEPS) return last;
    // Its step was taken in one go: the curve through both ends with the velocities it has there.
    const a = this.poses[0]!;
    const s = sub / CONTACT_SUBSTEPS;
    const [s2, s3] = [s * s, s * s * s];
    const o = v3.addScaled(a.o, v3.sub(last.o, a.o), 3 * s2 - 2 * s3);
    return { o: v3.addScaled(v3.addScaled(o, a.v, (s3 - 2 * s2 + s) * PHYSICS_DT), last.v, (s3 - s2) * PHYSICS_DT), r: quat.slerp(a.r, last.r, s), v: v3.lerp(a.v, last.v, s), w: v3.lerp(a.w, last.w, s) };
  }
}
