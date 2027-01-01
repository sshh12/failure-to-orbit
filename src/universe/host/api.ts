/** What a host is told, what it tells, and one island as it holds it. */
import type { SimEvent } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { CheckpointCadence, JournalRow, RemovalReason } from '@/core/contracts/universe';
import { type AdvanceReport, type AppliedOp, type CommandOutcome, type InputReceipt, type Island, type IslandDeps, type IslandInput, type IslandOp, type SeatWord, type StationWord, TerrainPolicy } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import type { DirectoryPort, PortVessel } from '../port';
import type { Effect } from '../records';

/** The island's `pose` operation. */
export type PoseOp = Extract<IslandOp, { op: 'pose' }>;

/** What a pilot says from their seat, and the vessel they believe they sit in (the host stamps it, the island addresses it). */
export type SeatInput = (SeatWord | StationWord) & { vesselId: string };

/**
 * WHAT BECAME OF AN INPUT THE DIRECTORY ACCEPTED. The applied tick alone does not say it: an input that finds its island BEFORE its
 * stamp and one that finds it AT its stamp are both "applied at the stamp", and they do not leave the same island (a coasting
 * island makes one step for the first and none for the second).
 */
export type InputFate =
  /** The island stood before the stamp: the input waits in the island's queue and is applied AT its stamp, by a step the island makes there. */
  | 'queued'
  /** The island stood at the stamp or past it: applied within the call, at the island's tick, and no step is made for it. */
  | 'atOnce'
  /** The island stood past the stamp, and the craft went back and took its steps again: applied AT the stamp all the same. */
  | 'atStamp'
  /** The island did not take it (a vessel it does not hold, a pilot who is not at its helm): it is never applied. */
  | 'refused'
  /** It was 'queued', and its vessel left the island, or the island was closed, before the island applied it: it is never applied. The tick told with it is the tick the vessel left at. */
  | 'dropped'
  /** The same, because its hand sat down at another station before: what they said was for the last one. */
  | 'elsewhere';

/** What became of a vessel that is gone for good. */
export interface HostFate {
  vesselId: string;
  name: string;
  /** The vessel as it was when it went (no longer anybody's); null of one that was nothing but its document. */
  vessel: Vessel | null;
  /** Its craft: whose each was. */
  crafts: readonly { readonly ownerId: string | null }[];
  bodyId: string;
  /** Instant of the fate, s. */
  ut: number;
  /** What ended it: the simulation's own outcome, or the directory's reason. */
  reason: 'burnedUp' | 'impact' | 'destroyed' | RemovalReason;
  /** Sub-point when it went, planetocentric, rad. */
  latitude: number;
  longitude: number;
  /** Where it was when it went: a member of an island (the island's own events tell of it), or outside every island. */
  from: 'island' | 'outside';
}

