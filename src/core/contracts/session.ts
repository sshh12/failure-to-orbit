/**
 * The session: what the app, the pilots, the labs and the tests hold of a universe.
 *
 *   FlightSession   the common contract. Two implementations:
 *   LocalSession      an in-process universe (src/session, headless): the headless mission, every lab, the
 *                     calibration benchmark, offline practice. `createSession(defs, scenarioId, { terrain })`
 *                     in src/session returns it.
 *   NetSession        the network replica with prediction (src/client), the same FlightSession over a gateway.
 *
 * What only the in-process universe can do (steps, debug mutators, the state hash) is `LocalSession`'s own; the
 * app, its map and its panels hold a `FlightSession`.
 */
import type { ConicElements } from '../math/conic';
import type { Vec3 } from '../math/vec3';
import type { Access } from './assembly';
import type { ActionArg, Controls } from './control';
import type { ControlInputs, CommandResult, PlayerCommands } from './controls';
import type { BodyId, DefLibrary, ScenarioDef, SiteId, VehicleId } from './defs';
import type { AccountId, OwnerId } from './ids';
import type { AssemblyView, BoardAccess, CensusEntry, FeedEvent, LaunchDelay, LinkState, LobbySummary, MovedShip, PadClass, PadState, PresenceSummary, Prompt, RemovedShip, RosterEntry, SharedShip, ShipRecord, TargetRef, UniverseRules } from './net';
import type { Marker, Patch, SimSnapshot } from './sim';
import type { TerrainRefusal } from './terrain';
import type { Crew, EnterRequest, LoadRequest } from './things';
import type { CrewsMessage, EnteredMessage, ManageMessage } from './wire';

// ------------------------------------------------------------------------------------------------ stores

/**
 * A client-side replica of something the directory publishes. `get()` returns the current value (the same
 * object until it changes); `version` increases with every change, so a panel redraws only when it moved.
 */
export interface Store<T> {
  get(): T;
  readonly version: number;
  /** Calls `listener` after every change; returns the function that removes it. */
  subscribe(listener: () => void): () => void;
}

/** The crews the player is in and those that ask them in, as the server last said it. */
export interface CrewsState {
  me: AccountId;
  mine: readonly Crew[];
  invited: CrewsMessage['invited'];
  /** What the people in them are called, as far as it is known yet. */
  names: ReadonlyMap<AccountId, string>;
}

/**
 * The stores the DOM panels, the map and the menu read. A `LocalSession` fills
 * them from its in-process directory; a `NetSession` from the socket and the public documents.
 */
