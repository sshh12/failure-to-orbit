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

/** Boxes in plain arrays: 6 numbers a node (least x, y, z, greatest x, y, z), two children by index; a leaf has -1 - item and -1. */
export interface BoxTree {
  bounds: Float64Array;
  child: Int32Array;
}
/** A `DriveDef` ready for a cast: its plane n.x = d, and per edge an inward normal and an offset (4 numbers). */
export interface Patch {
  id: string;
  n: Vec3;
  d: number;
  edges: Float64Array;
  /** x y z each. */
  corners: Float64Array;
  surface: number;
}
/** The solid shape of one definition, shared by all islands of a process and by the client. By joint: 0 = the part itself. */
export interface SupportSet {
  groups: SupportGroup[];
  radius: number;
}
/** What moves as one: `joint` 0 = the part itself, k = its form's joint k - 1; everything in the axes of that joint. */
export interface SupportGroup {
  joint: number;
  pieces: Piece[];
  surface: Uint16Array;
  /** Index into `PartDef.zones`; NO_ZONE = none named. */
  zone: Uint8Array;
  /** 1 = met by hulls only: nobody stands on it. */
  hullOnly: Uint8Array;
  /** Faces of a hull piece, 4 numbers each: outward normal and offset of the core. Null for the other kinds. */
  faces: (Float64Array | null)[];
  tree: BoxTree;
  patches: Patch[];
}
export const NO_ZONE = 255;