/** What a host tells whoever presents it (a `LocalSession`) or sends it on (a gateway). Every member is optional. */
export interface HostListener {
  /** Events of an island's advance or of the objects of a clock outside its islands, about `bodyId`; `wrecked`: the vessels that are no ship any more after them. */
  events?(source: { islandId: string | null; clockId: string; bodyId: string; tick: number; wrecked?: ReadonlySet<string> }, events: readonly SimEvent[]): void;
  /** What one advance of an island did (after the host has told the directory about it). */
  advanced?(islandId: string, report: AdvanceReport, landedOnRails: boolean): void;
  /** What people of an island did to the doors and lifts of settlements, judged there. */
  ordered?(orders: NonNullable<AdvanceReport['orders']>): void;
  /** A vessel came into being inside an island. */
  born?(islandId: string, vesselId: string, fromVesselId: string): void;
  /** A vessel is gone for good. */
  gone?(fate: HostFate): void;
  /** An island was made, or dropped. */
  islandOpened?(islandId: string, clockId: string, reason: string): void;
  islandClosed?(islandId: string): void;
  /**
   * WHAT BECAME OF A PILOT'S INPUT, AND AT WHICH TICK: told once when the input is given (`fate` 'queued', 'atOnce', 'atStamp' or 'refused',
   * `appliedTick` the tick it is or will be applied at), and ONCE MORE, with `fate` 'dropped' and the tick its vessel left the
   * island at, for an input that was told 'queued' and is never applied.
   */
  inputApplied?(accountId: string, islandId: string, seq: number, stampTick: number, appliedTick: number, fate: InputFate): void;
  /** What came of an act that waited for its tick in an island's queue. */
  pressed?(outcome: CommandOutcome): void;
  /** Everything else the directory decided (seats, clocks, notices, offers, the queue), in order. */
  effect?(effect: Effect): void;
  /** The operations of an island's report (a step, a rails advance, an input applied at once), in the island's order, each with its stamp and its vessel id: one `islandOp` each (`HostOptions.recordOps`). */
  ops?(islandId: string, ops: readonly AppliedOp[]): void;
  /** A row of an island's journal as the host writes it: every call that changes the island, in order. */
  journal?(islandId: string, row: JournalRow): void;
  /**
   * THE ISLAND'S ANSWER TO AN INPUT THE HOST JOURNALED: told right after the island's call on the input of the 'input' row told
   * just before, and BEFORE anything that call made is told (its operations, its events). `receipt.appliedTick` after the island's
   * tick: queued for that tick (or refused, `accepted` false); else it was applied where the island stands, with every input that
   * was queued for that tick, in the canonical order, whether the given one was accepted or refused.
   */
  inputTaken?(islandId: string, input: IslandInput, receipt: InputReceipt): void;
}

/**
 * What a caller of the executor bounds (`UniverseHost.run`, `runAwaited`). AN ISLAND'S STEP IS BOUNDED BY ITS HOST BY COUNTS THE
 * ISLAND REPORTS, NEVER BY A CLOCK. An island that is not given what it needs to reach its due tick in the call is BEHIND (U18
 * 'overload': it dilates, its pilots are told, every other island holds its clock), and holds again when it reaches it. Being
 * stepped later changes nothing an island does at a tick: its journal holds its steps, and a replay makes the same island.
 */
export interface RunOptions {
  /** At most this many single steps of one island in one call. */
  maxSteps?: number;
  /** The deferred lane's slice, ticks (default: the rules' `time.deferredSlice`). */
  deferredTicks?: number;
  /**
   * The WORK an island is given for every tick of the caller's up-time, in units of cost (`workBetween`: a unit is a
   * microsecond of a step on the development core), kept in a bucket from call to call
   * (`HostedIsland.work`): it steps only while the bucket covers its next step, and a step is never cut. None: the
   * rules' `contact.islandWorkPerTick` on a host of a shared universe (`HostOptions.shared`), else not bounded.
   */
  workPerTick?: number;
  /** At most this many landings of one island in one call (`PASS_LANDINGS` when unstated). */
  maxLandings?: number;
  /** How far behind its due tick an island may stand for ground that is on its way before it is behind (U18), ticks (default `TERRAIN_GRACE_TICKS`; 0: at once, a universe that is about to be frozen). */
  terrainGraceTicks?: number;
}

/** An island stood for ground (`UniverseHost.takeTerrainWaits`). */
export interface TerrainWait {
  islandId: string;
  vesselIds: string[];
  ms: number;
  /** It fell behind for it (U18). */
  behind: boolean;
  /** The wait has ended: its ground is in, or the island is gone. False: it has just fallen behind and stands on. */
  over: boolean;
}

/** What ground has cost the islands of a host since it was made. */
export interface TerrainWaitCounts {
  /** Islands left standing by a pass of the executor, over all passes. */
  passes: number;
  /** Islands that stand now. */
  standing: number;
  /** Waits so far, those that last among them; how many of them put their island behind, their length together and the longest, ms. */
  waits: number;
  behind: number;
  ms: number;
  longestMs: number;
}

