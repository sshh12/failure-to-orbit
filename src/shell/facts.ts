/**
 * What the menu says about ships and places, worked out when the game is built by the functions the game itself uses
 * (tools/server/menuFacts.ts): the menu is there before the program and the definitions are.
 */
import type { PadClass } from '../core/contracts/net';
import type { VehicleCapabilities } from '../core/contracts/vehicle';
import type { MenuLibrary } from './library';

export interface MenuFacts {
  v: 1;
  /** Hash of the definitions it was made from. */
  defsHash: string;
  /** Those one can choose, in the order they are offered. */
  vehicles: VehicleFacts[];
  /** Launch sites by name. */
  places: PlaceFacts[];
  /** What the menu's screens read of the definitions. */
  library: MenuLibrary;
  /** The ground to stand on at the places anyone may come in at, by the place's id: the hash of its pack (src/app/start/firmGround.ts). */
  grounds: Readonly<Record<string, string>>;
  /** What each vehicle that can be shown or stood on a pad does, by the simulation's own analysis. */
  capabilities: Record<string, VehicleCapabilities>;
  /** How far over a pad's limits a launch is still accepted: a share of the mass, and m of diameter. */
  padLimitTolerance: { massShare: number; diameter: number };
}

export interface VehicleFacts {
  id: string;
  name: string;
  kind: string;
  tagline: string;
  blurb: string;
  /** What it is for a new player, on its row of the list; null = nothing. */
  badge: string | null;
  difficulty: string | null;
  /** On the ground, tanks full. */
  massKg: number;
  heightM: number;
  diameterM: number;
  seats: number;
  stages: number;
  /** Of all stages in vacuum, m/s; null = it does not fly. */
  deltaV: number | null;
  /** What it lifts into low orbit beside itself and all it carries, burning every stage empty, kg; null = it does not get there by itself. */
  payloadKg: number | null;
  /** Bodies it can go into orbit of without refuelling, nearest first. */
  reach: string[];
  /** The pads it stands on; null = it needs none. */
  padClass: PadClass | null;
  /** Null = there is none yet. */
  picture: PictureRef | null;
}

export interface PlaceFacts {
  id: string;
  name: string;
  bodyName: string;
  pads: { id: string; name: string; padClass: PadClass }[];
  pictures: PictureRef[];
}

/** Address without the host; px. `inline`: the picture 64 px wide as a data URL of at most 700 characters. */
export interface PictureRef {
  url: string;
  w: number;
  h: number;
  inline?: string;
}
