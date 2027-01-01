/**
 * UniverseHost: the directory's decisions carried out on REAL ISLANDS.
 * The directory (`Universe`) never steps anything; it decides and hands out effects. The host holds the islands of src/sim/island
 * behind those effects, steps them as the scheduler allows, tells the directory what they did, and keeps the journal.
 *
 *   an island record of the directory   one `Island` here, made at `islandOpen`, dropped at `islandClosed`
 *   a vessel the directory holds        by value in the FAR SET of the clock that paces it (`FarSet` of src/sim/island): on its
 *                                       conic at no cost, held on its body, or, as debris in the air, in the Reduced tier; a ship
 *                                       that meets the air there gets an island of its own
 *   admit                               the vessel enters the island as an Armed copy, by value: the object itself for an island
 *                                       of its own pacing clock, a clone at the island's tick for an island of another
 *   hand-over, split, merge, to rails   the vessel moves by value between islands and the far set
 *   every stamped input                 `applyInput`, in the order the directory decided it
 *
 * THIS FILE IS THE HOST'S STATE AND ITS PUBLIC FACE. What it does is in functions over it, one file per responsibility, in ./host:
 *   api.ts          what it is told and tells; one hosted island     work.ts         what a step costs, by counts
 *   pass.ts         the executor: every island toward its plan       advance.ts      one island stepped, on rails, at rest
 *   effects.ts      the directory's decisions carried out            absorb.ts       what an advance did, told to the directory
 *   formation.ts    the look at a control tick, who joins and leaves neighbours.ts   what is near and not in it
 *   approach.ts     islands that come near each other and merge      states.ts       where a vessel is at a tick; its row
 *   world.ts        the far sets; who is where; who is gone          transfers.ts    vessels handed from holder to holder
 *   inputs.ts       the pilots' inputs                               seats.ts        the seats aboard a vessel that is handed over
 *   people.ts       what people of an island did                    walkers.ts      in which island everybody is
 *   terrain.ts      islands that stand for ground                    range.ts        pads, tows, impact points
 *   home.ts         a parked vessel back on the live clock           forcedRest.ts   what will not come to rest with nobody there
 *   journal.ts      the calls on an island, written down             replay.ts       and made again
 *   store.ts        what the store holds of a host, and a host restored from it
 *   documents.ts    what every vessel is stored as while it rests, and goes back to when a later build cannot read its flight
 *
 * Nothing here reads a clock or starts a timer: the caller says how much up-time it has (`run`), or steps an island itself
 * (`step`, `advanceTo`) and moves up-time through `clockDriver`.
 */
import { DEFAULT_CHECKPOINT_CADENCE, type CheckpointCadence, type IslandFacts, type IslandPlan, type JournalRow, type StepBudget, type StoredUniverse } from '@/core/contracts/universe';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { BodyFrames, type AddOptions, type AdvanceReport, type FarObject, type FarSet, type Island, type IslandDeps, type IslandInput, type IslandMember, type InputReceipt, TerrainPolicy } from '@/sim/island';
import type { DefResolver, libraryResolver, Vessel } from '@/sim/vessel';
import { type Homes, RosterHomes } from '@/sim/world/homes';
import { RecordMap } from './core';
import { advanceIsland, factsOf, stepIsland } from './host/advance';
import type { HostedIsland, HostFate, HostListener, HostOptions, PoseOp, RunOptions, SeatInput, TerrainWait, TerrainWaitCounts } from './host/api';
import type { IslandGrid } from './host/approach';
import { holdingOf, VesselDocuments, type Away } from './host/documents';
import { drain, settle, tookReport } from './host/effects';
import { formAbout, holdStill, parkMember, reportIsland } from './host/formation';
import { pilotInput, rouse, walksIn, type QueuedInput } from './host/inputs';
import { adoptIsland, checkpointOf, epochOf, giveInput, journalAdd, journaledIsland, journalOf, writeRow } from './host/journal';
import { type ShellGrid, type Still, type StillAsked, outside, stillNear } from './host/neighbours';
import { pieceFalls, runPass, runPassAwaited } from './host/pass';
import type { Carried } from './host/seats';
import { farStateAt, inAir, memberShownAt, memberStateAt } from './host/states';
import { checkpointAll, codecOf, deedDone, type FarWritten, restoreFrom, underWay, writeAhead } from './host/store';
import type { BrokenFlight } from './host/brokenStep';
import { bookLanding, takeTerrainWaits, terrainRefusals, unbookLanding } from './host/terrain';
import type { Arriving } from './host/transfers';
import type { Between } from './host/walkers';
import { everywhereIn, presentOf, type Settled } from './host/present';
import { copiesOf, enterVessel, farObject, farSetOf, figuresHeld, holdVessel, islandOfMember, orderOf, tickFar, vesselOf } from './host/world';
import type { DirectoryPort } from './port';
import type { Effect, VesselRec } from './records';