export interface HostOptions {
  /** The directory, through its port (./port.ts): the `Universe` itself. */
  universe: DirectoryPort;
  terrain: TerrainProvider;
  /** The terrain request policy every island of the host pins its discs with. Default: one of its own. */
  policy?: TerrainPolicy;
  /** What there is to stand on of a town in one of its revisions; absent: there are no towns. */
  settlements?: IslandDeps['settlements'];
  /** Journal the operations of steps too (`Island.recordOps`): a host that sends operations to replicas. Default false. */
  recordOps?: boolean;
  /**
   * The wire's canonical form of a pose correction (`canonicalPoseOp` of src/net, which src/universe may not
   * import): a host whose operations go to replicas hands it in, and applies to its own island what a receiver
   * will hold, to the bit. Default: the pose as it is (a host without a wire).
   */
  canonicalPose?: (op: PoseOp) => PoseOp;
  /**
   * The duties of the shared range on the islands' vessels: pad clearance, range safety, clearing and towing what stands by a pad.
   * Default true; an in-process practice universe has its own pads and none of them.
   */
  padDuties?: boolean;
  /**
   * THIS HOST FLIES ISLANDS OF A SHARED UNIVERSE (the server's shard cores; never a `LocalSession`, whose player's own
   * machine steps their island): what the rules bound for such a host is read. Today the work of an island
   * in a call of the executor (the rules' `contact.islandWorkPerTick`, where the caller states no
   * `RunOptions.workPerTick`). Default false.
   */
  shared?: boolean;
  /**
   * The vessel of a row the host holds nothing of (a craft that stands ready on its pad): asked for when an island must take the
   * row's vessel in. Its pose is set from the row. Absent, or null: nothing is stored, and no island takes it.
   */
  materialise?(rec: PortVessel): Vessel | null;
  /**
   * THE GROUND UNDER A PAD BOOKED FOR A LAUNCH, MADE READY BEFORE THE CRAFT IS BUILT ON IT (a directory that states
   * `UniverseDeps.warmsPads` tells its host each such pad, the effect `padWarm`): asked for the pad at every pass, before the
   * islands fly, until it answers true. The directory is then told, which seats the launch; the host builds its craft in the settle
   * that follows. The server warms a slice a call. Absent: the ground needs nothing.
   */
  warmPad?(pad: { siteId: string; padId: string; bodyId: string; latitude: number; longitude: number; altitude: number }): boolean;
  /**
   * Whose a craft is, when the vessel itself does not say (an in-process universe of one account: everything
   * it launches and sheds is that account's). Default: the craft's own `ownerId`.
   */
  ownerOf?: (vessel: Vessel, craftId: string) => string | null;
  /**
   * The cadence of the islands' checkpoints: what a restart needs of the host is written (./store.ts). Default
   * `DEFAULT_CHECKPOINT_CADENCE`. `null`: this host writes the journal and nothing else (an in-process practice universe whose
   * store is never read: `restoreHost` cannot restore it).
   */
  checkpoints?: CheckpointCadence | null;
}