export interface ClientStores {
  /** Objects of the subscribed spheres of influence plus the pilot's relevant set, by vessel id. */
  census: Store<ReadonlyMap<string, CensusEntry>>;
  /** Pads of the subscribed sites. */
  pads: Store<readonly PadState[]>;
  /** The account's ships (My Ships). */
  ships: Store<readonly ShipRecord[]>;
  /**
   * The ships of the account that ended, or stopped being its own, WHILE THE PLAYER WAS NOT ABOARD
   * (`RemovedShip` of the wire: `ShipsMessage.removed`): oldest first, at most
   * `WIRE_CONSTANTS.removedShipsMax`. The menu words each line from the reason and the wall time (My Ships).
   * WHO FILLS IT: a `NetSession` from every `ships` message that carries `removed` (a message without it
   * keeps what the store has; the gateway states it in the first `ships` of a session); a `LocalSession`
   * from its in-process directory (`Universe.removedWhileAway`). It is EMPTIED WHEN THE SESSION THAT WAS
   * SHOWN IT ENDS; what was added during a session is stated to the next one as well.
   */
  removedShips?: Store<readonly RemovedShip[]>;
  /**
   * What the range MOVED of the account's craft WHILE IT HAD NO SESSION, as a returning owner is shown it
   * (`MovedShip` of the wire, protocol 6: `ShipsMessage.moved`): the twin of
   * `removedShips`, oldest first, at most `WIRE_CONSTANTS.removedShipsMax`; empty when nothing was moved.
   * NOTHING WAS REMOVED: every craft named here is still in `ships`, where the range put it. The menu words
   * each line from the distance and the wall time (My Ships: "The range moved NAME 57 m to clear another
   * craft (date)").
   * WHO FILLS IT: a `NetSession` from every `ships` message that carries `moved` (a message without it
   * keeps what the store has; the universe states it in the first `ships` of a session and until that
   * session ends); a `LocalSession` from its in-process directory (`Universe.movedWhileAway`, which answers
   * NEWEST first: the store holds it as the wire states it, oldest first and none older than
   * `UniverseRules.expiry.accountRetention`). It is EMPTIED WHEN THE SESSION THAT WAS SHOWN IT ENDS: the
   * next session is told only what was moved after that.
   */
  movedShips?: Store<readonly MovedShip[]>;
  /** What the account may fly through its crews; absent: a session without crews. */
  sharedShips?: Store<readonly SharedShip[]>;
  /** Ship slots of the account that are taken (`ShipsMessage.slots`); absent: a session that counts none. */
  shipSlots?: Store<number>;
  /** Null until the server has said it; absent: a session without crews. */
  crews?: Store<CrewsState | null>;
  /** The assembly the pilot is aboard; null when the vessel is a single craft. */
  assembly: Store<AssemblyView | null>;
  /** The other pilots who are online. */
  roster: Store<readonly RosterEntry[]>;
  /** The rules document in force. */
  rules: Store<UniverseRules>;
  /** Lobbies and who is where (title, hub). */
  presence: Store<{ lobbies: readonly LobbySummary[]; summary: PresenceSummary }>;
  /** Feed ticker and ops log, newest last. */
  feed: Store<readonly FeedEvent[]>;
  /** Open prompt cards, oldest first. */
  prompts: Store<readonly Prompt[]>;
  /** The state of the link to the universe. */
  link: Store<LinkState>;
  /**
   * The session's launch request that is waiting for a pad, or null (`LaunchQueueEntry`). A new value
   * whenever the place or the estimate changes; null again when the request has ended. In a `LocalSession` it
   * holds an entry only while a launch waits for a pad one of the session's own flown craft stands on (see
   * `LaunchQueueEntry`, the last paragraph).
   */
  launchQueue: Store<LaunchQueueEntry | null>;
}

// ---------------------------------------------------------------------------------------------- universe

/** A launch slot: now on the live clock, a cohort bucket, or a friend's clock. */
export type SpawnSlot = { kind: 'live' } | { kind: 'cohort'; tick: number } | { kind: 'clock'; clockId: string };

export interface SpawnRequest {
  vehicleId: VehicleId;
  site: SiteId;
  pad: string;
  slot: SpawnSlot;
  /** Name of the new craft. */
  name: string;
  /** Whose it is to be, the account's or one of its crews'; absent: the account's. */
  owner?: OwnerId;
  /** What its owner lets others do with it; absent: as its definition says. */
  access?: Access;
  /** What goes up in its bays, each a craft of its own. */
  load?: LoadRequest[];
  /**
   * The id of a scenario whose objectives - milestones and failure rules - apply to the spawned craft from its
   * seat on; a network session ignores it today. (A `LocalSession`: the objectives are that craft's own and
   * start with nothing reached, for every such spawn; `SimSnapshot.milestones` and `mission` state them while
   * the pilot sits in that craft. An id the library does not have is refused. Absent = the craft has none.)
   */
  mission?: string;
}

/** Answer to a spawn or an attach. A refusal names the reason and, where one exists, an alternative. */
export type SeatResult =
  | { ok: true; vesselId: string; clockId: string | null }
  | { ok: false; reason: string; alternative: { site: SiteId; pad: string; slot: SpawnSlot } | { clockId: string } | null };

