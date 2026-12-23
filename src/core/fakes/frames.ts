import type { FrameRef, FrameSource, FrameState, Pose } from '../contracts/frames';
import { quat } from '../math/quat';
import { v3 } from '../math/vec3';

/** Seconds of one sub-step: 120 ticks a second, 4 sub-steps a tick. */
const SUB = 1 / 480;

/** A frame whose pose in island axes is a formula of time: a quay that stands, a deck that rolls, a lift, a turntable. */
export interface FakeFrame {
  ref: FrameRef;
  at(t: number): Pose;
}

/** One text for equal references, as they are plain data. */
export function refKey(ref: FrameRef): string {
  return ref.kind === 'part' ? `part ${ref.craft} ${ref.part} ${ref.joint ?? ''}` : `${ref.kind} ${ref.body}`;
}

/** Frames without a simulation. The caller moves the clock; velocities and rates are the formula's own, by central difference. */
export function fakeFrames(frames: readonly FakeFrame[]): FrameSource & { t: number } {
  const byKey = new Map(frames.map((f) => [refKey(f.ref), f]));
  return {
    t: 0,
    at(ref, sub): FrameState | null {
      const f = byKey.get(refKey(ref));
      if (!f) return null;
      const t = this.t + sub * SUB;
      const now = f.at(t);
      const a = f.at(t - SUB);
      const b = f.at(t + SUB);
      const per = 1 / (2 * SUB);
      return { o: now.p, r: now.q, v: v3.scale(v3.sub(b.p, a.p), per), w: v3.scale(quat.toRotVec(quat.mul(quat.conj(a.q), b.q)), per) };
    },
  };
}
