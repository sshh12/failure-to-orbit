import type { BodyId } from './defs';
import type { CraftId } from './ids';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';

/**
 * What a state is stated in.
 *  body   turns with the body: ground, sea, air. Origin at the body's centre.
 *  part   a part of a craft, or one moving piece of it (lift, ramp, crew arm, door). The craft may be flying, anchored in a
 *         settlement or a world thing at home: the reference is the same, so anchoring a module changes nobody's frame.
 *  orbit  does not turn: island axes. Free space, far from every craft.
 */
export type FrameRef =
  | { kind: 'body'; body: BodyId }
  | { kind: 'part'; craft: CraftId; part: string; joint?: string }
  | { kind: 'orbit'; body: BodyId };

/** A state in a frame: p and v measured by somebody who rides the frame, w in the thing's own axes, relative to the frame. */
export interface Motion {
  p: Vec3;
  /** Own axes -> frame axes. */
  q: Quat;
  v: Vec3;
  w: Vec3;
}

export interface Pose {
  p: Vec3;
  q: Quat;
}

/** The frame itself, in island axes at one instant. */
export interface FrameState {
  o: Vec3;
  /** Frame axes -> island axes. */
  r: Quat;
  v: Vec3;
  /** Turning rate in FRAME axes, rad/s, taken from two attitudes, never from `Vessel.w` (a ship on a conic keeps a rate it does not turn with). */
  w: Vec3;
}

/** A frame through one tick: at the start of each contact sub-step and at the end (CONTACT_SUBSTEPS + 1 = 5 states). */
export interface FrameTrack {
  ref: FrameRef;
  tick: number;
  states: readonly FrameState[];
}

/** Who can say where a frame is. One implementation per island step; one on the client for drawing. */
export interface FrameSource {
  /**
   * Null: the frame no longer exists (the caller hands over to the body). `sub` is -12..4: 0..4 the states of this tick,
   * -12, -8, -4 the starts of the three ticks before it. A person is stepped on the LAST tick of a control tick, over what
   * the frame has done in the sixteen sub-steps behind: nobody can know a simulated ship's motion ahead.
   */
  at(ref: FrameRef, sub: number): FrameState | null;
}
