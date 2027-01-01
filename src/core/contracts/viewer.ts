import type { Controls, Driver, Offer, SetPoint } from './control';
import type { FrameRef, Pose } from './frames';
import type { OwnerId, PartKey, PersonId } from './ids';
import type { PersonBody, PersonHold, PersonMode } from './person';
import type { PartSnapshot } from './sim';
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
  /** Body axes in the frame while afloat, as those of `poseRoot`: x ahead. */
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
  /** As its vehicle's file builds it, or its document where that differs. All things that are built alike share one list. */
  parts: readonly PartSnapshot[];
  /** By part, then published channel, in the part's order: what is otherwise than `parts` has it. */
  channels: Record<string, readonly number[]>;
  /** Another number when it is built otherwise: meshes are kept while it stands. */
  revision: number;
  /** Of a ship on her way: when she is there, s of the world's clock, which a pilot may not be on, and where she was before, the latest first, in the axes that turn with her body. */
  sails?: { ut: number; came: readonly (Pose & { ut: number })[] };
  name?: string;
  /** Whose it is, for the colours it is seen in; null: nobody's. */
  owner?: OwnerId | null;
  /** Paint by slot of its look, where its owner chose one. */
  paint?: Readonly<Record<string, string>>;
  /** What its lamps get of what they ask for, 0..1. Absent: nobody said. */
  power?: number;
  /** Tunnels that run out of its ports to another module: the four corners of the near and of the far doorway, in its own axes. */
  tunnels?: readonly (readonly (readonly Vec3[])[])[];
}