export * from './host/api';
export type { Still } from './host/neighbours';
export { PASS_LANDINGS } from './host/pass';
export { fillByRule, ReplayLanding, replayJournal } from './host/replay';
export { rowRadius } from './host/states';
export { UnreadableRow } from './host/store';
export { workBetween, workCounts, workOf, type WorkCounts, type WorkWeights } from './host/work';

/** What is not in `UniverseHost` is for the files of ./host: nobody else names this class. */
export class HostImpl {
  /**
   * The directory, THROUGH ITS PORT (./port.ts) AND AS A HOLDER HAS IT: what the host says of an island it holds goes through
   * `u.holder`, with the island's epoch. In process this IS the `Universe`; nothing here reaches a member of it that the port
   * does not name.
   */
  readonly u: DirectoryPort;
  readonly frames: BodyFrames;
  readonly policy: TerrainPolicy;
  readonly terrain: TerrainProvider;
  readonly islands = new Map<string, HostedIsland>();
  /** The island the executor is at (`run`); null outside it. For whoever asks where a pass stands that does not end. */
  underway: Island | null = null;
  listener: HostListener = {};
  /** Further listeners beside `listener` (the assembler of the wire's messages, ./messages.ts), told after it, in order. */
  readonly taps: HostListener[] = [];
  /** The in-process owner of up-time moves it here: called when an island of `clockId` has reached `tick`, before the directory is told anything about that tick. */
  clockDriver: ((clockId: string, tick: number) => void) | null = null;
  /** The host's own reasons to keep a vessel out of the Reduced tier, beside the directory's (a session's selection). */
  protect: (vessel: Vessel) => boolean = () => false;
  /** Keep every island's journal in memory (`journalOf`, `checkpoint`). A long flight that replays nothing turns it off; the rows are written to the store either way. */
  retainJournal = true;

  // ---- What the host counts of its own running, for whoever watches it.
  /** How many passes of the executor ended an island at the bound of its landings (`PASS_LANDINGS`), and the last one in words. */
  guardedPasses = 0;
  guardedLast: string | null = null;
  /** Births of an island the directory refused because their id was issued before (`refusedBirth`). */
  refusedBirths = 0;
  /** What ground has cost the islands since the host was made, and the news of waits that nobody has taken (`takeTerrainWaits`). */
  readonly terrainWaits: TerrainWaitCounts = { passes: 0, standing: 0, waits: 0, behind: 0, ms: 0, longestMs: 0 };
  readonly waitNews: TerrainWait[] = [];
  /** Steps that could not be flown, for the operator (`takeBrokenFlights`), and the tick each craft was last told of. */
  readonly brokenNews: BrokenFlight[] = [];
  readonly brokenTold = new Map<string, number>();
  /**
   * The islands `restoreHost` could not replay to the hash of the island that was lost, each with why. AN EMERGENCY PATH, EXPECTED
   * EMPTY: such an island stands at its durable tick with every input and member of its journal, and may differ from the lost one
   * in what the order of steps and rails advances alone decides. A restart restores it rather than fail, and says so here.
   */
  readonly restoredInexact: string[] = [];

