/**
 * LocalSession over the in-process universe: a directory
 * (`Universe`), its host of real islands (`UniverseHost`), no sockets, no lag, authoritative state presented
 * directly. It is what `createSession` returns since session-switch (step 4.3); the single-clock host `World`
 * that stood before it (src/sim/world) is gone.
 *
 * ONE PILOT ON THE LIVE CLOCK, AND THE SESSION OWNS UP-TIME. The universe is given a time source the session
 * moves (`ManualTime`): whenever the pilot's island has reached a tick, up-time is moved to where the live
 * clock reads that tick. So the pilot is on the live clock at 1x, at 4x and through rails warp alike
 * (`TimeView` of a solo session: relation 'live', offset 0), and warp is the session moving time, bounded
 * by v1's warp ladder: the local rules make a solo flight behave as v1 did.
 *
 * What is the universe's here and was `World`'s own: the vessels the session does not fly are rows of the
 * directory, held by value in the far set of the live clock; formation about the pilot's island is the
 * host's (U4 admit, the hand-over to passive, the Reduced tier); every UNATTENDED COMMANDABLE SHIP that meets
 * air, or that the pilot left while it could not coast, runs in ITS OWN ISLAND at full fidelity whatever body
 * it is about, stepped with the pilot's clock: the pilot's rails warp is bounded by it, and the refusal names
 * the craft and the reason. Another craft's loss does not fail the objectives of the pilot's craft.
 *
 * What it took over from `World` unchanged: the view (`Presenter`, `Planning`, `PilotSeat`) of src/sim/view,
 * and beside this file the pacer, the warp ladder, the pilot's commands, the record of fates and the state hash
 * (pacing.ts, warpLadder.ts, commands.ts, debrisLog.ts, stateHash.ts), each of which takes the narrow interface
 * it reads (`PacedClock`, `LadderHost`, `CommandHost`, `DebrisLogHost`, `HashedSession`): this session is one of
 * each, with no cast. The objectives are the universe's observer
 * (`ObjectivesObserver` of src/universe/objectives.ts), attached to the craft the pilot flies.
 */