/**
 * THE VISIBLE LAUNCH QUEUE (user decision of 2026-11-13). When every slot that a
 * pad of the vehicle's class offers at the requested time is taken, the spawn is neither refused nor moved
 * silently to another clock: the request WAITS, and the player sees their place and an honest wait.
 *
 * How it reaches the app. `UniverseCommands.spawn` stays one promise that resolves once, with a
 * `SeatResult`: while the request waits, the promise is pending and `ClientStores.launchQueue` holds this
 * entry. The store gets a new entry whenever the directory states a new place or a new estimate (the wire's
 * `spawnQueued`), and null when the request has ended, in one of three ways:
 *   seated     the promise resolves `{ ok: true, ... }` and the transit begins, as for a spawn that never waited;
 *   refused    the promise resolves `{ ok: false, reason, alternative }` (the pad was withdrawn, the rules changed,
 *              the vehicle no longer fits);
 *   withdrawn  the player called `UniverseCommands.cancelSpawn()`: the promise resolves
 *              `{ ok: false, reason, alternative: null }` with a reason that says the player withdrew the
 *              request.
 * Choosing another offer while waiting (a cohort slot, another site, a friend's clock: the menu keeps
 * offering them beside the queue) is withdrawing the request and spawning again.
 *
 * What `cancelSpawn` withdraws (lead decision of 2026-11-30). ANY pending spawn of
 * the session: one that waits in the queue, and one that is out and NOT YET ANSWERED (it has no entry
 * here: the directory has not decided, or its answer is on the way). Either way the pending promise
 * resolves as "withdrawn" above, `launchQueue` is null afterwards, and no answer to the withdrawn request
 * reaches a later one (the wire's `spawnCancel` has this meaning). A cancel that LOSES THE RACE against a
 * seat does not undo the seat: the spawn resolves `{ ok: true, ... }`, `cancelSpawn` answers `{ ok: false,
 * reason }` (the session had no pending spawn when it arrived), and the session holds the pad as after
 * any seat (see `UniverseCommands.spawn` for how long).
 *
 * Whose it is. The place belongs to the SESSION, and a session has at most one spawn in flight. A reconnect
 * inside the grace resumes the session with its place: while `ClientStores.link` is 'reconnecting' the store
 * keeps the last entry (it may be stale, and the link's state says so), and after the resume the directory
 * states the place again. A session lost past the grace loses its place: the promise resolves refused. A
 * second tab or device that attaches to the account TAKES THE SESSION OVER (`link.state` 'takenOver' on the
 * first): it is a new session and does not inherit the waiting request; the first tab's promise resolves
 * refused, and the new tab's `launchQueue` is null until it asks for a launch itself.
 *
 * A `LocalSession` (Practice, the labs, the headless mission, the menu's local universe) has its own pads, and
 * A SPAWN IS SEATED ON THE PAD THAT WAS ASKED, NEVER ON ANOTHER (lead decision of 2026-12-03). A free pad: the
 * spawn is answered as soon as the ground under it is in memory (at once where it is, after a fetch of tiles
 * in a browser); a caller whose frames must not stall asks its session for A LAUNCH IN SLICES
 * (`launchSliceVertices` of src/session's options: the craft's place is then prepared one slice of work per
 * call of `advance`, a count of work and never a time, and the spawn is answered from the `advance` that
 * finishes it). A pad one of the session's own FLOWN craft stands on: the request waits here, place 1, with
 * `reason` 'padOccupied' and, as `etaSeconds` and as the reason's seconds, the time until that craft's stay
 * ends (`UniverseRules.pads.maxStay`, counted from the session's first flight to it); it is seated when the
 * pad is free (the craft lifted off, was lost or abandoned, or its stay ended and it was rolled back, said by
 * `padReleased` 'rolledBack'). A craft that was never flown holds no pad against a launch: it is rolled back
 * when that launch is seated. The spawn is pending through both waits and `cancelSpawn` withdraws it; with no
 * spawn pending `cancelSpawn` reports that nothing waits.
 */
export interface LaunchQueueEntry {
  /** The request that waits, as `spawn` was given it. */
  request: SpawnRequest;
  /** The pad class the vehicle needs (`UniverseRules.pads.classLimits`): the queue is of the requests for pads of that class. */
  padClass: PadClass;
  /** Place in the queue: 1 = next. */
  position: number;
  /**
   * Estimated wait until a pad of the class is free for this request, s, from the pad timetable (the
   * scheduler of ARCHITECTURE 5.9). An estimate: it can grow as well as shrink, and the menu shows it as one.
   */
  etaSeconds: number;
  /**
   * Why the estimate is longer than the timetable's plain plan: a kind and the seconds it adds (`LaunchDelay`
   * of the wire contract; lead decision F12 of 2026-12-01). The menu puts it
   * into words ("The craft on the pad is still there: up to 140 s more"); the session hands over no sentence.
   * Null or absent while the estimate is the planned one; whenever the estimate has grown, it is stated.
   */
  reason?: LaunchDelay | null;
}

