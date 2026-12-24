import type { FrameRef } from '@/core/contracts/frames';
import type { DeviceHit, SupportHit, SupportQuery } from '@/core/contracts/support';
import type { Vec3 } from '@/core/math/vec3';
import type { Piece } from '@/sim/vessel/collide/convex';

/** A convex piece near a person, in the ASKER's frame, so a parked ship, a house and their own ship are constants on both sides. */
export interface NearPiece {
  piece: Piece;
  /** The piece's own frame: what a person stands in after stepping on it. */
  frame: FrameRef;
  surface: number;
  /** Velocity of the piece at a point x of the asker's frame = v + w x x. */
  v: Vec3;
  w: Vec3;
}

/** The ground under a point, in the asker's frame. */
export interface GroundHit {
  z: number;
  n: Vec3;
  surface: number;
  /** Depth of water over the ground there, m; 0 = dry. */
  water: number;
}

export interface SupportWorld {
  /** Nearest support along the query, or false. Allocates nothing. */
  cast(q: SupportQuery, out: SupportHit): boolean;
  /** Pieces that meet a box about `centre` (half sizes), all in the axes of `ref`, in a fixed order: carrier, module, piece. */
  gather(ref: FrameRef, centre: Vec3, half: Vec3, sub: number, out: NearPiece[]): number;
  ground(ref: FrameRef, at: Vec3, sub: number, out: GroundHit): boolean;
  devices(type: string, at: Vec3, reach: number, sub: number, out: DeviceHit[]): number;
  /** Lay a force down on a carrier. Whether it is felt is the rule of `SupportRules.heavyRatio`. */
  react(carrier: number, at: Vec3, force: Vec3): void;
}

/** Boxes in plain arrays: 6 numbers a node, children by index. src/sim/support/set.ts makes and asks it. */
export interface BoxTree {
  bounds: Float64Array;
  child: Int32Array;
}
/** A `DriveDef` ready for a cast: plane, and an inward normal and offset per edge. */
export interface Patch {
  id: string;
  n: Vec3;
  d: number;
  edges: Float64Array;
  surface: number;
}
/** The solid shape of one definition, shared by all islands of a process and by the client. By joint: 0 = the part itself. */
export interface SupportSet {
  groups: { joint: number; pieces: Piece[]; surface: Uint16Array; zone: Uint8Array; tree: BoxTree; patches: Patch[] }[];
  radius: number;
}