  // ---- The host's settings (`HostOptions`).
  private readonly settlements: HostOptions['settlements'];
  readonly recordOps: boolean;
  readonly canonicalPose: (op: PoseOp) => PoseOp;
  readonly padDuties: boolean;
  readonly shared: boolean;
  readonly materialise: NonNullable<HostOptions['materialise']> | null;
  readonly warmPad: NonNullable<HostOptions['warmPad']> | null;
  readonly ownerOf: NonNullable<HostOptions['ownerOf']> | null;
  /** The cadence of the checkpoints; null = this host persists nothing but the journal. */
  readonly cadence: CheckpointCadence | null;

  // ---- The vessels outside the islands.
  readonly fars = new Map<string, FarSet>();
  /** The clock whose far set holds a vessel the directory holds. */
  readonly home = new RecordMap<string>().watched((id) => void this.farTouched.add(id));
  /** The order the vessels came into being (the order of a far set and of a session's roster). */
  readonly orders = new Map<string, number>();
  arrivals = 0;
  /** Vessels entered for a seat that the island of that seat has not taken in yet. */
  readonly arriving = new Map<string, Arriving>();
  /**
   * The seats of a vessel that left its island for the directory WITH ITS PILOTS ABOARD (above the physics warp it cruises on
   * rails; on its way onto another clock it goes to an island that stands at another tick): they are taken again in the island
   * it enters, before a control input is accepted.
   */
  readonly carried = new Map<string, Carried>();
  /**
   * Vessels the directory handed to an island that the far set could not give up yet, because they wait for the ground of their
   * body (`moveIn`): the island each belongs in, and the inputs the directory stamped for it meanwhile.
   */
  readonly movingIn = new Map<string, { islandId: string; inputs: IslandInput[] }>();
  /** The away bodies the host holds for the length of a hand-over between an island and a far set (`handingOver`), with the depth of the hand-overs in progress. */
  readonly handOvers = new Map<string, number>();
  /** Copies of a passive vessel made for an island of another clock than the one that paces it, and their ids by island: a WeakSet cannot be listed. */
  readonly clones = new WeakSet<Vessel>();
  readonly cloneIds = new Map<string, Set<string>>();
  /** The fate the simulation gave a vessel the directory is about to remove. */
  readonly fates = new Map<string, HostFate>();
  /** Members that left their island through the `remove` input of a removal the directory decided, until its `removed` effect. */
  readonly departed = new Map<string, { vessel: Vessel; bodyId: string; ut: number }>();

  // ---- What is under way.
  /** What the far sets and the islands said since the last `settle`, to be told to the directory there. */
  readonly deferredCalls: (() => void)[] = [];
  draining = false;
  /** The inputs an island takes while a step's report is followed, told once the report is (`absorb`); null outside it. */
  takenAfterOps: Parameters<NonNullable<HostListener['inputTaken']>>[] | null = null;
  /** The pads whose ground is made ready, by `site/pad` (`warmPads`). */
  readonly warming = new Map<string, Extract<Effect, { kind: 'padWarm' }>>();
  /** The bodies that have a pad: the shared range is about them alone. */
  padBodies: Set<string> | null = null;

  // ---- The people (./host/walkers.ts).
  /** Who is between two islands, exactly as the first gave them up. */
  readonly between = new Map<string, Between>();
  /** Everybody's island is looked at before `settle` is done; somebody waits for theirs to have what they stand on; and when all were looked at last. */
  peopleDue = false;
  peopleWait = false;
  peopleLookUpMs = -Infinity;

  // ---- The pilots' inputs.
  /** Sequence numbers of the pilots' inputs, by account. */
  readonly inputSeq = new Map<string, number>();
  /** Per island: the pilots' inputs the host told 'queued' that the island has not applied yet (`pilotInput`, `appliedQueued`, `dropQueued`). */
  readonly queuedInputs = new Map<string, QueuedInput[]>();

  // ---- What is near an island.
  /** The neighbour lists of the islands: the passive vessels of other clocks that may come within the join distance before the next refresh. */
  readonly neighbours = new Map<string, { tick: number; bodyId: string; ids: string[] }>();
  /** The grids of the neighbour scan (`shellGrid`), by body and grid tick. */
  readonly shellGrids = new Map<string, ShellGrid>();
  /** The grids of the islands, by clock and body, and the count of changes to the set of islands (a grid of another count is made again). */
  readonly islandGrids = new Map<string, IslandGrid>();
  islandsVersion = 0;

