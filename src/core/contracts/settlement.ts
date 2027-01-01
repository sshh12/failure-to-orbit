import type { Access, LinkJoin, Linear, Owned } from './assembly';
import type { BodyId, ResourceId, VehicleId } from './defs';
import type { LendPolicy } from './net';
import type { AccountId, CraftId, OwnerId, PartKey, PrincipalId, SettlementId } from './ids';
import type { QuatTuple } from '../math/quat';
import type { Vec3Tuple } from '../math/vec3';

/** Named values of one module (engine, tank valve, door drive ...), written by its field table (`FieldDef`, ./modules.ts). Unknown names are dropped on reading. */
export type StateBlock = Record<string, number | boolean | string | number[]>;

/** What of a part differs from a new one. */
export interface PartDoc {
  gone?: true;
  /** kg by resource; absent = as built. */
  res?: Record<ResourceId, number>;
  /** 0 whole .. 1 destroyed. */
  damage?: number;
  /** Damage by zone of the part (`ImpactZoneDef.id`), and the dents to draw. */
  zones?: Record<string, number>;
  dents?: Dent[];
  /** K, when more than 1 K from the starting temperature. */
  temp?: number[];
  /** By module id. */
  state?: Record<string, StateBlock>;
  /** The joint to its parent is cut; something else holds it. */
  loose?: true;
  /** Who sits in it, when not as the vehicle's file says, and what acceleration has done to them, g s. */
  crew?: { seat: string; name: string }[];
  dose?: number;
  /** The craft it was launched in and its name there, and how many pieces it was the root of; absent = what its place says. */
  origin?: [craft: CraftId, name: string];
  rooted?: number;
  /** It is no part the vehicle's file hangs under this root (a petal, a clamp left behind, wreckage that grew together): what it is, what it hangs on, and where, in the axes of the root part. */
  made?: { def: string; group: string; on: string | null; p: Vec3Tuple; q: QuatTuple; panel?: [index: number, count: number] };
}

/** At most 12 a vessel; nearer than 0.3 m to another they become one. 9 bytes in an island. */
export interface Dent {
  zone: string;
  /** Part frame, m; unit direction of the blow; depth, m. */
  at: Vec3Tuple;
  dir: Vec3Tuple;
  depth: number;
}

/** A craft as anybody can rebuild it from the definitions of a LATER build. No codec bytes. */
export interface CraftDoc extends Owned {
  craft: CraftId;
  vehicle: VehicleId;
  /** A player's own design, whole (`VehicleDef` JSON), when `vehicle` is not in the library. */
  design?: unknown;
  name: string;
  /** Whose quota it counts for, whoever owns it now. Null: the world's. */
  placedBy: AccountId | null;
  parent: CraftId | null;
  root: string;
  solo?: string;
  nextStage: number;
  /** Paint and options by slot. */
  paint?: Record<string, string>;
  /** Tick at which it joined the vessel; absent = 0. */
  joined?: number;
  /** What its owner lends the helm while it is docked; absent = as the rules say. */
  lends?: LendPolicy;
  /** The part its others are placed by where the vessel or module it is in gives its place, when that is not the first the vehicle's file has. */
  first?: string;
  /** Its mass, kg, and the box around it in the axes of its first part: what is left to see and to touch when no build knows its vehicle any more. */
  last?: { kg: number; min: Vec3Tuple; max: Vec3Tuple };
  /** Only parts that differ from new. */
  parts: Record<string, PartDoc>;
}

export interface LinkDoc {
  a: PartKey;
  b: PartKey;
  roll: number;
  join: LinkJoin;
  gap: number;
}

export interface SettlementModule extends CraftDoc {
  /** Pose of the craft's root part in the body's turning frame, m, float64. */
  p: Vec3Tuple;
  q: QuatTuple;
  /** Slot of the plan it fills. */
  slot: string | null;
}

/** What can be touched. A change of anything here raises `revision`. */
export interface SettlementDoc extends Owned {
  format: 1;
  id: SettlementId;
  name: string;
  body: BodyId;
  revision: number;
  /** Town plan it follows (./townPlan.ts) and where the plan's origin lies. */
  plan: string | null;
  /** Origin and compass heading of the plan's +y axis; `id`: which measured site of the plan it is, null = a place somebody chose. Null: a project in orbit. */
  site: { id: string | null; lat: number; lon: number; heading: number } | null;
  modules: SettlementModule[];
  links: LinkDoc[];
  /** Reserved slots: who, until when. */
  claims: { slot: string; by: PrincipalId; untilUpMs: number }[];
  /** Only a project in orbit: which craft took which slot, by a dock that is the slot's `join`, or by the op `fill`. The station itself is a vessel. */
  filled?: Record<string, CraftId>;
}

