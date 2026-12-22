/**
 * UniverseHost: the directory's decisions carried out on REAL ISLANDS (docs/ARCHITECTURE.md 6.1, 6.2, 7.2,
 * 7.3). The directory (`Universe`) never steps anything; it decides and hands out effects. This host holds
 * the islands of src/sim/island behind those effects, steps them as the scheduler allows, tells the
 * directory what they did, and keeps the journal.
 *
 *   an island record of the directory   one `Island` here, made at `islandOpen`, dropped at `islandClosed`
 *   a vessel the directory holds        by value in the FAR SET of the clock that paces it (`FarSet` of
 *                                       src/sim/island): on its conic at no cost, held on its body, or, as
 *                                       debris in the air, in the Reduced tier; a ship that meets the air
 *                                       there gets an island of its own (the unattended run of U13)
 *   admit                               the vessel enters the island as an Armed copy, by value: the object
 *                                       itself for an island of its own pacing clock, a clone at the island's
 *                                       tick (state from the directory's chain) for an island of another
 *   hand-over, split, merge, to rails   the vessel moves by value between islands and the far set
 *   every stamped input                 `applyInput`, in the order the directory decided it
 *
 * FORMATION (7.3) is the host's, about every island: a member that no longer hangs together with an attended
 * member (`Island.linkedTo`: past `islandPartFactor` times the join distance) and has nothing pending or
 * burning leaves: a coasting or resting one becomes passive, debris in the air goes to the Reduced tier, a
 * ship in the air stays (it is flown at full fidelity where it is). An object of the clock inside the join
 * distance of a member (`Island.reach`, the island's own measurement) is admitted (a passive vessel: U4) or
 * absorbed (a Reduced piece: 6.2). The rule and its cadence, the control tick, are those of the single-clock
 * host this replaces, so one pilot alone makes the same calls on the island as before.
 *
 * THE JOURNAL (7.2, 15.3; island-core hand-off 1.6) is the sequence of calls on an island: every input, every
 * run of steps, every rails advance WITH THE TICK IT LANDED ON, every add, remove, settle and margin
 * refresh. `replayJournal` applies it to the island of a checkpoint and reproduces the hash.
 *
 * Nothing here reads a clock or starts a timer: the caller says how much up-time it has (`run`), or steps an
 * island itself (`step`, `advanceTo`) and moves up-time through `clockDriver`.
 *
 * THE GROUND OF AN AWAY BODY (island-core hand-off 5.6). A body outside the launch sites' systems has heights
 * only while somebody holds it: an island holds the body it is about while a member is within reach of its
 * ground, a far set while an object it paces needs it, each under a slot of its own in the host's ONE terrain
 * policy. Neither moves while what it needs is not in: `step` and `advanceTo` then answer a HELD report (the
 * tick stands, no step is counted or journaled) and `terrainPending()` is the promise to await. The executor
 * never spins on it: `run` leaves such an island where it is and `runAwaited` awaits the loader between its
 * passes. An island whose wait outlasts a pass of the executor, or whose request the provider REFUSED for its
 * byte budget, is BEHIND (U18: held for terrain; its pilots are told why, in the provider's words); every
 * other island runs on. Every island and far set the host lets go of is disposed: its slots are released.
 */
import { NEUTRAL_CONTROLS, type ControlInputs } from '@/core/contracts/controls';
import type { UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { DEFAULT_CHECKPOINT_CADENCE, HOST_TABLES, type CheckpointCadence, type DirectoryTable, type InputAcceptance, type IslandFacts, type IslandPlan, type JournalRow, type RemovalReason, type StepBudget, type StoredUniverse, type StoredValue } from '@/core/contracts/universe';
import { hashLibrary } from '@/core/defs/hash';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import {
  POSE_CORRECTION_MAX_DISTANCE,
  POSE_CORRECTION_MAX_SPEED,
  BodyFrames,
  comStateOf,
  computeRailsEvent,
  railsEventOf,
  refusalText,
  createIsland,
  decodeIsland,
  FarSet,
  isDebris,
  orbitOf,
  railsStateAt,
  reachTime,
  ROTATION_WARP_LIMIT,
  setFromCom,
  TerrainPolicy,
  type AddOptions,
  type AdvanceReport,
  type AppliedOp,
  type FarObject,
  type InputReceipt,
  type Island,
  type IslandDeps,
  type IslandInput,
  type IslandMember,
  type IslandOp,
} from '@/sim/island';

/** The island's `pose` operation. */
export type PoseOp = Extract<IslandOp, { op: 'pose' }>;
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit';
import { anyPending, cloneVessel, decodeVessel, encodeVessel, isControllable, libraryResolver, structureOf, type DefResolver, type Vessel } from '@/sim/vessel';
import { anyEngineBurning } from '@/sim/vessel/modules/engine';
import type { NewVessel } from './core';
import type { RestoredIsland } from './hostGone';
import type { VesselReport } from './islands';
import type { BornVessel, Piece } from './lineage';
import { clearOfPad, threatensPad } from './pads';
import { bandOf } from './screening';
import { DIRECTORY_ACCOUNT, TPS, type Craft, type Effect, type VesselRec } from './records';
import { ruleOff } from './ruleSwitch';
import { dilationOf } from './scheduler';
import type { DirectoryPort, PortVessel } from './port';

/** An input of a pilot's seat without its stamp (the host stamps it): controls, the velocity reference, a command. */
export type SeatInput = { [K in 'controls' | 'reference' | 'command']: Omit<Extract<IslandInput, { kind: K }>, 'tick' | 'accountId' | 'seq'> }['controls' | 'reference' | 'command'];

/**
 * WHAT BECAME OF AN INPUT THE DIRECTORY ACCEPTED (`UniverseHost.input`, `HostListener.inputApplied`; request
 * universe-directory-17). The applied tick alone does not say it: an input that finds its island BEFORE its
 * stamp and one that finds it AT its stamp are both "applied at the stamp", and by island-core's invariant 9
 * they do not leave the same island (a coasting island makes one step for the first and none for the second).
 */
export type InputFate =
  /** The island stood before the stamp: the input waits in the island's queue and is applied AT its stamp, by a step the island makes there. */
  | 'queued'
  /** The island stood at the stamp or past it: applied within the call, at the island's tick, and no step is made for it. */
  | 'atOnce'
  /** The island did not take it (a vessel it does not hold, a pilot who is not at its helm): it is never applied. */
  | 'refused'
  /** It was 'queued', and its vessel left the island, or the island was closed, before the island applied it: it is never applied. The tick told with it is the tick the vessel left at. */
  | 'dropped';

/** An input the host told 'queued' and the island has not applied yet (`UniverseHost.queuedInputs`). */
interface QueuedInput {
  accountId: string;
  seq: number;
  vesselId: string;
  stampTick: number;
  /** The tick the island applies it at (its stamp). */
  tick: number;
}

/** What became of a vessel that is gone for good. */
export interface HostFate {
  vesselId: string;
  name: string;
  /** The vessel as it was when it went (no longer anybody's). */
  vessel: Vessel | null;
  bodyId: string;
  /** Instant of the fate, s. */
  ut: number;
  /** What ended it: the simulation's own outcome, or the directory's reason (15.5). */
  reason: 'burnedUp' | 'impact' | 'destroyed' | RemovalReason;
  /** Sub-point when it went, planetocentric, rad. */
  latitude: number;
  longitude: number;
  /** Where it was when it went: a member of an island (the island's own events tell of it), or outside every island. */
  from: 'island' | 'outside';
}

/** What a host tells whoever presents it (a `LocalSession`) or sends it on (a gateway). Every member is optional. */
export interface HostListener {
  /** Events of an island's advance or of the objects of a clock outside its islands, about `bodyId`. */
  events?(source: { islandId: string | null; clockId: string; bodyId: string; tick: number }, events: readonly SimEvent[]): void;
  /** What one advance of an island did (after the host has told the directory about it). */
  advanced?(islandId: string, report: AdvanceReport, landedOnRails: boolean): void;
  /** A vessel came into being inside an island. */
  born?(islandId: string, vesselId: string, fromVesselId: string): void;
  /** A vessel is gone for good. */
  gone?(fate: HostFate): void;
  /** An island was made, or dropped. */
  islandOpened?(islandId: string, clockId: string, reason: string): void;
  islandClosed?(islandId: string): void;
  /**
   * WHAT BECAME OF A PILOT'S INPUT, AND AT WHICH TICK (the acknowledgement of 6.2; request universe-directory-17):
   * told once when the input is given (`fate` 'queued', 'atOnce' or 'refused', `appliedTick` the tick it is or
   * will be applied at), and ONCE MORE, with `fate` 'dropped' and the tick its vessel left the island at, for an
   * input that was told 'queued' and is never applied.
   */
  inputApplied?(accountId: string, islandId: string, seq: number, stampTick: number, appliedTick: number, fate: InputFate): void;
  /** Everything else the directory decided (seats, clocks, notices, offers, the queue), in order. */
  effect?(effect: Effect): void;
  /** The operations of an island's report (a step, a rails advance, an input applied at once), in the island's order, each with its stamp and its vessel id: one `islandOp` each (`HostOptions.recordOps`). */
  ops?(islandId: string, ops: readonly AppliedOp[]): void;
  /** A row of an island's journal as the host writes it: every call that changes the island, in order. */
  journal?(islandId: string, row: JournalRow): void;
  /**
   * THE ISLAND'S ANSWER TO AN INPUT THE HOST JOURNALED (request universe-directory-43: a stream carries what the island
   * TOOK, as it took it): told right after the island's call on the input of the 'input' row told just before, and BEFORE
   * anything that call made is told (its operations, its events). `receipt.appliedTick` after the island's tick: queued
   * for that tick (or refused, `accepted` false); else the call was made where the island stands, and it applied, with
   * the input or before it, every input that was queued for that tick (`Island.applyInput`: due inputs are applied
   * together with the given one, in the canonical order) - whether the given one was accepted or refused.
   */
  inputTaken?(islandId: string, input: IslandInput, receipt: InputReceipt): void;
}

/**
 * What a caller of the executor bounds (`UniverseHost.run`, `runAwaited`). AN ISLAND'S STEP IS BOUNDED BY ITS HOST BY
 * COUNTS THE ISLAND REPORTS, NEVER BY A CLOCK (request universe-directory-36; review 1's finding 5: a pile of
 * wreckage costs what its pairs cost, and what the weld rule may not take, launched craft in one pile, is bounded by
 * nothing). An island that is not given what it needs to reach its due tick in the call is BEHIND by the rule that
 * exists (U18 'overload': it dilates, its pilots are told, every other island holds its clock), and holds again when
 * it reaches it. Being stepped later changes nothing an island does at a tick: its journal holds its steps, and a
 * replay makes the same island; what the bound decides (which pass it falls behind in) is a function of the
 * island's counts and the caller's up-time, the same in a second flight.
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
   * Switch `host.work`.
   */
  workPerTick?: number;
  /** At most this many landings of one island in one call (`PASS_LANDINGS` when unstated). Switch `host.pass.guard`. */
  maxLandings?: number;
}

/**
 * THE MOST LANDINGS OF ONE ISLAND IN ONE PASS OF THE EXECUTOR (`UniverseHost.run`; F18). A landing is one turn of the
 * executor's loop on an island: a step, a rails advance, the landing of a jump, a look (`upkeep`). Every turn moves the
 * island or looks at a tick it has not looked at, so a pass of n ticks makes at most about 2n of them, and the rules'
 * largest pass makes some 9,000 (a deferred slice of 60 s, a step a tick and a look a control tick); but nothing
 * bounds n. F17's case of request universe-directory-40 asked a two-member island for 1.1e11 ticks in one call (an
 * absolute tick taken for up-time): about 2.8e10 landings at the canonical cut's control ticks, 9.4e7 at formation's
 * horizon, and the pass never ended. AT THE BOUND THE PASS ENDS WHERE THE ISLAND STANDS: it is short of its due tick,
 * so behind by U18 like any island its host cannot bring to its tick (its pilots told, its clock dilated), and it goes
 * on in the next pass; the host counts it and says so (`HostedIsland.guarded`, `UniverseHost.guardedPasses`,
 * `guardedLast`). A host loop never spins.
 */
export const PASS_LANDINGS = 65_536;

/**
 * The island codec version an island's bytes were written in: the header of src/sim/island/codec.ts (`FSPI`, then the
 * version as a little-endian u16; `decodeIsland` refuses what it does not read, so this is read only of bytes it
 * reads). What a restore holds against the directory depends on it (`UniverseHost.sayCommitted`).
 */
const islandBytesVersion = (bytes: Uint8Array): number => (bytes.length < 6 ? 0 : bytes[4]! | (bytes[5]! << 8));

/** A row and a vessel of the same craft (the same craft ids, in any order). */
const sameCrafts = (a: readonly { craftId: string }[], b: readonly { craftId: string }[]): boolean => a.length === b.length && a.every((c) => b.some((d) => d.craftId === c.craftId));

/** The operations of an island a touch makes (`UniverseHost.firstTouch`): what names a copy among them commits it. */
const TOUCH_OPS: ReadonlySet<string> = new Set(['split', 'destroy', 'merge', 'capture', 'release', 'outcome']);

/** The rules' fields an island's work is weighed by (`workOf`): the six weights, and the solver's two of F17's count. */
export type WorkWeights = Pick<UniverseRules['contact'], 'subSteps' | 'solverIterations' | 'workPerStep' | 'workPerFreeStep' | 'workPerProbeSubstep' | 'workPerPairSubstep' | 'workPerContactPair' | 'workPerPairPass'>;

/**
 * The counts an island's work is weighed from, as its counters stand (cumulative, whole numbers): its steps, its vessel
 * steps on the free, the probe and the pair-sub-stepped paths, its pairs of members in the contact regime, and the pair
 * pass's measures of part pieces (`pieceMeasures`, request contact-docking-18's count). The host weighs the DIFFERENCE of
 * two of them (`workBetween`): whole numbers, exact, whatever the island counted before - an island decoded from bytes
 * begins at nought, and a step costs the same units on a host that restored it as on the one that never stopped.
 */
export type WorkCounts = readonly [steps: number, freeSteps: number, probeSubsteps: number, pairSubsteps: number, contactPairs: number, pieceMeasures: number, heldSteps: number];

export const workCounts = (island: Island): WorkCounts => {
  const c = island.counters;
  return [c.steps, c.freeSteps, c.probeSubsteps, c.pairSubsteps, c.contactPairs, c.pieceMeasures, c.heldSteps];
};

/**
 * THE WORK OF AN ISLAND BETWEEN TWO OF ITS COUNTS, IN UNITS OF COST (request universe-directory-49 C; the lead's answers to
 * requests lead-22 and universe-directory-44: A UNIT OF WORK STANDS FOR A STATED COST - ONE MICROSECOND OF A STEP ON THE
 * DEVELOPMENT CORE): every count weighed by the rules' weight of that count - a step `workPerStep`, a vessel step on the
 * free path `workPerFreeStep`, a probe sub-step `workPerProbeSubstep`, a vessel step on the pair-sub-stepped path
 * `workPerPairSubstep`, a pair of members in the contact regime `workPerContactPair`, and one measure of two part pieces by
 * the pair pass `workPerPairPass` (the pile's own term: contact-docking-18's `pieceMeasures`, the queries a pile's step
 * spends its time in; 3.968 units in the defaults of 2026-12-15). The counts stay counts (the same on
 * every machine and in every replay); only the weights and the allowance (`contact.islandWorkPerTick`) are stated in cost.
 * A HELD CRAFT IS COUNTED (the lead's second answer in request lead-26, 2: a craft asleep or in its clamps costs some
 * microseconds a step that no count named - a base of sixty sleeping landers is a third of the allowance): the island's
 * `heldSteps` (contact-docking's fb907dd0: a member the step visits and does not integrate) are weighed BY `workPerFreeStep`
 * UNTIL THE NEXT PROTOCOL STEP GIVES THEM A WEIGHT OF THEIR OWN. The pile's one term is `pieceMeasures` by `workPerPairPass`
 * (the defaults of 2026-12-15, the medians of three quiet fits: the contract's comment). Switch `host.work.held` (off: a held
 * step weighs nothing).
 * Switches: `host.work.cost` (off: F17's count, as the bound stood until protocol 11's universe half - a vessel step one, a
 * pair in the contact regime `subSteps` x `solverIterations` - against the same allowance); `host.work.pairs` (off: the
 * steps and the vessel steps alone, every vessel step weighed as a free one, no term of a pair).
 */
export const workBetween = (from: WorkCounts, to: WorkCounts, w: WorkWeights): number => {
  const [steps, free, probe, pairSub, pairs, measures] = [to[0] - from[0], to[1] - from[1], to[2] - from[2], to[3] - from[3], to[4] - from[4], to[5] - from[5]];
  const held = ruleOff('host.work.held') ? 0 : to[6] - from[6];
  if (ruleOff('host.work.cost')) return free + probe + pairSub + (ruleOff('host.work.pairs') ? 0 : pairs * w.subSteps * w.solverIterations);
  if (ruleOff('host.work.pairs')) return steps * w.workPerStep + (free + held + probe + pairSub) * w.workPerFreeStep;
  return steps * w.workPerStep + (free + held) * w.workPerFreeStep + probe * w.workPerProbeSubstep + pairSub * w.workPerPairSubstep + pairs * w.workPerContactPair + measures * w.workPerPairPass;
};

const NO_WORK: WorkCounts = [0, 0, 0, 0, 0, 0, 0];

/** The island codec version that brought the word 'committed' of a reservation (request universe-directory-37): a checkpoint of an earlier one holds a committed copy as 'none' (`sayCommitted`). */
const COMMITTED_SINCE_VERSION = 4;

/** The work an island has done since it was made (or decoded), in units of cost (`workBetween`): read as differences. */
export const workOf = (island: Island, w: WorkWeights): number => workBetween(NO_WORK, workCounts(island), w);

/**
 * What the host takes an island's first step to cost before it has stepped on its host (`HostedIsland.work.step`): the
 * step and a vessel step of each member on the free path, in units of cost (`workBetween`; F17's count: a vessel step
 * each member).
 */
const firstStepWork = (members: number, w: WorkWeights): number => workBetween(NO_WORK, [1, members, 0, 0, 0, 0, 0], w);

export interface HostOptions {
  /** The directory, through its port (./port.ts): in process the `Universe` itself, in a worker a mirror of it. */
  universe: DirectoryPort;
  terrain: TerrainProvider;
  /** The terrain request policy every island of the host pins its discs with. Default: one of its own. */
  policy?: TerrainPolicy;
  /** Journal the operations of steps too (`Island.recordOps`): a host that sends operations to replicas. Default false. */
  recordOps?: boolean;
  /**
   * The wire's canonical form of a pose correction (`canonicalPoseOp` of src/net, which src/universe may not
   * import): a host whose operations go to replicas hands it in, and applies to its own island what a receiver
   * will hold, to the bit. Default: the pose as it is (a host without a wire).
   */
  canonicalPose?: (op: PoseOp) => PoseOp;
  /**
   * The shared-range duties of 9.4 on the islands' vessels: pad clearance, range safety, recovery of what rests
   * inside a keep-out radius. Default true; an in-process practice universe has its own pads and none of them.
   */
  padDuties?: boolean;
  /**
   * THIS HOST FLIES ISLANDS OF A SHARED UNIVERSE (the server's shard cores; never a `LocalSession`, whose player's
   * own machine steps her own island): what the rules bound for such a host is read. Today the work of an island
   * in a call of the executor (the rules' `contact.islandWorkPerTick`, where the caller states no
   * `RunOptions.workPerTick`; request universe-directory-36). Default false. Switch `host.work.rules`.
   */
  shared?: boolean;
  /**
   * The vessel of a row the host holds nothing of (the stored blob of ARCHITECTURE 15.2 `dyn`, decoded): asked
   * for when an island must take the row's vessel in. Its pose is set from the row. Absent, or null: nothing
   * is stored, and no island takes it.
   */
  materialise?(rec: PortVessel): Vessel | null;
  /**
   * THE GROUND UNDER A PAD BOOKED FOR A LAUNCH, MADE READY BEFORE THE CRAFT IS BUILT ON IT (request universe-directory-45,
   * way (a); a directory that states `UniverseDeps.warmsPads` tells its host each such pad, the effect `padWarm`): asked
   * for the pad at every pass, before the islands fly, until it answers true - the collision surface under the pad is
   * warm - and the directory is then told (`DirectoryPort.padWarm`), which seats the launch; the host builds its craft
   * in the settle that follows (`materialise`). The server's shard warms a slice a call (as 6c12b057's wait did) and
   * answers true when the last is in. Absent: the ground needs nothing - true at the first pass.
   */
  warmPad?(pad: { siteId: string; padId: string; bodyId: string; latitude: number; longitude: number; altitude: number }): boolean;
  /**
   * Whose a craft is, when the vessel itself does not say (an in-process universe of one account: everything
   * it launches and sheds is that account's). Default: the craft's own `ownerId`.
   */
  ownerOf?: (vessel: Vessel, craftId: string) => string | null;
  /**
   * WHAT A RESTART NEEDS OF THE HOST IS WRITTEN (15.1, 15.3; the module comment, PERSISTENCE): the cadence of an
   * island's checkpoints. Default `DEFAULT_CHECKPOINT_CADENCE`. `null`: this host writes the journal and nothing
   * else (an in-process practice universe whose store is never read: `restoreHost` cannot restore it).
   */
  checkpoints?: CheckpointCadence | null;
}

/**
 * WHICH PART OF A STORE A HOST IS RESTORED FROM (`restoreHost`'s third argument; 15.4, a host that is gone while
 * its directory lives: ./hostGone.ts). Without one a host takes the whole store (a restart of the process: the
 * directory was restored from the same store). With one it takes THE ISLANDS IT IS TOLD, those `Universe.
 * hostGone` named, each as the store's last batch left it, over the directory that lived on: its first look
 * tells the directory where they stand (`holder.restored`), and the directory follows them back and releases them.
 */
export interface HostSelection {
  /** The islands this host takes. One the store holds nothing of (its dead host opened it after its last batch) is told to the directory as an island with no member: its rows are rolled back. */
  islands: readonly string[];
  /**
   * Whether this host also takes what the store holds OUTSIDE every island: the vessels a host keeps by value on
   * rails, in the Reduced tier, waiting for a run or on their way into an island, with the seats that wait with
   * them. Default true: the host that died held them (one isolate of islands under a directory). A host that is
   * restored beside another that lives states false: that one holds them.
   */
  outside?: boolean;
}

/** An island on its way between two hosts (workers, shards of one build), by value at a tick boundary (7.3). */
export interface MigratingIsland {
  islandId: string;
  clockId: string;
  tick: number;
  /** The island in the island codec. */
  bytes: Uint8Array;
  /** The count of the island's operations (the wire's `islandOp.seq` goes on from it). */
  opSeq: number;
  /** What the sending host kept beside the island: the tick its control-tick work last looked at, the members whose trajectory changed since the last report, which members are copies of a vessel another clock paces, and the order its members came into being in. */
  upkeepTick: number;
  replan: string[];
  clones: string[];
  orders: [vesselId: string, order: number][];
  /** The `seq` of the island's next journal row (`(islandId, seq)` names a row once, whichever host writes it). */
  seq: number;
  /** The pilots' inputs the sending host told 'queued' that the island still holds in its queue (`UniverseHost.dropQueued`); absent when there are none. */
  queued?: { accountId: string; seq: number; vesselId: string; stampTick: number; tick: number }[];
  /**
   * The number of the last input of every account the island knows (a pilot aboard one of its vessels, an account
   * with an input in its queue), as the sending host issued it: the receiving host numbers that account's next
   * input after it. The island's queue, its order of the inputs of one tick and its hash stand on those numbers,
   * and `(account, number)` names an input once across a migration (an acknowledgement, a `dropped`). Absent
   * when no such account has given an input.
   */
  inputSeqs?: [accountId: string, seq: number][];
  /**
   * THE KIND OF HOST THAT LET IT GO (F21): a host of a shared universe lands its islands on the canonical cut, one
   * that is not lands them anywhere (`HostOptions.shared`). An island handed from the one to the other rests and
   * lands on another grid - the rouse of an input, and every landing after it, elsewhere (two-hosts.test.ts under
   * `HOST_RIG_SHARED=1`, its second host made not shared: Bob's input applied at ..079 there and at ..072 on one
   * host). `immigrate` refuses it before anything changes. Switch `migrate.cut`.
   */
  cut: boolean;
  /**
   * WHAT THE SENDING HOST DECIDED OF THE ISLAND AND NO RULE IMPLIES (F21; what `hosted/<island>` holds for a restored
   * host, F20's `restore.work`): whether it is behind (U18), waiting for or held for the ground of a body (with the
   * refusal its pilots were told), catching up after an outage, and the bucket of its work bound (`HostedIsland.work`;
   * `at` is an up-time tick, which every host of a shard reads from one clock). Without them the receiving host gave
   * the island a bucket of its own - an island that waited for its bucket stepped at once, and did not fall behind
   * where the host that kept it did - and took a dilated island for one on its clock (one that caught up never held
   * its clock again: `holdsAgain` is said by a host that knows it is behind). Absent: a host before F21.
   * Switch `migrate.kept`.
   */
  kept?: { behind: boolean; terrainWait: boolean; terrainHold: boolean; terrainText: string | null; catchUp: boolean; work: { bucket: number; at: number; step: number; late?: boolean } | null };
}

/** The seats of a vessel the directory holds with its pilots aboard (`UniverseHost.carried`). */
interface Carried {
  pilot: string | null;
  attended: boolean;
  seats: CarriedSeat[];
}

/** A vessel entered for a seat, or on its way between two islands at one tick, that no island has taken in yet. */
interface Arriving {
  vessel: Vessel;
  bodyId: string;
  tick: number;
  member?: AddOptions;
  seats?: CarriedSeat[];
}

/** What the store holds of a vessel the host keeps outside every island (the `far` document and its `dyn`): compared at every batch, member by member, with the object as it stands. */
interface FarWritten {
  /** The object itself, or the entry of `arriving`: another one under the same id is another stay. */
  object: FarObject | Arriving;
  clockId: string;
  bodyId: string;
  kind: FarKind;
  /** The tick the stored vessel's state is of, and the tick a Reduced piece has been stepped to since. */
  tick: number;
  steppedTick: number;
  revision: number;
  orbit: Orbit | null;
  event: FarObject['railsEvent'];
}

type FarKind = 'rails' | 'reduced' | 'waiting' | 'arriving';