  // ---- What the store holds of this host, and what is to be written with the next batch (./host/store.ts).
  /** The count of islands this host opened or took in (`HostedIsland.order`). */
  opened = 0;
  /** The up-time tick of the last pass that gave the islands work: the buckets of the work bound are written against it. */
  passUpTick: number | null = null;
  /** The text of every document of the host's tables the store holds, by `table|key`: a document that did not change is not written again. */
  readonly docs = new Map<string, string>();
  /** What every vessel is stored as while it rests, and goes back to when an island cannot be read (./host/documents.ts). */
  readonly documents: VesselDocuments;
  /** Members of islands something was done to that their documents do not show (`deed`). */
  readonly deeds = new Set<string>();
  /** The accounts whose last input number the store does not hold yet: written once, with the newest, at the next batch. */
  readonly seqUnwritten = new Set<string>();
  /** Islands with something to write at the next batch (pending steps, a checkpoint that may be due, a changed `hosted` document). */
  readonly unwrittenIslands = new Set<HostedIsland>();
  /** The far sets (by clock) whose objects may have changed since the last batch. */
  readonly unwrittenFars = new Set<string>();
  /** What the store holds of every vessel the host keeps outside its islands, by vessel id; and how many of them as on their way to an island (`arriving`). */
  readonly farWritten = new Map<string, FarWritten>();
  /** Vessels a restore put back where they last rested: written with the next batch as they are. */
  readonly placed = new Set<string>();
  readonly arrivingWritten = new Set<string>();
  /** The vessels that came under a far set, left one or changed theirs since they were last looked at for a batch (`writeFars`). */
  readonly farTouched = new Set<string>();
  /**
   * NOTHING AT REST IS AN OBJECT. A vessel that rests on its body or coasts on a conic that meets nothing is its row and its
   * document; it is built when somebody asks for it (`farObject`) and put away again when nobody does. These are the ones that are
   * built, with the up-time they were last asked for, ms, the longest ago first.
   */
  readonly awake = new Map<string, number>();
  /** The modules of the towns, for whoever has to stand clear of them; null: there are none. */
  settled: Settled | null = null;
  /** What an account may do with a craft or a module (`IslandDeps.rights`): said by whoever knows whose it is. */
  rights: NonNullable<IslandDeps['rights']> = () => true;
  /** True while `restoreHost` rebuilds the host: nothing is told, written or decided. */
  restoring = false;
  /** Restored islands formation had looked at without ever making a neighbour list of them (`putNear`, `settleRestored`). */
  readonly unlisted = new Set<string>();
  codecDefs: { hash: string; resolver: DefResolver & { refOf: ReturnType<typeof libraryResolver>['refOf'] } } | null = null;

  constructor(options: HostOptions) {
    this.u = options.universe;
    this.terrain = options.terrain;
    // (The rules' lost distance: an open patch about the root is predicted that far, as the islands predict it.)
    this.frames = new BodyFrames(this.u.system, options.terrain, {}, this.u.rules.expiry.lostDistance);
    this.policy = options.policy ?? new TerrainPolicy(options.terrain);
    this.homes = new RosterHomes(this.u.defs, this.u.roster);
    this.settlements = options.settlements;
    this.recordOps = options.recordOps ?? false;
    this.canonicalPose = options.canonicalPose ?? ((op) => op);
    this.padDuties = options.padDuties ?? true;
    this.shared = options.shared ?? false;
    this.materialise = options.materialise ? options.materialise.bind(options) : null;
    this.warmPad = options.warmPad ? options.warmPad.bind(options) : null;
    this.ownerOf = options.ownerOf ?? null;
    this.cadence = options.checkpoints === undefined ? DEFAULT_CHECKPOINT_CADENCE : options.checkpoints;
    this.u.hostJournals = true;
    this.u.present = presentOf(this);
    // The host's part of every batch is handed over at the head of the directory's `flush` (`UniverseCore.hostWrites`).
    // (`stateless`: a host that writes nothing ahead is never restored, so its directory encodes no state for its batches.)
    this.u.hostWrites = { write: () => writeAhead(this), unwritten: () => this.unwrittenIslands.size > 0 || this.unwrittenFars.size > 0 || (this.cadence !== null && this.seqUnwritten.size > 0), stateless: this.cadence === null };
    this.documents = new VesselDocuments({ defs: this.u.defs, frames: this.frames, batch: () => this.u.writeSeq, held: (vesselId, craftId) => this.u.vessels.get(vesselId)?.crafts.filter((c) => c.craftId === craftId).map(holdingOf)[0], write: (vesselId, doc) => void (this.cadence !== null && this.u.write({ kind: 'parked', vesselId, doc })) });
    // (The vessel codec holds the hash of the whole definition library, 13 to 15 ms: made here, where no frame waits for it.)
    void codecOf(this);
  }

