/**
 * The island (./api.ts): N vessels on one clock's tick grid in one frame, stepped by one loop. An island of one with no
 * reference orbit produces exactly the numbers of `stepVessel` on the tick grid.
 *
 * THIS FILE IS THE ISLAND'S STATE AND ITS PUBLIC FACE. What it does is in functions over it, one file per responsibility:
 *   members.ts      who is in it, the lists, a member's modes        seats.ts       pilots, helms, levers, the SAS direction
 *   reference.ts    where a member is; the reference orbit           ground.ts      the ground it needs, terrain regimes
 *   conics.ts       members on rails, spheres of influence           integration.ts whether a member must be integrated
 *   step.ts         ONE TICK, phase by phase                         advance.ts     a rails advance over many ticks
 *   pairs.ts        contact groups, margins, nascent pairs           breakage.ts    collisions, broken joints, explosions
 *   rest.ts         who of a pile falls asleep, who is woken         supports.ts    what rests on what
 *   divisions.ts    a vessel becomes two, or two one: ids, pieces    welds.ts       debris that is merged
 *   outcomes.ts     what a replica is told of a member               twins.ts       what a replica holds of a member
 *   inputs.ts       inputs and their order                           commands.ts    a pilot's commands
 *   report.ts       the report under way                             links.ts       reach and connectivity
 *   carriers.ts     what moves under others, and its load            fixtures.ts    settlements near the island
 *   persons.ts      people, stepped after the vessels                rewind.ts      a late input at its stamp
 *   watch.ts        who is close to an outcome of the server's       walks.ts       people's last steps, to be taken again
 * beside armed.ts, docking.ts, far.ts, ops.ts, codec.ts and state.ts.
 *
 * Nothing here reads a clock, a socket or storage. Time moves only through `step` and `advanceTo`.
 */
import type { Offer } from '@/core/contracts/control';
import type { IslandOpChecksum } from '@/core/contracts/net';
import type { Person } from '@/core/contracts/person';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import { makePairPass, type PairPass } from '../contact/pass';
import { type ContactTuning, contactTuning, type DebrisOutcomeTolerance, debrisOutcomeTolerance } from '../contact/tuning';
import type { Orbit } from '../orbit/kepler';
import type { Fixture } from '../settlement/types';
import { isControllable, type Vessel } from '../vessel';
import { advanceTo, nextCutTick, nextEvent } from './advance';
import type { AddOptions, AdvanceReport, AppliedOp, CaptureConstraint, ClearingPair, Departure, HeldStepCounters, InputCounters, InputReceipt, IntegrationCause, Island, IslandCounters, IslandDeps, IslandEvent, IslandInit, IslandInput, IslandMember, IslandOp, IslandShape, IslandState, MemberTier, NascentOrigin, NascentPair, PairHook, PairRef, PairWorkCounters, Reach, ReferenceOrbit, StepMode, ThresholdOutcome } from './api';
import { ArmedTier } from './armed';
import { type Carrying, goesWith, groundsOf, newCarrying } from './carriers';
import { encodeIsland, encodeMember, islandHash } from './codec';
import { BodyFrames } from './frames';
import type { Ground } from './fixtures';
import { bodySlot, dispose, hasGround, hintImpact, terrainFinalUnder, terrainHeld, terrainPending, terrainRefusal } from './ground';
import { applyInput, queued } from './inputs';
import { integrationCause, mustIntegrate } from './integration';
import { linkedTo, reach } from './links';
import { add, fresh, type Rec, relist, remove, settle, tierOf } from './members';
import { applyOp, applyReported, checksumOf } from './ops';
import { contactTolerance, inContact, outcomeLost, outcomePending, replicaLost } from './outcomes';
import { refreshMargins, setCapture, setClearing, setNascent } from './pairs';
import { wakeUnsupported } from './rest';
import { forgetPast, goesBackFor } from './rewind';
import { anchor, checkReference, environmentOf, stateOf, sunToEnv } from './reference';
import { emptyReport } from './report';
import { type Somebody, putPeople, somebody } from './persons';
import { everybodyRests } from './walks';
import type { Seat } from './seats';
import { offersFor, pressOf } from './uses';
import type { Doorway } from './doorways';
import type { Shown } from '../person/offers';
import type { Surroundings } from './surroundings';
import { inputOfWord, type SeatWord, type StationWord, wordOf } from './wire';
import { IslandStateError, restoreIslandState, SavedState, saveIslandState } from './state';
import { step } from './step';
import { TerrainPolicy, type TerrainRefusal } from './terrainPolicy';
import { Supports } from './supports';
import type { Shadow } from './twins';
import { isWatched, thresholdWatch } from './watch';
import { Walks } from './walks';
import { weldable } from './welds';

