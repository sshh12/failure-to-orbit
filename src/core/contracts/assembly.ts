import type { CraftId, OwnerId, PartKey, PrincipalId, SettlementId } from './ids';
import type { ResourceId } from './defs';

/**
 * mated  faces together, stiff: a dock
 * flex   a tunnel bridges the gap: between modules standing in one settlement, and at a berth. How far it reaches is
 *        data of the port (`dockingPort.flex`)
 * latch  cargo held by a hoist, a bed or a bay: stiff, no passage. `a` holds, `b` is held
 * stowed faces together like mated ones, but the load that was put into a bay of `a`, not a ship that came to dock there
 */
export type LinkJoin = 'mated' | 'flex' | 'latch' | 'stowed';

/** Two parts held together that can come apart again. a, b: indices of the two port parts. A port is a part, so a door, its light and its state are that part's. */
export interface AssemblyLink {
  a: number;
  b: number;
  roll: number;
  join: LinkJoin;
  /** Face to face, m; 0 unless flex. */
  gap: number;
}

/** What may pass through a port, from its definition. */
export type Passage = 'walk' | 'air' | 'power' | 'flow';

/** A craft held at a port without becoming part of the other side. The visitor's `Hold` has kind 'berth'; this is its link. */
export interface Berth {
  /** The visitor's port and the host's. */
  own: PartKey;
  host: PartKey;
  roll: number;
  gap: number;
}

/** One node of the reach graph: a zone of a part ('' = the part itself, for things without zones). */
export interface Zone {
  craft: CraftId;
  part: string;
  zone: string;
}

/** An amount that changes at a constant rate between events. Vessels use ticks, settlements up-time. value(t) = value + rate x (t - at). */
export interface Linear {
  value: number;
  /** Units per second. */
  rate: number;
  at: { tick: number } | { upMs: number };
}

/** A pump that runs. The amounts in the tanks are true at `settled`; what was pumped since is rate x time. */
export interface Flow {
  id: number;
  from: CraftId;
  /** A craft of the same vessel; or what a settlement set aside for this ship (`SettlementState.held`). */
  to: CraftId;
  /** Shares of the mass, sum 1: a ship is given what its engines burn, in one pump. */
  mix: { resource: ResourceId; share: number }[];
  /** kg/s of all together: the least of the ports on the way. 0 = it has ended, and `left` is what was not pumped. */
  rate: number;
  /** kg still wanted; null = until full. */
  left: number | null;
  settled: number;
  by: PrincipalId;
  /** It ends in a settlement's tank. Such a pump stays when it has ended, until whoever keeps the tank has booked it. */
  line?: TankLine;
}

/** The line of a ship to a settlement, whatever clock the ship is on: from its port to the settlement's. */
export interface TankLine {
  own: PartKey;
  host: PartKey;
  /** kg/s the ports of the settlement let through. */
  rate: number;
}

/** One connected electrical network: charge moves on a line between events, so it needs no step. */
export interface PowerNet {
  /** Zones by index in the reach result. */
  zones: number[];
  stored: Linear;
  capacity: number;
}

/** Air of one connected set of zones. */
export interface AirNet {
  zones: number[];
  volume: number;
  /** Pa. */
  pressure: Linear;
}

/** Where a craft is now. */
export type Carrier =
  | { kind: 'vessel'; vesselId: string }
  | { kind: 'settlement'; settlement: SettlementId }
  | { kind: 'home'; entry: string; k: number };

export type Use = 'use' | 'take' | 'edit';
export type AccessLevel = 'owner' | 'anyone';
/** What each act may be done by: `use` its seats, doors and pumps; `take` it away or something out of it; `edit` its name and paint, who may do what with it, and give it up. */
export type Access = Record<Use, AccessLevel>;
export interface Owned {
  owner: OwnerId | null;
  access: Access;
}