  /**
   * A SHARED HOST LANDS ITS ISLANDS ON THE CANONICAL CUT (`Island.canonicalCut`: the host's setting and no state): an island on
   * rails lands only on the grid of its rate, at every tick it steps and at every tick a record of its log names, whatever a
   * pass's length. The islands of a host that is not shared (a `LocalSession`) land where they are asked to.
   */
  get cut(): boolean {
    return this.shared;
  }

  /** The world's things at home, for the feet of whoever is near them. */
  readonly homes: Homes;

  get islandDeps(): IslandDeps {
    return { homes: this.homes, defs: this.u.defs, system: this.u.system, terrain: this.terrain, rules: this.u.rules, policy: this.policy, rights: (account, craft, act) => this.rights(account, craft, act), ...(this.settlements ? { settlements: this.settlements } : {}) };
  }

  /** Tell the listener and every tap. */
  tell<K extends keyof HostListener>(what: K, ...args: Parameters<NonNullable<HostListener[K]>>): void {
    // (Called after every step: no closure is made for it.)
    const own = this.listener[what] as ((...a: unknown[]) => void) | undefined;
    if (own) own.apply(this.listener, args);
    for (let i = 0; i < this.taps.length; i++) {
      const tap = this.taps[i]!;
      const fn = tap[what] as ((...a: unknown[]) => void) | undefined;
      if (fn) fn.apply(tap, args);
    }
  }

  // ------------------------------------------------------------------------------------ the executor

  run(budget: StepBudget, options?: RunOptions): IslandPlan[] {
    return runPass(this, budget, options);
  }

  runAwaited(budget: StepBudget, options?: RunOptions): Promise<IslandPlan[]> {
    return runPassAwaited(this, budget, options);
  }

  step(islandId: string): AdvanceReport | null {
    return stepIsland(this, islandId);
  }

  advanceTo(islandId: string, tick: number): AdvanceReport | null {
    return advanceIsland(this, islandId, tick);
  }

  tickFar(clockId: string, tick: number, rails: boolean): void {
    tickFar(this, clockId, tick, rails);
  }

  get falling(): boolean {
    return pieceFalls(this);
  }

  factsOf(islandId: string): IslandFacts | null {
    return factsOf(this, islandId);
  }

  /** The host is let go (a shard that drains, a universe that ends): every island and far set gives back what it held of the terrain. */
  dispose(): void {
    for (const h of this.islands.values()) h.island.dispose();
    for (const far of this.fars.values()) far.dispose();
    this.islands.clear();
    this.fars.clear();
  }

  // ------------------------------------------------------------------------------------ the directory's word, and the islands'

  settle(): void {
    settle(this);
  }

  drain(): boolean {
    return drain(this);
  }

  took(islandId: string, report: AdvanceReport): void {
    tookReport(this, islandId, report);
  }

  report(h: HostedIsland): boolean {
    return reportIsland(this, h);
  }

  form(h: HostedIsland): void {
    formAbout(this, h);
  }

  still(h: HostedIsland, vesselIds: readonly string[]): void {
    holdStill(this, h, vesselIds);
  }

  park(h: HostedIsland, vesselId: string, waits?: boolean): boolean {
    return parkMember(this, h, vesselId, waits);
  }

  // ------------------------------------------------------------------------------------ the pilots

  input(accountId: string, input: SeatInput, stampTick?: number): ReturnType<typeof pilotInput> {
    return pilotInput(this, accountId, input, stampTick);
  }

