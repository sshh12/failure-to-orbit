import type { Controls, Driver, Offer, SetPoint } from './control';
import type { FrameRef, Pose } from './frames';
import type { PartKey, PersonId } from './ids';
import type { PersonBody, PersonHold, PersonMode } from './person';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';

/** What a snapshot says of the one who looks. */
export interface ViewerSnapshot {
  mode: 'ride' | 'follow' | 'free' | 'menu';
  /**
   * Eye pose of the person, or the camera's anchor; in its frame and in ROOT. Of somebody on foot the eyes over their soles, of
   * somebody in a station the eye of that; `q` turns the axes of a view (+X right, +Y up, looking down -Z) into the frame's, by where
   * they look now and what is up for their body. Between two steps it is on its way, and what the picture still owes a correction is in it.
   */
  frame: FrameRef;
  eye: Pose;
  eyeRoot: Pose;
  personId: PersonId | null;
  /** Station they are in, with the state its panel shows. */
  station: { key: PartKey; station: string; profile: string; controls: Controls; applied: readonly number[]; drivers: Driver[]; level: string; setPoints: SetPoint[] } | null;
  offers: Offer[];
  /** One's own body; null for a watcher and in the menu. Heading clockwise and pitch up, rad. `zone`: the room they are in; `relative`: what their pack holds still to. */
  person: { mode: PersonMode; heading: number; pitch: number; k: number; body: PersonBody; zone: string | null; relative: FrameRef | null } | null;
  /** Where the running goal or a planned jump leads, so that the page can load it. The client works it out from the goal. */
  next: { frame: FrameRef; look: string[]; inS: number } | null;
}

export interface PersonSnapshot {
  id: PersonId;
  name: string;
  own: boolean;
  mode: PersonMode;
  frame: FrameRef;
  /** Of the soles (hips in a seat and afloat): x ahead, y left, z up. */
  poseRoot: Pose;
  /** In the frame, m/s: the gait. */
  velocity: { x: number; y: number; z: number };
  look: Record<string, string>;
  suit: string | null;
  helmet: boolean;
  /** Rad: clockwise from above from the frame's zero direction, and up from level. */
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
  poseRoot: Pose;
  /** By part, then published channel, in the part's order. */
  channels: Record<string, readonly number[]>;
  /** Document revision: meshes are kept while it stands. */
  revision: number;
}