/** What the session asks the directory to keep it informed about (ARCHITECTURE 13.3 `Subscribe`, 14). */
export interface Subscriptions {
  /** Spheres of influence whose public census the map shows. */
  censusBodies?: BodyId[];
  /** Distance tier of the relevant set around the pilot, m. */
  relevantDistance?: number;
  /** Sites whose pads are watched. */
  padSites?: SiteId[];
  /** The vessel whose committed worldline is wanted (the target, for echoes and the map), null = none. */
  worldlineOf?: string | null;
}

/** A vehicle to stand ready (`UniverseCommands.prepare`). */
export interface PrepareVehicleRequest {
  vehicleId: string;
  site: SiteId;
  pad: string | null;
  name: string;
  access: BoardAccess;
}

/** Every way into the world but a launch. */
export type StandRequest = Exclude<EnterRequest, { kind: 'craft' }>;

/** One act on a crew; `crew` null with a name: a new one. */
export type CrewAsk = Omit<Extract<ManageMessage['ask'], { kind: 'crew' }>, 'kind'>;

/**
 * Everything a player does to the universe from outside the seat: spawn, attach,
 * detach, subscriptions, rename, abandon. What a pilot does from the seat is `PlayerCommands`.
 */
export interface UniverseCommands {
  /**
   * Launch a vehicle from a pad at a slot; resolves when the directory has answered. When the pads of the
   * vehicle's class are full the request waits in the visible launch queue (`LaunchQueueEntry`,
   * `ClientStores.launchQueue`) and the promise stays pending until it is seated, refused or withdrawn.
   *
   * HOW LONG A SEAT IS HELD (lead decision of 2026-11-30). A seated craft that the
   * session has NOT FLOWN TO is held on its pad for `UniverseRules.pads.reservationHold` (the hold "through
   * briefing and transit"), counted from the seat. When that ends with the craft unflown, the directory
   * rolls the craft back to the hangar, frees the pad, and tells the session (a `padReleased` event with
   * the reason 'rolledBack', which the menu shows as it shows every roll-back). The session gives the pad
   * up earlier with `detach()`. `UniverseRules.pads.maxStay` starts only when the session has flown to
   * the craft: a pad held five minutes for a player who is in another screen would cost two launches of
   * the complex's 600 an hour.
   */
  spawn(request: SpawnRequest): Promise<SeatResult>;
  /**
   * Withdraw the session's pending spawn, whether it waits in the launch queue or is not yet answered
   * (`LaunchQueueEntry`, "What `cancelSpawn` withdraws"): the pending `spawn` resolves `{ ok: false, reason,
   * alternative: null }` with a reason that says the player withdrew it, and `ClientStores.launchQueue` is
   * null afterwards. `{ ok: false, reason }` ONLY when the session has no pending spawn: nothing was asked,
   * or the request was seated or refused before the cancel arrived (a seat that won the race stands; the
   * pad is given up with `detach()`). A `LocalSession`'s spawn is pending while it waits for its pad and while the
   * ground under the pad is on its way from the tiles (a fetch, in a browser): withdrawn then, nothing was
   * placed, no pad is held and the pilot keeps the seat it had. A WITHDRAWN SPAWN CHANGES NOTHING: a craft the
   * session had spawned before and never flew to still stands on its pad, with the pilot in it if she sat
   * there. A `LocalSession` rolls such a craft back (`padReleased` 'rolledBack') only when the NEXT spawn is
   * SEATED, never when it is asked.
   */
  cancelSpawn(): Promise<CommandResult>;
  /** Take the seat of one of the account's craft. `clockId` is honoured only as rule U8b allows. */
  attach(vesselId: string, clockId?: string): Promise<SeatResult>;
  /**
   * Come into the world on foot, or into a seat, as the request says; a launch is `spawn`. With `craft` null in the answer the player
   * stands there and has no craft.
   */
  enter(request: StandRequest): Promise<EnteredMessage['result']>;
  /** Leave the seat, or the world for whoever is on foot (the flight menu states what then happens to the craft, U16). */
  detach(): Promise<CommandResult>;
  /** Replace the given parts of the session's subscriptions; absent keys keep their value. */
  subscribe(change: Subscriptions): void;
  rename(craftId: string, name: string): Promise<CommandResult>;
  /**
   * Give up a craft: it goes out of the universe. A docked craft stays part of its assembly, and one that somebody else sits in
   * stays where it is: nobody's, both of them. A vehicle on its pad goes back to the hangar.
   */
  abandon(craftId: string): Promise<CommandResult>;
  /**
   * Have a vehicle stood ready on a pad with nobody aboard, for whoever `access` names; `pad` null: whichever is free. It
   * is taken with `attach`, and sent back to the hangar with `abandon`. How many and for how long: `UniverseRules.pads`,
   * the `prepared…` values.
   */
  prepare(request: PrepareVehicleRequest): Promise<CommandResult>;
  crew(ask: CrewAsk): Promise<CommandResult>;
  /** Give a craft to a crew the player is in, or keep it for themselves again. */
  give(craftId: string, owner: OwnerId): Promise<CommandResult>;
  /** Say one of `QUICK_PHRASES` to a pilot, or to everybody (null). The sender hears it too, as a line of the feed: that is how it knows it was said. */
  quick(phrase: string, toAccountId: string | null): void;
}