  /** Whether somebody walks about in an island of this host. */
  walks(accountId: string): boolean {
    return walksIn(this, accountId) !== null;
  }

  /** An island that rests, at its clock's tick: before anything is done to what runs in it. */
  rouse(h: HostedIsland): void {
    rouse(this, h);
    settle(this);
  }

  // ------------------------------------------------------------------------------------ the vessels

  enter(vessel: Vessel, bodyId: string, tick: number, clockId?: string, options?: { seated?: boolean }): VesselRec {
    return enterVessel(this, vessel, bodyId, tick, clockId, options);
  }

  hold(vessel: Vessel, bodyId: string, tick: number, clockId: string, from: { bornTick: number; revision: number }): FarObject {
    return holdVessel(this, vessel, bodyId, tick, clockId, from);
  }

  far(clockId: string): FarSet {
    return farSetOf(this, clockId);
  }

  farObject(vesselId: string): ReturnType<typeof farObject> {
    return farObject(this, vesselId);
  }

  vesselOf(vesselId: string): ReturnType<typeof vesselOf> {
    return vesselOf(this, vesselId);
  }

  figuresHeld(vesselId: string): ReturnType<typeof figuresHeld> {
    return figuresHeld(this, vesselId);
  }

  /** What there is of a vessel now: itself, or the document it rests as; null when it is gone. */
  heldAs(vesselId: string): Vessel | Away | null {
    return islandOfMember(this, vesselId)?.island.member(vesselId)?.vessel ?? this.documents.awayAs(vesselId) ?? this.fars.get(this.home.get(vesselId) ?? '')?.find(vesselId)?.vessel ?? null;
  }

  islandOfMember(vesselId: string): HostedIsland | null {
    return islandOfMember(this, vesselId);
  }

  clonesOf(islandId: string): string[] {
    return copiesOf(this, islandId);
  }

  orderOf(vesselId: string): number {
    return orderOf(this, vesselId);
  }

  /** Who and what is about a place on whatever clock, by shape (./host/present.ts). */
  everywhereIn(bodyId: string, at: Vec3, reach: number): ReturnType<typeof everywhereIn> {
    return everywhereIn(this, bodyId, at, reach);
  }

  stillNear(asked: StillAsked): Still[] {
    return stillNear(this, asked);
  }

  outside(vesselId: string): ReturnType<typeof outside> {
    return outside(this, vesselId);
  }

  farStateAt(far: FarSet, o: FarObject, tick: number): { r: Vec3; v: Vec3 } {
    return farStateAt(far, o, tick);
  }

  memberStateAt(h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; exact: boolean } {
    return memberStateAt(this, h, m, tick);
  }

  memberShownAt(h: HostedIsland, m: IslandMember, tick: number): { r: Vec3; v: Vec3; q: Quat } {
    return memberShownAt(this, h, m, tick);
  }

  inAir(bodyId: string, r: Vec3, ut: number): boolean {
    return inAir(this, bodyId, r, ut);
  }

  // ------------------------------------------------------------------------------------ the journal and the store

  epochOf(islandId: string): number {
    return epochOf(this, islandId);
  }

  giveInput(h: HostedIsland, input: IslandInput, kept?: IslandInput): InputReceipt {
    return giveInput(this, h, input, kept);
  }

  /** A row of an island's journal for a call its caller makes on the island itself (the debug mutators of an in-process session, ./sessionSupport.ts): written as the host writes its own. */
  journalRow(h: HostedIsland, kind: Exclude<JournalRow['kind'], 'add'>, input: unknown): void {
    writeRow(this, h, kind, h.island.tick, input);
  }

  journalAdd(h: HostedIsland, vessel: Vessel, options: AddOptions): void {
    journalAdd(this, h, vessel, options);
  }

  adopt(h: HostedIsland): void {
    adoptIsland(this, h);
  }

  journaled(islandId: string): Island | null {
    return journaledIsland(this, islandId);
  }

  journalOf(islandId: string, fromIndex?: number): JournalRow[] {
    return journalOf(this, islandId, fromIndex);
  }

  checkpoint(islandId: string): ReturnType<typeof checkpointOf> {
    return checkpointOf(this, islandId);
  }

