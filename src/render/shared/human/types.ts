import type { PersonMode } from '@/core/contracts/person';
import type { Vec3 } from '@/core/math/vec3';
import { newSteps, type Steps } from './steps';
import { newPosture, type Posture } from './skeleton';

/**
 * What is known of somebody who is to be drawn. Body axes: +x ahead, +y to the left, +z up. Their origin is `Person.p`: the soles on foot, in
 * the air, on a ladder and in the water, the hips afloat (on a rail too) and in a station; on the way into a seat it goes from the one to
 * the other.
 */
export interface HumanInput {
  mode: PersonMode;
  suited: boolean;
  /** m/s. */
  v: Vec3;
  /**
   * Metres since the last call against what carries them, in the axes of now, and radians turned to the left: taken from the way they are
   * drawn, corrections included, so that no foot slides. Going over to another frame is no movement.
   */
  moved: Vec3;
  turned: number;
  /** Felt weight, m/s^2, and the way it pulls. */
  g: number;
  down: Vec3;
  /** Head against the body, rad: to the left, up. */
  look: { yaw: number; pitch: number };
  hold: HumanHold | null;
  /** Share of a timed way that is done; with a `seat` it leads into it, and runs back from 1 when they get out. */
  path: { u: number } | null;
  seat: HumanSeat | null;
  /** What a hand goes to. */
  reach: Vec3 | null;
  /** Ground under each foot (`HumanMemory.probe`) against the plane of the soles, m. */
  floor: readonly [number, number] | null;
  /** One number a person: no two stand, breathe or float alike. */
  seed: number;
  /** Seconds, any zero. */
  t: number;
  dt: number;
}

/** Hands on a ladder's rungs, or on a rail. */
export interface HumanHold {
  /** Metres between two rungs; on a rail between two grips. Never 0. */
  rung: number;
  /** Metres up the ladder or along the rail. */
  s: number;
  /** The rail beside them: its point at `s` and the unit way of growing `s`. Null = a ladder, `LADDER_AHEAD` in front of the body. */
  rail: { at: Vec3; along: Vec3 } | null;
}

export interface HumanSeat {
  pose: 'sit' | 'stand' | 'lie';
  /** Recline from up, rad. */
  back: number;
  /** Where the palms and the balls of the feet go, against the hips; null = hands in the lap, feet hanging. */
  hands: readonly [Vec3, Vec3] | null;
  feet: readonly [Vec3, Vec3] | null;
}

/** What is remembered of somebody from one picture to the next. One each, for as long as they are drawn. */
export interface HumanMemory {
  /** Where to look for the ground at the next call, x y a side in the body axes of that call: under the foot, or where it comes down. */
  readonly probe: Float64Array;
  /** Feet that came down in the last call, on the floor or on a rung: 1 the left, 2 the right. For the sound and the dust. */
  struck: number;

  /** From here on the pose's own. */
  fresh: boolean;
  /** Mode, what goes with it, and whether the body's origin is at the hips: a change lets the old pose die away. */
  mode: PersonMode;
  kind: number;
  hips: boolean;
  steps: Steps;
  /** Smoothed: way they go, change of it, lean into it and against the weight, rad; how much under way and running, turn of the hips. */
  vx: number;
  vy: number;
  ax: number;
  ay: number;
  pushX: number;
  pushY: number;
  leanX: number;
  leanY: number;
  stir: number;
  run: number;
  hipYaw: number;
  /** They walk backwards. */
  back: boolean;
  /** Hips over or under where the walk has them, m, and how fast that changes: a stair just taken, the spring of a landing, legs too short. */
  climb: number;
  climbV: number;
  give: number;
  giveV: number;
  sag: number;
  sagV: number;
  /** Metres higher than now they will be when each foot comes down, but for the last of these. */
  later: Float64Array;
  /** m/s the ground takes them up, and metres a metre of the way, both smoothed; they were on their feet in the last picture. */
  rises: number;
  slope: number;
  onFoot: boolean;
  /** Upward speed in the air; which way they fell, 1 on the face; they are getting up again. */
  sink: number;
  fell: number;
  getsUp: boolean;
  /** Turns of a swimmer's stroke; 0 upright .. 1 laid forward in the water. */
  stroke: number;
  laid: number;
  /** 0 .. 1 a side: how far a hand has gone to what it reaches for, and where that was. */
  reaching: Float64Array;
  reached: Float64Array;
  rungs: Int32Array;
  /** Radians between the two halves of each limb: left and right arm, left and right leg. */
  open: Float64Array;
  /** The last posture, how fast it changed, and what is left of the difference to the one before a change. */
  last: Posture;
  rate: Posture;
  left: Posture;
  leftV: Posture;
  /** How much slower than usual that is. */
  slow: number;
}

export const newHuman = (): HumanMemory => ({
  probe: new Float64Array([0, 0.1, 0, -0.1]), struck: 0,
  fresh: true, mode: 'stand', kind: 0, hips: false, steps: newSteps(), vx: 0, vy: 0, ax: 0, ay: 0, pushX: 0, pushY: 0, leanX: 0, leanY: 0, stir: 0, run: 0, hipYaw: 0, back: false,
  climb: 0, climbV: 0, give: 0, giveV: 0, sag: 0, sagV: 0, later: new Float64Array(2), rises: 0, slope: 0, onFoot: false, sink: 0, fell: 1, getsUp: false, stroke: 0, laid: 0, reaching: new Float64Array(2), reached: new Float64Array(6), rungs: new Int32Array(2), open: new Float64Array(4),
  last: newPosture(), rate: newPosture(), left: newPosture(), leftV: newPosture(), slow: 1,
});