/** An estimate of what one journal row costs a store beside its input and its bytes (ids, epoch, kind, tick, seq): a bound of bookkeeping for the cadence by journal bytes, not a rule. */
const JOURNAL_ROW_OVERHEAD = 64;

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * THE EXTENT OF A VESSEL ABOUT ITS CENTRE OF MASS: THE ONE MEASURE OF THE DIRECTORY (review 2, N4; the island
 * fuzzer's seed 446). A row holds the state of the vessel's CENTRE OF MASS (the point that is on the conic), so
 * its radius is the radius of a sphere about THAT point: the largest distance from the centre of mass of any
 * point of any part's bound (`PartDef.bounds`: a cylinder about the part's own axis, the bound the island's
 * structure makes its `boundingRadius` about the vessel's ORIGIN from). Every part lies inside it whatever the
 * attitude, so two vessels whose hulls overlap overlap by it; and nothing is added to it: it is the smallest
 * sphere about the centre of mass that holds those bounds (a capsule 5.0 m, a ferry 14.7 m, a whole stack 74 m).
 *
 * Every measure the directory makes on rows reads it (`VesselRec.radius`): the U5 pair and the place the range
 * moves a vessel to, the reach of the screening (U8, U10), `mayLeave` (U11), the join distance and the armed
 * margin of a copy; and the fuzzer's lane on real islands measures two vessels by this function and no other.
 * The island's own tests of its members (`Island.reach`, its Armed tier) stay the island's: spheres of
 * `Structure.boundingRadius` about the origins. The two differ by less than the two vessels' lengths, the host
 * hands the island's own measurement to the directory where the island decided by it (`admit`, `reserve`), and
 * neither is a bound of the other.
 *
 * (Before: the row held the island's radius about the origin, a sphere about the wrong point, and a ship that
 * became solid inside a long vehicle was "apart" (seed 446); then that radius PLUS the distance of the centre of
 * mass from the origin, the sphere about the centre of mass that contains the island's sphere: sound and about
 * 2.2 times too large (a ferry 32.9 m, a whole stack 164.7 m), so that two ferries at rest 60 m apart were refused a warp
 * for a "contact predicted": proximity alone blocked, against U11. The switch `row.radius` gives that sum.)
 */
export function rowRadius(vessel: Vessel): number {
  const st = structureOf(vessel);
  const com = vessel.mp.com;
  if (ruleOff('row.radius')) return st.boundingRadius + v3.len(com);
  // (Asked at every report of every member, 30 times a second: the value is a function of the structure, which is
  // a new object whenever the parts change, and of the centre of mass, which moves only while propellant flows. A
  // coasting vessel is answered from what was computed for it last: the same number, not a recomputed one.)
  const known = extents.get(st);
  if (known !== undefined && known.x === com.x && known.y === com.y && known.z === com.z) return known.radius;
  let radius = 0;
  for (const p of vessel.parts) {
    // (The centre of mass in the part's own frame; the farthest point of a cylinder about the frame's Y axis is on the rim of one of its two ends, on the side away from the point.)
    const b = p.def.bounds;
    const at = quat.rotateInv(p.rot, v3.sub(com, p.pos));
    radius = Math.max(radius, Math.hypot(Math.hypot(at.x, at.z) + b.radius, Math.max(Math.abs(at.y - b.yMin), Math.abs(at.y - b.yMax))));
  }
  if (known !== undefined) {
    known.x = com.x;
    known.y = com.y;
    known.z = com.z;
    known.radius = radius;
  } else extents.set(st, { x: com.x, y: com.y, z: com.z, radius });
  return radius;
}

/** The extent last computed for a structure, with the centre of mass it was computed about (`rowRadius`). */
const extents = new WeakMap<object, { x: number; y: number; z: number; radius: number }>();

/** A conic as the five values that make it (`makeOrbit`): what a journal row and a `far` document hold of one. */
function orbitDoc(o: Orbit): StoredValue {
  return [o.bodyId, o.mu, o.r0.x, o.r0.y, o.r0.z, o.v0.x, o.v0.y, o.v0.z, o.t0];
}

function orbitOfDoc(doc: StoredValue): Orbit {
  const d = doc as [string, number, number, number, number, number, number, number, number];
  return makeOrbit(d[0], d[1], { x: d[2], y: d[3], z: d[4] }, { x: d[5], y: d[6], z: d[7] }, d[8]);
}

const eventDoc = (e: FarObject['railsEvent']): StoredValue => (e ? [e.ut, e.kind, e.nextBodyId] : null);

function eventOfDoc(doc: StoredValue): FarObject['railsEvent'] {
  if (doc === null) return null;
  const d = doc as [number, NonNullable<FarObject['railsEvent']>['kind'], string | null];
  return { ut: d[0], kind: d[1], nextBodyId: d[2] };
}

/** The `AddOptions` of a call as a document (the conic as `orbitDoc`), and back: a replay adds with what the call was given. */
function addDoc(vesselId: string, options: AddOptions): StoredValue {
  const { conic, ...rest } = options;
  return { vesselId, options: { ...rest } as StoredValue, conic: conic ? { orbit: orbitDoc(conic.orbit), event: eventDoc(conic.event) } : null };
}

function addOptionsOf(doc: StoredValue): AddOptions {
  const d = doc as unknown as { options: AddOptions; conic: { orbit: StoredValue; event: StoredValue } | null };
  return d.conic ? { ...d.options, conic: { orbit: orbitOfDoc(d.conic.orbit), event: eventOfDoc(d.conic.event) } } : { ...d.options };
}

const seatDoc = (s: CarriedSeat): StoredValue => ({ accountId: s.accountId, helm: s.helm, controls: { ...s.controls, translate: { ...s.controls.translate } }, sasHold: s.sasHold ? { ...s.sasHold } : null, reference: s.reference, ...(s.craftId !== undefined ? { craftId: s.craftId } : {}) });

function seatOfDoc(doc: StoredValue): CarriedSeat {
  const s = doc as unknown as CarriedSeat;
  return { accountId: s.accountId, helm: s.helm, controls: { ...s.controls, translate: { ...s.controls.translate } }, sasHold: s.sasHold ? { ...s.sasHold } : null, reference: s.reference, ...(typeof s.craftId === 'string' ? { craftId: s.craftId } : {}) };
}

/** The document `hosted/<islandId>` (`UniverseHost.hostedDoc`). */
type HostedBase = [clockId: string, opSeq: number, lookLag: number, behind: boolean, terrainWait: boolean, terrainHold: boolean, terrainText: string | null, replan: string[], clones: string[], order: number];
/**
 * `stands`: under the canonical cut, the tick the island stood at when the batch was written; `work`: the bucket of the
 * work bound as it stood then (`HostedIsland.work`: the bucket, the work of the last step, and how many up-time ticks
 * before the batch it was last given to). Both since F20 (`hostedDoc`).
 */
type HostedDoc = HostedBase | [...HostedBase, queued: QueuedDoc[]] | [...HostedBase, queued: QueuedDoc[], stands: number] | [...HostedBase, queued: QueuedDoc[], stands: number, work: [bucket: number, step: number, lag: number] | [bucket: number, step: number, lag: number, late: 1]];

/** An input the host answered 'queued' as `hosted/<islandId>` holds it (`QueuedInput`): present only while the island holds one. */
type QueuedDoc = [accountId: string, seq: number, vesselId: string, stampTick: number, tick: number];

/** The clear orbits about a body by cell at a tick (`UniverseHost.shellGrid`). */
interface ShellGrid {
  /** Edge of a cell, m. */
  size: number;
  /** The count of the body's clear orbits when it was made, and the count of rows that had ever entered a shell then (`UniverseCore.shellSeq`). */
  count: number;
  entered: number;
  cells: Map<number, string[]>;
  /** Rows whose head is after the grid's tick. */
  ahead: string[];
}

/**
 * THE ISLANDS OF ONE CLOCK ABOUT ONE BODY BY CELL (ARCHITECTURE 7.3: "a coarse spatial hash of attended vessels
 * per clock"): every member where it stood when the grid was made. It is made again when an island of it
 * stands at a later tick than any did then, or the set of islands changed: once a control tick, whatever the
 * number of islands. A cell is as wide as two islands can close on each other, at twice the fastest member's
 * speed, in the time the merge rule looks ahead and in the neighbour refresh: an island whose members are all
 * outside the 27 cells about a member cannot be inside the join distance of it within that time.
 */
interface IslandGrid {
  version: number;
  /** The latest tick an island of it stood at when it was made, and how far apart in time the islands stood, s (with a control tick for those that step on before they ask). */
  maxTick: number;
  spread: number;
  /** Islands in it. */
  count: number;
  /** Edge of a cell, m; the fastest member's speed, m/s; the largest bounding radius, m. */
  size: number;
  vmax: number;
  rmax: number;
  cells: Map<number, string[]>;
}

/** Grids kept at once (a cache, not a rule: the islands of a handful of clocks about a handful of bodies refresh in one interval). */
const SHELL_GRIDS_KEPT = 16;
/** The cell index of a coordinate, clamped so that three of them make one exact number (far cells fold together: more candidates, never fewer). */
const cellOf = (x: number, size: number): number => Math.max(-32767, Math.min(32767, Math.floor(x / size)));
const cellKey = (ix: number, iy: number, iz: number): number => ((Math.max(-32767, Math.min(32767, ix)) + 32768) * 65536 + (Math.max(-32767, Math.min(32767, iy)) + 32768)) * 65536 + (Math.max(-32767, Math.min(32767, iz)) + 32768);

/** The seat of a pilot aboard a vessel that moves between islands by value. */
interface CarriedSeat {
  accountId: string;
  /** It flies the vessel (the helm): its controls are the latched ones. */
  helm: boolean;
  controls: ControlInputs;
  sasHold: Vec3 | null;
  reference: 'surface' | 'orbit';
  /** The craft of the vessel she sits in, when it is not the craft of the vessel's helm (request universe-directory-34: every pilot sits in her own craft); absent: the helm's craft. */
  craftId?: string;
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
   * AN INPUT WAS GIVEN AT OR BEFORE THE ISLAND'S TICK SINCE ITS LAST STEP OR ADVANCE (island-core's hand-off 1.6,
   * item 2). Such an input applies, with itself, whatever was still queued for that tick, and what THOSE did
   * (a command's outcome, events, operations, a vessel born, one gone) is held by the island for the report of its
   * next advance. It is in no bytes: an island decoded between the two never reports it. The host therefore writes
   * NO CHECKPOINT of an island while this is set (`writeAhead`, `checkpointAll`): the journal's tail from the
   * checkpoint before is replayed call by call, and the replayed island holds the report as this one does.
   * Transient: derived at a restore from the tail (an `input` row after the last `step` or `advance`).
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
  /** A RESTORED island whose journal tail could not be replayed to its end because the ground of its body was refused (15.4): the rows still to be applied. It stands, and nothing looks at it, until they are (`UniverseHost.run`). */
  tail?: JournalRow[] | null;
  /** A restored island whose replay did not land a rails advance where its journal says and was brought to the journal's ticks instead (`UniverseHost.restoredInexact`). */
  inexact?: boolean;
  /** A restored island until its journal is replayed to its end: how far behind its durable tick formation last looked (`hostedDoc`); `upkeepTick` is set from it then. */
  lookLag?: number;
  /** A RESTORED island under the canonical cut until its journal is replayed to its end: the tick the island that wrote the batch stood at (`hostedDoc`'s `stands`), to which the replay brings it by the rule after its last row (`replayTail`). */
  stands?: number;
  /**
   * AN ISLAND WITH NO PILOT ABOARD THAT WAS RELEASED FROM THE HOLD OF A HOST THAT WAS GONE (15.4; ./hostGone.ts,
   * sentence (b) of the rule): it is short of its clock by the outage, and IT CATCHES UP BY ITSELF. It is not put
   * onto a clock of its own (nobody is aboard to be offered the way back), and the executor brings it on, after
   * every island that flies, by the deferred lane's slice a pass (`UniverseHost.run`), until it stands at its
   * due tick. Transient: a host restored once more finds it short as any island.
   */
  catchUp?: boolean;
  /**
   * THE BUCKET OF THE WORK BOUND (`RunOptions.workPerTick`, the lead's decision of 2026-12-08): the work this island
   * has been given and not spent, the up-time tick it was last given to, and the work of its last step (its counters'
   * differences: what its next step is taken to cost). Written beside the island (`hostedDoc`, since F20): a restored
   * host gives on from where the batch left it, as the host that never stopped does. `late`: the last pass ended it
   * short of its due tick for its bucket, and it was not put behind for that (F25: one pass short is LATE, `run`);
   * written with the bucket.
   */
  work?: { bucket: number; at: number; step: number; late?: boolean };
  /** The protections the island refused at its cap, and how many it protected then (`protectMembers`). Transient. */
  protectRefused?: { ids: Set<string>; protectedCount: number };
  /** The passes of the executor that ended this island at the bound of its landings (`PASS_LANDINGS`). Transient. */
  guarded?: number;
}

export class UniverseHost {
  /**
   * The directory, THROUGH ITS PORT (./port.ts: the seam between the islands and the one directory) AND AS A
   * HOLDER HAS IT: what the host says of an island it holds goes through `u.holder`, with the island's epoch (the
   * directory's own-side forms of those calls are not on the port). In process this IS the `Universe`; nothing in
   * this file reaches a member of it that the port does not name (tests/universe/port.test.ts).
   */
  readonly u: DirectoryPort;
  readonly frames: BodyFrames;
  readonly policy: TerrainPolicy;
  readonly terrain: TerrainProvider;
  readonly islands = new Map<string, HostedIsland>();
  listener: HostListener = {};
  /** Further listeners beside `listener` (the assembler of the wire's messages, ./messages.ts), told after it, in order. */
  readonly taps: HostListener[] = [];
  /** The in-process owner of up-time moves it here: called when an island of `clockId` has reached `tick`, before the directory is told anything about that tick. */
  clockDriver: ((clockId: string, tick: number) => void) | null = null;
  /** The host's own reasons to keep a vessel out of the Reduced tier, beside the directory's (a session's selection). */
  protect: (vessel: Vessel) => boolean = () => false;
  /** How many passes of the executor ended an island at the bound of its landings (`PASS_LANDINGS`), and the last one in words. */
  guardedPasses = 0;
  guardedLast: string | null = null;
  /** Births of an island the directory refused because their id was issued before (`refusedBirth`), and the last one in words. */
  refusedBirths = 0;
  refusedBirthLast: string | null = null;
  /** The up-time tick of the host's last pass that gave its islands work (the work bound's buckets are written against it: `hostedDoc`, `host/pass`). */
  private passUpTick: number | null = null;

  private readonly recordOps: boolean;
  private readonly canonicalPose: (op: PoseOp) => PoseOp;
  private readonly padDuties: boolean;
  /** `HostOptions.shared`. */
  private readonly shared: boolean;
  /**
   * A SHARED HOST LANDS ITS ISLANDS ON THE CANONICAL CUT (request universe-directory-40; contact-docking's 0563925c and
   * 27d08111: `Island.canonicalCut`, the host's setting and no state, set on every island it makes, decodes or
   * receives): an island on rails lands only on the grid of its rate (the multiples of `cutStride(island.rate)`), at
   * every tick it steps and at every tick a record of its log names (`landingsBetween`), whatever a pass's length. A
   * host that is not shared (a `LocalSession`) sets nothing: its islands land where they always landed. Switch
   * `host.cut`.
   */
  private get cut(): boolean {
    return this.shared && !ruleOff('host.cut');
  }
  private readonly materialise: ((rec: PortVessel) => Vessel | null) | null;
  /** `HostOptions.warmPad`; and the pads whose ground is made ready, by `site/pad` (request universe-directory-45: `warmPads`). */
  private readonly warmPad: NonNullable<HostOptions['warmPad']> | null;
  private readonly warming = new Map<string, Extract<Effect, { kind: 'padWarm' }>>();
  private readonly ownerOf: ((vessel: Vessel, craftId: string) => string | null) | null;
  private readonly fars = new Map<string, FarSet>();
  /** The clock whose far set holds a vessel the directory holds. */
  private readonly home = new Map<string, string>();
  /** The order the vessels came into being (the order of a far set and of a session's roster). */
  private readonly orders = new Map<string, number>();
  private arrivals = 0;
  /** What the far sets and the islands said since the last `settle`, to be told to the directory there. */
  private readonly deferredCalls: (() => void)[] = [];
  /** The fate the simulation gave a vessel the directory is about to remove. */
  private readonly fates = new Map<string, HostFate>();
  /** Members that left their island through the `remove` input of a removal the directory decided, until its `removed` effect. */
  private readonly departed = new Map<string, { vessel: Vessel; bodyId: string; ut: number }>();
  /** Sequence numbers of the pilots' inputs, by account. */
  private readonly inputSeq = new Map<string, number>();
  /** The accounts whose last input number the store does not hold yet: written once, with the newest, at the next batch. */
  private readonly seqUnwritten = new Set<string>();
  /** The neighbour lists of the islands (7.3): the passive vessels of other clocks that may come within the join distance before the next refresh. */
  private readonly neighbours = new Map<string, { tick: number; bodyId: string; ids: string[] }>();
  /** The grids of the neighbour scan (`shellGrid`), by body and grid tick. */
  private readonly shellGrids = new Map<string, ShellGrid>();
  /** The grids of the islands, by clock and body, and the count of changes to the set of islands (a grid of another count is made again). */
  private readonly islandGrids = new Map<string, IslandGrid>();
  private islandsVersion = 0;
  /** Vessels entered for a seat that the island of that seat has not taken in yet. */
  private readonly arriving = new Map<string, Arriving>();
  /**
   * The seats of a vessel that left its island for the directory WITH ITS PILOTS ABOARD (above the physics warp
   * it cruises on rails; on its way onto another clock it goes to an island that stands at another tick): they
   * are taken again in the island it enters (6.1: a hand-over is by value; U7: it is in an island, its pilot at
   * the helm, before a control input is accepted).
   */
  private readonly carried = new Map<string, Carried>();
  /**
   * Vessels the directory handed to an island that the far set could not give up yet, because they wait for the
   * ground of their body (`moveIn`): the island each belongs in, and the inputs the directory stamped for it
   * meanwhile. Written with the batch in which it changed (`host/movein/<vessel>`), restored with the host.
   */
  private readonly movingIn = new Map<string, { islandId: string; inputs: IslandInput[] }>();
  /** Per island: the pilots' inputs the host told 'queued' that the island has not applied yet (`input`, `appliedQueued`, `dropQueued`). Transient: a restored host does not know them. */
  private readonly queuedInputs = new Map<string, QueuedInput[]>();
  /** The away bodies the host holds for the length of a hand-over between an island and a far set (`handingOver`), with the depth of the hand-overs in progress. */
  private readonly handOvers = new Map<string, number>();
  /** The bodies that have a pad (the shared range of 9.4 is about them alone). */
  private padBodies: Set<string> | null = null;
  /** Keep every island's journal in memory (`journalOf`, `checkpoint`). A long flight that replays nothing turns it off; the rows are written to the store either way. */
  retainJournal = true;
  /** Copies of a passive vessel made for an island of another clock than the one that paces it (U4: islands of other clocks may hold copies at the same wall time). */
  private readonly clones = new WeakSet<Vessel>();
  private draining = false;

  // ---- PERSISTENCE (the module comment): what the store holds of this host, and what is to be written with the next batch.
  /** The cadence of the checkpoints; null = this host persists nothing but the journal. */
  private readonly cadence: CheckpointCadence | null;
  /** The count of islands this host opened or took in (`HostedIsland.order`). */
  private opened = 0;
  /** The text of every document of the host's tables the store holds, by `table|key`: a document that did not change is not written again. */
  private readonly docs = new Map<string, string>();
  /** Islands with something to write at the next batch (pending steps, a checkpoint that may be due, a changed `hosted` document). */
  private readonly unwrittenIslands = new Set<HostedIsland>();
  /** The far sets (by clock) whose objects may have changed since the last batch. */
  private readonly unwrittenFars = new Set<string>();
  /** What the store holds of every vessel the host keeps outside its islands, by vessel id; and how many of them as on their way to an island (`arriving`). */
  private readonly farWritten = new Map<string, FarWritten>();
  private arrivingWritten = 0;
  /** Members of an island that are copies (`clones`), by island: the WeakSet cannot be listed. */
  private readonly cloneIds = new Map<string, Set<string>>();
  /** True while `restoreHost` rebuilds the host: nothing is told, written or decided. */
  private restoring = false;
  /** The islands this host restored of a host that was gone, until the directory is told where each stands (`followBack`); null: none. */
  private following: Set<string> | null = null;
  /** Of those: the epoch the directory had given each when this host was made (`restored` states it; F26, review 3 finding 9). */
  private readonly restoredEpoch = new Map<string, number>();
  /** Of those: how many ticks each was flown to the directory's tick before it was told (`flyTo`), until it is told. */
  private readonly flownAgain = new Map<string, number>();
  /** The islands this host restored, until each is held against the directory's commits (`sayCommitted`); null: none. */
  private committedAgain: Set<string> | null = null;
  /** The vessel ids that were retired in the island a vessel left for a stay outside every island (`add`, `keepRetired`): by vessel; written as `host|retired/<vessel>`. */
  private readonly retiredWith = new Map<string, string[]>();
  /** Restored islands formation had looked at without ever making a neighbour list of them (`putNear`, `settled`). */
  private readonly unlisted = new Set<string>();
  /**
   * The islands `restoreHost` could not replay to the hash of the island that was lost, each with why: the
   * island stands at its durable tick with every input and member of its journal, and may differ from the lost
   * one in what the order of steps and rails advances alone decides. AN EMERGENCY PATH, EXPECTED EMPTY: since
   * island-core's request 11 was mended an island decoded from its codec answers every call as the island that
   * was never encoded (its own property test), so an exact replay cannot land elsewhere; a deploy that meets one
   * all the same restores the island rather than fail, and says so here. Every suite's restore asserts it empty
   * (`tests/universe/hostRig.ts`); an executor logs and counts it.
   */
  readonly restoredInexact: string[] = [];
  private codecDefs: { hash: string; resolver: DefResolver & { refOf: ReturnType<typeof libraryResolver>['refOf'] } } | null = null;

  constructor(options: HostOptions) {
    this.u = options.universe;
    this.terrain = options.terrain;
    // (The rules' lost distance: an open patch about the root is predicted that far, as the islands predict it.)
    this.frames = new BodyFrames(this.u.system, options.terrain, {}, this.u.rules.expiry.lostDistance);
    this.policy = options.policy ?? new TerrainPolicy(options.terrain);
    this.recordOps = options.recordOps ?? false;
    this.canonicalPose = options.canonicalPose ?? ((op) => op);
    this.padDuties = options.padDuties ?? true;
    this.shared = options.shared ?? false;
    this.materialise = options.materialise ?? null;
    this.warmPad = options.warmPad ? options.warmPad.bind(options) : null;
    this.ownerOf = options.ownerOf ?? null;
    this.cadence = options.checkpoints === undefined ? DEFAULT_CHECKPOINT_CADENCE : options.checkpoints;
    this.u.hostJournals = true;
    // The host's part of every batch is handed over at the head of the directory's `flush` (`UniverseCore.hostWrites`).
    // (`stateless`: a host that writes nothing ahead is never restored, so its directory collects and encodes no state for its batches: request session-switch-2.)
    this.u.hostWrites = { write: () => this.writeAhead(), unwritten: () => this.unwrittenIslands.size > 0 || this.unwrittenFars.size > 0 || (this.cadence !== null && this.seqUnwritten.size > 0), stateless: this.cadence === null };
    // THE VESSEL CODEC IS MADE HERE, WHERE NO FRAME WAITS FOR IT (request session-switch-10): it holds the hash of the
    // whole definition library (13 to 15 ms), which the first vessel a host put into an island paid inside the turn
    // that seated a pilot. A function of the definitions alone: nothing is written or decided by making it.
    void this.codec;
  }

  /** Tell the listener and every tap. */
  /** The inputs an island takes while a step's report is followed, told once the report is (`absorb`); null outside it. */
  private takenAfterOps: Parameters<NonNullable<HostListener['inputTaken']>>[] | null = null;

  private tell<K extends keyof HostListener>(what: K, ...args: Parameters<NonNullable<HostListener[K]>>): void {
    // (Called after every step: no closure is made for it.)
    const own = this.listener[what] as ((...a: unknown[]) => void) | undefined;
    if (own) own.apply(this.listener, args);
    for (let i = 0; i < this.taps.length; i++) {
      const tap = this.taps[i]!;
      const fn = tap[what] as ((...a: unknown[]) => void) | undefined;
      if (fn) fn.apply(tap, args);
    }
  }

  get islandDeps(): IslandDeps {
    return { defs: this.u.defs, system: this.u.system, terrain: this.terrain, rules: this.u.rules, policy: this.policy };
  }

  // ------------------------------------------------------------------------------------ the far sets

  /** The far set of a clock: the vessels the directory holds that this clock paces, by value. */
  far(clockId: string): FarSet {
    let far = this.fars.get(clockId);
    if (!far) {
      // (While a host is being restored the sets say nothing: what they would tell of was told, and decided, before.)
      far = new FarSet(this.frames, {
        event: (e) => void (this.restoring || this.deferredCalls.push(() => this.farEvent(clockId, e))),
        removed: (o, reason, ut) => void (this.restoring || this.farGone(o, reason, ut)),
        needsRun: (o, tick) => void (this.restoring || this.deferredCalls.push(() => void this.u.fateBegan(o.vessel.id, tick))),
      }, { policy: this.policy, id: clockId });
      far.protect = (vessel) => this.protects(vessel);
      this.fars.set(clockId, far);
    }
    // (Whoever asks for the set may change it: it is looked at when the next batch is written.)
    this.unwrittenFars.add(clockId);
    return far;
  }

  /** The far set that holds a vessel now, with the object; null when the host does not hold it outside an island. */
  farObject(vesselId: string): { far: FarSet; object: FarObject; clockId: string } | null {
    const clockId = this.home.get(vesselId);
    if (clockId === undefined) return null;
    const far = this.fars.get(clockId);
    const object = far?.find(vesselId) ?? null;
    if (far && object) this.unwrittenFars.add(clockId);
    return far && object ? { far, object, clockId } : null;
  }

  private protects(vessel: Vessel): boolean {
    if (this.protect(vessel)) return true;
    for (const p of this.u.pilots.values()) if (p.target === vessel.id || p.vesselId === vessel.id) return true;
    return false;
  }

  private farEvent(clockId: string, e: SimEvent): void {
    const at = this.farObject(e.vesselId);
    this.tell('events', { islandId: null, clockId, bodyId: at?.object.bodyId ?? this.u.system.rootId, tick: Math.round(e.ut * TPS) }, [e]);
  }

  private farGone(o: FarObject, reason: 'burnedUp' | 'impact', ut: number): void {
    const fate = this.fateOf(o.vessel, o.bodyId, o.vessel.r, reason, ut);
    this.fates.set(o.vessel.id, fate);
    this.deferredCalls.push(() => {
      if (this.u.remove(o.vessel.id, 'destroyed', true) === 'none') this.forget(o.vessel.id, fate);
    });
  }

  /** The order a vessel came into being in. */
  orderOf(vesselId: string): number {
    let n = this.orders.get(vesselId);
    if (n === undefined) {
      this.orders.set(vesselId, (n = this.arrivals++));
      // (The order is the host's own count: written with the decision that used the number, like every id.)
      this.put('host', `order/${vesselId}`, n);
      this.putIds();
    }
    return n;
  }

  // ------------------------------------------------------------------------------------ PERSISTENCE
  //
  // WHAT A RESTART NEEDS OF THE HOST (ARCHITECTURE 15.1, 15.3, 15.4; review 1, finding 3). `restoreHost` makes a
  // host again from the store alone, over the directory `restoreUniverse` made from the same store, and the
  // host that comes back goes on as the one that wrote the last batch: the same hashes, the same decisions.
  //
  //   AN ISLAND      its newest checkpoint (the island codec's bytes) and its journal from there on, replayed in
  //                  order. Every row has its `seq`. A checkpoint is written when the island is opened (the empty
  //                  island: every vessel then enters it by an `add` row, by value), when it arrives by value
  //                  (`immigrate`), and at the cadence of `HostOptions.checkpoints` (by ticks and by journal
  //                  bytes). No structural change needs one: a merge, a split and a hand-over are `add` and
  //                  `remove` rows, and an `add` row holds the vessel by value in the vessel codec. A closed
  //                  island's checkpoint and journal are dropped (`bytes: null`).
  //   BESIDE IT      what the host keeps of an island that neither its bytes nor its journal hold (`hosted/<id>`):
  //                  written with every batch in which it changed.
  //   A FAR MEMBER   a vessel the host holds by value outside every island: `dyn` (the vessel, in the vessel
  //                  codec) and `far/<id>` (the clock that paces it, its body, tier, conic, event, the tick its
  //                  state is of). Both are written in the batch in which the vessel came to be held so, and
  //                  again when what they hold changed; a far set is REBUILT from them, never read from an
  //                  image of itself. What a far member is, and where each part is written: `restoreFar`.
  //   THE HOST'S OWN the order vessels came into being in, the number of each account's last input, the seats
  //                  that wait with a vessel the directory holds, the neighbour lists (`host/...`).
  //
  // A BATCH IS THE DIRECTORY AND ITS ISLANDS AT ONE MOMENT: `writeAhead` runs at the head of every
  // `Universe.flush` (whoever calls it) and writes the steps not yet journaled, the checkpoints that are due and
  // the documents that changed, so the island a restart replays stands where the directory's records say.

  /** Write a document of the host's tables when it differs from what the store holds; `null` deletes it. */
  private put(table: DirectoryTable, key: string, doc: StoredValue | null): void {
    if (this.cadence === null || this.restoring) return;
    const at = `${table}|${key}`;
    if (doc === null) {
      if (!this.docs.delete(at)) return;
      this.u.write({ kind: 'row', table, key, row: null });
      return;
    }
    const text = JSON.stringify(doc);
    if (this.docs.get(at) === text) return;
    this.docs.set(at, text);
    this.u.write({ kind: 'row', table, key, row: doc });
  }

  private putIds(): void {
    this.put('host', 'ids', { arrivals: this.arrivals, opened: this.opened });
  }

  private putCarried(vesselId: string): void {
    const kept = this.carried.get(vesselId);
    this.put('host', `carried/${vesselId}`, kept ? { pilot: kept.pilot, attended: kept.attended, seats: kept.seats.map(seatDoc) } : null);
  }

  /** The vessel codec of this universe's definitions (the island codec's own: a vessel it reads back is the vessel). */
  private get codec(): NonNullable<UniverseHost['codecDefs']> {
    return (this.codecDefs ??= { hash: hashLibrary(this.u.defs), resolver: libraryResolver(this.u.defs) });
  }

  /** A vessel by value, in the vessel codec. */
  private encode(vessel: Vessel): Uint8Array {
    return encodeVessel(vessel, { defsHash: this.codec.hash, refs: this.codec.resolver });
  }

  private decode(bytes: Uint8Array): Vessel {
    return decodeVessel(bytes, { resolver: this.codec.resolver }).vessel;
  }

  /** The island has something for the next batch. */
  private touched(h: HostedIsland): void {
    if (this.cadence !== null) this.unwrittenIslands.add(h);
  }

  /** What the host keeps beside an island, as the document `hosted/<id>` (a list: it is written with every batch of a control tick). */
  private hostedDoc(h: HostedIsland): HostedDoc {
    // (The tick formation last looked at is written as HOW FAR BEHIND THE ISLAND'S TICK it is, 0 at every landing and
    // control tick, -1 for an island nothing has looked at: the document of an island that coasts or steps and
    // changes nothing else is the same document, and is not written again.)
    const lookLag = h.tail ? h.lookLag ?? -1 : h.upkeepTick < 0 ? -1 : h.island.tick - h.upkeepTick;
    const doc: HostedBase = [h.clockId, h.opSeq, lookLag, h.behind, h.terrainWait ?? false, h.terrainHold ?? false, h.terrainText ?? null, [...h.replan].sort(byId), [...(this.cloneIds.get(h.id) ?? [])].sort(byId), h.order];
    // WHAT THE HOST ANSWERED 'QUEUED' AND THE ISLAND STILL HOLDS (`queuedInputs`), in the batch of the input's own
    // journal row: an acknowledgement is sent only for an input that is durable, so a restored host knows of every
    // queued input a client was told of, and can say so when it is never applied (`dropQueued`). An island with
    // nothing queued writes the document it always wrote.
    const queued = this.queuedInputs.get(h.id);
    const queue = queued && queued.length > 0 && !ruleOff('ack.restoredQueue') ? queued.map((q): QueuedDoc => [q.accountId, q.seq, q.vesselId, q.stampTick, q.tick]) : null;
    // WHERE THE ISLAND STANDS (F20, the law of F19's item 2: the journal holds exactly what the rule does not imply).
    // Under the canonical cut a landing the rule implies is written nowhere, so the end of the journal is not where the
    // island stands; NOR IS THE DIRECTORY'S RECORD (a jump of its clock moves the record ahead of the island until the
    // host lands it: `land`, whose `jump` input is a row of its own). How far the host had brought the island when the
    // batch was written is its decision, implied by no rule: it is written here, and a restore brings the island by the
    // rule to exactly there (`replayTail`). Not without the cut: every landing is a row there. Switch `restore.stands`.
    // AND THE BUCKET OF THE WORK BOUND (`HostedIsland.work`; F20, the restore lane's seed 29 with shared hosts): how much
    // the island may step in the passes after the batch is the host's decision, from a bucket a restored host held
    // empty - an island whose step costs a hundred units and whose bucket held four stepped at once after the restore
    // where the host that never stopped waited, and its clock fell behind in one and not in the other. Written as it
    // stood, its last refill as up-time ticks before the host's last pass (0 for every island that pass gave to; the
    // pass's up-time is the one document `host/pass`): an island that rests writes the same document at every batch.
    // Switch `restore.work`.
    if (h.island.canonicalCut && !ruleOff('restore.stands')) {
      const stands = h.tail ? (h.stands ?? h.island.tick) : h.island.tick;
      const w = h.work;
      if (!w || ruleOff('restore.work')) return [...doc, queue ?? [], stands];
      // (And whether its last pass left it LATE, F25: `run`. Said only when it did: the document of an island on time is the one it always was.)
      return [...doc, queue ?? [], stands, w.late === true ? [w.bucket, w.step, (this.passUpTick ?? w.at) - w.at, 1] : [w.bucket, w.step, (this.passUpTick ?? w.at) - w.at]];
    }
    return queue ? [...doc, queue] : doc;
  }

  /** A checkpoint of an island as it stands (its pending steps journaled first): the store drops its journal before it. */
  private writeCheckpoint(h: HostedIsland, bytes: Uint8Array = h.island.encode()): void {
    this.flushRun(h);
    this.u.write({ kind: 'checkpoint', checkpoint: { islandId: h.id, epoch: this.epochOf(h.id), tick: h.island.tick, journalSeq: h.seq, bytes, host: null } });
    h.checkpointTick = h.island.tick;
    h.journalBytes = 0;
    h.stepped = 0;
  }

  /**
   * Checkpoint every island now (the executor's stop of a graceful restart, 15.4: the journal of a build is not
   * read by the next). AN ISLAND THAT CARRIES A REPORT FOR ITS NEXT ADVANCE IS NOT CHECKPOINTED (`HostedIsland.
   * carries`: its bytes would hold what its queued inputs did and nothing would ever report it): its journal's
   * tail stands, and its id is returned. An executor that must leave no journal behind runs one more pass (an
   * advance reports what is carried) and calls again; the list is empty when every island is written.
   */
  checkpointAll(): string[] {
    const carrying: string[] = [];
    if (this.cadence === null) return carrying;
    for (const h of this.islands.values()) {
      if (h.tail) continue;
      if (h.carries && !ruleOff('checkpoint.carried')) carrying.push(h.id);
      else this.writeCheckpoint(h);
    }
    return carrying.sort(byId);
  }

  /** The checkpoint of an island is due (`HostOptions.checkpoints`: by ticks, or by the bytes its journal has grown by). */
  private checkpointDue(h: HostedIsland): boolean {
    const c = this.cadence;
    // (By the ticks it was STEPPED, not by those it passed on rails or rested through: `CheckpointCadence`.)
    return c !== null && !h.tail && (h.stepped >= c.ticks || h.journalBytes >= c.journalBytes);
  }

  /**
   * THE HOST'S PART OF A BATCH (`UniverseCore.hostWrites`): for every island that moved, the steps since its
   * last journal row, a checkpoint when the cadence says so, and its `hosted` document when it changed; for
   * every far set that was touched, the vessels that came to be held, changed, or are no longer held.
   */
  private writeAhead(): void {
    // (The up-time of the last pass that gave the islands work: their buckets beside them are written against it.)
    if (this.passUpTick !== null && !ruleOff('restore.work')) this.put('host', 'pass', this.passUpTick);
    if (this.seqUnwritten.size > 0) {
      // (By account id: the order the inputs came in is in the journal, not here.)
      for (const accountId of [...this.seqUnwritten].sort(byId)) this.put('host', `seq/${accountId}`, this.inputSeq.get(accountId) ?? 0);
      this.seqUnwritten.clear();
    }
    if (this.unwrittenIslands.size > 0) {
      for (const h of this.unwrittenIslands) {
        // (Whatever it was stepped since the last batch is in this one: `batchDue`.)
        h.unwritten = 0;
        if (this.islands.get(h.id) !== h) continue;
        this.flushRun(h);
        this.put('hosted', h.id, this.hostedDoc(h));
      }
      this.unwrittenIslands.clear();
    }
    if (this.cadence === null) {
      this.unwrittenFars.clear();
      return;
    }
    // (Nothing to look at while no far set was touched and no vessel is, or was written as, on its way to an island.)
    if (this.unwrittenFars.size > 0 || this.arriving.size > 0 || this.arrivingWritten > 0) this.writeFars();
  }

  /** What a far object is to the store: its kind (tier, or waiting for its run). */
  private static kindOf(o: FarObject): FarKind {
    return o.waiting ? 'waiting' : o.tier;
  }

  /**
   * The far members as the store must hold them (the PERSISTENCE comment; `restoreFar` is the other half). An
   * object that is new, or whose tier changed, is written whole (`dyn` and `far/<id>`); one whose conic, event,
   * body or clock changed, its document; a Reduced piece that was stepped, the tick it stands at
   * (`host/tick/<id>`: its state is its stored state stepped to there by its own model). A vessel the host no
   * longer holds outside an island has all three deleted.
   */
  private writeFars(): void {
    const seen = new Set<string>();
    const write = (id: string, object: FarObject | Arriving, vessel: Vessel, clockId: string, bodyId: string, kind: FarKind, tick: number, bornTick: number, revision: number, order: number, orbit: Orbit | null, event: FarObject['railsEvent'], extra: StoredValue): void => {
      seen.add(id);
      const w = this.farWritten.get(id);
      const same = w !== undefined && w.object === object && w.kind === kind;
      if (same && w.clockId === clockId && w.bodyId === bodyId && w.revision === revision && w.orbit === orbit && w.event === event && (kind !== 'reduced' ? w.tick === tick : w.steppedTick === tick)) return;
      if (same && kind === 'reduced' && w.clockId === clockId && w.bodyId === bodyId && w.revision === revision) {
        // Stepped, and nothing else: the tick alone.
        w.steppedTick = tick;
        this.put('host', `tick/${id}`, tick);
        return;
      }
      if (!same) {
        // WHAT IS DERIVED OF A VESSEL OUTSIDE AN ISLAND IS WRITTEN AS OF THE TICK ITS STATE IS OF, not as whoever
        // looked at it last left it: its age (`FarSet.stampAges`), and on a conic its position and velocity (the
        // conic's; a vessel at rest is where its anchor says, `rideBody`). Two universes that hold the same far
        // member write the same bytes.
        vessel.age = (tick - bornTick) / TPS;
        if (kind === 'rails' && orbit !== null && vessel.hold === null) {
          const s = railsStateAt(orbit, tick / TPS);
          setFromCom(vessel, s.r, s.v);
        } else if (kind === 'rails' && vessel.hold !== null) this.fars.get(clockId)?.sync(object as FarObject, tick);
        this.u.write({ kind: 'dyn', vesselId: id, bytes: this.encode(vessel) });
      }
      // (A document that is written with its vessel holds the tick of that state; one written alone, of a Reduced piece, the tick its stored vessel is of.)
      const stateTick = same && kind === 'reduced' ? w.tick : tick;
      this.put('far', id, [clockId, bodyId, kind, stateTick, bornTick, revision, order, orbit ? orbitDoc(orbit) : null, eventDoc(event), extra]);
      this.put('host', `tick/${id}`, stateTick === tick ? null : tick);
      this.arrivingWritten += (kind === 'arriving' ? 1 : 0) - (w?.kind === 'arriving' ? 1 : 0);
      this.farWritten.set(id, { object, clockId, bodyId, kind, tick: stateTick, steppedTick: tick, revision, orbit, event });
    };
    for (const clockId of [...this.unwrittenFars].sort(byId)) {
      const far = this.fars.get(clockId);
      if (!far) continue;
      for (const o of far.objects) {
        if (o.removed) continue;
        const id = o.vessel.id;
        // (A copy made for an island of another clock is not here: the vessel itself is, once.)
        if (this.home.get(id) !== clockId) continue;
        write(id, o, o.vessel, clockId, o.bodyId, UniverseHost.kindOf(o), o.reducedTick, o.bornTick, o.revision, o.order, o.orbit, o.railsEvent, null);
      }
    }
    for (const [id, a] of [...this.arriving].sort((x, y) => byId(x[0], y[0]))) {
      write(id, a, a.vessel, '', a.bodyId, 'arriving', a.tick, a.tick, 0, this.orderOf(id), null, null, { member: a.member ? addDoc(id, a.member) : null, seats: a.seats ? a.seats.map(seatDoc) : null });
    }
    // What the store holds of a vessel that is no longer held outside an island: gone with this batch.
    const gone: string[] = [];
    for (const [id, w] of this.farWritten) {
      if (seen.has(id)) continue;
      // (Of a far set that was not looked at, the vessel is where it was.)
      if (w.kind !== 'arriving' && !this.unwrittenFars.has(w.clockId) && this.home.get(id) === w.clockId) continue;
      gone.push(id);
    }
    // (By vessel id: the order the vessels came to be held in is not state.)
    for (const id of gone.sort(byId)) {
      if (this.farWritten.get(id)?.kind === 'arriving') this.arrivingWritten--;
      this.farWritten.delete(id);
      this.u.write({ kind: 'dyn', vesselId: id, bytes: null });
      this.put('far', id, null);
      this.put('host', `tick/${id}`, null);
    }
    this.unwrittenFars.clear();
  }

  /**
   * `restoreHost`: this host, which holds nothing yet, becomes the host that wrote the last batch of `stored`.
   * `selection` (`HostSelection`): of that host, the islands it names and no others, over a directory that lived
   * on while the host was gone; what the store holds of another host's is left to it.
   */
  async restoreFrom(stored: StoredUniverse, selection: HostSelection | null = null): Promise<void> {
    if (this.cadence === null) throw new Error('universe host: a host that writes nothing ahead cannot be restored');
    if (this.islands.size > 0 || this.fars.size > 0 || this.orders.size > 0) throw new Error('universe host: only a host that holds nothing is restored');
    const only = selection ? new Set(selection.islands) : null;
    const outside = selection?.outside ?? true;
    /** Whether a document of the host's tables is of the part this host takes: an island's by its id, a vessel's outside the islands with them; the numbers a host issues from are every host's. */
    const mine = (name: DirectoryTable, key: string, doc: StoredValue): boolean => {
      if (only === null) return true;
      if (name === 'hosted') return only.has(key);
      if (name === 'far') return outside;
      const at = key.indexOf('/');
      const kind = at < 0 ? key : key.slice(0, at);
      if (kind === 'near') return only.has(key.slice(at + 1));
      if (kind === 'movein') return outside && only.has((doc as { islandId: string }).islandId);
      if (kind === 'tick' || kind === 'carried' || kind === 'retired') return outside;
      return true;
    };
    this.restoring = true;
    try {
      const table = (name: DirectoryTable): [string, StoredValue][] => [...(stored.rows.get(name) ?? new Map<string, StoredValue>()).entries()].filter(([key, doc]) => mine(name, key, doc)).sort((a, b) => byId(a[0], b[0]));
      // What the store holds of the host's documents is what is written: nothing of the restore is a change.
      for (const name of HOST_TABLES) for (const [key, doc] of table(name)) this.docs.set(`${name}|${key}`, JSON.stringify(doc));

      // The host's own state.
      const stepped = new Map<string, number>();
      for (const [key, doc] of table('host')) {
        const at = key.indexOf('/');
        const kind = at < 0 ? key : key.slice(0, at);
        const id = key.slice(at + 1);
        if (kind === 'ids') {
          const ids = doc as { arrivals: number; opened: number };
          this.arrivals = ids.arrivals;
          this.opened = ids.opened;
        } else if (kind === 'order') this.orders.set(id, doc as number);
        else if (kind === 'seq') this.inputSeq.set(id, doc as number);
        else if (kind === 'pass') this.passUpTick = doc as number;
        else if (kind === 'tick') stepped.set(id, doc as number);
        else if (kind === 'carried') {
          const c = doc as { pilot: string | null; attended: boolean; seats: StoredValue[] };
          this.carried.set(id, { pilot: c.pilot, attended: c.attended, seats: c.seats.map(seatOfDoc) });
        } else if (kind === 'retired') this.retiredWith.set(id, [...(doc as string[])]);
        else if (kind === 'movein') {
          const w = doc as { islandId: string; inputs: StoredValue[] };
          this.movingIn.set(id, { islandId: w.islandId, inputs: w.inputs as unknown as IslandInput[] });
        } else if (kind === 'near') {
          const n = doc as { tick: number; bodyId: string; ids: string[] };
          // (Tick -1: formation has looked at the island and never made a list of it, `putNear`.)
          if (n.tick >= 0) this.neighbours.set(id, { tick: n.tick, bodyId: n.bodyId, ids: [...n.ids] });
          else this.unlisted.add(id);
        }
      }

      // The islands, in the order the host held them: each from its checkpoint, with what was kept beside it.
      const hosted = stored.rows.get('hosted') ?? new Map<string, StoredValue>();
      const found: { id: string; bytes: Uint8Array; tick: number; journalSeq: number; rows: JournalRow[]; doc: HostedDoc }[] = [];
      for (const [id, s] of stored.islands) {
        if (!s.checkpoint || s.checkpoint.bytes === null) continue;
        if (only !== null && !only.has(id)) continue;
        let doc = hosted.get(id) as HostedDoc | undefined;
        // (Over a directory that lived on: an island whose checkpoint reached the store and whose `hosted` document
        // did not, its dead host opened it and a batch was made before the host could complete it, is held as an
        // island nothing has looked at, on the clock the directory's record names.)
        const record = only !== null ? this.u.islands.get(id) : undefined;
        if (!doc && record) doc = [record.clockId, 0, -1, false, false, false, null, [], [], this.opened++];
        if (!doc) throw new UnreadableRow('island_ckpt', id, 'the store holds its checkpoint and nothing of what its host kept beside it');
        found.push({ id, bytes: s.checkpoint.bytes, tick: s.checkpoint.tick, journalSeq: s.checkpoint.journalSeq, rows: s.journal, doc });
      }
      found.sort((a, b) => a.doc[9] - b.doc[9]);
      for (const f of found) {
        const island = decodeIsland(this.islandDeps, f.bytes);
        if (island.tick !== f.tick) {
          island.dispose();
          throw new UnreadableRow('island_ckpt', f.id, `the checkpoint is of tick ${island.tick}, not of ${f.tick}`);
        }
        island.recordOps = this.recordOps;
        island.canonicalCut = this.cut;
        const d = f.doc;
        const last = f.rows[f.rows.length - 1];
        // WHERE THE ISLAND STOOD WHEN THE BATCH WAS WRITTEN, under the canonical cut (`hostedDoc`'s `stands`): its replay
        // is brought there by the rule after its last row - ALSO WHEN IT HAS NO ROW after its checkpoint (it landed by
        // the rule alone since). A document written before F20 says nothing of it: the directory's record (F19's rule).
        const stands = !island.canonicalCut ? undefined : d.length > 11 ? (d as [...HostedBase, QueuedDoc[], number])[11] : this.u.islands.get(f.id)?.tick;
        // (The bucket of the work bound as it stood at the batch, `hostedDoc`: its last refill that many ticks before the batch's up-time.)
        const work = d.length > 12 && this.passUpTick !== null ? (d as [...HostedBase, QueuedDoc[], number, [number, number, number, 1?]])[12] : null;
        const h: HostedIsland = { id: f.id, island, clockId: d[0], journal: this.retainJournal ? [...f.rows] : [], replan: new Set(d[7]), stepRun: 0, opSeq: d[1], behind: d[3], upkeepTick: -1, lookLag: d[2], terrainWait: d[4], terrainHold: d[5], terrainText: d[6], seq: last && last.seq !== undefined ? last.seq + 1 : f.journalSeq, order: d[9], checkpointTick: f.tick, journalBytes: f.rows.reduce((n, r) => n + rowBytes(r), 0), stepped: 0, tail: f.rows.length > 0 || (stands !== undefined && stands > f.tick) ? [...f.rows] : null, ...(stands !== undefined ? { stands } : {}), ...(work ? { work: { bucket: work[0], step: work[1], at: this.passUpTick! - work[2], ...(work[3] === 1 ? { late: true } : {}) } } : {}) };
        this.islands.set(h.id, h);
        if (d[8].length > 0) this.cloneIds.set(h.id, new Set(d[8]));
        // (What the host that wrote the batch had answered 'queued' of the island's queue: `hostedDoc`.)
        const queued = d.length > 10 ? (d as [...HostedBase, QueuedDoc[]])[10] : [];
        if (queued.length > 0) this.queuedInputs.set(h.id, queued.map((q) => ({ accountId: q[0], seq: q[1], vesselId: q[2], stampTick: q[3], tick: q[4] })));
        if (!h.tail) this.settled(h);
      }
      this.islandsVersion++;
      // Each island to its durable tick, by its journal: awaiting ground that is on its way; an island the provider refuses keeps its tail.
      const replay = async (h: HostedIsland): Promise<void> => {
        for (let guard = 0; h.tail && !this.replayTail(h); guard++) {
          if (h.island.terrainRefusal() !== null) break;
          const pending = this.policy.pending();
          if (pending === null) {
            if (guard > 0) throw new Error(`universe host: the replay of island "${h.id}" stands at tick ${h.island.tick} with ${h.tail.length} rows left, and no ground is on its way`);
            continue;
          }
          await pending;
        }
      };
      const unreadable = (id: string) => (error: unknown): never => {
        throw new UnreadableRow('island_ckpt', id, `its journal cannot be replayed: ${error instanceof Error ? error.message : String(error)}`);
      };
      for (const f of found) {
        const h = this.islands.get(f.id)!;
        try {
          await replay(h);
        } catch (error) {
          if (!(error instanceof ReplayLanding)) unreadable(f.id)(error);
          // THE ISLAND DID NOT LAND AN ADVANCE WHERE THE ISLAND THAT WROTE THE JOURNAL DID (request island-core-11:
          // a decoded island's Armed schedule is not the one it grew). A restart must not fail on it: the island is
          // made again from its checkpoint and brought, row by row, to the ticks the rows were written at
          // (`replayRow`, tolerant). It holds every input and every member at the ticks the directory knows; what
          // only the order of steps and advances decides (invariant 9: an attitude's last bits, a sun sample) may
          // differ from the island that was lost. Said to whoever restores: `restoredInexact`.
          h.island.dispose();
          h.island = decodeIsland(this.islandDeps, f.bytes);
          h.island.recordOps = this.recordOps;
          h.island.canonicalCut = this.cut;
          h.tail = [...f.rows];
          h.stepped = 0;
          h.inexact = true;
          this.restoredInexact.push(`${h.id}: ${(error as Error).message}`);
          await replay(h).catch(unreadable(f.id));
        }
      }

      // The far sets, rebuilt from the vessels the store holds by value.
      const reduced: { far: FarSet; object: FarObject; tick: number }[] = [];
      for (const [id, doc] of table('far')) {
        const bytes = stored.dyn.get(id);
        if (!bytes) throw new UnreadableRow('vessel_dyn', id, 'the store says it is flown outside an island and does not hold the vessel');
        const made = this.restoreFar(id, doc, bytes);
        const to = stepped.get(id);
        if (made && to !== undefined && to > made.object.reducedTick) reduced.push({ ...made, tick: to });
      }

      // The ground every island and far set needs is asked for and awaited (what was refused is the executor's to hold).
      for (;;) {
        let waits = false;
        for (const h of this.islands.values()) if (this.waitsForTerrain(h) && h.island.terrainRefusal() === null && (this.fars.get(h.clockId)?.terrainRefusal() ?? null) === null) waits = true;
        for (const far of this.fars.values()) if (far.terrainHeld() && far.terrainRefusal() === null) waits = true;
        const pending = waits ? this.policy.pending() : null;
        if (pending === null) break;
        await pending;
      }
      // A Reduced piece stands where its own model has stepped it to since its vessel was written.
      for (const r of reduced) {
        r.far.sync(r.object, r.tick);
        const w = this.farWritten.get(r.object.vessel.id);
        if (w) w.steppedTick = r.object.reducedTick;
      }
      this.unwrittenIslands.clear();
      this.unwrittenFars.clear();
      // (Over a directory that lived on: its first look tells the directory where each island stands, `followBack`.)
      if (only !== null) this.following = new Set(only);
      // THE EPOCH IT WAS GIVEN THE ISLANDS AT (review 3, finding 9; request -55, F9: EVERY "GONE" FENCES): its `restored`
      // states it, not the directory's record as it stands when the word is said - a restorer declared gone in its turn
      // before it spoke is then refused (`hostGone.restoredIslands`: an older epoch). Switch `hostGone.everyGone`.
      if (only !== null && !ruleOff('hostGone.everyGone')) for (const id of only) this.restoredEpoch.set(id, this.u.islands.get(id)?.epoch ?? 0);
      // (Every island restored here from a checkpoint written before the word 'committed' - island codec version 4 - is
      // held against the directory's commits once it is replayed: `sayCommitted`. Until F23 the line read "before the
      // version in force", which since version 5 took every older checkpoint for one of version 3 and told an island of
      // version 4 to 8 its commits again - the double word the comment below says it must not give; request
      // universe-directory-50, item 2.)
      const older = found.filter((f) => islandBytesVersion(f.bytes) < COMMITTED_SINCE_VERSION && this.islands.has(f.id)).map((f) => f.id);
      if (older.length > 0) this.committedAgain = new Set(older);
    } finally {
      this.restoring = false;
    }
  }

  /**
   * 'committed' SAID AGAIN AFTER A RESTORE (request universe-directory-37 (3)): an island read from a checkpoint of
   * island codec version 3 holds a copy the directory had committed as 'none' (the word 'committed' came with
   * version 4), and the island's weld rule takes an admitted copy only once it is 'committed'. Every island this
   * host restored FROM A CHECKPOINT WRITTEN BEFORE VERSION 4 is held, once it is replayed to its end, against the
   * directory's record: a member that came in as a copy (`admittedFromHead`), that the record counts among its
   * VESSELS (committed: no copy any more) and that the island does not hold 'committed' is told so, one journaled
   * `reservation` input a member, in vessel-id order, at the island's tick, as `claims.commit` tells it. NOT AN
   * ISLAND OF VERSION 4: there a commit whose input the island had not been given when its host stopped is the
   * directory's to carry, and it does (the restore lane, seed 2: told here too, it was told twice). Switch
   * `restore.committed`.
   */
  private sayCommitted(): void {
    const ids = this.committedAgain!;
    for (const id of [...ids].sort(byId)) {
      const h = this.islands.get(id);
      const rec = this.u.islands.get(id);
      if (h && h.tail) continue;
      ids.delete(id);
      if (!h || !rec || ruleOff('restore.committed')) continue;
      const told = h.island.members.filter((m) => m.admittedFromHead !== null && m.reservation !== 'committed' && rec.vessels.has(m.vessel.id)).map((m) => m.vessel.id).sort(byId);
      for (const vesselId of told) {
        const input: IslandInput = { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: this.u.nextInputSeq(h.id) ?? 0, kind: 'reservation', vesselId, state: 'committed' };
        const receipt = this.giveInput(h, input);
        if (receipt.report) this.absorb(h, receipt.report);
      }
      if (told.length > 0) this.touched(h);
    }
    if (ids.size === 0) this.committedAgain = null;
  }

  /**
   * THE FIRST LOOK OF A HOST THAT RESTORED THE ISLANDS OF ONE THAT WAS GONE (15.4; ./hostGone.ts, 5 and 6): the
   * directory is told where every island it took stands, in one call (`holder.restored`), follows them back and
   * releases them. Before that call: an island the store held and the directory has closed since is let go as
   * the directory decided (`letGo`: its vessels go where their rows are). After it: a member the directory holds
   * elsewhere by a decision of its own goes to its row (`toItsRow`); what the host of before kept beside each
   * island that no longer holds (it was behind, it waited for the ground of a body, its formation had looked) is
   * as of an island nothing has looked at; and AN ISLAND WITH NOBODY ABOARD CATCHES UP BY ITSELF (`catchUp`).
   * An island whose journal is not replayed to its end yet (the ground of its body) is told when it is.
   */
  private followBack(): void {
    const ids = this.following;
    if (ids === null) return;
    // (What is carried out below looks again: nothing is told twice.)
    this.following = null;
    const said: RestoredIsland[] = [];
    const ready: string[] = [];
    for (const id of [...ids].sort(byId)) {
      const h = this.islands.get(id);
      if (h && h.tail) continue;
      ids.delete(id);
      const rec = this.u.islands.get(id);
      if (h && !rec) this.letGo(h);
      else if (rec && rec.heldFor.has('host')) {
        // A RESTORED ISLAND FLIES TO THE DIRECTORY'S TICK BEFORE IT REPORTS (`flyTo`): one that cannot yet (the ground of
        // its body is on its way) is told at a later look, and nothing steps it meanwhile (it is held for its host).
        if (h && !ruleOff('hostGone.flyTo') && !this.flyTo(h, rec.gone?.heard ?? rec.lastReportTick)) {
          ids.add(id);
          continue;
        }
        ready.push(id);
      }
    }
    // A VESSEL THE DIRECTORY HANDED TO ONE OF THESE ISLANDS AFTER ITS LAST BATCH, WHICH THIS HOST HOLDS ELSEWHERE (in
    // a far set, on its way, in another island it restored): it enters now, by value, as the hand-over the dead
    // host never carried out or never wrote. What is then a row of an island and no member of it is a vessel
    // this host knows nothing of: it came to be after the batch.
    for (const id of ready) {
      const h = this.islands.get(id);
      const rec = this.u.islands.get(id);
      if (!h || !rec) continue;
      for (const vesselId of [...rec.vessels].sort(byId)) {
        if (h.island.member(vesselId)) continue;
        let held = this.farObject(vesselId) !== null || this.arriving.has(vesselId);
        if (!held) for (const o of this.islands.values()) if (o !== h && !o.tail && o.island.member(vesselId) && !this.clones.has(o.island.member(vesselId)!.vessel)) held = true;
        if (held) this.moveIn(h, vesselId, h.island.tick);
      }
    }
    for (const id of ready) {
      const h = this.islands.get(id);
      const rec = this.u.islands.get(id);
      if (!rec) continue;
      if (!h) {
        // (The store held nothing of it: its dead host opened it after its last batch.)
        said.push({ islandId: id, epoch: this.restoredEpoch.get(id) ?? rec.epoch, tick: rec.tick, members: [], seats: [] });
        continue;
      }
      const island = h.island;
      // Its vessels: every member that is no copy of a passive vessel, and a copy the directory has made the island's since (a commit).
      const mine = island.members.filter((m) => (m.admittedFromHead === null && !this.clones.has(m.vessel)) || rec.vessels.has(m.vessel.id));
      const ownIds = new Set(mine.map((m) => m.vessel.id));
      const seats: [string, string][] = [];
      for (const accountId of [...this.u.pilots.keys()].sort(byId)) {
        const seat = island.seatOf(accountId);
        if (seat && ownIds.has(seat.vesselId)) seats.push([accountId, seat.vesselId]);
      }
      const flown = this.flownAgain.get(id) ?? 0;
      this.flownAgain.delete(id);
      said.push({ islandId: id, epoch: this.restoredEpoch.get(id) ?? rec.epoch, tick: island.tick, members: mine.map((m) => ({ report: this.reportOf(island, m, true), born: this.bornOf(island, m) })), seats, ...(flown > 0 ? { flown } : {}) });
    }
    // (An island that still replays its journal, or still flies to the directory's tick, is told at a later look.)
    if (ids.size > 0) this.following = ids;
    if (said.length === 0) return;
    const answers = this.u.holder.restored(said);
    // (Said once: from here the island's epoch is the directory's, as for every island this host holds.)
    for (const s of said) this.restoredEpoch.delete(s.islandId);
    for (const a of answers) {
      const h = this.islands.get(a.islandId);
      if (!a.ok || !h) continue;
      h.replan.clear();
      h.behind = false;
      h.terrainWait = false;
      h.terrainHold = false;
      h.terrainText = null;
      h.upkeepTick = -1;
      this.neighbours.delete(h.id);
      this.touched(h);
      for (const id of a.elsewhere) this.toItsRow(h, id);
      for (const id of a.entered) this.orderOf(id);
      // (A copy the directory has made the island's since the batch, a commit, is the vessel itself from here.)
      const now = this.u.islands.get(h.id);
      if (now) for (const m of h.island.members) if (m.admittedFromHead !== null && now.vessels.has(m.vessel.id)) this.committed(h, m.vessel.id);
      if (a.elsewhere.length > 0 && this.islands.get(h.id) === h) {
        h.island.refreshMargins();
        this.row(h, 'margins', h.island.tick, null);
      }
      if (a.pilots.length === 0 && !a.closed) h.catchUp = true;
    }
    this.drain();
  }

  /**
   * THE LAW OF A RESTORED ISLAND (review 4 of contact-docking, N2; the lead's word of 2026-12-15): IT FLIES TO THE
   * DIRECTORY'S TICK BEFORE IT REPORTS, AND THE DIRECTORY NEVER HEARS FROM IT A HEAD OLDER THAN THE ONE IT HOLDS.
   * A host isolate that dies while its directory lives (15.4) leaves the directory ahead of the store: the dead host's
   * reports after its last batch - births, welds, ends, heads - are in the directory's records, its journal rows of
   * them in no batch (`hostGone`, rule 4). The island restored from the store stands at that batch. It reported from
   * there (until F25): the directory followed its tick and its members' heads back (`setBack`), rolled back the rows born
   * after the batch, and the island then flew the lost interval AGAIN AND REPORTED IT AGAIN - the same pieces under the
   * same ids (the identity scheme's counts are the island's state). TRACED (review 4's q-host, kills without the flush,
   * reproduced at the universe's level to the reviewer's figures: f25/q-kill.test.ts): (1) a piece the dead host saw born
   * AND destroyed (or welded) in the lost interval has no row - its id is gone, not rolled back - and borne again its birth
   * was refused ("issued before to a vessel that is gone"; seed 63352: `ff~landing-legs~2` born at ..073, destroyed at ..075,
   * the host killed with the directory at ..080 and the store at ..064, borne again at ..073: refused, taken out of the
   * island, the flight diverged, 20 refusals followed); (2) a row born in the interval and rolled back keeps the head the
   * dead host reported, past the restored island's tick; borne again it is reopened there, and the island's next report,
   * earlier, threw out of the pass ("head of X would decrease (U1)"; seed 110866: `fa~vela-2v~2`, head ..084, reported at
   * ..080). NOW the restored island is flown, by its own rule (a step where it must integrate, a rails advance where it
   * may: `fillByRule`'s), from where the store left it to THE LATEST TICK ITS DEAD HOST TOLD THE DIRECTORY OF (`IslandRec.
   * gone.heard`: its last report, or a birth, weld, dock or undock up to a control tick after it), and nothing it does on
   * the way is reported: what it does is what the dead host did and the directory holds (the island is a function of its
   * bytes and its calls), but for the calls that were in no batch - the inputs given after it are lost with the host, as
   * before - and where it differs the follow-back makes the records the island's AT THE DIRECTORY'S TICK (members entered,
   * rows rolled back, seats made one), no head going back. Where it flew, it is checkpointed at once (in the batch of the
   * follow-back's own records: the flight is no call a replay of its journal could make). False while the ground of its
   * body is not in: it is told at a later look, and nothing steps it meanwhile (it is held for its host). Switch
   * `hostGone.flyTo`.
   */
  private flyTo(h: HostedIsland, target: number): boolean {
    const island = h.island;
    const from = island.tick;
    while (island.tick < target) {
      if (this.islandWaits(h.id, island)) break;
      if (this.queuedInputs.size > 0) this.appliedQueued(h);
      if (!island.mustIntegrate()) {
        const before = island.tick;
        if (island.advanceTo(target).held) break;
        if (island.tick > before) continue;
      }
      if (island.step().held) break;
    }
    if (island.tick > from) {
      this.flownAgain.set(h.id, (this.flownAgain.get(h.id) ?? 0) + island.tick - from);
      h.carries = false;
      if (this.cadence !== null) this.writeCheckpoint(h);
      this.touched(h);
    }
    return island.tick >= target;
  }

  /**
   * A MEMBER OF A RESTORED ISLAND WHOSE ROW THE DIRECTORY HOLDS OUTSIDE THE ISLAND (after the island's last batch
   * it went passive, or onto another island): THE DIRECTORY'S DECISION STANDS, and the vessel goes to where its
   * row is. Into the island that holds the row when this host holds that island (by value, with its seats); into
   * the far set of the clock that paces it when the directory holds it, AT THE ROW'S STATE (what the store held
   * of the vessel is of the island's last batch: where it is, is the row's to say); nowhere when another holder
   * has it, or it is gone.
   */
  private toItsRow(h: HostedIsland, vesselId: string): void {
    const m = h.island.member(vesselId);
    if (!m) return;
    const row = this.u.vessels.get(vesselId);
    const seats = this.seatsOf(h.island, vesselId);
    const left = { bornTick: m.bornTick, revision: m.revision, pilot: m.pilot, attended: m.attended };
    const copy = this.clones.has(m.vessel);
    this.row(h, 'remove', h.island.tick, { vesselId, reason: 'left' });
    if (this.queuedInputs.size > 0) this.dropQueued(h, vesselId);
    const vessel = h.island.remove(vesselId, 'left');
    h.replan.delete(vesselId);
    if (!vessel || copy || !row || row.status === 'tombstone') return;
    if (row.islandId !== null) {
      const there = this.islands.get(row.islandId);
      if (!there || there === h || there.island.member(vesselId)) return;
      this.keepRetired(vesselId, h.island);
      this.arriving.set(vesselId, { vessel, bodyId: h.island.bodyId, tick: h.island.tick, member: { bornTick: left.bornTick, revision: left.revision, ...(left.pilot !== null ? { pilot: left.pilot } : {}), ...(left.attended ? { attended: true } : {}) }, seats });
      this.moveIn(there, vesselId, there.island.tick);
      return;
    }
    if (this.farObject(vesselId)) return;
    const clockId = row.clockId ?? this.u.live.id;
    const s = this.u.stateAt(row, row.headTick);
    if (s) {
      const about = this.u.system.stateRoot(row.bodyId, row.headTick / TPS);
      if (row.landed) {
        vessel.r = v3.sub(s.r, about.r);
        vessel.v = v3.sub(s.v, about.v);
      } else setFromCom(vessel, v3.sub(s.r, about.r), v3.sub(s.v, about.v));
    }
    this.keepRetired(vesselId, h.island);
    this.far(clockId).add(vessel, row.bodyId, row.headTick, { bornTick: left.bornTick, revision: left.revision, orbit: null, railsEvent: null, order: this.orderOf(vesselId) });
    this.home.set(vesselId, clockId);
    this.unwrittenFars.add(clockId);
    // (Its pilots stayed aboard while the directory holds it: their seats wait with it, as when it left its island.)
    if (seats.length > 0 && (row.status === 'attended' || row.status === 'cruising')) {
      this.carried.set(vesselId, { pilot: left.pilot, attended: left.attended, seats });
      this.putCarried(vesselId);
    }
  }

  /** An island the store held that the directory has closed since its last batch: its vessels go where their rows are (`toItsRow`), and the store lets go of it as when it closes. */
  private letGo(h: HostedIsland): void {
    for (const m of h.island.members.slice()) this.toItsRow(h, m.vessel.id);
    if (this.queuedInputs.size > 0) this.dropQueued(h, null);
    this.flushRun(h);
    h.island.dispose();
    this.islands.delete(h.id);
    this.islandsVersion++;
    this.neighbours.delete(h.id);
    this.closed(h);
    this.tell('islandClosed', h.id);
  }

  /** The members of a restored island that are copies made for it are known as such again (when its journal is replayed to its end). */
  private recloned(h: HostedIsland): void {
    for (const id of this.cloneIds.get(h.id) ?? []) {
      const m = h.island.member(id);
      if (m) this.clones.add(m.vessel);
    }
  }

  /** True while a terrain request of the island's own is in flight, or it holds for the ground of its body (the rule `run` steps by: 7.6, 5.6). Asking is the request. */
  private islandWaits(id: string, island: Island): boolean {
    island.terrainPending();
    if (island.terrainHeld()) return true;
    const policy = this.policy;
    if (policy.pending() === null) return false;
    if (policy.stateOf(`body:${id}`) === 'loading') return true;
    for (const m of island.members) if (policy.stateOf(`vessel:${m.vessel.id}`) === 'loading') return true;
    return false;
  }

  /** Apply the rows of a restored island's journal that are still to be replayed, as far as the ground allows. True when none is left. */
  private replayTail(h: HostedIsland): boolean {
    const tail = h.tail;
    if (!tail) return true;
    const waits = (island: Island): boolean => this.islandWaits(h.id, island);
    let done = 0;
    for (; done < tail.length; done++) {
      const row = tail[done]!;
      // (The steps the row made, an input row's implied steps among them and, under the cut, those of the landings
      // the rule implies before it (`fillByRule`): what the host that wrote them counted toward its next checkpoint.)
      const steps0 = h.island.counters.steps;
      const from = h.island.tick;
      const whole = replayRow(h.island, row, this.codec.resolver, waits, h.inexact === true);
      const steps = h.island.canonicalCut ? h.island.counters.steps - steps0 : row.kind === 'step' || row.kind === 'input' ? h.island.tick - from : 0;
      h.stepped += steps;
      // (What the island that wrote the rows carried for its next advance, this one carries: `HostedIsland.carries`.)
      if (row.kind === 'step' || row.kind === 'advance' || steps > 0) h.carries = false;
      if (row.kind === 'input' && whole && !((row.input as { tick?: number }).tick! > h.island.tick)) h.carries = true;
      if (!whole) break;
    }
    if (done < tail.length) {
      tail.splice(0, done);
      return false;
    }
    // THE LANDINGS THE RULE IMPLIES AFTER THE LAST ROW (F19's item 2: not written): the island that wrote the journal
    // stood where its batch says (`HostedIsland.stands`; a batch writes every open run of steps first, `writeAhead`,
    // so what lies between is rails by the rule); the restored one is brought there by the same rule, AND NO FURTHER:
    // the directory's record may stand ahead of it (a jump the host had not landed yet: F20 found the restore that
    // filled to the record skip the `jump` input the live host gave there, the long seeded scenario's seed 1).
    if (h.stands !== undefined && h.stands > h.island.tick && !fillByRule(h.island, h.stands, waits)) {
      tail.length = 0;
      return false;
    }
    delete h.stands;
    h.tail = null;
    this.settled(h);
    return true;
  }

  /**
   * A restored island stands at its durable tick (its journal is replayed to its end): the tick formation last
   * looked at is that tick less what the store says (`hostedDoc`); a neighbour list of which the store holds
   * nothing is the empty list of that look (`putNear`); its copies are known as copies again.
   */
  private settled(h: HostedIsland): void {
    if (h.lookLag !== undefined) {
      h.upkeepTick = h.lookLag < 0 ? -1 : h.island.tick - h.lookLag;
      delete h.lookLag;
    }
    if (!this.unlisted.delete(h.id) && h.upkeepTick >= 0 && !this.neighbours.has(h.id)) this.neighbours.set(h.id, { tick: h.upkeepTick, bodyId: h.island.bodyId, ids: [] });
    this.recloned(h);
  }

  /**
   * A FAR MEMBER, MADE AGAIN FROM WHAT IS WRITTEN (the lead's decision on review 1, finding 3: a far set is a
   * view of the vessels the host holds outside its islands and is rebuilt, exactly as `enter`, a hand-over and
   * an admission build it, through `FarSet.add`; there is no image of a far set). WHAT A FAR MEMBER IS, AND
   * WHERE EACH PART IS WRITTEN:
   *
   *   the vessel            `dyn`: by value, in the vessel codec, as it was when it came to be held (and again
   *                         when its tier changed). On a conic or at rest nothing of it moves but what is
   *                         derived: its position and velocity (the conic's, or its anchor's on the body, at
   *                         whatever tick it was last brought to: nothing decides by them, `farStateAt`) and
   *                         its age (the tick less `bornTick`: `fragments`, `Island.add`).
   *   the clock, the body,  `far/<id>`, written with the vessel and again when any of them changed (a sphere
   *   the conic and epoch,  crossing, the re-examination of a closed orbit, a pacing clock that changed): the
   *   the next event,       conic as the five values that make it, the event as it was computed.
   *   bornTick, revision,
   *   the order
   *   the tier              `far/<id>`: on rails, in the Reduced tier, or waiting at its entry for its run.
   *                         `FarSet.add` decides the tier by where the vessel is and by what the host
   *                         protects; here the store has decided it: the host answers `protect` as the tier
   *                         says, and gives the vessel to `add` at a place that is in the air, or not, as the
   *                         tier says, when its own origin is within its own length of the top of the air.
   *   a Reduced piece       its stored vessel is its state at the tick `far/<id>` names; `host/tick/<id>` is the
   *                         tick its own model has stepped it to since (written with every step, 2 Hz): it is
   *                         stepped there again here, by the same model from the same state, saying nothing.
   *   a pending fate        the directory's (`fateWatch`, the fate timers): the far set holds its own event.
   *
   * `arriving`: a vessel entered for a seat, or between two islands, that no island had taken in.
   */
  private restoreFar(id: string, doc: StoredValue, bytes: Uint8Array): { far: FarSet; object: FarObject } | null {
    const d = doc as [clockId: string, bodyId: string, kind: FarKind, tick: number, bornTick: number, revision: number, order: number, orbit: StoredValue, event: StoredValue, extra: StoredValue];
    const [clockId, bodyId, kind, tick, bornTick, revision, order] = d;
    const vessel = this.decode(bytes);
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    const orbit = d[7] === null ? null : orbitOfDoc(d[7]);
    const event = eventOfDoc(d[8]);
    if (kind === 'arriving') {
      const x = d[9] as { member: StoredValue; seats: StoredValue[] | null };
      const a: Arriving = { vessel, bodyId, tick, ...(x.member !== null ? { member: addOptionsOf(x.member) } : {}), ...(x.seats !== null ? { seats: x.seats.map(seatOfDoc) } : {}) };
      this.arriving.set(id, a);
      this.farWritten.set(id, { object: a, clockId: '', bodyId, kind, tick, steppedTick: tick, revision: 0, orbit: null, event: null });
      this.arrivingWritten++;
      return null;
    }
    const far = this.far(clockId);
    const free = vessel.hold === null;
    if (free && kind === 'rails' && orbit === null) throw new Error(`universe host: the far member "${id}" is on rails and the store holds no conic of it`);
    // THE MEMBER AS IT WAS HELD (`FarSet.adopt`, island-core's answer to request 10): every field as the store
    // gives it, nothing decided by where the vessel is or by what the host protects, the sink told nothing.
    const object = far.adopt(vessel, bodyId, { tier: kind === 'reduced' ? 'reduced' : 'rails', waiting: kind === 'waiting', orbit: free && kind === 'rails' ? orbit : null, railsEvent: free && kind === 'rails' ? event : null, reducedTick: tick, bornTick, revision, order });
    if (UniverseHost.kindOf(object) !== kind) throw new Error(`universe host: the far member "${id}" was written as ${kind} and is ${UniverseHost.kindOf(object)} when it is made again`);
    this.home.set(id, clockId);
    this.farWritten.set(id, { object, clockId, bodyId, kind, tick, steppedTick: object.reducedTick, revision: object.revision, orbit: object.orbit, event: object.railsEvent });
    return { far, object };
  }

  private inAir(bodyId: string, r: Vec3, ut: number): boolean {
    const atm = this.frames.base(bodyId).def.atmosphere;
    return atm !== null && atm !== undefined && this.frames.altitudeAt(bodyId, r, ut) < atm.simTop;
  }

  /**
   * The fate of a vessel the directory removes while the host holds it outside every island: the vessel BY VALUE
   * in its last state about its body, at an instant that state is of. At rest: where it stands (its body-fixed
   * anchor says so at any instant). On its conic: the conic's state at the tick of the removal, else at the tick
   * of the clock that paces it. In the Reduced tier: the state of its last step.
   */
  private farFate(at: { far: FarSet; object: FarObject; clockId: string }, reason: HostFate['reason'], tick: number | null): HostFate {
    const o = at.object;
    const v = o.vessel;
    if (v.hold === null && o.tier !== 'reduced' && o.orbit !== null) {
      const clock = this.u.clocks.get(at.clockId);
      const ut = (tick ?? (clock ? this.u.tickOf(clock) : o.reducedTick)) / TPS;
      const s = railsStateAt(o.orbit, ut);
      setFromCom(v, s.r, s.v);
      return this.fateOf(v, o.bodyId, v.r, reason, ut);
    }
    return this.fateOf(v, o.bodyId, v.r, reason, (o.tier === 'reduced' ? o.reducedTick : tick ?? o.reducedTick) / TPS);
  }

  private fateOf(vessel: Vessel, bodyId: string, r: Vec3, reason: HostFate['reason'], ut: number): HostFate {
    if (vessel.hold !== null && vessel.anchor !== null) {
      // Held on its body: the sub-point is the anchor's, whatever the instant.
      const f = v3.normalize(vessel.anchor.rFixed);
      return { vesselId: vessel.id, name: vessel.name, vessel, bodyId, ut, reason, latitude: Math.atan2(f.z, Math.hypot(f.x, f.y)), longitude: Math.atan2(f.y, f.x), from: 'outside' };
    }
    const fixed = quat.rotateInv(this.frames.orientAt(bodyId, ut), v3.normalize(r));
    return { vesselId: vessel.id, name: vessel.name, vessel, bodyId, ut, reason, latitude: Math.atan2(fixed.z, Math.hypot(fixed.x, fixed.y)), longitude: Math.atan2(fixed.y, fixed.x), from: 'outside' };
  }

  // ------------------------------------------------------------------------- vessels of the directory

  /** The crafts of a vessel as the directory stores them. */
  craftsOf(vessel: Vessel): Craft[] {
    const authority = isControllable(vessel);
    return vessel.crafts.map((c, i) => ({
      craftId: c.craftId,
      parent: c.parent,
      ownerId: this.ownerOf ? this.ownerOf(vessel, c.craftId) : c.ownerId,
      vehicleId: c.vehicleId,
      name: c.name,
      // Command AUTHORITY (the island's `controllable`: living crew in a command part, or remote avionics), which is
      // what tells a ship from debris for every tier (island-core, decision 24).
      command: authority && vessel.parts.some((p) => p.craft === i && p.modules.some((m) => m.type === 'command')),
      station: false,
      advanceLimit: null,
      abandonedBy: null,
      joinedTick: c.joinedTick,
    }));
  }

  /** The state of a vessel given in BCI of `bodyId` at `tick`, as a row holds it: at rest (latitude, longitude, altitude) or the centre of mass on its coast. */
  private rowState(vessel: Vessel, bodyId: string, r: Vec3, v: Vec3, tick: number): { landed: boolean; r: Vec3; v: Vec3 } {
    if (vessel.hold !== null) {
      const fixed = quat.rotateInv(this.frames.orientAt(bodyId, tick / TPS), r);
      const radius = v3.len(fixed);
      return { landed: true, r: { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - this.frames.info(bodyId).radius }, v: { x: 0, y: 0, z: 0 } };
    }
    const com = comStateOf(vessel);
    return { landed: false, r: v3.add(r, v3.sub(com.r, vessel.r)), v: v3.add(v, v3.sub(com.v, vessel.v)) };
  }

  private kindOf(vessel: Vessel, crafts: readonly Craft[]): NewVessel['kind'] {
    if (crafts.some((c) => c.command)) return crafts.length > 1 ? 'assembly' : 'ship';
    return vessel.hold !== null ? 'wreck' : 'debris';
  }

  /**
   * A vessel enters the universe by value, held by the directory: a row at `tick` and the vessel in the far
   * set of `clockId` (the clock that will pace it; default the live clock). `vessel` is given in BCI of
   * `bodyId`. A session then takes its seat with `Universe.attach`.
   */
  enter(vessel: Vessel, bodyId: string, tick: number, clockId: string = this.u.live.id, options: { seated?: boolean } = {}): VesselRec {
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    const crafts = this.craftsOf(vessel);
    // (`seated`: the craft a session is about to be seated in is its pilot's whether or not it has authority yet.)
    if (options.seated && !crafts.some((c) => c.command)) crafts[0]!.command = true;
    const s = this.rowState(vessel, bodyId, vessel.r, vessel.v, tick);
    const rec = this.u.addPassive({ id: vessel.id, kind: this.kindOf(vessel, crafts), crafts, tick, bodyId, landed: s.landed, r: s.r, v: s.v, radius: rowRadius(vessel), massKg: vessel.mp.mass }, clockId);
    this.orderOf(vessel.id);
    // `seated`: the vessel goes into the island of the seat exactly as it was given (no far set touches it between).
    if (options.seated) this.arriving.set(vessel.id, { vessel, bodyId, tick });
    else {
      this.far(clockId).add(vessel, bodyId, tick, { bornTick: tick, revision: 0, orbit: null, railsEvent: null, order: this.orderOf(vessel.id) });
      this.home.set(vessel.id, clockId);
    }
    this.settle();
    return rec;
  }

  /**
   * A row the host holds no vessel for yet (a universe restored from its store, a row entered at the directory
   * alone): the vessel is asked for (`HostOptions.materialise`) and held from here like every other. Null when
   * nothing is stored of it.
   */
  private load(rec: PortVessel): { far: FarSet; object: FarObject; clockId: string } | null {
    if (rec.status === 'tombstone') return null;
    const vessel = this.materialise?.(rec) ?? null;
    if (!vessel) return null;
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    const clockId = rec.clockId ?? this.u.live.id;
    const s = this.u.stateAt(rec, rec.headTick);
    if (s) {
      const about = this.u.system.stateRoot(rec.bodyId, rec.headTick / TPS);
      if (rec.landed) {
        vessel.r = v3.sub(s.r, about.r);
        vessel.v = v3.sub(s.v, about.v);
      } else setFromCom(vessel, v3.sub(s.r, about.r), v3.sub(s.v, about.v));
    }
    this.far(clockId).add(vessel, rec.bodyId, rec.headTick, { bornTick: rec.headTick, revision: 0, orbit: null, railsEvent: null, order: this.orderOf(rec.id) });
    this.home.set(rec.id, clockId);
    return this.farObject(rec.id);
  }

  /**
   * A vessel of a row of the directory that the host holds nowhere at this moment (it was taken out of its island
   * or its far set by value) is held again in the far set of `clockId`, given in BCI of `bodyId` at `tick`. For
   * the debug mutators of an in-process session (./sessionSupport.ts); nothing of the host itself calls it.
   */
  hold(vessel: Vessel, bodyId: string, tick: number, clockId: string, from: { bornTick: number; revision: number }): FarObject {
    const o = this.far(clockId).add(vessel, bodyId, tick, { bornTick: from.bornTick, revision: from.revision, orbit: null, railsEvent: null, order: this.orderOf(vessel.id) });
    this.home.set(vessel.id, clockId);
    return o;
  }

  /** The vessel `vesselId` wherever the host holds it: in an island or in a far set. Null when it is gone. */
  vesselOf(vesselId: string): { vessel: Vessel; islandId: string | null; bodyId: string } | null {
    for (const h of this.islands.values()) {
      const m = h.island.member(vesselId);
      if (m) return { vessel: m.vessel, islandId: h.id, bodyId: h.island.bodyId };
    }
    const at = this.farObject(vesselId);
    return at ? { vessel: at.object.vessel, islandId: null, bodyId: at.object.bodyId } : null;
  }

  /**
   * The hosted island that holds a member `vesselId`: the island the directory names as its holder; else THE
   * ISLAND THAT HOLDS THE VESSEL ITSELF (an island of its pacing clock holds the object, as a member or as an
   * Armed copy); else an island of another clock that holds a copy made for it by value (`clones`).
   *
   * (Builder F6; the island fuzzer's seeds 1268 and 1842. It was "the first island that holds a member of that
   * id": while the vessel passes from one island to another, a seat's island that merges into its neighbour in
   * the pass of the seat, its row names the island it is going to, and the first island found could be one of
   * ANOTHER clock holding a clone. `moveIn` then found "no vessel to move", the vessel stayed in the island that
   * closed and went back to the far set, and the directory counted it in an island that never held it. Switch
   * `host.itself`.)
   */
  islandOfMember(vesselId: string): HostedIsland | null {
    const rec = this.u.vessels.get(vesselId);
    if (rec && rec.islandId !== null) {
      const h = this.islands.get(rec.islandId);
      if (h && h.island.member(vesselId)) return h;
    }
    let copy: HostedIsland | null = null;
    for (const h of this.islands.values()) {
      const m = h.island.member(vesselId);
      if (!m) continue;
      if (!this.clones.has(m.vessel) || ruleOff('host.itself')) return h;
      copy ??= h;
    }
    return copy;
  }

  /** Which members of an island are copies made for it by value (the vessel itself is elsewhere), by id: for whoever checks the host against the directory. */
  clonesOf(islandId: string): string[] {
    return [...(this.cloneIds.get(islandId) ?? [])].sort(byId);
  }

  // ---------------------------------------------------------------------------------------- journal

  private flushRun(h: HostedIsland): void {
    h.unforced = false;
    if (h.stepRun === 0) return;
    // (Under the canonical cut the run says where it began: landings the rule implies may stand before it, `fillByRule`.)
    const from = h.island.tick - h.stepRun;
    h.stepRun = 0;
    this.row(h, 'step', h.island.tick, h.island.canonicalCut ? { from } : null, false);
  }

  /**
   * The epoch at which this host holds an island: every call it makes to the directory about the island states
   * it (6.1; review 1, finding 13). In one process the host holds what the directory's record says; a shard
   * states the epoch it was handed.
   */
  epochOf(islandId: string): number {
    return this.u.islands.get(islandId)?.epoch ?? 0;
  }

  private row(h: HostedIsland, kind: JournalRow['kind'], tick: number, input: unknown, flush = true, bytes?: Uint8Array): void {
    // PER INPUT ONLY THE INPUT (builder F7, D93). The steps since the island's last row are a row of their own
    // (`flushRun`) before any row but an INPUT'S: an input row holds the tick the island stood at when it was given,
    // so it says itself how far the island was stepped before it (`replayRow` steps there, then applies it). A
    // lobby that steers wrote a `step` row before every input.
    // (Not after a step the island's state did not force, under the cut: `unforced`, `step`.)
    if (flush && kind === 'input' && tick === h.island.tick && !h.unforced && !ruleOff('journal.inputSteps')) h.stepRun = 0;
    else if (flush) this.flushRun(h);
    const epoch = this.u.islands.get(h.id)?.epoch ?? 0;
    // (`seq`: the row's place in the island's journal, from 0 without gaps: a restart replays the rows from its checkpoint's on.)
    const row: JournalRow = bytes ? { islandId: h.id, epoch, kind, tick, input, seq: h.seq++, bytes } : { islandId: h.id, epoch, kind, tick, input, seq: h.seq++ };
    // (A member the host takes out is no longer a copy of this island.)
    if (kind === 'remove') this.cloneOf(h.id, (input as { vesselId: string }).vesselId, false);
    // (An input applied where the island stands may bring forward what was queued for its tick: `HostedIsland.carries`.)
    if (kind === 'input' && !((input as { tick?: number }).tick! > h.island.tick)) h.carries = true;
    if (this.cadence !== null) {
      h.journalBytes += rowBytes(row);
      this.unwrittenIslands.add(h);
    }
    if (this.retainJournal) h.journal.push(row);
    this.u.write({ kind: 'journal', row });
    if (this.taps.length > 0) this.tell('journal', h.id, row);
  }

  /**
   * AN INPUT THE HOST GIVES AN ISLAND: its journal row (holding `kept`, the caller's own copy where the caller may
   * change the input afterwards), the island's call, and THE ISLAND'S ANSWER TOLD to the taps before anything the call
   * made is (`HostListener.inputTaken`: what a stream carries is what the island took, request universe-directory-43).
   * Every input the host journals is given here; the caller absorbs the receipt's report.
   */
  giveInput(h: HostedIsland, input: IslandInput, kept: IslandInput = input): InputReceipt {
    this.row(h, 'input', h.island.tick, kept);
    const receipt = h.island.applyInput(input);
    if (this.takenAfterOps) this.takenAfterOps.push([h.id, input, receipt]);
    else this.tell('inputTaken', h.id, input, receipt);
    return receipt;
  }

  /** A row of an island's journal for a call its caller makes on the island itself (the debug mutators of an in-process session, ./sessionSupport.ts): written as the host writes its own. */
  journalRow(h: HostedIsland, kind: Exclude<JournalRow['kind'], 'add'>, input: unknown): void {
    this.row(h, kind, h.island.tick, input);
  }

  /** An island its caller made anew under an id the host holds (the debug mutators of an in-process session): the host holds it from here, and the empty island is its checkpoint. */
  adopt(h: HostedIsland): void {
    this.islands.set(h.id, h);
    if (this.cadence === null) return;
    this.writeCheckpoint(h);
    this.touched(h);
  }

  /** The `add` row of a vessel its caller puts into an island itself: the vessel by value as it is now, and the options of the call. */
  journalAdd(h: HostedIsland, vessel: Vessel, options: AddOptions, retired: readonly string[] = []): void {
    // (The age of a member is the island's to say, from the tick it came into being: `Island.add` sets it so in the
    // call that follows. A vessel that comes out of a far set carries whatever age it was last stamped with: the row
    // holds the vessel as the island will hold it, not that.)
    vessel.age = (h.island.tick - (options.bornTick ?? h.island.tick)) / TPS;
    // (`retired`: the vessel ids the island retires with this member, `add`: part of the call, so a replay repeats it.)
    const doc = addDoc(vessel.id, options);
    this.row(h, 'add', h.island.tick, retired.length > 0 ? { ...(doc as { [key: string]: StoredValue }), retired: [...retired] } : doc, true, this.encode(vessel));
  }

  /**
   * A vessel enters an island. `retired`: THE VESSEL IDS THAT WERE RETIRED WHERE IT COMES FROM (request
   * universe-directory-32, section 3; `Island.retire`, contact-docking's 34b19d7b). An island retires the id of a
   * piece a weld ended and never issues it again; a vessel that holds such a piece's parts and changes islands
   * took none of that with it, and a part of it that roots a piece in the island it enters was issued the id the
   * weld ended (the directory refuses the birth, `lineage.bornInIsland`: the piece then has no row). So the ids
   * travel with the vessel: from island to island the source island's (`moveIn`), across a stay outside the
   * islands beside the vessel (`retiredWith`). Those the island has not retired yet are written in the `add` row
   * and retired after the call: a replay, a restored host and a migrated island repeat it. Nothing new for a
   * replica: an `add` costs every session aboard the island anew, whose bytes hold them.
   */
  private add(h: HostedIsland, vessel: Vessel, options: AddOptions, retired: readonly string[] = []): IslandMember {
    let fresh: string[] = [];
    if (retired.length > 0) {
      const have = new Set(h.island.retiredIds());
      fresh = retired.filter((id) => !have.has(id));
    }
    this.journalAdd(h, vessel, options, fresh);
    // (A copy made for an island of another clock leaves the vessel itself where it is.)
    if (!this.clones.has(vessel)) this.home.delete(vessel.id);
    else this.cloneOf(h.id, vessel.id, true);
    const member = h.island.add(vessel, options);
    if (fresh.length > 0) h.island.retire(fresh);
    return member;
  }

  /** A member leaves its island for a stay outside every island: what that island has retired goes with it (`add`), written with the host's own documents. */
  private keepRetired(vesselId: string, island: Island): void {
    const ids = island.retiredIds();
    if (ids.length === 0) return;
    const kept = [...new Set([...(this.retiredWith.get(vesselId) ?? []), ...ids])].sort(byId);
    this.retiredWith.set(vesselId, kept);
    this.put('host', `retired/${vesselId}`, kept);
  }

  /** What was retired where a vessel that stayed outside the islands came from; `taken`: it enters an island as itself, and they are that island's from here. */
  private retiredOf(vesselId: string, taken: boolean): readonly string[] {
    const ids = this.retiredWith.get(vesselId);
    if (!ids) return [];
    if (taken) {
      this.retiredWith.delete(vesselId);
      this.put('host', `retired/${vesselId}`, null);
    }
    return ids;
  }

  /** Which members of an island are copies made for it (`clones`), kept by id beside the WeakSet: the `hosted` document lists them. */
  private cloneOf(islandId: string, vesselId: string, on: boolean): void {
    let ids = this.cloneIds.get(islandId);
    if (on) {
      if (!ids) this.cloneIds.set(islandId, (ids = new Set()));
      ids.add(vesselId);
    } else if (ids?.delete(vesselId) && ids.size === 0) this.cloneIds.delete(islandId);
  }

  /** A checkpoint of an island: its bytes and where its journal stood (`replayJournal` goes on from there). */
  checkpoint(islandId: string): { bytes: Uint8Array; journalIndex: number; tick: number } | null {
    const h = this.islands.get(islandId);
    if (!h) return null;
    this.flushRun(h);
    return { bytes: h.island.encode(), journalIndex: h.journal.length, tick: h.island.tick };
  }

  /** The journal rows of an island from `fromIndex` on (pending steps written first). */
  journalOf(islandId: string, fromIndex = 0): JournalRow[] {
    const h = this.islands.get(islandId);
    if (!h) return [];
    this.flushRun(h);
    return h.journal.slice(fromIndex);
  }

  /**
   * The island as a session's seat and view hold it: every call that changes it is journaled (`applyInput`,
   * `settle`, `refreshMargins`); everything else is the island's own.
   */
  journaled(islandId: string): Island | null {
    const h = this.islands.get(islandId);
    if (!h) return null;
    const journaled = new Map<string | symbol, unknown>();
    journaled.set('applyInput', (input: IslandInput): InputReceipt => {
      // (The row keeps the controls as they were given: the caller's object is its own to change afterwards.)
      const kept = input.kind === 'controls' && this.retainJournal ? { ...input, controls: { ...input.controls, translate: { ...input.controls.translate } }, sasHold: input.sasHold ? { ...input.sasHold } : null } : input;
      return this.giveInput(h, input, kept);
    });
    journaled.set('settle', (vesselId: string): void => {
      // AN ISLAND INPUT SINCE ISLAND CODEC VERSION 6 (request universe-directory-41): stamped as the host's other inputs,
      // journaled as an 'input' row and replayed as every input (a stored row 'settle' still replays: `replayRow`).
      const input: IslandInput = { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: this.u.nextInputSeq(h.id) ?? 0, kind: 'settle', vesselId };
      const receipt = this.giveInput(h, input);
      if (receipt.report) this.absorb(h, receipt.report);
    });
    journaled.set('refreshMargins', (): void => {
      this.row(h, 'margins', h.island.tick, null);
      h.island.refreshMargins();
    });
    let boundTo = h.island;
    const bound = new Map<string | symbol, unknown>();
    return new Proxy(h.island, {
      get: (_target, prop) => {
        const known = journaled.get(prop);
        if (known !== undefined) return known;
        const target = h.island;
        if (target !== boundTo) {
          bound.clear();
          boundTo = target;
        }
        const kept = bound.get(prop);
        if (kept !== undefined) return kept;
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const fn = (value as (...args: unknown[]) => unknown).bind(target);
        bound.set(prop, fn);
        return fn;
      },
      set: (_target, prop, value) => Reflect.set(h.island, prop, value, h.island),
    });
  }

  // ------------------------------------------------------------------------------------ the effects

  /** What the far sets said since the last call (events, fates, ships that need a run) reaches the directory and the listener, in order. */
  private farSaid(): void {
    for (let guard = 0; guard < 64 && this.deferredCalls.length > 0; guard++) {
      const calls = this.deferredCalls.splice(0);
      for (const call of calls) call();
      this.drain();
    }
  }

  /**
   * What an input of a seat that was applied at once did (a staging command's splits and events), given by
   * whoever applied it through `journaled(islandId).applyInput`: the directory learns of the vessels born.
   */
  took(islandId: string, report: AdvanceReport): void {
    const h = this.islands.get(islandId);
    if (!h) return;
    this.absorb(h, report);
    this.settle();
  }

  /** The objects of a clock that has no island to step them with: brought to `tick` (a session whose pilot's vessel is gone goes on with its clock). */
  tickFar(clockId: string, tick: number, rails: boolean): void {
    const far = this.far(clockId);
    // (An object that waits for its body holds the clock that paces it: 5.6, rule 6.)
    if (far.terrainHeld()) return;
    if (rails) far.advanceTo(tick);
    else far.step(tick);
    this.clockDriver?.(clockId, tick);
    this.farSaid();
    far.stampAges(tick);
    if (rails || tick % CONTROL_TICK_STEPS === 0) {
      this.reportFar(clockId, tick);
      far.compact();
    }
    this.settle();
  }

  /** Tell the directory what the far sets and the islands said, run its timers, and carry out what it decided. */
  settle(): void {
    // A VESSEL THAT WAITS TO MOVE INTO ITS ISLAND (`moveIn`) IS MOVED IN BY ANY LOOK OF THE HOST, THIS ONE INCLUDED
    // (request universe-directory-18): whoever holds its clock while the craft is outside its island, and makes no
    // step meanwhile, gives the host its turn here, and finds the craft in its island when the body is in.
    if (this.movingIn.size > 0 && !this.restoring) this.moveInWaiting();
    // (The islands of a host that was gone, restored here: the directory is told where they stand before anything else is said of them.)
    if (this.following !== null && !this.restoring) this.followBack();
    if (this.committedAgain !== null && !this.restoring) this.sayCommitted();
    // NOTHING PER STEP THAT IS NOT NEEDED PER STEP (request session-switch-2): this is called after every step of
    // every island. Nothing was said, no timer is due, the directory decided nothing: there is nothing to carry out
    // (the loop below would take an empty list, find no timer and drain nothing).
    if (this.deferredCalls.length === 0 && this.u.effects.length === 0 && !this.u.timersDue()) return;
    for (let guard = 0; guard < 1024; guard++) {
      const calls = this.deferredCalls.splice(0);
      for (const call of calls) call();
      this.u.run();
      const drained = this.drain();
      if (calls.length === 0 && !drained && this.deferredCalls.length === 0) return;
    }
    throw new Error('universe host: the effects of the directory did not settle');
  }

  /** Carry out everything the directory has decided since the last call, in order. True when there was anything. */
  drain(): boolean {
    if (this.draining) return false;
    this.draining = true;
    let any = false;
    try {
      for (;;) {
        const effects = this.u.drainEffects();
        if (effects.length === 0) break;
        any = true;
        for (const e of effects) this.exec(e);
      }
    } finally {
      this.draining = false;
    }
    return any;
  }

  /** The body whose ground a hand-over of this effect passes between an island and a far set (`handingOver`); null when the effect hands nothing over. */
  private handOverBody(e: Effect): string | null {
    switch (e.kind) {
      case 'islandInput':
        return e.input.kind === 'remove' ? this.islands.get(e.islandId)?.island.bodyId ?? null : null;
      case 'islandClosed':
        return this.islands.get(e.islandId)?.island.bodyId ?? null;
      case 'handover':
        return (e.from.kind === 'island' ? this.islands.get(e.from.islandId)?.island.bodyId : undefined) ?? this.farObject(e.vesselId)?.object.bodyId ?? null;
      case 'absorbed':
        return this.farObject(e.vesselId)?.object.bodyId ?? null;
      case 'islandOpen':
        for (const id of e.vesselIds) {
          const bodyId = this.farObject(id)?.object.bodyId ?? this.islandOfMember(id)?.island.bodyId;
          if (bodyId !== undefined) return bodyId;
        }
        return null;
      default:
        return null;
    }
  }

  private exec(e: Effect): void {
    const bodyId = this.handOverBody(e);
    if (bodyId === null) this.carryOut(e);
    else this.handingOver(bodyId, () => this.carryOut(e));
  }

  private carryOut(e: Effect): void {
    const u = this.u;
    switch (e.kind) {
      case 'islandOpen': {
        const rec = u.islands.get(e.islandId);
        const clock = u.clocks.get(e.clockId);
        // The body of the island is the body its first vessel is about where the host holds it.
        let bodyId = rec?.bodyId ?? u.system.rootId;
        for (const id of e.vesselIds) {
          const arriving = this.arriving.get(id);
          if (arriving) {
            bodyId = arriving.bodyId;
            break;
          }
          const at = this.farObject(id);
          if (at) {
            at.far.sync(at.object, e.tick);
            bodyId = at.object.bodyId;
            break;
          }
          const from = this.islandOfMember(id);
          if (from) {
            bodyId = from.island.bodyId;
            break;
          }
        }
        if (rec) u.islandBody(e.islandId, bodyId);
        const island = createIsland(this.islandDeps, { id: e.islandId, tick: e.tick, bodyId, rate: clock ? Math.min(clock.rate, u.rules.time.physicsWarpMax) : 1 });
        island.recordOps = this.recordOps;
        island.canonicalCut = this.cut;
        const h: HostedIsland = { id: e.islandId, island, clockId: e.clockId, journal: [], replan: new Set(), stepRun: 0, opSeq: 0, behind: false, upkeepTick: -1, terrainWait: false, terrainHold: false, terrainText: null, seq: 0, order: this.opened++, checkpointTick: e.tick, journalBytes: 0, stepped: 0, tail: null };
        this.islands.set(h.id, h);
        this.islandsVersion++;
        // THE ISLAND'S FIRST CHECKPOINT is the empty island: every vessel enters it by an `add` row, by value, so
        // its journal from row 0 on is the whole island (a restart needs nothing else of how it came to be).
        if (this.cadence !== null) {
          this.writeCheckpoint(h);
          this.putIds();
          this.touched(h);
        }
        for (const id of e.vesselIds) this.moveIn(h, id, e.tick);
        island.refreshMargins();
        this.row(h, 'margins', island.tick, null);
        this.tell('islandOpened', h.id, h.clockId, e.reason);
        return;
      }
      case 'islandClosed': {
        const h = this.islands.get(e.islandId);
        if (!h) return;
        // What is still in it are copies whose release the dissolved island was not told of: they go back as they came.
        for (const m of h.island.members.slice()) this.giveBack(h, m.vessel.id);
        // (The island's queue goes with the island: what it still holds of its pilots' inputs is never applied.)
        if (this.queuedInputs.size > 0) this.dropQueued(h, null);
        this.flushRun(h);
        // Let go: the island gives back the body and the discs it held (island-core 5.6, rule 5).
        h.island.dispose();
        this.islands.delete(h.id);
        this.islandsVersion++;
        this.neighbours.delete(h.id);
        this.closed(h);
        this.tell('islandClosed', h.id);
        return;
      }
      case 'handover': {
        if (e.to.kind === 'island') {
          const h = this.islands.get(e.to.islandId);
          // (At `islandOpen` the island does not exist yet: its vessels move in there.)
          if (h && !h.island.member(e.vesselId)) this.moveIn(h, e.vesselId, e.tick);
          else if (h) this.committed(h, e.vesselId);
          return;
        }
        const from = e.from.kind === 'island' ? this.islands.get(e.from.islandId) : null;
        if (from && from.island.member(e.vesselId)) {
          this.carry(from.island, e.vesselId);
          this.moveOut(from, e.vesselId);
        }
        return;
      }
      case 'admit': {
        const h = this.islands.get(e.islandId);
        if (h) this.admitCopy(h, e.vesselId, e.admittedFromHead);
        return;
      }
      case 'absorbed': {
        const h = this.islands.get(e.islandId);
        if (h && !h.island.member(e.vesselId)) this.moveIn(h, e.vesselId, e.tick);
        return;
      }
      case 'reduced': {
        // From an island: the hand-over put it in the far set, which flies debris in the air in its Reduced tier.
        // A passive vessel whose fate began: its far set brings it to the tick, and flies it from its own event.
        const at = this.farObject(e.vesselId);
        if (at) {
          this.rehome(e.vesselId, e.clockId);
          const now = this.farObject(e.vesselId);
          if (now) now.far.sync(now.object, e.tick);
        }
        return;
      }
      case 'paced': {
        if (e.clockId !== null) this.rehome(e.vesselId, e.clockId);
        return;
      }
      case 'islandInput': {
        const h = this.islands.get(e.islandId);
        if (!h) return;
        const input = e.input;
        if (input.kind === 'remove') {
          // (Reading the member brings an Armed one to the tick: the vessel that leaves is the vessel of this tick.)
          const m = h.island.member(input.vesselId);
          if (!m) {
            // (It never came: a vessel that waited to move into this island, `moveIn`, waits for it no longer.)
            if (this.movingIn.get(input.vesselId)?.islandId === h.id) {
              this.movingIn.delete(input.vesselId);
              this.putMovingIn(input.vesselId);
            }
            return;
          }
          const left = { vessel: m.vessel, bornTick: m.bornTick, revision: m.revision, orbit: m.orbit, railsEvent: m.railsEvent, pilot: m.pilot, attended: m.attended, seats: this.seatsOf(h.island, input.vesselId) };
          const receipt = this.giveInput(h, input);
          if (receipt.report) this.absorb(h, receipt.report);
          h.replan.delete(input.vesselId);
          this.cloneOf(h.id, input.vesselId, false);
          // The row is still there: the vessel only left THIS island (a copy denied or released, a vessel that
          // moves to another clock). The vessel itself goes back to the far set of the clock that paces it; a
          // copy made for this island is dropped. A row that is gone is a vessel that is gone.
          const row = u.vessels.get(input.vesselId);
          // The row is gone: the directory removed the vessel by a rule of its own (an expired fragment, `lost`, a
          // roll-back, a recovery). What left is kept for the `removed` effect that follows: the fate carries it.
          if (!row && !this.clones.has(left.vessel)) this.departed.set(input.vesselId, { vessel: left.vessel, bodyId: h.island.bodyId, ut: h.island.ut });
          const next = row && row.islandId !== null && row.islandId !== h.id ? u.islands.get(row.islandId) : null;
          // THE VESSEL ITSELF IS IN THE ISLAND ITS ROW NAMES ALREADY: a copy that an island of another clock committed
          // is the vessel from there (`committed`), and what left here is the object an island of the clock that
          // paced it held as a copy (`claims.dropCopies`). It is nobody's: it goes nowhere.
          const elsewhere = next !== null && next !== undefined && !!this.islands.get(next.id)?.island.member(input.vesselId);
          if (elsewhere) {
            // (Nothing more: neither on its way nor back to a far set.)
          } else if (row && next && next.lastReportTick === h.island.tick && !this.clones.has(left.vessel) && (row.status === 'attended' || row.status === 'unattended')) {
            // ON ITS WAY TO ANOTHER ISLAND AT THIS VERY TICK (a fork, a jump onto a clock of this tick): by value, exactly
            // as it is. No far set touches it between: a member under thrust stays integrated, its engines, its
            // attitude and its timers go on to the tick, and the pilots aboard keep their seats and what they latched.
            // (The tick the other island STANDS at, as it last said: after a fork that jumps in the same request the
            // directory holds the new island at the tick of the jump already, and it opens at this one. Its pilot
            // lands seated: `land`.)
            this.keepRetired(input.vesselId, h.island);
            this.arriving.set(input.vesselId, {
              vessel: left.vessel,
              bodyId: h.island.bodyId,
              tick: h.island.tick,
              member: { bornTick: left.bornTick, revision: left.revision, conic: left.orbit ? { orbit: left.orbit, event: left.railsEvent } : undefined, ...(left.pilot !== null ? { pilot: left.pilot } : {}), ...(left.attended ? { attended: true } : {}) },
              seats: left.seats,
            });
          } else if (row && !this.clones.has(left.vessel) && !this.farObject(input.vesselId)) {
            const clockId = row.clockId ?? (row.status === 'passive' ? u.live.id : h.clockId);
            this.keepRetired(input.vesselId, h.island);
            this.far(clockId).add(left.vessel, h.island.bodyId, h.island.tick, { bornTick: left.bornTick, revision: left.revision, orbit: left.orbit, railsEvent: left.railsEvent, order: this.orderOf(input.vesselId) });
            this.home.set(input.vesselId, clockId);
            // On its way to an island that stands at ANOTHER tick (a jump onto a clock): its pilots stay aboard.
            if (left.seats.length > 0 && (row.status === 'attended' || row.status === 'cruising')) {
              this.carried.set(input.vesselId, { pilot: left.pilot, attended: left.attended, seats: left.seats });
              this.putCarried(input.vesselId);
            }
          }
          h.island.refreshMargins();
          this.row(h, 'margins', h.island.tick, null);
          return;
        }
        if (input.kind === 'reservation' && !h.island.member(input.vesselId)) return;
        // (An input for a vessel that is still on its way into this island, `moveIn`: given when the vessel is in.)
        if (this.movingIn.size > 0) {
          const named = (input as { vesselId?: string }).vesselId;
          const waiting = named !== undefined ? this.movingIn.get(named) : undefined;
          if (waiting && waiting.islandId === h.id && !h.island.member(named!)) {
            waiting.inputs.push(input);
            this.putMovingIn(named!);
            return;
          }
        }
        const receipt = this.giveInput(h, input);
        if (receipt.report) this.absorb(h, receipt.report);
        // (A helm that changes hands: what its pilot was told is queued for later is never applied, `dropUnhelmed`.)
        if ((input.kind === 'seat' || input.kind === 'helm') && this.queuedInputs.size > 0) this.dropUnhelmed(h, input);
        return;
      }
      case 'clearing': {
        const h = this.islands.get(e.islandId);
        if (!h || !h.island.member(e.a) || !h.island.member(e.b)) return;
        // (An island input since island codec version 6, request universe-directory-41, as `settle`: an 'input' row.)
        const input: IslandInput = { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: this.u.nextInputSeq(h.id) ?? 0, kind: 'clearing', a: e.a, b: e.b, on: e.on, sinceTick: e.tick };
        const receipt = this.giveInput(h, input);
        if (receipt.report) this.absorb(h, receipt.report);
        this.tell('effect', e);
        return;
      }
      case 'relocate': {
        // U5 AT THE TIMEOUT (lead decision D-U5): the later arrival is moved to clearance. The island's own `pose`
        // operation carries it: stamped at the island's tick, journaled as applied (a replay makes the same move)
        // and reported with the island's operations (a replica is sent it as an `islandOp`). A pose correction is
        // bounded (`POSE_CORRECTION_MAX_DISTANCE`, `_SPEED`): a longer move is made in equal parts, all at this tick.
        const h = this.islands.get(e.islandId);
        const m = h?.island.member(e.vesselId);
        if (!h || !m) return;
        const parts = Math.max(1, Math.ceil(v3.len(e.dr) / POSE_CORRECTION_MAX_DISTANCE), Math.ceil(v3.len(e.dv) / POSE_CORRECTION_MAX_SPEED));
        const r0 = v3.clone(m.vessel.r);
        const v0 = v3.clone(m.vessel.v);
        // (An operation applied between two advances is in no report of the island: its caller reports it, with the stamp it was applied at.)
        const applied: AppliedOp[] = [];
        for (let k = 1; k <= parts; k++) {
          const now = h.island.member(e.vesselId)!;
          const pose = this.canonicalPose({ op: 'pose', slot: now.slot, r: v3.addScaled(r0, e.dr, k / parts), v: v3.addScaled(v0, e.dv, k / parts), q: { ...now.vessel.q }, w: v3.clone(now.vessel.w) });
          this.row(h, 'pose', h.island.tick, { vesselId: e.vesselId, r: pose.r, v: pose.v, q: pose.q, w: pose.w });
          applied.push({ tick: h.island.tick, vesselId: e.vesselId, body: pose, checksum: h.island.applyOp(pose) });
        }
        this.tell('ops', h.id, applied);
        h.replan.add(e.vesselId);
        this.tell('effect', e);
        return;
      }
      case 'removed': {
        const known = this.fates.get(e.vesselId);
        this.fates.delete(e.vesselId);
        let fate = known ?? null;
        const h = this.islandOfMember(e.vesselId);
        if (h) {
          const m = h.island.member(e.vesselId)!;
          const s = h.island.stateOf(e.vesselId)!;
          fate ??= this.fateOf(m.vessel, h.island.bodyId, s.r, e.reason, h.island.ut);
          this.row(h, 'remove', h.island.tick, { vesselId: e.vesselId, reason: 'removed' });
          if (this.queuedInputs.size > 0) this.dropQueued(h, e.vesselId);
          h.island.remove(e.vesselId, 'removed');
        }
        const left = this.departed.get(e.vesselId);
        if (left) {
          this.departed.delete(e.vesselId);
          fate ??= { ...this.fateOf(left.vessel, left.bodyId, left.vessel.r, e.reason, left.ut), from: 'island' };
        }
        const at = this.farObject(e.vesselId);
        if (at) {
          fate ??= this.farFate(at, e.reason, e.tick);
          // (Gone, and what the set held of an away body for it is let go now: a set whose clock stands is not compacted.)
          at.far.discard(at.object);
        }
        this.forget(e.vesselId, fate ?? { vesselId: e.vesselId, name: e.vesselId, vessel: null, bodyId: u.system.rootId, ut: (e.tick ?? u.liveTick()) / TPS, reason: e.reason, latitude: 0, longitude: 0, from: 'outside' });
        this.tell('effect', e);
        return;
      }
      case 'seat': {
        // A seat that ended while the directory held the vessel (a leave, a grace that ran out at warp) does not wait for it.
        if (e.vesselId === null) {
          for (const [id, kept] of [...this.carried]) {
            kept.seats = kept.seats.filter((s) => s.accountId !== e.accountId);
            if (kept.seats.length === 0) this.carried.delete(id);
            this.putCarried(id);
          }
        } else if (!this.islandOfMember(e.vesselId) && !ruleOff('host.cruisingSeat')) {
          // A SEAT TAKEN IN A VESSEL THE DIRECTORY HOLDS: an owner who attaches to her parked ship ON A CLOCK THAT RUNS
          // ABOVE THE PHYSICS WARP is seated in a ship that cruises, and no island is opened for it (U8b (ii)). She is
          // aboard from here: her seat waits with the vessel like the seats of a ship that went cruising with its
          // pilots (`carried`), and is taken in the island the vessel enters when its clock comes down (`moveIn`).
          // The first aboard is at the helm, the controls neutral. (Found by the island fuzzer's seeds 2124 and 2818:
          // the vessel entered its island without her, "seated in s2 and not at a seat of it".)
          const kept = this.carried.get(e.vesselId) ?? { pilot: null, attended: false, seats: [] };
          if (!kept.seats.some((s) => s.accountId === e.accountId)) {
            const helm = kept.pilot === null;
            // A SEAT NAMES ITS CRAFT AND IS GIVEN IN THAT CRAFT (review 3, finding 4; request -55, F4): the craft the directory
            // chose for her (`PilotRec.seatCraft`). Naming none, the island seated her in the craft of the vessel's helm -
            // another pilot's, whose commands of his craft she then gave.
            const craftId = ruleOff('seat.queuedTravels') ? undefined : u.pilots.get(e.accountId)?.seatCraft;
            kept.seats.push({ accountId: e.accountId, helm, controls: { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } }, sasHold: null, reference: 'surface', ...(craftId !== undefined ? { craftId } : {}) });
            if (helm) kept.pilot = e.accountId;
            kept.attended = true;
            this.carried.set(e.vesselId, kept);
            this.putCarried(e.vesselId);
          }
        }
        // (A seat taken in an island the deferred lane flew ahead of its clock, A SEAT ENDS A FATE'S UNATTENDED RUN,
        // needs no word of the host: the directory's record of an un-paced run follows its island at every report,
        // `islands.reportIsland`, and the pilot's clock is anchored at the record.)
        this.tell('effect', e);
        return;
      }
      case 'padWarm':
        // A PAD WHOSE GROUND IS TO BE MADE READY (request universe-directory-45): asked of `HostOptions.warmPad` at every pass (`warmPads`).
        this.warming.set(`${e.siteId}/${e.padId}`, e);
        this.tell('effect', e);
        return;
      default:
        this.tell('effect', e);
    }
  }

  /**
   * THE PADS WHOSE GROUND IS MADE READY, ASKED ONCE A PASS BEFORE THE ISLANDS FLY (request universe-directory-45, way (a)):
   * each is asked of `HostOptions.warmPad` (absent: warm at once) and, when it answers warm, the directory is told
   * (`padWarm`: it seats the launch booked on it, and the settle that follows builds the craft on the warm ground). The
   * list is the host's own and is not kept: a directory restored from its store tells it again (`pads.tellWarming`).
   */
  private warmPads(): void {
    for (const [key, pad] of [...this.warming].sort((a, b) => byId(a[0], b[0]))) {
      const warm = this.warmPad ? this.warmPad({ siteId: pad.siteId, padId: pad.padId, bodyId: pad.bodyId, latitude: pad.latitude, longitude: pad.longitude, altitude: pad.altitude }) : true;
      if (!warm) continue;
      this.warming.delete(key);
      this.u.padWarm(key);
    }
    this.settle();
  }

  private forget(vesselId: string, fate: HostFate): void {
    this.home.delete(vesselId);
    this.carried.delete(vesselId);
    this.putCarried(vesselId);
    if (this.retiredWith.size > 0) this.retiredOf(vesselId, true);
    // (Its place in the order of arrivals goes with it from a host that writes it ahead: an id is never issued again.)
    if (this.cadence !== null && this.orders.delete(vesselId)) this.put('host', `order/${vesselId}`, null);
    this.policy.drop(`vessel:${vesselId}`);
    this.tell('gone', fate);
  }

  /** The store lets go of an island this host no longer holds: its checkpoint and its journal, and what the host kept beside it. */
  private closed(h: HostedIsland): void {
    this.unwrittenIslands.delete(h);
    this.cloneIds.delete(h.id);
    if (this.cadence === null) return;
    this.u.write({ kind: 'checkpoint', checkpoint: { islandId: h.id, epoch: this.epochOf(h.id), tick: h.island.tick, journalSeq: h.seq, bytes: null, host: null } });
    this.put('hosted', h.id, null);
    this.put('host', `near/${h.id}`, null);
  }

  /** Move the far object of a vessel to the far set of another clock (its pacing clock changed). */
  private rehome(vesselId: string, clockId: string): void {
    const at = this.farObject(vesselId);
    if (!at || at.clockId === clockId) return;
    const o = at.object;
    const to = this.far(clockId);
    if (o.ground && !o.removed && !ruleOff('host.rehomeHold')) {
      // AN OBJECT WITHIN REACH OF THE GROUND OF AN AWAY BODY TAKES ITS HOLD WITH IT (5.6; found with the session
      // switch's review 1, finding 1): the set it leaves held the body FOR IT, and the set it enters must hold it.
      // Moved by hand it left its hold behind and had none where it went: it waited there for a body nobody had
      // asked for, for good. The set it enters takes it by value and asks first; the set it leaves lets go after
      // (two holders of one body: the body is not given back in between, nor read again).
      to.adopt(o.vessel, o.bodyId, { tier: o.tier, waiting: o.waiting, orbit: o.orbit, railsEvent: o.railsEvent, reducedTick: o.reducedTick, bornTick: o.bornTick, revision: o.revision, order: o.order });
      at.far.discard(o);
      at.far.objects.splice(at.far.objects.indexOf(o), 1);
      this.home.set(vesselId, clockId);
      return;
    }
    at.far.objects.splice(at.far.objects.indexOf(o), 1);
    let i = to.objects.length;
    while (i > 0 && to.objects[i - 1]!.order > o.order) i--;
    to.objects.splice(i, 0, o);
    this.home.set(vesselId, clockId);
  }

  /** A vessel the directory handed to an island enters it by value, from the island or the far set that held it. */
  private moveIn(h: HostedIsland, vesselId: string, tick: number): void {
    const island = h.island;
    if (island.member(vesselId)) return;
    const holding = this.islandOfMember(vesselId);
    // (An island of ANOTHER clock may hold a copy of it, made for that island by value (U4): that is not the
    // vessel. The vessel itself is where its pacing clock keeps it, and the copy leaves its island when the
    // directory drops it: `reconcile`.)
    const from = holding && holding !== h && !this.clones.has(holding.island.member(vesselId)!.vessel) ? holding : null;
    if (from) {
      const m = from.island.member(vesselId)!;
      // (Who flies it and who is aboard move with the vessel: a merge or a split changes no seat.)
      const options: AddOptions = { bornTick: m.bornTick, revision: m.revision, conic: m.orbit ? { orbit: m.orbit, event: m.railsEvent } : undefined, ...(m.pilot !== null ? { pilot: m.pilot } : {}), ...(m.attended ? { attended: true } : {}) };
      const seats = this.seatsOf(from.island, vesselId);
      this.row(from, 'remove', from.island.tick, { vesselId, reason: 'left' });
      // (What the island it leaves still holds of its pilot's inputs stays in that island's queue: never applied.)
      if (this.queuedInputs.size > 0) this.dropQueued(from, vesselId);
      // (What the island it leaves has retired goes with it: `add`.)
      const retired = from.island.retiredIds();
      const vessel = from.island.remove(vesselId, 'left')!;
      this.add(h, vessel, options, retired);
      this.reseat(h, vesselId, seats);
      return;
    }
    const arriving = this.arriving.get(vesselId);
    if (arriving) {
      this.arriving.delete(vesselId);
      this.add(h, arriving.vessel, arriving.member ?? { bornTick: arriving.tick, revision: 0 }, this.retiredOf(vesselId, true));
      // (The seats the directory gave while the vessel was on its way - `carried`, from the `seat` effects of the call that
      // moved it - are taken with those it came with, each in the craft it names: review 3, finding 4.)
      let seats = arriving.seats ?? [];
      const given = ruleOff('seat.queuedTravels') ? undefined : this.carried.get(vesselId);
      if (given) {
        this.carried.delete(vesselId);
        this.putCarried(vesselId);
        const more = given.seats.filter((s) => !seats.some((t) => t.accountId === s.accountId) && this.u.pilots.get(s.accountId)?.vesselId === vesselId && this.u.pilots.get(s.accountId)?.holding !== true);
        seats = [...seats, ...more.map((s) => ({ ...s, helm: false }))];
      }
      this.reseat(h, vesselId, seats);
      return;
    }
    const row = this.u.vessels.get(vesselId);
    const at = this.farObject(vesselId) ?? (row ? this.load(row) : null);
    if (!at) return;
    const waited = at.object.waiting;
    const o = at.far.take(vesselId, tick);
    if (!o) {
      // A MOVE-IN THAT CANNOT HAPPEN NOW HAPPENS WHEN IT CAN (the session switch's review 1, finding 1). The far set
      // does not give up an object that waits for the ground of its body (5.6: it is not at the tick), and the body
      // of a craft whose island was just dissolved is on its way again. The island the directory opened for it, a
      // seat among the reasons, is NOT LEFT WITHOUT ITS VESSEL: the move-in waits (`movingIn`), the island is held
      // meanwhile (`awaitsMoveIn`: nothing steps over ground that is not loaded; whoever presents it sees a held
      // clock, as for any wait for terrain), and it is made when the body is in, at the tick the island stands at,
      // with every input the directory stamped for the vessel in between (its pilot's seat among them).
      if (!at.object.removed && at.far.lagging(at.object) && !ruleOff('host.moveInLater')) {
        this.movingIn.set(vesselId, { islandId: h.id, inputs: this.movingIn.get(vesselId)?.inputs ?? [] });
        this.putMovingIn(vesselId);
      }
      return;
    }
    // The pilots who stayed aboard while the directory held it (`carried`) are at their seats again, the helm with
    // what it had latched; one who has left since is not.
    const kept = this.carried.get(vesselId);
    this.carried.delete(vesselId);
    this.putCarried(vesselId);
    const seats = kept ? kept.seats.filter((s) => this.u.pilots.get(s.accountId)?.vesselId === vesselId) : [];
    const helm = kept && kept.pilot !== null && seats.some((s) => s.accountId === kept.pilot) ? kept.pilot : null;
    this.add(h, o.vessel, {
      bornTick: o.bornTick,
      revision: o.revision,
      conic: o.orbit ? { orbit: o.orbit, event: o.railsEvent } : undefined,
      entering: waited || o.waiting ? true : undefined,
      ...(helm !== null ? { pilot: helm } : {}),
      ...(seats.length > 0 && kept?.attended ? { attended: true } : {}),
    }, this.retiredOf(vesselId, true));
    this.reseat(h, vesselId, helm !== null ? seats : seats.map((s) => ({ ...s, helm: false })));
    // (The island asks for the ground its new member needs while the body the far set held for it is still in
    // memory, `handingOver`: asking is the request, and the island makes it at its next look in any case.)
    if (this.handOvers.size > 0) island.terrainPending();
  }

  /**
   * THE HOLD OF AN AWAY BODY IS HANDED OVER, NOT DROPPED AND ASKED FOR AGAIN (the session switch's review 1,
   * finding 11). An island and a far set hold a body's ground under two names; where a vessel passes from one to
   * the other the first lets go before the second has asked, the authority gives the body back, and it is read
   * again while every clock that needs it stands. For the length of `move` the host holds the body under a name
   * of its own: the holder that takes the vessel asks while the body is still in memory, and nothing is read
   * twice. (The new holder's request is still never in within the call that makes it, 5.6: it is answered at the
   * next await, without a load.) Nothing for a home body, whose ground is always in.
   */
  private handingOver<T>(bodyId: string, move: () => T): T {
    const base = this.frames.base(bodyId);
    if (base.home || !base.hasTerrain || base.noSurface || ruleOff('host.handOverHold')) return move();
    const slot = `handover:${bodyId}`;
    const depth = this.handOvers.get(bodyId) ?? 0;
    if (depth === 0) this.policy.hold(slot, bodyId);
    this.handOvers.set(bodyId, depth + 1);
    try {
      return move();
    } finally {
      if (depth === 0) {
        this.handOvers.delete(bodyId);
        this.policy.drop(slot);
      } else this.handOvers.set(bodyId, depth);
    }
  }

  private putMovingIn(vesselId: string): void {
    const w = this.movingIn.get(vesselId);
    this.put('host', `movein/${vesselId}`, w ? { islandId: w.islandId, inputs: w.inputs as unknown as StoredValue[] } : null);
  }

  /**
   * THE MOVE-INS THAT WAITED FOR A BODY (`moveIn`): each is made when its body is in, at the tick its island stands
   * at (the island did not move: `awaitsMoveIn`), followed by the inputs the directory stamped for the vessel while
   * it waited, in their order, and the margins as after every member that comes. One whose island is gone, whose
   * row is no longer that island's, or whose vessel is gone, is dropped: nothing waits for it.
   */
  private moveInWaiting(): void {
    for (const [vesselId, w] of [...this.movingIn].sort((a, b) => byId(a[0], b[0]))) {
      const h = this.islands.get(w.islandId);
      const at = this.farObject(vesselId);
      if (!h || h.island.member(vesselId) || !at || at.object.removed || this.u.vessels.get(vesselId)?.islandId !== w.islandId) {
        this.movingIn.delete(vesselId);
        this.putMovingIn(vesselId);
        continue;
      }
      if (at.far.lagging(at.object)) continue;
      this.movingIn.delete(vesselId);
      // UNDER THE HOST'S HAND-OVER HOLD (the session switch's review 2, finding 1): the far set's slot was the
      // body's last holder, and `take` lets go of it before the island has asked. Outside the hold the authority
      // gave the body back and the island read it again (253 tiles against 126; 129 against 0).
      this.handingOver(at.object.bodyId, () => this.moveIn(h, vesselId, h.island.tick));
      if (!h.island.member(vesselId)) {
        // (Not given up after all: it waits again with what was kept for it, or it is gone and nothing waits.)
        const again = this.movingIn.get(vesselId);
        if (again) again.inputs = w.inputs;
        this.putMovingIn(vesselId);
        continue;
      }
      this.putMovingIn(vesselId);
      for (const input of w.inputs) {
        const receipt = this.giveInput(h, input);
        if (receipt.report) this.absorb(h, receipt.report);
      }
      h.island.refreshMargins();
      this.row(h, 'margins', h.island.tick, null);
    }
  }

  /** True while a vessel the directory handed to this island still waits in a far set for its body (`moveIn`): the island does not move. Asking makes the move-ins that can be made now. */
  private awaitsMoveIn(h: HostedIsland): boolean {
    if (this.restoring) {
      // (A host that is being restored decides and writes nothing: it waits for the body like every other holder,
      // and the move-in is made by the first look after the restore.)
      for (const [vesselId, w] of this.movingIn) {
        const at = w.islandId === h.id ? this.farObject(vesselId) : null;
        if (at && !at.object.removed && at.far.lagging(at.object)) return true;
      }
      return false;
    }
    this.moveInWaiting();
    for (const w of this.movingIn.values()) if (w.islandId === h.id) return true;
    return false;
  }

  /** A vessel leaves its island for the directory: when its pilots stay aboard (the row says so), their seats wait with it. */
  private carry(island: Island, vesselId: string): void {
    const row = this.u.vessels.get(vesselId);
    const m = island.member(vesselId);
    if (!row || !m || (row.status !== 'attended' && row.status !== 'cruising')) return;
    const seats = this.seatsOf(island, vesselId);
    if (seats.length > 0) {
      this.carried.set(vesselId, { pilot: m.pilot, attended: m.attended, seats });
      this.putCarried(vesselId);
    }
  }

  /** The seats of the pilots aboard a member as its island holds them: who is at the helm, and what each has latched. */
  private seatsOf(island: Island, vesselId: string): CarriedSeat[] {
    const out: CarriedSeat[] = [];
    const m = island.member(vesselId);
    const helm = m?.pilot ?? null;
    // (The craft of the vessel's helm: a seat in it is given again as it was given, naming no craft.)
    const helmCraft = m ? (m.vessel.crafts[m.vessel.helm.craft]?.craftId ?? null) : null;
    for (const p of this.u.pilotsAboard(vesselId, true)) {
      const seat = island.seatOf(p.accountId);
      if (!seat) {
        // A SEAT THE DIRECTORY GAVE THAT THE ISLAND HOLDS IN ITS QUEUE (stamped for a later tick) TRAVELS WITH THE VESSEL
        // (review 3, finding 4; request -55, F4, and request -51's path 2): the queued input stays in the queue of the island
        // the vessel leaves and is never applied there. In the craft the directory chose (`PilotRec.seatCraft`).
        if (p.holding || ruleOff('seat.queuedTravels')) continue;
        out.push({ accountId: p.accountId, helm: false, controls: { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } }, sasHold: null, reference: 'surface', ...(p.seatCraft !== undefined ? { craftId: p.seatCraft } : {}) });
        continue;
      }
      if (seat.vesselId !== vesselId) continue;
      const own = seat.craftId !== null && seat.craftId !== helmCraft && !ruleOff('seat.ownCraft') ? { craftId: seat.craftId } : {};
      out.push({ accountId: p.accountId, helm: p.accountId === helm, controls: { ...seat.controls, translate: { ...seat.controls.translate } }, sasHold: seat.sasHold ? { ...seat.sasHold } : null, reference: seat.reference, ...own });
    }
    return out;
  }

  /**
   * The seats a vessel came with are taken again in the island it entered (6.1: a hand-over moves a vessel BY
   * VALUE, and who is aboard, who flies and what was latched are part of it): journaled inputs of that island,
   * stamped by the directory at the island's tick. The helm's seat exists already (the vessel was added with
   * its pilot); it gets its latched controls and its velocity reference back, so a burn goes on.
   */
  private reseat(h: HostedIsland, vesselId: string, seats: readonly CarriedSeat[]): void {
    // (The inputs below take their numbers from the directory's record of the island: it changes, and is written ahead.)
    const rec = this.u.islandRec(h.id);
    if (seats.length === 0) return;
    const give = (input: IslandInput): void => {
      const receipt = this.giveInput(h, input);
      if (receipt.report) this.absorb(h, receipt.report);
    };
    // (An island the directory opened and dissolved within one request, a fork that goes on above the physics
    // warp, has no record to number its inputs by: the vessel passes through it with its seats, and nothing follows.)
    let passing = 0;
    for (const s of seats) {
      const at = (): { tick: number; accountId: string; seq: number } => ({ tick: h.island.tick, accountId: s.accountId, seq: (rec ? this.u.nextInputSeq(h.id) : null) ?? passing++ });
      // (In the craft she sat in where it was not the helm's: request universe-directory-34. The helm's seat was
      // made by the `add` in the helm's craft; one that sat elsewhere is put back in her own.)
      if (!s.helm || s.craftId !== undefined) give(s.craftId !== undefined ? { ...at(), kind: 'seat', vesselId, aboard: true, craftId: s.craftId } : { ...at(), kind: 'seat', vesselId, aboard: true });
      if (!s.helm) continue;
      give({ ...at(), kind: 'reference', vesselId, reference: s.reference });
      give({ ...at(), kind: 'controls', vesselId, controls: s.controls, sasHold: s.sasHold });
    }
  }

  /** A member leaves its island for the far set of the clock that paces it: on its conic, held on its body, or in the Reduced tier. */
  private moveOut(h: HostedIsland, vesselId: string): void {
    const rec = this.u.vessels.get(vesselId);
    const clockId = rec?.clockId ?? h.clockId;
    this.row(h, 'remove', h.island.tick, { vesselId, reason: 'left' });
    // (An input of its seat that the island holds for a later tick is never applied: its pilot is told, `dropQueued`.)
    if (this.queuedInputs.size > 0) this.dropQueued(h, vesselId);
    this.keepRetired(vesselId, h.island);
    // (`unhosted`: the directory has decided; a ship that is in the air then waits there for the run it is given.)
    const o = this.far(clockId).receive(h.island, vesselId, this.orderOf(vesselId), true);
    if (o) this.home.set(vesselId, clockId);
    h.replan.delete(vesselId);
  }

  /** A copy enters an island (U4 ADMIT): the object itself for an island of its pacing clock, a clone at the island's tick otherwise. */
  private admitCopy(h: HostedIsland, vesselId: string, admittedFromHead: number): void {
    const island = h.island;
    const rec = this.u.vessels.get(vesselId);
    if (!rec || island.member(vesselId)) return;
    const at = this.farObject(vesselId) ?? this.load(rec);
    if (at && at.clockId === h.clockId) {
      const o = at.far.take(vesselId, island.tick);
      if (!o) return;
      this.add(h, o.vessel, { bornTick: o.bornTick, revision: o.revision, conic: o.orbit ? { orbit: o.orbit, event: o.railsEvent } : undefined, admittedFromHead }, this.retiredOf(vesselId, true));
      return;
    }
    // An island of another clock: the vessel as it is at THAT island's tick on its committed coast, by value. The
    // vessel itself is in the directory's far set, or an Armed copy in an island of the clock that paces it.
    const held = at ? null : this.islandOfMember(vesselId);
    // (A vessel at rest rides its body: the copy is taken of it where the body has carried it at the island's tick,
    // attitude and all, not where whoever looked at it last left it.)
    if (at && at.object.vessel.hold !== null && !at.object.waiting) at.far.sync(at.object, island.tick);
    const source = at ? { vessel: at.object.vessel, bornTick: at.object.bornTick, revision: at.object.revision } : held ? held.island.member(vesselId)! : null;
    if (!source) {
      // The host has no vessel for the row (nothing stored of it): the island cannot hold a copy, and says so.
      this.u.holder.release(h.id, vesselId, this.epochOf(h.id));
      return;
    }
    const copy = cloneVessel(source.vessel);
    this.clones.add(copy);
    const options: AddOptions = { bornTick: source.bornTick, revision: source.revision, admittedFromHead };
    if (rec.landed) {
      // At rest on its body: it rides the body, so its state at the island's tick is where the body has carried it.
      const s = this.u.stateAt(rec, island.tick);
      const about = this.u.system.stateRoot(island.bodyId, island.ut);
      if (s) {
        copy.r = v3.sub(s.r, about.r);
        copy.v = v3.sub(s.v, about.v);
      }
    } else {
      const s = this.u.localState(rec, island.tick);
      if (!s || s.bodyId !== island.bodyId) return;
      setFromCom(copy, s.r, s.v);
      const orbit = orbitOf(this.frames, island.bodyId, s, island.ut);
      // (A conic that comes below the top of an away body is never searched in the call that makes it: 'terrain'.)
      options.conic = { orbit, event: railsEventOf(this.frames, island.bodyId, orbit, island.ut, false) };
    }
    // (A copy by value of a vessel that stays where it is: what was retired where that vessel came from is retired here too, and stays with the vessel.)
    this.add(h, copy, options, held ? held.island.retiredIds() : this.retiredOf(vesselId, false));
  }

  /** A copy that was committed is the vessel itself from here: what the directory's far set held of it is no longer. */
  private committed(h: HostedIsland, vesselId: string): void {
    const m = h.island.member(vesselId);
    if (m) this.clones.delete(m.vessel);
    this.cloneOf(h.id, vesselId, false);
    this.touched(h);
    const at = this.farObject(vesselId);
    if (at) at.object.removed = true;
    this.home.delete(vesselId);
  }

  /**
   * What the island holds that the directory no longer counts among its vessels or its copies (a copy whose
   * vessel was committed by an island of another clock, or went on to its fate): it leaves, as a copy does.
   */
  private reconcile(h: HostedIsland): void {
    const rec = this.u.islands.get(h.id);
    if (!rec) return;
    let any = false;
    for (const m of h.island.members.slice()) {
      const id = m.vessel.id;
      if (rec.vessels.has(id) || rec.copies.has(id)) continue;
      const row = this.u.vessels.get(id);
      // (A vessel born in this very tick is entered by `absorb`; anything else here is a copy that is no longer one.)
      if (!row || m.admittedFromHead === null) continue;
      if (this.clones.has(m.vessel) || row.status !== 'passive') {
        this.row(h, 'remove', h.island.tick, { vesselId: id, reason: 'left' });
        h.island.remove(id, 'left');
      } else this.giveBack(h, id);
      any = true;
    }
    if (any) {
      h.island.refreshMargins();
      this.row(h, 'margins', h.island.tick, null);
    }
  }

  /** An uncommitted copy leaves its island: the object goes back to the far set it came from; a clone is dropped. */
  private giveBack(h: HostedIsland, vesselId: string): void {
    const m = h.island.member(vesselId);
    if (!m) return;
    this.row(h, 'remove', h.island.tick, { vesselId, reason: 'left' });
    if (this.clones.has(m.vessel) || this.farObject(vesselId)) {
      // A copy made for this island: the vessel itself never left the clock that paces it.
      h.island.remove(vesselId, 'left');
      return;
    }
    const rec = this.u.vessels.get(vesselId);
    const clockId = rec?.clockId ?? h.clockId;
    this.keepRetired(vesselId, h.island);
    const o = this.far(clockId).receive(h.island, vesselId, this.orderOf(vesselId), true);
    if (o) this.home.set(vesselId, clockId);
  }

  // --------------------------------------------------------------------------------------- stepping

  private facts(h: HostedIsland): IslandFacts {
    const island = h.island;
    return { tick: island.tick, tau: this.tauOf(h), thresholdWatch: island.thresholdWatch(), inContact: island.captures.length > 0, terrainPending: this.waitsForTerrain(h), mustIntegrate: island.mustIntegrate() };
  }

  /** What the host knows of an island for the scheduler; null for an unknown island. */
  factsOf(islandId: string): IslandFacts | null {
    const h = this.islands.get(islandId);
    return h ? this.facts(h) : null;
  }

  /** The smallest reach time between the island and a solid vessel of another owner among the objects of its clock (6.2 `tau`); null when there is none. */
  private tauOf(h: HostedIsland): number | null {
    const rec = this.u.islands.get(h.id);
    if (!rec || this.u.rules.time.lagCap <= 0) return null;
    const owners = new Set<string>();
    for (const id of rec.vessels) for (const o of this.u.ownersOf(this.u.vessels.get(id)!)) owners.add(o);
    let tau: number | null = null;
    const far = this.fars.get(h.clockId);
    if (far) {
      for (const o of far.objects) {
        const row = this.u.vessels.get(o.vessel.id);
        if (o.removed || o.bodyId !== h.island.bodyId || !row || !this.u.ownersOf(row).some((x) => !owners.has(x))) continue;
        const at = this.farStateAt(far, o, h.island.tick);
        const reach = h.island.reach({ r: at.r, v: at.v, radius: structureOf(o.vessel).boundingRadius });
        if (Number.isFinite(reach.tau) && (tau === null || reach.tau < tau)) tau = reach.tau;
      }
    }
    for (const other of this.islands.values()) {
      if (other === h || other.clockId !== h.clockId || other.island.bodyId !== h.island.bodyId) continue;
      for (const m of other.island.members) {
        const row = this.u.vessels.get(m.vessel.id);
        if (!row || !this.u.ownersOf(row).some((x) => !owners.has(x))) continue;
        const s = this.memberStateAt(other, m, h.island.tick);
        const reach = h.island.reach({ r: s.r, v: s.v, radius: structureOf(m.vessel).boundingRadius });
        if (Number.isFinite(reach.tau) && (tau === null || reach.tau < tau)) tau = reach.tau;
      }
    }
    return tau;
  }

  /**
   * The state of a far object at `tick` for a comparison with states of that tick, WITHOUT bringing the object
   * there: on its conic, the conic's state at the tick (its vessel's own `r`, `v` are where it was last brought
   * to, by whoever asked last: no decision may read them); anything else as the far set says (`FarSet.stateAt`:
   * a Reduced piece from its last step, a held or waiting one where it stands).
   */
  farStateAt(far: FarSet, o: FarObject, tick: number): { r: Vec3; v: Vec3 } {
    const vessel = o.vessel;
    if (o.tier === 'rails' && o.orbit !== null && !o.waiting && vessel.hold === null) {
      // (The centre of mass on the conic, and the vessel's origin from it as `setFromCom` puts it.)
      const s = railsStateAt(o.orbit, tick / TPS);
      const com = vessel.mp.com;
      return { r: v3.sub(s.r, quat.rotate(vessel.q, com)), v: v3.sub(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))) };
    }
    // (Held on its body: where the body has carried it at the tick, which is its anchor's to say.)
    if (vessel.hold !== null && !o.waiting && !o.removed) far.sync(o, tick);
    return far.stateAt(o, tick);
  }

  /**
   * THE STATE OF A MEMBER OF AN ISLAND AT `tick`, FOR A COMPARISON WITH STATES OF THAT TICK, WITHOUT MOVING THE
   * ISLAND. The islands of one clock do not stand at one tick: an island that rests (`rests`) stands where its
   * last landing left it, up to a look of formation behind its clock, and whoever measures against it (the merge
   * rule, an approach horizon, the near tier of another session) must measure where it IS at the tick asked for,
   * not where it was. At the island's own tick: its state. A member on a conic (on rails, Armed): the conic's
   * state at the tick, the vessel's origin from its centre of mass as `setFromCom` puts it. A member at rest: where
   * its body has carried it. `exact` false: a member the island integrates has no state but at the island's tick
   * (such an island is stepped to its clock in every pass: it is the caller's to allow for the difference).
   *
   * A FREE MEMBER OF A QUIESCENT ISLAND THAT HAS NO CONIC YET (builder F11; switch `merge.restingState`). An
   * island whose engine has just stopped is quiescent and RESTS (`rests`): it is not stepped, its tick stands, and
   * its member is still in the integrated mode until something advances the island. Such a member was answered
   * "not exact", where it stood at its island's tick: seconds of ORBITAL MOTION from where it is, where the
   * callers allow for the relative motion of the tick difference. Two craft that had each burned and stopped
   * rested at two ticks and came inside the join distance unseen until one of them next looked (seen at 300 m/s
   * of closing: two islands at a gap of 570 m, the join distance 1,600 m, the armed margin 800 m). Its state at
   * the tick is known: nothing acts on it (`Island.integrationCause` names no cause), so it is on THE CONIC
   * THROUGH ITS CENTRE OF MASS AT THE TICK THE ISLAND STANDS AT, the one the island's next rails advance puts it
   * on and lands it by (`Island.advanceTo`). That state is given, exact.
   */
  memberStateAt(h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; exact: boolean } {
    const island = h.island;
    const vessel = m.vessel;
    const s = island.stateOf(vessel.id)!;
    if (island.tick === tick) return { r: s.r, v: s.v, exact: true };
    if (m.orbit !== null && vessel.hold === null) {
      const at = railsStateAt(m.orbit, tick / TPS);
      const com = vessel.mp.com;
      return { r: v3.sub(at.r, quat.rotate(vessel.q, com)), v: v3.sub(at.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))), exact: true };
    }
    if (vessel.hold !== null) {
      // (At rest on its body: the place is fixed in the body's frame, and the body turns.)
      const fixed = quat.rotateInv(this.frames.orientAt(island.bodyId, island.ut), s.r);
      const at = (ut: number): Vec3 => quat.rotate(this.frames.orientAt(island.bodyId, ut), fixed);
      const ut = tick / TPS;
      const half = 0.5;
      return { r: at(ut), v: v3.scale(v3.sub(at(ut + half), at(ut - half)), 1 / (2 * half)), exact: true };
    }
    // (Asked of the member alone, `Island.integrationCause`: one look at its own environment, whatever the island holds
    // beside it. A burning engine is the common cause and is read off the vessel first.)
    if (!ruleOff('merge.restingState') && !anyEngineBurning(vessel) && island.integrationCause(vessel.id) === null) {
      // ITS ORIGIN, NOT ONLY ITS CENTRE OF MASS (`carriedTo`): a craft that turns while its island rests carries its
      // origin round its centre of mass, and what is called exact here is taken as the craft's place by whoever asks
      // (the client's harness takes it for the server's truth: with the origin left un-turned a watcher's picture,
      // which the near tier had right, read 2.5 m off a lander that turned at 5.6 deg/s).
      const c = this.carriedTo(h, m, tick);
      return { r: c.r, v: c.v, exact: true };
    }
    return { r: s.r, v: s.v, exact: false };
  }

  /**
   * A FREE MEMBER THAT NOTHING ACTS ON, CARRIED FROM ITS ISLAND'S TICK TO `tick` AS THE ISLAND'S OWN RAILS ADVANCE
   * WOULD LAND IT (`Island.advanceTo`, `enterRailsWarp`): its centre of mass on its conic (the member's own, or the
   * conic through its state at the island's tick), its attitude turned, its origin round its centre of mass with
   * the attitude. One computation for whoever draws it (`memberShownAt`) and whoever measures it (`memberStateAt`).
   */
  private carriedTo(h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    const island = h.island;
    const vessel = m.vessel;
    // ITS ATTITUDE AT THE TICK, as the island's own advance leaves it: a vessel that is really turning is carried on
    // at its body rate, a slow residual rate is stopped, and one whose SAS holds a direction does not turn. The
    // vessel's ORIGIN goes round its centre of mass with it: a lander that turns at 5.6 deg/s after its burn, its
    // origin 4.7 m from its centre of mass, was 2.3 m from where its island landed after a rest of five seconds
    // (the client's observed flight). On its conic already the island has decided (`trackHold`, and a rate it
    // stopped is zero); before that it is decided here by the island's bound, and a pilot's SAS in a mode that
    // holds a direction is taken to hold it (the island asks how far off the direction the craft points, which
    // only it can).
    const rate = v3.len(vessel.w);
    const turning = m.orbit !== null ? !m.trackHold && rate > 0 : rate >= ROTATION_WARP_LIMIT && !(m.pilot !== null && vessel.sas.enabled && vessel.sas.mode !== 'stability');
    const q = turning ? quat.normalize(quat.mul(vessel.q, quat.fromRotVec(v3.scale(vessel.w, (tick - island.tick) / TPS)))) : vessel.q;
    // ITS CENTRE OF MASS ON ITS CONIC: the member's own, or the conic through its state at the island's tick.
    const com = vessel.mp.com;
    let orbit = m.orbit;
    if (orbit === null) {
      const s = island.stateOf(vessel.id)!;
      orbit = orbitOf(this.frames, island.bodyId, { r: v3.add(s.r, quat.rotate(vessel.q, com)), v: v3.add(s.v, quat.rotate(vessel.q, v3.cross(vessel.w, com))) }, island.ut);
    }
    const at = railsStateAt(orbit, tick / TPS);
    return { r: v3.sub(at.r, quat.rotate(q, com)), v: turning ? v3.sub(at.v, quat.rotate(q, v3.cross(vessel.w, com))) : at.v, q };
  }

  /**
   * WHERE A MEMBER IS AT `tick`, AND HOW IT IS TURNED, FOR WHOEVER DRAWS IT (the near tier of another session;
   * request universe-directory-19): `memberStateAt`, and a free member the island integrates CARRIED ON from the
   * island's tick along the conic through its centre of mass there. An island whose engine has just stopped is quiescent
   * and RESTS (`rests`): it is not stepped, its tick stands, and its member is still integrated, with no conic,
   * until something advances it. The conic it is given then (`Island.advanceTo`: on rails at the tick it stands
   * at) is this one, so the state is the one the island lands with. For an island under thrust that stands a
   * step behind the tick asked for it is the osculating conic over that step (half the thrust's acceleration
   * times the step squared: 0.3 mm a tick at 1 g). The state of the island's tick under a later tick drew the
   * craft standing still about its body: sliding back along its orbit at orbital speed (64 m a tick, measured
   * by the client). The comparisons of the merge rule and the approach horizon are not changed: they allow for a
   * state that is not exact themselves (`memberStateAt`).
   */
  memberShownAt(h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    const island = h.island;
    const vessel = m.vessel;
    if (island.tick === tick || vessel.hold !== null) {
      const s = this.memberStateAt(h, m, tick);
      return { r: s.r, v: s.v, q: vessel.q };
    }
    if (ruleOff('near.coast')) {
      // (The mutation: a member its island integrates where it stood at the island's tick; one on its conic by the conic, un-turned.)
      const s = m.orbit !== null ? this.memberStateAt(h, m, tick) : island.stateOf(vessel.id)!;
      return { r: s.r, v: s.v, q: vessel.q };
    }
    return this.carriedTo(h, m, tick);
  }

  /**
   * THE CLOCK THE DIRECTORY HAS THE ISLAND ON. An island that falls behind leaves onto a clock of its own (U18),
   * a run nobody attends is re-paced when its private clock ends (5.1), and comes back onto the live clock: the
   * directory moves the island (`reclockIsland`) and tells no effect of it. The host runs the island on that
   * clock from the next time it touches it: the far set it steps with, the islands it may merge with, and
   * whether a passive vessel enters it as itself or as a copy are all the clock's.
   */
  private onClock(h: HostedIsland): void {
    const rec = this.u.islands.get(h.id);
    if (rec && rec.clockId !== h.clockId) {
      h.clockId = rec.clockId;
      this.touched(h);
    }
  }

  /** One tick of an island (and of the objects of its clock outside it), with the host's work after it. Null for an unknown island. */
  step(islandId: string): AdvanceReport | null {
    const h = this.islands.get(islandId);
    if (!h) return null;
    // (A restored island whose journal is not replayed to its end yet stands: `replayTail`.)
    if (h.tail) return heldReport();
    this.onClock(h);
    this.policy.throwIfBroken();
    const far = this.far(h.clockId);
    // AN OBJECT IT PACES OUTSIDE ITS ISLANDS THAT WAITS FOR ITS BODY WAITS BY ITSELF (review 3, finding 3; request -55, F3,
    // against 5.6 rule 6 as built: "a clock does not advance while ..."): its events and its Reduced steps wait (`lagging`)
    // and are made at their own instants when the body is in; the island steps on. (Asked all the same: a refused request
    // is asked again here.) Switch `terrain.ownGround`.
    if (far.terrainHeld() && ruleOff('terrain.ownGround')) return heldReport();
    // Nor does an island a vessel of its own has not moved into yet (`moveIn`: it waits for its body in a far set).
    if (this.movingIn.size > 0 && this.awaitsMoveIn(h)) return heldReport();
    // (The step applies the inputs queued for this tick first.)
    if (this.queuedInputs.size > 0) this.appliedQueued(h);
    // (A step the island's state does not force - short of the cut, where its rails advance was not made: the approach
    // bound - is one a replay cannot tell from a landing the rule implies: its run is written, `row`.)
    if (h.island.canonicalCut && !h.island.mustIntegrate()) h.unforced = true;
    const report = h.island.step();
    if (report.held) {
      // THE ADVANCE WAS NOT MADE (the island waits for the ground of its body): no step is counted or journaled;
      // what the inputs that were due did is told.
      this.absorb(h, report);
      this.settle();
      return report;
    }
    h.stepRun++;
    h.stepped++;
    h.unwritten = (h.unwritten ?? 0) + 1;
    this.touched(h);
    far.step(h.island.tick);
    this.after(h, report, false);
    return report;
  }

  /**
   * A rails advance of an island toward `tick`: it lands there or earlier (an event of the island, a queued
   * input, the merge tick, an Armed member's wake-up, the entry of a vessel of its clock that needs a run), and
   * not at all while something in it must be integrated. `island.tick` says where it landed; the journal
   * holds that tick.
   */
  advanceTo(islandId: string, tick: number): AdvanceReport | null {
    const h = this.islands.get(islandId);
    if (!h || h.tail || !(tick > h.island.tick) || h.island.mustIntegrate()) return null;
    this.policy.throwIfBroken();
    this.onClock(h);
    const far = this.far(h.clockId);
    if (far.terrainHeld() && ruleOff('terrain.ownGround')) return null;
    if (this.movingIn.size > 0 && this.awaitsMoveIn(h)) return null;
    // (Never past the moment a member of another island of the clock could be inside the join distance: 6.1, 7.3.)
    return this.rails(h, far, Math.min(tick, far.nextRunTick(), h.island.tick + this.approachHorizon(h, tick - h.island.tick)));
  }

  /**
   * U8, U9: THE CLOCK OF THIS ISLAND JUMPED. The directory holds the island at a later tick than it stands at
   * (`clockPlan.settle`: every vessel that stays on a jumping clock is quiescent and lands on its own coast).
   * Until the island stands there too the two disagree about WHEN it is, so it comes there on rails, in one
   * advance, before it is reported, formed or stepped: formation between the two ticks would admit what is near
   * the island where it WAS under the solid window of where it WILL be. The jump itself was screened (U10): no
   * formation horizon applies to it. False when there is nothing to land, or when the island cannot go on rails
   * (a member the directory took for coasting is integrated): it then comes forward by its steps, and reports
   * and forms when it has arrived (`upkeep`).
   */
  private land(h: HostedIsland): boolean {
    const rec = this.u.islands.get(h.id);
    if (!rec || !(rec.tick > h.island.tick) || h.island.mustIntegrate()) return false;
    this.onClock(h);
    const far = this.far(h.clockId);
    if (far.terrainHeld() && ruleOff('terrain.ownGround')) return false;
    if (this.movingIn.size > 0 && this.awaitsMoveIn(h)) return false;
    // A JUMP IS ONE LANDING (request contact-docking-9, the lead's decision; island codec version 7): under the canonical
    // cut the island is told where its next landing is - the `jump` input, stamped WHERE IT STANDS (stamped at the
    // directory's tick it would name its own tick and be refused) - and its one rails advance lands there in one call.
    // The input is the fact (state in the island's bytes, journaled, carried to replicas); the advance is a landing the
    // rule implies (`rails`: not written). Not again while the island holds that jump (it landed short of it at an event
    // of its own and goes on to it). Without the cut a jump changes no landing: nothing is given. Switch `host.jump`.
    if (h.island.canonicalCut && h.island.jumpTo !== rec.tick && !ruleOff('host.jump')) {
      const receipt = this.giveInput(h, { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: this.u.nextInputSeq(h.id) ?? 0, kind: 'jump', toTick: rec.tick });
      if (receipt.report) this.absorb(h, receipt.report);
    }
    return this.rails(h, far, rec.tick) !== null;
  }

  /**
   * WHEN THE HOST MOVES AN ISLAND (15.3: an idle universe writes almost nothing; 6.2: a quiescent vessel costs
   * nothing between events). THE HOST STEPS OR ADVANCES AN ISLAND ONLY WHEN
   *
   *   1. a member must be integrated (`mustIntegrate`): every tick, as the scheduler allows;
   *   2. an event of its own is due by the clock's tick: a queued input, the entry or the ground of its member's
   *      conic, its merge tick;
   *   3. the directory holds it at a later tick (a jump: `land`), or holds it for a reservation;
   *   4. formation must look again (`formationHorizon`: the reach time of whatever is not in it, and never longer
   *      than the neighbour list is good for, `claim.neighbourRefresh`);
   *   5. a pilot's input reaches it (`rouse`: it is brought to its clock's tick first, so the input is judged
   *      against the tick it is given at);
   *   6. it holds more than one vessel: the tests of its Armed members are the island's own schedule, which a
   *      rails advance runs and the island does not show (`Island.nextEvent` says so), and two vessels that drift
   *      into each other's margin are stepped when it happens, not when somebody next looks.
   *
   * OTHERWISE IT RESTS: it stands at the tick of its last landing, and is, with everything a session draws of it,
   * a pure function of that state (its member's conic, or the place it rests at). Nothing is journaled, reported
   * or written while it rests; the next call on it is ONE rails advance to whichever of the above comes first,
   * and that call is its journal's next row: a restart replays the same calls. It is not behind (U18) while it
   * rests. True when island `h` rests up to `limit`.
   *
   * WHAT IS NOT ASKED (review 2, N6: a clause without a test, shown redundant and removed by builder F7): "the
   * run of a ship of its clock that meets the air" (`FarSet.nextRunTick() <= limit`: do not rest, land at that
   * entry). No island need land there, and none is the better for it:
   *   (i) THE RUN IS THE DIRECTORY'S TO START, and it does, before any island is moved: its fate timer fires at
   *       the ship's HORIZON, the last whole tick before the air (`fates.fateDue`), every pass begins with the
   *       timers that are due (`settle`), and the island of the run takes the ship out of the far set; when this
   *       rule is asked the far set holds no ship with an entry at or before the clock's tick, so the clause was
   *       true whenever it was read;
   *   (ii) where a fate may not begin yet (its ship is reserved: U4, the fate waits for the release), the far
   *       set makes the ship wait AT ITS ENTRY TICK whatever tick it is brought to (`FarSet.advanceOnRails`: the
   *       state of `ceilTick(entry)`, `needsRun` with that tick), so no landing at that tick is needed for the
   *       run to begin where it must;
   *   (iii) the far set of a clock is brought on by whichever of its islands moves (`step`, `rails`), and by the
   *       executor itself when all of them rest (`run`): a resting island that lands at another vessel's entry
   *       adds a journal row and a landing of its own, and nothing else.
   * (`advanceTo` still never passes that tick: an island that does move lands there, as its journal has it.)
   */
  private rests(h: HostedIsland, limit: number): boolean {
    const island = h.island;
    if (island.members.length !== 1 || island.mergeTick !== null || h.behind) return false;
    const next = island.nextEvent();
    return next === null || next.tick > limit;
  }

  /**
   * An island that rests is brought to its clock's tick before a pilot's input is judged (rule 5 of `rests`): on
   * rails, by the looks formation asks for on the way. Nothing is done for an island that is being integrated,
   * that holds more than one vessel (it never rests), or that stands at its clock's tick already.
   */
  private rouse(h: HostedIsland): void {
    const clock = this.u.clocks.get(h.clockId);
    if (!clock || h.tail || h.island.members.length !== 1 || h.upkeepTick !== h.island.tick) return;
    const now = this.u.tickOf(clock);
    for (let guard = 0; guard < 64 && this.islands.get(h.id) === h && h.island.tick < now && !h.island.mustIntegrate(); guard++) {
      if (this.advanceTo(h.id, Math.min(now, h.island.tick + this.formationHorizon(h))) === null) break;
    }
  }

  /** The rails advance itself, to `landing` or the island's own earlier stop, with the host's work after it. Null when the island did not move. */
  private rails(h: HostedIsland, far: FarSet, landing: number): AdvanceReport | null {
    if (!(landing > h.island.tick)) return null;
    const from = h.island.tick;
    // (The steps before this advance are written first: the journal is the order of the calls.)
    this.flushRun(h);
    // (The advance applies the inputs queued for this tick first, whether or not it moves.)
    if (this.queuedInputs.size > 0) this.appliedQueued(h);
    // (Under the canonical cut: the landing the rule gives an advance that begins here, `implied` below.)
    const cut = h.island.canonicalCut && !ruleOff('journal.implied') ? h.island.nextCutTick() : null;
    // (Who is in the Armed tier AS THE ADVANCE BEGINS: `implied` below. Reading the members brings an Armed one to this tick,
    // which is a function of the tick alone - as every read of it, and the checkpoint's, does.)
    const armedBefore = cut !== null && !ruleOff('journal.armedBefore') && h.island.members.some((m) => m.mode === 'armed');
    const report = h.island.advanceTo(landing);
    if (report.held) {
      // Not made (the ground of the island's body is not in): nothing is journaled as an advance.
      this.absorb(h, report);
      this.settle();
      return null;
    }
    // A LANDING THE RULE IMPLIES IS NOT WRITTEN (the lead's decision for F19's item 2). Under the canonical cut an island
    // on rails lands where its state says - the next tick of its grid or of its jump (`nextCutTick`), an event of its
    // own (a queued input, its merge tick, a member's conic event, the ground) - whatever it is asked beyond that: a
    // landing that moved it there, short of what it was asked or on the cut's own tick, is A FUNCTION OF THE ISLAND'S
    // STATE, and a replay lands there by the same rule (`fillByRule`). Not with an Armed member (its tier's look-ahead
    // runs as far as the advance was ASKED, which the rule does not give). Such a landing makes no batch of its own
    // either (`after`): it is no decision; what it reports goes with the next batch that is made.
    // AN ARMED MEMBER AT THE ADVANCE's START COUNTS, NOT ONLY ONE AFTER IT (universe F27; the restore lane's seeds 547 and 977 on
    // 58e5730c): a member armed at `from` that is no longer armed at the landing (beside a copy admitted, refused and removed at
    // every look) bounded the advance there, short of the cut - the landing was judged implied and not written. A replay
    // brought to it by the rule (`fillByRule`) asks the island for exactly that tick, short of the cut, and an authoritative
    // island does not land there: it stood and was STEPPED tick by tick where the island that wrote the
    // journal had made one rails advance - its velocity one ulp apart, the island's hash another, every batch after it. Switch
    // `journal.armedBefore`.
    const implied = cut !== null && h.island.tick > from && (h.island.tick < landing || h.island.tick === cut) && !armedBefore && !h.island.members.some((m) => m.mode === 'armed');
    // THE CALL IS JOURNALED AS IT WAS MADE: the tick it was asked to reach and the tick it landed on, ALSO WHEN
    // THE ISLAND DID NOT MOVE. A rails advance is no read: it applies the inputs that are due, takes the margins
    // when a member is inside one, and runs the Armed tier's schedule ahead as far as it was asked to; an island
    // that is replayed must be asked the same (found by the island fuzzer's restore lane, seed 412). Under the cut it
    // says where it began (`from`): landings the rule implies may stand between it and the row before.
    if (!implied) this.row(h, 'advance', h.island.tick, h.island.canonicalCut ? { to: landing, from } : { to: landing }, false);
    if (h.island.tick === from) return null;
    far.advanceTo(h.island.tick);
    this.after(h, report, true, implied);
    return report;
  }

  /** The host's work after an advance of an island: the clock, the directory, formation at the control-tick cadence. */
  private after(h: HostedIsland, report: AdvanceReport, rails: boolean, implied = false): void {
    const island = h.island;
    // (The report of this advance holds whatever the island carried for it: `HostedIsland.carries`.)
    h.carries = false;
    this.clockDriver?.(h.clockId, island.tick);
    // What the objects outside the island did in this advance comes first (their events and fates), then the island's.
    this.farSaid();
    this.absorb(h, report);
    this.far(h.clockId).stampAges(island.tick);
    // (An island that has come to its pending merge tick looks at once, whatever the tick: the other may stand there already.)
    const cadence = rails || island.tick % CONTROL_TICK_STEPS === 0 || island.mergeTick === island.tick;
    if (cadence) {
      this.upkeep(h);
      if (this.islands.has(h.id)) this.mergePass(h);
    }
    this.settle();
    // The write-ahead batch goes to the store at a control tick (15.3) WHEN THERE IS SOMETHING TO WRITE THAT IS NOT
    // THE STATE OF A STEPPED ISLAND, or when that state is due (`batchDue`); nothing waits for it. An island whose
    // checkpoint is due is written whole with it.
    if (cadence) {
      // (Not while the island carries a report for its next advance: the checkpoint is written at the next control
      // tick at which nothing was given after the landing. `HostedIsland.carries`.)
      if (this.islands.get(h.id) === h && this.checkpointDue(h) && !(h.carries && !ruleOff('checkpoint.carried'))) this.writeCheckpoint(h);
      if ((rails && !implied) || this.batchDue(h, report)) this.u.flush();
    }
    this.tell('advanced', h.id, report, rails);
  }

  /**
   * WHAT IS WRITTEN PER SECOND IS THE INPUTS AND THE EVENTS, NOT THE STATE (15.3; the lead's rule of builder F6's
   * round). A stepped island changes three things at every control tick that are STATE and nothing else: how far
   * it was stepped (the `step` row of its journal), where the directory holds it (`look`), and the live part of
   * the rows it reports (`mirror`: the state vector, the mass, the flags). All three are functions of the island's
   * checkpoint and its journal; they are in the store so that a restart need not derive them, and they are
   * written, each ONCE PER BATCH, in every batch (a batch is the directory and its islands at one moment, whoever
   * makes it: `UniverseCore.hostWrites`). What this decides is WHEN THE HOST ITSELF MAKES A BATCH at a control
   * tick of a stepped island:
   *
   *   - when the island has been stepped `CheckpointCadence.eventTicks` since the last batch AND anything waits
   *     that is not such state (`UniverseCore.decided`: an input's journal row, a vessel born or gone, a
   *     hand-over, a reservation, a checkpoint that is due, a clock, a seat, a record of any kind), or the
   *     advance itself said something (an event, an operation, a trajectory that changed otherwise than by the
   *     forces already acting, which is the island's `replan`: a burn that began or ended, a stage, a sphere of
   *     influence crossed, a landing; a frame change);
   *   - when the island has been stepped `CheckpointCadence.stateTicks` since the last batch: THE STATED COARSE
   *     INTERVAL at which the store's copy of a thrusting vessel's state is refreshed (one second by default: the
   *     census refreshes a manoeuvring vessel's elements at that rate, `time.censusRefreshInterval`).
   *
   * Otherwise the control tick makes no batch. Nothing in memory waits for one: every decision of every clock
   * reads the rows as the last report set them (that is how "another clock's decision needs it" is met: it
   * never reads the store), and a decision that is WRITTEN carries the state of that moment in its own batch.
   * What a crash loses is what it lost before, for longer: the steps and the inputs since the last batch. An
   * input is durable when its batch is, and its acknowledgement waits for that (`HostMessages.take`, which
   * makes a batch itself whenever something waits: whoever must tell sooner than `eventTicks` takes sooner).
   * A rails landing makes its batch as before. A host that writes nothing ahead (`checkpoints: null`) hands its
   * journal on at every control tick as before.
   */
  private batchDue(h: HostedIsland, report: AdvanceReport): boolean {
    const c = this.cadence;
    if (c === null || ruleOff('batch.state')) return true;
    const stepped = h.unwritten ?? 0;
    if (stepped >= c.stateTicks) return true;
    // (EVERY BATCH HOLDS THE STATE OF EVERY ISLAND THAT WAS STEPPED SINCE THE BATCH BEFORE: a batch per input would
    // write the state of a whole lobby at the rate of its inputs. What is not state waits `eventTicks` at most.)
    if (stepped < c.eventTicks) return false;
    return report.events.length > 0 || report.ops.length > 0 || report.replan.length > 0 || report.arrivals.length > 0 || report.departures.length > 0 || !!report.frameChange || this.u.decided;
  }

  /** What an advance did, as the directory must know it: vessels born, vessels gone, trajectories that changed. */
  private absorb(h: HostedIsland, report: AdvanceReport): void {
    const island = h.island;
    this.touched(h);
    // (Before the dock and the welds are followed: a copy the advance touched is the island's vessel from here.)
    // THE COMMIT IS TOLD AFTER WHAT THE STEP REPORTED: the island was given it after the step, and an outcome of the step
    // holds the copy as it was before it; told first, a replica would put the grant back over the commit.
    const taken: Parameters<NonNullable<HostListener['inputTaken']>>[] = [];
    this.takenAfterOps = taken;
    try {
      this.firstTouch(h, report);
    } finally {
      this.takenAfterOps = null;
    }
    // THE DIRECTORY'S ROWS FOLLOW A DOCK AND AN UNDOCK BEFORE ANYBODY IS TOLD OF IT (7.5: "the directory makes that
    // change ... before the `docked` event is released"; request universe-directory-28): `docked`, `undocked`.
    let parted: Set<string> | null = null;
    if (report.events.length > 0 && !ruleOff('host.docks')) {
      for (const e of report.events) {
        if (e.type === 'docked') this.docked(h, e);
        else if (e.type === 'undocked') this.undocked(h, e, (parted ??= new Set()));
      }
    }
    if (report.events.length > 0) this.tell('events', { islandId: h.id, clockId: h.clockId, bodyId: island.bodyId, tick: island.tick }, report.events);
    if (report.ops.length > 0) this.tell('ops', h.id, report.ops);
    for (const t of taken) this.tell('inputTaken', ...t);
    for (const a of report.arrivals) {
      const m = island.member(a.vesselId);
      if (!m) continue;
      if (parted !== null && parted.has(a.vesselId)) {
        // (A piece of an undock: its row was made, or reopened, with the assembly's by the directory's rule of ids.)
        this.tell('born', h.id, a.vesselId, a.fromVesselId);
        continue;
      }
      // (A vessel whose row stands is said again in the same words: nothing to enter. A TOMBSTONE under the id is no
      // vessel: the birth is the directory's to judge, `lineage.bornInIsland`: the row of the same craft come back
      // is reopened, one a weld retired is refused. Before, a birth under any row was passed over, and a craft
      // that came out of an assembly by a break, or a piece borne again after a roll-back, had no row.)
      const row = this.u.vessels.get(a.vesselId);
      if (row && row.status !== 'tombstone') {
        // ONLY A ROW THAT IS THIS MEMBER - this island's, of the same craft - is passed over (the design of
        // contact-docking-14, section 5: before F20 every standing row was, and a piece born under the id of a vessel
        // that lives elsewhere shared its row, "read, not run"). Any other is another craft's: the birth is refused.
        if ((row.islandId === h.id && sameCrafts(row.crafts, m.vessel.crafts)) || ruleOff('host.refusedBirth')) continue;
        this.refusedBirth(h, a.vesselId, a.fromVesselId, `the vessel whose row stands ${row.islandId !== null ? `in island ${row.islandId}` : `(${row.status})`}`);
        continue;
      }
      this.orderOf(a.vesselId);
      const born = this.bornOf(island, m);
      const held = this.u.islands.has(h.id);
      const entered = held ? this.u.holder.born(h.id, born, this.epochOf(h.id)) : null;
      // A BIRTH UNDER AN ID THE DIRECTORY ISSUED BEFORE, TO A VESSEL THAT IS GONE (review 3 of contact-docking, finding 1:
      // the island's fault; `lineage.bornInIsland` refuses it without a throw since F20): the piece is not born.
      if (held && entered === null && !this.u.vessels.get(a.vesselId) && !ruleOff('host.refusedBirth')) {
        // (The order the host had just given it goes with it.)
        if (this.cadence !== null && this.orders.delete(a.vesselId)) this.put('host', `order/${a.vesselId}`, null);
        this.policy.drop(`vessel:${a.vesselId}`);
        this.refusedBirth(h, a.vesselId, a.fromVesselId, 'a vessel that is gone');
        continue;
      }
      this.tell('born', h.id, a.vesselId, a.fromVesselId);
    }
    // THE ROWS FOLLOW A WELD (`AdvanceReport.merged`; request universe-directory-26): after the vessels born in this
    // advance have their rows (a piece may be welded into one of them), in the island's order.
    // EACH INTO THE VESSEL THAT HOLDS ITS PARTS AT THE END OF THE REPORT (review 4 of contact-docking, finding N1; switch
    // `host.weldChain`): within one advance a piece may be born, take pieces and be welded on itself - it never had a
    // row, and a piece that had one, welded into it, was handed to the directory with that `into`: the weld was refused
    // and the row stood for good, a vessel of the island that is no member. The chain is followed through the report's
    // own later welds to its end; where that holder is gone in the same report and never had a row, the piece's parts
    // went with it: its row goes as the holder did ('destroyed').
    if (report.merged && report.merged.length > 0 && !ruleOff('host.welds')) {
      const into = new Map(report.merged.map((w) => [w.vesselId, w.intoVesselId] as const));
      for (const w of report.merged) {
        let holder = w.intoVesselId;
        if (!ruleOff('host.weldChain')) for (let guard = 0; into.has(holder) && guard < report.merged.length; guard++) holder = into.get(holder)!;
        const standing = this.u.vessels.get(holder);
        if (!ruleOff('host.weldChain') && !island.member(holder) && (!standing || standing.status === 'tombstone')) {
          const row = this.u.vessels.get(w.vesselId);
          if (row && row.status !== 'tombstone') this.u.remove(w.vesselId, 'destroyed', true);
          continue;
        }
        this.welded(h, w.vesselId, holder);
      }
    }
    for (const d of report.departures) {
      if (d.reason !== 'burnedUp' && d.reason !== 'impact' && d.reason !== 'destroyed') continue;
      const fate: HostFate = { vesselId: d.vesselId, name: d.name, vessel: d.vessel, bodyId: d.bodyId, ut: d.ut, reason: d.reason, latitude: d.latitude, longitude: d.longitude, from: 'island' };
      this.fates.set(d.vesselId, fate);
      h.replan.delete(d.vesselId);
      if (this.u.remove(d.vesselId, 'destroyed', true) === 'none') this.forget(d.vesselId, fate);
    }
    for (const id of report.replan) h.replan.add(id);
    if (report.frameChange) {
      if (this.u.islandRec(h.id)) this.u.islandBody(h.id, island.bodyId);
      for (const m of island.members) h.replan.add(m.vessel.id);
    }
  }

  /**
   * THE FIRST TOUCH COMMITS A RESERVED COPY (U4: "the first force, contact, capture, transfer or command on the
   * reserved vessel" makes it the island's; group B (i) of the hand-off, F12's wiring in 0.000000000000000.E). A
   * copy of a passive vessel that an advance TOUCHED is committed (`holder.commit`, with the island's epoch): one a
   * `collision` event of the report names (either side), one an operation a touch makes names (`split`, `destroy`,
   * `merge`, `capture`, `release`, `outcome`; not `add`, `remove`, `pose`, `rebase`, `replace`: formation's, the
   * range's and the welds' own), and one that is free and in contact at the advance's end (a touch that broke
   * nothing makes no event). Only a copy the directory has granted (an ungranted one inside the armed margin holds
   * the island, U4). THE COPIES OF ONE ADVANCE ARE COMMITTED TOGETHER (`together`): none becomes a clearing pair of
   * another (U5 is for ships parked inside each other; F16 found two touching covers committed one by one made a
   * pair whose contact was off, and nothing welded). The commits' effects are carried out at once (`drain`): the
   * island is told 'committed' and the member is the vessel itself. Until this, nothing at the host committed a
   * copy: debris that entered by value and touched stayed a reserved copy, and was never welded. Switch
   * `U4.firstTouch`.
   */
  private firstTouch(h: HostedIsland, report: AdvanceReport): void {
    if (ruleOff('U4.firstTouch')) return;
    const rec = this.u.islands.get(h.id);
    if (!rec || rec.copies.size === 0) return;
    const touched = new Set<string>();
    for (const e of report.events) {
      if (e.type !== 'collision') continue;
      touched.add(e.vesselId);
      touched.add(e.otherVesselId);
    }
    for (const o of report.ops) if (TOUCH_OPS.has(o.body.op)) touched.add(o.vesselId);
    for (const m of h.island.members) if (m.admittedFromHead !== null && m.vessel.hold === null && m.vessel.contact.anyContact) touched.add(m.vessel.id);
    const commits = [...touched].filter((id) => h.island.member(id)?.admittedFromHead != null && rec.copies.get(id)?.reservation === 'granted').sort(byId);
    for (const id of commits) {
      this.u.holder.commit(h.id, this.epochOf(h.id), id, commits);
      this.drain();
    }
  }

  /**
   * THE HOST FOLLOWS A HARD DOCK (request universe-directory-28; ARCHITECTURE 3, 7.5). The island merged two of its
   * members into one (src/sim/island/docking.ts): the absorbed member is gone WITHOUT a departure, every seat that
   * was in it is a seat in the merged vessel, and the merged vessel has the id the rule of ids gives it (an
   * assembly keeps its id; two single craft become `a~<lower id>~<tick>`). Nothing told the directory: the row of
   * the absorbed vessel stood, attended by a pilot who sat elsewhere, and a session that asked for its pilot's
   * vessel found none. NOW the two rows the vessels had are handed to the directory with the tick of the dock
   * (`holder.docked`: its own rule makes the same id, entombs the row that is no vessel with the assembly's name
   * on it, and seats the pilots of both on the assembly), and what the host kept by an id that is gone goes with
   * it. NOT FOLLOWED, and said (a `log` effect): a dock with a member the directory does not count among the
   * island's vessels (a copy that was not committed: the first-touch commit is what makes it the island's).
   */
  private docked(h: HostedIsland, e: Extract<SimEvent, { type: 'docked' }>): void {
    const u = this.u;
    const rec = u.islands.get(h.id);
    const m = h.island.member(e.vesselId);
    if (!rec || !m) return;
    // The row the merged vessel had before: the vessel of the island, other than the absorbed one, that holds a craft of it.
    const crafts = new Set(m.vessel.crafts.map((c) => c.craftId));
    let baseId: string | null = null;
    for (const id of [...rec.vessels].sort(byId)) {
      if (id === e.absorbedVesselId) continue;
      if (u.vessels.get(id)?.crafts.some((c) => crafts.has(c.craftId))) {
        baseId = id;
        break;
      }
    }
    const tick = Math.round(e.ut * TPS);
    const kept = baseId !== null && rec.vessels.has(e.absorbedVesselId) ? u.holder.docked(h.id, baseId, e.absorbedVesselId, tick, this.epochOf(h.id)) : null;
    if (!kept || baseId === null) {
      this.tell('effect', { kind: 'log', what: 'dock', detail: `the dock of "${e.absorbedVesselId}" into "${e.vesselId}" at tick ${tick} is not followed by the directory: the two are not both vessels of island ${h.id} that may interact` });
      return;
    }
    if (kept.id !== e.vesselId) throw new Error(`universe host: the directory names the vessel of the dock at tick ${tick} "${kept.id}" and its island "${e.vesselId}"`);
    for (const id of [baseId, e.absorbedVesselId]) if (id !== kept.id) this.renamed(h, id);
    this.orderOf(kept.id);
    h.replan.add(kept.id);
  }

  /**
   * THE HOST FOLLOWS AN UNDOCK (`docked`): the island parted an assembly into the piece that keeps the vessel
   * object and the new ones (`undocked.newVesselIds`), each with the id the rule of ids gives it. The pieces are
   * handed to the directory with the tick (`holder.undocked`: a craft that leaves alone REOPENS ITS OWN ROW, the
   * piece with the most craft keeps the assembly's while it has two or more, the pilots go with the piece their
   * seat is in), and the ids the directory gives must be the island's. `parted` takes the ids of the new pieces:
   * their arrivals are not entered a second time.
   */
  private undocked(h: HostedIsland, e: Extract<SimEvent, { type: 'undocked' }>, parted: Set<string>): void {
    const u = this.u;
    const island = h.island;
    const whole = u.vessels.get(e.vesselId);
    if (!whole || whole.status === 'tombstone' || whole.islandId !== h.id || e.newVesselIds.length === 0) return;
    const before = new Set(whole.crafts.map((c) => c.craftId));
    // The piece that keeps the vessel object, whatever its id is now: the member, not among the new ones, that holds a craft of the assembly.
    const members: IslandMember[] = [];
    for (const m of island.members) {
      if (e.newVesselIds.includes(m.vessel.id) || !m.vessel.crafts.some((c) => before.has(c.craftId))) continue;
      members.push(m);
      break;
    }
    for (const id of e.newVesselIds) {
      const m = island.member(id);
      if (m) members.push(m);
    }
    if (members.length < 2) return;
    const pieces: Piece[] = members.map((m) => {
      const born = this.bornOf(island, m);
      const craftIds = born.crafts.map((c) => c.craftId);
      // (THE ID OF EVERY PIECE IS THE ISLAND'S, request universe-directory-32: the directory takes it and derives none.)
      return { craftIds, bodyId: born.bodyId, landed: born.landed, r: born.r, v: born.v, radius: born.radius, massKg: born.massKg, vesselId: m.vessel.id, ...(craftIds.length === 1 ? { singleVesselId: m.vessel.id } : {}) };
    });
    const seats: [string, string][] = [];
    for (const p of u.pilotsAboard(e.vesselId, true)) {
      const seat = island.seatOf(p.accountId);
      const craftId = seat ? members.find((m) => m.vessel.id === seat.vesselId)?.vessel.crafts[0]?.craftId : undefined;
      if (craftId !== undefined) seats.push([p.accountId, craftId]);
    }
    const tick = Math.round(e.ut * TPS);
    const rows = u.holder.undocked(h.id, e.vesselId, pieces, seats, tick, this.epochOf(h.id));
    if (rows.length !== members.length) {
      this.tell('effect', { kind: 'log', what: 'undock', detail: `the undock of "${e.vesselId}" at tick ${tick} is not followed by the directory: it is no vessel of island ${h.id}` });
      return;
    }
    rows.forEach((row, i) => {
      if (row.id !== members[i]!.vessel.id) throw new Error(`universe host: the directory names a piece of the undock at tick ${tick} "${row.id}" and its island "${members[i]!.vessel.id}"`);
    });
    for (const id of e.newVesselIds) parted.add(id);
    if (!rows.some((row) => row.id === e.vesselId)) this.renamed(h, e.vesselId);
    for (const m of members) {
      this.orderOf(m.vessel.id);
      h.replan.add(m.vessel.id);
    }
  }

  /**
   * THE HOST FOLLOWS A WELD OF DEBRIS (request universe-directory-26). The island welds a piece of debris into
   * another of its vessels when a step has more pairs in contact than the rules allow or the island holds more
   * vessels than its budget (src/sim/island: `AdvanceReport.merged`, with a departure of the piece whose reason,
   * 'removed', is no fate, and a `vesselRemoved { reason: 'limit' }` event for its pilots). Nothing told the
   * directory: the row of a welded piece stood among the island's vessels for good, reported by nobody (a row
   * that is no member), and went back to the directory as a vessel where it last was when the island closed.
   * NOW its row is a tombstone that names the vessel that holds its parts (`holder.welded`, ./lineage.ts
   * `weld`), at the island's tick, and what the host kept by its id goes with it. A piece that was born and
   * welded within one advance never had a row: there is nothing to follow.
   */
  private welded(h: HostedIsland, vesselId: string, intoVesselId: string): void {
    const u = this.u;
    const row = u.vessels.get(vesselId);
    if (!row || row.status === 'tombstone') return;
    if (!u.holder.welded(h.id, vesselId, intoVesselId, h.island.tick, this.epochOf(h.id))) {
      this.tell('effect', { kind: 'log', what: 'weld', detail: `the weld of "${vesselId}" into "${intoVesselId}" at tick ${h.island.tick} is not followed by the directory: the two are not both vessels of island ${h.id}` });
      return;
    }
    this.renamed(h, vesselId);
    h.replan.add(intoVesselId);
  }

  /**
   * A PIECE THE ISLAND ISSUED UNDER AN ID THE DIRECTORY ISSUED BEFORE, TO A VESSEL THAT IS GONE (review 3 of
   * contact-docking, finding 1: two craft of one vehicle, a weld across their wrecks and a break of it, the lineage's own
   * piece of that name destroyed - the island's fault, whose cure is the island's; F20). The directory refused it
   * (`lineage.bornInIsland`); until F20 it threw "was issued before" out of `absorb`, through the step, the executor and
   * the pass: every island after it in the pass was not run. NOW THE PIECE IS NOT BORN, IN THE DIRECTORY OR IN THE
   * ISLAND: the host takes it out of the island at the island's tick (a `remove` row: a replay takes it out where the
   * live island did, and every session aboard is handed the `remove` operation, so a replica holds the island as it
   * is), nobody is told of a vessel born or gone, and the fault is counted (`refusedBirths`) and said (a `log` effect
   * with the id, the island and the vessel it came off). SINCE THE IDENTITY SCHEME (island codec 8, contact-docking-14;
   * request universe-directory-48) the island makes no id twice by construction - a piece is named by its root part's
   * origin and count - so this is the backstop of a fault that should not come, met only by a birth made by hand
   * (tests/universe/refused-birth.test.ts). WHY NOT A FRESH ID: an id the directory would issue in the island's place is
   * of a form the vessel package's rule of ids does not make; removed, the island and the directory hold one truth
   * with nothing of either's rule bent - the simpler truth. Its price: the piece's parts are lost to the world (a piece
   * of wreckage, in every case the review flew). Switch `host.refusedBirth`.
   */
  private refusedBirth(h: HostedIsland, vesselId: string, fromVesselId: string, whose: string): void {
    this.refusedBirths++;
    const detail = `a piece born in island ${h.id} at tick ${h.island.tick} off "${fromVesselId}" under the id "${vesselId}", which the directory issued before to ${whose}, is not born: it is taken out of the island (the island issued an id twice)`;
    this.refusedBirthLast = detail;
    this.row(h, 'remove', h.island.tick, { vesselId, reason: 'removed' });
    if (this.queuedInputs.size > 0) this.dropQueued(h, vesselId);
    h.island.remove(vesselId, 'removed');
    h.replan.delete(vesselId);
    this.tell('effect', { kind: 'log', what: 'born', detail });
  }

  /** A row that a dock or an undock made a tombstone while its vessel lives on under another id: what the host kept by the id goes with it. Nothing is gone: no fate is told. */
  private renamed(h: HostedIsland, vesselId: string): void {
    this.home.delete(vesselId);
    if (this.carried.delete(vesselId)) this.putCarried(vesselId);
    if (this.cadence !== null && this.orders.delete(vesselId)) this.put('host', `order/${vesselId}`, null);
    this.policy.drop(`vessel:${vesselId}`);
    h.replan.delete(vesselId);
    this.cloneOf(h.id, vesselId, false);
    // (What a pilot was told is queued for a vessel of that id is never applied: the island holds none.)
    if (this.queuedInputs.size > 0) this.dropQueued(h, vesselId);
  }

  private bornOf(island: Island, m: IslandMember): BornVessel {
    const v = m.vessel;
    const s = island.stateOf(v.id)!;
    // The craft of a vessel that comes into being are part of IT from this tick: what counts from a piece's own
    // beginning (the lifetime of a fragment, 15.5; seniority in an assembly) does not inherit the tick of the
    // craft it came off. (The vessel's own `age` counts from the separation too.)
    const crafts = this.craftsOf(v).map((c) => ({ ...c, joinedTick: island.tick }));
    const state = this.rowState(v, island.bodyId, s.r, s.v, island.tick);
    return { id: v.id, kind: this.kindOf(v, crafts), crafts, bodyId: island.bodyId, landed: state.landed, r: state.r, v: state.v, radius: rowRadius(v), massKg: v.mp.mass, at: island.tick };
  }

  /** What the directory is told of a member at the island's tick. */
  private reportOf(island: Island, m: IslandMember, replan: boolean): VesselReport {
    const v = m.vessel;
    const s = island.stateOf(v.id)!;
    const state = this.rowState(v, island.bodyId, s.r, s.v, island.tick);
    const free = v.hold === null;
    // Not coasting: something of its own acts on it (a stage sequence, an engine), or the air does.
    const integrated = anyPending(v) || anyEngineBurning(v) || (free && this.inAir(island.bodyId, state.r, island.ut));
    // (What integrates it, by the island's own names: nothing, or only who is near, or a run that was asked for.)
    const cause = island.integrationCause(v.id);
    const coasts = !integrated && (cause === null || cause === 'margin' || cause === 'entry');
    return { vesselId: v.id, bodyId: island.bodyId, landed: state.landed, r: state.r, v: state.v, integrated, inContact: free && v.contact.anyContact, softCapture: island.captures.some((c) => c.a === v.id || c.b === v.id), replan, radius: rowRadius(v), massKg: v.mp.mass, still: this.cadence !== null && m.mode !== 'integrated', coasts };
  }

  /** Tell the directory where the island stands (its members that are not Armed: an Armed member is on the conic its row holds). */
  report(h: HostedIsland): boolean {
    const rec = this.u.islands.get(h.id);
    if (!rec) return false;
    const island = h.island;
    const reports: VesselReport[] = [];
    // (By vessel id: the order of a record's set is the order things happened in, which a restored directory does not have.)
    for (const id of [...rec.vessels].sort(byId)) {
      const replan = h.replan.has(id);
      if (!replan && island.tierOf(id) === 'armed') continue;
      const m = island.member(id);
      if (m) reports.push(this.reportOf(island, m, replan));
    }
    h.replan.clear();
    this.touched(h);
    let ok = this.u.holder.report(h.id, rec.epoch, island.tick, reports, island.thresholdWatch());
    if (!ok && rec.heldFor.has('reservation')) {
      // U4: it holds at its tick until the reservation is answered; in process the answer is immediate.
      this.reserve(h, true);
      ok = this.u.holder.report(h.id, rec.epoch, island.tick, reports, island.thresholdWatch());
    }
    return ok;
  }

  /**
   * U4 RESERVE: before a copy may leave the Armed tier (a member is inside its armed margin: the island's own
   * test, at control ticks) the island asks for the vessel's reservation. `all`: the directory holds the
   * island for one: every copy without a grant is asked for.
   */
  private reserve(h: HostedIsland, all: boolean): void {
    const rec = this.u.islands.get(h.id);
    if (!rec) return;
    for (const copy of [...rec.copies.values()].sort((a, b) => (a.vesselId < b.vesselId ? -1 : a.vesselId > b.vesselId ? 1 : 0))) {
      if (copy.reservation === 'granted') continue;
      if (!all && h.island.integrationCause(copy.vesselId) !== 'margin') continue;
      this.u.beginReservation(h.id, copy.vesselId);
      this.u.holder.reserve(h.id, rec.epoch, copy.vesselId);
      this.drain();
    }
  }

  /**
   * How far an island may coast on rails before formation must look again (7.3: formation is driven by
   * predicted approach), ticks: the smallest reach time of an object that is not in it (an object of its
   * clock, a passive vessel of its neighbour list), and never longer than the neighbour list is good for.
   * At least one control tick.
   */
  private formationHorizon(h: HostedIsland): number {
    const island = h.island;
    const tick = island.tick;
    const list = this.neighbours.get(h.id);
    const refresh = Math.max(CONTROL_TICK_STEPS, Math.round(this.u.rules.claim.neighbourRefresh * TPS));
    let horizon = list ? Math.max(CONTROL_TICK_STEPS, list.tick + refresh - tick) : refresh;
    const look = (r: Vec3, v: Vec3, radius: number): void => {
      const tau = island.reach({ r, v, radius }).tau;
      if (Number.isFinite(tau)) horizon = Math.min(horizon, Math.max(CONTROL_TICK_STEPS, Math.floor(tau * TPS)));
    };
    const far = this.fars.get(h.clockId);
    if (far) {
      for (const o of far.objects) {
        if (o.removed || o.waiting || o.bodyId !== island.bodyId) continue;
        const at = this.farStateAt(far, o, tick);
        look(at.r, at.v, structureOf(o.vessel).boundingRadius);
      }
    }
    for (const id of list?.ids ?? []) {
      const rec = this.u.vessels.get(id);
      if (!rec || rec.status !== 'passive' || island.member(id)) continue;
      const s = this.passiveStateAt(rec, island.bodyId, Math.max(tick, rec.headTick));
      if (s) look(s.r, s.v, rec.radius);
    }
    return Math.min(horizon, this.approachHorizon(h, horizon));
  }

  /**
   * How far an island may coast before a member of ANOTHER island of its clock about its body could be inside
   * the join distance (the island's own reach time, with the worst-case mutual acceleration), ticks; at least
   * one control tick. The merge is decided before that (`mergePass`): no rails advance passes an encounter of
   * two islands, whoever asks for the advance. An island that stands at an earlier or a later tick is judged
   * where it stands, with the difference taken off the time.
   */
  private approachHorizon(h: HostedIsland, wanted: number): number {
    let horizon = Infinity;
    if (this.islands.size < 2 || ruleOff('merge.predicted')) return horizon;
    const island = h.island;
    const look = (other: HostedIsland): void => {
      const apart = Math.abs(other.island.tick - island.tick);
      for (const m of other.island.members) {
        // (Where the member IS at this island's tick: an island that rests stands at an earlier one. Only a member
        // that is integrated elsewhere is judged where it stands, with the difference taken off the time.)
        const s = this.memberStateAt(other, m, island.tick);
        const tau = island.reach({ r: s.r, v: s.v, radius: structureOf(m.vessel).boundingRadius }).tau;
        if (Number.isFinite(tau)) horizon = Math.min(horizon, Math.max(CONTROL_TICK_STEPS, Math.floor(tau * TPS) - (s.exact ? 0 : apart)));
      }
    };
    const grid = this.islandGrid(h);
    if (grid.count < 2) return horizon;
    for (const id of this.islandsNear(h, grid)) look(this.islands.get(id)!);
    // An island with no member in the cells about this one is further than a cell's edge from every member: it
    // cannot be inside the join distance sooner than this, at the worst closing speed and acceleration. While
    // the caller wants no more than that (or a near island allows no more), the others need not be asked.
    const c = this.u.rules.claim;
    const closing = 2 * (grid.vmax + c.reachAcceleration * grid.spread);
    const gap = grid.size - 2 * grid.rmax - grid.vmax * grid.spread - (c.joinDistanceBase + c.joinClosingTime * closing);
    const beyond = Math.max(CONTROL_TICK_STEPS, Math.floor(reachTime(gap, closing, c.reachAcceleration) * TPS) - Math.ceil(grid.spread * TPS));
    if (Math.min(horizon, wanted) <= beyond) return horizon;
    // The caller wants to coast further than the grid vouches for: every island is asked, as before there was a grid.
    for (const other of this.islands.values()) if (other !== h && other.clockId === h.clockId && other.island.bodyId === island.bodyId) look(other);
    return horizon;
  }

  /** The grid of the islands of `h`'s clock about its body, made again when it is out of date (`IslandGrid`). */
  private islandGrid(h: HostedIsland): IslandGrid {
    const key = `${h.clockId}|${h.island.bodyId}`;
    const known = this.islandGrids.get(key);
    if (known && known.version === this.islandsVersion && h.island.tick <= known.maxTick) return known;
    const c = this.u.rules.claim;
    let maxTick = -Infinity;
    let minTick = Infinity;
    let vmax = 0;
    let rmax = 0;
    let count = 0;
    const members: { id: string; r: Vec3 }[] = [];
    const about: HostedIsland[] = [];
    for (const o of this.islands.values()) {
      if (o.clockId !== h.clockId || o.island.bodyId !== h.island.bodyId) continue;
      about.push(o);
      maxTick = Math.max(maxTick, o.island.tick);
    }
    count = about.length;
    // EVERY MEMBER WHERE IT IS AT THE LATEST TICK ANY OF THE ISLANDS STANDS AT (`memberStateAt`): an island that
    // rests is put where its conic has carried it, not where it stood up to a look of formation ago. Only an
    // island with a member that is integrated at another tick is in the grid where it stood, and counts in the
    // spread the cells allow for.
    minTick = maxTick;
    for (const o of about) {
      for (const m of o.island.members) {
        const s = this.memberStateAt(o, m, maxTick);
        if (!s.exact) minTick = Math.min(minTick, o.island.tick);
        vmax = Math.max(vmax, v3.len(s.v));
        rmax = Math.max(rmax, structureOf(m.vessel).boundingRadius);
        members.push({ id: o.id, r: s.r });
      }
    }
    // (An island steps up to a control tick past the grid's latest tick before it asks again.)
    const spread = (maxTick - minTick + CONTROL_TICK_STEPS) / TPS;
    const closing = 2 * (vmax + c.reachAcceleration * spread);
    const join = c.joinDistanceBase + c.joinClosingTime * closing;
    // What the merge rule looks at (`approachTick`: inside the join distance, a control tick of relative motion and
    // the thrust of the look-ahead within the closing time, from where the two stand, the lagging one brought
    // forward), and what a rails advance may not pass within a neighbour refresh.
    const ahead = c.joinClosingTime + CONTROL_TICK_STEPS / TPS;
    const merge = join + 2 * rmax + closing * (c.joinClosingTime + 2 * CONTROL_TICK_STEPS / TPS + 3 * spread) + c.reachAcceleration * ahead * (ahead / 2 + c.armedClosingTime);
    const size = Math.max(merge, join + 2 * rmax + closing * (c.neighbourRefresh + spread) + (c.reachAcceleration * c.neighbourRefresh * c.neighbourRefresh) / 2);
    const cells = new Map<number, string[]>();
    for (const m of members) {
      const cell = cellKey(cellOf(m.r.x, size), cellOf(m.r.y, size), cellOf(m.r.z, size));
      const ids = cells.get(cell);
      if (!ids) cells.set(cell, [m.id]);
      else if (ids[ids.length - 1] !== m.id) ids.push(m.id);
    }
    const grid: IslandGrid = { version: this.islandsVersion, maxTick, spread, count, size, vmax, rmax, cells };
    if (!known && this.islandGrids.size >= SHELL_GRIDS_KEPT) this.islandGrids.delete(this.islandGrids.keys().next().value as string);
    this.islandGrids.set(key, grid);
    return grid;
  }

  /** The islands of the grid with a member in the cells about a member of `h` (never `h`), by id. */
  private islandsNear(h: HostedIsland, grid: IslandGrid): string[] {
    const out = new Set<string>();
    for (const m of h.island.members) {
      // (Where the member is at the grid's tick, as the grid has it.)
      const s = this.memberStateAt(h, m, grid.maxTick);
      const cx = cellOf(s.r.x, grid.size);
      const cy = cellOf(s.r.y, grid.size);
      const cz = cellOf(s.r.z, grid.size);
      for (let ix = cx - 1; ix <= cx + 1; ix++) {
        for (let iy = cy - 1; iy <= cy + 1; iy++) {
          for (let iz = cz - 1; iz <= cz + 1; iz++) {
            const ids = grid.cells.get(cellKey(ix, iy, iz));
            if (ids) for (const id of ids) if (id !== h.id && this.islands.has(id)) out.add(id);
          }
        }
      }
    }
    return [...out].sort();
  }

  /**
   * WHAT THE HOST KEEPS APART FROM EVERY WELD (request universe-directory-26, item 1). Since contact-docking's
   * 42c12e25 the island's `protect` input sets the member's flag, which is ISLAND STATE (its bytes, its hash, the
   * member's outcome): a replay of the journal, a restored host and a migrated island have it from the journal and
   * the bytes, and nothing of it is kept beside the island. What the island cannot read off a member and the host
   * can: a vessel some pilot targets or sits in, or that the host's own hook names (`protects`: what a far set is
   * told today). At the control tick's upkeep, for every member that is a piece of debris (one craft that came off
   * another, without command authority: the only kind a weld takes), the flag is set where it is wanted and taken
   * back where it is not (a member of another kind that holds it is let go), by one input each, journaled and
   * applied at the island's tick, in vessel-id order. Switch `host.protect`.
   */
  private protectMembers(h: HostedIsland): void {
    if (ruleOff('host.protect')) return;
    const island = h.island;
    const changes: { vesselId: string; on: boolean }[] = [];
    for (const m of island.members) {
      const v = m.vessel;
      const piece = v.crafts.length === 1 && v.crafts[0]!.parent !== null && isDebris(v);
      if (!piece && !m.protected) continue;
      // (`protects`: the host's hook, or any pilot that targets or sits in it; asked only of a piece.)
      const want = piece && this.protects(v);
      if (want !== m.protected) changes.push({ vesselId: v.id, on: want });
    }
    // THE ISLAND'S PROTECTION CAP (request universe-directory-40 item 3; contact's 0563925c: at most `contactPairBudget`
    // pieces protected at once, a `protect` beyond it refused): a refused protection is not asked again - and not
    // journaled again - every look, but once more when a place frees (the island protects fewer than when it refused).
    // Transient: a restored host asks once again. Switch `host.protect.cap`.
    const protectedNow = island.members.filter((m) => m.protected).length;
    const cap = !ruleOff('host.protect.cap');
    if (cap && h.protectRefused && protectedNow < h.protectRefused.protectedCount) h.protectRefused = undefined;
    const asked = cap ? changes.filter((c) => !(c.on && h.protectRefused?.ids.has(c.vesselId))) : changes;
    if (asked.length === 0) return;
    for (const c of asked.sort((a, b) => byId(a.vesselId, b.vesselId))) {
      const input: IslandInput = { tick: island.tick, accountId: DIRECTORY_ACCOUNT, seq: this.u.nextInputSeq(h.id) ?? 0, kind: 'protect', vesselId: c.vesselId, on: c.on };
      const receipt = this.giveInput(h, input);
      if (receipt.report) this.absorb(h, receipt.report);
      if (c.on && island.member(c.vesselId)?.protected !== true) {
        h.protectRefused ??= { ids: new Set(), protectedCount: 0 };
        h.protectRefused.ids.add(c.vesselId);
        h.protectRefused.protectedCount = island.members.filter((m) => m.protected).length;
      }
    }
    this.touched(h);
  }

  /** Control-tick cadence: the report, the reservations, formation, the Reduced pieces of the clock, the range. */
  private upkeep(h: HostedIsland): void {
    const before = h.upkeepTick;
    h.upkeepTick = h.island.tick;
    this.touched(h);
    this.onClock(h);
    // On its way to the tick the directory holds it at (a jump it could not make on rails: `land`): it reports
    // and forms when it stands there, not before.
    if ((this.u.islands.get(h.id)?.tick ?? h.island.tick) > h.island.tick) {
      this.putNear(h);
      return;
    }
    this.report(h);
    this.drain();
    if (!this.islands.has(h.id)) return;
    this.reconcile(h);
    this.protectMembers(h);
    this.reserve(h, this.u.islands.get(h.id)?.heldFor.has('reservation') ?? false);
    this.form(h);
    this.reportFar(h.clockId, h.island.tick);
    if (this.padDuties && this.islands.has(h.id)) this.range(h, before);
    this.fragments(h);
    // The expiry sweep of 15.5 when it is due (its budgets are the directory's; nothing else calls it here).
    this.u.sweepIfDue();
    this.drain();
    this.far(h.clockId).compact();
    if (this.islands.get(h.id) === h) this.putNear(h);
  }

  /**
   * 7.4, 15.5: an uncontrollable fragment lighter than `contact.fragmentMassLimit` lives
   * `contact.fragmentLifetime` of simulation, in an island or outside it: the host removes what it holds of
   * the island's clock when that is over (reason `expired`, told like every removal).
   */
  private fragments(h: HostedIsland): void {
    const c = this.u.rules.contact;
    const over = (v: Vessel, age: number): boolean => v.mp.mass < c.fragmentMassLimit && age > c.fragmentLifetime;
    const gone: string[] = [];
    if (this.islands.has(h.id)) for (const m of h.island.members) if (!m.attended && !m.controllable && over(m.vessel, m.vessel.age)) gone.push(m.vessel.id);
    // (An object outside the islands is as old as the island's tick says, by the far set's own rule (`FarSet.stampAges`):
    // the age its vessel was last stamped with is of whichever island of the clock stepped last.)
    const tick = h.island.tick;
    for (const o of this.far(h.clockId).objects) if (!o.removed && !o.controllable && over(o.vessel, ((o.waiting ? o.reducedTick : tick) - o.bornTick) / TPS)) gone.push(o.vessel.id);
    for (const id of gone) this.u.remove(id, 'expired', true);
    if (gone.length > 0) this.drain();
  }

  /** Formation about an island (ARCHITECTURE 7.3; the module comment). */
  form(h: HostedIsland): void {
    const island = h.island;
    const u = this.u;
    const rec = u.islands.get(h.id);
    if (!rec) return;
    const far = this.far(h.clockId);
    const members = island.members;
    let changed = false;
    if (members.length > 1 || !members[0]?.attended) {
      const keep = new Set<string>();
      const groups: Set<string>[] = [];
      for (const m of members) {
        if (!m.attended || keep.has(m.vessel.id)) continue;
        const group = new Set(island.linkedTo(m.vessel.id));
        groups.push(group);
        for (const id of group) keep.add(id);
      }
      // Attended vessels that have parted from each other: the island splits, ON THE SAME CLOCK (5.2: membership
      // is sticky). The group of the anchor stays; every other group is an island of its own from this tick.
      if (groups.length > 1) {
        const anchor = island.anchorId;
        for (const group of groups) {
          if (anchor !== null && group.has(anchor)) continue;
          if (u.holder.split(h.id, [...group].filter((id) => rec.vessels.has(id)).sort(), this.epochOf(h.id))) changed = true;
          this.drain();
        }
        if (!this.islands.has(h.id)) return;
      }
      for (const m of members.slice()) {
        const v = m.vessel;
        if (keep.has(v.id) || anyPending(v) || anyEngineBurning(v)) continue;
        if (this.part(h, far, m)) changed = true;
        if (!this.islands.has(h.id)) return;
      }
    }
    // Joining: every object of the clock is brought to the tick; one about the island's body inside the join
    // distance of a member enters it, in the far set's order, each seeing the members that joined before it.
    const tick = island.tick;
    for (const o of far.objects.slice()) {
      if (o.removed) continue;
      far.sync(o, tick);
      if (o.removed || o.waiting || o.bodyId !== island.bodyId) continue;
      // A Reduced piece that another island of the clock has stepped PAST this tick (the far set is stepped by
      // whichever island is ahead in the pass) is not judged here: its state is of a later tick than the members
      // it would be measured against, and it cannot enter an island that stands before it (U1; `islands.absorb`
      // refuses it too). The island looks again at its next control tick.
      if (o.tier === 'reduced' && o.reducedTick > tick) continue;
      const at = far.stateAt(o, tick);
      const reach = island.reach({ r: at.r, v: at.v, radius: structureOf(o.vessel).boundingRadius });
      if (!reach.joins) continue;
      const row = u.vessels.get(o.vessel.id);
      if (!row) continue;
      const ok = row.status === 'passive' ? u.holder.admit(h.id, row.id, { gap: reach.distance, closingSpeed: reach.closingSpeed }, this.epochOf(h.id)).ok : row.status === 'reduced' ? u.holder.absorb(h.id, row.id, this.epochOf(h.id)) : false;
      if (!ok) continue;
      this.drain();
      changed = true;
    }
    if (this.islands.has(h.id) && this.strangers(h)) changed = true;
    if (changed && this.islands.has(h.id)) {
      island.refreshMargins();
      this.row(h, 'margins', island.tick, null);
    }
  }

  /**
   * U4 ADMIT for the passive vessels that are NOT among the objects of the island's own clock (a parked ship of
   * another pilot, a station, debris of another clock): the directory's rows about the island's body. The
   * candidates are a NEIGHBOUR LIST (7.3), made again every `neighbourRefresh` of the island's clock: every
   * passive row that could come inside the join distance before the next refresh, by its distance, the relative
   * speed and the worst-case mutual acceleration. Each candidate is judged at every control tick on its state
   * at the island's tick. True when a copy was admitted.
   */
  private strangers(h: HostedIsland): boolean {
    const u = this.u;
    const island = h.island;
    const tick = island.tick;
    const refresh = Math.max(1, Math.round(this.u.rules.claim.neighbourRefresh * TPS));
    let list = this.neighbours.get(h.id);
    if (!list || tick < list.tick || tick - list.tick >= refresh || list.bodyId !== island.bodyId) {
      list = { tick, bodyId: island.bodyId, ids: this.scanNeighbours(h) };
      this.neighbours.set(h.id, list);
      // (The list and the tick it was made at decide when a copy is admitted: written with the scan, `putNear`.)
      this.putNear(h);
    }
    let any = false;
    for (const id of list.ids) {
      const rec = u.vessels.get(id);
      if (!rec || rec.status !== 'passive' || rec.headTick > tick || island.member(id)) continue;
      const s = this.passiveStateAt(rec, island.bodyId, tick);
      if (!s) continue;
      const reach = island.reach({ r: s.r, v: s.v, radius: rec.radius });
      if (!reach.joins) continue;
      if (!u.holder.admit(h.id, id, { gap: reach.distance, closingSpeed: reach.closingSpeed }, this.epochOf(h.id)).ok) continue;
      this.drain();
      any = true;
    }
    return any;
  }

  /**
   * The neighbour list of an island as the store holds it (`host/near/<id>`). THE EMPTY LIST OF THE TICK FORMATION
   * LAST LOOKED AT IS WRITTEN AS NOTHING: an island alone in its neighbourhood makes that list again at every
   * refresh, and a restored host reads the absence so (`settled`). A list with a vessel in it, a list of an
   * earlier look, and an island formation has looked at without ever making one (tick -1) are documents.
   */
  private putNear(h: HostedIsland): void {
    const list = this.neighbours.get(h.id);
    let doc: StoredValue | null;
    if (!list) doc = h.upkeepTick >= 0 ? { tick: -1, bodyId: '', ids: [] } : null;
    else doc = list.ids.length === 0 && list.tick === h.upkeepTick && list.bodyId === h.island.bodyId ? null : { tick: list.tick, bodyId: list.bodyId, ids: [...list.ids] };
    this.put('host', `near/${h.id}`, doc);
  }

  /** The state of a passive row about `bodyId` at `tick` on its committed coast; null when it is not about that body there, or not computed. */
  private passiveStateAt(rec: PortVessel, bodyId: string, tick: number): { r: Vec3; v: Vec3 } | null {
    const u = this.u;
    if (rec.landed) {
      if (rec.bodyId !== bodyId) return null;
      const s = u.stateAt(rec, tick);
      if (!s) return null;
      const about = u.system.stateRoot(bodyId, tick / TPS);
      return { r: v3.sub(s.r, about.r), v: v3.sub(s.v, about.v) };
    }
    if (u.shells.get(rec.bodyId)?.has(rec.id)) {
      // A closed orbit that is clear for ever: one conic, evaluated without keeping a chain for it.
      if (rec.bodyId !== bodyId) return null;
      const at = propagate(makeOrbit(bodyId, u.system.body(bodyId).mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), tick / TPS);
      return { r: at.r, v: at.v };
    }
    const s = u.localState(rec, tick);
    return s && s.bodyId === bodyId ? { r: s.r, v: s.v } : null;
  }

  /** The neighbour list of an island as a scan makes it now (diagnostics and the measurement of its cost; the host keeps its own, refreshed every `neighbourRefresh`). */
  neighboursOf(islandId: string): string[] {
    const h = this.islands.get(islandId);
    return h ? this.scanNeighbours(h) : [];
  }

  private scanNeighbours(h: HostedIsland): string[] {
    const u = this.u;
    const island = h.island;
    const tick = island.tick;
    const anchorId = island.anchorId;
    const anchor = anchorId !== null ? island.stateOf(anchorId) : null;
    if (!anchor) return [];
    // How far the island reaches from its anchor.
    let extent = 0;
    for (const m of island.members) {
      const s = island.stateOf(m.vessel.id)!;
      extent = Math.max(extent, v3.dist(s.r, anchor.r) + structureOf(m.vessel).boundingRadius);
    }
    const c = u.rules.claim;
    const seconds = this.u.rules.claim.neighbourRefresh;
    const out: string[] = [];
    // THE RADIAL BAND: a row whose conic stays outside the shell the island can reach before the next refresh is
    // not propagated at all. The shell: the anchor's radius, the island's extent, and the slack below with the
    // largest relative speed two coasting vessels at this radius can have (each under the escape speed there).
    const mu = u.system.body(island.bodyId).mu;
    const radius = v3.len(anchor.r);
    const fastest = v3.len(anchor.v) + Math.sqrt((2 * mu) / Math.max(1, radius - extent));
    const shell = extent + c.joinDistanceBase + (seconds + c.joinClosingTime) * fastest + 0.5 * c.reachAcceleration * seconds * seconds;
    const look = (id: string, coasting: boolean): void => {
      const rec = u.vessels.get(id);
      if (!rec || rec.status !== 'passive' || rec.headTick > tick + seconds * TPS) return;
      // The objects of the island's own clock are judged on their own states, every control tick (`form`).
      if (this.home.get(id) === h.clockId) return;
      if (coasting) {
        const band = bandOf(u, rec);
        if (band.rp - rec.radius > radius + shell || band.ra + rec.radius < radius - shell) return;
      }
      const s = this.passiveStateAt(rec, island.bodyId, Math.max(tick, rec.headTick));
      if (!s) return;
      const rel = v3.dist(s.v, anchor.v);
      const slack = c.joinDistanceBase + (seconds + c.joinClosingTime) * rel + 0.5 * c.reachAcceleration * seconds * seconds;
      if (v3.dist(s.r, anchor.r) - extent - rec.radius <= slack) out.push(id);
    };
    // The clear orbits about the body are asked of THE GRID of this refresh interval (a coarse spatial hash, built
    // once for every island that makes its list in the interval): the rows in the cells within reach of the anchor,
    // where the reach is the shell's slack and what a row can have moved since the grid's tick.
    const interval = Math.max(1, Math.round(seconds * TPS));
    const gridTick = Math.floor(tick / interval) * interval;
    const reach = shell + seconds * fastest;
    const grid = this.shellGrid(island.bodyId, gridTick, interval, reach);
    const span = Math.ceil(reach / grid.size);
    const cx = cellOf(anchor.r.x, grid.size);
    const cy = cellOf(anchor.r.y, grid.size);
    const cz = cellOf(anchor.r.z, grid.size);
    for (let ix = cx - span; ix <= cx + span; ix++) {
      for (let iy = cy - span; iy <= cy + span; iy++) {
        for (let iz = cz - span; iz <= cz + span; iz++) {
          const ids = grid.cells.get(cellKey(ix, iy, iz));
          if (ids) for (const id of ids) look(id, true);
        }
      }
    }
    for (const id of grid.ahead) look(id, true);
    for (const id of u.wanderers) look(id, false);
    return out.sort();
  }

  /**
   * The clear orbits about a body in a grid of cubic cells at a tick of the neighbour grid (a multiple of the
   * refresh interval): each row where its conic puts it at that tick, or where it stands at its head when its
   * head lies within the interval (it moves less than an interval's flight from there to any tick of the
   * interval: the asker's reach covers that). One propagation per row per interval, whatever the number of
   * islands; a row whose head is after the interval is kept beside the grid (`ahead`). A
   * grid is made again when the count of the body's clear orbits has changed; a handful of ticks are kept (the
   * islands of other clocks stand at other ticks).
   */
  private shellGrid(bodyId: string, gridTick: number, interval: number, size: number): ShellGrid {
    const u = this.u;
    const key = `${bodyId}@${gridTick}`;
    const set = u.shells.get(bodyId);
    const count = set ? set.size : 0;
    const known = this.shellGrids.get(key);
    // (The same rows as when it was made: as many, and none has entered a shell since. A count alone is the same
    // after one row left and another came, and a grid that misses a row misses a neighbour.)
    if (known && known.count === count && known.entered === u.shellSeq) return known;
    const grid: ShellGrid = { size, count, entered: u.shellSeq, cells: new Map(), ahead: [] };
    const mu = u.system.body(bodyId).mu;
    for (const id of set ?? []) {
      const rec = u.vessels.get(id);
      if (!rec || rec.status !== 'passive') continue;
      if (rec.headTick > gridTick + interval) {
        grid.ahead.push(id);
        continue;
      }
      const r = rec.headTick >= gridTick ? rec : propagate(makeOrbit(bodyId, mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), gridTick / TPS).r;
      const cell = cellKey(cellOf(r.x, size), cellOf(r.y, size), cellOf(r.z, size));
      const ids = grid.cells.get(cell);
      if (ids) ids.push(id);
      else grid.cells.set(cell, [id]);
    }
    if (!known && this.shellGrids.size >= SHELL_GRIDS_KEPT) this.shellGrids.delete(this.shellGrids.keys().next().value as string);
    this.shellGrids.set(key, grid);
    return grid;
  }

  /**
   * MERGING BY PREDICTED APPROACH (6.1, 7.3). Two islands of one clock about one body merge at the tick at
   * which a member of one WILL BE inside the join distance of a member of the other, decided as soon as that
   * tick lies within `claim.joinClosingTime` of the later of the two islands (`approachTick`: the pair's
   * relative motion from where the two stand, the lagging one brought to the other's tick). Both are told the
   * tick and neither steps past it (`mergeAt`, a journaled input; a rails advance lands on it); when both stand
   * there the island that holds the anchor of the union takes the other's vessels, by value, with their seats.
   * The join distance leaves `joinDistanceBase - armedMarginBase` and the same closing time to the armed
   * margin, where contact begins to be evaluated: the pair is in ONE island before that, at any closing speed,
   * whether the islands keep step, one lags, or one coasts on rails while the other integrates (an island
   * never coasts further than another island's member could take to reach it: `formationHorizon`).
   */
  mergePass(about?: HostedIsland): void {
    if (this.islands.size < 2) return;
    // The pairs of the island that has just advanced (a pair changes only when one of its two does), or of every
    // island in turn. The partners come from the grid of the clock's islands about the body (`IslandGrid`): an
    // island with no member in the cells about this one cannot come inside the join distance within the lead.
    const list = about ? [about] : [...this.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const h of list) {
      if (!this.islands.has(h.id)) continue;
      const partners = new Set(this.islandsNear(h, this.islandGrid(h)));
      // (The island a merge is pending with, wherever the grid has it.)
      const with_ = this.u.islands.get(h.id)?.mergeWith ?? null;
      if (with_ !== null && this.islands.has(with_)) partners.add(with_);
      for (const id of [...partners].sort()) {
        const o = this.islands.get(id);
        if (!o || !this.islands.has(h.id)) continue;
        const a = h.id < o.id ? h : o;
        const b = h.id < o.id ? o : h;
        if (a.clockId !== b.clockId || a.island.bodyId !== b.island.bodyId) continue;
        const ra = this.u.islands.get(a.id);
        const rb = this.u.islands.get(b.id);
        if (!ra || !rb) continue;
        const pending = ra.mergeWith === b.id && rb.mergeWith === a.id;
        if (!pending) {
          if (ra.mergeTick !== null || rb.mergeTick !== null) continue;
          const at = this.approachTick(a, b);
          if (at === null || !this.u.holder.decideMerge(a.id, b.id, at, [this.epochOf(a.id), this.epochOf(b.id)])) continue;
          this.drain();
        }
        const tick = this.u.islands.get(a.id)?.mergeTick ?? null;
        if (tick === null || a.island.tick !== tick || b.island.tick !== tick) continue;
        // Both stand at the merge tick: the directory is told where, then the flip.
        this.report(a);
        this.report(b);
        this.u.holder.completeMerge(a.id, b.id, [this.epochOf(a.id), this.epochOf(b.id)]);
        this.drain();
        const kept = this.islands.get(a.id) ?? this.islands.get(b.id);
        if (kept) {
          kept.island.refreshMargins();
          this.row(kept, 'margins', kept.island.tick, null);
        }
      }
    }
  }

  /**
   * The first control tick, from the later of the two islands' ticks on and within `claim.joinClosingTime` of
   * it, at which a member of `b` is inside the join distance of a member of `a`: the islands' own rule (the gap
   * between the bounding spheres against `joinDistanceBase + joinClosingTime x closing speed`) on the pair's
   * relative motion, each member on a straight line from its state at its island's tick. Null when no pair
   * comes that near within the lead. Over the lead a straight line is the coast to within the tide of the pair's
   * separation (centimetres); a pair that changes course is judged again at the next control tick, until its
   * merge tick is decided.
   *
   * THE MARGIN OF THE PREDICTION (review 2, N5). The two must be ONE island before either is inside the other's
   * armed margin, at every closing speed, coasting or under thrust. Two things stood between the rule above
   * and that:
   *   1. A MERGE TICK IS A CONTROL TICK, and the first control tick INSIDE the join distance is up to a control
   *      tick of relative motion inside it: 2,000 m at 60 km/s, where the join distance leaves 800 m to the armed
   *      margin (seen: two islands at a gap of 119,449 m, armed margin 120,200 m). The tick is the first at which
   *      the pair is within ONE CONTROL TICK OF ITS RELATIVE SPEED of the join distance: at the tick before it was
   *      not, so at this one it is still outside the join distance itself (switch `merge.tickAhead`).
   *   2. A MOVER UNDER THRUST is nearer at the merge tick than its straight line, and closes faster: by the
   *      worst-case mutual acceleration of the rules (`claim.reachAcceleration`, the bound every reach time is
   *      computed with) over the look-ahead (the lead and that control tick), `a t^2 / 2` of distance and
   *      `armedClosingTime x a t` of armed margin. What the join distance does not already leave to the armed
   *      margin at the pair's closing speed is added (`thrustAhead`: nothing with the default rules, where the
   *      two bases are 800 m apart; switch `merge.thrustAhead`).
   */
  private approachTick(a: HostedIsland, b: HostedIsland): number | null {
    const c = this.u.rules.claim;
    const lead = c.joinClosingTime;
    const at = Math.max(a.island.tick, b.island.tick);
    const first = Math.ceil(at / CONTROL_TICK_STEPS) * CONTROL_TICK_STEPS;
    const da = (at - a.island.tick) / TPS;
    const db = (at - b.island.tick) / TPS;
    const controlTick = ruleOff('merge.tickAhead') ? 0 : CONTROL_TICK_STEPS / TPS;
    const ahead = lead + CONTROL_TICK_STEPS / TPS;
    const thrust = ruleOff('merge.thrustAhead') ? 0 : c.reachAcceleration * ahead * (ahead / 2 + c.armedClosingTime);
    /** What the thrust of the look-ahead needs beyond what the join distance leaves to the armed margin at this closing speed, m. */
    const thrustAhead = (closing: number): number => Math.max(0, thrust - (c.joinDistanceBase - c.armedMarginBase) - (c.joinClosingTime - c.armedClosingTime) * closing);
    // (The mutation: only where the two stand now is looked at, as before this rule: a pair that is already inside.)
    const steps = ruleOff('merge.predicted') ? 0 : Math.ceil((lead * TPS) / CONTROL_TICK_STEPS);
    let best: number | null = null;
    // (Each member where it IS at the later tick, `memberStateAt`: on its conic or at rest, exactly; only one that is
    // integrated at the earlier tick is brought forward on a straight line.)
    const membersB = b.island.members.map((m) => ({ s: this.memberStateAt(b, m, at), radius: structureOf(m.vessel).boundingRadius }));
    for (const ma of a.island.members) {
      const sa = this.memberStateAt(a, ma, at);
      const ra = structureOf(ma.vessel).boundingRadius;
      for (const mb of membersB) {
        const w = v3.sub(mb.s.v, sa.v);
        const d0 = v3.sub(v3.addScaled(mb.s.r, mb.s.v, mb.s.exact ? 0 : db), v3.addScaled(sa.r, sa.v, sa.exact ? 0 : da));
        const reach = ra + mb.radius;
        const speed = v3.len(w);
        // Not inside within the lead at any closing speed: the next pair.
        if (v3.len(d0) - reach > c.joinDistanceBase + (c.joinClosingTime + lead + controlTick) * speed + (first - at) / TPS * speed + thrust) continue;
        for (let k = 0; k <= steps; k++) {
          const tick = k === 0 ? at : first + (k - 1) * CONTROL_TICK_STEPS;
          if (best !== null && tick >= best) break;
          const d = v3.addScaled(d0, w, (tick - at) / TPS);
          const dist = v3.len(d);
          const closing = dist > 0 ? Math.max(0, -v3.dot(d, w) / dist) : 0;
          if (dist - reach <= c.joinDistanceBase + c.joinClosingTime * closing + controlTick * speed + thrustAhead(closing)) {
            best = tick;
            break;
          }
        }
      }
    }
    return best;
  }

  /** A member that has parted leaves its island, as far as the directory and the far set take it. True when it left. */
  private part(h: HostedIsland, far: FarSet, m: IslandMember): boolean {
    const u = this.u;
    const island = h.island;
    const v = m.vessel;
    const id = v.id;
    const rec = u.islands.get(h.id);
    if (rec?.copies.has(id)) {
      // An uncommitted copy: released, and the vessel is exactly as it was (U4).
      const ok = u.holder.release(h.id, id, this.epochOf(h.id));
      this.drain();
      return ok;
    }
    const row = u.vessels.get(id);
    if (!row || row.islandId !== h.id) return false;
    let ok: boolean;
    // The row follows the vessel before the directory judges it: where it is, whether anybody can command it,
    // and that nothing acts on it (the island's own rule let it go: nothing pending, nothing burning).
    const s = island.stateOf(id)!;
    const state = this.rowState(v, island.bodyId, s.r, s.v, island.tick);
    const settleRow = (): void => u.rowSettled(id, island.tick, island.bodyId, state.landed, state.r, state.v, isControllable(v));
    const epoch = this.epochOf(h.id);
    if (v.hold !== null) {
      settleRow();
      ok = u.holder.toPassive(id, epoch);
    } else {
      const com = v3.add(s.r, quat.rotate(v.q, v.mp.com));
      // Debris in the air goes on in the Reduced tier; a ship in the air stays, at full fidelity.
      if (this.inAir(island.bodyId, com, island.ut)) ok = far.reducible(v) ? u.holder.toReduced(id, true, epoch) : false;
      // A SHIP AT ITS HORIZON STAYS TOO (U13): the island the directory opened for its fate stands at the last whole
      // tick before the air, where the ship is "not in the air" yet. Let go there it is passive, its fate begins at
      // once in the next island, and no island ever flies it (`Universe.atHorizon` reads the chain the fate starts by).
      else if (u.atHorizon(id, island.tick)) ok = false;
      else {
        settleRow();
        ok = u.holder.toPassive(id, epoch);
      }
    }
    this.drain();
    return ok;
  }

  /** The Reduced pieces of a clock, told to the directory at `tick`: where each is, and which have left the air on a coast. */
  private reportFar(clockId: string, tick: number): void {
    const far = this.fars.get(clockId);
    const clock = this.u.clocks.get(clockId);
    if (!far || !clock) return;
    this.unwrittenFars.add(clockId);
    for (const id of [...clock.vessels].sort(byId)) {
      const row = this.u.vessels.get(id);
      if (!row || row.status !== 'reduced') continue;
      const o = far.find(id);
      if (!o) continue;
      far.sync(o, tick);
      if (o.removed || o.waiting) continue;
      const at = o.tier === 'reduced' ? o.reducedTick : tick;
      const state = this.rowState(o.vessel, o.bodyId, o.vessel.r, o.vessel.v, at);
      if (this.u.reportReduced(id, Math.max(at, row.headTick), { bodyId: o.bodyId, ...state }, o.tier !== 'reduced')) this.drain();
    }
  }

  /** The shared range (9.4): a vehicle that has cleared its pad says so; one below the range-safety altitude is judged by its instantaneous impact point. */
  private range(h: HostedIsland, lookedAt: number): void {
    const u = this.u;
    const island = h.island;
    const rec = u.islands.get(h.id);
    if (!rec) return;
    const body = this.frames.info(island.bodyId);
    // (The range is where pads are: an impact point is never searched on a body without one, whose ground the host does not hold.)
    this.padBodies ??= new Set([...u.padPoints().values()].map((p) => p.bodyId));
    for (const id of this.padBodies.has(island.bodyId) ? [...rec.vessels].sort(byId) : []) {
      const row = u.vessels.get(id);
      if (!row || (row.pad === null && row.landed)) continue;
      const s = island.stateOf(id);
      if (!s) continue;
      const altitude = v3.len(s.r) - body.radius;
      // (Its instantaneous impact point: searched only below the range's altitude, once for the two rules that judge by it.)
      const judged = !row.landed && altitude < u.rules.pads.rangeSafetyAltitude;
      const impact = judged ? this.impactPoint(island.bodyId, s.r, s.v, island.ut) : null;
      // ON ITS PAD'S RECORD UNTIL THE RULE'S CONDITION (9.4; request universe-directory-12): its height over the
      // pad's point and its distance from it, the point turned to this instant with its body, AND NO LONGER A THREAT
      // TO THE PAD (`threatensPad`: above the range's altitude, or its impact point outside the pad's keep-out).
      // (About another body than its pad's it has left the pad by any measure.)
      if (row.pad !== null) {
        const pad = u.padPoints().get(row.pad);
        const at = pad && pad.bodyId === island.bodyId ? v3.scale(quat.rotate(this.frames.orientAt(island.bodyId, island.ut), dirFromLatLon(pad.latitude, pad.longitude)), body.radius + pad.altitude) : null;
        if (!pad || !at || (clearOfPad(u, v3.len(s.r) - v3.len(at), v3.dist(s.r, at)) && !threatensPad(u, pad, altitude, impact))) u.padCleared(id, island.tick);
      }
      if (!judged) continue;
      if (impact) u.rangeSafety(id, altitude, impact);
    }
    // (Once a second of the island: at the first look of each whole second, which for an island that is stepped is
    // the tick of that second, and for one that lands on rails or rests is its first landing in it.)
    if (Math.floor(island.tick / TPS) > Math.floor(lookedAt / TPS)) u.recoverResting();
    this.drain();
  }

  /** Where a vessel would come down if nothing acted on it but gravity from here on: the sub-point where its conic meets the reference sphere. */
  private impactPoint(bodyId: string, r: Vec3, v: Vec3, ut: number): { latitude: number; longitude: number } | null {
    const orbit = orbitOf(this.frames, bodyId, { r, v }, ut);
    const event = computeRailsEvent(this.frames, bodyId, orbit, ut);
    if (!event || (event.kind !== 'impact' && event.kind !== 'atmosphere')) return null;
    const at = railsStateAt(orbit, event.ut).r;
    const fixed = quat.rotateInv(this.frames.orientAt(bodyId, event.ut), v3.normalize(at));
    return { latitude: Math.atan2(fixed.z, Math.hypot(fixed.x, fixed.y)), longitude: Math.atan2(fixed.y, fixed.x) };
  }

  // -------------------------------------------------------------------------------------- inputs

  /**
   * An input of a pilot on the vessel it is seated in, stamped by the pilot for `stampTick` (default: now).
   * Applied at the stamp when the island has not stepped it yet, else at the island's tick; every accepted
   * input is acknowledged with its applied tick (`HostListener.inputApplied`, the wire's `inputAck`).
   */
  input(accountId: string, input: SeatInput, stampTick?: number): { acceptance: InputAcceptance; receipt: InputReceipt | null; seq: number; fate: InputFate | null } {
    const h = this.islandOfMember(input.vesselId);
    const rec = h ? this.u.islands.get(h.id) : null;
    const seq = (this.inputSeq.get(accountId) ?? 0) + 1;
    if (!h || !rec) return { acceptance: { accepted: false, reason: 'unknownIsland' }, receipt: null, seq, fate: null };
    // (An island that rests stands where its last landing left it: it comes to its clock's tick first.)
    this.rouse(h);
    const stamp = stampTick ?? h.island.tick;
    const acceptance = this.u.holder.acceptInput(h.id, rec.epoch, stamp, h.island.tick);
    if (!acceptance.accepted) return { acceptance, receipt: null, seq, fate: null };
    this.inputSeq.set(accountId, seq);
    // (The number is written with the batch of the input it names, ONCE PER BATCH with the newest: `writeAhead`. A restart does not issue it again.)
    this.seqUnwritten.add(accountId);
    const full = { ...input, tick: acceptance.appliedTick, accountId, seq } as IslandInput;
    // THE ROUTE (request universe-directory-17, item 2; the island's own rule, `Island.applyInput`): stamped for a
    // later tick than the island stands at it is QUEUED and applied at its stamp by a step made there; otherwise
    // it is applied AT ONCE, with whatever is still queued for this tick, and no step is made for it.
    const queued = full.tick > h.island.tick;
    const receipt = this.giveInput(h, full);
    const fate: InputFate = !receipt.accepted ? 'refused' : queued ? 'queued' : 'atOnce';
    if (fate === 'queued') {
      const list = this.queuedInputs.get(h.id);
      const entry: QueuedInput = { accountId, seq, vesselId: input.vesselId, stampTick: stamp, tick: full.tick };
      if (list) list.push(entry);
      else this.queuedInputs.set(h.id, [entry]);
    } else if (this.queuedInputs.size > 0) this.appliedQueued(h);
    this.u.noteInput(accountId, stamp);
    if (receipt.report) this.absorb(h, receipt.report);
    this.tell('inputApplied', accountId, h.id, seq, stamp, receipt.appliedTick, fate);
    this.settle();
    return { acceptance, receipt, seq, fate };
  }

  /**
   * The island applies the inputs queued for the tick it stands at when its next advance begins, and when an
   * input arrives that is applied at once (`Island.applyInput`): called before the one and after the other, this
   * forgets them. What stays in `queuedInputs` is what the island still holds in its queue.
   */
  private appliedQueued(h: HostedIsland): void {
    const list = this.queuedInputs.get(h.id);
    if (!list) return;
    const tick = h.island.tick;
    let kept = 0;
    for (const q of list) if (q.tick > tick) list[kept++] = q;
    // (The list is in the island's document, `hostedDoc`: written again with the batch in which it changed.)
    if (kept !== list.length) this.touched(h);
    if (kept === 0) this.queuedInputs.delete(h.id);
    else list.length = kept;
  }

  /**
   * AN INPUT THAT WAS ANSWERED "QUEUED" AND IS NEVER APPLIED IS SAID SO (request universe-directory-17, item 1). The
   * island's queue is the island's: when a vessel leaves its island before the tick an input of its seat was
   * queued for (a rate above the physics warp hands it to the directory at the island's tick; a merge moves it to
   * another island; it is removed), and when the island is closed (`vesselId` null), nothing applies that input
   * any more. Each is told once more, 'dropped', with the tick the vessel left at.
   * A pilot who leaves the helm before the stamp is `dropUnhelmed`; a host that was restored knows what its
   * islands' queues were answered from their documents (`hostedDoc`).
   * THE ISLAND APPLIES A PILOT's INPUT AT HER SEAT (contact-docking-23, 0b2e11a2: a command, her levers and her reference
   * are addressed to the seat she holds at the stamp, applied in the member that seat is in, whatever became of the id the
   * input named). So what the host says of a queued input is what the island does with it (request universe-directory-54):
   * an input whose pilot still holds a seat in the island - the vessel it named was renamed by a dock or an undock, or it
   * leaves while her seat is in another member - is NOT dropped: it stays queued, kept under the member her seat is in now
   * (so that the departure of THAT member, or her leaving the helm, still says so), and the island applies it at its stamp.
   * 'dropped' is for an input whose pilot has no seat left in the island (her seat left with the vessel, the island
   * closed). (Called before the island takes a departing vessel out, after it renamed one.) Switch `ack.seatAddress`.
   */
  private dropQueued(h: HostedIsland, vesselId: string | null): void {
    const list = this.queuedInputs.get(h.id);
    if (!list) return;
    const kept: QueuedInput[] = [];
    let moved = false;
    for (const q of list) {
      if (vesselId !== null && q.vesselId !== vesselId) {
        kept.push(q);
        continue;
      }
      const seat = vesselId !== null && !ruleOff('ack.seatAddress') ? h.island.seatOf(q.accountId) : null;
      if (seat && seat.vesselId !== vesselId) {
        kept.push({ ...q, vesselId: seat.vesselId });
        moved = true;
      } else if (!ruleOff('ack.dropped')) this.tell('inputApplied', q.accountId, h.id, q.seq, q.stampTick, h.island.tick, 'dropped');
    }
    if (kept.length !== list.length || moved) this.touched(h);
    if (kept.length === 0) this.queuedInputs.delete(h.id);
    else this.queuedInputs.set(h.id, kept);
  }

  /**
   * A PILOT WHO LEAVES THE HELM, OR LOSES IT, BEFORE THE STAMP OF AN INPUT SHE WAS TOLD IS QUEUED (builder F11; what
   * request universe-directory-17 left open). Her craft stays in the island (it burns on unattended, another pilot
   * is aboard, the helm was granted to someone else), so nothing of `dropQueued` sees it; at the stamp the island
   * finds her not at the helm, refuses the input and says so nowhere. The host sees the helm change go into the
   * island (a `seat` input that ends her seat, a `helm` input that names another pilot or nobody) and tells every
   * input of hers for that vessel that the island would apply AFTER it, 'dropped', with the tick the helm changed
   * at. "After" is the island's own canonical order of inputs (`inputOrder`: tick, account, sequence): what is due
   * before the change is applied by her hand and is not spoken of.
   */
  private dropUnhelmed(h: HostedIsland, input: Extract<IslandInput, { kind: 'seat' | 'helm' }>): void {
    const list = this.queuedInputs.get(h.id);
    if (!list || ruleOff('ack.helmLeft')) return;
    const kept: QueuedInput[] = [];
    for (const q of list) {
      const loses = q.vesselId === input.vesselId && (input.kind === 'seat' ? !input.aboard && q.accountId === input.accountId : q.accountId !== input.pilot);
      const before = q.tick < input.tick || (q.tick === input.tick && (q.accountId < input.accountId || (q.accountId === input.accountId && q.seq < input.seq)));
      if (!loses || before) kept.push(q);
      else this.tell('inputApplied', q.accountId, h.id, q.seq, q.stampTick, Math.max(h.island.tick, input.tick), 'dropped');
    }
    if (kept.length !== list.length) this.touched(h);
    if (kept.length === 0) this.queuedInputs.delete(h.id);
    else this.queuedInputs.set(h.id, kept);
  }

  // ------------------------------------------------------------------------------------ the executor

  /** Null when no terrain request of the host's islands is outstanding; otherwise a promise that resolves when all are in (the await protocol of 7.6). */
  terrainPending(): Promise<void> | null {
    return this.policy.pending();
  }

  /**
   * The in-process executor: every island toward its plan at the caller's up-time (6.2). An island is stepped
   * while something in it must be integrated and advanced on rails otherwise; it never passes its limit (a
   * pending merge, a hold). `maxSteps` bounds the single steps of one island in this call: an island that
   * does not reach its due tick is BEHIND (U18: it dilates; nothing else is affected), and holds again when
   * it does. A deferred island (an un-paced run) is given `deferredTicks`. Returns the plans it worked from.
   */
  run(budget: StepBudget, options: RunOptions = {}): IslandPlan[] {
    this.settle();
    if (this.warming.size > 0) this.warmPads();
    for (const h of this.islands.values()) this.onClock(h);
    const plans = this.u.plan(budget, (id) => this.factsOf(id));
    const maxSteps = options.maxSteps ?? Infinity;
    const maxLandings = ruleOff('host.pass.guard') ? Infinity : options.maxLandings ?? PASS_LANDINGS;
    // (The caller's number, or on a host of a shared universe the rules': `HostOptions.shared`.)
    const stated = options.workPerTick ?? (this.shared && !ruleOff('host.work.rules') ? this.u.rules.contact.islandWorkPerTick : undefined);
    const workPerTick = stated !== undefined && !ruleOff('host.work') ? stated : null;
    const contact = this.u.rules.contact;
    const deferred = options.deferredTicks ?? Math.max(1, Math.round(this.u.rules.time.deferredSlice * TPS));
    /** The islands that rest in this pass (`rests`). */
    const resting = new Set<HostedIsland>();
    // (An island that catches up, `HostedIsland.catchUp`, is served after every island that flies: it starves none of them.)
    const catches = (plan: IslandPlan): boolean => this.islands.get(plan.islandId)?.catchUp === true;
    const order = plans.some(catches) ? [...plans.filter((p) => !catches(p)), ...plans.filter(catches)] : plans;
    for (const plan of order) {
      const h = this.islands.get(plan.islandId);
      if (!h) continue;
      // (What the executor finds of it, behind, waiting or held for terrain, is kept beside it: `hosted`.)
      this.touched(h);
      // NO SLICE OF THE DEFERRED LANE CARRIES AN ISLAND WITH A PILOT ABOARD (a seat ends a fate's unattended run:
      // `sessions.takeSeat`; the directory asserts it of its records in `scheduler.laneOf`, the executor of the
      // island it is about to fly).
      if (plan.lane === 'deferred') {
        for (const m of h.island.members) if (m.pilot !== null || m.attended) throw new Error(`universe host: island "${h.id}" has a pilot aboard "${m.vessel.id}": it may not run in the deferred lane`);
      }
      // A restored island whose journal is not replayed to its end (the ground of its body was refused): that first.
      if (h.tail && !this.replayTail(h)) {
        const refusal = h.island.terrainRefusal();
        if (refusal !== null && plan.lane !== 'deferred') this.holdForTerrain(h, refusalText(refusal));
        this.settle();
        continue;
      }
      let limit = plan.limitTick ?? h.island.tick + deferred;
      // AN ISLAND WITH NO PILOT ABOARD THAT WAS RELEASED FROM THE HOLD OF A HOST THAT WAS GONE CATCHES UP BY ITSELF
      // (15.4; `HostedIsland.catchUp`). It stands short of its clock by the outage. With a pilot aboard that is U18:
      // a clock of her own, and the rejoin offered. With nobody aboard there is nobody to offer it to, and an island
      // put onto a clock of its own stayed behind for good. So it stays on its clock and is BROUGHT ON, OUTSIDE THE
      // FALL-BEHIND MEASURE, BY A BUDGET OF ITS OWN: the deferred lane's slice a pass (what the executor gives a run
      // nobody attends), until it stands at its due tick. A pilot who comes aboard meanwhile ends it: the ordinary
      // measure finds her island short and gives her her clock.
      const catching = h.catchUp === true && plan.lane !== 'deferred' && !ruleOff('U18.catchUp') && !this.crewed(h);
      if (h.catchUp && !catching) h.catchUp = false;
      if (plan.heldFor.includes('reservation')) {
        // U4: THE ISLAND ASKS. A copy that is admitted inside the armed margin at the last control tick of a pass
        // (a parked ship whose head the clock has just reached) holds the island from that tick, and the plan of a
        // held island does not move it: left to the reports of its steps, nothing would ever ask, and the island
        // would stand at that tick for good. In process the answer is immediate: granted, or the copy is gone.
        this.reserve(h, true);
        this.settle();
        const rec = this.u.islands.get(h.id);
        if (this.islands.get(plan.islandId) !== h || !rec) continue;
        if (rec.heldFor.size === 0 && plan.targetTick !== null) limit = h.island.mergeTick !== null ? Math.min(plan.targetTick, h.island.mergeTick) : plan.targetTick;
      }
      if (catching) limit = Math.min(limit, h.island.tick + deferred);
      const from = h.island.tick;
      let steps = 0;
      // THE WORK THIS ISLAND MAY DO (`RunOptions.workPerTick`; the lead's decision of 2026-12-08): A BUCKET, counted in
      // what the island reports, never in time, and weighed in units of cost (`workBetween`, request -49 C). Each pass
      // gives it `workPerTick` for every tick of up-time since it was
      // last given (from the caller's up-time, a function of the call), kept up to a cap: the larger of the pass's
      // allowance and the work of the step it is about to make. NO FLOOR OF A STEP A PASS: the island steps only while
      // its bucket covers its next step, which is taken to cost what its last step cost (its counters' differences; the
      // step and a free vessel step of each member before its first), and the step's work is taken from the bucket. So an island
      // whose one step costs k passes' allowance steps once in k passes, and in ANY window of N passes its work is at
      // most N allowances and one step (and what a step cost beyond the last one). Switch `host.work.bucket` (off:
      // F16's per-call allowance, at least one step a call).
      const bucketed = workPerTick !== null && !ruleOff('host.work.bucket');
      if (bucketed) {
        const now = Math.floor((budget.upMs * TPS) / 1000);
        // (The up-time of the pass that gave: what the buckets beside the islands are written against, `hostedDoc`.)
        this.passUpTick = now;
        const w = (h.work ??= { bucket: 0, at: now - Math.max(1, plan.dueTick - from), step: firstStepWork(h.island.members.length, contact) });
        // A CALL THAT GIVES NOTHING TAKES NOTHING (request universe-directory-42): a call at the up-time of the last
        // refill, or before it - `runAwaited`'s next round after a terrain answer, the shard's trailing lane behind its
        // real-time lane - leaves the bucket as the last refill left it. (Capped there to its next step, it cut what the
        // pass had been given: a launch from a pad that waited for ground in its first round made 3 of its 4 steps in
        // the next and fell behind, its steps costing a unit each.) The cap is of what a refill adds. Switch
        // `host.work.refill`.
        if (now > w.at || ruleOff('host.work.refill')) {
          const given = workPerTick * Math.max(0, now - w.at);
          // (Kept up to the pass's allowance: an island whose bucket LENDS its step, below, takes a step dearer than a pass
          // whenever its bucket holds anything and pays it from the refills after - the law is then exactly a window's
          // allowances and one step. Up to that step's cost while it waited to cover it, as before the loan.)
          w.bucket = Math.min(w.bucket + given, ruleOff('host.work.lend') ? Math.max(given, w.step) : given);
          w.at = now;
        }
      }
      const work0 = workPerTick !== null ? workCounts(h.island) : NO_WORK;
      const workLimit = workPerTick !== null && !bucketed ? workPerTick * Math.max(1, plan.dueTick - from) : Infinity;
      // (Every turn of this loop is a landing of the island, `PASS_LANDINGS`: at the bound its pass ends where it stands.)
      let landings = 0;
      let guarded = false;
      /** The pass ended for the island's bucket: its work, not anything else, left it where it stands. */
      let starved = false;
      /** The pass ended on the canonical cut: the island's next landing is beyond the tick the pass asked of it. */
      let onCut = false;
      while (this.islands.get(plan.islandId) === h && h.island.tick < limit) {
        if (landings >= maxLandings) {
          guarded = true;
          break;
        }
        landings++;
        // A merge decided while this island ran: it does not step past the merge tick (6.1); the other island comes there.
        if (h.island.mergeTick !== null && h.island.tick >= h.island.mergeTick) break;
        if (this.waitsForTerrain(h)) break;
        // Its clock jumped (U8, U9): the island lands where the directory holds it before anything looks at it.
        if (this.land(h)) continue;
        if (this.lookDue(h)) {
          // Formation has not looked yet (a new island, an island that arrived, an island that was held): it does before anything moves.
          this.upkeep(h);
          this.settle();
          continue;
        }
        if (!h.island.mustIntegrate()) {
          // On rails no further than formation can vouch for (7.3): nothing comes inside the join distance unseen.
          const look = h.island.tick + this.formationHorizon(h);
          // AN ISLAND THAT RESTS IS NOT MOVED (`rests`): nothing can change it before the clock's tick, so it stands
          // where its last landing left it and nothing is journaled, reported or written for it in this pass.
          if (limit < look && plan.lane !== 'deferred' && this.rests(h, limit)) {
            resting.add(h);
            break;
          }
          let stop = Math.min(limit, look);
          if (h.island.canonicalCut) {
            // ON THE CANONICAL CUT (request universe-directory-40) THE PASS ENDS ON A LANDING: where the island's next
            // landing - the next tick of the grid of its rate (`nextGridTick`), an event of its own, its merge tick - is
            // beyond the tick the pass asks of it, it stands where it stands (on rails, short of its due tick by less
            // than a stride, never stepped to catch up) and the pass is not short (`onCut`).
            // (The island's next landing of the cut: the next tick of its grid, or of a jump in force - `nextCutTick`.)
            const grid = h.island.nextCutTick();
            const own = h.island.nextEvent();
            if (limit < grid && (own === null || own.tick > limit) && (h.island.mergeTick === null || h.island.mergeTick > limit)) {
              onCut = true;
              break;
            }
            // FORMATION LOOKS ON THE GRID: its horizon is rounded up to the next landing of the cut (a stride is 4 x
            // the rate ticks: at rate 1 never more than the horizon, at the physics warp's 4 at most 12 ticks more). The
            // approach bound is not (`advanceTo`: a member of another island inside the join distance, a run of the
            // clock): where it falls short of the grid the advance does not move and the island steps, tick by tick,
            // bounded by its work and `PASS_LANDINGS`, each step a landing its log names.
            stop = Math.min(limit, Math.max(look, grid));
          }
          if (this.advanceTo(h.id, stop) !== null) continue;
        }
        if (steps >= maxSteps || (workLimit !== Infinity && workBetween(work0, workCounts(h.island), contact) >= workLimit)) break;
        // THE BUCKET LENDS ONE STEP (F25; the lead's first answer in request lead-26, 5(b): "one dear step is carried by
        // the bucket"): the island steps while its bucket holds anything, and a step that costs more than is left is
        // paid from the next refills. It stepped while the bucket covered its LAST step's cost: after one dear step
        // (a burst of piece measures as a wreck's pairs meet: 1,258 units where the steps before cost 430) the
        // island stood for the rest of the pass with work in hand, two ticks short of its due tick - the wreck of tens
        // behind in 6 of its 450 passes on a shard's control-tick passes at 833, each a pass long, its pilot told
        // (out/scratch/universe-directory/f25/p-bucket.test.ts on f82c6ce7). The law stands: in any window of passes
        // the work is at most their allowances and one step. Switch `host.work.lend`.
        if (bucketed && (ruleOff('host.work.lend') ? h.work!.bucket < h.work!.step : h.work!.bucket <= 0)) {
          starved = true;
          break;
        }
        const before = bucketed ? workCounts(h.island) : NO_WORK;
        const stepped = this.step(h.id);
        if (bucketed && this.islands.get(plan.islandId) === h) {
          const spent = workBetween(before, workCounts(h.island), contact);
          h.work!.bucket -= spent;
          if (spent > 0) h.work!.step = spent;
        }
        if (stepped === null || stepped.held) break;
        steps++;
      }
      if (guarded) {
        // THE HOST SAYS SO AND COUNTS IT (`PASS_LANDINGS`): the island is short of its due tick, and behind below.
        h.guarded = (h.guarded ?? 0) + 1;
        this.guardedPasses++;
        this.guardedLast = `universe host: island "${h.id}" made ${landings} landings in one pass, from tick ${from} to ${h.island.tick} of the ${limit} it was asked: the most one pass makes; it goes on in the next pass`;
      }
      if (this.islands.get(plan.islandId) !== h) continue;
      // Held for the ground of a body (U18): not an overload. An answer that is on its way is the caller's to await
      // (`terrainPending`, `runAwaited`); a wait that outlasts a pass, or a refusal, puts the island behind.
      if (this.waitsForTerrain(h)) {
        const refusal = h.island.terrainRefusal() ?? (ruleOff('terrain.ownGround') ? this.fars.get(h.clockId)?.terrainRefusal() ?? null : null);
        if (plan.lane !== 'deferred' && ((h.terrainWait === true && h.island.tick === from) || refusal !== null)) this.holdForTerrain(h, refusal !== null ? refusalText(refusal) : null);
        h.terrainWait = true;
        this.settle();
        continue;
      }
      h.terrainWait = false;
      if (plan.lane === 'deferred') continue;
      if (h.terrainHold) {
        // The ground is in: its clock runs again from where it stood (it stays behind until its pilots rejoin).
        h.terrainHold = false;
        h.terrainText = null;
        h.behind = false;
        this.u.holder.holdsAgain(h.id, this.epochOf(h.id));
        this.settle();
        continue;
      }
      // U18 and the vessel budget of 7.2: an island that cannot hold its clock dilates; it is never refused anything.
      // (A merge decided while it ran: it is due at the merge tick and no further, 6.1. Waiting there for the other
      // island is no overload: the two are one island at that tick.)
      const due = h.island.mergeTick !== null ? Math.min(plan.dueTick, h.island.mergeTick) : plan.dueTick;
      const asked = due - from;
      // (An island that rests is not short of anything: it is a function of where it stands until something changes it.
      // Nor is one that stands on the canonical cut with its next landing beyond its due tick: it is on time there.)
      const onTime = h.island.tick >= due || (onCut && limit >= due);
      const short = !onTime && plan.heldFor.length === 0 && !resting.has(h);
      // ONE PASS SHORT FOR ITS BUCKET IS LATE, NOT BEHIND (F25; the lead's first answer in lead-26, 5(b): "a wreck that is a
      // few ticks behind for a moment and returns unannounced is right; one that is announced for a blink is not"). U18
      // is for an island that CANNOT hold real time; an island its bucket left a tick or two short of its due tick at the
      // end of one pass - a dear step paid for, a burst of welds - stays on its clock, nobody is told, and the next pass
      // brings it to its due tick from the refill (it is asked for the clock's tick, as every pass asks). Short at the end
      // of the pass after too, it could not: behind (U18), its pilots told, as before. The fifteen collisions of review 4's
      // p-host, whose steps cost some 1,000 units each for a second (over the 833 of a tick), still fall behind; the seven
      // collisions' one step of 2,579 units (a weld burst) no longer puts its pilot on a clock of her own for two ticks.
      // Switch `host.work.late`.
      const late = short && !h.behind && starved && h.work !== undefined && h.work.late !== true && !ruleOff('host.work.late');
      if (h.work) {
        if (late) h.work.late = true;
        else delete h.work.late;
      }
      if (catching) {
        // (Brought on by its slice, not measured against its clock: it holds its clock again when it stands at its due tick.)
        if (!short) h.catchUp = false;
      } else if (short && !h.behind && !late) {
        h.behind = true;
        // THE DILATED CLOCK BEGINS WHERE THE ISLAND STANDS (F20; the island gate with shared hosts, 25 of its first 1,000
        // seeds, seed 126 the first): a stepped island reports at its control ticks, so the directory's record of it may
        // stand up to a control tick behind it, and the clock `fallBehind` makes for it is anchored at the record - the
        // island then stood 2 or 3 ticks AHEAD of its own clock. It is reported where it stands first. Switch `behind.report`.
        if ((this.u.islands.get(h.id)?.tick ?? h.island.tick) < h.island.tick && !ruleOff('behind.report')) this.report(h);
        this.u.holder.fallBehind(h.id, Math.min(dilationOf(asked, h.island.tick - from), 1 - Number.EPSILON), 'overload', this.epochOf(h.id));
        if (plan.overBudget) this.keepOut(h);
      } else if (!short && h.behind && onTime) {
        h.behind = false;
        // ITS CLOCK RUNS AGAIN FROM WHERE IT STANDS, NOT FROM ITS LAST REPORT (F21; the island gate with shared hosts, seed
        // 201: a pile of seven under the work bound, falling behind and holding again pass after pass, held again at its
        // record ..628 while it stood at ..630 - two ticks ahead of the clock `holdsAgain` re-anchored there). As at the
        // fall (`behind.report`): reported where it stands first. Switch `behind.holdsReport`.
        if ((this.u.islands.get(h.id)?.tick ?? h.island.tick) < h.island.tick && !ruleOff('behind.holdsReport')) this.report(h);
        this.u.holder.holdsAgain(h.id, this.epochOf(h.id));
      }
      this.settle();
    }
    // The objects of a clock that has no island are brought on with their clock (a Reduced piece, a fate under way).
    // (By clock id: the order the sets were made in is not state.)
    for (const [clockId, far] of [...this.fars].sort((a, b) => byId(a[0], b[0]))) {
      const clock = this.u.clocks.get(clockId);
      if (!clock) {
        // The clock is gone and nothing is left of what it paced: the set is let go, with the bodies it held.
        if (far.objects.every((o) => o.removed)) {
          far.dispose();
          this.fars.delete(clockId);
          this.unwrittenFars.add(clockId);
        }
        continue;
      }
      // (Or whose islands all rest: what moves outside them does not wait for their next landing.)
      if ([...this.islands.values()].some((x) => x.clockId === clockId && !resting.has(x)) || far.terrainHeld()) continue;
      if (!far.objects.some((o) => !o.removed && (o.tier === 'reduced' || o.railsEvent !== null))) continue;
      const tick = clock.unpaced ? this.farTick(far) + deferred : this.u.tickOf(clock);
      this.unwrittenFars.add(clockId);
      far.advanceTo(tick);
      this.settle();
      this.reportFar(clockId, tick);
      far.compact();
      this.settle();
    }
    // (An island that fell behind in this pass is on its own clock from here.)
    for (const h of this.islands.values()) this.onClock(h);
    return plans;
  }

  /** True when a pilot is aboard a vessel of the island, by the directory's seats (one who holds, her vessel passive, is aboard none of it). */
  private crewed(h: HostedIsland): boolean {
    const rec = this.u.islands.get(h.id);
    if (!rec) return false;
    for (const p of this.u.pilots.values()) if (p.vesselId !== null && !p.holding && rec.vessels.has(p.vesselId)) return true;
    return false;
  }

  /**
   * THE EXECUTOR'S OWN LOOK (`upkeep`: the report to the directory, the reservations, formation, the range) IS DUE
   * WHERE FORMATION HAS NOT LOOKED SINCE THE LAST CONTROL TICK THE ISLAND STOOD AT OR PASSED: an island it has
   * never looked at (opened, arrived by value, restored), and one that came past a control tick by a road that
   * does not look. The cadence of the look is the control tick (7.3; `after` makes it when an advance lands on
   * one, on a rails landing and at a pending merge tick). The executor asked "has formation looked at THIS
   * TICK", which a stepped island answers no after every step that does not land on a control tick: it was
   * looked at, and reported, after every step, four times a control tick where a session that steps its island
   * itself makes one (the directory seam, stage 4: one report per island per control tick).
   *
   * AN ISLAND THAT IS NOT BEING INTEGRATED IS LOOKED AT WHERE IT STANDS, AS EVER, BEFORE IT RESTS OR GOES ON RAILS:
   * what stopped its stepping may have changed who is in it (the directory took its pilot's craft out between
   * two control ticks and left a piece that formation lets go: the island must be closed there, and what was
   * queued for its pilot told dropped, not at the next event of its own), and an island that rests is one the
   * directory holds where it stands. The cadence is of the island that is stepped.
   */
  private lookDue(h: HostedIsland): boolean {
    const tick = h.island.tick;
    if (h.upkeepTick === tick) return false;
    if (ruleOff('host.lookCadence') || !h.island.mustIntegrate()) return true;
    return h.upkeepTick < tick - (tick % CONTROL_TICK_STEPS);
  }

  /** True while the island, or an object of its clock outside it, waits for the ground of a body: the island does not move (5.6). Asking is the request. */
  private waitsForTerrain(h: HostedIsland): boolean {
    // (Asking is the request: what the members need at this tick is asked for here.)
    h.island.terrainPending();
    // AN ISLAND's FAULT IS ITS OWN (review 3, finding 3; request -55, F3, decided against 5.6 rule 6 as built: "an object that
    // waits for its body holds the clock that paces it"). The island waits for the ground ITS OWN MEMBERS need. An object of
    // its clock's far set whose body is not in waits by itself where its last event left it (`FarSet.lagging`) and holds
    // nobody: a spent stage on its way into a moon whose ground the store refused threw every island of the live clock
    // behind, each onto a clock of its own (the review's probe C, two pilots 400,000 and 600,000 km from it). Switch
    // `terrain.ownGround`.
    if (h.island.terrainHeld() || (ruleOff('terrain.ownGround') && (this.fars.get(h.clockId)?.terrainHeld() ?? false))) return true;
    // (A vessel of its own waits in a far set for its body, `moveIn`: the island waits for that ground too.)
    if (this.movingIn.size > 0 && this.awaitsMoveIn(h)) return true;
    // A request of ITS OWN that is in flight (the disc under a member: a step's surface is final, 7.6). The
    // policy is the host's one policy: what another island waits for, or was refused, is not this island's wait.
    const policy = this.policy;
    if (policy.pending() === null) return false;
    if (policy.stateOf(`body:${h.id}`) === 'loading') return true;
    for (const m of h.island.members) if (policy.stateOf(`vessel:${m.vessel.id}`) === 'loading') return true;
    return false;
  }

  /** U18: an island held for terrain leaves onto a clock of its own that stands; its pilots are told, with the provider's refusal when that is why. */
  private holdForTerrain(h: HostedIsland, text: string | null): void {
    const rec = this.u.islands.get(h.id);
    if (!rec) return;
    if (!h.terrainHold) {
      h.terrainHold = true;
      h.behind = true;
      this.u.holder.fallBehind(h.id, 0, 'terrain', this.epochOf(h.id));
    }
    if (text === null || text === h.terrainText) return;
    h.terrainText = text;
    this.u.clockHeldText(rec.clockId, text);
    const accountIds: string[] = [];
    for (const p of this.u.pilots.values()) if (p.vesselId !== null && rec.vessels.has(p.vesselId)) accountIds.push(p.accountId);
    this.u.effect({ kind: 'notice', accountIds: accountIds.sort(), notice: 'behind', text, vesselIds: [...rec.vessels].sort(), untilUpMs: null });
  }

  /**
   * What holds for terrain that the provider REFUSED for its byte budget: the islands and the clocks whose
   * objects wait, each with the provider's sentence. A refused request is ANSWERED: nothing is pending for it
   * (`terrainPending` is the requests in flight and nothing else), and the island or the clock holds all the
   * same. It is asked again by the looks of its owner, which `waitsForTerrain` and the executor make in every
   * pass (at the first look after a body the refusal named was released, at every 120th otherwise, and at once
   * when the host's policy lets go of a slot): a caller that must know what holds for memory asks this.
   */
  terrainRefusals(): { islandId: string | null; clockId: string; bodyId: string; text: string }[] {
    const out: { islandId: string | null; clockId: string; bodyId: string; text: string }[] = [];
    for (const h of [...this.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const r = h.island.terrainRefusal();
      if (r) out.push({ islandId: h.id, clockId: h.clockId, bodyId: r.bodyId, text: refusalText(r) });
    }
    for (const [clockId, far] of [...this.fars].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const r = far.terrainRefusal();
      if (r) out.push({ islandId: null, clockId, bodyId: r.bodyId, text: refusalText(r) });
    }
    return out;
  }

  /**
   * The executor with the await protocol of 7.6: `run`, and while an island or a far set waits for ground that
   * is ON ITS WAY the loader's promise is awaited and the islands are brought on again, at the same up-time. A
   * refused request is not awaited (it is answered: nothing is in flight for it): that island holds, the others
   * are where their plans put them. Nothing is polled: every pass but the first follows a settled request.
   */
  async runAwaited(budget: StepBudget, options: RunOptions = {}): Promise<IslandPlan[]> {
    for (;;) {
      const plans = this.run(budget, options);
      const waits: Promise<void>[] = [];
      for (const h of this.islands.values()) {
        // An island that waits and was not refused waits for a request in flight: the policy's promise is that
        // request's (a refusal has no promise: it is answered, and asked again by its owner's looks).
        if (!this.waitsForTerrain(h) || h.island.terrainRefusal() !== null || (this.fars.get(h.clockId)?.terrainRefusal() ?? null) !== null) continue;
        const p = this.policy.pending();
        if (p !== null) waits.push(p);
      }
      for (const far of this.fars.values()) {
        const p = far.terrainHeld() && far.terrainRefusal() === null ? this.policy.pending() : null;
        if (p !== null) waits.push(p);
      }
      // Nothing waits for an answer that is on its way (what is left, if anything, was refused): done.
      if (waits.length === 0) return plans;
      await Promise.all(waits);
    }
  }

  /**
   * MIGRATION BY VALUE, the sending side (7.3): an island leaves this host at a tick boundary as its bytes in
   * the island codec, with what the receiver goes on from. The directory's record of the island is not
   * touched (the same id; whoever decides the migration fences the epoch when the receiver is another shard);
   * this host lets the island go and gives its terrain slots back. Refused (null) while any pair of it is in
   * contact or soft capture (7.3), and for an unknown island. WHEN to migrate is the executor's
   * (server-persistence): nothing here decides it.
   */
  emigrate(islandId: string): MigratingIsland | null {
    const h = this.islands.get(islandId);
    if (!h) return null;
    if (h.island.captures.length > 0 || h.island.members.some((m) => m.vessel.hold === null && m.vessel.contact.anyContact)) return null;
    this.flushRun(h);
    // Which members are copies made for this island of a vessel that another clock paces (the vessel itself is elsewhere).
    const clones = h.island.members.filter((m) => this.clones.has(m.vessel)).map((m) => m.vessel.id);
    const out: MigratingIsland = { islandId, clockId: h.clockId, tick: h.island.tick, bytes: h.island.encode(), opSeq: h.opSeq, upkeepTick: h.upkeepTick, replan: [...h.replan].sort(), clones, orders: h.island.members.map((m) => [m.vessel.id, this.orderOf(m.vessel.id)]), seq: h.seq, cut: this.cut };
    // (What this host decided of the island and no rule implies goes with it, as a restored host reads it from `hosted/<island>`.)
    if (!ruleOff('migrate.kept')) out.kept = { behind: h.behind, terrainWait: h.terrainWait ?? false, terrainHold: h.terrainHold ?? false, terrainText: h.terrainText ?? null, catchUp: h.catchUp ?? false, work: h.work ? { ...h.work } : null };
    // (The island's queue is in its bytes; what the host answered of it goes with the island.)
    const queued = this.queuedInputs.get(islandId);
    if (queued) {
      out.queued = queued.map((q) => ({ ...q }));
      this.queuedInputs.delete(islandId);
    }
    // THE NUMBER OF THE LAST INPUT OF EVERY ACCOUNT THE ISLAND KNOWS (request universe-directory-25): a host numbers
    // an account's inputs itself, the island's queue and its order of inputs of one tick carry those numbers, and
    // `(account, number)` names an input once. The pilots aboard its vessels and whoever has an input queued in it.
    const accounts = new Set<string>(queued ? queued.map((q) => q.accountId) : []);
    for (const m of h.island.members) for (const p of this.u.pilotsAboard(m.vessel.id, true)) accounts.add(p.accountId);
    const numbered = [...accounts].sort().filter((accountId) => this.inputSeq.has(accountId));
    if (numbered.length > 0) out.inputSeqs = numbered.map((accountId): [string, number] => [accountId, this.inputSeq.get(accountId)!]);
    h.island.dispose();
    this.islands.delete(islandId);
    this.islandsVersion++;
    this.neighbours.delete(islandId);
    // (The island lives on where it arrives: its checkpoint and journal stand in the store until the receiver's
    // checkpoint replaces them; what THIS host kept beside it is no longer its to write.)
    this.unwrittenIslands.delete(h);
    this.cloneIds.delete(h.id);
    this.docs.delete(`hosted|${h.id}`);
    this.docs.delete(`host|near/${h.id}`);
    this.tell('islandClosed', islandId);
    return out;
  }

  /**
   * MIGRATION BY VALUE, the receiving side: the island restored from its bytes is the island that left, and
   * goes on at the same tick: the same hash at every control tick as if it had never moved (the island codec
   * holds everything the hash covers; what the host kept beside it travels in `MigratingIsland`). The vessels
   * the directory holds outside islands are asked of `HostOptions.materialise` when an island needs one.
   */
  immigrate(m: MigratingIsland): HostedIsland {
    if (this.islands.has(m.islandId)) throw new Error(`universe host: island "${m.islandId}" is here already`);
    // (Before anything changes: the caller still holds the island by value, for a host of its kind.)
    if (m.cut !== this.cut && !ruleOff('migrate.cut')) throw new Error(`universe host: island "${m.islandId}" was let go by a host ${m.cut ? 'that lands on the canonical cut' : 'off the canonical cut'} and this host ${this.cut ? 'lands on it' : 'does not'}: it would land on another grid here (a shard's hosts are all of one kind, HostOptions.shared)`);
    const island = decodeIsland(this.islandDeps, m.bytes);
    if (island.tick !== m.tick) throw new Error(`universe host: the bytes of island "${m.islandId}" are of tick ${island.tick}, not of ${m.tick}`);
    island.recordOps = this.recordOps;
    island.canonicalCut = this.cut;
    const kept = m.kept;
    const h: HostedIsland = { id: m.islandId, island, clockId: m.clockId, journal: [], replan: new Set(m.replan), stepRun: 0, opSeq: m.opSeq, behind: kept?.behind ?? false, upkeepTick: m.upkeepTick, terrainWait: kept?.terrainWait ?? false, terrainHold: kept?.terrainHold ?? false, terrainText: kept?.terrainText ?? null, seq: m.seq, order: this.opened++, checkpointTick: m.tick, journalBytes: 0, stepped: 0, tail: null };
    if (kept?.catchUp) h.catchUp = true;
    if (kept?.work) h.work = { ...kept.work };
    this.islands.set(h.id, h);
    this.islandsVersion++;
    if (m.queued && m.queued.length > 0) this.queuedInputs.set(h.id, m.queued.map((q) => ({ ...q })));
    // (The accounts' input numbers go on from where the sending host left them: written with the next batch, as every number the host issues from.)
    for (const [accountId, seq] of m.inputSeqs ?? []) {
      if (seq <= (this.inputSeq.get(accountId) ?? 0)) continue;
      this.inputSeq.set(accountId, seq);
      this.seqUnwritten.add(accountId);
    }
    for (const [id, order] of m.orders) {
      if (this.orders.has(id)) continue;
      this.orders.set(id, order);
      this.put('host', `order/${id}`, order);
    }
    this.arrivals = Math.max(this.arrivals, ...m.orders.map(([, order]) => order + 1), 0);
    for (const id of m.clones) {
      const member = island.member(id);
      if (!member) continue;
      this.clones.add(member.vessel);
      this.cloneOf(h.id, id, true);
    }
    // The island as it arrived is its checkpoint here: the journal of this host goes on from its next row.
    if (this.cadence !== null) {
      this.writeCheckpoint(h, m.bytes);
      this.putIds();
      this.touched(h);
    }
    this.tell('islandOpened', h.id, h.clockId, 'migrated');
    return h;
  }

  /** The host is let go (a shard that drains, a universe that ends): every island and far set gives back what it held of the terrain. */
  dispose(): void {
    for (const h of this.islands.values()) h.island.dispose();
    for (const far of this.fars.values()) far.dispose();
    this.islands.clear();
    this.fars.clear();
  }

  private farTick(far: FarSet): number {
    let tick = 0;
    for (const o of far.objects) if (!o.removed) tick = Math.max(tick, o.reducedTick);
    return tick;
  }

  /** The neighbourhood of an island above its vessel budget is closed to new arrivals (7.2): its pilots and those near are told. */
  private keepOut(h: HostedIsland): void {
    const rec = this.u.islands.get(h.id);
    if (!rec) return;
    const accountIds: string[] = [];
    for (const p of this.u.pilots.values()) if (p.vesselId !== null && rec.vessels.has(p.vesselId)) accountIds.push(p.accountId);
    this.tell('effect', { kind: 'notice', accountIds: accountIds.sort(), notice: 'keepOut', text: 'KEEP OUT: this island is above its vessel budget and runs behind', vesselIds: [...rec.vessels].sort(), untilUpMs: null });
  }
}

