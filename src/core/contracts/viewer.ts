import type { Controls, Driver, Offer, SetPoint } from './control';
import type { FrameRef, Pose } from './frames';
import type { PartKey, PersonId } from './ids';
import type { PersonBody, PersonHold, PersonMode } from './person';
import type { PartSnapshot } from './sim';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';

/** What a snapshot says of the one who looks. */
export interface ViewerSnapshot {
  mode: 'ride' | 'follow' | 'free' | 'menu';
  /** Eye pose of the person, or the camera's anchor; in its frame and in ROOT. */
  frame: FrameRef;
  eye: Pose;
  eyeRoot: Pose;
  personId: PersonId | null;
  /** Station they are in, with the state its panel shows. */
  station: { key: PartKey; station: string; profile: string; controls: Controls; applied: readonly number[]; drivers: Driver[]; level: string; setPoints: SetPoint[] } | null;
  offers: Offer[];
  /** One's own body; null for a watcher and in the menu. `zone`: the room they are in; `relative`: what their pack holds still to. */
  person: { heading: number; pitch: number; k: number; body: PersonBody; zone: string | null; relative: FrameRef | null } | null;
  /** Where the running goal or a planned jump leads, so that the page can load it. The client works it out from the goal. */
  next: { frame: FrameRef; look: string[]; inS: number } | null;
}

export interface PersonSnapshot {
  id: PersonId;
  name: string;
  own: boolean;
  mode: PersonMode;
  frame: FrameRef;
  poseRoot: Pose;
  /** In the frame, m/s: the gait. */
  velocity: { x: number; y: number; z: number };
  look: Record<string, string>;
  suit: string | null;
  helmet: boolean;
  heading: number;
  pitch: number;
  /** Body axes in the frame while afloat. */
  q: Quat | null;
  /** Felt acceleration in body axes, m/s^2: how they lean. */
  felt: Vec3;
  hold: PersonHold | null;
  station: { key: PartKey; station: string } | null;
  lamp: boolean;
  tool: string | null;
  hurt: number;
}

/** One solid thing to draw that is no vessel: a module, or a world thing at home. */
export interface StandingSnapshot {
  craft: string;
  settlement: string | null;
  vehicleId: string;
  /** The body it stands, floats or sails on; null: it is in orbit. */
  body: string | null;
  poseRoot: Pose;
  /** All of it is within this of its origin, m. */
  radius: number;
  /** As its vehicle's file builds it. All things of a vehicle share one list. */
  parts: readonly PartSnapshot[];
  /** By part, then published channel, in the part's order: what is otherwise than `parts` has it. */
  channels: Record<string, readonly number[]>;
  /** Document revision: meshes are kept while it stands. */
  revision: number;
}