  deed(vesselId: string): void {
    deedDone(this, vesselId);
  }

  checkpointAll(): string[] {
    return checkpointAll(this);
  }

  underWay(): { vessel: Vessel; island: Island }[] {
    return underWay(this);
  }

  // ------------------------------------------------------------------------------------ the ground

  /** Null when no terrain request of the host's islands is outstanding; otherwise a promise that resolves when all are in. */
  terrainPending(): Promise<void> | null {
    return this.policy.pending();
  }

  terrainRefusals(): ReturnType<typeof terrainRefusals> {
    return terrainRefusals(this);
  }

  takeBrokenFlights(): BrokenFlight[] {
    return this.brokenNews.splice(0);
  }

  takeTerrainWaits(): TerrainWait[] {
    return takeTerrainWaits(this);
  }

  bookLanding(vesselId: string, bodyId: string): { ok: boolean; refusal: string | null } {
    return bookLanding(this, vesselId, bodyId);
  }

  unbookLanding(vesselId: string): void {
    unbookLanding(this, vesselId);
  }
}

/** A host as everybody outside ./host has it. */
export type UniverseHost = Pick<
  HostImpl,
  | 'u' | 'frames' | 'policy' | 'terrain' | 'islandDeps' | 'islands'
  | 'listener' | 'taps' | 'clockDriver' | 'protect' | 'retainJournal'
  | 'underway' | 'guardedPasses' | 'guardedLast' | 'refusedBirths' | 'terrainWaits' | 'restoredInexact'
  | 'run' | 'runAwaited' | 'step' | 'advanceTo' | 'tickFar' | 'falling' | 'factsOf' | 'dispose'
  | 'settle' | 'settled' | 'rights' | 'drain' | 'took' | 'report' | 'form' | 'still' | 'park'
  | 'input' | 'walks' | 'rouse'
  | 'enter' | 'hold' | 'far' | 'farObject' | 'vesselOf' | 'heldAs' | 'documents' | 'figuresHeld' | 'islandOfMember' | 'clonesOf' | 'orderOf'
  | 'stillNear' | 'everywhereIn' | 'outside' | 'farStateAt' | 'memberStateAt' | 'memberShownAt' | 'inAir'
  | 'epochOf' | 'giveInput' | 'journalRow' | 'journalAdd' | 'adopt' | 'journaled' | 'journalOf' | 'checkpoint' | 'checkpointAll' | 'underWay' | 'deed'
  | 'terrainPending' | 'terrainRefusals' | 'takeTerrainWaits' | 'takeBrokenFlights' | 'bookLanding' | 'unbookLanding'
>;
export const UniverseHost: new (options: HostOptions) => UniverseHost = HostImpl;

/**
 * THE HOST OF A UNIVERSE THAT WAS RUNNING BEFORE: `options.universe` is the directory `restoreUniverse` made from `stored`, and the
 * host that comes back holds what the host that wrote the store's last batch held:
 *
 *   every island   at its durable tick: its checkpoint with its journal tail replayed, row by row, awaiting the ground of an away
 *                  body wherever the island that wrote the rows had it, with what the host kept beside it;
 *   the far sets   rebuilt from the vessels the store holds by value (`restoreFar`);
 *   its own state  the order of arrivals, the input numbers, the seats that wait with a vessel, the neighbour lists.
 *
 * NOTHING IS DECIDED, WRITTEN OR TOLD BY IT. Decisions the directory had not handed out when the batch was written are its pending
 * effects: the first `settle` carries them out. What a restart IS beyond the state (`Universe.restarted`: the outage, the resume
 * window, every socket lost) is said by the caller, after. The promise settles when every island and far set has the ground it
 * needs, or was refused it: an island whose replay a refusal stopped stands with the rest of its journal (`HostedIsland.tail`) and
 * is held for terrain by the executor's first pass.
 */
export async function restoreHost(options: HostOptions, stored: StoredUniverse): Promise<UniverseHost> {
  const host = new HostImpl(options);
  try {
    await restoreFrom(host, stored);
  } catch (e) {
    // (What the failed host held of the terrain goes back: another may be made of the same store.)
    host.dispose();
    throw e;
  }
  return host;
}