// ---------------------------------------------------------------------------------------------- planning

/** Key of a planning result: the same key always gives the same answer, so results are cached by it. */
export interface PlanningKey {
  vesselId: string;
  /** `VesselSnapshot.revision` of the vessel the plan is for (changes when its orbit or its nodes change). */
  vesselRevision: number;
  target: TargetRef | null;
  /** `CensusEntry.revision` of the target (0 for a body). */
  targetRevision: number;
}

/** A closest approach between the planned trajectory and a target, as a pair of markers across SOI changes. */
export interface ClosestApproach {
  ut: number;
  /** Separation, m, and relative speed, m/s, at that time. */
  distance: number;
  relSpeed: number;
  /** Where each is then: sphere of influence and BCI position. */
  self: { bodyId: BodyId; r: Vec3 };
  target: { bodyId: BodyId; r: Vec3 };
  /** True when the target's part of the pair lies on its forecast (after its head), not on committed history. */
  onForecast: boolean;
}

/** Relative motion about a target in the target's local-vertical frame (radial out, along track, cross track), m. */
export interface ProximityPlot {
  /** Sample times and positions; `samples[i]` is at `ut0 + i x step`. */
  ut0: number;
  step: number;
  samples: { radial: number; along: number; cross: number }[];
  /** Index of the closest sample. */
  closestIndex: number;
}

/** A launch opportunity toward a target from a site. */
export interface LaunchWindow {
  /** Time of the plane crossing at the pad, the launch azimuth for it (deg, compass), and the plane's relative inclination when launched then, rad. */
  ut: number;
  azimuthDeg: number;
  relativeInclination: number;
  /** Phase angle of the target at that time, rad (interplanetary and rendezvous planning). */
  phaseAngle: number;
}

/**
 * Every call of the service is keyed by the revisions of what it depends on: the vessel's
 * and the target's in `PlanningKey`, and for the two calls that take no vessel the target's revision as an
 * argument (`CensusEntry.revision`; 0 for a body, whose ephemeris never changes). The same arguments always
 * give the same answer, which is what lets a provider cache and the API endpoint share results.
 *
 * Planning as a service with three providers: in process (`LocalSession`, tests, bots), a
 * planning worker in the browser, and the API endpoint, all running the same pure functions of
 * src/sim/orbit and src/sim/nav. Every call is asynchronous and keyed by vessel and target revision, so the
 * map and the HUD never import the simulation and never block a frame. A call whose key is superseded
 * before it resolves may reject with an `Error` whose `name` is 'PlanningSuperseded'.
 */
export interface PlanningService {
  /** Patches of a vessel from its state and nodes: what `SimSnapshot.patches` holds for the active vessel, for any vessel of the relevant set. */
  predictPatches(key: PlanningKey, opts?: { maxPatches?: number; includeNodes?: boolean }): Promise<{ current: Patch[]; planned: Patch[] }>;
  /** The next closest approaches (at most `count`, default 3) between the vessel's planned trajectory and the target's chain. */
  closestApproaches(key: PlanningKey, opts?: { count?: number; horizon?: number }): Promise<ClosestApproach[]>;
  /** Relative motion about the target over `duration` seconds from `fromUt` in `samples` steps. */
  proximityPlot(key: PlanningKey, fromUt: number, duration: number, samples: number): Promise<ProximityPlot>;
  /** Launch opportunities from a pad toward the target (at its `targetRevision`) between two times. */
  launchWindows(site: SiteId, pad: string, target: TargetRef, targetRevision: number, fromUt: number, toUt: number): Promise<LaunchWindow[]>;
  /** Markers (apsides, nodes against the target's plane, SOI events) of one conic, for a vessel that is not the active one. */
  describeConic(bodyId: BodyId, conic: ConicElements, fromUt: number, toUt: number, target: TargetRef | null, targetRevision: number): Promise<Marker[]>;
}