/** The report of an advance that was not made because an object of the island's clock waits for its body. */
function heldReport(): AdvanceReport {
  return { events: [], ops: [], commands: [], departures: [], arrivals: [], replan: [], incompleteTerrain: false, held: true, frameChange: null };
}

/**
 * Replay a journal on the island of a checkpoint (ARCHITECTURE 15.3, 28.2 "Replay"): the calls of the rows,
 * in order. Throws when a rails advance does not land on its recorded tick. Returns the island; compare
 * `hash()` with the live island's.
 */
export function replayJournal(deps: IslandDeps, checkpoint: Uint8Array, rows: readonly JournalRow[], options: { canonicalCut?: boolean } = {}): Island {
  const island = decodeIsland(deps, checkpoint);
  // (The cut is the host's setting, not state: the journal of a shared host's island is replayed on it, `UniverseHost.cut`.)
  island.canonicalCut = options.canonicalCut ?? false;
  const resolver = deps.resolver ?? libraryResolver(deps.defs);
  for (const row of rows) if (!replayRow(island, row, resolver, null)) throw new Error(`replay: the island is held for the ground of its body at tick ${island.tick} (a replay that may meet one awaits it: \`restoreHost\`)`);
  return island;
}

/** The store holds something of ONE island or vessel that no restore can be made of; the rest of the store is sound. A restore without that row may succeed. */
export class UnreadableRow extends Error {
  constructor(
    readonly table: 'vessel_dyn' | 'island_ckpt',
    readonly key: string,
    why: string,
  ) {
    super(why);
  }
}