/** One island as the host holds it. */
export interface HostedIsland {
  readonly id: string;
  /** The island (a restore that falls back on its journal's ticks makes it anew: `restoreFrom`). */
  island: Island;
  clockId: string;
  /** The journal of the island since it was made, in the order of the calls. */
  readonly journal: JournalRow[];
  /** Members whose trajectory changed otherwise than by coasting since the last report. */
  readonly replan: Set<string>;
  /** Single steps made since the last journal row (they are written as one run). */
  stepRun: number;
  /** Under the canonical cut: a step of the open run was not forced by the island's state (`UniverseHost.step`); the run is written before the next row, an input's too. Transient (a run is written before every checkpoint). */
  unforced?: boolean;
  /**
   * AN INPUT WAS GIVEN AT OR BEFORE THE ISLAND'S TICK SINCE ITS LAST STEP OR ADVANCE. Such an input applies, with itself, whatever
   * was still queued for that tick, and what THOSE did is held by the island for the report of its next advance. It is in no bytes:
   * an island decoded between the two never reports it. The host therefore writes NO CHECKPOINT of an island while this is set: the
   * journal's tail from the checkpoint before is replayed call by call, and the replayed island holds the report as this one does.
   * Transient: derived at a restore from the tail.
   */
  carries?: boolean;
  /** Sequence number of the next operation reported for the island (the wire's `islandOp.seq`). */
  opSeq: number;
  /** The executor found it short of its due tick: it is behind (U18) until it holds its clock again. */
  behind: boolean;
  /** The tick the host's control-tick work (the report, formation) last looked at. */
  upkeepTick: number;
  /** The executor left it waiting for the ground of a body (its own, or of an object of its clock) in its last pass. */
  terrainWait?: boolean;
  /** Its wait for ground: the caller's up-time when it began and when it was last looked at, ms, and whether it is counted behind for it; unset while it does not stand. Transient. */
  standing?: { since: number; seen: number; behind: boolean };
  /** It is behind because it is held for terrain (U18), and the refusal its pilots were told of, if any. */
  terrainHold?: boolean;
  terrainText?: string | null;
  /** The `seq` of its next journal row (from 0, no gaps: `JournalRow.seq`). */
  seq: number;
  /** Its place among the islands of this host, in the order they were opened or arrived (the order the host walks them in). */
  order: number;
  /** The tick of its last checkpoint and what its journal has grown by since, bytes (an estimate: `JOURNAL_ROW_OVERHEAD`). */
  checkpointTick: number;
  journalBytes: number;
  /** Ticks it was STEPPED since its last checkpoint (the checkpoint cadence counts these: what the replay of its tail costs; a restored island counts them off its tail). */
  stepped: number;
  /** Ticks it was STEPPED since the last batch (`CheckpointCadence.stateTicks`, `UniverseHost.batchDue`): 0 after every batch, and so in a restored host. */
  unwritten?: number;
  /**
   * A RESTORED island whose journal tail could not be replayed to its end because the ground of its body was refused: the rows
   * still to be applied. It stands, and nothing looks at it, until they are (`runPass`).
   */
  tail?: JournalRow[] | null;
  /** A restored island whose replay did not land a rails advance where its journal says and was brought to the journal's ticks instead (`UniverseHost.restoredInexact`). */
  inexact?: boolean;
  /** A restored island until its journal is replayed to its end: how far behind its durable tick formation last looked (`hostedDoc`); `upkeepTick` is set from it then. */
  lookLag?: number;
  /** A RESTORED island under the canonical cut until its journal is replayed to its end: the tick the island that wrote the batch stood at (`hostedDoc`'s `stands`), to which the replay brings it by the rule after its last row (`replayTail`). */
  stands?: number;
  /**
   * THE BUCKET OF THE WORK BOUND (`RunOptions.workPerTick`): the work this island has been given and not spent, the up-time tick it
   * was last given to, and the work of its last step. Written beside the island (`hostedDoc`): a restored host gives on from where
   * the batch left it. `late`: the last pass ended it short of its due tick for its bucket, and it was not put behind for that
   * (`runPass`: one pass short is LATE).
   */
  work?: { bucket: number; at: number; step: number; late?: boolean };
  /** The protections the island refused at its cap, and how many it protected then (`protectMembers`). Transient. */
  protectRefused?: { ids: Set<string>; protectedCount: number };
  /** The passes of the executor that ended this island at the bound of its landings (`PASS_LANDINGS`). Transient. */
  guarded?: number;
}

export const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Ids in that order, for what is asked at every control tick: most often they came in it. */
export function inIdOrder(ids: Iterable<string>): string[] {
  const out = [...ids];
  for (let i = 1; i < out.length; i++) if (byId(out[i - 1]!, out[i]!) > 0) return out.sort(byId);
  return out;
}
