/**
 * The form of what outlives a build.
 *
 * Bytes of flights under way (islands, checkpoints, journals) are read by the build family that wrote them only; their
 * versions stand with their codecs, and the wire protocol's with its messages (./net.ts). What rests is stored as a document that names everything it holds, so a later build
 * reads it: every kind has a format number and one function a step, and that is the only place where an old form is read.
 */
import type { Flow } from './assembly';
import type { StationState } from './control';
import type { SasMode } from './controls';
import type { PartKey } from './ids';
import type { CraftDoc, LinkDoc } from './settlement';
import type { Hold } from './support';
import type { QuatTuple } from '../math/quat';
import type { Vec3Tuple } from '../math/vec3';

export type DocumentKind = 'settlement' | 'settlementState' | 'person' | 'vessel' | 'crew' | 'goal' | 'booking' | 'rosterSlot' | 'legRecord';

export interface DocumentFormat<T> {
  kind: DocumentKind;
  format: number;
  /** upgrade[n]: from format n to n + 1. */
  upgrade: Record<number, (old: unknown) => unknown>;
  check(doc: unknown): doc is T;
}

/** What every vessel not in an island is stored as. */
export interface VesselDoc {
  format: 1;
  vesselId: string;
  crafts: CraftDoc[];
  links: LinkDoc[];
  /** At rest in a frame, or on a conic about a body at `tick`. */
  at: { hold: Hold } | { body: string; r: Vec3Tuple; v: Vec3Tuple; q: QuatTuple; w: Vec3Tuple };
  /** Where the first part of each further craft is, in the axes of the first part of the first. */
  place: { p: Vec3Tuple; q: QuatTuple }[];
  name: string;
  tick: number;
  /** `at` is a coast that is open or meets something: where the vessel last could be put away, and when. Null when no such place is known. */
  last?: { at: VesselDoc['at']; tick: number } | null;
  /** Tick it came into being at. */
  born: number;
  /** It floats. */
  afloat?: true;
  /** Everyone who was aboard is dead, and no part that is left says so. */
  crewLost?: true;
  /** What its pilot left switched, where it is not neutral. */
  switches?: { from?: PartKey; sas?: SasMode; toward?: Vec3Tuple; rcs?: true; fine?: true; lights?: true; throttle?: number };
  /** Its pumps to or from a settlement, which end where it is written down: `left` is what was not pumped, and is true with what is in the tanks above. */
  pumps?: Omit<Flow, 'rate' | 'settled'>[];
  /** Number of the write batch it was part of: when two documents hold one craft, the later one has it. */
  batch: number;
  /** Levels, switches and set-points of its stations: what a hand left. Neutral ones are not written. */
  stations: StationState[];
}
