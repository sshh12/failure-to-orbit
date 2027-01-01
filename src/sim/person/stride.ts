/** What a person's step reads, what it is told, and what every mode of moving works on. */
import type { SurfaceDef } from '@/core/contracts/defs';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameRef, FrameSource } from '@/core/contracts/frames';
import type { PartKey, PersonId } from '@/core/contracts/ids';
import type { GearDef, Person, PersonRules } from '@/core/contracts/person';
import type { Vec3 } from '@/core/math/vec3';
import type { SupportWorld } from '../support/types';
import type { Neighbourhood } from './frames';
import type { Upright } from './heading';
import type { Near, Size, Walker } from './mover';

/** The surroundings as a person's step asks for them. The island makes one for a step; so does the client, from what it predicts. */
export interface PersonWorld extends Neighbourhood {
  /** The body whose ground, sea and air are near. */
  body: string;
  /**
   * Frames over the control tick that ends now: -12 its start, 4 its end. One that ends within the tick must still answer at -12: from
   * there its people go on. Whoever is in a frame that answers at neither end has no place any more (`PersonEvents.frameLost`).
   */
  frames: FrameSource;
  support: Pick<SupportWorld, 'gather' | 'ground'>;
  /** Acceleration of something let go at a point, island axes; where the axes fall themselves, what is left of it. */
  gravity(at: Vec3, sub: number): Vec3;
  /** By the index hits carry. */
  surfaces: readonly SurfaceDef[];
  gear(id: string): GearDef | null;
  /**
   * The zone a place (axes of `ref`) is in, or the zone of the floor there, with the up of its floors; null = outdoors. An open deck
   * needs one as well: only against an up of its own can people be thrown sideways.
   */
  room(ref: FrameRef, at: Vec3): { up: Vec3 | null } | null;
  /** What a part offers hands and seats, and where its joints stand; null = there is no such part. `form` null: it states none of either. */
  thing(key: PartKey): { form: FormDef | null; channels: PartChannels | null } | null;
  /** Other people within `reach`: their soles, in the axes of `ref`. */
  others(ref: FrameRef, at: Vec3, reach: number): readonly { id: PersonId; p: Vec3 }[];
}

/** What the hands ask of a body, by the channels of its control profile. */
export interface BodyInput {
  /** Right, ahead, up: -1..1. */
  moveX: number;
  moveY: number;
  moveZ: number;
  roll: number;
  /** Running totals, in steps of 2 pi/65536. */
  turn: number;
  tilt: number;
  jump: boolean;
  run: boolean;
  duck: boolean;
  grip: boolean;
  stop: boolean;
}

/** What came of a step, for whoever judges hurt, plays the sound or writes the change of frame down. */
export interface PersonEvents {
  /** Greatest speed against anything met, along its normal, m/s. */
  blow: number;
  /** Surface under the soles at the end; -1 = none. */
  surface: number;
  jumped: boolean;
  landed: boolean;
  /** The frame is another one than before the step. */
  crossed: boolean;
  /** The ground, or the start of the frame, is not known yet: the person was left where they are. */
  waits: boolean;
  /** The person's frame is gone and was not seen going: only the caller can say where they are now. Nothing but the look was changed. */
  frameLost: boolean;
}

/** What a mode works on that carries the person: they are put where hands, a seat or a timed line has them, and meet nothing. */
export interface Carried {
  readonly p: Person;
  readonly input: BodyInput;
  readonly world: PersonWorld;
  readonly rules: PersonRules;
  readonly dt: number;
  /** What something let go would do, seen from the frame, m/s^2; frame axes. */
  readonly pull: Vec3;
  readonly out: PersonEvents;
}

export interface Stride {
  readonly p: Person;
  readonly input: BodyInput;
  readonly world: PersonWorld;
  readonly rules: PersonRules;
  readonly dt: number;
  readonly size: Size;
  /** Speeds of the body as it is dressed and as heavy as it is here, m/s; `sprint` = `run` where nobody sprints. */
  readonly pace: { walk: number; run: number; sprint: number; jump: number };
  /** Well, steady and free enough to run. */
  readonly mayRun: boolean;
  /** Right, ahead at heading 0, up. Everything below is in these axes, with the soles at the start of the step as origin. */
  readonly axes: Upright;
  /** What something let go at the soles would do, seen from the frame, m/s^2; nothing in free space, which falls with them. */
  readonly pull: { x: number; y: number; z: number };
  /** Felt weight towards the floor, m/s^2. */
  readonly weight: number;
  readonly near: Near;
  readonly w: Walker;
  /** Level velocity the hands ask for, in `axes`; `top`: speed of a full stick, else what the buttons say. */
  readonly wanted: (top?: number) => { x: number; y: number };
  /** Velocity gained in the two halves of free flight, given the velocity of `w` now. */
  readonly halves: () => { first: { x: number; y: number; z: number }; second: { x: number; y: number; z: number } };
  readonly out: PersonEvents;
}