// ----------------------------------------------------------------------------------------------- session

/**
 * What flies: the simulation half of a session, all a pilot or a lab's stand-in needs. One frame of the app:
 * `setControls(inputs)`; `advance(realDt, onControlTick)`; `snapshot()` once, handed to renderer, audio, HUD
 * and map.
 */
export interface SimSession {
  readonly defs: DefLibrary;
  /**
   * Advance by a real-time frame delta (s), honouring the clock's rate. Real time is accumulated and consumed
   * in whole PHYSICS_DT steps (the remainder carries over and drives the interpolation in snapshot()), so the
   * presented motion is uniform at 60, 120, 144 or 240 Hz alike. On rails the advance is an exact Kepler
   * step. `onControlTick`, when given, is invoked before every CONTROL_TICK_STEPS-th physics step and before
   * each rails advance; inside it a pilot may call peek(), setControls() and commands. This gives a scripted
   * pilot the same 30 Hz (sim time) cadence in the browser as in the headless loop.
   */
  advance(realDt: number, onControlTick?: () => void): void;
  setControls(inputs: ControlInputs): void;
  /**
   * What the hands do at the place the player has, in the numbers of its profile: on foot (`UniverseRules.person.profile`) or at a
   * station (`ViewerSnapshot.station`). They stay so until something else is said. At a station they go before `setControls`; numbers
   * of another profile than the place's do nothing, and count when the player comes to a place that has it. Null: no hands of this kind.
   */
  setHands(hands: Controls | null): void;
  /** An action of the place the player has, by its id in the profile: `use` on foot with what an `Offer` says, a switch at a station. */
  act(action: string, arg?: ActionArg): CommandResult;
  /** Flight, target, time, port, helm and transfer commands: everything a pilot does from the seat. */
  readonly commands: PlayerCommands;
  /**
   * Build a snapshot for presentation and DRAIN the event queue into it. Called exactly once per presented
   * frame by the app loop; the same object is handed to renderer, audio, HUD and map. Poses are interpolated
   * to the presentation time (see SimSnapshot.ut).
   */
  snapshot(): SimSnapshot;
  /**
   * The true state at simUt, never interpolated (ut === simUt), leaving the event queue untouched (`events`
   * lists what is pending). For pilots, tests and the headless runner.
   */
  peek(): SimSnapshot;
  /**
   * Resolves when `snapshot()`, `peek()` and `advance()` may be called. In process: the ground under every vessel of
   * the scenario is resident. Over a gateway: the pilot has a seat and its island has arrived; until then there is
   * nothing to show, and those calls throw.
   */
  readonly ready: Promise<void>;
  /**
   * Null when the session waits for no terrain request; otherwise a promise for the requests in flight.
   * Asking may itself ask the terrain authority for what the session needs now. A request may be REFUSED:
   * the promise then stays open or settles with the ground still missing (either is allowed), so ask
   * `terrainRefusal()` after every call of this, before awaiting and before going on.
   */
  terrainPending(): Promise<void> | null;
  /**
   * True while the clock may not move: the session needs ground that is not in memory yet (the body of an
   * away world a vessel is within reach of, the disc under one). `advance` then does nothing.
   */
  readonly held: boolean;
  /**
   * The terrain authority REFUSED, for its byte budget, ground the clock is held for; null = none. A read: it asks
   * for nothing and changes nothing. While it is non-null the clock stays held whatever `terrainPending()` answers
   * (the terrain protocol of `LocalSession`).
   */
  terrainRefusal(): TerrainRefusal | null;
  /**
   * Ends the session for good: every terrain hold, timer, worker and storage handle of the session is
   * released; idempotent. After it `snapshot`, `peek`, `step`, `advance`, `setControls` and every command
   * throw 'the session was disposed'. Whoever replaces a session calls it first: a session that was not
   * disposed keeps its terrain, and the next session's `ready` may be refused for it.
   */
  dispose(): void;
}