/** What is not in `Island` is for the files of this directory: nobody else names this class (`createIsland`). */
export class IslandImpl implements Island {
  readonly id: string;
  tick: number;
  bodyId: string;
  reference: ReferenceOrbit | null = null;
  mode: StepMode;
  rate: number;
  mergeTick: number | null = null;
  /** THE JUMP IN FORCE (`Island.jumpTo`; the `jump` input): let go when the island stands at or past it. */
  jumpTo: number | null = null;
  readonly counters: IslandCounters & HeldStepCounters & PairWorkCounters & { readonly inputs: InputCounters } = { steps: 0, railsAdvances: 0, freeSteps: 0, heldSteps: 0, moduleWork: 0, probeSubsteps: 0, pairSubsteps: 0, contactPairs: 0, armedTests: 0, armedSweeps: 0, debrisDuePosition: 0, debrisDueVelocity: 0, debrisDueStill: 0, debrisDueApart: 0, pairSweeps: 0, pairAdvances: 0, pieceTests: 0, pieceMeasures: 0, contactPoints: 0, inputs: { rebound: 0, refusedAtStamp: 0 } };
  readonly frames: BodyFrames;
  readonly policy: TerrainPolicy;
  readonly recs: Rec[] = [];
  /** The members that are not Armed, in slot order: what a step and a rails advance go through. */
  readonly active: Rec[] = [];
  readonly byVesselId = new Map<string, Rec>();
  /** The Armed members and the schedule of their wake-ups (./armed.ts). */
  readonly armedTier: ArmedTier = new ArmedTier(this);
  /** Ticks between two tests of the armed margin (`claim.armedTestInterval`). */
  readonly armedTestTicks: number;
  readonly seats = new Map<string, Seat>();
  /** Inputs stamped for ticks the island has not reached, in arrival order. */
  queue: IslandInput[] = [];
  nascentPairs: NascentPair[] = [];
  clearingPairs: ClearingPair[] = [];
  captures: CaptureConstraint[] = [];
  /** The settlements near it, by id. The list is replaced, never written into: a saved state holds it. */
  fixtures: readonly Fixture[] = [];
  /** By their accounts. The list is replaced when somebody comes or goes. */
  persons: readonly Somebody[] = [];
  /** What they move among (./surroundings.ts), made when somebody first comes. Not state. */
  around: Surroundings | null = null;
  /** Their last steps (./walks.ts). Not state. */
  readonly walks = new Walks();
  /** The doors that shut behind people (./doorways.ts). Not state: after a restart one stands open until somebody comes by. */
  readonly doorways = new Map<string, Doorway>();
  replays = false;
  onward = false;
  /** Where they stand in the tick under way (./fixtures.ts). Not state. */
  standing: Ground | null = null;
  /** A rails advance is under way since the last step: attitudes were frozen or set to track once. */
  railsWarp = false;
  /** The pair pass (src/sim/contact): the island's hook unless a test replaces it. What it keeps between ticks is the island's state (./state.ts, ./codec.ts). */
  readonly pass: PairPass;
  /** The numbers of contact, of its outcomes and of fragment merging as the rules state them (src/sim/contact/tuning.ts). */
  readonly tuning: Readonly<ContactTuning>;
  /** `tuning.outcomeFollowTime` in ticks. */
  readonly followTicks: number;
  /** The tolerances of a debris member in a contact that persists (`contactDue`; src/sim/contact/tuning.ts). */
  readonly debrisTolerance: Readonly<DebrisOutcomeTolerance>;
  hook: PairHook;
  /** What rests on what among the held members, and the sleepers whose support has gone, to be woken by `wakeUnsupported` (./rest.ts). Not state. */
  readonly supports = new Supports<Rec>(groundsOf(this));
  readonly unsupported = new Set<Rec>();
  /** What moves under others (./carriers.ts). Not state. */
  readonly carrying: Carrying = newCarrying(this);
  report: AdvanceReport = emptyReport();
  refOrbit: Orbit | null = null;
  refCacheUt = NaN;
  refCache: { r: Vec3; v: Vec3 } = { r: v3.zero(), v: v3.zero() };
  readonly impactHints = new Map<string, { bodyId: string; latitude: number; longitude: number }>();
  /** `Island.idGuard`: the solo ids the guard of `issue` named anew (not state). */
  idGuard = 0;
  /** The body asked for under the island's slot; null = none. Not state: it follows `needsGround`. */
  groundBody: string | null = null;
  /**
   * The members that are within reach of the ground have it: at the last look (`groundReady`) one of them was,
   * and the island's hold of its body was in. Kept between two looks, so that everything a step asks is
   * answered by the rule of its start (a hold that outlives the need, the hysteresis, answers nobody).
   */
  groundActive = false;
  /** The anchor left the island inside the step under way: the reference orbit is moved to the new anchor when the step is over, on the states of its end. */
  anchorLeft = false;
  /** The members are being stepped: their states are of two ticks. */
  midStep = false;
  pendingHandOver: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null } | null = null;
  /** Where the pair work of the step under way began: the pass's own counts and the colliders' queries (`PairWorkCounters`). */
  readonly workAt = { sweeps: 0, advances: 0, contacts: 0, pieces: 0, parted: 0 };
  /** The member each `destroy` of the step under way was made on, and the members each member's explosions pushed (`following`; empty between steps). */
  readonly opSource = new Map<AppliedOp, Rec>();
  readonly pushedBy = new Map<Rec, Rec[]>();
  /** The ids the island issued to the pieces of each `destroy` of the step under way (its body does not state them; `following`; empty between steps). */
  readonly opBorn = new Map<AppliedOp, readonly string[]>();
  /** Journal the operations of the steps (`Island.recordOps`). */
  recordOps = false;
  /** THE CANONICAL CUT (`Island.canonicalCut`; the host's setting, not state). */
  canonicalCut = false;
  /** Whose page predicts it (`Island.page`). */
  page: string | null = null;
  /** Write the state-only form of a contact's outcome where it is exact (`Island.compactOutcomes`; not state). */
  compactOutcomes = false;
  /** Members that had a threshold outcome in the step under way (authoritative, `recordOps`): their `outcome` operations are written when all have stepped. */
  readonly outcomes = new Map<Rec, ThresholdOutcome[]>();
  /**
   * Members whose step under way decided a threshold the island TELLS AT ITS TICK (authoritative, `recordOps`; `TOLD_AT_TICK`
   * and a leg's collapse): their `outcome` operations are written at the step's end, whatever its tick (not state; empty between
   * steps).
   */
  readonly toldAtTick = new Set<Rec>();
  /** Vessels the collisions of the step under way made when their vessels' steps were over: not stepped in this tick. Empty between steps. */
  readonly late = new Set<Vessel>();
  /** A predicting island's nascent pairs as they stood before its own upkeep of the latest control tick (not state): see `settleNascent`. */
  nascentBefore: { tick: number; pairs: NascentPair[]; born: NascentPair[] } | null = null;
  /** The groups that took the sub-stepped path together since the last control tick (authoritative, `recordOps`; not state). */
  readonly contactGroups: Rec[][] = [];
  /** What a replica holds of each member in contact since its last outcome (authoritative, `recordOps`; not state: `contactOutcomes`). */
  readonly shadows = new Map<Rec, Shadow>();
  /** The vessels that came into being since the last control tick, each with the member it left (authoritative, `recordOps`; not state). */
  readonly bornSince: { child: Rec; parent: Rec }[] = [];
  /** The explosions of the step under way, in the order they happened: made on the other members when all have been stepped. */
  readonly blasts: { source: Rec; events: SimEvent[]; pieces: Vessel[] }[] = [];
  /** The operations this island made itself at the latest stamp (`applyReported` knows the server's copy of one by them). Not state. */
  readonly own: AppliedOp[] = [];
  applyingReported = false;
  /**
   * A PROOF'S SWITCH, not a setting (as `setPairPreTest` of the colliders): false = a nascent pair born of an undock is
   * skipped whole by the pair pass. A test flies a
   * flight both ways and holds the two against each other. Not state.
   */
  nascentByParts = true;
  /** Outcomes of queued inputs that were applied between two advances (with an input that arrived at their tick): the next advance reports them. */
  carried: AdvanceReport = emptyReport();
  /** The shape of the island at its last `saveState` (./state.ts: kept while it still is the island's). Not state. */
  stateShape: IslandShape | null = null;
  /** What `stateShape` was last held against, two per slot: the member's vessel object and its structure cache. Not state. */
  readonly stateSeen: unknown[] = [];
  /** How many numbers the last `saveState` wrote: the size a new state begins with. Not state. */
  stateSize = 0;
  readonly stateKept: boolean[] = [];

  constructor(
    readonly deps: IslandDeps,
    init: IslandInit,
    frames?: BodyFrames,
  ) {
    if (!Number.isInteger(init.tick)) throw new Error(`island ${init.id}: tick ${init.tick} is not a whole tick`);
    if (!deps.defs.bodies[init.bodyId]) throw new Error(`island ${init.id}: unknown body "${init.bodyId}"`);
    this.id = init.id;
    this.tick = init.tick;
    this.bodyId = init.bodyId;
    this.mode = init.mode ?? 'authoritative';
    this.pass = makePairPass(deps.rules);
    this.hook = this.pass;
    this.tuning = contactTuning(deps.rules);
    this.followTicks = Math.round(this.tuning.outcomeFollowTime * TICKS_PER_SECOND);
    this.debrisTolerance = debrisOutcomeTolerance(deps.rules);
    this.rate = init.rate ?? 1;
    this.frames = frames ?? new BodyFrames(deps.system, deps.terrain, deps.ground, deps.rules.expiry.lostDistance);
    this.policy = deps.policy ?? new TerrainPolicy(deps.terrain);
    // (An island that takes the place of one of the same name over the same policy takes over what that one's body slot holds.)
    this.groundBody = this.policy.bodyOf(bodySlot(this));
    this.armedTestTicks = Math.round(deps.rules.claim.armedTestInterval * TICKS_PER_SECOND);
    if (!(this.armedTestTicks > 0) || this.armedTestTicks % CONTROL_TICKS !== 0) throw new Error(`island ${init.id}: claim.armedTestInterval is ${deps.rules.claim.armedTestInterval} s, not a whole number of control ticks`);
  }

  get ut(): number {
    return utOfTick(this.tick);
  }

  get members(): readonly IslandMember[] {
    // Whoever enumerates the members reads their vessels: the Armed ones are brought to the tick.
    for (const rec of this.armedTier.armed) fresh(this, rec);
    return this.recs;
  }

  get anchorId(): string | null {
    const a = anchor(this);
    return a ? a.vessel.id : null;
  }

  member(vesselId: string): IslandMember | null {
    const rec = this.rec(vesselId);
    if (rec && rec.armedAt >= 0) fresh(this, rec);
    return rec;
  }

  rec(vesselId: string): Rec | null {
    return this.byVesselId.get(vesselId) ?? null;
  }

  person(accountId: string): Somebody | null {
    return somebody(this, accountId);
  }

  everybodyRests(): boolean {
    return everybodyRests(this);
  }

  byHand(act: Extract<IslandInput, { kind: 'act' }>): boolean {
    return pressOf(this, act) !== null;
  }

  putPeople(records: Iterable<Omit<Person, 'values'>>): void {
    this.replays = false;
    putPeople(this, records);
  }

  offers(accountId: string, shown: Shown | null = null): Offer[] {
    return offersFor(this, accountId, shown);
  }

  seatOf(accountId: string): Seat | null {
    return this.seats.get(accountId) ?? null;
  }

  inputOf(accountId: string, word: SeatWord | StationWord, at: { tick: number; seq: number }): IslandInput {
    return inputOfWord(this, accountId, word, at);
  }

  wordOf(input: IslandInput): SeatWord | null {
    return wordOf(this, input);
  }

  setPairHook(hook: PairHook): void {
    this.hook = hook;
  }

  // (Both write the island as it stands and change nothing: an Armed member's vessel is evaluated at the tick, as by any read.)
  encode(options?: { names?: boolean }): Uint8Array {
    for (const rec of this.armedTier.armed) fresh(this, rec);
    return encodeIsland(this, options?.names ?? true);
  }

  hash(): string {
    for (const rec of this.armedTier.armed) fresh(this, rec);
    return islandHash(encodeIsland(this, false));
  }

  replicatedHash(): string {
    for (const rec of this.armedTier.armed) fresh(this, rec);
    return islandHash(encodeIsland(this, false, 'replicated'));
  }

  replicatedMember(vesselId: string): Uint8Array | null {
    const rec = this.rec(vesselId);
    return rec ? encodeMember(this, rec, 'replicated') : null;
  }

  saveState(into?: IslandState): IslandState {
    if (this.midStep) throw new IslandStateError('midStep', `island ${this.id}: a state is saved between two steps, not inside one`);
    if (into !== undefined && !(into instanceof SavedState)) throw new IslandStateError('foreign', `island ${this.id}: the state to write into is not one of saveState`);
    // (As `encode`: an Armed member's vessel is evaluated at the tick, as by any read.)
    for (const rec of this.armedTier.armed) fresh(this, rec);
    return saveIslandState(this, into);
  }

  /**
   * WHAT A RESTORE LEAVES IS WHAT A DECODE LEAVES (./state.ts): the state's numbers in the island's own objects, and
   * of everything the island keeps besides its state exactly what an island made by `decodeIsland` has: no
   * report under way and none brought forward, no outcome due, no twin, no memory of its own operations, the
   * lists that follow the members' modes and the Armed tier's schedule made again, no previous pose. The
   * host's settings, the counters, the terrain's requests and holds, the environments stay.
   */
  restoreState(state: IslandState): void {
    if (this.midStep) throw new IslandStateError('midStep', `island ${this.id}: a state is put back between two steps, not inside one`);
    if (!(state instanceof SavedState)) throw new IslandStateError('foreign', `island ${this.id}: the state is not one of saveState`);
    const kept = this.stateKept;
    restoreIslandState(this, state, kept);
    forgetPast(this);
    for (let slot = 0; slot < this.recs.length; slot++) {
      const rec = this.recs[slot]!;
      const v = rec.vessel;
      // Command authority goes with the parts and the crew, and both replace the structure cache when they change.
      if (!kept[slot]) rec.controllable = isControllable(v);
      rec.previous = null;
      v3.copyTo(rec.prevR, v.r);
      v3.copyTo(rec.prevV, v.v);
      rec.prevQ.x = v.q.x;
      rec.prevQ.y = v.q.y;
      rec.prevQ.z = v.q.z;
      rec.prevQ.w = v.q.w;
      v3.copyTo(rec.prevW, v.w);
      rec.stateTick = -1;
      rec.sunTick = -1;
      rec.gateUt = null;
      rec.groundPath = false;
      sunToEnv(this, rec);
    }
    relist(this);
    this.refCacheUt = NaN;
    this.report = emptyReport();
    this.carried = emptyReport();
    this.outcomes.clear();
    this.late.clear();
    this.nascentBefore = null;
    this.contactGroups.length = 0;
    this.shadows.clear();
    this.bornSince.length = 0;
    this.blasts.length = 0;
    this.opSource.clear();
    this.opBorn.clear();
    this.pushedBy.clear();
    this.own.length = 0;
    this.anchorLeft = false;
    this.pendingHandOver = null;
    // (The pass knows a tick by its number: what it holds of the tick it last saw is of another state.)
    this.pass.forget();
    this.supports.clear();
    if (this.mode === 'authoritative') for (const rec of this.recs) this.supports.enter(rec);
  }

  /** The step asks it here, so that a proof can fly a replica that does not follow the rule by itself. */
  checkReference(): void {
    checkReference(this);
  }

  tierOf(vesselId: string): MemberTier | null {
    return tierOf(this, vesselId);
  }

  stateOf(vesselId: string): { r: Vec3; v: Vec3 } | null {
    return stateOf(this, vesselId);
  }

  hasGround(vesselId: string): boolean {
    return hasGround(this, vesselId);
  }

  terrainHeld(): boolean {
    return terrainHeld(this);
  }

  terrainRefusal(): TerrainRefusal | null {
    return terrainRefusal(this);
  }

  dispose(): void {
    dispose(this);
  }

  environmentOf(vesselId: string): VesselEnvironment | null {
    return environmentOf(this, vesselId);
  }

  add(vessel: Vessel, options: AddOptions = {}): IslandMember {
    return add(this, vessel, options);
  }

  settle(vesselId: string): void {
    settle(this, vesselId);
  }

  remove(vesselId: string, reason: 'left' | 'removed' = 'left'): Vessel | null {
    return remove(this, vesselId, reason);
  }

  integrationCause(vesselId: string): IntegrationCause | null {
    return integrationCause(this, vesselId);
  }

  ridesOn(vesselId: string): string | null {
    const rec = this.byVesselId.get(vesselId);
    return rec === undefined ? null : (goesWith(this, rec)?.vessel.id ?? null);
  }

  mustIntegrate(): boolean {
    return mustIntegrate(this);
  }

  nextEvent(): IslandEvent | null {
    return nextEvent(this);
  }

  step(): AdvanceReport {
    return step(this);
  }

  outcomePending(vesselId: string): boolean {
    return outcomePending(this, vesselId);
  }

  replicaLost(vesselId: string): void {
    replicaLost(this, vesselId);
  }

  outcomeLost(vesselId: string): void {
    outcomeLost(this, vesselId);
  }

  inContact(vesselId: string): boolean {
    return inContact(this, vesselId);
  }

  contactTolerance(vesselId: string): { position: number; velocity: number; angle: number } | null {
    return contactTolerance(this, vesselId);
  }

  setNascent(pair: PairRef, on: boolean, origin: NascentOrigin = 'separation'): void {
    setNascent(this, pair, on, origin);
  }

  setClearing(pair: ClearingPair | PairRef, on: boolean): void {
    setClearing(this, pair, on);
  }

  setCapture(constraint: CaptureConstraint | PairRef, on: boolean): void {
    setCapture(this, constraint, on);
  }

  carriersOf(vesselId: string): { on: string[]; by: string[] } {
    const rec = this.rec(vesselId);
    const { on, by } = rec ? this.supports.carriersOf(rec) : { on: [], by: [] };
    return { on: on.map((m) => m.vessel.id).sort(), by: by.map((m) => m.vessel.id).sort() };
  }

  weldable(vesselId: string): boolean {
    return weldable(this, vesselId);
  }

  refreshMargins(): void {
    refreshMargins(this);
  }

  refreshSupports(): void {
    wakeUnsupported(this);
  }

  thresholdWatch(): boolean {
    return thresholdWatch(this);
  }

  closeToOutcome(vesselId: string): boolean {
    const rec = this.byVesselId.get(vesselId);
    return rec !== undefined && isWatched(this, rec);
  }

  letPastGo(): void {
    forgetPast(this);
  }

  goesBackFor(): string[] {
    return goesBackFor(this);
  }

  hintImpact(vesselId: string, point: { bodyId: string; latitude: number; longitude: number } | null): void {
    hintImpact(this, vesselId, point);
  }

  terrainPending(): Promise<void> | null {
    return terrainPending(this);
  }

  terrainFinalUnder(vesselId: string): boolean {
    return terrainFinalUnder(this, vesselId);
  }

  advanceTo(tick: number): AdvanceReport {
    return advanceTo(this, tick);
  }

  nextCutTick(): number {
    return nextCutTick(this);
  }

  applyInput(input: IslandInput): InputReceipt {
    return applyInput(this, input);
  }

  queued(): readonly IslandInput[] {
    return queued(this);
  }

  applyOp(op: IslandOp): IslandOpChecksum | null {
    return applyOp(this, op);
  }

  applyReported(op: AppliedOp, gone?: Departure[]): IslandOpChecksum | null {
    const { departures } = this.report;
    const before = departures.length;
    const checksum = applyReported(this, op);
    gone?.push(...departures.slice(before));
    return checksum;
  }

  checksumOf(vesselId: string): IslandOpChecksum | null {
    return checksumOf(this, vesselId);
  }

  reach(point: { r: Vec3; v: Vec3; radius: number }, exceptId?: string): Reach {
    return reach(this, point, exceptId);
  }

  linkedTo(vesselId: string): ReadonlySet<string> {
    return linkedTo(this, vesselId);
  }
}