/** A replayed rails advance landed on another tick than the one its row records (the island answered the call otherwise than the island that wrote the row: request island-core-11). */
export class ReplayLanding extends Error {}

/**
 * THE LANDINGS THE RULE IMPLIES, REPLAYED (the lead's decision for F19's item 2; `UniverseHost.rails`): an island on the
 * canonical cut brought from where it stands to `target` as its host brought it between two rows of its journal - ON
 * RAILS WHILE ITS STATE LETS IT, each advance landing where the rule says (the next tick of its grid or of its jump, an
 * event of its own), and BY STEPS where its state forces them (`mustIntegrate`: a run an input row implies, D93) or no
 * landing of the rule lies before `target`. A step its host made that its state did not force is written (`unforced`),
 * so it is never found here. False: the island waits (the ground of its body), with the call not finished.
 */
export function fillByRule(island: Island, target: number, waits: ((island: Island) => boolean) | null = null): boolean {
  while (island.tick < target) {
    if (waits?.(island)) return false;
    if (!island.mustIntegrate()) {
      const before = island.tick;
      if (island.advanceTo(target).held) return false;
      if (island.tick > before) continue;
    }
    if (island.step().held) return false;
  }
  return true;
}

/**
 * One row of a journal applied to its island: the call the row records. `waits`: asked before every step and
 * rails advance (the host's own rule: an island does not move while a terrain request of its own is in
 * flight, 7.6); false is answered, with the row not applied or applied in part, when it says so or when the
 * island holds for the ground of its body (5.6). Applying the same row again goes on where it stopped.
 * `tolerant`: a rails advance is made TO THE TICK IT LANDED ON, however this island would have landed it (the
 * second way of `restoreHost`, for an island whose exact replay threw `ReplayLanding`).
 */