/**
 * One moving piece on its way. Its position is one smooth law (src/core/form/drive.ts) between `from` and `to`, with `soft` of the
 * drive's definition; settlements, vessels, picture and sound evaluate the same function. Sampled, never stepped.
 */
export interface JointDrive {
  key: PartKey;
  joint: string;
  from: number;
  to: number;
  rate: number;
  at: { tick: number } | { upMs: number };
}

/** What can be used or read. A change raises `seq`, never `revision`: a door that opens rebuilds no collider. */
export interface SettlementState {
  id: SettlementId;
  seq: number;
  /** Whatever was due up to this up-time has happened in it. What comes later follows from it alone. */
  upMs: number;
  drives: JointDrive[];
  tanks: { key: PartKey; resource: ResourceId; kg: Linear }[];
  power: { zone: PartKey; stored: Linear; capacity: number }[];
  air: { zone: PartKey; item: string; pressure: Linear }[];
  /** Taken out of a tank for a ship that pumps now (kg > 0): what it did not take goes back when the pump ends. Or room kept in it for what a ship brings (kg < 0). */
  held: { id: number; key: PartKey; mix: { resource: ResourceId; share: number }[]; kg: number; by: string }[];
}

/**
 * What a principal may ask for, from anywhere: all that `manage` can carry. 20 to 90 bytes. Each is answered with a whole sentence when refused.
 * found: `at` is the id of a measured site of the plan, a place, or null: the plan's first site that is free, or its orbit.
 */
export type SettlementAsk =
  | { op: 'found'; plan: string | null; at: string | { body: BodyId; lat: number; lon: number; heading: number } | null; name: string; owner: OwnerId }
  /** A vessel at rest, nobody aboard, becomes one module per craft, its links become links. */
  | { op: 'anchor'; vesselId: string; settlement: SettlementId | null; slot: string | null; name?: string }
  /** Faces within 0.05 m and 1 degree: mated. Inside what one port's `flex` reaches: flex. */
  | { op: 'join'; a: PartKey; b: PartKey }
  | { op: 'part'; a: PartKey; b: PartKey }
  /** A module becomes a vessel at the live tick; its links are cut. */
  | { op: 'lift'; craft: CraftId }
  | { op: 'edit'; craft: CraftId | null; name?: string; access?: Access; owner?: OwnerId }
  | { op: 'claimSlot'; slot: string }
  /** Orbit only: this craft, on the plan's orbit, is what the slot asks for. The only way into a slot without `join`. */
  | { op: 'fill'; slot: string; craft: CraftId };

/** What the server's own code orders after it has judged reach, path, pressure and rights at the act's tick. No message can say it. */
export type SettlementDeed =
  | { op: 'drive'; key: PartKey; joint: string; to: number | string; by: PrincipalId }
  | { op: 'mend'; key: PartKey; by: PrincipalId }
  /** The link that filled an orbital slot opened, or the craft is lost. */
  | { op: 'vacate'; craft: CraftId };
export type SettlementOp = SettlementAsk | SettlementDeed;

/** What only the server's own code reports to the store: a hit, seen by an island; an amount taken or given by a ship's pump. */
export type SettlementReport =
  | { report: 'strike'; key: PartKey; zone: string; damage: number; by: string }
  | { report: 'exchange'; key: PartKey; mix: { resource: ResourceId; share: number }[]; kg: number; by: string };

export type SettlementOpResult = { ok: true; settlement: SettlementId; revision: number; seq: number } | { ok: false; reason: string };

/**
 * What HAS happened: applies to `revision - 1` only, by the one function `applyChange(doc, change)` of
 * src/sim/settlement/change.ts, in the store, in the journal, on the wire and in the client. (An op cannot be applied by a
 * client: it does not hold the module that `anchor` names.) `applyChange` keeps the objects of untouched modules.
 */
export interface SettlementChange {
  settlement: SettlementId;
  revision: number;
  add?: SettlementModule[];
  remove?: CraftId[];
  link?: LinkDoc[];
  cut?: [PartKey, PartKey][];
  /** `damage`: of the part, or of one `zone` of it; the new amount, not what was added. */
  set?: { craft: CraftId; part?: string; zone?: string; name?: string; access?: Access; owner?: OwnerId; damage?: number; gone?: true }[];
  claims?: SettlementDoc['claims'];
  filled?: Record<string, CraftId>;
  doc?: { name?: string; access?: Access; owner?: OwnerId };
}

/** data/defs/settlements/<id>.json: a settlement of the world, as an author writes it: metres east, north, up of an origin. The loader makes the document (owner #world, revision 0). */
export interface SettlementSource {
  id: string;
  name: string;
  body: BodyId;
  /** `height` is written by tools/things/place.ts from the terrain; the loader has none. */
  origin: { lat: number; lon: number; height: number };
  headingDeg: number;
  modules: { id: string; vehicle: VehicleId; at: Vec3Tuple; headingDeg: number }[];
  links?: LinkDoc[];
}
