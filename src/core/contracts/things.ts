import type { Access, AccessLevel } from './assembly';
import type { BodyId, ResourceId, SiteId, VehicleId, VehicleKind } from './defs';
import type { AccountId, CraftId, OwnerId, PersonId, PlaceId, PrincipalId, RosterEntryId, SettlementId } from './ids';
import type { PlaceRef } from './plan';
import type { SpawnSlot } from './session';
import type { FrameRef } from './frames';

export type { VehicleKind };

/** How long a thing is kept. Worked out by `keepClass(thing)`, one function; first line that fits. */
export type KeepClass = 'world' | 'structure' | 'station' | 'vehicle' | 'wreck' | 'debris';

/** The one question about rights. Session, executor, sweep and HUD ask it; nobody compares owner ids. */
export type MayUse = (account: AccountId, thing: { owner: OwnerId | null; access: Access }, act: keyof Access) => boolean;

/**
 * Who may do what with a player's thing until its owner says otherwise; `VehicleDef.access` wins. Anybody may dock with a
 * craft and come aboard; only its owner flies it: nobody comes back to an empty stand because a stranger drove off.
 */
export const DEFAULT_ACCESS: Access = { use: 'anyone', take: 'owner', edit: 'owner' };
/** Things of the world: whoever comes by. */
export const WORLD_ACCESS: Access = { use: 'anyone', take: 'anyone', edit: 'owner' };

/** data/defs/rosters/<id>.json: things that are always somewhere. They stay the world's, whoever drives them. (A rocket that stands ready on a pad and becomes its taker's is `SiteDef.standing`.) */
export interface RosterEntry {
  id: RosterEntryId;
  /** What players call it; absent = the name of its vehicle. */
  name?: string;
  vehicle: VehicleId;
  /** `phase`: share of a lap it is ahead. `spots`: stands of the carrier's form (`DriveDef`, role 'parking'): its origin stands over the end of the stand's axis, ahead along it. */
  home:
    | { route: string; speed: number; phase?: number }
    | { on: RosterEntryId; spots: string[] }
    | { at: PlaceId; count: number };
  /** Seconds unused, and metres to the nearest person or camera, before it goes home. The same is asked of the place it goes to. */
  idle: number;
  sight: number;
  /** Most vessels of this entry that may be out at once. */
  out: number;
}

/**
 * Table `roster_slot`. `k` is the place of the entry (stand, spot), `n` the thing on it: craft id = `<entry>#<n>`. A place begins
 * with n = k; when its thing is lost the next free number takes its place. A row exists only while the state is not
 * 'home' or n is not k, so an untouched world has none.
 */
export interface RosterSlot {
  entry: RosterEntryId;
  k: number;
  n: number;
  /** home: drawn by formula. out: a vessel. away: nothing there until restocked, unseen. */
  state: 'home' | 'out' | 'away';
  sinceUpMs: number;
}

/** data/defs/routes/<id>.json: a closed line on a sea at constant speed; straight runs and arcs. */
export interface RouteDef {
  id: string;
  body: BodyId;
  /** Corners in degrees, in the order they are passed; the turns cut them. */
  points: { lat: number; lon: number }[];
  turnRadius: number;
}

/** data/defs/places/<id>.json: where a player can begin, wait or be sent. */
export interface PlaceDef {
  id: PlaceId;
  name: string;
  /** `lat`, `lon` in degrees. */
  frame: { body: BodyId; lat: number; lon: number } | { roster: RosterEntryId } | { settlement: SettlementId };
  /** In the frame: heading axes at `lat, lon` (right, ahead, up from the ground or sea under each spot), or the root part's axes. The others follow to the right of the heading. */
  spots: { origin: [number, number, number]; count: number; spacing: number };
  headingDeg: number;
  for: AccessLevel;
  fallback: PlaceId | null;
  /** First picture: null = first person eye. */
  camera: { back: number; up: number; pitchDeg: number; fovDeg: number } | null;
  /** Has a baked picture and a place pack. */
  picture: boolean;
}

/** What is in the world without an owner, and where people come in (data/defs/{routes,rosters,places}). */
export interface WorldDefs {
  routes: Record<string, RouteDef>;
  /** Entries of all rosters. */
  roster: Record<RosterEntryId, RosterEntry>;
  places: Record<PlaceId, PlaceDef>;
  /**
   * Entries and places left out of the two above, and what each waits for: a vehicle no file states yet, or something that waits
   * itself. They are in the world as soon as the vehicle is.
   */
  waiting: Record<string, string>;
}

/** How anybody comes into the world, on foot or in a seat. */
export type EnterRequest =
  /** `access` absent: as the definition. A tanker sent for others goes up with `take: 'anyone'`. */
  | { kind: 'craft'; vehicle: VehicleId; site: SiteId; pad: string | null; slot: SpawnSlot; name: string; access?: Access; load?: LoadRequest[] }
  | { kind: 'place'; place: PlaceId }
  /** Where the account's person is; the start place of a new account. */
  | { kind: 'last' }
  | { kind: 'beside'; account: AccountId }
  | { kind: 'station'; craft: CraftId; station?: string };

/** How people come in: `UniverseRules.enter`, from data/defs/rules/enter.json. */
export interface EnterRules {
  /** Where everybody begins, and where whoever has no other place is put. */
  start: PlaceId;
  /** Seconds between two ways in from the menu. */
  again: number;
  /** How far from a station somebody may be to take it by name, m. */
  reach: number;
}

/** What rides in a bay of the launched vehicle, or in a bay of what rides there (a truck on a pallet): depth at most 2. Every one is a craft of its own, with its own id, from the pad on. */
export interface LoadRequest {
  bay: string;
  vehicle: VehicleId;
  name?: string;
  resources?: Record<string, Record<ResourceId, number>>;
  load?: LoadRequest[];
}

/** What of a pad `PadState` (./net.ts) does not say. */
export interface PadStateMore {
  craft: CraftId | null;
  countTick: number | null;
  /** Up-time a prepared vehicle may stand to. */
  preparedUntilUpMs: number | null;
  /** 0 away .. 1 at the ship: where the arm is to be. A joint of the site's settlement follows it. */
  arm: number;
}

/** Document `booking`. Pads live on the line of ticks that all clocks share; everything else is a place in the present, in up-time. */
export interface Booking {
  format: 1;
  place: PlaceRef | { ground: { body: BodyId; lat: number; lon: number } };
  by: PrincipalId;
  span: { ticks: [from: number, to: number] } | { upMs: [from: number, to: number] };
}

/** What of a thing the retention sweep reads. */
export interface Keep {
  cls: KeepClass;
  lastSeenWallMs: number;
  removeAtWallMs: number | null;
  claimableAtWallMs: number | null;
}

/** Where somebody or something stands, for lists and links. */
export interface Whereabouts {
  person: PersonId | null;
  frame: FrameRef;
  text: string;
}