/**
 * UNDER THE CANONICAL CUT the landings the rule implies are not written (`UniverseHost.rails`): where the call of `row`
 * began, to which the island is brought by the rule first - its tick, or the `from` of a run of steps or of an advance
 * (null: no cut, or a row of before that says none).
 */
function rowStart(island: Island, row: JournalRow): number | null {
  if (!island.canonicalCut) return null;
  return (row.input as { from?: number } | null)?.from ?? (row.kind === 'step' || row.kind === 'advance' ? null : row.tick);
}

function replayRow(island: Island, row: JournalRow, resolver: DefResolver, waits: ((island: Island) => boolean) | null, tolerant = false): boolean {
  const from = rowStart(island, row);
  if (from !== null && !fillByRule(island, from, waits)) return false;
  switch (row.kind) {
    case 'input':
      // (The row implies the steps up to the tick the island stood at when the input was given: D93. A journal of
      // before, with a `step` row ahead of it, finds the island there already.)
      while (island.tick < row.tick) {
        if (waits?.(island)) return false;
        if (island.step().held) return false;
      }
      island.applyInput(row.input as IslandInput);
      return true;
    case 'step':
      while (island.tick < row.tick) {
        if (waits?.(island)) return false;
        if (island.step().held) return false;
      }
      return true;
    case 'advance': {
      if (tolerant) {
        // THE LANDING AS IT WAS RECORDED, whatever this island would choose: on rails toward that tick and no
        // further (an advance that did not move is passed over), and by single steps over what is left when the
        // island stops before it. Every later row then finds the island at the tick it was written for.
        if (island.tick >= row.tick) return true;
        if (waits?.(island)) return false;
        if (island.advanceTo(row.tick).held) return false;
        while (island.tick < row.tick) {
          if (waits?.(island)) return false;
          if (island.step().held) return false;
        }
        return true;
      }
      // (The call as it was made: toward the tick the host asked for; it lands where it landed then, which may be where it stood.)
      const to = (row.input as { to?: number } | null)?.to ?? row.tick;
      if (waits?.(island)) return false;
      if (island.advanceTo(to).held) return false;
      if (island.tick !== row.tick) throw new ReplayLanding(`replay: a rails advance toward tick ${to} recorded as landing on tick ${row.tick} landed on ${island.tick}`);
      return true;
    }
    case 'add': {
      if (!row.bytes) throw new Error(`replay: the add row ${row.seq ?? '?'} of "${row.islandId}" holds no vessel`);
      island.add(decodeVessel(row.bytes, { resolver }).vessel, addOptionsOf(row.input as StoredValue));
      // (The vessel ids that were retired where it came from: part of the call, `UniverseHost.add`.)
      const retired = (row.input as { retired?: string[] } | null)?.retired;
      if (retired && retired.length > 0) island.retire(retired);
      return true;
    }
    case 'remove': {
      const remove = row.input as { vesselId: string; reason: 'left' | 'removed' };
      island.remove(remove.vesselId, remove.reason);
      return true;
    }
    case 'settle':
      island.settle((row.input as { vesselId: string }).vesselId);
      return true;
    case 'margins':
      island.refreshMargins();
      return true;
    case 'clearing': {
      const c = row.input as { a: string; b: string; on: boolean; sinceTick: number };
      island.setClearing({ a: c.a, b: c.b, sinceTick: c.sinceTick }, c.on);
      return true;
    }
    case 'pose': {
      const p = row.input as { vesselId: string; r: Vec3; v: Vec3; q: Quat; w: Vec3 };
      const m = island.member(p.vesselId);
      if (!m) throw new Error(`replay: a pose correction of "${p.vesselId}" at tick ${row.tick}, which the island does not hold`);
      island.applyOp({ op: 'pose', slot: m.slot, r: p.r, v: p.v, q: p.q, w: p.w });
      return true;
    }
    case 'refused':
      return true;
  }
}

