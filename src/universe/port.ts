/**
 * The directory seam: `UniverseHost` speaks to the one `Universe` through a `DirectoryPort` and nothing else, so
 * that hosts could stand in other threads or processes later. Today the port IS the `Universe`.
 *
 * Not on the port: the directory's own-side forms of a holder's calls (a holder says them through `holder`, with
 * its epoch), everything a session says (`connect`, `attach`, `spawn`, ...), and the documents assembled of the
 * directory's records.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { WorldRoster } from '@/sim/world/roster';
import type { Carriers } from './carriers';
import type { PersonRec, Present } from './core';
import type { ClockRec, IslandRec, PilotRec, VesselRec } from './records';
import type { RestingRows } from './resting';
import { Universe, type HeldUniverse, type HolderCalls } from './universe';

/** A record as a host reads it: read-only to any depth. What a host has to say of one is a call of the port. */
export type Seen<T> = T extends string | ((...args: never[]) => unknown)
  ? T
  : T extends ReadonlyMap<infer K, infer V>
    ? ReadonlyMap<K, Seen<V>>
    : T extends ReadonlySet<infer M>
      ? ReadonlySet<M>
      : T extends readonly (infer E)[]
        ? readonly Seen<E>[]
        : T extends object
          ? { readonly [K in keyof T]: Seen<T[K]> }
          : T;

/** The directory's records as a host reads them. */
export type PortIsland = Seen<IslandRec>;
export type PortVessel = Seen<VesselRec>;
export type PortClock = Seen<ClockRec>;
export type PortPilot = Seen<PilotRec>;

/** The methods of `Universe` a host calls, with `Universe`'s own signatures but for the five of `DirectoryPortRecordCalls`. */
type PortCall =
  | 'addPassive'
  | 'atHorizon'
  | 'beginReservation'
  | 'clockHeldText'
  | 'drainEffects'
  | 'effect'
  | 'fateBegan'
  | 'flush'
  | 'goBack'
  | 'islandBody'
  | 'islandRec'
  | 'leaveLoneClock'
  | 'liftedOff'
  | 'liveTick'
  | 'localState'
  | 'nextInputSeq'
  | 'noteInput'
  | 'ownersOf'
  | 'openForPeople'
  | 'padAction'
  | 'padCleared'
  | 'padCounting'
  | 'padLookDue'
  | 'padPoints'
  | 'padWarm'
  | 'peopleBack'
  | 'pilotsAboard'
  | 'plan'
  | 'rangeSafety'
  | 'recoverResting'
  | 'remove'
  | 'reportReduced'
  | 'rowSettled'
  | 'run'
  | 'stateAt'
  | 'sweepIfDue'
  | 'tickOf'
  | 'timersDue'
  | 'towSettled'
  | 'write';

/** The calls that take or give a record: stated with the record as a host has it. */
type RecordCall = 'islandRec' | 'localState' | 'ownersOf' | 'stateAt' | 'tickOf';

/** What a host reads and sets beside the calls. */
interface DirectoryPortFields {
  /** The build's definitions and the bodies made of them: the same in every isolate of a build. */
  readonly defs: DefLibrary;
  readonly system: BodySystem;
  /** The rules in force (a document: `Universe.setRules` replaces it). */
  readonly rules: UniverseRules;
  /** The islands, the rows, the clocks and the sessions as the directory holds them. A host changes none of them: it says what it has to say through a call. */
  readonly islands: ReadonlyMap<string, PortIsland>;
  readonly vessels: ReadonlyMap<string, PortVessel>;
  readonly clocks: ReadonlyMap<string, PortClock>;
  readonly pilots: ReadonlyMap<string, PortPilot>;
  readonly persons: ReadonlyMap<string, Seen<PersonRec>>;
  /** The world's own things. */
  readonly roster: WorldRoster;
  /** Where every craft is. */
  readonly carriers: Pick<Carriers, 'of'>;
  /** The towns as they stand now; null: nobody keeps any. */
  readonly towns: Pick<NonNullable<Universe['towns']>, 'now'> | null;
  /** The live clock. */
  readonly live: PortClock;
  /** The passive index a neighbour scan walks (7.3): by body the rows on an orbit that is clear for ever, the coasting rows that are not, the rows at rest, and the count of entries to the shells. */
  readonly shells: ReadonlyMap<string, ReadonlySet<string>>;
  readonly wanderers: ReadonlySet<string>;
  readonly resting: RestingRows;
  readonly shellSeq: number;
  /** What the directory decided and has not handed out (a host asks only whether there is any). */
  readonly effects: { readonly length: number };
  /** Something waits for the next batch that is not what a stepped island's report moves (`UniverseCore.decided`). */
  readonly decided: boolean;
  /** The number of the batch that holds, or will hold, everything decided so far (`UniverseCore.writeSeq`), and the last batch the store has made durable. */
  readonly writeSeq: number;
  readonly durableSeq: number;
  /** The directory's up-time and wall time, ms (U19). */
  readonly up: number;
  readonly wall: number;
  /** Set by a host: it writes the islands' journals; and what it hands over at the head of every `flush`. */
  hostJournals: boolean;
  present: Present | null;
  hostWrites: { write(): void; unwritten(): boolean; stateless?: boolean } | null;
  /** What a holder says of an island it holds, each call with its epoch (6.1). */
  readonly holder: HolderCalls;
}

/** The five calls that take or give a record. */
interface DirectoryPortRecordCalls {
  /** The island `id`, marked for the next batch (`UniverseCore.islandRec`: a host takes it so before it says something of it). */
  islandRec(id: string): PortIsland | undefined;
  /** Position and velocity of a row at `tick` in the root frame; null when it is not computed there. */
  stateAt(rec: PortVessel, tick: number): { r: Vec3; v: Vec3; bodyId: string } | null;
  /** State of a coasting row at `tick` in BCI of its body; null when it is not computed there. */
  localState(rec: PortVessel, tick: number): { bodyId: string; r: Vec3; v: Vec3 } | null;
  /** The accounts behind the owned craft of a row, or of a vessel that is gone. */
  ownersOf(rec: { readonly crafts: readonly { readonly ownerId: string | null }[] }): string[];
  /** The tick the members of a clock are at for every interaction: its committed tick (U7). */
  tickOf(clock: PortClock): number;
}

/** The port. `Universe` is one as it is. */
export interface DirectoryPort extends Pick<Universe, Exclude<PortCall, RecordCall>>, DirectoryPortRecordCalls, DirectoryPortFields {}

/** The `Universe` behind a host's port, for the callers beside a host that need the directory itself (its documents, the session support). */
export function localDirectory(host: { readonly u: DirectoryPort }): HeldUniverse {
  return host.u as HeldUniverse;
}