/** What the app, its map and its panels hold: a flight and the universe around it (`LocalUniverse`, `NetSession`). */
export interface FlightSession extends SimSession {
  /** Spawn, attach, detach, subscriptions, rename, abandon. */
  readonly universe: UniverseCommands;
  /** Census, pads, ships, assembly, roster, rules, presence, feed, prompts, link state. */
  readonly stores: ClientStores;
  /** Patch prediction, closest approaches, proximity plot, launch windows. */
  readonly planning: PlanningService;
}

/** Debug-only mutators. Every call increments cheatCounter. Never used by mission tests or pilots; they exist only in a LocalSession. */
export interface SessionDebug {
  setVesselState(vesselId: string, bodyId: string, r: Vec3, v: Vec3): void;
  setResource(vesselId: string, partInstanceId: string, resource: string, kg: number): void;
  setUt(ut: number): void;
}

/**
 * The in-process session (implemented by src/session; faked by src/core/fakes for UI development).
 * Deterministic: same scenario + same sequence of calls => bit-identical state, PROVIDED the caller follows
 * the terrain protocol below.
 *
 * Terrain protocol. Terrain tiles load asynchronously, yet every method here is synchronous. The session
 * asks the TerrainProvider for data only from deterministic triggers evaluated at step boundaries (altitude
 * thresholds, the predicted impact point, scenario start) - never from wall-clock time. While such a request
 * is outstanding, terrainPending() returns a promise. A caller that needs reproducible results (the headless
 * runner, mission tests, replays) must `await session.ready` once and then `await session.terrainPending()`
 * whenever it is non-null BEFORE the next step()/advanceRails()/advance(); the state hash is defined only
 * under that rule. The browser loop does not wait: it keeps rendering and relies on the rule that warp is
 * clamped to 1x below 300 m radar altitude until final data is resident.
 *
 * A REFUSED LOAD NEVER COMES IN BY WAITING. The terrain authority may refuse a load for its byte budget (the
 * body of an away world beside what is held already). The session then holds its clock (`held`: a step or
 * an advance does nothing) until the ground is in, which in a session of one caller is never. What
 * `terrainPending()` does meanwhile is NOT part of the contract: its promise may stay open, or settle at the
 * refusal with the clock still held. So the rule for a caller that awaits is: ASK `terrainRefusal()` AFTER
 * EVERY CALL OF `terrainPending()`, before the promise is awaited and before a null is taken to mean that
 * the session can move, and end the run with the refusal's sentence (`terrainRefusalText`, terrain.ts) when
 * there is one (`awaitSessionTerrain` of src/pilot/runner.ts is that loop; the headless runner stops with
 * the reason 'terrainRefused'). `ready` rejects with the same sentence when the start itself is refused. The
 * browser loop does not wait and resumes by itself when memory comes free; the player is told by the
 * snapshot: `time.limitedBy` of kind 'held' carries the sentence, and the flight HUD shows it in the time
 * strip.
 */
export interface LocalSession extends SimSession, Partial<Pick<FlightSession, 'universe' | 'stores' | 'planning'>> {
  /** The scenario this session was created from: the spawn recipe and, optionally, the objectives of its craft. */
  readonly scenario: ScenarioDef;
  /** Exactly one PHYSICS_DT step of integrated time (headless harness). */
  step(): void;
  /**
   * Rails advance toward `targetUt` (headless harness). The state lands on a whole tick: the first tick at
   * or after `targetUt`, or the first tick at or after the next event when that comes earlier (the event is
   * processed at its own instant inside that tick). Returns the ut reached, which is the ut of that tick:
   * at or after `targetUt` by less than one tick unless an event came first, and never an instant between
   * two ticks. A `targetUt` at or before the present ut does nothing and returns the present ut.
   */
  advanceRails(targetUt: number): number;
  /** True when the next advance must integrate forces (burn, atmosphere, contact...). */
  readonly needsIntegration: boolean;
  /** UT of the next event that limits warp (SOI change, atmosphere entry, node lead time...). */
  readonly nextEventUt: number;
  /** Non-zero means a debug mutator was used: the run is void as a mission proof. */
  readonly cheatCounter: number;
  /** Hash of the complete dynamic state (golden-run determinism check). */
  stateHash(): string;
  readonly debug: SessionDebug;
}

/** The in-process session over a whole universe (`createSession` of src/session): practice, the menu's scene, the headless mission. */
export type LocalUniverse = LocalSession & FlightSession;