/** What one journal row costs a store, bytes (an estimate for the cadence by journal bytes: its input as text, its vessel, `JOURNAL_ROW_OVERHEAD`). */
function rowBytes(row: JournalRow): number {
  return JOURNAL_ROW_OVERHEAD + (row.bytes ? row.bytes.length : 0) + (row.input === null || row.input === undefined ? 0 : JSON.stringify(row.input).length);
}

/**
 * THE HOST OF A UNIVERSE THAT WAS RUNNING BEFORE (ARCHITECTURE 15.4; review 1, finding 3): `options.universe`
 * is the directory `restoreUniverse` made from `stored`, and the host that comes back holds what the host
 * that wrote the store's last batch held:
 *
 *   every island   at its durable tick: its checkpoint with its journal tail replayed, row by row, awaiting the
 *                  ground of an away body wherever the island that wrote the rows had it (5.6: an island does
 *                  not move while a body it needs is not in), with what the host kept beside it (`hosted`);
 *   the far sets   rebuilt from the vessels the store holds by value (`UniverseHost.restoreFar`);
 *   its own state  the order of arrivals, the input numbers, the seats that wait with a vessel, the
 *                  neighbour lists.
 *
 * NOTHING IS DECIDED, WRITTEN OR TOLD BY IT. Decisions the directory had not handed out when the batch was
 * written are its pending effects: the first `settle` carries them out. What a restart IS beyond the state
 * (`Universe.restarted`: the outage, the resume window, every socket lost) is said by the caller, after.
 * The promise settles when every island and far set has the ground it needs, or was refused it: an island
 * whose replay a refusal stopped stands with the rest of its journal (`HostedIsland.tail`) and is held for
 * terrain by the executor's first pass, as an island the provider refuses while it runs (U18).
 *
 * `selection`: A HOST THAT WAS GONE WHILE ITS DIRECTORY LIVED (15.4; ./hostGone.ts; `HostSelection`).
 * `options.universe` is then the directory that lived on (or a mirror of it), `stored` what its store holds, and
 * the host that comes back holds THE ISLANDS IT IS TOLD and no other island of the store. Nothing is decided,
 * written or told by the restore itself here either: THE HOST'S FIRST LOOK (`settle`, `run`) tells the directory
 * where those islands stand (`holder.restored`), which is where the directory follows them back and releases them.
 */
export async function restoreHost(options: HostOptions, stored: StoredUniverse, selection: HostSelection | null = null): Promise<UniverseHost> {
  const host = new UniverseHost(options);
  try {
    await host.restoreFrom(stored, selection);
  } catch (e) {
    // (What the failed host held of the terrain goes back: another may be made of the same store.)
    host.dispose();
    throw e;
  }
  return host;
}