import type { ActionArg, ControlProfile, Controls } from '@/core/contracts/control';
import type { CommandResult, ControlInputs, PlayerCommands } from '@/core/contracts/controls';
import { MAX_PHYSICS_WARP_INDEX, PHYSICS_DT, WARP_LEVELS, type DefLibrary, type LaunchSiteDef, type ScenarioDef, type VehicleDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type AssemblyView, type CensusEntry, type FeedEvent, type LinkState, type LobbySummary, type PadState, type PresenceSummary, type Prompt, type RosterEntry, type ShipRecord, type TimeOffer, type UniverseRules } from '@/core/contracts/net';
import type { ClientStores, LaunchQueueEntry, LocalSession, PlanningService, SeatResult, SessionDebug, SpawnRequest, Subscriptions, UniverseCommands } from '@/core/contracts/session';
import { CONTROL_TICK_STEPS, type MilestoneRecord, type SimEvent, type SimSnapshot, type SurfaceTarget } from '@/core/contracts/sim';
import { padLimitsOf, padLocationOf, padsOf as sitePads, padTitle } from '@/core/defs/sites';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { clockUpMsAt } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { ceilTick, nearestTick, tickOfInstant, utOfTick } from '@/sim/clock';
import { controlProfiles, handsAt } from '@/sim/control/stations';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { refusalText, type AdvanceReport, type BodyFrames, type FarSet, type InputReceipt, type Island, type IslandCounters, type IslandInput, type TerrainPolicy, type TerrainRefusal } from '@/sim/island';
import { buildSurfaceTargets } from '@/sim/nav/surfaceTargets';
import { makeOrbit } from '@/sim/orbit';
import { warpFactor } from '@/sim/orbit/warp';
import { seededCraftIds, stagingInfo, structureOf, type CraftIdSource, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { PATCH_REFRESH_STEPS, Planning } from '@/sim/view/planning';
import { Presenter, type HostBlocks, type PresentedHost } from '@/sim/view/presenter';
import { PilotSeat, type SeatHost } from '@/sim/view/seat';
import { comOf, situationOf } from '@/sim/view/snapshot';
import { awaitStartTerrain, placeStart, scenarioOf, settleLanded, settleRequests, warmStartSurface } from '@/sim/island/start';
import { Standing } from '@/sim/world/standing';
import { landed } from '@/sim/support/hold';
import { UniverseHost, type HostFate, type HostedIsland } from '@/universe/host';
import { ObjectivesObserver, vesselOfCraft } from '@/universe/objectives';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { clearOfPad, padsOf as directoryPads, usablePads } from '@/universe/pads';
import type { VehicleFacts } from '@/universe/records';
import { debugSetTick, debugSetVesselState, islandsOfClock, settleOutside } from '@/universe/sessionSupport';
import { Universe } from '@/universe/universe';
import { PILOT_ACCOUNT, type SessionStats } from './api';
import { makeCommands } from './commands';
import { DebrisLog, type DebrisFate } from './debrisLog';
import { FramePacer, type PacedClock } from './pacing';
import { createPlanningService } from './planning';
import { sessionStateHash } from './stateHash';
import { holdsTheClock, TERRAIN_LOADING, WarpLadder } from './warpLadder';
import { assemblyOf, censusEntryOf, feedEventOf, practicePad, SessionStore, shipRecordOf } from './stores';

export interface LocalSessionOptions {
  /** The terrain authority the simulation collides with. */
  terrain: TerrainProvider;
  /** Where craft ids come from. Default: the local universe's seeded counter, so a session is reproducible. */
  ids?: CraftIdSource;
  /** The render root of the snapshots: the active vessel's SOI body (default), or the library's root body, never replaced. */
  renderRoot?: 'soiBody' | 'rootBody';
  /**
   * The analysis of a vehicle about a launch body that THE CALLER ALREADY HAS (a menu makes it for its cards:
   * `analyzeVehicle` under the session's rules document, 'local'): the lift-off mass without the clamps, the
   * diameter and the height. A launch asks here first, so that it does not make the analysis again (20 to 30
   * ms of one task, the first time a vehicle is launched in a session); null = not known, the session makes
   * its own, once, and keeps it.
   */
  vehicleFacts?: (vehicle: VehicleDef, launchBodyId: string) => { massWet: number; diameter: number; height: number } | null;
  /**
   * A LAUNCH IN SLICES, FOR A FRAME LOOP THAT MUST NOT STALL. Given (a whole number
   * of at least 1; 1,024 is about 3 ms of a desktop core), `universe.spawn` prepares the craft's place in
   * slices of that many vertices of the collision surface under the pad, ONE SLICE PER CALL OF `advance`, and is
   * answered from the `advance` that finishes it: the request is pending meanwhile, changes nothing and can be
   * withdrawn. The budget is a count of work and the turns are the caller's `advance` calls: the session reads
   * no clock, so the same calls give the same seat at the same tick everywhere. A caller that asks for slices
   * MUST KEEP CALLING `advance` while a launch is pending. Absent (the default): no slices, the whole launch in
   * the request's own turn; a caller that awaits a launch without advancing (a test, the headless runner)
   * leaves it absent.
   * THE SLICES, IN ORDER (round 4): the vehicle's analysis (two, none with `vehicleFacts`); once the ground under
   * the pad is in, the terrain authority's bound by place under the pad (one); the disc's list of tiles (one, no
   * vertex); the surface, `launchSliceVertices` vertices each; and THE SEAT, in the turn of the look that finds
   * the surface whole: the craft placed at that tick, entered, seated and settled, and the request answered.
   * Nothing of a launch is left for the frames after its answer: the first snapshot with the craft builds the
   * craft's own view and nothing of the terrain's.
   */
  launchSliceVertices?: number;
}

const NO_ISLANDS: readonly Island[] = [];
const NO_MILESTONES: readonly MilestoneRecord[] = [];
/** What every call of a session that was disposed throws (`FlightSession.dispose`). */
const DISPOSED = 'the session was disposed';
/** What a call that needs the start state throws before `ready` (`LocalSession.ready`). */
const NOT_READY = 'LocalSession: await session.ready before the first step, advance or snapshot';
/** What a launch request that the player withdrew, or that its session did not outlive, is answered with. */
const WITHDRAWN = 'The launch request was withdrawn by the player';
const OK: CommandResult = { ok: true };
const refused = (reason: string): CommandResult => ({ ok: false, reason });
const NOBODY_ELSE = 'Nobody else is in this universe: Practice has one pilot';
const LOCAL_LINK: LinkState = { state: 'local', rttMs: null, inputMarginMs: null, graceRemaining: null, queuePosition: null, queueEtaSeconds: null, durableTick: null, reason: null };
/** Feed lines a session keeps (newest last). */
const FEED_LINES = 200;

/** The stores of a `LocalSession` as the session itself holds them (each can be told that it changed). */
interface LocalStores extends ClientStores {
  census: SessionStore<ReadonlyMap<string, CensusEntry>>;
  pads: SessionStore<readonly PadState[]>;
  ships: SessionStore<readonly ShipRecord[]>;
  assembly: SessionStore<AssemblyView | null>;
  roster: SessionStore<readonly RosterEntry[]>;
  rules: SessionStore<UniverseRules>;
  presence: SessionStore<{ lobbies: readonly LobbySummary[]; summary: PresenceSummary }>;
  feed: SessionStore<readonly FeedEvent[]>;
  prompts: SessionStore<readonly Prompt[]>;
  link: SessionStore<LinkState>;
  launchQueue: SessionStore<LaunchQueueEntry | null>;
}

const NO_COUNTERS: IslandCounters = { steps: 0, railsAdvances: 0, freeSteps: 0, probeSubsteps: 0, pairSubsteps: 0, contactPairs: 0, armedTests: 0, armedSweeps: 0, debrisDuePosition: 0, debrisDueVelocity: 0, debrisDueStill: 0, debrisDueApart: 0 };

export class LocalUniverseSession implements LocalSession, PresentedHost, PacedClock, SeatHost {
  readonly defs: DefLibrary;
  readonly scenario: ScenarioDef;
  readonly ready: Promise<void>;
  readonly commands: PlayerCommands;
  readonly debug: SessionDebug;
  readonly system: BodySystem;
  readonly frames: BodyFrames;
  readonly rules: UniverseRules;
  readonly terrain: TerrainProvider;
  readonly policy: TerrainPolicy;
  readonly plan: Planning;
  readonly view: Presenter;
  readonly seat: PilotSeat;
  readonly ladder: WarpLadder;
  /**
   * THE OBJECTIVES OF THE CRAFT THE PILOT FLIES, null when it has none (`SimSnapshot.milestones`, `mission`: "the
   * active craft's objectives ... empty / not failed without them"). The scenario's own craft has the scenario's;
   * a spawned craft has those of the scenario its request named (`SpawnRequest.mission`), from its seat on, and
   * none without one; with nobody in the universe there are none. They change when the pilot TAKES another craft
   * (a spawn, an attach, a cycle): the snapshot's objectives are then that craft's. When the session hands her to
   * a survivor after the loss of her craft they go with her, as they always did (what is left of a mission craft
   * may still finish it, and a failure stays told).
   */
  mission: ObjectivesObserver | null = null;
  /** The objectives of every craft of the session that has some, by craft id (`mission` is the active craft's). */
  private readonly objectives = new Map<string, ObjectivesObserver>();
  /** The named surface places of the session's own scenario: what a snapshot states while the active craft has no objectives. */
  private readonly siteTargets: SurfaceTarget[];
  readonly debris: DebrisLog;
  /** Spawn, attach, detach, subscriptions, rename, abandon (`UniverseCommands`): Practice has its own pads; a launch waits only for a pad one of its own flown craft stands on. */
  readonly universe: UniverseCommands;
  /** Census, pads, ships, rules, link and the rest of `ClientStores`, from the in-process directory. */
  readonly stores: ClientStores;
  /** The in-process planning service over src/sim/orbit and src/sim/nav. */
  readonly planning: PlanningService;
  private readonly held_: LocalStores;
  private subscriptions: Subscriptions = {};
  private readonly feedLines: FeedEvent[] = [];
  private feedCount = 0;
  /**
   * The pad each craft of the session was put on (the scenario's, and every spawned one) and whether the session has
   * flown to it, FOR AS LONG AS THE CRAFT HAS NOT CLEARED THAT PAD (`notePads`): a craft stands on its pad while it has
   * not cleared it, and never again after.
   *
   * WHAT "FLOWN" IS, SAID ONCE (`flew`): the session has flown to a craft from the first control the craft took while
   * the pilot sat in it - a lever off rest that reached the seat (throttle above zero, or any attitude or translation
   * axis off zero: `PilotSeat.setControls` -> `liveInput`; levers given while the session holds no seat, or while its
   * seat waits for its craft, are dropped and are not flying), or a stage the island fired (`commands.stage`
   * answered ok; a refused stage changed nothing of the craft and is not flying). Nothing else is: the SAS, the
   * lights, a rate of the clock, a camera, a frame at rest. The scenario's own craft is flown from the start.
   * A craft never flown that still stands on its pad is a SEAT ON A PAD, not a ship: the pads store says 'reserved',
   * it is in no ship list, and it goes back to the hangar (`rollBack`) when the pilot leaves it or when the next
   * launch is seated, whichever comes first.
   *
   * "FLOWN" MATTERS ONCE A CRAFT HAS LEFT ITS PAD (the lead's decisions of 2026-12-08: one
   * rule in every universe). A CRAFT THAT HAS NOT CLEARED ITS PAD WHEN ITS PILOT LEAVES IT GOES BACK TO THE HANGAR AND
   * THE PAD IS RELEASED, FLOWN OR NOT (`standsOnItsPad`): never touched, throttled up and shut down again, staged and
   * still in its clamps, 50 m up, or hopped and down on its pad again. LEAVING IS LEAVING HOWEVER IT IS DONE:
   * `detach`, the seat taken in another vessel (`attach`, `cycleActiveVessel`: `takeVessel`), and a launch from the
   * seat (`spawn`, at its commit point).
   * THE LINE IS THE PAD'S CLEARANCE, AS THE SHARED DIRECTORY STATES IT (src/universe/pads.ts `clearOfPad`): the craft
   * is above the rules' `pads.clearAltitude` over its pad's point and more than `pads.clearDistance` from it (or about
   * another body). The session measures it at its control ticks (`notePads`); from then on the craft is a ship of
   * hers, kept by the rules wherever it comes to rest - its old pad included: it never stands on a pad again. (The
   * lift-off its ship row states, `liftoffs`, is another moment: the clamps' release, where its mission time counts
   * from.)
   *
   * THERE IS NO LAUNCH QUEUE IN A LocalSession (`ClientStores.launchQueue` is always null): the only craft that can
   * stand on a pad is the one the pilot sits in - every way of leaving a craft that has not cleared its pad rolls it
   * back - and a launch from that seat rolls it back at its commit point, so no launch ever finds its pad taken.
   * (Until request session-switch-14 a flown craft stayed on its pad when it was left, and a launch to that pad waited
   * for the end of its stay, `pads.maxStay`: the queue of a shared universe, whose cases are tests/universe's.)
   */
  private readonly onPad = new Map<string, { site: string; pad: string; flown: boolean }>();
  /**
   * A LAUNCH CAN BE ANSWERED IN SLICES (with the pad's ground in memory the whole
   * spawn ran in the caller's task, half a second in a browser, of which the collision surface under the pad
   * was the greater part). THE BUDGET OF A SLICE IS COUNTED IN WORK, NEVER IN TIME (the session reads no clock
   * and sets no timer): `launchSliceVertices` vertices of that surface (the terrain's own
   * count budget, `prewarmCollision`), or one vehicle's analysis, or one question of the terrain authority that
   * it answers in one piece (its bound by place; the list of the disc's tiles). ONE SLICE IS DONE PER CALL OF `advance`: the
   * frame loop that calls it gives the launch its turns, so the same sequence of calls gives the same sequence
   * of slices and the same tick of the seat on every machine. Infinity (the default): no slices, the whole
   * launch in the request's own turn, as it always was; a caller that awaits a launch without advancing (a
   * test, the headless runner) wants that. The surface is a memo: what is warmed, in whatever order, is the
   * same surface, so the craft placed at a tick is the same to the bit either way.
   * `analyses`: the analysis of a vehicle about a launch body, made once and kept (a function of the library
   * and of the rules). `sliceTurn`: what the next `advance` lets go on. `launchSlices`: a diagnostic, how many
   * slices the last launch took.
   */
  private readonly launchSliceVertices: number;
  private readonly analyses = new Map<string, VehicleFacts>();
  private readonly vehicleFacts: NonNullable<LocalSessionOptions['vehicleFacts']> | null;
  private sliceTurn: (() => void) | null = null;
  launchSlices = 0;
  /** Wall time the pilot last took the seat of a vessel, by vessel id. */
  private readonly lastFlown = new Map<string, number>();
  /**
   * The tick each craft of the session left the pad it was put on, by craft id (`ShipRecord.liftoffTick`: where
   * the mission time of a craft counts from; a craft that never stood on a pad has none). Practice runs no pad
   * duties, so the directory clears no pad and its rows state no such tick: the session states its own, the
   * tick the clamps were released at, or the first control tick at which a craft without clamps is no longer
   * held on its pad. Looked at while a craft stands on its pad (`onPad`).
   */
  private readonly liftoffs = new Map<string, number>();
  /** The vessels a hard dock merged into another, by id, until an undock makes a vessel of that id again (`noticeLoss`: such a vessel is not destroyed). */
  private readonly absorbed = new Set<string>();
  /**
   * A launch request is being answered (`spawn`: a session has at most one in flight). It is PENDING while the
   * ground under its pad is on its way from the tiles: `launching` is what `cancelSpawn` resolves it with
   * meanwhile; `spawnSeq` numbers the requests, and one that finds another number after its wait was
   * withdrawn (by the player, or by the session's end) and places nothing; `spawningId` is the craft whose
   * disc it asked for.
   */
  private spawning = false;
  private spawnSeq = 0;
  private spawningId: string | null = null;
  private launching: ((result: SeatResult) => void) | null = null;
  private disposed = false;
  /** A rate-0 hold of the pilot's clock (`PlayerCommands.hold`), the tick a `warpTo` stops at, and the offer a refused jump left. */
  private holding = false;
  private warpStop: number | null = null;
  private jumpOffer: TimeOffer | null = null;

  /** The in-process universe: the directory, its host of islands, and the time and the store it was given. */
  readonly directory: Universe;
  readonly universeHost: UniverseHost;
  readonly time: ManualTime;
  readonly storage: MemoryStorage;

  private readonly pacer: FramePacer;
  private readonly ids: CraftIdSource;
  private readonly startPad: string;
  /** The id of the scenario's craft; null for a scenario that enters none (a start of kind 'none'). */
  private readonly startCraftId: string | null;
  private readonly startTick: number;
  private placed: { vessel: Vessel; bodyId: string } | null = null;
  /** The pilot's island as the seat and the view hold it (journaled), and the hosted island behind it; the last one when the pilot has none. */
  private pilotIsland: Island | null = null;
  private hosted: HostedIsland | null = null;
  /** The islands of the session that stand, by id, and what the dissolved ones had counted: the path counters of `stats` are of all of them. */
  private readonly counted = new Map<string, HostedIsland>();
  private readonly retired: IslandCounters = { ...NO_COUNTERS };
  /** The tick of the session's clock (the pilot's island's while there is one). */
  private clockTick: number;
  private started = false;
  private wasHeld = false;
  private wasGrounded = false;
  /** The session has no seat: the pilot left its craft (`detach`), follows a piece nobody can be seated in, or has taken no craft yet (a universe that began with nobody in it). */
  private noSeat = false;
  /**
   * The pilot LEFT its seat (`universe.detach`) and has taken no other: it is between ships. The snapshot then
   * names no active vessel (`activeVesselId` null, sim.ts) and states the neutral singleton blocks, while the
   * frame still follows the craft that was left (`active`), and its wreck when that craft is lost: nobody seats
   * her in a survivor (`handOver`). It ends with the next vessel the session takes (`attach`, `spawn`).
   */
  private left = false;
  /**
   * THE SEAT WAITS FOR ITS CRAFT (review 1 of session-switch, finding 1): the directory has seated the pilot,
   * and the craft is not in the island that was opened for the seat. It is still an object outside the
   * islands, because the far set gives a vessel up only once the ground of its body is in memory (an away
   * body that is on its way from the tiles, or that the terrain authority refused). While that lasts the
   * clock is HELD and says why (`heldFor`), the pilot's levers are dropped (there is no seat in an island to
   * latch them) and the commands of the seat are refused by the island; when the craft is in its island, the
   * pilot has it (`craftAwaited`). `carried`: the levers of the seat the pilot came from, given to the craft
   * when it arrives, as `takeVessel` gives them at once to a craft that is there.
   */
  private seatWaits = false;
  private carried: ControlInputs | null = null;
  /** Why the directory refused the last seat the session asked for (`takeVessel`); null when it gave it. */
  private seatRefusal: string | null = null;
  /** The terrain authority's refusal the clock was last said to be held for, with the policy's slot it answered (`heldRefusal`). */
  private refusedAt: { slot: string; refusal: TerrainRefusal } | null = null;

  /** Every vessel of the session in the order it came into being (the order of the snapshot and of the state hash). */
  roster: Vessel[] = [];
  /** What stands in the world and is no vessel. */
  private readonly things: Standing;
  /**
   * The pilot's vessel: the craft she sits in, the craft she left, the piece that is followed, the vessel that was
   * lost. NULL: THE SESSION HAS NO VESSEL AND NEVER HAD ONE (a scenario whose start is of kind 'none', until the
   * first craft is taken by `universe.spawn` or `universe.attach`): nobody is seated, nothing is in view
   * (`view.empty`), the clock runs.
   */
  active: Vessel | null = null;
  /** Vessels that are gone since the last control tick (they leave the roster there). */
  readonly gone = new Set<Vessel>();

  revision = 0;
  stepCount = 0;
  private lastAdvanceOnRails = false;
  railsWarpActive = false;
  private railsAdvances = 0;
  stateSerial = 0;
  warpStamp = -1;
  mustStamp = -1;
  private mustCached = false;
  cheatCounter = 0;
  incompleteQueries = 0;
  terrainWarpClamps = 0;

  constructor(defs: DefLibrary, scenarioId: string, opts: LocalSessionOptions) {
    const { scenario, startPad } = scenarioOf(defs, scenarioId);
    this.startPad = startPad;
    this.defs = defs;
    this.scenario = scenario;
    this.terrain = opts.terrain;
    this.vehicleFacts = opts.vehicleFacts ?? null;
    const slice = opts.launchSliceVertices;
    this.launchSliceVertices = slice !== undefined && Number.isFinite(slice) && slice >= 1 ? Math.floor(slice) : Infinity;
    this.rules = defs.rules?.['local'] ?? DEFAULT_UNIVERSE_RULES;
    this.system = createBodySystem(defs);
    this.ids = opts.ids ?? seededCraftIds();
    // (A scenario that enters no craft issues no id: the first craft spawned into it has the id the scenario's own would have had.)
    const empty = scenario.start.kind === 'none';
    this.startCraftId = empty ? null : this.ids.next(scenario.vehicle);
    this.startTick = tickOfInstant(scenario.startUt, `scenarios/${scenarioId}.json: startUt`);
    this.clockTick = this.startTick;
    // The local universe: its epoch is the scenario's start, its time the session's to move.
    this.time = new ManualTime(0, 0);
    this.storage = new MemoryStorage(8);
    this.directory = new Universe({ defs, system: this.system, rules: this.rules, time: this.time, storage: this.storage, epochTick: this.startTick, craftIds: this.ids });
    // (`checkpoints: null`: a practice universe is never restored: its store keeps the newest batches and no state.)
    this.universeHost = new UniverseHost({ universe: this.directory, terrain: opts.terrain, padDuties: false, ownerOf: () => PILOT_ACCOUNT, checkpoints: null });
    this.universeHost.retainJournal = false;
    this.frames = this.universeHost.frames;
    this.policy = this.universeHost.policy;
    // The objectives of the scenario are those of the scenario's craft; a scenario that enters none has nobody to attach them to.
    if (this.startCraftId !== null) this.mission = this.objectivesFor(scenario, this.startCraftId);
    this.siteTargets = this.mission ? this.mission.surfaceTargets : buildSurfaceTargets(defs, scenario);
    this.debris = new DebrisLog(this, startPad);
    this.things = new Standing({ defs, terrain: opts.terrain, slot: (entry, k) => this.directory.roster.slot(entry, k) });
    this.plan = new Planning(this.frames);
    this.plan.targetBodyId = scenario.target && defs.bodies[scenario.target] ? scenario.target : null;
    this.plan.onPatches = () => this.relimit();
    this.ladder = new WarpLadder(this.system);
    this.view = new Presenter(this, opts.renderRoot ?? 'soiBody');
    this.seat = new PilotSeat(this, PILOT_ACCOUNT);
    this.pacer = new FramePacer(this);
    this.universeHost.protect = (v) => this.plan.targetCraft?.vesselId === v.id;
    this.universeHost.clockDriver = (clockId, tick) => this.driveClock(clockId, tick);
    this.universeHost.listener = {
      events: (source, events) => this.heard(source.islandId, source.bodyId, events),
      // What a ship of the pilot's sheds in ANOTHER island of the session is a vessel of the session too.
      born: (islandId, vesselId) => this.bornElsewhere(islandId, vesselId),
      gone: (fate) => this.lost(fate),
      // Every island of the session is counted from the tick it is made, and what a dissolved one had counted stays (`stats`).
      islandOpened: () => this.count(),
      islandClosed: (islandId) => this.retire(islandId),
      // Whatever else the directory decided (a row changed, a seat, a removal): the stores that state it are out of date.
      effect: () => this.storesChanged(),
    };
    this.held_ = this.makeStores();
    this.stores = this.held_;
    this.universe = this.guarded(this.makeUniverse());
    this.planning = createPlanningService({
      defs,
      system: this.system,
      rules: this.rules,
      ut: () => this.ut,
      vessel: (vesselId) => {
        const v = this.roster.find((x) => x.id === vesselId);
        const e = v ? this.view.entry(v) : null;
        if (!v || !e) return null;
        const com = comOf(e);
        return { bodyId: e.bodyId, r: com.r, v: com.v, revision: e.revision, nodes: v === this.active ? this.plan.nodes : [] };
      },
      targetRevision: (target) => (target.kind === 'body' ? (defs.bodies[target.id] ? 0 : null) : (this.directory.vessels.get(target.kind === 'vessel' ? target.id : target.vesselId)?.revision ?? null)),
      inFrame: (patches) => this.view.root.patchesInFrame(patches),
    });
    const seatCommands = makeCommands(this);
    this.commands = this.guarded({
      ...seatCommands,
      // (A stage the island fired is flying the craft: a spawned craft is no longer an unflown seat on its pad. A
      // refused stage changed nothing of it: `onPad`.)
      stage: () => {
        const seated = this.active;
        const r = seatCommands.stage();
        if (r.ok && this.onPad.size > 0) this.flew(seated);
        return r;
      },
      cycleActiveVessel: (direction) => this.cycle(direction),
      ...this.timeCommands(),
    }, 'ready');
    this.debug = this.guarded(this.makeDebug(), 'moving');
    if (this.startCraftId === null) {
      // NOBODY IS IN THE UNIVERSE: no craft is placed, nobody is seated, and nothing is in view until a craft is taken.
      this.noSeat = true;
    } else {
      // The scenario vessel on the surface the terrain authority has before its tiles are in: what the start's
      // terrain is asked for. A pad or landed start is placed again on the final surface (`initialise`).
      const placed = placeStart(this.defs, this.frames, scenario, startPad, { craftId: this.startCraftId, ids: this.ids }, this.startTick, false);
      this.placed = placed;
      this.active = placed.vessel;
    }
    this.ready = this.initialise();
    // A caller that never awaits `ready` still gets its errors through the next step.
    this.ready.catch(() => undefined);
  }

  // -------------------------------------------------------------------------------- the session's end

  /**
   * END THE SESSION FOR GOOD (`FlightSession.dispose`). Everything the session holds of the terrain authority
   * is given back: the ground under its start and under a launch that was being answered, the discs under its
   * vessels and at their predicted impact points, and, through the host (`UniverseHost.dispose`), the body and
   * the discs of every island and of the objects outside them. A launch request in flight resolves as
   * withdrawn; a `ready` that has not resolved rejects with the sentence below. A `LocalSession` has no worker and
   * no storage handle (its store is memory), and no timer: a launch in slices takes its turns from the caller's
   * `advance`, and ends as withdrawn here. Idempotent. After it `snapshot`, `peek`, `step`,
   * `advance`, `advanceRails`, `setControls`, `stateHash`, `nextEventUt` and every command (`commands`,
   * `universe`, `debug`) throw "the session was disposed"; `held` is false, nothing is pending or refused; the
   * stores and the diagnostics (`stats`, `debrisLog`) can still be read. Whoever replaces a session calls it
   * first: a session that was not disposed keeps its terrain, and the next one's `ready` may be refused for it.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.withdraw('The session ended before the launch was answered');
    this.things.dispose();
    this.releaseTerrain();
    this.universeHost.listener = {};
    this.universeHost.dispose();
  }

  /**
   * The objectives of `scenario` attached to the craft `craftId` (its own observer of src/universe, with its own
   * record: every craft that has objectives starts with none reached), kept by craft id.
   */
  private objectivesFor(scenario: ScenarioDef, craftId: string): ObjectivesObserver {
    // (The vessel that held the craft when last asked: the first row looked at the next time.)
    let held: string | null = null;
    const observer = new ObjectivesObserver(this.defs, scenario, craftId, {
      frames: this.frames,
      terrain: this.terrain,
      ut: () => this.ut,
      vesselOf: (id) => (held = vesselOfCraft(this.directory.vessels, id, held)),
      islandOf: (vesselId) => this.universeHost.islandOfMember(vesselId)?.island ?? null,
      patches: () => {
        this.ensurePatches();
        return this.plan.patches.current;
      },
      facts: () => ({ incompleteQueries: this.incompleteQueries, terrainWarpClamps: this.terrainWarpClamps, vesselCount: this.roster.length }),
      resting: (bodyId, exceptVesselId) => this.restingOn(bodyId, exceptVesselId),
      emit: (event) => this.view.push(event),
    });
    this.objectives.set(craftId, observer);
    return observer;
  }

  /** The pilot's vessel, where the session has one (asked behind a check that it has: `view.empty` is false). */
  private get craft(): Vessel {
    if (this.active === null) throw new Error('LocalSession: the session has no vessel');
    return this.active;
  }

  /** The session's own slots at the terrain authority are let go (what its islands and its far set hold is the host's to give back). */
  private releaseTerrain(): void {
    const ids = new Set<string>();
    if (this.placed !== null) ids.add(this.placed.vessel.id);
    for (const v of this.roster) ids.add(v.id);
    if (this.spawningId !== null) ids.add(this.spawningId);
    for (const id of ids) {
      this.policy.drop(`vessel:${id}`);
      this.policy.drop(`impact:${id}`);
    }
    this.policy.drop('pad');
  }

  /** True once `dispose` was called. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  private live(): void {
    if (this.disposed) throw new Error(DISPOSED);
  }

  /**
   * The members of a command object as the session hands them out. `needs` 'live': each throws the contract's
   * sentence once the session was disposed; 'ready': and, before `ready`, the sentence of a session that is
   * not started (`commands`: a node added before the start would be a node of a craft that is not there);
   * 'moving': and is refused while the clock is held (`debug`: a mutator that moved a held clock would move it
   * past ground that is not in memory).
   */
  private guarded<T extends object>(commands: T, needs: 'live' | 'ready' | 'moving' = 'live'): T {
    const out: Record<string, unknown> = {};
    for (const [name, f] of Object.entries(commands)) {
      out[name] =
        typeof f !== 'function'
          ? f
          : (...args: unknown[]): unknown => {
              this.live();
              if (needs !== 'live' && !this.started) throw new Error(NOT_READY);
              if (needs === 'moving') {
                const heldFor = this.heldFor();
                if (heldFor !== null) throw new Error(`debug.${name}: the clock is held (${heldFor})`);
              }
              return (f as (...a: unknown[]) => unknown)(...args);
            };
    }
    return out as T;
  }

  // ---------------------------------------------------------------------------------------- the clock

  get tick(): number {
    return this.clockTick;
  }

  get ut(): number {
    return utOfTick(this.clockTick);
  }

  /**
   * The pilot's island as the view, the seat, the commands and the objectives READ it: the island itself (the
   * last one when the pilot has none). What changes it goes through `inputs` (the host's journaled form, a
   * proxy: a read through it costs ten times a read of the island, and the view reads it at every step).
   */
  get island(): Island {
    if (!this.hosted) throw new Error(NOT_READY);
    return this.hosted.island;
  }

  /** The pilot's island as the host journals it (`UniverseHost.journaled`): the seat's inputs and `settle` are journal rows. */
  get inputs(): Island {
    if (!this.pilotIsland) throw new Error(NOT_READY);
    return this.pilotIsland;
  }

  /** `PresentedHost.hasIsland`: false until the pilot has had an island (a universe that began with nobody in it, before its first seat is in one). */
  get hasIsland(): boolean {
    return this.hosted !== null;
  }

  /** The objects of the session's clock outside its islands. */
  get far(): FarSet {
    return this.universeHost.far(this.directory.live.id);
  }

  touch(): void {
    this.stateSerial++;
  }

  /**
   * `PresentedHost.seated`: false while the pilot sits in no vessel (lead decision after review 2, finding 7:
   * WATCHED IS NOT SEATED). She left her seat and has taken no other, or the session follows a piece nobody can
   * be seated in after the loss of her craft: the snapshot names no active vessel either way, and names the
   * vessel the frame follows as `followedVesselId`.
   */
  get seated(): boolean {
    return !this.noSeat;
  }

  /**
   * Every other island the session sees beside the pilot's (`PresentedHost.islands`): the islands of its clock
   * (a ship of the pilot's that flies unattended in an island of its own). The snapshot lists their members.
   */
  get islands(): readonly Island[] {
    const all = this.universeHost.islands;
    if (all.size === 0 || (all.size === 1 && this.hostedIsland() !== null)) return NO_ISLANDS;
    const out: Island[] = [];
    for (const h of islandsOfClock(this.universeHost, this.directory.live.id)) if (h !== this.hosted) out.push(h.island);
    return out;
  }

  /** The cached command-authority flag of a vessel, as its island (the pilot's or another of the session) or the far set keeps it. */
  controllable(v: Vessel): boolean {
    const h = this.hostedIsland();
    const mine = h ? h.island.member(v.id) : null;
    if (mine) return mine.controllable;
    return this.universeHost.islandOfMember(v.id)?.island.member(v.id)?.controllable ?? this.far.find(v.id)?.controllable ?? false;
  }

  /** The place of a vessel in the order the session's vessels came into being. */
  orderOf(v: Vessel): number {
    return this.universeHost.orderOf(v.id);
  }

  /** The session's clock is the live clock: up-time is moved to where it reads the tick an island has reached. */
  private driveClock(clockId: string, tick: number): void {
    const live = this.directory.live;
    if (clockId !== live.id) return;
    const at = clockUpMsAt(live, tick);
    const now = this.time.upMs();
    if (at !== null && at > now) this.time.advance(at - now);
  }

  /** The island that holds the pilot's vessel now, as the host has it; null when the pilot has none. */
  private hostedIsland(): HostedIsland | null {
    const h = this.hosted;
    return h && this.universeHost.islands.get(h.id) === h ? h : null;
  }

  /** Follow the pilot's vessel to the island that holds it (a seat taken, an island re-formed about another vessel). */
  private follow(): void {
    if (this.active === null) return;
    const id = this.directory.vessels.get(this.active.id)?.islandId ?? null;
    const h = id !== null ? this.universeHost.islands.get(id) ?? null : null;
    if (!h || h === this.hosted) return;
    this.hosted = h;
    this.pilotIsland = this.universeHost.journaled(h.id);
    this.clockTick = h.island.tick;
  }

  // ------------------------------------------------------------------------------------- start state

  /** A session that was disposed while its start was loading never starts: what the start asked of the terrain since is let go, and `ready` rejects. */
  private endedWhileStarting(): void {
    if (!this.disposed) return;
    this.releaseTerrain();
    throw new Error(DISPOSED);
  }

  /**
   * THE START OF A UNIVERSE WITH NOBODY IN IT (a scenario whose start is of kind 'none'): the pilot is connected
   * and sits in no craft, nothing is placed and no ground is asked for (there is no craft for it to be under),
   * the frame is at the body of the scenario's site, and the clock runs from the scenario's instant. `ready`
   * resolves as for any session (after a turn of the event loop: a caller that disposed the session meanwhile
   * gets the rejection it gets from any start).
   */
  private async initialiseEmpty(): Promise<void> {
    await Promise.resolve();
    this.endedWhileStarting();
    this.directory.connect(PILOT_ACCOUNT, PILOT_ACCOUNT);
    this.universeHost.settle();
    const site = this.defs.sites[this.scenario.site]!;
    this.view.reset(site.bodyId);
    // WHAT THE FIRST CRAFT'S FIRST READ-OUT WILL ASK OF THE TERRAIN AUTHORITY IS ASKED NOW, where no frame waits for
    // it (round 4): the bound of the stable surface by place at the scenario's pad, whose field the authority builds
    // at the first question (12 to 17 ms in one piece: it was most of the first frame with the pilot seated). A
    // question of a body that is in memory, no request: nothing is held for it. (A launch from another body asks
    // it in a slice of its own.)
    if (this.frames.base(site.bodyId).hasTerrain && this.terrain.bodyLoaded(site.bodyId)) {
      const where = padLocationOf(site, this.startPad);
      this.frames.memberSurface(site.bodyId, dirFromLatLon(where.latDeg * DEG, where.lonDeg * DEG));
    }
    this.warpStamp = -1;
    this.mustStamp = -1;
    this.far.stampAges(this.tick);
    this.view.clearEvents();
    this.started = true;
    this.touch();
  }

  private async initialise(): Promise<void> {
    const sc = this.scenario;
    const kind = sc.start.kind;
    const tick = this.startTick;
    if (kind === 'none' || this.placed === null || this.startCraftId === null) return this.initialiseEmpty();
    await awaitStartTerrain(this.defs, this.frames, this.policy, this.rules, sc, this.startPad, this.placed.bodyId, this.placed.vessel, utOfTick(tick));
    this.endedWhileStarting();
    if (kind === 'pad' || kind === 'landed') {
      // Placed on the final surface (pad elevation 'terrain' resolved; the landed vessel set down).
      const placed = placeStart(this.defs, this.frames, sc, this.startPad, { craftId: this.startCraftId, ids: this.ids }, tick, true);
      settleLanded(this.frames, sc, placed, tick);
      this.placed = placed;
    }
    const { vessel, bodyId } = this.placed;
    // The craft enters the universe by value and the session takes its seat (U8b: on the live clock).
    const u = this.directory;
    this.universeHost.enter(vessel, bodyId, tick, u.live.id, { seated: true });
    u.connect(PILOT_ACCOUNT, PILOT_ACCOUNT);
    const seat = u.attach(PILOT_ACCOUNT, vessel.id);
    if (!seat.ok) throw new Error(`LocalSession: the scenario's craft could not be seated: ${seat.reason}`);
    this.universeHost.settle();
    u.flownTo(PILOT_ACCOUNT);
    this.roster = [vessel];
    this.active = vessel;
    // (The scenario's craft is flown from the start: on a pad start it stands on the scenario's pad.)
    if (kind === 'pad') {
      this.onPad.set(vessel.id, { site: sc.site, pad: this.startPad, flown: true });
    }
    this.lastFlown.set(vessel.id, this.time.wallMs());
    this.follow();
    const body = this.frames.info(bodyId);
    this.view.reset(bodyId);
    this.plan.resetNavball(v3.len(this.island.stateOf(vessel.id)!.r) - body.radius, body.def.navballSwitchAltitude);
    this.seat.sendReference();
    if (kind !== 'pad' && this.mission !== null) this.mission.liftoffUt = sc.startUt;
    if (kind === 'pad' || kind === 'landed') warmStartSurface(this.frames, this.island.bodyId, vessel, this.ut);
    // The island has the ground of its body before it is read: the body of an away world the craft starts within reach of is asked for and awaited.
    if (this.held) {
      await settleRequests(this.policy, `scenarios/${this.scenario.id}.json`);
      this.endedWhileStarting();
      void this.held;
    }
    for (const v of this.roster) this.inputs.settle(v.id);
    this.plan.patchesDirty = true;
    this.plan.stageInfoDirty = true;
    this.warpStamp = -1;
    this.mustStamp = -1;
    this.far.stampAges(this.tick);
    this.view.clearEvents();
    this.started = true;
    this.touch();
  }

  // -------------------------------------------------------------------------------------- the pilot

  callsignOf(accountId: string): string | null {
    return this.directory.callsignOf(accountId);
  }

  setControls(inputs: ControlInputs): void {
    if (this.disposed) throw new Error(DISPOSED);
    // (A session without a seat has nothing to steer: it left its craft, or follows a piece nobody can be seated in.
    // Nor has one whose craft has not entered its island yet: the levers given meanwhile are dropped, `seatWaits`.)
    if (this.noSeat || this.seatWaits || this.sayHands()) return;
    this.seat.setControls({ ...inputs, throttle: this.plan.leverAt(inputs.throttle, this.ut) });
  }

  /** What was last said with `setHands`. */
  private hands: Controls | null = null;

  setHands(hands: Controls | null): void {
    if (this.disposed) throw new Error(DISPOSED);
    this.hands = hands && { profile: hands.profile, values: [...hands.values] };
    this.sayHands();
  }

  /** The hands to the station there is. False: they are of none, or of another. */
  private sayHands(): boolean {
    const { hands } = this;
    const at = hands === null ? null : this.station();
    if (hands === null || at === null || at.number !== hands.profile || hands.values.length !== at.profile.channels.length) return false;
    if (hands.values.every((x, i) => x === at.said[i])) return true;
    if (hands.values.some((x) => x !== 0)) this.liveInput();
    this.toStation({ kind: 'controls', controls: { profile: hands.profile, values: [...hands.values] } });
    return true;
  }

  act(action: string, arg: ActionArg = { kind: 'none' }): CommandResult {
    if (this.disposed) throw new Error(DISPOSED);
    const at = this.station();
    if (at === null) return refused('You sit nowhere');
    const index = at.profile.actions.findIndex((a) => a.id === action);
    if (index < 0) return refused('There is no such button here');
    if (this.ladder.index > MAX_PHYSICS_WARP_INDEX) return refused('Not at this time warp');
    const receipt = this.toStation({ kind: 'act', action: index, arg });
    return receipt.accepted ? OK : refused(receipt.reason ?? 'That could not be done');
  }

  /** The station the pilot sits at, and what the hands there have said. */
  private station(): { profile: ControlProfile; number: number; said: readonly number[] } | null {
    const seat = this.noSeat || this.seatWaits || !this.view.present ? null : this.island.seatOf(PILOT_ACCOUNT);
    if (seat === null || seat.station === null || seat.profile === null) return null;
    const { profile, station } = seat;
    const known = controlProfiles(this.defs).get(profile.id)!;
    return { profile, number: known.number, said: handsAt(station, known) };
  }

  private toStation(what: Pick<Extract<IslandInput, { kind: 'controls' }>, 'kind' | 'controls'> | Pick<Extract<IslandInput, { kind: 'act' }>, 'kind' | 'action' | 'arg'>): InputReceipt {
    const seat = this.island.seatOf(PILOT_ACCOUNT)!;
    const receipt = this.inputs.applyInput({ ...what, accountId: PILOT_ACCOUNT, station: seat.number, tick: this.tick, seq: 0 });
    if (receipt.report) this.absorb(receipt.report, this.ut);
    this.plan.stageInfoDirty = this.plan.patchesDirty = true;
    this.relimit();
    this.touch();
    return receipt;
  }

  /** A live control input ends rails warp and a hold, and is the session's flying to a craft it was seated in on a pad. */
  liveInput(): void {
    if (this.ladder.index > MAX_PHYSICS_WARP_INDEX) this.setWarpIndex(0, 'Control input');
    if (this.onPad.size > 0) this.flew();
    this.holding = false;
    this.warpStop = null;
  }

  /** The plan changed: the warp limits are looked at again before the next advance. */
  relimit(): void {
    this.warpStamp = -1;
  }

  /**
   * Move the pilot to another vessel: the seat ends on the one it was in (U16, an explicit leave: the vessel
   * goes passive where it coasts, and flies on unattended in its island where it cannot) and is taken on the
   * next (U8b). A vessel nobody can be seated in (debris) is followed without a seat. TAKING ANOTHER VESSEL IS
   * LEAVING THE ONE SHE SAT IN: a craft that stands on its pad goes back to the hangar
   * and its pad is free in this turn, as at `detach` (`onPad`). Not when the session hands her to a survivor
   * (`handedOver`): the craft she sat in is gone then.
   */
  takeVessel(next: Vessel, handedOver = false): void {
    const prev = this.active;
    const u = this.directory;
    // (The levers of the seat the pilot leaves; of the seat it was still waiting in, those it came there with.)
    const held = this.seatWaits ? (this.carried ?? undefined) : this.hostedIsland() ? this.island.seatOf(PILOT_ACCOUNT)?.controls : undefined;
    this.seatWaits = false;
    this.carried = null;
    const seated = this.seatedIn();
    const onItsPad = !handedOver && seated !== null && seated !== next.id ? this.standsOnItsPad(seated) : null;
    if (seated !== null) u.leave(PILOT_ACCOUNT);
    this.universeHost.settle();
    this.active = next;
    // (After `active` names the next vessel: the craft rolled back is no loss of the one in view.)
    if (onItsPad !== null) this.rollBack(onItsPad.vessel, onItsPad.site, onItsPad.pad);
    this.view.regain();
    // (U8b (iii): a vessel the directory holds is seated on the live clock from its head; the head is where its far set has it now.)
    settleOutside(this.universeHost, next.id, this.tick);
    const seat = u.attach(PILOT_ACCOUNT, next.id);
    this.universeHost.settle();
    this.noSeat = !seat.ok;
    this.left = false;
    this.seatRefusal = seat.ok ? null : seat.reason;
    if (seat.ok) this.lastFlown.set(next.id, this.time.wallMs());
    // The objectives are those of the craft the pilot flies. A craft she TAKES has its own, or none. When the session
    // hands her to a survivor after the loss of her craft (`handedOver`), the objectives she flew for go with her
    // and are that craft's from then on: what was reached and what failed stands, as it always did.
    const craftId = next.crafts[next.helm.craft]?.craftId ?? next.id;
    if (handedOver && this.mission !== null) {
      this.mission.attach(craftId);
      this.objectives.set(craftId, this.mission);
    } else this.mission = this.objectives.get(craftId) ?? null;
    this.follow();
    if (seat.ok) {
      if (this.craftOutside(this.hostedIsland())) {
        // The directory's seat is no seat in an island yet: the craft waits outside for its ground, and the session for the craft.
        this.seatWaits = true;
        this.carried = held ? { ...held, translate: { ...held.translate } } : null;
      } else if (this.hostedIsland()) {
        if (held) this.seat.input({ kind: 'controls', controls: held, sasHold: null });
        this.seat.sendReference();
      }
    }
    if (this.view.follow()) this.touch();
    this.plan.clear();
    this.warpStamp = -1;
    this.mustStamp = -1;
    // (The first craft taken in a universe that began with nobody in it has no vessel before it: the event's member is a string, and says none.)
    this.view.push({ type: 'activeVesselChanged', ut: this.ut, vesselId: next.id, previousVesselId: prev?.id ?? '' });
    this.touch();
  }

  /** Where every other vessel of the session that is held on the surface of `bodyId` stands (the objectives' "left on the surface"). */
  private *restingOn(bodyId: string, exceptVesselId: string): Iterable<Vec3> {
    for (const v of this.roster) {
      if (v.id === exceptVesselId || !landed(v)) continue;
      const e = this.view.entry(v);
      if (e && e.bodyId === bodyId) yield v.r;
    }
  }

  /**
   * The vessel the view follows is gone: a survivor takes over, a controllable one first, else the heaviest
   * piece; the pilot is seated in it when the directory seats her there (a craft of hers with a command part).
   * NOT FOR A PILOT WHO LEFT HER SEAT (lead decision after review 2, finding 7): she sits in no craft until she
   * takes one herself (`attach`, `spawn`). The craft she left is gone: its wreck stays in view, no survivor is
   * seated, and the levers her frame loop still gives go nowhere (as built before, a ship parked in orbit took
   * them: full throttle in a craft she never asked to fly).
   */
  private handOver(): void {
    if (this.left) {
      this.view.keepWreck();
      return;
    }
    let next: Vessel | null = null;
    for (const v of this.roster) {
      // (A piece that went in the same step has nothing that could be followed.)
      if (this.gone.has(v) || !this.view.entry(v)) continue;
      if (!next) next = v;
      else if (this.controllable(v) !== this.controllable(next)) next = this.controllable(v) ? v : next;
      else if (v.mp.mass > next.mp.mass) next = v;
    }
    if (next) this.takeVessel(next, true);
    else this.view.keepWreck();
  }

  // ---------------------------------------------------------------------------------------- stepping

  get needsIntegration(): boolean {
    return this.mustIntegrate();
  }

  /** The islands of the session beside the pilot's (a ship of the pilot's that flies unattended in its own). */
  private otherIslands(): HostedIsland[] {
    const out: HostedIsland[] = [];
    for (const h of this.universeHost.islands.values()) if (h !== this.hosted) out.push(h);
    return out;
  }

  /** True when any vessel of the session must be integrated: in the pilot's island, or in another of the session's. */
  mustIntegrate(): boolean {
    if (this.mustStamp !== this.stateSerial) {
      this.mustStamp = this.stateSerial;
      const h = this.hostedIsland();
      this.mustCached = (h !== null && h.island.mustIntegrate()) || this.otherIslands().some((o) => o.island.mustIntegrate());
    }
    return this.mustCached;
  }

  ensurePatches(): void {
    // (With nobody in the universe there is no vessel whose trajectory could be planned.)
    if (this.view.empty) return;
    this.plan.ensurePatches(this.view.subject());
  }

  /**
   * The clock may not move: an island of the session, or an object outside them, needs ground that is not in
   * memory yet (`Island.terrainHeld`, `FarSet.terrainHeld`: the body of an away world a vessel is within reach
   * of). A step or an advance asked of the session then does nothing; a caller that awaits `terrainPending()`
   * before each never meets it. (The question itself asks the terrain authority for what is needed.)
   */
  get held(): boolean {
    // (A session that was disposed holds nothing and waits for nothing.)
    if (this.disposed) return false;
    let held = this.far.terrainHeld();
    if (held) {
      // (What is gone holds nothing: the far set lets go of a removed object's body when it is compacted, which the
      // host does at control ticks, and a held clock has none. Asked again without it.)
      this.far.compact();
      held = this.far.terrainHeld();
    }
    for (const h of this.universeHost.islands.values()) if (h.island.terrainHeld()) held = true;
    // The pilot's seat waits for its craft (whichever road led there): the clock stands until the craft is in its island.
    let mine = this.hostedIsland();
    if (this.seatWaits || this.craftOutside(mine)) {
      if (this.awaitCraft()) held = true;
      mine = this.hostedIsland();
    }
    // The pilot's craft has the ground of its body, or has it no more: the plan is made again on the surface it now has.
    const grounded = mine !== null && this.active !== null && this.view.present && this.frames.awayGround(mine.island.bodyId) && mine.island.hasGround(this.active.id);
    if (grounded !== this.wasGrounded) this.plan.patchesDirty = true;
    if (held !== this.wasHeld || grounded !== this.wasGrounded) this.touch();
    this.wasGrounded = grounded;
    return (this.wasHeld = held);
  }

  /**
   * The pilot is seated by the directory and its craft is not a member of the pilot's island `mine` (or the
   * seat has no island at all): the craft is still outside. Never so in a flight that changes no seat near an
   * away body: a craft that enters the universe seated, and one whose ground is in memory, is in its island
   * when the seat is answered.
   */
  private craftOutside(mine: HostedIsland | null): boolean {
    if (this.noSeat || !this.started || !this.view.present || this.active === null) return false;
    return mine !== null ? !mine.island.member(this.active.id) : this.seatedIn() === this.active.id;
  }

  /**
   * The seat waits for its craft (`seatWaits`): the host is given its turn (what the directory decided is
   * carried out: a craft that can enter its island now does), and the session looks again. True while the
   * craft is still outside. When it is in, the pilot has it: the levers the pilot came with and the navball's
   * reference reach the island, the view and the plan start over on the craft as a member.
   */
  private awaitCraft(): boolean {
    if (!this.noSeat && this.view.present) {
      this.universeHost.settle();
      this.follow();
      if (this.craftOutside(this.hostedIsland())) {
        if (!this.seatWaits) {
          this.seatWaits = true;
          this.touch();
        }
        return true;
      }
    }
    const arrived = this.seatWaits && !this.noSeat && this.view.present;
    const carried = this.carried;
    this.seatWaits = false;
    this.carried = null;
    if (arrived && this.hostedIsland()) {
      if (carried) this.seat.input({ kind: 'controls', controls: carried, sasHold: null });
      this.seat.sendReference();
      if (this.view.follow()) this.touch();
      this.plan.patchesDirty = true;
      this.plan.stageInfoDirty = true;
      this.warpStamp = -1;
      this.mustStamp = -1;
      this.storesChanged();
      this.touch();
    }
    return false;
  }

  /**
   * What the clock is held for, as a sentence (`time.limitedBy` of kind 'held'; the answer to a jump asked
   * meanwhile): the terrain authority's refusal when it has refused ground the clock needs, the craft whose
   * seat waits for it, else that terrain data is loading. Null = the clock is not held.
   */
  heldFor(): string | null {
    return this.held ? this.holdSentence() : null;
  }

  /**
   * THE SENTENCE OF A HELD CLOCK, ITS ONE SOURCE (lead decision after review 2, finding 2): `time.limitedBy`
   * and `warp.limitedBy` (through the ladder, which is made of it), a jump refused meanwhile and a refused
   * debug mutator all say what this says. A read: it looks at nothing and asks the terrain for nothing; it is
   * asked while the last look found the clock held.
   */
  private holdSentence(): string {
    const refused = this.heldRefusal();
    if (refused !== null) return refusalText(refused);
    if (!this.seatWaits || this.active === null) return TERRAIN_LOADING;
    const bodyId = this.directory.vessels.get(this.active.id)?.bodyId;
    const body = bodyId !== undefined ? this.defs.bodies[bodyId] : undefined;
    return `${this.active.name} is waiting for the ground of ${body ? body.name : 'its body'}: its seat is taken, and it can be flown when the ground is in`;
  }

  /**
   * The refusal the clock is held for, AS THE SENTENCE HAS IT. `terrainRefusal()` is the protocol's answer, and
   * there a refused request that is being asked again is in flight, not refused: the policy asks a refused slot
   * again at every 120th look of its owner and whenever any slot is let go, which every seat change does. For
   * what the player is told that moment is still the refusal (nothing has come in, and the authority answers
   * the same until memory comes free), so the refusal is KEPT WHILE ITS SLOT WAITS FOR THAT ANSWER, and
   * forgotten when the slot is in, is gone, or asks for another body.
   */
  private heldRefusal(): TerrainRefusal | null {
    const now = this.terrainRefusal();
    if (now !== null) {
      if (this.refusedAt?.refusal !== now) {
        const at = this.policy.refusals().find((x) => x.refusal === now);
        this.refusedAt = at ? { slot: at.slot, refusal: now } : null;
      }
      return now;
    }
    const kept = this.refusedAt;
    if (kept === null) return null;
    if (this.policy.stateOf(kept.slot) === 'loading' && this.policy.bodyOf(kept.slot) === kept.refusal.bodyId) return kept.refusal;
    this.refusedAt = null;
    return null;
  }

  /**
   * THE LADDER SAYS THE SENTENCE OF NOW. What a held clock is held for changes with no change of the session's
   * state: the terrain authority answers a request between two looks (a refusal, after a seat change had the
   * body asked for again). The ladder was made at one instant, and nothing touches a session whose clock is
   * held (review 2, finding 2: after a seat change the strip said "it can be flown when the ground is in" for
   * good, under a refusal). So wherever the ladder is about to be read, its sentence is held against the source's:
   * when they differ the state is touched, and the ladder, the snapshot's two blocks and the peek are made again.
   * No look at the terrain is made for it (`wasHeld` is the last look's answer): a refusal is asked again no
   * more often.
   */
  private restateHold(): void {
    if (this.wasHeld && this.ladder.limitKind === 'held' && this.ladder.limitedBy !== this.holdSentence()) this.touch();
  }

  /** The terrain authority's refusal that holds the clock (over its byte budget), null = none. */
  terrainRefusal(): TerrainRefusal | null {
    if (this.disposed) return null;
    for (const h of this.universeHost.islands.values()) {
      const refused = h.island.terrainRefusal();
      if (refused !== null) return refused;
    }
    return this.far.terrainRefusal();
  }

  step(): void {
    if (this.disposed) throw new Error(DISPOSED);
    this.policy.throwIfBroken();
    // (Before `ready` there is no start state to move: the craft enters the universe when its ground is in. A frame
    // loop that never awaits passes its frames and the clock stands, as it does while the session is held.)
    if (!this.started || this.held) return;
    this.noticeLoss();
    if (!this.noSeat && this.plan.cutIn(this.view.subject(), 0.5) !== null) {
      this.plan.shutLever();
      this.seat.setControls({ ...this.island.seatOf(PILOT_ACCOUNT)!.controls, throttle: 0 });
    }
    const burnFrom = this.noSeat ? null : this.seat.beforeStep(this.tick % CONTROL_TICK_STEPS === 0);
    const ut0 = this.ut;
    const h = this.hostedIsland();
    let report: AdvanceReport | null = null;
    if (h) {
      report = this.universeHost.step(h.id);
      if (report !== null && report.held) {
        // THE HOST MADE NO STEP (`AdvanceReport.held`: the island waits for ground the session's own look did not
        // see, or for a vessel that is on its way into it): no tick passed, so none is counted and nothing of a
        // step is done; what the inputs that were due did is taken, and the clock stands as it does while `held`.
        this.absorbView(report, ut0);
        this.touch();
        return;
      }
      this.clockTick = h.island.tick;
    } else {
      // The pilot has no vessel: the clock goes on with what is left of the session.
      this.clockTick++;
      this.universeHost.tickFar(this.directory.live.id, this.clockTick, false);
    }
    this.others();
    if (report) this.absorbView(report, ut0);
    this.noticeLoss();
    if (!this.noSeat) this.seat.afterStep(burnFrom);
    if (report?.incompleteTerrain) this.incompleteQueries++;
    this.revision++;
    this.stepCount++;
    this.lastAdvanceOnRails = false;
    this.railsWarpActive = false;
    this.afterAdvance(PHYSICS_DT, this.tick % CONTROL_TICK_STEPS === 0);
    if (this.active !== null && this.view.focus().mode !== 'rails' && this.stepCount % PATCH_REFRESH_STEPS === 0) this.plan.patchesDirty = true;
    this.arrived();
    this.touch();
  }

  /** The clock has moved: an offer made at an earlier tick is void, and a `warpTo` that has reached its tick ends at 1x. */
  private arrived(): void {
    this.jumpOffer = null;
    if (this.warpStop !== null && this.tick >= this.warpStop) {
      this.warpStop = null;
      this.setWarpIndex(0, 'Arrived');
    }
  }

  /** Every other island of the session is brought to the clock's tick: stepped while it must be integrated, on rails otherwise. */
  private others(): void {
    const host = this.universeHost;
    for (const o of this.otherIslands()) {
      for (let guard = 0; host.islands.get(o.id) === o && o.island.tick < this.clockTick; guard++) {
        if (!o.island.mustIntegrate() && host.advanceTo(o.id, this.clockTick) !== null) continue;
        const report = host.step(o.id);
        // (No step was made, `AdvanceReport.held`: the island stays behind the clock until the host can move it.)
        if (report === null || report.held) break;
        // (A step of ANY island of the session on terrain that is not final counts: `terrain.incompleteQueries`.)
        if (report.incompleteTerrain) this.incompleteQueries++;
      }
    }
  }

  /**
   * TWO VESSELS OF THE SESSION DOCKED HARD (the host has made the directory's rows
   * follow before it tells the event; the session's half, written and flown by the universe's builder F13 and
   * made this package's by the lead's word). The island merged the absorbed vessel into the other and emptied
   * its object, which is no member, no far object and no departed vessel: it leaves the roster here (a craft
   * that undocks alone later is a vessel of the same id, and the roster names it once). WHEN THE ABSORBED VESSEL
   * WAS THE PILOT'S OWN she is aboard the merged one (the island moved her seat, the directory her session): it
   * is the session's active vessel from here, the view follows it, and the plan of the vessel that is no more is
   * dropped. Returns the change of the pilot's vessel when there was one (it is told after the `docked` event).
   */
  private docked(e: Extract<SimEvent, { type: 'docked' }>): { vesselId: string; previousVesselId: string } | null {
    const merged = this.universeHost.vesselOf(e.vesselId)?.vessel ?? null;
    const absorbed = this.roster.find((v) => v !== merged && v.id === e.absorbedVesselId && v.parts.length === 0) ?? null;
    if (absorbed === null) return null;
    this.roster = this.roster.filter((v) => v !== absorbed);
    this.gone.delete(absorbed);
    if (merged !== null && !this.roster.includes(merged)) this.roster.push(merged);
    this.plan.stageInfoDirty = true;
    this.touch();
    if (absorbed !== this.active || merged === null) return null;
    return this.sitIn(merged, absorbed.id);
  }

  /**
   * A VESSEL OF THE SESSION UNDOCKED INTO TWO. The island seats the pilot at the helm in the piece that holds the
   * part she flies from (`Island.seatOf`: a pilot stays with her craft); when that
   * piece is not the vessel object the session has as hers (the assembly's object goes with its first part: a
   * station her ferry was docked to), the session's active vessel is the piece she is in. Returns the change.
   */
  private undocked(islandId: string, e: Extract<SimEvent, { type: 'undocked' }>): { vesselId: string; previousVesselId: string } | null {
    // (The vessel she was in is the one that undocked, by the id the snapshots knew it by: the object she left has the id of its own piece now.)
    return this.seatMoved(islandId, e.vesselId);
  }

  /** The island seats the pilot in another vessel than the session has as hers: that one is hers from here. Returns the change; null when there was none. */
  private seatMoved(islandId: string, previousVesselId: string): { vesselId: string; previousVesselId: string } | null {
    const was = this.active;
    const island = this.universeHost.islands.get(islandId)?.island ?? null;
    if (was === null || island === null || this.noSeat || this.left) return null;
    const seat = island.seatOf(PILOT_ACCOUNT);
    if (!seat || seat.vesselId === was.id) return null;
    const hers = this.universeHost.vesselOf(seat.vesselId)?.vessel ?? null;
    if (hers === null || hers === was) return null;
    if (!this.roster.includes(hers)) this.roster.push(hers);
    return this.sitIn(hers, previousVesselId);
  }

  /**
   * A joint of the pilot's ship broke with her command part on the far side of it: she is in the piece. What is left of the
   * ship is wreckage and leaves her island, and a session that still took it for hers would wait for it for ever. The piece
   * is a craft of its own, and what she flew for goes with her.
   */
  private wentWithPiece(): void {
    const h = this.hostedIsland();
    const taken = h !== null && this.active !== null ? this.seatMoved(h.id, this.active.id) : null;
    if (taken === null || this.active === null) return;
    if (this.mission !== null) {
      const craftId = this.active.crafts[this.active.helm.craft]?.craftId ?? this.active.id;
      this.mission.attach(craftId);
      this.objectives.set(craftId, this.mission);
    }
    this.plan.stageInfoDirty = true;
    this.view.push({ type: 'activeVesselChanged', ut: this.ut, vesselId: taken.vesselId, previousVesselId: taken.previousVesselId });
  }

  /** The pilot's vessel is another object now, and she is aboard it already (a dock, an undock): the session's active vessel, the view, the plan, the clock's limits. */
  private sitIn(vessel: Vessel, previousVesselId: string): { vesselId: string; previousVesselId: string } {
    this.active = vessel;
    this.follow();
    if (this.view.follow()) this.touch();
    this.plan.clear();
    this.warpStamp = -1;
    this.mustStamp = -1;
    this.touch();
    return { vesselId: vessel.id, previousVesselId };
  }

  /** Events of an island's advance or of the objects outside the islands, as the session keeps them: the view's queue, the plan, the objectives. */
  private heard(islandId: string | null, bodyId: string, events: readonly SimEvent[]): void {
    // (A craft that stands on its pad has its clamps released: the tick it lifted off at, for its ship record.)
    if (this.onPad.size > 0) for (const e of events) if (e.type === 'clampsReleased') this.liftedOff(e.vesselId, nearestTick(e.ut));
    if (islandId === null) {
      for (const e of events) this.view.push(e);
      return;
    }
    // (A hard dock and an undock: the roster and the pilot's vessel follow before the view is told anything of this
    // advance; that the pilot's vessel is another now is said after the event that made it so.)
    let taken: { vesselId: string; previousVesselId: string } | null = null;
    for (const e of events) {
      if (e.type === 'docked') {
        this.absorbed.add(e.absorbedVesselId);
        taken = this.docked(e) ?? taken;
      } else if (e.type === 'undocked') {
        for (const id of e.newVesselIds) this.absorbed.delete(id);
        taken = this.undocked(islandId, e) ?? taken;
      }
    }
    const mine = this.hosted !== null && islandId === this.hosted.id;
    // (The positions of an island's events are in that island's frame: the view is told whose they are.)
    this.view.pushAll(events, bodyId, mine ? undefined : this.universeHost.islands.get(islandId)?.island);
    if (taken !== null) this.view.push({ type: 'activeVesselChanged', ut: this.ut, vesselId: taken.vesselId, previousVesselId: taken.previousVesselId });
    if (mine) for (const ev of events) this.plan.noteEvent(ev);
    // The objectives are those of the pilot's craft: the observer keeps the events of that craft's vessel and no other's.
    if (this.mission !== null) this.mission.heard(events);
  }

  /** A vessel the session put on a pad left it at `tick`: every craft of it that has no lift-off yet has this one (`liftoffs`). */
  private liftedOff(vesselId: string, tick: number): void {
    if (!this.onPad.has(vesselId)) return;
    const v = this.roster.find((x) => x.id === vesselId);
    if (!v) return;
    let said = false;
    for (const c of v.crafts) {
      if (this.liftoffs.has(c.craftId)) continue;
      this.liftoffs.set(c.craftId, tick);
      said = true;
    }
    if (said) this.held_.ships.invalidate();
  }

  /**
   * Control-tick cadence while a craft stands on its pad (`onPad`): one that is no longer held there has lifted off (a
   * craft without clamps says so by no event: `liftoffs`), and ONE THAT HAS CLEARED ITS PAD STANDS ON IT NO MORE, then
   * or ever after (the lead's item 3 of 2026-12-08: a lander at rest on the Moon stood on its
   * launch pad again, and a launch to that pad rolled it back). The pads store is told.
   */
  private notePads(): void {
    for (const [id, at] of [...this.onPad]) {
      const v = this.roster.find((x) => x.id === id);
      if (!v || this.gone.has(v)) continue;
      if (v.hold === null && !v.crafts.every((c) => this.liftoffs.has(c.craftId))) this.liftedOff(id, this.tick);
      if (this.clearOfItsPad(v, at)) {
        this.onPad.delete(id);
        this.held_.pads.invalidate();
      }
    }
  }

  /**
   * THE PAD'S CLEARANCE, THE SHARED DIRECTORY'S MEASURE (src/universe/host.ts `range`, pads.ts `clearOfPad`): the
   * craft's height over its pad's point and its distance from it, the point turned with its body to the instant the
   * craft is shown at, against the rules' `pads.clearAltitude` and `pads.clearDistance`; about another body it has
   * left the pad by any measure. (The directory also waits until the launcher no longer threatens the pad -
   * `threatensPad`, by its instantaneous impact point - before it frees the pad for the next in its queue; a
   * LocalSession has no queue, and asks no impact point of the terrain here.) A craft not in view is not measured.
   */
  private clearOfItsPad(v: Vessel, at: { site: string; pad: string }): boolean {
    const e = this.view.entry(v);
    if (e === null) return false;
    const point = this.directory.padPoints().get(`${at.site}/${at.pad}`);
    if (!point || point.bodyId !== e.bodyId) return true;
    const radius = this.frames.info(e.bodyId).radius + point.altitude;
    const padAt = v3.scale(quat.rotate(this.frames.orientAt(e.bodyId, utOfTick(e.reducedTick)), dirFromLatLon(point.latitude, point.longitude)), radius);
    return clearOfPad(this.directory, v3.len(e.r) - radius, v3.dist(e.r, padAt));
  }

  /**
   * A vessel came into being in an island of the session that is not the pilot's (a second ship of the pilot's
   * that stages or breaks up while it flies unattended in an island of its own): it joins the roster, so that
   * the snapshot lists it, the state hash covers it, and what is later said of its end is said of a vessel the
   * player was shown (review 1 of session-switch, finding 2). What comes into being in the PILOT'S island is
   * taken from that island's own report (`absorbView`), in the order it always was.
   */
  private bornElsewhere(islandId: string, vesselId: string): void {
    if (this.hosted !== null && islandId === this.hosted.id) return;
    const at = this.universeHost.vesselOf(vesselId);
    if (!at || this.roster.includes(at.vessel)) return;
    this.roster.push(at.vessel);
    this.touch();
  }

  /** A vessel of the session is gone for good: its fate on record, out of the roster at the next control tick. */
  private lost(fate: Omit<HostFate, 'crafts'>): void {
    // (A member the directory removed by its own rule leaves its island before the host reads it: the fate then
    // names the vessel only, and the vessel is the session's own. Hand-off 1.L states the host's gap.)
    const v = fate.vessel ?? this.roster.find((x) => x.id === fate.vesselId) ?? null;
    if (!v || this.gone.has(v)) return;
    if (fate.reason === 'rolledBack' || fate.reason === 'recovered') {
      // Back to the hangar, or recovered from a keep-out (9.4): removed without debris. No fate of a piece of debris is recorded; the removal is said.
      this.view.push({ type: 'vesselRemoved', ut: fate.ut, vesselId: v.id, reason: fate.reason });
      this.policy.drop(`vessel:${v.id}`);
      this.policy.drop(`impact:${v.id}`);
    } else {
      const reason: DebrisFate['reason'] = fate.reason === 'burnedUp' || fate.reason === 'impact' || fate.reason === 'expired' || fate.reason === 'limit' ? fate.reason : fate.reason === 'pressure' ? 'limit' : 'lost';
      // An island tells of its own member's END in its events (burned up, an impact). What ends outside one is
      // announced here, AND SO IS EVERY REMOVAL THE DIRECTORY OR THE HOST DECIDES, WHEREVER THE VESSEL WAS (review 1,
      // finding 16): a fragment whose lifetime is over, the debris limit, the lost distance. A member the host's
      // fragment rule took out of its island is in no island event: the player was not told.
      const decided = fate.reason === 'expired' || fate.reason === 'limit' || fate.reason === 'pressure' || fate.reason === 'lost';
      this.debris.fate(v, fate.bodyId, reason, fate.ut, fate.from === 'outside' || decided);
    }
    this.gone.add(v);
    this.onPad.delete(v.id);
    // The pilot's own vessel, gone by the directory's rule (beyond the lost distance, rolled back): nothing is left to fly.
    if (v === this.active && this.view.present && this.view.entry(v) === null) this.view.lose({ vesselId: v.id, name: v.name, vessel: v, bodyId: fate.bodyId, ut: fate.ut, reason: 'destroyed', latitude: fate.latitude, longitude: fate.longitude, revision: 0 });
  }

  /**
   * THE PILOT'S VESSEL WAS DESTROYED AND NO ADVANCE SAID SO (the lead's order of 2026-12-03, with the seat's rule:
   * `PilotSeat.vacant`): an operation ended it in its island outside a step of the session (what a session over a
   * replica is handed of its own craft; in a local session, anything that applies an operation to the island by
   * itself), so no departure and no fate came with a report. The session looks before it steps, after it has
   * stepped and before anything is presented: a vessel that is destroyed (no part left) and held by nothing is
   * LOST as any other - its fate on record and said once (`vesselRemoved`), the view told (`Presenter.lose`: the
   * snapshot names no active vessel from here, and follows what is left), out of the roster at the next control
   * tick, where the session's rule of a loss applies as it always did (a survivor of hers, else the wreck).
   * NOT a vessel that a hard dock merged into another: it is not destroyed, and the pilot is seated on the
   * assembly by the host's following of the dock.
   */
  private noticeLoss(): void {
    const v = this.active;
    if (v === null || this.noSeat || this.gone.has(v) || !(v.destroyed || v.parts.length === 0) || this.absorbed.has(v.id) || !this.seat.vacant) return;
    const island = this.hostedIsland()?.island ?? null;
    const bodyId = island !== null ? island.bodyId : this.frames.system.rootId;
    const ut = this.ut;
    // (A vessel that left its island has its state about the island's body, as every departure has.)
    const dirFixed = quat.rotateInv(this.frames.orientAt(bodyId, ut), v3.normalize(v.r));
    this.lost({ vesselId: v.id, name: v.name, vessel: v, bodyId, ut, reason: 'destroyed', latitude: Math.atan2(dirFixed.z, Math.hypot(dirFixed.x, dirFixed.y)), longitude: Math.atan2(dirFixed.y, dirFixed.x), from: 'outside' });
    this.touch();
  }

  /**
   * What an input of the seat that was applied at once did (a staging command: `makeCommands` hands its
   * report here): the directory learns of the vessels born, then the session does.
   */
  absorb(report: AdvanceReport, ut0: number): void {
    const h = this.hostedIsland();
    if (h) this.universeHost.took(h.id, report);
    this.absorbView(report, ut0);
  }

  /** What an advance of the pilot's island did, as the session sees it: new vessels, lost vessels, a new frame. (Its events came through `heard`.) */
  private absorbView(report: AdvanceReport, ut0: number): void {
    const activeId = this.active !== null ? this.active.id : null;
    for (const a of report.arrivals) {
      const at = this.universeHost.vesselOf(a.vesselId);
      if (!at || this.roster.includes(at.vessel)) continue;
      this.roster.push(at.vessel);
      if (a.fromVesselId === activeId && this.mission !== null) this.mission.noteSeparation(ut0);
      this.plan.stageInfoDirty = true;
    }
    if (report.arrivals.length > 0) this.wentWithPiece();
    for (const d of report.departures) {
      this.gone.add(d.vessel);
      if (d.vessel === this.active) this.view.lose(d);
    }
    if (activeId !== null && report.replan.includes(activeId)) this.plan.patchesDirty = true;
    if (report.frameChange && this.view.present) {
      const f = report.frameChange;
      if (this.view.follow()) this.touch();
      // (The plan starts over about the new body whether or not the craft has objectives; they are told what the plan had predicted.)
      const predicted = this.seat.frameChanged(f.fromBodyId, f.toBodyId);
      if (this.mission !== null) this.mission.noteSoiChange(f.fromBodyId, f.toBodyId, f.ut, predicted);
      this.warpStamp = -1;
    }
  }

  /** Bookkeeping after a physics step (dt > 0) or a rails advance (dt = 0); `due`: at the control-tick cadence. */
  private afterAdvance(dt: number, due: boolean): void {
    if (this.view.present) {
      if (!this.noSeat) this.seat.afterAdvance();
      if (this.mission !== null) this.mission.observe(dt, due);
      // (A craft without objectives has its plan brought up to date at the same cadence the objectives' look at the
      // path ahead keeps it at: the control tick, while an island holds the craft. The view's numbers do not depend on
      // whether the craft has a mission.)
      else if (due && this.active !== null && this.universeHost.islandOfMember(this.active.id)) this.ensurePatches();
    }
    if (due) this.upkeep();
  }

  /** Control-tick cadence, the session's part (formation, the fragments and the budgets are the host's): the roster, the hand-over of the pilot, the mission state. */
  private upkeep(): void {
    if (this.gone.size > 0) {
      // (With nobody in the universe there is no pilot to hand over and no wreck of hers to keep.)
      if (!this.view.present && !this.view.empty) this.handOver();
      this.roster = this.roster.filter((v) => !this.gone.has(v));
      this.gone.clear();
    }
    this.follow();
    if (this.onPad.size > 0) this.notePads();
    if (this.mission !== null && !this.mission.failed && !this.roster.some((v) => this.controllable(v))) this.mission.fail('Every command part was lost');
    // The stores: what flies has moved (stated again once a second of the clock and after a rails advance), and whoever listens is told.
    if (this.lastAdvanceOnRails || this.tick % TICKS_PER_SECOND === 0) this.storesChanged();
    this.flushStores();
  }

  /**
   * A further craft of the session's account enters its universe by value at the clock's tick, given in BCI
   * of `bodyId`: a passive row of the directory, held in the far set of the live clock like every vessel the
   * pilot is not flying (a second ship left parked, a scene of a lab or a test).
   */
  addVessel(vessel: Vessel, bodyId: string): void {
    // (A session that was disposed takes nothing in: the far set would ask the terrain authority for the craft's body, and nothing would give it back.)
    this.live();
    this.universeHost.enter(vessel, bodyId, this.tick);
    if (!this.roster.includes(vessel)) this.roster.push(vessel);
    this.warpStamp = -1;
    this.mustStamp = -1;
    this.touch();
  }

  /** Formation about the pilot's island, now (the host's rule). */
  form(): void {
    this.live();
    const h = this.hostedIsland();
    if (h) this.universeHost.form(h);
    this.universeHost.settle();
  }

  // ------------------------------------------------------------------------------- the clock's advance

  advanceRails(targetUt: number): number {
    this.live();
    this.policy.throwIfBroken();
    if (this.started && targetUt > this.ut) this.advanceRailsToTick(ceilTick(targetUt));
    return this.ut;
  }

  advanceRailsToTick(requestTick: number): void {
    if (!(requestTick > this.tick) || this.held) return;
    this.refresh();
    if (this.mustIntegrate()) return;
    const h = this.hostedIsland();
    let landing = requestTick;
    if (this.warpStop !== null) landing = Math.min(landing, Math.max(this.warpStop, this.tick + 1));
    if (this.ladder.event) landing = Math.min(landing, ceilTick(this.ladder.event.ut));
    const islandEvent = h ? h.island.nextEvent() : null;
    landing = Math.min(landing, islandEvent ? islandEvent.tick : Infinity, this.far.nextRunTick());
    for (const o of this.otherIslands()) {
      const e = o.island.nextEvent();
      if (e) landing = Math.min(landing, e.tick);
    }
    if (!(landing > this.tick)) {
      // An event is due: time can only move on by integrating.
      this.setWarpIndex(Math.min(this.ladder.index, MAX_PHYSICS_WARP_INDEX), this.ladder.dueReason(this));
      return;
    }
    if (this.active !== null) this.seat.hintImpact();
    const ut0 = this.ut;
    const from = this.tick;
    let report: AdvanceReport | null = null;
    if (h) {
      // (The island may land before `landing`: on the tick an Armed member leaves its tier, or of its hand-over.)
      report = this.universeHost.advanceTo(h.id, landing);
      this.clockTick = h.island.tick;
      if (this.tick > landing || this.tick < from) throw new Error(`rails advance: the island landed on tick ${this.tick}, the clock asked for ${landing}`);
    } else {
      this.clockTick = landing;
      this.universeHost.tickFar(this.directory.live.id, landing, true);
    }
    this.others();
    if (report) this.absorbView(report, ut0);
    this.noticeLoss();
    if (this.tick === from) return;
    this.railsWarpActive = true;
    this.revision++;
    this.railsAdvances++;
    this.pacer.lag = 0;
    this.lastAdvanceOnRails = true;
    this.afterAdvance(0, true);
    this.arrived();
    this.touch();
  }

  /** A launch that is answered in slices has its next one (`LocalSessionOptions.launchSliceVertices`: one per call of `advance`; it runs when the caller's turn ends). */
  private nextSlice(): void {
    const turn = this.sliceTurn;
    if (turn === null) return;
    this.sliceTurn = null;
    turn();
  }

  advance(realDt: number, onControlTick?: () => void): void {
    this.live();
    this.policy.throwIfBroken();
    if (this.sliceTurn !== null) this.nextSlice();
    // A hold is rate 0 (`PlayerCommands.hold`): the frames go by and the clock stands. So it does before `ready`.
    if (this.holding || !this.started) return;
    this.pacer.advance(realDt, onControlTick);
  }

  // --------------------------------------------------------------------------------------------- warp

  get warpIndex(): number {
    return this.ladder.index;
  }

  setWarpIndex(index: number, reason: string | null): void {
    const idx = Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(index)));
    if (idx === this.ladder.index) return;
    this.ladder.index = idx;
    this.view.push({ type: 'warpChanged', ut: this.ut, vesselId: this.active !== null ? this.active.id : '', index: idx, factor: warpFactor(idx), reason });
    this.touch();
  }

  /** Recompute the highest allowed warp level, why, and the next warp-limiting event; step down if needed. */
  refreshWarp(): void {
    this.restateHold();
    if (this.warpStamp === this.stateSerial) return;
    this.ladder.refreshFor(this);
    this.nameTheHolder();
    if (this.ladder.index > this.ladder.max) {
      if (this.ladder.terrainClampActive) this.terrainWarpClamps++;
      this.setWarpIndex(this.ladder.max, this.ladder.limitedBy);
    }
    this.warpStamp = this.stateSerial;
  }

  /**
   * The pilot's rails warp is bounded by the minimum over the pilot's own craft: when it is a ship in ANOTHER
   * island of the session that must be integrated (it flies its entry, or its burn, unattended), the refusal
   * names that craft and says why.
   */
  private nameTheHolder(): void {
    const h = this.hostedIsland();
    // (A clock that is held for ground that is not in says that, and the terrain authority's refusal behind it: `time.limitedBy`, kind 'held'.)
    if (!this.view.present || this.ladder.limitKind === 'held' || (h !== null && h.island.mustIntegrate())) return;
    for (const o of this.otherIslands()) {
      for (const m of o.island.members) {
        const cause = o.island.integrationCause(m.vessel.id);
        if (cause === null) continue;
        this.ladder.max = Math.min(this.ladder.max, MAX_PHYSICS_WARP_INDEX);
        this.ladder.limitedBy = `Cannot warp on rails: ${m.vessel.name} ${holdsTheClock(cause)} (about ${this.frames.info(o.island.bodyId).def.name})`;
        this.ladder.limitKind = 'physics';
        this.ladder.limitVessels = [m.vessel.id];
        this.ladder.event = null;
        return;
      }
    }
  }

  /** The plan and the warp limits brought up to date. */
  refresh(): void {
    this.noticeLoss();
    this.ensurePatches();
    this.refreshWarp();
  }

  get nextEventUt(): number {
    this.live();
    this.refresh();
    let ut = this.ladder.event ? this.ladder.event.ut : Infinity;
    const h = this.hostedIsland();
    const events = [h ? h.island.nextEvent() : null, ...this.otherIslands().map((o) => o.island.nextEvent())];
    for (const e of events) if (e) ut = Math.min(ut, e.ut);
    return ut;
  }

  terrainPending(): Promise<void> | null {
    if (this.disposed) return null;
    // What the islands and the objects outside them need now is asked for by the question itself (`held`).
    void this.held;
    return this.policy.pending();
  }

  // ------------------------------------------------------------------------- snapshot and diagnostics

  /** The blocks of the snapshot that are this host's: its clock, the scenario, the terrain protocol, the objectives. */
  blocks(): HostBlocks {
    const clock = this.ladder.blocks(this.tick, this.lastAdvanceOnRails);
    // (The time strip of a universe of one: the hold as rate 0, and the one offer a refused jump leaves.)
    if (this.holding || this.jumpOffer !== null) clock.time = { ...clock.time, rate: this.holding ? 0 : clock.time.rate, offers: this.jumpOffer ? [this.jumpOffer] : [] };
    // THE OBJECTIVES ARE THE ACTIVE CRAFT'S (`mission`); a craft without any, and a universe with nobody in it, state
    // none: no milestone, not failed. The named places are then the session's own scenario's, and the mission time
    // of such a craft counts from the tick it left its pad (`liftoffs`).
    const m = this.mission;
    return {
      ...clock,
      scenario: { id: this.scenario.id, startKind: this.scenario.start.kind, stagesAlreadyFired: this.scenario.stagesAlreadyFired },
      surfaceTargets: m !== null ? m.surfaceTargets : this.siteTargets,
      terrain: { finalAt: (bodyId, dir) => this.policy.isFinalAt(bodyId, dir), pending: this.policy.pending() !== null, incompleteQueries: this.incompleteQueries },
      milestones: m !== null ? m.milestones.records : NO_MILESTONES,
      // (Whose rules they are: on the menu path the launch's mission, not `scenario`, which is the universe's.)
      missionScenarioId: m !== null ? m.scenarioId : null,
      mission: m !== null ? m.state : { failed: false, failureReason: null, crewAlive: true },
      // (The session's count of debug mutators: any use of one voids every mission proof of the session, whichever craft flies it.)
      cheatCounter: this.cheatCounter,
      liftoffUt: m !== null ? m.liftoffUt : this.liftoffOfActive(),
    };
  }

  /** Where the mission time of the active craft counts from when it has no objectives to keep it: the tick it left its pad; null while it stands, and for a craft that never stood on one. */
  private liftoffOfActive(): number | null {
    const a = this.active;
    const tick = a !== null ? this.liftoffs.get(a.crafts[a.helm.craft]?.craftId ?? a.id) : undefined;
    return tick !== undefined ? utOfTick(tick) : null;
  }

  snapshot(): SimSnapshot {
    this.live();
    return this.withThings(this.view.snapshot(this.pacer.lag));
  }

  peek(): SimSnapshot {
    this.live();
    // (The peek is kept by the state's serial: a held clock whose sentence is another now is a new state.)
    this.restateHold();
    return this.withThings(this.view.peek());
  }

  private withThings(s: SimSnapshot): SimSnapshot {
    const about = this.things.at(s);
    if (about.length > 0) s.standing = about;
    else delete s.standing;
    return s;
  }

  stateHash(): string {
    this.live();
    return sessionStateHash(this);
  }

  debrisLog(): readonly DebrisFate[] {
    return this.debris.fates;
  }

  /**
   * The islands of the session whose path counters `stats` sums: every island the host holds is counted by
   * identity (an island made anew under its id, as a debug mutator makes it, is another island: what the one
   * before it had counted is retired).
   */
  private count(): void {
    for (const [id, h] of this.universeHost.islands) {
      const known = this.counted.get(id);
      if (known === h) continue;
      if (known) this.retireCounters(known);
      this.counted.set(id, h);
    }
  }

  private retireCounters(h: HostedIsland): void {
    for (const k of Object.keys(this.retired) as (keyof IslandCounters)[]) this.retired[k] += h.island.counters[k];
  }

  /** An island of the session was dissolved: what it had counted stays in the session's figures. */
  private retire(islandId: string): void {
    const h = this.counted.get(islandId);
    if (!h) return;
    this.counted.delete(islandId);
    this.retireCounters(h);
  }

  stats(): SessionStats {
    // EVERY island of the session is counted: the pilot's, each other one (a ship of the pilot's that flies
    // unattended in its own), and those that were dissolved (review 1 of session-switch, finding 6).
    this.count();
    const r = this.retired;
    let freeSteps = r.freeSteps;
    let probeSubsteps = r.probeSubsteps;
    let pairSubsteps = r.pairSubsteps;
    for (const h of this.counted.values()) {
      const c = h.island.counters;
      freeSteps += c.freeSteps;
      probeSubsteps += c.probeSubsteps;
      pairSubsteps += c.pairSubsteps;
    }
    return { steps: this.stepCount, railsAdvances: this.railsAdvances, patchRefreshes: this.plan.patchRefreshes, terrainRequests: this.policy.requests, terrainWarpClamps: this.terrainWarpClamps, freeSteps, probeSubsteps, pairSubsteps };
  }

  clearance(vesselIdA: string, vesselIdB: string): number | null {
    return this.view.clearance(vesselIdA, vesselIdB);
  }

  /** True once `ready` has resolved. */
  get isStarted(): boolean {
    return this.started;
  }

  // --------------------------------------------------------------------------------------------- debug

  // -------------------------------------------------------------------------------------------- stores

  /** What the stores state of the universe may have changed: each is made again when it is next read. */
  private storesChanged(): void {
    const s = this.held_;
    s.census.invalidate();
    s.ships.invalidate();
    s.pads.invalidate();
    s.presence.invalidate();
    // (The assembly view changes with the vessel the pilot is aboard and with that vessel's craft.)
    const seated = this.directory.pilots.get(PILOT_ACCOUNT)?.vesselId ?? null;
    const row = seated !== null ? this.directory.vessels.get(seated) : null;
    const aboard = row ? `${row.id}:${row.crafts.length}:${row.revision}` : '';
    if (aboard !== this.aboardSeen) {
      this.aboardSeen = aboard;
      s.assembly.invalidate();
    }
  }
  private aboardSeen = '';

  /** The listeners of the stores are told of what changed (after a step, an advance, a command: never inside the directory's own work). */
  private flushStores(): void {
    const s = this.held_;
    s.census.flush();
    s.ships.flush();
    s.pads.flush();
    s.presence.flush();
    s.assembly.flush();
    s.feed.flush();
    s.launchQueue.flush();
  }

  private say(kind: FeedEvent['kind'], text: string, vesselIds: string[]): void {
    // (One source of truth: the line a socket's `feed` message carries is made by the same function.)
    this.feedLines.push(feedEventOf(++this.feedCount, this.time.wallMs(), this.tick, kind, text, vesselIds, [PILOT_ACCOUNT], false));
    if (this.feedLines.length > FEED_LINES) this.feedLines.splice(0, this.feedLines.length - FEED_LINES);
    this.held_.feed.invalidate();
  }

  /**
   * The craft of the session that stands on a pad now, by `site/pad`: put there by the session and NOT CLEAR OF IT
   * (`onPad`) - in its clamps, or off them below the clearance. A craft that has cleared its pad never stands on it
   * again, wherever it comes to rest (until 2026-12-08 a craft "held" anywhere - a lander at rest on the Moon - stood on
   * the pad it was launched from, and a launch to that pad rolled it back: the lead's item 3).
   */
  private standing(): Map<string, { vessel: Vessel; flown: boolean }> {
    const out = new Map<string, { vessel: Vessel; flown: boolean }>();
    for (const v of this.roster) {
      const at = this.onPad.get(v.id);
      if (at && !this.gone.has(v) && this.view.entry(v) !== null) out.set(`${at.site}/${at.pad}`, { vessel: v, flown: at.flown });
    }
    return out;
  }

  private makeStores(): LocalStores {
    const u = this.directory;
    const fixed = <T>(value: T): SessionStore<T> => new SessionStore<T>(() => value);
    return {
      census: new SessionStore<ReadonlyMap<string, CensusEntry>>(() => {
        const bodies = this.subscriptions.censusBodies;
        const out = new Map<string, CensusEntry>();
        for (const rec of u.vessels.values()) {
          if (rec.status === 'tombstone' || (bodies && !bodies.includes(rec.bodyId))) continue;
          const { kind, ...entry } = censusEntryOf(u, rec, PILOT_ACCOUNT, this.universeHost.vesselOf(rec.id)?.vessel.name ?? null);
          // (No vessel is a settlement: the public documents alone list those.)
          if (kind !== 'settlement') out.set(rec.id, { ...entry, kind });
        }
        return out;
      }),
      pads: new SessionStore<readonly PadState[]>(() => {
        const standing = this.standing();
        const out: PadState[] = [];
        for (const site of this.subscriptions.padSites ?? [this.scenario.site]) {
          if (!this.defs.sites[site]) continue;
          // (Practice has no shared range: nothing at rest is recovered by a clock, and debris at rest closes no pad. A
          // pad is OCCUPIED by the craft that stands on it, else by a craft of hers that rests on its mount:
          // `restingOnMount`, named, and recovered by a launch to that pad.)
          for (const base of u.padStates(site, null, false)) {
            const on = standing.get(`${site}/${base.padId}`) ?? null;
            const resting = on === null ? (this.restingOnMount(site, base.padId)[0] ?? null) : null;
            const by = on ?? (resting !== null ? { vessel: resting, flown: true } : null);
            out.push(practicePad(base, this.tick, by ? { vesselId: by.vessel.id, accountId: PILOT_ACCOUNT, callsign: u.callsignOf(PILOT_ACCOUNT), flown: by.flown } : null));
          }
        }
        return out;
      }),
      ships: new SessionStore<readonly ShipRecord[]>(() => {
        const out: ShipRecord[] = [];
        const seatedIn = u.pilots.get(PILOT_ACCOUNT)?.vesselId ?? null;
        for (const rec of u.vessels.values()) {
          if (rec.status === 'tombstone' || (rec.kind !== 'ship' && rec.kind !== 'assembly')) continue;
          // A CRAFT THAT WAS NEVER FLOWN IS NOT A SHIP (`ShipRecord`): it is a seat on a pad, which the pads store
          // states ('reserved'), and it is rolled back when the pilot leaves it or the next launch is seated (`onPad`).
          if (this.onPad.get(rec.id)?.flown === false) continue;
          const v = this.roster.find((x) => x.id === rec.id);
          const e = v ? this.view.entry(v) : null;
          if (!v || !e) continue;
          const ut = this.ut;
          const com = comOf(e);
          const body = this.frames.info(e.bodyId);
          const o = e.orbit ?? makeOrbit(e.bodyId, body.mu, com.r, com.v, ut);
          const rp = o.conic.p / (1 + o.conic.e);
          const closed = o.period !== null && v.hold === null;
          let deltaV = 0;
          for (let craft = 0; craft < v.crafts.length; craft++) for (const stage of stagingInfo(v, this.view.envOf(e), craft)) deltaV += stage.deltaVVac;
          for (const c of rec.crafts) {
            if (c.ownerId !== PILOT_ACCOUNT || c.parent !== null) continue;
            out.push({
              ...shipRecordOf(u, rec, c.craftId, PILOT_ACCOUNT, {
                name: v.name,
                situation: situationOf(this.frames, e, ut),
                orbit: closed ? { apoapsisAltitude: 2 / o.alpha - rp - body.radius, periapsisAltitude: rp - body.radius, inclination: o.conic.inc } : null,
                surface: rec.landed ? { latitude: rec.x, longitude: rec.y } : null,
                crew: structureOf(v).crew,
                deltaVRemaining: Number.isFinite(deltaV) ? deltaV : 0,
                nodesSaved: v === this.active ? this.plan.nodes.length : 0,
                flownHere: seatedIn === rec.id,
                lastFlownWallMs: this.lastFlown.get(rec.id) ?? 0,
              }),
              // (`ShipRecord.liftoffTick`, protocol 7. The row's own, `clearedTick`, is the pad duties' and Practice runs
              // none: the session states the tick the craft left its pad; null for one that never stood on a pad.)
              liftoffTick: this.liftoffs.get(c.craftId) ?? null,
            });
          }
        }
        return out;
      }),
      // (A vessel of several craft exists once contact-docking docks two: until then the pilot is aboard a single
      // craft and the view is null. The view is the one a socket's `assembly` message carries.)
      assembly: new SessionStore<AssemblyView | null>(() => assemblyOf(this.universeHost, PILOT_ACCOUNT).view),
      roster: fixed<readonly RosterEntry[]>([]),
      rules: fixed(this.rules),
      presence: new SessionStore(() => {
        const seated = u.pilots.get(PILOT_ACCOUNT)?.vesselId ?? null;
        const bodyId = seated !== null ? (u.vessels.get(seated)?.bodyId ?? null) : null;
        return { lobbies: [] as readonly LobbySummary[], summary: { online: 1, flying: seated !== null ? 1 : 0, byBody: bodyId !== null ? { [bodyId]: 1 } : {}, queued: 0 } };
      }),
      feed: new SessionStore<readonly FeedEvent[]>(() => this.feedLines.slice()),
      prompts: fixed<readonly Prompt[]>([]),
      link: fixed(LOCAL_LINK),
      // NO LAUNCH OF A LocalSession WAITS FOR ITS PAD (`onPad`): the queue is a shared universe's.
      launchQueue: fixed<LaunchQueueEntry | null>(null),
    };
  }

  // ------------------------------------------------------------------------------------------ universe

  /** True when the directory would seat the pilot in the vessel (U8b: a craft of the account with a command part). */
  private seatable(vesselId: string): boolean {
    const row = this.directory.vessels.get(vesselId);
    return row !== undefined && row.status !== 'tombstone' && row.crafts.some((c) => c.ownerId === PILOT_ACCOUNT && c.command);
  }

  /** The vessel the pilot is seated in; null when the session has no seat (it left it, or the vessel is gone). */
  private seatedIn(): string | null {
    return this.directory.pilots.get(PILOT_ACCOUNT)?.vesselId ?? null;
  }

  /** The session has flown to the craft it sits in (`onPad`: its first live lever, or a stage fired): a spawned craft is no longer an unflown seat on its pad. */
  private flew(craft: Vessel | null = this.active): void {
    const at = craft !== null ? this.onPad.get(craft.id) : undefined;
    if (!at || at.flown) return;
    at.flown = true;
    this.held_.pads.invalidate();
    // (It is a ship of the player's from now on: `ShipRecord`.)
    this.held_.ships.invalidate();
  }

  /**
   * `cycleActiveVessel`: the next vessel the pilot may take a seat in, among those within the rules' seat reach
   * of the pilot's own about the same body, WHICHEVER ISLAND HOLDS IT (the pilot's, another of the session's,
   * or none). A vessel nobody can be seated in is never offered.
   */
  private cycle(direction: 1 | -1): CommandResult {
    const reach = this.rules.claim.seatReach;
    // (With nobody in the universe there is no vessel to cycle from: the answer is the one of a pilot between ships.)
    const active = this.active;
    if (active === null) return refused('No other controllable vessel in range');
    const own = this.view.present ? this.view.entry(active) : null;
    const list = this.roster.filter((v) => {
      if (v === active) return true;
      if (!own || !this.controllable(v) || !this.seatable(v.id)) return false;
      const e = this.view.entry(v);
      return e !== null && e.bodyId === own.bodyId && e.heldOffset === null && v3.dist(e.r, own.r) <= reach;
    });
    const i = list.indexOf(active);
    if (list.length < 2 || i < 0) return refused('No other controllable vessel in range');
    this.takeVessel(list[(i + (direction === -1 ? list.length - 1 : 1)) % list.length]!);
    this.flushStores();
    return OK;
  }

  private makeUniverse(): UniverseCommands {
    const no = (reason: string, alternative: Extract<SeatResult, { ok: false }>['alternative'] = null): SeatResult => ({ ok: false, reason, alternative });
    const live = this.directory.live.id;
    return {
      spawn: (request) =>
        new Promise<SeatResult>((resolve) => {
          // (One answer: the launch's own, or the withdrawal's when that came first; what the launch says after it reaches nobody.)
          let answered = false;
          const answer = (result: SeatResult): void => {
            if (answered) return;
            answered = true;
            resolve(result);
          };
          this.spawn(request, answer).then(answer, (e: unknown) => answer(no(e instanceof Error ? e.message : String(e))));
        }),
      // A launch is pending while the ground under the pad is on its way from the tiles (a fetch, in a browser) and
      // while its slices go on: withdrawn then, it resolves as withdrawn and nothing of it is placed (session.ts,
      // `cancelSpawn`). (It never waits for its pad: `onPad`.)
      cancelSpawn: () => {
        if (this.launching === null) return Promise.resolve(refused('No launch request is waiting: none was asked, or it was answered'));
        this.withdraw(WITHDRAWN);
        this.flushStores();
        return Promise.resolve(OK);
      },
      attach: (vesselId, clockId) => {
        const v = this.roster.find((x) => x.id === vesselId && this.view.entry(x) !== null);
        if (!v) return Promise.resolve(no('No such vessel of this account'));
        if (clockId !== undefined && clockId !== live) return Promise.resolve(no('Practice has one clock, the live clock', { clockId: live }));
        // U8b: an account is seated only in a craft of its own with a command part. A refusal leaves the seat the pilot has.
        if (!this.seatable(vesselId)) return Promise.resolve(no('Not a craft of this account with a command part'));
        if (this.seatedIn() !== vesselId) this.takeVessel(v);
        this.flushStores();
        // What is true: the seat is the pilot's when the directory gave it (a craft that waits outside its island for its
        // ground is the pilot's, and the clock says that it waits: `heldFor`); a refusal is the directory's, in its words.
        return Promise.resolve(this.seatedIn() === vesselId ? { ok: true, vesselId, clockId: this.directory.pilots.get(PILOT_ACCOUNT)?.clockId ?? live } : no(this.seatRefusal ?? 'The seat could not be taken'));
      },
      enter: () => Promise.resolve({ ok: false, reason: 'In practice there is nobody on foot', instead: null }),
      detach: () => {
        const seated = this.seatedIn();
        if (seated === null) return Promise.resolve(refused('The session has no seat'));
        // A CRAFT THAT HAS NOT CLEARED ITS PAD IS ROLLED BACK AT THE LEAVE, FLOWN OR NOT (the
        // lead's decisions of 2026-12-08; for a craft never flown): it goes back to
        // the hangar and its pad is free when this command answers, as the shared directory gives the pad up at a
        // leave (src/universe/sessions.ts `leaveSeat` -> pads.ts `padGivenUp`). `onPad` says where its pad ends: the
        // pad's clearance. Until 2026-12-08 a craft never flown waited on its pad until the next launch was seated,
        // and a flown one stayed there.
        const onItsPad = this.standsOnItsPad(seated);
        // U16, an explicit leave: the throttle is closed at this tick; the craft goes passive where it coasts and flies on unattended where it cannot.
        this.directory.leave(PILOT_ACCOUNT);
        this.universeHost.settle();
        if (onItsPad !== null) {
          // Nothing is left in view: the session stands as a universe nobody has entered stands (`Presenter.empty`),
          // with no craft to follow, no wreck kept on the pad, and no objectives of a craft that is gone (they would
          // fail as "every command part was lost").
          this.active = null;
          this.mission = null;
          this.rollBack(onItsPad.vessel, onItsPad.site, onItsPad.pad);
        }
        this.noSeat = true;
        this.left = true;
        this.seatWaits = false;
        this.carried = null;
        // (The plan was the pilot's plan of that craft: it ends with the seat, as it does when the pilot takes another vessel.)
        this.plan.clear();
        this.plan.patchesDirty = true;
        this.follow();
        this.warpStamp = -1;
        this.mustStamp = -1;
        this.touch();
        this.flushStores();
        return Promise.resolve(OK);
      },
      subscribe: (change) => {
        this.subscriptions = { ...this.subscriptions, ...change };
        this.held_.census.invalidate();
        this.held_.pads.invalidate();
        this.flushStores();
      },
      rename: (craftId, name) => {
        const text = name.trim();
        const rec = [...this.directory.vessels.values()].find((r) => r.status !== 'tombstone' && r.crafts.some((c) => c.craftId === craftId && c.ownerId === PILOT_ACCOUNT));
        if (!rec || text === '') return Promise.resolve(refused(text === '' ? 'A craft needs a name' : 'No such craft of this account'));
        rec.crafts.find((c) => c.craftId === craftId)!.name = text;
        const held = this.universeHost.vesselOf(rec.id)?.vessel;
        const craft = held?.crafts.find((c) => c.craftId === craftId);
        if (craft) craft.name = text;
        // (A vessel of one craft carries its craft's name.)
        if (held && held.crafts.length === 1) held.name = text;
        this.directory.writeRow(rec);
        this.universeHost.settle();
        this.touch();
        this.flushStores();
        return Promise.resolve(OK);
      },
      abandon: (craftId) => {
        const row = [...this.directory.vessels.values()].find((r) => r.status !== 'tombstone' && r.crafts.some((c) => c.craftId === craftId && c.ownerId === PILOT_ACCOUNT));
        if (!row) return Promise.resolve(refused('No such craft of this account'));
        if (row.crafts.every((c) => c.craftId === craftId || c.ownerId === null)) {
          // (Whoever sits in what goes gets up first: a craft on its pad is back in the hangar with that. Nor does the picture stay with it.)
          if (this.seatedIn() === row.id) void this.universe.detach();
          if (this.active?.id === row.id) {
            this.active = null;
            this.mission = null;
          }
        }
        if (this.directory.vessels.has(row.id)) this.directory.abandon(PILOT_ACCOUNT, craftId, true);
        this.universeHost.settle();
        this.touch();
        this.flushStores();
        return Promise.resolve(OK);
      },
      // (Its own pads are free whenever a launch asks for them: nothing is gained by holding one.)
      prepare: () => Promise.resolve(refused('Practice keeps no vehicle standing ready: launch it when you want it')),
      crew: () => Promise.resolve(refused('Crews are for the shared universe: in Practice you are alone')),
      give: () => Promise.resolve(refused('In Practice everything is yours')),
      // (Nobody else is here to hear it.)
      quick: () => undefined,
    };
  }

  /**
   * `UniverseCommands.spawn` in Practice: the vehicle is assembled on a pad of the site and the pilot is seated
   * in it, as soon as the ground under the pad is in memory (at once when it is; a fetch of tiles in a browser:
   * the request is PENDING meanwhile and `cancelSpawn` withdraws it, `withdraw`). PRACTICE HAS ITS OWN PADS: no
   * timetable, no slot, no hold and no queue. Refused, with the reason: an unknown site, pad, vehicle or mission; a
   * slot that is not "now" (Practice has no cohort and no other clock); a vehicle too large for the pad's class (9.3:
   * the class limits of the rules; the alternative names a pad that takes it).
   *
   * THE PAD THAT WAS ASKED, AND NO OTHER (lead decision of 2026-12-03), AND IT IS NEVER TAKEN: the only craft that can
   * stand on a pad is the one the pilot sits in, and A LAUNCH FROM THAT SEAT IS LEAVING IT
   * (the lead's ruling (a) of 2026-12-08; the server refuses a spawn while seated, so there the leave comes first):
   * at the commit point that craft, when it has not cleared its pad, goes back to the hangar, flown or not, before the
   * new one is put down (`padReleased` 'rolledBack'; the new craft may stand where it stood). Until that request a
   * flown craft stayed on its pad and a launch to that pad waited for the end of its stay in the visible queue.
   *
   * THE COMMIT POINT is where the ground is in and the craft is put down: from there the launch is answered in
   * one piece. Until then the request changes NOTHING of the session (lead decision after review 2, finding 3):
   * withdrawn, the pilot sits where it sat, in the craft she sat in. At the commit point the seat the pilot has is
   * left (U16) - its craft rolled back when it stands on its pad, kept as a ship of hers when it has cleared it -
   * and the pilot is seated in the new craft.
   */
  private async spawn(request: SpawnRequest, answer: (result: SeatResult) => void): Promise<SeatResult> {
    const no = (reason: string, alternative: Extract<SeatResult, { ok: false }>['alternative'] = null): SeatResult => ({ ok: false, reason, alternative });
    const u = this.directory;
    const defs = this.defs;
    const live = u.live.id;
    if (this.spawning) return no('A launch request of this session is being answered');
    const site = defs.sites[request.site];
    if (!site) return no(`No such site: ${request.site}`);
    const pad = sitePads(site).find((p) => p.id === request.pad);
    if (!pad) return no(`${site.name} has no pad ${request.pad}`);
    const vehicle = defs.vehicles[request.vehicleId];
    if (!vehicle) return no(`No such vehicle: ${request.vehicleId}`);
    // The mission the request names: a scenario of the library, whose objectives the craft has from its seat on.
    const objectives = request.mission !== undefined ? (defs.scenarios[request.mission] ?? null) : null;
    if (request.mission !== undefined && objectives === null) return no(`No such mission: ${request.mission}`);
    if (request.slot.kind !== 'live') return no('Practice launches now: it has no cohort slots and no other clocks', { site: site.id, pad: pad.id, slot: { kind: 'live' } });
    const mine = ++this.spawnSeq;
    this.spawning = true;
    this.launching = answer;
    // THE SLICES OF THE LAUNCH (`launchSliceVertices`): `breathe` ends one and waits for the caller's next `advance`;
    // false when the request was withdrawn, or the session ended, meanwhile. With no slices asked for it does nothing.
    const sliced = Number.isFinite(this.launchSliceVertices);
    this.launchSlices = 0;
    const breathe = async (): Promise<boolean> => {
      if (!sliced) return true;
      this.launchSlices++;
      await new Promise<void>((turn) => (this.sliceTurn = turn));
      return mine === this.spawnSeq && !this.disposed;
    };
    try {
      // 9.3: a pad hosts its class and anything smaller; mass and diameter are the vehicle's own, the limits the rules'.
      // (The analysis of a vehicle about a launch body is made once and kept; the first one is a task of its own.)
      const analysed = `${vehicle.id}|${site.bodyId}`;
      let known = this.analyses.get(analysed);
      if (known === undefined) {
        // (What the caller has of it is taken; else the session's own analysis, between two turns of the event loop.)
        let caps = this.vehicleFacts !== null ? this.vehicleFacts(vehicle, site.bodyId) : null;
        if (caps === null) {
          // (In slices the analysis is a slice of its own. Without them nothing waits here: the request goes on in its own turn.)
          if (sliced && !(await breathe())) return no(WITHDRAWN);
          caps = analyzeVehicle(defs, vehicle, { rules: this.rules, launchBodyId: site.bodyId });
          if (sliced && !(await breathe())) return no(WITHDRAWN);
        }
        known = { vehicleId: vehicle.id, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
        this.analyses.set(analysed, known);
      }
      const facts: VehicleFacts = known;
      const fitting = usablePads(u, site.id, facts);
      const elsewhere = (): Extract<SeatResult, { ok: false }>['alternative'] => {
        const other = [...directoryPads(u).values()].find((p) => p.siteId !== site.id && !p.withdrawn && facts.massKg <= p.maxLiftoffMass && facts.diameter <= p.maxDiameter);
        return other ? { site: other.siteId, pad: other.padId, slot: { kind: 'live' } } : null;
      };
      if (!fitting.some((p) => p.padId === pad.id)) {
        // (The limits of the pad's class in the rules, each replaced by the pad's own where the site states one.)
        const limit = padLimitsOf(pad, this.rules);
        const better = fitting[0];
        return no(
          `${vehicle.name} (${(facts.massKg / 1000).toFixed(1)} t, ${facts.diameter.toFixed(3)} m) is too large for ${padTitle(site, pad.id)}: this ${pad.class} pad takes ${(limit.maxLiftoffMass / 1000).toFixed(0)} t and ${limit.maxDiameter.toFixed(3)} m`,
          better ? { site: site.id, pad: better.padId, slot: { kind: 'live' } } : elsewhere(),
        );
      }
      // THE CRAFT IS SEATED ON THE PAD THAT WAS ASKED, NEVER ON ANOTHER. Nothing of another stands there: the only craft
      // that can stand on a pad is the pilot's own, which this launch rolls back at its commit point (`onPad`).
      const chosen = fitting.find((p) => p.padId === pad.id)!;
      const craftId = this.ids.next(vehicle.id);
      const scenario = (startUt: number): ScenarioDef => ({ ...this.scenario, id: `spawn:${craftId}`, name: request.name, vehicle: vehicle.id, site: site.id, start: { kind: 'pad' }, startUt, stagesAlreadyFired: 0, resources: undefined, milestones: [] });
      // The craft on the surface the terrain authority has now: what the terrain under the pad is asked for; then on the final surface.
      const firstUt = this.ut;
      const first = placeStart(defs, this.frames, scenario(firstUt), chosen.padId, { craftId, ids: this.ids }, this.tick, false);
      this.spawningId = first.vessel.id;
      let failed: unknown = null;
      try {
        await awaitStartTerrain(defs, this.frames, this.policy, this.rules, scenario(this.ut), chosen.padId, first.bodyId, first.vessel, this.ut);
      } catch (e) {
        failed = e ?? new Error('the terrain under the pad could not be loaded');
      }
      if (mine !== this.spawnSeq || this.disposed) {
        // WITHDRAWN WHILE IT WAITED (`cancelSpawn`, or the session's end): nothing is placed, nobody is seated,
        // nothing was rolled back: the session is as it was before the request. NOTHING IS LET GO HERE EITHER: what
        // the request had asked of the terrain authority (the pad's ground: its one question, asked before the
        // wait) was given back when it was withdrawn (`withdraw`), and the 'pad' slot may by now be a LATER
        // request's, seated or still waiting (review 2, finding 4: this return dropped the later launch's pad).
        return no(WITHDRAWN);
      }
      if (failed !== null) {
        // The terrain authority refused the ground under the pad for its byte budget (`settleRequests` asks before it waits): the launch is refused with its sentence.
        const said = failed instanceof Error ? failed.message : String(failed);
        const prefix = `scenarios/spawn:${craftId}.json: `;
        this.policy.drop('pad');
        this.policy.drop(`vessel:${first.vessel.id}`);
        return no(`The ground under ${padTitle(site, chosen.padId)} could not be loaded: ${said.startsWith(prefix) ? said.slice(prefix.length) : said}`);
      }
      // THE COLLISION SURFACE UNDER THE PAD IS WARMED IN SLICES, before the commit point
      // (it was the greater part of one task of half a second at the seat). The pad is fixed to its body, so the
      // disc under the craft as it was first placed is the disc under the craft that will stand there; each slice
      // evaluates `launchSliceVertices` vertices of the memo and waits for the next `advance`. The request is pending
      // meanwhile and changes nothing.
      //
      // THE SEAT WARMS NOTHING AGAIN (round 4; the app's builder saw 93 to 108 ms of this continuation in Chrome,
      // and headless it was 77 to 115 ms, of which 55 to 82 ms `warmStartSurface`). The clock runs through the
      // slices, so the craft placed at the seat's tick has ANOTHER DIRECTION BY A ROUNDING than the one first
      // placed, and the terrain authority gives a warm-up whose centre moved a disc a tenth wider: a fifth of
      // the surface again, in one piece. So the disc is made whole about ONE centre, the first placement's, and
      // the seat is made in the turn of the look that finds it whole (`warmed`: no second warm-up below).
      let warmed = false;
      if (sliced && this.frames.base(first.bodyId).hasTerrain) {
        const dirFixed = quat.rotateInv(this.frames.orientAt(first.bodyId, firstUt), v3.normalize(first.vessel.r));
        const radius = Math.max(8, structureOf(first.vessel).boundingRadius * 0.25 + 3);
        // What the craft's first read-out asks of the terrain authority about this body (the bound of the stable
        // surface BY PLACE: a field the authority builds at the first question, 12 to 17 ms in one piece, which
        // was most of the first frame with the pilot seated): asked here, in a slice of its own. A session that
        // began with nobody in it has asked it at its start for the body of its site (`initialiseEmpty`).
        if (!(await breathe())) return no(WITHDRAWN);
        this.frames.memberSurface(first.bodyId, dirFixed);
        // (`whole`: the look before this one found nothing missing, so this one was a look and no work. THE FIRST
        // LOOK EVALUATES NOTHING: the authority lists the tiles of the disc and takes its memo there, a piece of its
        // own - with the first vertices behind it, it was the largest slice of a first launch.)
        let whole = false;
        for (let look = 0; look < 1 << 20; look++) {
          if (!(await breathe())) return no(WITHDRAWN);
          const missing = this.frames.terrain.prewarmCollision(first.bodyId, dirFixed, radius, look === 0 ? 0 : this.launchSliceVertices);
          if (missing === 0 && whole) break;
          whole = missing === 0;
        }
        warmed = true;
      }
      // THE COMMIT POINT. From here the launch is answered in one piece: nothing waits, and a cancel that comes later finds no pending request.
      this.launching = null;
      // A LAUNCH FROM A SEAT IS LEAVING IT (the lead's ruling (a)): the craft the pilot sits
      // in, when it has not cleared its pad, goes back to the hangar before the new one is put down, flown or not, and
      // its pad is free (the new craft may stand where it stood). One that has cleared its pad is a ship of hers: the
      // seat is only left (U16, below). (The clock ran while the ground came in: this is the craft as it is now.)
      const seatedNow = this.seatedIn();
      const leftOnPad = seatedNow !== null ? this.standsOnItsPad(seatedNow) : null;
      if (leftOnPad !== null) this.rollBack(leftOnPad.vessel, leftOnPad.site, leftOnPad.pad);
      // A PAD IS OCCUPIED BY WHAT RESTS ON ITS MOUNT: every craft of hers there - the one she sits in too - is recovered
      // to the hangar before the new craft is put down: nothing is under the new craft. What stands beside it stays.
      for (const v of this.restingOnMount(site.id, chosen.padId)) this.recover(v, site, chosen.padId);
      // (The clock may have moved while the terrain came in: the craft is put on the pad at the tick the launch is answered at.)
      const tick = this.tick;
      const sc = scenario(utOfTick(tick));
      const placed = placeStart(defs, this.frames, sc, chosen.padId, { craftId, ids: this.ids }, tick, true);
      settleLanded(this.frames, sc, placed, tick);
      const vessel = placed.vessel;
      const name = request.name.trim();
      if (name !== '') {
        vessel.name = name;
        for (const c of vessel.crafts) if (c.craftId === craftId) c.name = name;
      }
      // The seat the pilot has is left (U16); the new craft enters the universe by value and the pilot is seated in it (U8b, on the live clock).
      if (this.seatedIn() !== null) {
        u.leave(PILOT_ACCOUNT);
        this.universeHost.settle();
      }
      const prev = this.active;
      this.universeHost.enter(vessel, placed.bodyId, tick, live, { seated: true });
      const seat = u.attach(PILOT_ACCOUNT, vessel.id);
      this.universeHost.settle();
      if (!seat.ok) {
        u.remove(vessel.id, 'rolledBack', true);
        this.universeHost.settle();
        return no(`The craft could not be seated: ${seat.reason}`);
      }
      this.roster.push(vessel);
      this.noSeat = false;
      this.left = false;
      this.seatWaits = false;
      this.carried = null;
      this.onPad.set(vessel.id, { site: site.id, pad: chosen.padId, flown: false });
      this.lastFlown.set(vessel.id, this.time.wallMs());
      this.active = vessel;
      this.view.regain();
      // THE OBJECTIVES OF THE NEW CRAFT: those of the scenario its request named (`SpawnRequest.mission`), its own
      // and fresh (nothing reached, not failed, its mission time from its own lift-off), from this seat on; a craft
      // spawned without a mission has none.
      this.mission = objectives !== null ? this.objectivesFor(objectives, craftId) : null;
      this.follow();
      // The craft starts as a session's own craft starts: the navball in the mode of where it stands, and, with a
      // mission, the mission scenario's target selected (what the launch window of the read-outs is computed for).
      if (this.hostedIsland()) {
        const body = this.frames.info(placed.bodyId);
        this.plan.resetNavball(v3.len(this.island.stateOf(vessel.id)!.r) - body.radius, body.def.navballSwitchAltitude);
      }
      if (objectives !== null && objectives.target !== null && defs.bodies[objectives.target]) this.plan.setTarget({ kind: 'body', id: objectives.target }, 0, 0);
      this.seat.sendReference();
      // (In slices the surface under the pad was made whole before the commit point, in this turn's own look.)
      if (!warmed) warmStartSurface(this.frames, placed.bodyId, vessel, this.ut);
      if (this.hostedIsland()) this.inputs.settle(vessel.id);
      if (this.view.follow()) this.touch();
      this.plan.clear();
      this.plan.patchesDirty = true;
      this.plan.stageInfoDirty = true;
      this.setWarpIndex(0, 'Launch');
      this.holding = false;
      this.warpStop = null;
      this.warpStamp = -1;
      this.mustStamp = -1;
      this.view.push({ type: 'activeVesselChanged', ut: this.ut, vesselId: vessel.id, previousVesselId: prev?.id ?? '' });
      this.say('launch', `${vessel.name} stands on ${padTitle(site, chosen.padId)}`, [vessel.id]);
      this.storesChanged();
      this.touch();
      this.flushStores();
      return { ok: true, vesselId: vessel.id, clockId: live };
    } finally {
      // (A request that was withdrawn has given its place up already: a later one may be in flight.)
      if (mine === this.spawnSeq) {
        this.spawning = false;
        this.launching = null;
        this.spawningId = null;
      }
    }
  }

  /**
   * The launch request in flight is withdrawn: its promise resolves now, refused with `reason`; what it asked
   * of the terrain authority is let go; the session may be asked for another launch at once. Nothing of it was
   * placed (a request is pending only while it waits for the ground under its pad), so no pad is held and the
   * pilot sits where it sat.
   */
  private withdraw(reason: string): void {
    const answer = this.launching;
    if (answer === null) return;
    this.spawnSeq++;
    this.spawning = false;
    this.launching = null;
    // (A request that waited between two slices for the next `advance` finds its number gone.)
    this.nextSlice();
    if (this.spawningId !== null) this.policy.drop(`vessel:${this.spawningId}`);
    this.spawningId = null;
    this.policy.drop('pad');
    answer({ ok: false, reason, alternative: null });
  }

  /**
   * The craft of vessel `vesselId` with its site and pad, when it STANDS ON ITS PAD: the session put it there and it
   * has NOT CLEARED it (`onPad`, `notePads`: the rules' `pads.clearAltitude` over the pad and `pads.clearDistance`
   * from it) - in its clamps, off them and 50 m up, or hopped and down on the pad again - flown or not; else null. What
   * its pilot leaves in this state goes back to the hangar. MEASURED HERE TOO, not only at the last control tick: the
   * line is where the craft is when it is left.
   */
  private standsOnItsPad(vesselId: string): { vessel: Vessel; site: string; pad: string } | null {
    const at = this.onPad.get(vesselId);
    const v = at ? this.roster.find((x) => x.id === vesselId) : undefined;
    if (!at || !v || this.gone.has(v) || this.view.entry(v) === null) return null;
    if (this.clearOfItsPad(v, at)) {
      this.onPad.delete(vesselId);
      this.held_.pads.invalidate();
      return null;
    }
    return { vessel: v, site: at.site, pad: at.pad };
  }

  /** A craft that stands on its pad goes back to the hangar (9.4: removed without debris, the pad free, said by `padReleased` 'rolledBack'). */
  private rollBack(vessel: Vessel, siteId: string, padId: string): void {
    this.directory.remove(vessel.id, 'rolledBack', true);
    this.universeHost.settle();
    this.onPad.delete(vessel.id);
    this.view.push({ type: 'padReleased', ut: this.ut, vesselId: vessel.id, siteId, padId, reason: 'rolledBack' });
  }

  /**
   * A PAD IS OCCUPIED BY WHAT RESTS ON IT, NOT BY ITS HISTORY: the craft of hers AT REST on the mount of `siteId/padId`
   * (within its `mountRadius`), whichever pad they left, or none, that stand on no pad of their own (`onPad`: that one is
   * the pad's by its seat), in roster order. Debris does not count here.
   */
  private restingOnMount(siteId: string, padId: string): Vessel[] {
    const point = this.directory.padPoints().get(`${siteId}/${padId}`);
    if (!point) return [];
    const out: Vessel[] = [];
    for (const v of this.roster) {
      if (this.gone.has(v) || this.onPad.has(v.id) || this.view.entry(v) === null) continue;
      const rec = this.directory.vessels.get(v.id);
      if (!rec || rec.status === 'tombstone' || !rec.landed || rec.bodyId !== point.bodyId) continue;
      if ((rec.kind !== 'ship' && rec.kind !== 'assembly') || !rec.crafts.some((c) => c.ownerId === PILOT_ACCOUNT)) continue;
      const c = Math.sin(rec.x) * Math.sin(point.latitude) + Math.cos(rec.x) * Math.cos(point.latitude) * Math.cos(rec.y - point.longitude);
      if (Math.acos(Math.max(-1, Math.min(1, c))) * this.system.body(point.bodyId).radius <= point.mountRadius) out.push(v);
    }
    return out;
  }

  /**
   * A craft of hers at rest on the mount of the pad a launch is seated on is RECOVERED first: to the hangar by the path a
   * roll-back takes (removed without debris; `vesselRemoved` 'recovered'), the pad made safe in the same turn
   * (`padReleased` 'safed'), and the feed says so.
   */
  private recover(vessel: Vessel, site: LaunchSiteDef, padId: string): void {
    const name = vessel.name;
    this.directory.remove(vessel.id, 'recovered', true);
    this.universeHost.settle();
    this.view.push({ type: 'padReleased', ut: this.ut, vesselId: vessel.id, siteId: site.id, padId, reason: 'safed' });
    this.say('removed', `${name} rested on ${padTitle(site, padId)}: it was recovered to the hangar for the next launch`, [vessel.id]);
  }

  // --------------------------------------------------------------------------------------------- time

  /**
   * The time requests of `PlayerCommands` (U6 to U9) in a universe of one. The session owns up-time (D27), so a
   * request is carried out on the session's own clock: `warpTo` runs it at the highest rate its situation
   * admits and stops at the tick; `jump` takes a quiescent craft to a later tick on rails in one call, and is
   * refused, with the latest clean tick as the alternative (`TimeView.offers`), when an event lies before it;
   * `hold` stops the clock (rate 0) while the craft is quiescent. What needs another pilot is refused: there
   * is none.
   */
  private timeCommands(): Pick<PlayerCommands, 'warpTo' | 'jump' | 'hold' | 'link' | 'unlink' | 'follow' | 'meet' | 'replyProposal' | 'askAdvance'> {
    const whyNot = (): string => this.ladder.limitedBy ?? 'Cannot warp on rails while under acceleration, in an atmosphere or near terrain';
    return {
      warpTo: (tick: number): CommandResult => {
        if (!Number.isFinite(tick) || !(tick > this.tick)) return refused('The tick is not ahead of the clock');
        this.holding = false;
        this.warpStop = Math.ceil(tick);
        this.ensurePatches();
        this.warpStamp = -1;
        this.refreshWarp();
        if (this.ladder.max > this.ladder.index) this.setWarpIndex(this.ladder.max, null);
        this.warpStamp = -1;
        return OK;
      },
      jump: (to: { tick: number } | { clockId: string }): CommandResult => {
        if ('clockId' in to) return to.clockId === this.directory.live.id ? OK : refused('Practice has one clock, the live clock');
        const target = Math.ceil(to.tick);
        if (!Number.isFinite(target) || !(target > this.tick)) return refused('The tick is not ahead of the clock');
        // (A held clock answers with the sentence the time strip shows: the refusal of the terrain authority when there is one.)
        const heldFor = this.heldFor();
        if (heldFor !== null) return refused(heldFor);
        this.refresh();
        if (this.mustIntegrate()) return refused(`Cannot jump: the craft is not quiescent (${whyNot()})`);
        // U8: no event of the craft or of anything the clock paces may lie before the arrival; the alternative is the latest clean tick.
        // (The events of the pilot's craft and of the session's islands, and the entry of a ship the clock paces outside them.)
        const run = this.far.nextRunTick();
        const event = Math.min(this.nextEventUt, Number.isFinite(run) ? utOfTick(run) : Infinity);
        if (event < utOfTick(target)) {
          const clean = Math.floor(event * TICKS_PER_SECOND) - Math.round(this.rules.time.jumpAlternativeLead * TICKS_PER_SECOND);
          this.jumpOffer = clean > this.tick ? { kind: 'jump', toTick: clean, toClockId: null, vesselId: null, inPhase: false, label: 'Jump to just before the next event' } : null;
          this.touch();
          return refused(`Cannot jump past an event ${(event - this.ut).toFixed(0)} s ahead${clean > this.tick ? `: the latest clean tick is ${clean}` : ''}`);
        }
        this.holding = false;
        for (let guard = 0; guard < 1024 && this.tick < target; guard++) {
          const before = this.tick;
          this.advanceRailsToTick(target);
          if (this.tick === before) break;
        }
        this.flushStores();
        return this.tick >= target ? OK : refused(`The jump stopped ${((target - this.tick) / TICKS_PER_SECOND).toFixed(1)} s short: ${whyNot()}`);
      },
      hold: (on: boolean): CommandResult => {
        if (!on) {
          this.holding = false;
          this.touch();
          return OK;
        }
        this.refresh();
        if (this.mustIntegrate()) return refused(`Cannot hold: the craft is not quiescent (${whyNot()})`);
        this.holding = true;
        this.setWarpIndex(0, 'Hold');
        this.touch();
        return OK;
      },
      link: () => refused(NOBODY_ELSE),
      unlink: () => refused(NOBODY_ELSE),
      follow: (accountId: string | null) => (accountId === null ? OK : refused(NOBODY_ELSE)),
      meet: () => refused(NOBODY_ELSE),
      replyProposal: () => refused('No proposal is open: Practice has one pilot'),
      askAdvance: () => refused(NOBODY_ELSE),
    };
  }

  /** After a debug mutator: the pilot's island may have been made anew, and everything the view derived of the old state is void. */
  private afterDebug(): void {
    this.follow();
    if (this.view.present && this.hostedIsland()) {
      this.seat.sendReference();
      if (this.view.follow()) this.touch();
    }
    this.far.stampAges(this.tick);
    this.plan.patchesDirty = true;
    this.warpStamp = -1;
    this.mustStamp = -1;
    this.touch();
  }

  /**
   * The debug mutators (`SessionDebug`: tests and scenario capture; every call counts as a cheat). The teleport
   * and the time jump are the universe's (`src/universe/sessionSupport.ts`): the row of the directory, the
   * island record, the island and the far set move with the vessel, and the live clock's mapping with the
   * clock. They exist in an in-process universe only: the universe refuses them unless the caller owns the
   * time it runs on and is alone in it, and a network session has no `debug` at all.
   */
  private makeDebug(): SessionDebug {
    return {
      setVesselState: (vesselId: string, bodyId: string, r: Vec3, v: Vec3): void => {
        const vessel = this.roster.find((x) => x.id === vesselId && this.view.entry(x) !== null);
        if (!vessel || !this.defs.bodies[bodyId] || !v3.isFinite(r) || !v3.isFinite(v)) throw new Error('debug.setVesselState: unknown vessel or body, or a state that is not finite');
        debugSetVesselState(this.universeHost, this.time, this.tick, vesselId, bodyId, r, v);
        this.cheatCounter++;
        this.afterDebug();
      },
      setResource: (vesselId: string, partInstanceId: string, resource: string, kg: number): void => {
        const vessel = this.roster.find((x) => x.id === vesselId && this.view.entry(x) !== null);
        const part = vessel?.parts.find((p) => p.instanceId === partInstanceId);
        const k = part ? (part.def.resources ?? []).findIndex((x) => x.resource === resource) : -1;
        if (!vessel || !part || k < 0 || !Number.isFinite(kg) || kg < 0) throw new Error('debug.setResource: unknown vessel, part or resource');
        this.cheatCounter++;
        part.resources[k] = kg;
        this.plan.stageInfoDirty = true;
        this.touch();
      },
      setUt: (ut: number): void => {
        if (!Number.isFinite(ut)) throw new Error('debug.setUt: invalid time');
        // The clock stays on the tick grid: the time is set to the whole tick nearest to the request.
        const tick = nearestTick(ut);
        const from = this.ut;
        debugSetTick(this.universeHost, this.time, this.tick, tick);
        this.cheatCounter++;
        this.clockTick = tick;
        // The plan moves with the clock.
        for (const n of this.plan.nodes) n.ut += utOfTick(tick) - from;
        this.afterDebug();
      },
    };
  }
}
