import type { AssemblyLink, Berth, Passage, Zone } from '@/core/contracts/assembly';
import type { PartKey } from '@/core/contracts/ids';
import type { CraftRuntime, PartRuntime } from '@/sim/vessel/types';

/** The graph both carriers hold. A `Vessel` is one; a settlement makes one from its document. Nothing here asks which. */
export interface Assembly {
  readonly parts: readonly PartRuntime[];
  readonly crafts: readonly CraftRuntime[];
  readonly links: readonly AssemblyLink[];
}

export interface ReachInput {
  assemblies: readonly Assembly[];
  /** Visitors held at a port join the graph here and nowhere else. */
  berths: readonly Berth[];
  /** True where the way is shut now. `item`: the id of a door of the part's form; for `flow`, of the port module whose valve is meant. */
  shut(key: Gate): boolean;
  /** Pa in a zone, for walkers: nobody goes from one pressure to another. Absent = the same everywhere. */
  pressure?(zone: Zone): number;
}

/** A door or a valve of a part. */
export interface Gate {
  craft: string;
  part: string;
  item: string;
}

export interface ReachResult {
  zones: readonly Zone[];
  /** Component number per zone. Equal = connected. */
  group: Int32Array;
}

/** Rooms, air, power and pipes are this one call with another `Passage`. Union-find in part order; pure. */
export type Reach = (input: ReachInput, passage: Passage) => ReachResult;
/** Shortest way by number of links, first link wins a tie; null = not connected. For flow rates and "through which doors". */
export type Way = (input: ReachInput, reached: ReachResult, from: number, to: number, passage: Passage) => PartKey[] | null;
