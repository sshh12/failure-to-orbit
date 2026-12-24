/**
 * Types shared by the universe (src/universe), the servers, the network client and the menu: the rules
 * document, the clock and time view, census entries, targets and the view models of the shell.
 *
 * This file has two sections with different owners:
 *  1. Everything below up to the marker "WIRE MESSAGES": written by the lead (step 3.0 of MIGRATION_V2).
 *  2. The wire-message section (every message of ARCHITECTURE 13.3, `InputAck` included): written and owned
 *     by the `wire-protocol` package from wave 4. It does not exist yet, on purpose.
 *
 * Time. The canonical universe time is the TICK: an integer count of 1/120 s since J2000.0, carried in a
 * float64. `ut = tick / TICKS_PER_SECOND` is derived. Every timer in the game runs
 * on exactly one of three bases, and every duration in `UniverseRules` names its base in
 * `UNIVERSE_RULE_TIMERS`:
 *   'ticks'   universe ticks of the clock the thing is on; stops when that clock stops
 *   'upTime'  directory up-time (the persisted counter behind the live clock); frozen while the universe is down
 *   'wall'    the wall clock; expiry only
 * Rule documents state durations in SECONDS whatever their base; the engine converts a 'ticks' duration with
 * TICKS_PER_SECOND.
 *
 * JSON. Every type of this file travels as JSON (the rules document, the public census, the stores of a
 * test). JSON has no Infinity and no NaN (JSON.stringify writes both as null), so NO FIELD HERE IS EVER
 * INFINITE OR NaN: "no such tick" is `null`, stated on the field (`ClockState.untilTick`,
 * `CensusEntry.horizonTick`, `.limitTick`). A value read back from JSON is then the value that was written.
 */
import type { ConicElements } from '../math/conic';
import type { BodyId, SiteId, VehicleId } from './defs';
import type { PersonRules } from './person';
import { SUPPORT_RULES, type SupportRules } from './support';

/** Ticks per second of universe time (1 / PHYSICS_DT). */
export const TICKS_PER_SECOND = 120;

/** Seconds in a day and in a Julian year, for the defaults below. */
const DAY = 86400;
const YEAR = 365.25 * DAY;
/** One astronomical unit, m. */
const AU = 149_597_870_700;

export type TimerBase = 'ticks' | 'upTime' | 'wall';

/** Pad classes; a pad hosts its class and anything smaller. */
export type PadClass = 'light' | 'medium' | 'heavy';

/** The largest vehicle a pad of one class takes. Both are positive finite numbers. */
export interface PadClassLimits {
  /** Largest lift-off mass, kg. */
  maxLiftoffMass: number;
  /** Largest stack diameter, m. */
  maxDiameter: number;
}

// ------------------------------------------------------------------------------------------------- rules

/**
 * The lend policy of a craft inside an assembly: what the helm may use of it.
 * `helm`: who may take the helm of an assembly this craft anchors: its owner only, anyone aboard, or the
 * listed account ids.
 */
export interface LendPolicy {
  lendAttitude: boolean;
  lendEngines: boolean;
  lendPropellant: boolean;
  helm: 'owner' | 'crew' | string[];
}

/**
 * One versioned document of every tunable number of the shared universe: the time model,
 * contact and docking (7.4-7.6), pads (9.4), expiry (15.5) and the per-account bounds (26). Served to
 * clients, which render the rules screen and every countdown from it; nothing in the engine states one of
 * these numbers. Documents live in data/defs/rules/<id>.json (`default` = production, `staging` = lifetimes
 * of minutes, `local` = offline play and tests); DEFAULT_UNIVERSE_RULES below is the `default` document.
 * A rules file is stored as OVERRIDES of the default document: it states its id, its version and the
 * fields in which it differs, and the library holds the complete document (the default with the file's
 * values over it), so a field this contract gains is the default's value in every document without a
 * change to a file. A file may state only fields of this interface (`completeRules` of src/core/defs/loader.ts;
 * a key that starts with `$` annotates a file and is dropped).
 *
 * Units: seconds, metres, m/s, kg unless a name says otherwise. The timer base of every duration is in
 * UNIVERSE_RULE_TIMERS (same paths).
 */
export interface UniverseRules {
  /** Document id (the file name) and a version that increases with every published change. */
  id: string;
  version: number;
  /** When this version took effect, ms since the Unix epoch (shown as "rules changed on ..."); 0 = with the lobby. */
  effectiveWallMs: number;

  /** Clocks, warp and everything about time. */
  time: {
    /** U17: no clock runs further ahead of the live clock than this. Default 250 years. */
    leadCap: number;
    /** U2: a claim never carries another owner's craft past `liveTick + leadCap - advanceGuardBand`. Default 20 years. */
    advanceGuardBand: number;
    /** U2: how far ahead of the live clock a visitor may take an owned craft by default: at 0 it is solid to strangers on the live clock only, and nobody takes it out of the present. Default 0. */
    advanceLimitDefault: number;
    /** U2: the same for a craft its owner has marked as a station module. Default 0. */
    advanceLimitStation: number;
    /** U6: highest warp while anything on the clock is integrated (load-aware; an index-free factor). Default 4. */
    physicsWarpMax: number;
    /** U6: inside a launch range (this ground distance from a site and below this altitude) a clock runs at 1x. Defaults 150 km, 100 km. */
    launchRangeRadius: number;
    launchRangeAltitude: number;
    /** U6 / U10: a clock is at 1x from this long before a screened encounter. Default 10 s. */
    encounterLeadTime: number;
    /** U10 / U11: a predicted miss below `Ra + Rb + encounterMargin` is an encounter (a predicted contact). Default 10 m. */
    encounterMargin: number;
    /** U6: warp steps down before the selected target's closest approach: at most `maxRate` from `timeBefore` s before it. Defaults 50x at 60 s, 1x at 10 s. */
    targetApproachSteps: { timeBefore: number; maxRate: number }[];
    /** U6: a rate change above 1x on a shared clock is a proposal with a ready-check this long. Default 15 s. */
    readyCheckTime: number;
    /** U6 / 26: open proposals per clock, and the shortest time between two proposals of one account. Defaults 1, 30 s. */
    openProposalsPerClock: number;
    proposalInterval: number;
    /** U6: a bound member without input for this long (vessel quiescent or docked) does not block a proposal. Default 120 s. */
    idleTime: number;
    /** U7: above `physicsWarpMax` the committed head trails the schedule by this much, so a stop lands where it was seen. Default 0.5 s. */
    stopWindow: number;
    /** U10 / 26: one round trip; stamps beyond `clock(up) + roundTripAllowance` are dropped, and `untilTick` is never shortened inside `stopWindow + roundTripAllowance`. Default 0.25 s. */
    roundTripAllowance: number;
    /** U8: a jump is refused when its arrival approaches within `Ra + Rb + jumpArrivalClearance` during `jumpArrivalLookahead`. Defaults 50 m, 30 s. */
    jumpArrivalClearance: number;
    jumpArrivalLookahead: number;
    /** U8: the alternative offered with a refused jump is this long before the first encounter. Default 10 s. */
    jumpAlternativeLead: number;
    /** U9 / 26: after a refusal the same account may ask the same group to advance again after this long; open requests per group. Defaults 300 s, 1. */
    advanceRetryInterval: number;
    openAdvanceRequestsPerGroup: number;
    /** U11: a departure is blocked only by contact, soft capture, a dock, or a contact predicted within this time; the others see a notice this long. Defaults 30 s, 10 s. */
    departureContactLookahead: number;
    departureNoticeTime: number;
    /** U14: longest forecast chain the directory computes for a passive vessel, in patches. Default 16. */
    forecastMaxPatches: number;
    /** Cooldown before an account may join an attended clock again without a link or an invitation. Default 60 s. */
    joinCooldown: number;
    /** An account brings a ship home to the live clock from an orbit at most once in this long (its arrival is screened against everything about the body). Default 10 s. */
    homeInterval: number;
    /**
     * How long the live clock is held at most after a restart for pilots whose flights were under way (not at all when
     * there is none), on the same build and when the build changed and their pages load anew. Defaults 10 s, 30 s.
     */
    resumeWindow: number;
    resumeWindowBuildChange: number;
    /** 5.9: width of a cohort bucket (the lead step of cohort clocks) and how far ahead cohort slots are offered. Defaults 5 min, 14 days. */
    cohortBucket: number;
    cohortHorizon: number;
    /** 5.9: the menu offers a cohort slot when the wait for a live pad of the class exceeds this. Default 60 s. */
    cohortOfferWait: number;
    /** 6.2: how far a single-owner island may trail its pilot (the commit lag cap). 0 in the first release. */
    lagCap: number;
    /**
     * 6.2: when an unattended member that is not stepped must be stepped again. It is
     * watched for a threshold coming near: a part's skin above `watchTemperatureFraction` of its limit, a
     * joint above `watchJointFraction` of its load limit, or the ground within `watchGroundTime` (s) at its
     * present rate of descent. Fractions in 0..1. Defaults 0.9, 0.8, 2 s.
     */
    watchTemperatureFraction: number;
    watchJointFraction: number;
    watchGroundTime: number;
    /** 6.2: the step of the Reduced tier, s (a whole number of ticks). Default 0.5 s. */
    reducedStep: number;
    /** 6.2: a member that has coasted with nothing acting on it this long goes on rails, s. Default 0.5 s. */
    coastTimeToRails: number;
    /**
     * 6.2: the commit lag of an island in the trailing lane is at most
     * `tau / lagTauDivisor` (and at most `lagCap`), where `tau` is the island's smallest reach time to a solid
     * vessel of another owner; it is zero once `tau <= lagZeroTau`, s of the island's own ticks. Defaults 20, 4 s.
     */
    lagTauDivisor: number;
    lagZeroTau: number;
    /** 6.2: the jitter buffer of the real-time lane, in control ticks: an input stamped this far ahead of the island's tick is accepted at its stamp. Default 2. */
    jitterControlTicks: number;
    /**
     * 6.2: a fate that began in the Reduced tier and that nothing paces (the
     * deferred lane) is worked off in slices of this long, s of the island's own ticks. Default 60 s.
     */
    deferredSlice: number;
    /**
     * 5.2: a clock at 1x that stands within this of its lead cap or of its carry
     * limit says so in `ClockState.limitedBy`, s of the clock's ticks. Default 60 s.
     */
    limitNoticeLead: number;
    /**
     * U10: a clock's warp is screened for encounters over
     * `max(screenWindowMin, rate x screenWindowPerRate)` ahead of it, and a fate's chain is computed
     * `screenWindowMin` ahead: s of the clock's ticks, and s of the clock per unit of rate. Defaults 1 day, 20 s.
     */
    screenWindowMin: number;
    screenWindowPerRate: number;
    /**
     * 26: after a link or a meet request to a pilot was refused or lapsed, the
     * same account may ask the same pilot again after this long, s of up-time; one open request per pair
     * meanwhile. Default 300 s (U9's `advanceRetryInterval`).
     */
    linkRetryInterval: number;
    /** An invitation to jump to the asker's clock is open this long, and after one that was not taken the same pilot is asked again no sooner than this, s of up-time. Defaults 60 s, 30 s. */
    inviteTime: number;
    inviteRetryInterval: number;
    /**
     * 14: the census entry of a vessel that is integrated (a burn, an entry)
     * states its new elements at most this often, s of up-time, and at the end of the change
     * (`CensusEntry.thrusting`). Default 1 s.
     */
    censusRefreshInterval: number;
    /**
     * U6 (the lead's answer of 2026-12-08; protocol 11): IN A SHARED UNIVERSE A CHANGE OF A CLOCK'S RATE AT OR
     * BELOW `physicsWarpMax` TAKES EFFECT THIS LONG AFTER IT IS DECIDED, s of up-time: the clock's word states it as its
     * pending change (`ClockState.pending`) and the island's `rate` input is queued at the decision, stamped at the change's
     * tick and carried when it is queued, so that a replica holds the change at that tick before its session's clock passes
     * it. ITS REASON (the lead, 2026-12-15, on the client's measure of tests/unit/client/pending.test.ts at a 300 ms round
     * trip): THE LEAD COVERS THE NEWS's WAY OUT AND THE REPLICA's DRAW-AHEAD - the clock's word and the carried input reach
     * the client 26 ticks after the decision (a one-way trip, a pass of the host, a flush of the session layer), and a
     * replica draws 18 ticks ahead of its server: 26 + 18 = 44 ticks, so 0.4 s (48 ticks). Beyond a 300 ms round trip a
     * replica is past the change when it is told, replays from it and is still right (every settled tick the server's,
     * nothing asked); the lead is what spares that replay. A change of warp 0.4 s after its key is acceptable: it is no
     * flight control. Read only where a universe is shared (`UniverseDeps.shared`; a `LocalSession`'s is not: its changes
     * take effect where they are decided). No lead: U18's dilation (the island's own pace, applied as it happens), a stop
     * above the physics warp (it has its `stopWindow`), a held clock and a jump (they change no rate), a change above the
     * physics warp (no island runs there: the clock's word is the only fact). Default 0.4 s (48 ticks; 0.25 until the
     * universe's planner read it, request universe-directory-49 B).
     */
    rateChangeLead: number;
  };

  /** Claiming a passive vessel and materialising beside one (ARCHITECTURE U4, U5, 7.3). */
  claim: {
    /** U4 / 7.3: join distance = `joinDistanceBase + joinClosingTime x closing speed`; islands part at `islandPartFactor` times it. Defaults 1 km, 2 s, 2. */
    joinDistanceBase: number;
    joinClosingTime: number;
    islandPartFactor: number;
    /** U4: armed margin = `armedMarginBase + armedClosingTime x closing speed`; the reservation is taken before a copy leaves it. Defaults 200 m, 2 s. */
    armedMarginBase: number;
    armedClosingTime: number;
    /** U4: an uncommitted reservation ends when the vessel has been outside the armed margin this long. Default 10 s. */
    reservationReleaseDelay: number;
    /** U5: contact and capture are off against anything a materialising vessel overlaps or would reach ballistically within this time. Default 30 s. */
    materialiseReachTime: number;
    /** U5: ... until the two have first been `Ra + Rb + materialiseClearance` apart. Default 5 m. */
    materialiseClearance: number;
    /** U5: the later vessel is pushed clear in `clearingTime` with at most `clearingAccelMax`, and recovered after `clearingTimeout`. Defaults 15 s, 0.5 m/s^2, 30 s. */
    clearingTime: number;
    clearingAccelMax: number;
    clearingTimeout: number;
    /**
     * 7.3: how often the Armed tier tests an unattended member against the armed
     * margins, s (a whole number of ticks: 12 ticks, 10 Hz). Default 0.1 s.
     */
    armedTestInterval: number;
    /**
     * 7.3: the worst-case mutual acceleration assumed when the time for two members
     * to reach each other is estimated, m/s^2. Default 60.
     */
    reachAcceleration: number;
    /**
     * 6.2: an island's reference orbit is replaced when a member is further from it
     * than this, m. Default 30 km.
     */
    referenceOffsetMax: number;
    /**
     * How far a pilot's seat reaches: the cycling commands (`nextVessel`,
     * `prevVessel`) take a commanded vessel that is within this distance of the pilot's own, m, and refuse
     * one beyond it. Default 27 km (v1's bubble).
     */
    seatReach: number;
    /**
     * 7.3: the list of the passive vessels that may come within the join
     * distance of an island is made again this often, s of the island's clock. Default 10 s.
     */
    neighbourRefresh: number;
  };

  /** Loss of a socket and leaving (ARCHITECTURE U16). */
  disconnect: {
    /** A socket is lost when no frame arrived for `lossTimeout` on a ping every `pingInterval`. Defaults 3 s, 1 s. */
    pingInterval: number;
    lossTimeout: number;
    /** While the pilot is away the engines are looked at this often: they are shut once the vessel stays up without them for as long as the seat is held. Default 5 s. */
    engineCheck: number;
    /** The server carries the vessel for its pilot (and keeps a helm seat) this long. Default 120 s. */
    reconnectGrace: number;
  };

  /** Contact, collisions and damage. */
  contact: {
    /** Sub-steps per tick of the contact path (4 = 480 Hz) and sequential-impulse iterations. Defaults 4, 8. */
    subSteps: number;
    solverIterations: number;
    /** Restitution above `restitutionMinSpeed` normal closing speed, and the friction coefficient between vessels. Defaults 0.2, 0.3 m/s, 0.5. */
    restitution: number;
    restitutionMinSpeed: number;
    friction: number;
    /** A pair is slow (speculative contacts) while its relative travel per step is below this fraction of the thinnest collider. Default 0.25. */
    speculativeTravelFraction: number;
    /** Vessels born by one split, or just undocked, ignore each other until their colliders were first this far apart. Default 0.05 m. */
    nascentClearance: number;
    /** Above this normal closing speed there is no rigid solve (hypervelocity regime); this specific energy destroys both parts. Defaults 250 m/s, 40 kJ/kg. */
    hypervelocitySpeed: number;
    hypervelocitySpecificEnergy: number;
    /** Impulse an exploding part gives per kg of its propellant, shared by area over the vessels in reach. Default 150 N s/kg. */
    explosionImpulsePerKg: number;
    /** New vessels one collision may create; fragments lighter than `fragmentMassLimit` live `fragmentLifetime`. Defaults 12, 50 kg, 60 s. */
    maxFragmentsPerCollision: number;
    fragmentMassLimit: number;
    fragmentLifetime: number;
    /**
     * Crash tolerance of a part that states none and has no contact points to take one from: normal closing
     * speed above which a vessel-to-vessel contact destroys it. Default 6 m/s (the value of the stack's
     * structural contact points).
     */
    defaultCrashTolerance: number;
    /**
     * THE EIGHTEEN NUMBERS BELOW (by request lead-16: the pair pass, the damage
     * regimes, the law of a contact's outcomes, fragment merging and the cost backstop) AND THE TWO AFTER THEM
     * (the tolerance of debris in a lasting contact) ARE THE AUTHORITATIVE
     * ISLAND'S: a replica solves no contact. THEY ARE STATED HERE AND NOT CARRIED BY THE `rules` MESSAGE, AND NO
     * CLIENT READS THEM (protocol 8's layout is unchanged: src/net/codec/common.ts `statedContact`; a receiver's
     * `rules.contact` holds the default document's values, whatever the server's document says). They join the
     * wire at the next protocol step, with the other rule fields that are stated here and not carried
     * (`limits.downstreamStructureBorrow`, `limits.downstreamOutcomeWait`). THREE OF THEM MATTER TO A REPLICA
     * BEFORE THAT STEP: the outcome tolerances are the reconciliation tolerances a replica corrects by,
     * and a client has them as constants of its own that equal these defaults; a rule set
     * that states others is not for a server with clients until the fields are on the wire.
     */
    /** THE INTEGRATOR RULE's margin: a pair takes the sub-stepped path in a tick in which its colliders come this close. Default 0.01 m. */
    speculativeMargin: number;
    /** Added to the bounding-sphere sweep of a tick for what thrust moves a vessel off its straight line. Default 0.05 m. */
    sweepSlack: number;
    /** Contacts are made for pieces this much farther apart than they can close in a sub-step. Default 0.005 m. */
    contactReach: number;
    /** A fast pair's time of impact is the time its colliders are this close. Default 0.002 m. */
    impactTolerance: number;
    /** Penetration that is left alone; the fraction of what is beyond it taken out per sub-step; the largest rate of that correction. Defaults 0.005 m, 0.2, 0.5 m/s. */
    penetrationSlop: number;
    correctionFraction: number;
    correctionMaxSpeed: number;
    /** A hypervelocity impactor removes its own mass times (speed over this) squared from the target. Default 1,000 m/s. */
    hypervelocityReferenceSpeed: number;
    /** A blast reaches another vessel of the island when it changes its velocity by at least this. Default 0.001 m/s. */
    explosionReachMinDeltaV: number;
    /** Time constant of the rolling resistance of a contact that rests. Default 0.25 s. */
    restRollingTime: number;
    /** A pair that goes on colliding (it grinds, or bounces to rest) and breaks nothing is told once in this long, unless it strikes harder. Default 1 s. */
    collisionEventInterval: number;
    /** A member in contact is told when it differs by more than these from what a replica that steps it alone since its last outcome holds (the reconciliation tolerances of ARCHITECTURE 13.4). Defaults 0.0002 m, 0.0002 m/s, 0.00002 rad. */
    outcomePositionTolerance: number;
    outcomeVelocityTolerance: number;
    outcomeAngleTolerance: number;
    /** How long the island goes on following what a replica holds of a member after a threshold outcome or a break it was cut by (`Island.compactOutcomes`: the form of an outcome, no number of the flight). Default 1 s. */
    outcomeFollowTime: number;
    /** Fragment merging above `docking.islandVesselBudget`: a piece of debris of at most this mass is welded into the nearest other piece of debris within this gap (between the spheres about what of each can touch). Defaults 5,000 kg, 5 m. */
    fragmentMergeMass: number;
    fragmentMergeDistance: number;
    /** THE COST BACKSTOP OF CONTACT: the pairs of members the pair pass may solve in one step. When the step that ends at a control tick solved more, pieces of debris that touch are welded, the pair that is slowest at its contact first, until the step's pairs are no more than this (`Island.protect` has the rule). A budget of the step's cost: nothing is refused for it. Default 8. */
    contactPairBudget: number;
    /**
     * THE HOST'S BOUND OF AN ISLAND'S WORK: on a host of a SHARED universe (never a single player's own machine) an island may
     * do at most this much WORK for every tick of real time it is asked to go, kept in a bucket from call to call of the host's
     * executor; more, and it is behind. The work is counted by the island itself, never by a clock, and weighed by the six
     * weights below. A step is never cut. The default is a quarter of a 120 Hz tick (2,083 us) on the server's machine class,
     * a vCPU taken as the development core derated 2.5 times. What it promises: ordinary contact is never behind, with room for
     * some eight islands like the dearest of it (four ferries docking at one station); a pile of 200 craft is behind and its
     * pilots are told, with every other island on its clock.
     */
    islandWorkPerTick: number;
    /**
     * THE WORK OF A STEP, WEIGHED: what one count of an island's counters costs, in microseconds of a step on the development
     * core, and ONE UNIT IS ONE OF THEM. Read by the host's `workBetween` (src/universe/host.ts). The counts are the same on
     * every machine and in every replay; only the weights and the allowance are stated in cost.
     * The three of contact are fitted (non-negative, relative least squares) over docking at one station, a wreck of tens of
     * pieces, lattices of 8 to 100 craft in contact and piles on a deck that never rests, and hold each of them within 0.87 to
     * 1.25 of what it costs. The counts do not see a member's size: one small craft asleep, or two that fly, is counted at
     * two or three times its cost, one or two hundredths of the allowance.
     * The step itself (`counters.steps`).
     */
    workPerStep: number;
    /** ... a vessel step on the free path (`counters.freeSteps`), or of a member held on the body (`counters.heldSteps`). */
    workPerFreeStep: number;
    /** ... a probe sub-step (`counters.probeSubsteps`): 0, too few in any scene to fit. */
    workPerProbeSubstep: number;
    /** ... a vessel step on the path that is sub-stepped with others (`counters.pairSubsteps`). */
    workPerPairSubstep: number;
    /** ... a contact point solved in a sub-step (`counters.contactPoints`): what a pile costs that lies still. */
    workPerContactPoint: number;
    /** ... one measure of two part pieces by the pair pass (`counters.pieceMeasures`): what finding the contacts costs. */
    workPerPairPass: number;
    /**
     * A PIECE OF DEBRIS in a contact that lasts (`Island.contactTolerance`; request server-persistence-15, the
     * lead's decision of 2026-12-03): how far it may stand from what a replica predicts of it from its last
     * outcome before it is told, m (its origin; and its rim, by the two attitudes times its bounding radius).
     * Default 0.25 m. THE AUTHORITATIVE ISLAND'S, STATED HERE AND NOT CARRIED BY THE `rules` MESSAGE, like the
     * eighteen of request server-persistence-13 above. A piloted or targeted craft, and every member that is no
     * debris, is held to the three reconciliation tolerances as before.
     */
    debrisOutcomePositionTolerance: number;
    /** ... and by how much its velocity may differ, m/s (its origin's; and its rim's, by the two body rates). Default 1 m/s. */
    debrisOutcomeVelocityTolerance: number;
  };

  /** Docking, assemblies and the helm. Port geometry and envelopes are part data. */
  docking: {
    /** Hard dock once offset, angle and relative speed stayed below these for `hardDockDwell`. Defaults 3 mm, 0.1 deg, 3 mm/s, 0.5 s. */
    hardDockOffset: number;
    hardDockAngleDeg: number;
    hardDockSpeed: number;
    hardDockDwell: number;
    /** Soft capture lets go when its force or torque was clamped this long (the port's own `soft.timeout` bounds the whole capture). Default 0.5 s. */
    softCaptureClampTime: number;
    /** A docked link breaks when the load to accelerate the lighter side exceeds the port's `hard` limits this long. Default 0.2 s. */
    linkBreakTime: number;
    /** After an undock or a lost capture both ports refuse each other for this long or until this far apart. Defaults 10 s, 1 m. */
    portCooldownTime: number;
    portCooldownDistance: number;
    /** Policy of a craft whose owner set none, and of every unowned craft in an assembly. Default: attitude lent, engines and propellant not, helm 'crew'. */
    defaultLendPolicy: LendPolicy;
    /** Hard limits of an assembly: a capture that would exceed them is refused. Defaults 32 craft, 600 parts. */
    maxCraftPerAssembly: number;
    maxPartsPerAssembly: number;
    /** Performance budget of an island (never a refusal: an island above it dilates, U18). Default 64 vessels. */
    islandVesselBudget: number;
  };

  /** When the simulation asks for terrain. */
  terrain: {
    /** A disc under a vessel is requested below this radar altitude, or below `requestAltitude` when slower than `requestSpeed`. Defaults 2 km, 50 km, 200 m/s. */
    requestRadarAltitude: number;
    requestAltitude: number;
    requestSpeed: number;
  };

  /** Launch pads. */
  pads: {
    /** A pad is held for a player through briefing and transit this long. Default 90 s. */
    reservationHold: number;
    /** Longest stay on a pad, its one extension while engines run, and the up-time cap that can only roll back. Defaults 300 s, 120 s, 600 s. */
    maxStay: number;
    stayExtension: number;
    maxStayUpTime: number;
    /** After a disconnect on the pad the vehicle is rolled back to the hangar after this long. Default 60 s. */
    disconnectGrace: number;
    /** The pad is cleared when the vehicle is above `clearAltitude` and more than `clearDistance` away, or destroyed. Defaults 1,500 m, 1,000 m. */
    clearAltitude: number;
    clearDistance: number;
    /** Safing after clearance; wreckage inside the keep-out radius is removed at its end. Default 20 s. */
    safingTime: number;
    /**
     * The mean cycle of a pad, s: dwell, lift-off, clearance
     * and safing of one launch, as planned for. It is the planning number the menu shows launches per hour
     * with (`pads of the class and above x 3600 / meanCycle`) and the launch complex is sized with; no timer
     * of a pad is run by it. Default 150 s (24 launches per pad-hour).
     */
    meanCycle: number;
    /** Keep-out radius by pad class (a pad's own `keepOutRadius` overrides it). Defaults 300 / 450 / 600 m. */
    keepOutRadius: Record<PadClass, number>;
    /**
     * Largest lift-off mass (kg) and stack diameter (m) by pad class. A pad's own `maxLiftoffMass` and
     * `maxDiameter` (PadDef) override them, each on its own; a spawn is refused at a pad whose limit the
     * vehicle exceeds. Every value is a positive finite number: no class and no pad is without a limit.
     * Defaults: `DEFAULT_PAD_CLASS_LIMITS` (set from the fleet's table, lead decision of 2026-11-24 on
     * request fleet-data-4): heavy 3,000 t and 9.56 m, medium 700 t and 8.5 m, light 70 t and 2.5 m.
     */
    classLimits: Record<PadClass, PadClassLimits>;
    /** Anything at rest inside a keep-out radius is recovered after this long. Default 60 s. */
    restRecoveryTime: number;
    /** The range judges a falling launcher below this altitude, by its instantaneous impact point. Default 5 km. */
    rangeSafetyAltitude: number;
    /** A launcher that has been above this altitude has left the range for good: what comes back is never destroyed by it. Default 100 km. */
    rangeTop: number;
    /** The pilot is warned at least this long before the range destroys a launcher. Default 3 s. */
    rangeWarning: number;
    /** What stands within this distance of a pad's mount, by pad class, blocks the pad. Defaults 15 / 25 / 40 m. */
    mountRadius: Record<PadClass, number>;
    /** Vehicles left unattended within this distance of the mount are towed to a parking stand at the count. Defaults 46 / 144 / 305 m. */
    towRadius: Record<PadClass, number>;
    /** A prepared vehicle (nobody aboard) keeps its pad this long, s of up-time, renewed while its owner is online and nobody waits. Default 2 h. */
    preparedStay: number;
    /** When a launch waits for its pad, the owner of an ordered prepared vehicle is given this long to come and fly it. Default 10 min. */
    preparedNotice: number;
    /** Prepared vehicles an account may have ordered at one time. Default 1. */
    preparedPerAccount: number;
    /** Prepared vehicles may hold at most this share of a site's pads of a class, and never the last one. Default 0.5. */
    preparedShare: number;
    /** A site rolls its next standing vehicle out this long after the last one left the pad. Default 180 s. */
    rollOutTime: number;
  };

  /** Expiry and cleanup on the wall clock. */
  expiry: {
    /** A vehicle stays its owner's this long after the owner's last session, and is then anybody's to claim, not removed. Default 180 days. */
    craftRetention: number;
    /** A structure, and everything docked to it, stays its owners' this long after the last of them was seen. Default 365 days. */
    structureRetention: number;
    /** Vehicles per account (craft abandoned while docked count while their assembly exists). Default 30. */
    shipSlots: number;
    /** Structures per account, counted apart from its vehicles. Default 200. */
    structureSlots: number;
    /** Vehicles that may stand within 100 m of a place where another one is to be put down. Default 60. */
    vehiclesPerPlace: number;
    /** Debris is kept this long after it left every island; budgets per account and of unowned objects per sphere of influence (oldest first). Defaults 2 h, 24, 5,000. */
    debrisRetention: number;
    debrisPerAccount: number;
    unownedPerSoi: number;
    /** A wreck, what is left of a craft that can no longer be flown, is kept this long. Default 7 days. */
    wreckRetention: number;
    /** A vessel escaping beyond this distance from the root body is removed (reason 'lost'). Default 100 AU. */
    lostDistance: number;
    /** Sampled arcs of worldlines are reduced to their end points after this long. Default 24 h. */
    arcRetention: number;
    /** An account with no ships is deleted after this long without a session. Default 400 days: longer than anything it can own, so that an owner who comes back late is told what became of it. */
    accountRetention: number;
    /** Passive objects per lobby. Default 50,000. */
    lobbyObjectCap: number;
    /** Above this share of the cap what was left behind goes, longest left first, but nothing an owner seen this lately has. Defaults 0.7, 30 days. */
    pressureStart: number;
    pressureFloor: number;
    /** The sweep runs this often, and before anybody is answered when it is due. Default 1 h. */
    sweepInterval: number;
    /** U19: an outage longer than this extends every expiry deadline by its length. Default 1 h. */
    outageExtensionThreshold: number;
  };

  /** Bounds per account and per socket at the gateway. */
  limits: {
    /** Inputs and commands accepted per second per socket; the rest is dropped. Defaults 60, 20. */
    inputsPerSecond: number;
    commandsPerSecond: number;
    /** `Time` messages per account inside `timeMessageWindow`. Defaults 6 per 10 s. */
    timeMessages: number;
    timeMessageWindow: number;
    /**
     * `Subscribe` messages accepted per second per socket ("subscription churn"); the rest is dropped.
     * ARCHITECTURE 26 names this bound without a number: the default, 5, is THE LEAD'S CHOICE (the map changes
     * its subscription when it opens, on a focus change and on a zoom across a tier, never more than a few
     * times a second), to be confirmed by the load test.
     */
    subscriptionsPerSecond: number;
    /**
     * Accounts one IP address may create per hour (`X-Real-IP` from the edge). ARCHITECTURE 26 names this bound
     * without a number: the default, 10, is THE LEAD'S CHOICE (a household or a small office behind one
     * address; bulk provisioning for load tests uses the operator token and is not subject to it).
     */
    accountsPerAddressPerHour: number;
    /**
     * 26: the directory's CPU time one account's time requests may spend on
     * planning (screening) inside every `timeMessageWindow`, ms. A request that would plan while the account
     * is over it is answered "busy" with the time to try again; nothing is queued. Default 100 ms (1 % of the
     * directory's thread in a window of 10 s). CPU time, not a timer.
     */
    replanCpuBudget: number;
    /**
     * Wire-layer bounds (added by `wire-protocol`, fix round of 2026-11-16). REQUIRED since the tighten step
     * after sub-wave 3.2: every rules document states them (data/defs/rules), and `wireLimits(rules)` reads
     * them from the document. `WIRE_LIMIT_DEFAULTS` (wire section below) are the values of the default
     * document and what a rules object built in code starts from. Units in the field names; durations in
     * seconds.
     */
    /** Upstream bucket of one socket, checked before decoding: sustained bytes and frames per second and the bucket sizes. */
    upstreamBytesPerSecond: number;
    upstreamBurstBytes: number;
    upstreamFramesPerSecond: number;
    upstreamBurstFrames: number;
    /** Pings and time-sync probes accepted per second, and messages of any kind accepted before the welcome. */
    pingsPerSecond: number;
    timeSyncsPerSecond: number;
    handshakeMessages: number;
    /** Per-type limits: plans (at most 1 Hz), quick-comms, targets, seat requests (spawn, attach, detach, spawn cancel). */
    plansPerSecond: number;
    quicksPerSecond: number;
    targetsPerSecond: number;
    seatRequestsPerSecond: number;
    /** `names` requests per second, and ids one request may ask for (vessel names and account callsigns). */
    nameRequestsPerSecond: number;
    namesPerRequest: number;
    /** Input samples one client frame may carry in all. */
    inputSamplesPerFrame: number;
    /** A socket whose outgoing queue holds more than this many bytes, or a record older than this many seconds, is closed (a slow consumer). */
    sendQueueBytes: number;
    sendQueueAge: number;
    /** Downstream budget (lead decision of 2026-11-16): the sustained average per client, the burst rate allowed for at most `downstreamBurstSeconds` in any `downstreamBurstWindow` seconds. */
    downstreamBytesPerSecond: number;
    downstreamBurstBytesPerSecond: number;
    downstreamBurstSeconds: number;
    downstreamBurstWindow: number;
    /** Island delta rate per client: the target and the floor, Hz (the rate adapts between them to what the budget leaves). */
    deltaRateTarget: number;
    deltaRateFloor: number;
    /**
     * The rate class of an island member, per client (lead decision of 2026-12-01). NEAR: the pilot's own vessel
     * and the members within `deltaNearDistance` (m, between the positions of the last key) of it: their deltas
     * never fall under `deltaRateFloor`. FAR: every other member: its deltas are sent between `deltaFarRateFloor`
     * (Hz) and the near members' rate, and give way before the near members' do. The vessels of the near-tier
     * message keep `deltaFarRateFloor` as well when the budget binds.
     */
    deltaNearDistance: number;
    deltaFarRateFloor: number;
    /** An island-enter message up to this many bytes is outside the bucket; beyond it the excess is charged. */
    islandEnterFreeBytes: number;
    /** Share of the sustained budget the relevant set and the view models (class 3) are guaranteed, 0..1. */
    relevantFloorShare: number;
    /**
     * Share of the sustained budget the `outcome` operations are guaranteed while one waits, 0..1 (lead decision
     * of 2026-12-01). An outcome waits its member's turn, and the latest of a member takes a waiting one's place;
     * this share bounds the wait of the last one: the bytes of the outcomes that wait before it and its own, over
     * this share of `downstreamBytesPerSecond`.
     */
    outcomeFloorShare: number;
    /**
     * Share of the burst allowance (`downstreamBurstSeconds` at `downstreamBurstBytesPerSecond`) that is reserved
     * for the island's STRUCTURE, 0..1 (lead decision of 2026-12-01): only an island operation that is no outcome,
     * and an outcome that must go before one (the operation names the outcome's vessel), may draw it. The
     * ordinary burst is that much shorter, so the allowance of a window is what it was. In bytes: this share x
     * `downstreamBurstSeconds` x (`downstreamBurstBytesPerSecond` - `downstreamBytesPerSecond`), in any
     * `downstreamBurstWindow`.
     */
    downstreamBurstStructureShare: number;
    /**
     * THE STRUCTURAL LOAN (the lead's rule of 2026-12-03, "an operation or an outcome is never held for a debt
     * that frames can repay"; src/net/session/budget.ts): how far the INELASTIC records of a session's stream
     * (control records, island operations, outcomes) may take the client's account into debt beyond what the
     * bucket, the burst and the structure reserve pay, in SECONDS OF `downstreamBytesPerSecond`. Such a record
     * leaves in the flush of its offer while the loan holds its bytes; the loan is repaid by the island's frames
     * (they run at their floors while one is open), so the bytes of a session over a long span do not rise. The
     * last second of it is the pilot's own craft's alone. Beyond it the budget's order and waiting apply.
     * THIS FIELD IS THE SENDER'S: IT IS NOT CARRIED BY THE `rules` MESSAGE AND NO CLIENT READS IT (protocol 8's
     * layout is unchanged: src/net/codec/common.ts `statedLimits`; a receiver's `rules.limits` holds the default
     * document's value, whatever the server's document says, and uses it for nothing). It joins the wire at the
     * next protocol step, with the other rule fields that are stated here and not carried.
     */
    downstreamStructureBorrow: number;
    /**
     * THE BACKLOG RULE'S TIME (the lead's decision of 2026-12-03 on the predicting client's seed 1116, a wreck
     * that offers 2.4 times the burst rate; src/net/session/budget.ts `stateRoom`): how long the outcomes of a
     * session's operations' lane may wait for the link, s. What waits of them beyond what the coming flush pays
     * may not be more than the link carries in this time at the rate the bucket refills at; beyond it a member's
     * state forms are let go (the member of the worst rank first, the own craft last) and the island is told, so
     * that its next outcome of that member is whole. Default 0.25 s: a piece's outcome later than about 0.3 s is
     * a correction the player sees. THE SENDER'S, like `downstreamStructureBorrow`: not carried by the `rules`
     * message, no client reads it; it joins the wire at the next protocol step.
     */
    downstreamOutcomeWait: number;
    /**
     * INTEREST MANAGEMENT (tiers B and C1; protocol 8, the lead's decision on request lead-15,
     * item 3: the tier's numbers were arguments of whoever called `HostMessages.near`). What a session is sent
     * of the vessels outside its island: those within `nearReach` of the pilot's vessel are in the near tier
     * (default 300 km), and beyond it the ships with a pilot and the target; within `nearBand` in its `near` band, on the fine grid, `nearRate` samples a second
     * (20 km, 10), beyond it in the `far` band, on the coarse grid, `nearFarRate` samples a second (2); an
     * island whose reach time to another owner's vessel is at most `nearWarmTau` is warm and its pilots'
     * controls travel with its samples (60 s; 7.3); `relevantDistance` is the distance of the relevant set
     * until a session subscribes to another (`Subscriptions.relevantDistance`; 2,000 km).
     */
    nearReach: number;
    nearBand: number;
    nearRate: number;
    nearFarRate: number;
    nearWarmTau: number;
    relevantDistance: number;
  };

  /** Where planning work runs. */
  planning: {
    /** The planning worker is used while the estimate is under this; above it (or for a weak client) the API endpoint. Default 50 ms. */
    workerMaxEstimateMs: number;
    /** Clients whose calibration `cpuScore` is below this plan on the server; null until the calibration data of wave 4 sets it (no client is treated as weak). */
    weakClientCpuScore: number | null;
  };

  /**
   * What stands, rolls or floats on what. Not carried by the `rules` message: a receiver reads the default document's
   * values, as for the island's numbers of `contact`.
   */
  support: SupportRules;

  /** How people move. Absent in a library that has no rules of people. Not carried by the `rules` message either: it is a definition, and both ends hold the same. */
  person?: PersonRules;
}

/**
 * The default of `UniverseRules.pads.classLimits`: what a pad of each class takes.
 *
 * SET FROM THE FLEET'S TABLE (lead decision of 2026-11-24 on request fleet-data-4; `analyzeVehicle` of
 * src/sim/vessel/analyze.ts measures the eight vehicles of the library):
 *   light   70 t and 2.5 m     the heaviest light vehicle is 60.5 t and 2.2 m wide
 *   medium  700 t and 8.5 m    the heaviest is 611.3 t; the Solstice stacks are 8.0 m across with the M-3's
 *                              two RCS pods (their core is 6.6 m: the provisional 7 m refused them)
 *   heavy   3,000 t and 9.56 m the heaviest is 2,756.4 t; the stacks are 9.50 m with the M-1's retro-motor
 *                              ring, and 9.56 m is the opening of LC-1's own launch mount: the limit that
 *                              means something, not a rounder number under it
 * A pad that states its own limit overrides its class (LC-1 states 3,000 t and 9.5 m: narrower than its
 * class by 6 cm, and wide enough for every heavy vehicle that exists).
 *
 * These ARE the values of `DEFAULT_UNIVERSE_RULES.pads.classLimits` (net.test.ts holds the two equal), under
 * a name of their own for code that has a pad and no rules document at hand (`padLimitsOf(pad)` of
 * src/core/defs/sites.ts). With a document, read the document: a universe may state other limits.
 */
export const DEFAULT_PAD_CLASS_LIMITS: Readonly<Record<PadClass, PadClassLimits>> = {
  light: { maxLiftoffMass: 70_000, maxDiameter: 2.5 },
  medium: { maxLiftoffMass: 700_000, maxDiameter: 8.5 },
  heavy: { maxLiftoffMass: 3_000_000, maxDiameter: 9.56 },
};

/** The `default` rules document (production). `staging` and `local` are data files that differ from it. */
export const DEFAULT_UNIVERSE_RULES: UniverseRules = {
  id: 'default',
  version: 1,
  effectiveWallMs: 0,
  time: {
    leadCap: 250 * YEAR,
    advanceGuardBand: 20 * YEAR,
    advanceLimitDefault: 0,
    advanceLimitStation: 0,
    physicsWarpMax: 4,
    launchRangeRadius: 150_000,
    launchRangeAltitude: 100_000,
    encounterLeadTime: 10,
    encounterMargin: 10,
    targetApproachSteps: [
      { timeBefore: 60, maxRate: 50 },
      { timeBefore: 10, maxRate: 1 },
    ],
    readyCheckTime: 15,
    openProposalsPerClock: 1,
    proposalInterval: 30,
    idleTime: 120,
    stopWindow: 0.5,
    roundTripAllowance: 0.25,
    jumpArrivalClearance: 50,
    jumpArrivalLookahead: 30,
    jumpAlternativeLead: 10,
    advanceRetryInterval: 300,
    openAdvanceRequestsPerGroup: 1,
    departureContactLookahead: 30,
    departureNoticeTime: 10,
    forecastMaxPatches: 16,
    joinCooldown: 60,
    homeInterval: 10,
    resumeWindow: 10,
    resumeWindowBuildChange: 30,
    cohortBucket: 5 * 60,
    cohortHorizon: 14 * DAY,
    cohortOfferWait: 60,
    lagCap: 0,
    watchTemperatureFraction: 0.9,
    watchJointFraction: 0.8,
    watchGroundTime: 2,
    reducedStep: 0.5,
    coastTimeToRails: 0.5,
    lagTauDivisor: 20,
    lagZeroTau: 4,
    jitterControlTicks: 2,
    deferredSlice: 60,
    limitNoticeLead: 60,
    screenWindowMin: DAY,
    screenWindowPerRate: 20,
    linkRetryInterval: 300,
    inviteTime: 60,
    inviteRetryInterval: 30,
    censusRefreshInterval: 1,
    // (Request lead-20; restated by the lead 2026-12-15: 0.4 s, 48 ticks - the news's way out, 26 ticks at a 300 ms round trip,
    // and a replica's draw-ahead, 18; read only where a universe is shared.)
    rateChangeLead: 0.4,
  },
  claim: {
    joinDistanceBase: 1000,
    joinClosingTime: 2,
    islandPartFactor: 2,
    armedMarginBase: 200,
    armedClosingTime: 2,
    reservationReleaseDelay: 10,
    materialiseReachTime: 30,
    materialiseClearance: 5,
    clearingTime: 15,
    clearingAccelMax: 0.5,
    clearingTimeout: 30,
    armedTestInterval: 0.1,
    reachAcceleration: 60,
    referenceOffsetMax: 30_000,
    seatReach: 27_000,
    neighbourRefresh: 10,
  },
  disconnect: {
    pingInterval: 1,
    lossTimeout: 3,
    engineCheck: 5,
    reconnectGrace: 120,
  },
  contact: {
    subSteps: 4,
    solverIterations: 8,
    restitution: 0.2,
    restitutionMinSpeed: 0.3,
    friction: 0.5,
    speculativeTravelFraction: 0.25,
    nascentClearance: 0.05,
    hypervelocitySpeed: 250,
    hypervelocitySpecificEnergy: 40_000,
    explosionImpulsePerKg: 150,
    maxFragmentsPerCollision: 12,
    fragmentMassLimit: 50,
    fragmentLifetime: 60,
    defaultCrashTolerance: 6,
    // (Request server-persistence-13: the authoritative island's numbers, stated and not carried by the `rules` message.)
    speculativeMargin: 0.01,
    sweepSlack: 0.05,
    contactReach: 0.005,
    impactTolerance: 0.002,
    penetrationSlop: 0.005,
    correctionFraction: 0.2,
    correctionMaxSpeed: 0.5,
    hypervelocityReferenceSpeed: 1000,
    explosionReachMinDeltaV: 0.001,
    restRollingTime: 0.25,
    collisionEventInterval: 1,
    outcomePositionTolerance: 0.0002,
    outcomeVelocityTolerance: 0.0002,
    outcomeAngleTolerance: 0.00002,
    outcomeFollowTime: 1,
    fragmentMergeMass: 5000,
    fragmentMergeDistance: 5,
    contactPairBudget: 8,
    // (Request universe-directory-36: the host's bound of an island's work; carried from protocol 11. Restated by request
    // lead-22 in units of the weights below - a quarter of a 120 Hz tick on the reference class - in the universe's step that
    // reads them; 69 of F17's count until that step.)
    islandWorkPerTick: 833,
    // (Request lead-26, the lead's decision of 2026-12-15: the weights of a step's work, units of a microsecond of the
    // development core - THE MEDIANS OF THREE QUIET FITS, universe F24; their table in the field's comment above. A held
    // step weighs as a free step until it has a field of its own; the pile's one term is the piece measures.)
    workPerStep: 8.977,
    workPerFreeStep: 1.836,
    workPerProbeSubstep: 0,
    workPerPairSubstep: 15.878,
    workPerContactPoint: 0.878,
    workPerPairPass: 3.924,
    // (Request server-persistence-15: the tolerance of a piece of debris in a lasting contact, stated and not carried.)
    debrisOutcomePositionTolerance: 0.25,
    debrisOutcomeVelocityTolerance: 1,
  },
  docking: {
    hardDockOffset: 0.003,
    hardDockAngleDeg: 0.1,
    hardDockSpeed: 0.003,
    hardDockDwell: 0.5,
    softCaptureClampTime: 0.5,
    linkBreakTime: 0.2,
    portCooldownTime: 10,
    portCooldownDistance: 1,
    defaultLendPolicy: { lendAttitude: true, lendEngines: false, lendPropellant: false, helm: 'crew' },
    maxCraftPerAssembly: 32,
    maxPartsPerAssembly: 600,
    islandVesselBudget: 64,
  },
  terrain: {
    requestRadarAltitude: 2000,
    requestAltitude: 50_000,
    requestSpeed: 200,
  },
  pads: {
    reservationHold: 90,
    maxStay: 300,
    stayExtension: 120,
    maxStayUpTime: 600,
    disconnectGrace: 60,
    clearAltitude: 1500,
    clearDistance: 1000,
    safingTime: 20,
    meanCycle: 150,
    keepOutRadius: { light: 300, medium: 450, heavy: 600 },
    classLimits: {
      light: { ...DEFAULT_PAD_CLASS_LIMITS.light },
      medium: { ...DEFAULT_PAD_CLASS_LIMITS.medium },
      heavy: { ...DEFAULT_PAD_CLASS_LIMITS.heavy },
    },
    restRecoveryTime: 60,
    rangeSafetyAltitude: 5000,
    rangeTop: 100_000,
    rangeWarning: 3,
    mountRadius: { light: 15, medium: 25, heavy: 40 },
    towRadius: { light: 46, medium: 144, heavy: 305 },
    preparedStay: 2 * 3600,
    preparedNotice: 600,
    preparedPerAccount: 1,
    preparedShare: 0.5,
    rollOutTime: 180,
  },
  expiry: {
    craftRetention: 180 * DAY,
    structureRetention: 365 * DAY,
    shipSlots: 30,
    structureSlots: 200,
    vehiclesPerPlace: 60,
    debrisRetention: 2 * 3600,
    debrisPerAccount: 24,
    unownedPerSoi: 5000,
    wreckRetention: 7 * DAY,
    lostDistance: 100 * AU,
    arcRetention: 24 * 3600,
    accountRetention: 400 * DAY,
    lobbyObjectCap: 50_000,
    pressureStart: 0.7,
    pressureFloor: 30 * DAY,
    sweepInterval: 3600,
    outageExtensionThreshold: 3600,
  },
  limits: {
    inputsPerSecond: 60,
    commandsPerSecond: 20,
    timeMessages: 6,
    timeMessageWindow: 10,
    subscriptionsPerSecond: 5,
    accountsPerAddressPerHour: 10,
    replanCpuBudget: 100,
    // The wire layer's 28 limits (the default document states them since the tighten step after sub-wave 3.2;
    // `WIRE_LIMIT_DEFAULTS` below names the same numbers for the wire layer; `deltaNearDistance`,
    // `deltaFarRateFloor`, `outcomeFloorShare` and `downstreamBurstStructureShare` joined them on 2026-12-01).
    upstreamBytesPerSecond: 16_000,
    upstreamBurstBytes: 80 * 1024,
    upstreamFramesPerSecond: 60,
    upstreamBurstFrames: 120,
    pingsPerSecond: 2,
    timeSyncsPerSecond: 2,
    handshakeMessages: 8,
    plansPerSecond: 1,
    quicksPerSecond: 1,
    targetsPerSecond: 5,
    seatRequestsPerSecond: 2,
    nameRequestsPerSecond: 2,
    namesPerRequest: 64,
    inputSamplesPerFrame: 128,
    sendQueueBytes: 1024 * 1024,
    sendQueueAge: 10,
    // (Half a megabit a second: what a crash breaks off is told within the tick instead of queueing for seconds.)
    downstreamBytesPerSecond: 60_000,
    downstreamBurstBytesPerSecond: 120_000,
    downstreamBurstSeconds: 60,
    downstreamBurstWindow: 600,
    deltaRateTarget: 30,
    deltaRateFloor: 10,
    deltaNearDistance: 1000,
    deltaFarRateFloor: 2,
    islandEnterFreeBytes: 256 * 1024,
    relevantFloorShare: 0.1,
    outcomeFloorShare: 0.25,
    downstreamBurstStructureShare: 0.05,
    // (The structural loan's cap, seconds of the sustained budget: the lead's decision of 2026-12-03; the starting value was 4.)
    downstreamStructureBorrow: 6,
    // (The backlog rule's time, s: the lead's decision of 2026-12-03 on the client's seed 1116.)
    downstreamOutcomeWait: 0.25,
    nearReach: 300_000,
    nearBand: 20_000,
    nearRate: 10,
    nearFarRate: 2,
    nearWarmTau: 60,
    relevantDistance: 2_000_000,
  },
  planning: {
    workerMaxEstimateMs: 50,
    weakClientCpuScore: null,
  },
  support: SUPPORT_RULES,
};

/**
 * The base every duration of `UniverseRules` runs on, by `group.field` path (ARCHITECTURE U19). A duration
 * that is not listed here is not a timer (a look-ahead of a prediction, a lead on the universe axis, a
 * measurement window of the contact solver): it is a length of universe time and has no clock of its own.
 */
export const UNIVERSE_RULE_TIMERS: Readonly<Record<string, TimerBase>> = {
  'time.readyCheckTime': 'upTime',
  'time.proposalInterval': 'upTime',
  'time.idleTime': 'upTime',
  'time.stopWindow': 'upTime',
  'time.roundTripAllowance': 'upTime',
  'time.rateChangeLead': 'upTime',
  'time.advanceRetryInterval': 'upTime',
  'time.departureNoticeTime': 'upTime',
  'time.joinCooldown': 'upTime',
  'time.homeInterval': 'upTime',
  'time.resumeWindow': 'upTime',
  'time.resumeWindowBuildChange': 'upTime',
  'time.cohortOfferWait': 'upTime',
  'time.lagCap': 'upTime',
  'claim.reservationReleaseDelay': 'ticks',
  'claim.clearingTime': 'ticks',
  'claim.clearingTimeout': 'ticks',
  'disconnect.pingInterval': 'upTime',
  'disconnect.lossTimeout': 'upTime',
  'disconnect.engineCheck': 'upTime',
  'disconnect.reconnectGrace': 'upTime',
  'contact.fragmentLifetime': 'ticks',
  'docking.hardDockDwell': 'ticks',
  'docking.softCaptureClampTime': 'ticks',
  'docking.linkBreakTime': 'ticks',
  'docking.portCooldownTime': 'ticks',
  'pads.reservationHold': 'upTime',
  'pads.maxStay': 'ticks',
  'pads.stayExtension': 'ticks',
  'pads.maxStayUpTime': 'upTime',
  'pads.disconnectGrace': 'upTime',
  'pads.safingTime': 'ticks',
  'pads.meanCycle': 'ticks',
  'pads.rangeWarning': 'ticks',
  'pads.preparedStay': 'upTime',
  'pads.preparedNotice': 'upTime',
  'pads.rollOutTime': 'upTime',
  'claim.armedTestInterval': 'ticks',
  'time.watchGroundTime': 'ticks',
  'time.reducedStep': 'ticks',
  'time.coastTimeToRails': 'ticks',
  // The scheduler's durations: the first and the last in the island's own ticks,
  // the neighbour refresh in the ticks of the island's clock.
  'time.lagZeroTau': 'ticks',
  'time.deferredSlice': 'ticks',
  'claim.neighbourRefresh': 'ticks',
  'pads.restRecoveryTime': 'ticks',
  'expiry.craftRetention': 'wall',
  'expiry.structureRetention': 'wall',
  'expiry.debrisRetention': 'wall',
  'expiry.wreckRetention': 'wall',
  'expiry.arcRetention': 'wall',
  'expiry.accountRetention': 'wall',
  'expiry.pressureFloor': 'wall',
  'expiry.sweepInterval': 'wall',
  'expiry.outageExtensionThreshold': 'wall',
  'limits.timeMessageWindow': 'upTime',
  // The limit notice and the screening window in the ticks of the clock they are about; the retry of a link or meet
  // request and the census refresh in up-time. `time.screenWindowPerRate` is a factor and `limits.replanCpuBudget` is CPU time.
  'time.limitNoticeLead': 'ticks',
  'time.screenWindowMin': 'ticks',
  'time.linkRetryInterval': 'upTime',
  'time.inviteTime': 'upTime',
  'time.inviteRetryInterval': 'upTime',
  'time.censusRefreshInterval': 'upTime',
};

// ----------------------------------------------------------------------------------------------- targets

/** What a pilot can target. A vessel target is stored with its craft id and follows lineage. */
export type TargetRef =
  | { kind: 'body'; id: BodyId }
  | { kind: 'vessel'; id: string }
  /** `portId` is the part key `craftId/instanceId` of the docking-port part on `vesselId`. */
  | { kind: 'port'; vesselId: string; portId: string };

// ------------------------------------------------------------------------------------------------- clocks

export type ClockKind = 'live' | 'cohort' | 'private' | 'shared';

/** Why a clock cannot run faster, or stops where it stops. */
export type TimeLimitKind =
  /** Thrust, atmosphere or contact on the clock: physics warp only. */
  | 'physics'
  /** The altitude ladder of the body. */
  | 'altitude'
  /** Inside a launch range. */
  | 'launchRange'
  /** The next sphere-of-influence crossing, horizon or end of a computed forecast chain. */
  | 'event'
  /** A screened encounter or the selected target's closest approach. */
  | 'encounter'
  /** Bound members who ask for less or have not answered. */
  | 'members'
  /** The carry limit of a craft whose owner has not accepted. */
  | 'carryLimit'
  /** The lead cap. */
  | 'leadCap'
  /** The island is behind (overload, or held for a reservation, terrain or its pilots; U18). */
  | 'held';

export interface TimeLimit {
  kind: TimeLimitKind;
  /** Player-facing sentence ("Cannot warp: VEGA is 12 km away and has not agreed"). */
  text: string;
  /** Vessels and accounts that cause it (empty when it is the pilot's own situation). */
  vesselIds: string[];
  accountIds: string[];
}

/** A member of a clock as shown in the time strip. */
export interface ClockMember {
  accountId: string;
  callsign: string;
  vesselId: string;
  /** Bound members share the rate; a guest never holds anyone. */
  bound: boolean;
  /** The rate this member asks for (bound members), and whether it has accepted the proposal in force. */
  requestedRate: number;
  accepted: boolean;
  /** True when the member does not block (idle, docked and quiescent, or disconnected; U6). */
  idle: boolean;
}

/** An open warp proposal (U6), ask-to-advance (U9) or question to come home to the live clock together, on a clock. */
export interface TimeProposal {
  id: string;
  kind: 'rate' | 'advance' | 'home';
  fromAccountId: string;
  fromCallsign: string;
  /** Proposed rate (kind 'rate') or the tick to advance to (kind 'advance'). */
  rate: number | null;
  toTick: number | null;
  /** Directory up-time (ms) at which the ready-check ends. */
  expiresUpMs: number;
}

/**
 * A server clock. Server and clients evaluate the same closed form from the same message:
 *   tick(up) = min(untilTick, tick0 + floor(rate x TICKS_PER_SECOND x (up - anchorUpMs) / 1000))
 * where `up` is directory up-time in ms, up to a pending change of rate (`pending`, protocol 11). A client never reports time.
 */
export interface ClockState {
  id: string;
  kind: ClockKind;
  /** The schedule: tick at `anchorUpMs`, the up-time of that anchor, and the rate (0 = hold). */
  tick0: number;
  anchorUpMs: number;
  rate: number;
  /** The tick the clock stops at (the earliest event, cap or limit), and what sets it; null when nothing does (never Infinity: see "JSON" in the file header). */
  untilTick: number | null;
  limitedBy: TimeLimit | null;
  members: ClockMember[];
  proposals: TimeProposal[];
  /**
   * THE PENDING CHANGE OF RATE (protocol 11; request lead-20, the lead's answer of 2026-12-08): in a shared universe a
   * change of rate at or below the physics warp takes effect `rules.time.rateChangeLead` after it is decided - the clock
   * runs at `rate` up to the change and at `pending.rate` from it: it reads `pending.tick` at up-time `pending.upMs` and
   * goes on from there (`clockTickAt`, `clockUpMsAt` of universe.ts: the old rate up to it, the new one from it, never
   * past `pending.tick` before `pending.upMs`; `untilTick` bounds both). The island's `rate` input of the change is
   * queued at the decision, stamped at `pending.tick` and carried when it is queued: the word and the input name one
   * tick, and a replica takes the word as the announcement of that input. At most one: a second decision before the
   * first takes effect replaces it (the universe's planner says what becomes of the input queued for the first). A
   * schedule whose change has taken effect is anchored again at it, `pending` null. Null: no change pending - the
   * schedule is the closed form above alone (every clock until the universe's planner states one).
   */
  pending: { tick: number; upMs: number; rate: number } | null;
}

/** An action the time model offers the pilot now (the keys of the time strip and of every echo label). */
export type TimeOffer =
  /** Jump to a later tick or onto another clock (U8). `inPhase` marks a jump that arrives at the wanted phase angle. */
  | { kind: 'jump'; toTick: number; toClockId: string | null; vesselId: string | null; inPhase: boolean; label: string }
  | { kind: 'hold'; label: string }
  /** Ask the group that holds or is behind `vesselId` to advance to the pilot's tick (U9). */
  | { kind: 'askAdvance'; vesselId: string; label: string }
  /** Fix a meeting tick with another pilot (U8). */
  | { kind: 'meet'; accountId: string; atTick: number; label: string }
  | { kind: 'link'; accountId: string; label: string }
  | { kind: 'follow'; accountId: string; label: string }
  /**
   * Rejoin the clock that was left after being behind (U18): a jump ONTO `toClockId` (the request
   * `jumpToClock { clockId: toClockId }`), which stands at `toTick`. `toClockId` (protocol 7):
   * every producer states it (the universe since 810443a8, the fakes since the session's fix round).
   */
  | { kind: 'rejoin'; toTick: number; toClockId: string; label: string };

/**
 * What the HUD's time strip shows: `SimSnapshot.time`. `SimSnapshot.warp` is derived
 * from it. In a session with one clock and nobody else (a `LocalSession` on its own) it is trivial:
 * `relation: 'live'`, `offset: 0`, no members, proposals or offers.
 */
export interface TimeView {
  /** The tick of the pilot's clock and of the live clock. */
  myTick: number;
  liveTick: number;
  /** Rate applied now and the highest the pilot may request now, as factors. */
  rate: number;
  maxRate: number;
  limitedBy: TimeLimit | null;
  /** The pilot's clock against the live clock, and `myTick - liveTick` in ticks. */
  relation: 'live' | 'ahead' | 'behind';
  offset: number;
  /** Kind and id of the clock; null id in a session without a directory. */
  clockId: string | null;
  clockKind: ClockKind;
  members: ClockMember[];
  proposals: TimeProposal[];
  offers: TimeOffer[];
}

/** How a vessel exists for the viewer: solid, or one of the two kinds of echo. */
export type Presence = 'solid' | 'recordedEcho' | 'projectedEcho';

// ------------------------------------------------------------------------------------------------- census

/** One conic of a published forecast chain or committed coast, valid between two ticks (ARCHITECTURE U14). */
export interface CensusPatch {
  bodyId: BodyId;
  conic: ConicElements;
  fromTick: number;
  toTick: number;
  /** True for a forecast after the head (drawn differently from committed history). */
  forecast: boolean;
}

export type CensusKind = 'ship' | 'assembly' | 'debris' | 'wreck';

/**
 * One object of the universe as every viewer receives it (the relevant set on the socket and the public
 * census of a sphere of influence). Whether it is solid or an echo for a viewer is
 * decided on the client from `head`, `horizon`, the chain, `reservedBy`, `clockId` and the viewer's own
 * clock (U2), which is why the census is one document for all viewers.
 */
export interface CensusEntry {
  /** Vessel id; `craftIds` lists the craft aboard (a target is stored by craft id and follows lineage). */
  vesselId: string;
  craftIds: string[];
  kind: CensusKind;
  name: string;
  /** Vehicle of the base craft, for the icon; owners by craft order (null = unowned). */
  vehicleId: VehicleId;
  ownerIds: (string | null)[];
  ownerCallsigns: (string | null)[];
  /** Sphere of influence the vessel is in at its head. */
  bodyId: BodyId;
  /** Committed coast and forecast chain, in time order. Empty for a landed vessel (see `landed`). */
  patches: CensusPatch[];
  /** At rest on a body: planetocentric latitude, east longitude (rad) and altitude above the reference radius (m). */
  landed: { bodyId: BodyId; latitude: number; longitude: number; altitude: number } | null;
  /** Head tick, and the horizon (tick of the next atmosphere entry or impact); null when there is none: a closed orbit clear of every surface and atmosphere, or at rest. */
  headTick: number;
  horizonTick: number | null;
  /** End of the computed forecast chain; past it the vessel is "not computed this far ahead". */
  chainEndTick: number;
  /** Clock the vessel is on when attended; null when passive. */
  clockId: string | null;
  /** Clock whose island holds the reservation (U4), null when unreserved. */
  reservedBy: string | null;
  /** Latest tick a visitor may take it to (`liveTick + advanceLimit`); null = no limit (unowned objects: unowned ships, debris). */
  limitTick: number | null;
  /** Bounding radius about the centre of mass, m. */
  radius: number;
  /** Wall time (ms since the Unix epoch) from which it is anybody's, or at which a wreck or debris goes; null: no date counts now. */
  expiresWallMs: number | null;
  /** Under thrust or otherwise integrated: its elements are refreshed at 1 Hz and at burn end. */
  thrusting: boolean;
  /** Monotonic counter of this entry's changes (the planning cache key of a target). */
  revision: number;
}

/** A screened encounter or a proximity warning of the pilot's own vessel (ARCHITECTURE 13.3 `Conjunctions`). */
export interface Conjunction {
  otherVesselId: string;
  /** Tick and miss distance (m) of the closest approach, and the relative speed there (m/s). */
  tick: number;
  distance: number;
  relSpeed: number;
  /** 'encounter': inside `Ra + Rb + encounterMargin`, the clock stops for it; 'warning': close, shown only. */
  severity: 'encounter' | 'warning';
}

// ------------------------------------------------------------------------------------------- view models

/** One lobby in the client's list. */
export interface LobbySummary {
  id: string;
  name: string;
  kind: 'public' | 'private' | 'event';
  region: string;
  /** Round trip measured by the client, ms; null before the first measurement. */
  rttMs: number | null;
  /** Pilots connected, the admission cap, pilots in flight, ships and stations stored. */
  online: number;
  softCap: number;
  flying: number;
  shipsSaved: number;
  stations: number;
  /** Live clock tick, and the rules document in force. */
  liveTick: number;
  rulesId: string;
  rulesVersion: number;
  /** One line about the time model for the list row. */
  timeModelSummary: string;
  /** Admission state; `position` and `etaSeconds` only when queued. */
  status: 'open' | 'queued' | 'maintenance' | 'incompatible';
  position: number | null;
  etaSeconds: number | null;
  /** False when the client's build or definition library differs from the lobby's ("a new version is ready"). */
  buildCompatible: boolean;
}

/** Who may take the seat of a vehicle nobody sits in: its owner, the owner's crew (pilots linked with them), or anybody, who then owns it. */
export type BoardAccess = 'owner' | 'crew' | 'anyone';

/** One pad of a site as the pad-selection screen and the directory see it. */
export interface PadState {
  siteId: SiteId;
  padId: string;
  class: PadClass;
  /**
   * 'free'; 'reserved' (briefing or transit); 'occupied' (a pilot sits in the vehicle on it); 'prepared' (a vehicle stands
   * on it ready to fly, nobody aboard); 'safing'; 'closed' (something stands on the mount).
   */
  state: 'free' | 'reserved' | 'occupied' | 'prepared' | 'safing' | 'closed';
  /**
   * What the ground around the pad is now, and since which tick of the pad's clock: 'open' (anybody may walk, drive and
   * park there), 'count' (the pilot has armed: what stands near is towed), 'hot' (from ignition until the vehicle has
   * cleared), 'safing'. `rangeFromTick` is null while it is open.
   */
  range: 'open' | 'count' | 'hot' | 'safing';
  rangeFromTick: number | null;
  /** The vehicle that stands on it, and who may board it while it is prepared; null otherwise. */
  vehicleId: VehicleId | null;
  access: BoardAccess | null;
  /** Account and vessel that hold it, when reserved or occupied. */
  accountId: string | null;
  callsign: string | null;
  vesselId: string | null;
  /** Tick at which the current interval of its timetable ends (the pad's own clock), null when free. */
  freeAtTick: number | null;
  /** Earliest slot on the live clock and the earliest cohort slot, as ticks; null when none inside the cohort horizon. */
  nextLiveTick: number | null;
  nextCohortTick: number | null;
}

/** Why a ship is still kept and until when. */
export interface ExpiryView {
  /** Wall time of removal, ms since the Unix epoch; null = kept indefinitely (attended, or protected). */
  atWallMs: number | null;
  /** The `UniverseRules.expiry` field that sets the date, e.g. 'craftRetention', and the sentence shown. */
  rule: string;
  reasonText: string;
  /** Callsign of the owner whose activity protects an assembly, when that is why it is kept. */
  protectedBy: string | null;
}

/**
 * One of the player's ships in My Ships.
 *
 * A CRAFT THAT WAS NEVER FLOWN IS NOT A SHIP (lead decision of 2026-12-03): a craft that was seated on a pad
 * and that its session has not flown to is a seat on a pad, held for `UniverseRules.pads.reservationHold` and
 * rolled back when the hold ends or the next launch is seated. It is in no `ships` list; the pad's state says
 * that it stands there (`PadState.state` 'reserved', with its `vesselId`). It becomes a ship with the
 * session's first flight to it (the pad is then 'occupied').
 */
export interface ShipRecord {
  /** The player's craft and the vessel that holds it now (an assembly id when docked). */
  craftId: string;
  vesselId: string;
  name: string;
  vehicleId: VehicleId;
  isAssembly: boolean;
  /** Callsigns of the other owners in the assembly. */
  members: string[];
  situation: string;
  bodyId: BodyId;
  /** Apoapsis and periapsis altitude (m) when in orbit; the surface location (rad) when landed. */
  orbit: { apoapsisAltitude: number; periapsisAltitude: number; inclination: number } | null;
  surface: { latitude: number; longitude: number } | null;
  crew: number;
  /** Remaining vacuum delta-v, m/s. */
  deltaVRemaining: number;
  /** Wall time the owner last flew it, ms since the Unix epoch. */
  lastFlownWallMs: number;
  expiry: ExpiryView;
  /** Maneuver nodes are stored with the ship. */
  nodesSaved: number;
  /** Who flies it now: nobody, this session, another session of the account, or another pilot at the assembly's helm. */
  sessionState: 'idle' | 'flownHere' | 'flownElsewhere' | 'flownByOther';
  flownBy: string | null;
  /** Head tick and its relation to the live clock (for "3 d 4 h ahead"). */
  headTick: number;
  presence: Presence;
  /**
   * The tick at which the craft lifted off its pad (where the mission time of a craft attached to in flight
   * counts from); null for a craft that never left one.
   */
  liftoffTick: number | null;
  /** While a pilot sits in it on its pad: the tick of the pad's clock it goes back to the hangar at; null else. */
  padUntilTick: number | null;
  /** What broke parts off the ship while its owner was not aboard; null when nothing did, and once the owner has taken its seat again. */
  damaged: ShipDamage | null;
}

/** Parts of a ship were lost to the heat of an atmosphere, to another craft, to the ground, or in a break-up; the wall time, ms since the Unix epoch. */
export interface ShipDamage {
  cause: 'burnedUp' | 'collision' | 'impact' | 'destroyed';
  wallMs: number;
}

/** One craft of an assembly in the assembly panel. */
export interface AssemblyCraftView {
  craftId: string;
  name: string;
  vehicleId: VehicleId;
  ownerId: string | null;
  ownerCallsign: string | null;
  /** True when a pilot is seated in it now. */
  attended: boolean;
  /** Seniority order in the assembly (0 = longest aboard); the anchor is the most senior craft with an unexpired owner. */
  seniority: number;
  policy: LendPolicy;
  /** Ports of this craft: part key, type, state and the craft docked there. */
  ports: { portId: string; portType: string; state: 'disabled' | 'ready' | 'occupied' | 'soft' | 'hard' | 'cooldown'; armed: boolean; peerCraftId: string | null }[];
}

/** The assembly the pilot is aboard. */
export interface AssemblyView {
  vesselId: string;
  crafts: AssemblyCraftView[];
  /** Dock links as pairs of port part keys. */
  links: { a: string; b: string }[];
  /** Craft that anchors the assembly, and the helm: who flies, from which craft. */
  anchorCraftId: string;
  helm: { accountId: string | null; callsign: string | null; craftId: string };
}

/**
 * Where a pilot is: in no ship, on a pad, standing or floating on a body, in its air, on an arc that comes down again,
 * in a closed orbit, or on the way out of the sphere of influence.
 */
export type PilotPlace = 'menu' | 'pad' | 'landed' | 'atmosphere' | 'suborbital' | 'orbit' | 'escape';

/** A pilot who is online, as another one sees them (the pilot list). */
export interface RosterEntry {
  accountId: string;
  callsign: string;
  place: PilotPlace;
  /** The ship they fly, its name and its vehicle, and the body it is at; all null in the menu. */
  vesselId: string | null;
  shipName: string | null;
  vehicleId: VehicleId | null;
  bodyId: BodyId | null;
  /** The launch site they stand at, or the one nearest to the ground under them; null where the body has none. */
  siteId: SiteId | null;
  /** The clock they are on (null in the menu), and how far it is ahead of the viewer's, in ticks (0 on the same clock, and to a viewer who is on none: against the live clock). */
  clockId: string | null;
  timeOffset: number;
  /** They sit in the vessel the viewer sits in. */
  aboard: boolean;
}

/** A line of the feed ticker and the ops log. */
export interface FeedEvent {
  id: string;
  wallMs: number;
  /** Universe tick of the event; null for out-of-fiction notices. */
  tick: number | null;
  kind: 'online' | 'launch' | 'orbit' | 'docked' | 'undocked' | 'collision' | 'landing' | 'splashdown' | 'removed' | 'rules' | 'notice' | 'quick';
  text: string;
  /** Vessels and callsigns it names (the map can focus them). */
  vesselIds: string[];
  callsigns: string[];
  /** True until the outcome is durable (decision 53 d). */
  provisional: boolean;
}

/** A prompt card: something another pilot or the server asks the player. */
export interface Prompt {
  id: string;
  kind: 'invite' | 'warpProposal' | 'advanceRequest' | 'meet' | 'link' | 'abandonChoice' | 'notice';
  fromCallsign: string | null;
  text: string;
  /** Directory up-time (ms) at which it lapses, and what lapsing means. */
  expiresUpMs: number | null;
  onExpire: 'accept' | 'decline' | 'none';
}

/** Who is where, for the title and the hub (public, cached 1 s). */
export interface PresenceSummary {
  online: number;
  flying: number;
  /** Pilots per sphere of influence. */
  byBody: Record<BodyId, number>;
  queued: number;
}

/** State of the session's link to its universe (a `LocalSession` is always 'local'). */
export interface LinkState {
  state: 'local' | 'offline' | 'connecting' | 'online' | 'reconnecting' | 'queued' | 'takenOver' | 'incompatible' | 'maintenance';
  /** Round trip and the measured input margin (how early inputs arrive for their stamped tick), ms; null when unknown. */
  rttMs: number | null;
  inputMarginMs: number | null;
  /** Seconds left of the reconnect grace while reconnecting; queue position while queued. */
  graceRemaining: number | null;
  queuePosition: number | null;
  /**
   * While queued for ADMISSION (state 'queued': the lobby is full): the estimated wait until a place frees,
   * s of wall time, beside `queuePosition`; null otherwise.
   * This is the admission queue. The LAUNCH queue (a full pad class) is a different queue and lives in
   * `ClientStores.launchQueue` (session.ts): a player can be admitted and then wait for a pad.
   */
  queueEtaSeconds: number | null;
  /** Tick up to which the pilot's island is durable (ARCHITECTURE 13.3 `Durable`); null when local. */
  durableTick: number | null;
  /** Player-facing reason for the current state when it is not 'online' or 'local'. */
  reason: string | null;
}

/** What the capability gate found. Only vendor, architecture, browser and the reason may leave the client. */
export interface CapabilityReport {
  pass: boolean;
  /** Machine-readable reason of a block and the sentence shown; null when it passed. */
  reason: 'noWebGpu' | 'noAdapter' | 'fallbackAdapter' | 'deviceFailed' | 'missingApi' | null;
  reasonText: string | null;
  /** The renderer this device can run at best; null when it is blocked. `lacks`: what keeps it from the full one (features, limits, 'mobile', 'core'). */
  tier: 'full' | 'lite' | null;
  lacks: string[];
  vendor: string;
  architecture: string;
  /** A hint only (never a block): judged by the calibration on the real renderer. */
  adapterClass: 'discrete' | 'integrated' | 'unknown';
  features: string[];
  limits: Record<string, number>;
  /** Browser family and major version; true when it is not Chromium desktop ("not tested on this browser"). */
  browser: string;
  untestedBrowser: boolean;
  mobile: boolean;
  /** Display size in device pixels, device pixel ratio, and the refresh rate once measured. */
  displayPx: [number, number];
  dpr: number;
  refreshHz: number | null;
  /** Hash of vendor, architecture, features, limits, browser major, display bucket and dpr: the key settings are stored under. */
  fingerprint: string;
}

// ===================================================================================== WIRE MESSAGES =====
// Written and owned by the `wire-protocol` package from wave 4. Nothing below this line
// is the lead's; nothing above it is a wire encoding.
//
// Every message of ARCHITECTURE 13.2 and 13.3 as a TypeScript type; the byte layout is src/net (one codec,
// shared by the browser, the bots, the gateway, the shard and the directory). Rules of this section:
//  - Numbers are plain JS numbers. A field whose wire form is a fixed grid says so ("on a grid of ..."): the
//    decoder returns grid values, so a value already on the grid travels exactly and any other value is
//    rounded to the grid by the encoder. Fields with no grid note travel exactly (float64), and must be
//    finite: a decoder refuses NaN and Infinity, as JSON would lose them (file header).
//  - Ticks are integer float64 values; a decoder refuses a tick that is not an integer.
//  - Integer fields named `seq`, `cmdId`, `reqId`, `island`, `slot`, `part`, `handle`, `revision`, counts
//    and positions are non-negative safe integers.
//  - A vessel inside an island frame is named by its SLOT, the index of its id in the island's member list
//    (`IslandEnterMessage.members`, changed only by `IslandOpMessage`): the bytes of an island frame are the
//    same for every subscriber. Strings of the per-client relevant set and near tier
//    travel as session-local handles (`HandlesMessage`); the public census documents carry their own table.
//  - The `type` tag of every message is its name; src/net maps it to a one-byte code.
//
// Who writes what: `wire-protocol` owns this section; universe-directory, netcode-client and
// server-persistence file requests against it (docs/requests). Role-to-role messages beyond `route` are
// added here by request.

/**
 * Version of the wire protocol. `HelloMessage.protocol` must equal the server's or the session is refused.
 * 7 (2026-12-03, server-persistence):
 * `resync` (client), `inputDropped` (server), the control frame's meaning and delivery, `TimeOffer` 'rejoin'
 * `toClockId`, `ShipRecord.liftoffTick`.
 * 8 (2026-12-03, server-persistence; the lead's decision on request lead-15, item 3): the `limits` of the
 * rules document, and so of the `rules` message, end with six numbers of interest management (the near
 * tier's reach, band, two rates and warm reach time, and the relevant set's default distance). Nothing else moved.
 * 9 (2026-12-07, netcode-client; the lead's decision on request contact-docking-6): `IslandOpBody` gains `stepped`,
 * a run of ticks at which the authoritative island integrated (a body of a kind a decoder of 8 cannot read, so the two
 * ends refuse each other at the hello). Nothing else moved.
 * 10 (2026-12-08, netcode-client; the lead's decision on requests universe-directory-6 and netcode-client-8): `IslandOpBody`
 * gains `input`, ONE island input in the island's own input encoding (a body of a kind a decoder of 9 cannot read: the two
 * ends refuse each other at the hello, as at every step: a build speaks one version). Nothing else moved.
 * 11 (2026-12-08, netcode-client; the lead's answers to requests lead-25, lead-20 and lead-22): THREE THINGS IN ONE VERSION -
 * the `input` body states `ahead` (how far ahead of the island it was taken: its route); the rules document carries
 * `time.rateChangeLead` and the work bound of `contact` (`islandWorkPerTick` and its six weights); `ClockState` states its
 * `pending` change of rate (the `clock` message and every message that holds a clock). Every new field at a value that
 * changes no behaviour until the universe's half reads it. Nothing else moved.
 * 12: the pilot list states ship, place, site and clock; `invite`; the helm request is gone. `RemovedShip.reason` says how
 * a flight ended ('burnedUp', 'impact', 'collision', 'crewLost') and `ShipRecord.damaged` what broke a ship that is still
 * its owner's.
 * 18: a census document names a bounded number of objects and counts the rest (`CensusUnlisted`).
 * 19: a vessel's state holds the wear of its parts.
 * 20: a vessel's state holds the modules of each part in one block, by the tables of their fields.
 * 21: an owner who gives a craft up says whether it is scrapped; a ship on its pad states the end of its stay.
 * 22: the rules state how many vehicles may stand in one place, and no shorter terms for those who visited once.
 * 23: a vessel's state holds its stations, and the island's inputs are samples and acts of a station.
 */
export const WIRE_PROTOCOL_VERSION = 23;

/**
 * The wire layer's limits as the DEFAULT rules document states them (`DEFAULT_UNIVERSE_RULES.limits`: one
 * statement of each number). Every rules document carries these fields since the tighten step after
 * sub-wave 3.2, so nothing is completed from this table any more; it is what a test or a tool that builds
 * limits in code starts from. Units as on the fields.
 */
export const WIRE_LIMIT_DEFAULTS = {
  upstreamBytesPerSecond: DEFAULT_UNIVERSE_RULES.limits.upstreamBytesPerSecond,
  upstreamBurstBytes: DEFAULT_UNIVERSE_RULES.limits.upstreamBurstBytes,
  upstreamFramesPerSecond: DEFAULT_UNIVERSE_RULES.limits.upstreamFramesPerSecond,
  upstreamBurstFrames: DEFAULT_UNIVERSE_RULES.limits.upstreamBurstFrames,
  pingsPerSecond: DEFAULT_UNIVERSE_RULES.limits.pingsPerSecond,
  timeSyncsPerSecond: DEFAULT_UNIVERSE_RULES.limits.timeSyncsPerSecond,
  handshakeMessages: DEFAULT_UNIVERSE_RULES.limits.handshakeMessages,
  plansPerSecond: DEFAULT_UNIVERSE_RULES.limits.plansPerSecond,
  quicksPerSecond: DEFAULT_UNIVERSE_RULES.limits.quicksPerSecond,
  targetsPerSecond: DEFAULT_UNIVERSE_RULES.limits.targetsPerSecond,
  seatRequestsPerSecond: DEFAULT_UNIVERSE_RULES.limits.seatRequestsPerSecond,
  nameRequestsPerSecond: DEFAULT_UNIVERSE_RULES.limits.nameRequestsPerSecond,
  namesPerRequest: DEFAULT_UNIVERSE_RULES.limits.namesPerRequest,
  inputSamplesPerFrame: DEFAULT_UNIVERSE_RULES.limits.inputSamplesPerFrame,
  sendQueueBytes: DEFAULT_UNIVERSE_RULES.limits.sendQueueBytes,
  sendQueueAge: DEFAULT_UNIVERSE_RULES.limits.sendQueueAge,
  downstreamBytesPerSecond: DEFAULT_UNIVERSE_RULES.limits.downstreamBytesPerSecond,
  downstreamBurstBytesPerSecond: DEFAULT_UNIVERSE_RULES.limits.downstreamBurstBytesPerSecond,
  downstreamBurstSeconds: DEFAULT_UNIVERSE_RULES.limits.downstreamBurstSeconds,
  downstreamBurstWindow: DEFAULT_UNIVERSE_RULES.limits.downstreamBurstWindow,
  deltaRateTarget: DEFAULT_UNIVERSE_RULES.limits.deltaRateTarget,
  deltaRateFloor: DEFAULT_UNIVERSE_RULES.limits.deltaRateFloor,
  deltaNearDistance: DEFAULT_UNIVERSE_RULES.limits.deltaNearDistance,
  deltaFarRateFloor: DEFAULT_UNIVERSE_RULES.limits.deltaFarRateFloor,
  islandEnterFreeBytes: DEFAULT_UNIVERSE_RULES.limits.islandEnterFreeBytes,
  relevantFloorShare: DEFAULT_UNIVERSE_RULES.limits.relevantFloorShare,
  outcomeFloorShare: DEFAULT_UNIVERSE_RULES.limits.outcomeFloorShare,
  downstreamBurstStructureShare: DEFAULT_UNIVERSE_RULES.limits.downstreamBurstStructureShare,
  downstreamStructureBorrow: DEFAULT_UNIVERSE_RULES.limits.downstreamStructureBorrow,
  downstreamOutcomeWait: DEFAULT_UNIVERSE_RULES.limits.downstreamOutcomeWait,
};

export type WireLimits = UniverseRules['limits'];

/**
 * The limits of a rules document. Every document states the wire fields since the tighten step after
 * sub-wave 3.2 (the default document has them and a rules file is the default with its own values over
 * it), so this is the document's own block; a limits object built in code that leaves one out is refused
 * by the compiler. Kept as the one place the wire layer reads its limits from.
 */
export function wireLimits(rules: Pick<UniverseRules, 'limits'>): WireLimits {
  return rules.limits;
}

/**
 * Ranges of the numbers clients send (the codec refuses a value outside them). Distances m,
 * rates kg/s, durations s. Ids are printable ASCII of at most `maxIdBytes`; names and phrases at most
 * `maxNameBytes` of UTF-8 without control characters.
 */
export const WIRE_RANGES = {
  maxIdBytes: 128,
  maxNameBytes: 64,
  /** `Subscriptions.relevantDistance`, m. */
  relevantDistanceMax: 1e9,
  /** `transfer.rate`, kg/s. */
  transferRateMax: 1e5,
  /** `advanceLimit.seconds`: at most the default lead cap (250 years). */
  advanceLimitMaxSeconds: 250 * 365.25 * 86400,
  /** A SAS hold direction must be a unit vector to within this. */
  unitTolerance: 1e-3,
  /** Input margins reported, ms (clamped). */
  marginMaxMs: 60_000,
} as const;

/**
 * Protocol constants of ARCHITECTURE 13 that are not rules of the universe (the universe's timers are
 * `UniverseRules` fields: the ping interval, the loss timeout, the reconnect grace, the round-trip allowance
 * and the gateway's rate limits are read from the rules document in force).
 */
export const WIRE_CONSTANTS = {
  /** Each `Input` message repeats the control changes of the last this-many ms (13.3). */
  inputRepeatMs: 250,
  /** The gateway keeps every input with the tick it was applied at for this long (16.1). */
  inputBufferMs: 5000,
  /** Reconnect backoff: these waits in order, then `reconnectSteadyMs` for ever, each with +/- `reconnectJitter`; while the seat is held no wait is longer than the third. */
  reconnectBackoffMs: [500, 1000, 2000, 4000, 8000] as readonly number[],
  reconnectSteadyMs: 15_000,
  reconnectJitter: 0.25,
  /** The client's replica never predicts further ahead of the server's clock than this (13.5). */
  maxPredictionMs: 500,
  /** A gateway closes a socket whose handshake has not reached the welcome in this long (refusal 'timeout'). */
  handshakeTimeoutMs: 10_000,
  /** A gateway remembers this many request ids of a session, to answer a request sent again after a resume once. */
  requestMemory: 256,
  /** Largest frame a server accepts from a client, and the largest frame anyone accepts, bytes. */
  maxClientFrameBytes: 64 * 1024,
  maxFrameBytes: 8 * 1024 * 1024,
  /**
   * Most entries of `ShipsMessage.removed`: a gateway session keeps the newest this many of what it is handed,
   * and the codec refuses a longer list either way. A bound of the layout, not a rule; the age bound of the
   * same list is the rule `expiry.accountRetention`.
   */
  removedShipsMax: 64,
} as const;

// --------------------------------------------------------------------------------------- shared parts

/** A craft's or the pilot's continuous controls in wire units: what the server latches and both sides step with. */
export interface WireControls {
  /** Throttle, 0..255 (u8): throttle = throttle / 255. */
  throttle: number;
  /** Pitch, yaw, roll and RCS translation per VES axis, -127..127 (i8): axis = value / 127. */
  pitch: number;
  yaw: number;
  roll: number;
  tx: number;
  ty: number;
  tz: number;
}

/**
 * The applied control state of a vessel as island frames carry it: the latched pilot controls plus the SAS
 * and RCS state, which is everything the replica needs to predict another pilot's vessel.
 */
export interface WireControlState extends WireControls {
  sasEnabled: boolean;
  rcsEnabled: boolean;
  fineControl: boolean;
  sasMode: import('./controls').SasMode | import('./controls').SasTargetMode;
  /** Hold direction of a maneuver or target mode, unit vector in inertial (ICRF-parallel) axes, float32 values; null when the mode needs none. */
  sasHold: import('../math/vec3').Vec3 | null;
  /**
   * The velocity the prograde / normal / radial holds refer to (the seat's state in the island, its input
   * `kind: 'reference'`): the surface or the orbit. The target modes refer to the target (`sasMode`).
   */
  velocityReference: 'surface' | 'orbit';
}

/** A blob in another codec (the island codec, the vessel codec), deflated by the application or not. */
export interface WireBlob {
  encoding: 'raw' | 'deflate-raw';
  /** Length of the blob after inflation (= `bytes.length` when raw). */
  rawLength: number;
  bytes: Uint8Array;
}

/** An answer offered with a refused time request or seat (the lead's `TimeOffer`). */
export type WireOffer = TimeOffer;

// ------------------------------------------------------------------------------------- session (13.2)

/** Client -> server, first message on a socket. */
export interface HelloMessage {
  type: 'hello';
  protocol: number;
  /** Client build id and the hash of its definition library (`DefLibrary` bundle). */
  build: string;
  defsHash: string;
  /** Calibration CPU score; null before the calibration ran. */
  cpuScore: number | null;
  /** Resume a session inside the reconnect grace: the session token of `WelcomeMessage` and the last relevant-set sequence number applied (null = none). */
  resume: { session: string; relevantSeq: number | null } | null;
}

/** Server -> client: the nonce to sign (the client signs nonce || serverId || build). */
export interface ChallengeMessage {
  type: 'challenge';
  nonce: Uint8Array;
  serverId: string;
}

/** Client -> server: the account and the device key's signature of the challenge. */
export interface AuthMessage {
  type: 'auth';
  accountId: string;
  signature: Uint8Array;
}

/**
 * Where a resumed session was seated again (U8b); the server follows with `clock`, `islandEnter` and the
 * relevant set. A session resumed without a seat has `vesselId: null`; one that was waiting in the launch queue
 * carries the waiting request in `queued`, and the universe re-sends `spawnQueued` after the resume (a queued
 * request of a session lost past the reconnect grace is dropped with the session).
 */
export interface ResumedSeat {
  vesselId: string | null;
  queued: Omit<SpawnQueuedMessage, 'type'> | null;
  clockId: string | null;
  /** The relevant-set sequence number the server continues from (the client's, when it still had it; null = a full set follows). */
  relevantSeq: number | null;
  /** The last input the universe applied for this pilot: the client retires every input up to it and sends the rest again. */
  lastInputSeq: number;
}

/** Server -> client: the session is open. */
export interface WelcomeMessage {
  type: 'welcome';
  /** Short-lived session token for this socket and for `Hello.resume` inside the grace. */
  session: string;
  accountId: string;
  callsign: string;
  /** The rules document in force (the full document follows as `rules` when the client's is older). */
  rulesId: string;
  rulesVersion: number;
  liveClock: ClockState;
  /** Server wall time and directory up-time when this message was sent, ms (the first time-sync sample). */
  serverMs: number;
  upMs: number;
  /** Non-null when `Hello.resume` was honoured. */
  resumed: ResumedSeat | null;
}

/** Why the server refused or ended a session. */
export type SessionRefusal =
  /** Protocol version, client build or definition library differ ("a new version is ready"). */
  | 'protocol'
  | 'build'
  | 'defsHash'
  /** The signature did not verify, or the account is unknown. */
  | 'auth'
  /** The session token is unknown or its grace ended: start a new session. */
  | 'resume'
  /** This role is in standby (a stage move): try the next candidate at once. */
  | 'standby'
  | 'maintenance'
  /** The admission cap is reached; `queue` says where the client stands. */
  | 'full'
  /** A frame did not decode, or a message came that the session's state does not accept. */
  | 'malformed'
  | 'outOfOrder'
  | 'rateLimited'
  /** The handshake did not complete in time. */
  | 'timeout'
  /** This kind of session may not send that: a watcher asked for more than to look. */
  | 'kind';

/** Server -> client: the session is refused (or ended); the server closes the socket after it. */
export interface RefusedMessage {
  type: 'refused';
  reason: SessionRefusal;
  /** Player-facing sentence. */
  text: string;
  /** When the client may try again, ms; null = at its own backoff. */
  retryAfterMs: number | null;
  queue: { position: number; etaSeconds: number } | null;
}

/** Server -> client: another session of the account attached; this one stops sending and is closed. */
export interface TakenOverMessage {
  type: 'takenOver';
  text: string;
}

/** Either side: an orderly end of the session (an explicit leave, a drain, maintenance). */
export interface ByeMessage {
  type: 'bye';
  reason: 'leave' | 'drain' | 'maintenance' | 'lost';
  text: string;
}

/** Client -> server: launch from a pad at a slot. Answered by `seatResult`, after `spawnQueued` updates when the pads of the class are full. */
export interface SpawnMessage {
  type: 'spawn';
  reqId: number;
  request: import('./session').SpawnRequest;
}

/** Client -> server: take the seat of one of the account's craft; the clock is honoured only as U8b allows. */
export interface AttachMessage {
  type: 'attach';
  reqId: number;
  vesselId: string;
  clockId: string | null;
}

/** Client -> server: leave the seat (U16). Answered by `commandResult` with `cmdId = reqId`. */
export interface DetachMessage {
  type: 'detach';
  reqId: number;
}

/** Client -> server: leave the launch queue of a spawn request (user decision of 2026-11-13). */
export interface SpawnCancelMessage {
  type: 'spawnCancel';
  reqId: number;
}

/** Server -> client: the answer to a spawn or an attach. */
export interface SeatResultMessage {
  type: 'seatResult';
  reqId: number;
  result: import('./session').SeatResult;
}

/**
 * Server -> client: every pad slot the vehicle's class can use is taken at the requested time, so the
 * request waits in a VISIBLE QUEUE (user decision of 2026-11-13): the player's place and an honest wait.
 * Sent when the request is queued and whenever the place or the estimate changes; the request ends with
 * `seatResult` (seated, or refused) or with the client's `spawnCancel`.
 */
export interface SpawnQueuedMessage {
  type: 'spawnQueued';
  reqId: number;
  /** 1 = next. */
  position: number;
  /** Estimated wait until a pad of the class is free: seconds of wall time from `serverMs`, from the pad timetable (an estimate). */
  etaSeconds: number;
  /** The server's wall clock when this was sent, ms since the Unix epoch. */
  serverMs: number;
  padClass: PadClass;
  /**
   * Why the estimate is longer than the plain plan of the timetable (`LaunchDelay`); null or absent while it
   * is the planned one. An estimate may shrink without a reason; whenever it GROWS the message carries one
   * (lead decision F12 of 2026-12-01). A decoded message states what the sender stated.
   */
  reason?: LaunchDelay | null;
}

/**
 * Why a launch-queue estimate grew (lead decision F12): a kind the menu puts
 * into words and the seconds it adds. The server sends no sentence.
 *  'padOccupied'   the craft on the pad the request waits for is still there past its planned cycle: the
 *                  estimate now runs to the end of its booked stay (`pads.maxStay` and the safing after it);
 *  'stayExtended'  that craft has extended its stay (`pads.stayExtension`);
 *  'padWithdrawn'  a pad of the class was taken out of use, and the request waits for another.
 * A further kind is a change of the layout: a request against the wire.
 */
export interface LaunchDelay {
  kind: 'padOccupied' | 'stayExtended' | 'padWithdrawn';
  /** How much longer the wait is for it than the estimate it replaces ("up to this much more"), s of wall time; finite, not negative. */
  seconds: number;
}

// ------------------------------------------------------------------------------- client -> server (13.3)

/** One control sample: the controls the pilot set at `applyTick`. */
export interface InputSample extends WireControls {
  /** Increases by one per sample within a session (a resumed session continues the sequence). */
  seq: number;
  applyTick: number;
  /** Hold direction for a maneuver or target SAS mode, unit vector in inertial axes, float32 values; null otherwise. */
  sasHold: import('../math/vec3').Vec3 | null;
}

/** Client -> server, while flying: the newest samples, repeating the changes of the last `inputRepeatMs` that are not yet acknowledged; oldest first. */
export interface InputMessage {
  type: 'input';
  samples: InputSample[];
}

/** A command of the seat (ARCHITECTURE 13.3 `Command`; `PlayerCommands` minus planning and time). Port and part arguments are part keys. */
export type WireCommand =
  | { kind: 'stage' }
  | { kind: 'abort' }
  | { kind: 'sas'; on: boolean }
  | { kind: 'sasMode'; mode: import('./controls').SasMode | import('./controls').SasTargetMode }
  | { kind: 'rcs'; on: boolean }
  | { kind: 'legs' }
  | { kind: 'lights' }
  | { kind: 'fineControl'; on: boolean }
  | { kind: 'armPort'; portId: string; armed: boolean }
  | { kind: 'undock'; portId: string }
  | { kind: 'controlPoint'; partKey: string | null }
  | { kind: 'lendPolicy'; craftId: string; policy: Partial<LendPolicy> }
  | { kind: 'advanceLimit'; craftId: string; seconds: number }
  | { kind: 'transfer'; from: string; to: string; resource: import('./defs').ResourceId; rate: number }
  | { kind: 'crossfeed'; portId: string; on: boolean }
  | { kind: 'rename'; craftId: string; name: string }
  /** `scrap`: and out of the universe with it, unless it is docked to somebody's craft or somebody else sits in it. */
  | { kind: 'abandon'; craftId: string; scrap: boolean }
  /** Have a vehicle stood ready on a pad (null: whichever is free) with nobody aboard. Needs no seat; `abandon` takes it back to the hangar. */
  | { kind: 'prepare'; vehicleId: VehicleId; site: SiteId; pad: string | null; name: string; access: BoardAccess }
  /** The velocity reference of the SAS holds: applied at the stamped tick as the island's `reference` input. */
  | { kind: 'velocityReference'; reference: 'surface' | 'orbit' }
  | { kind: 'cycleVessel'; direction: 1 | -1 };

/** Client -> server: a command stamped with the tick the pilot pressed it at; answered by `commandResult`. */
export interface CommandMessage {
  type: 'command';
  /** Unique within the session; shared with `time` and `detach` (`reqId`). */
  cmdId: number;
  tick: number;
  command: WireCommand;
}

/** A time request (13.3 `Time`). */
export type TimeRequest =
  /** Index into WARP_LEVELS (U6, U7). */
  | { kind: 'setRate'; warpIndex: number }
  | { kind: 'warpTo'; tick: number }
  | { kind: 'jumpToTick'; tick: number }
  | { kind: 'jumpToClock'; clockId: string }
  | { kind: 'hold'; on: boolean }
  /** Come home to the live clock with the ship as it is: at rest on the ground, or on a stable orbit. */
  | { kind: 'home' }
  | { kind: 'link'; accountId: string }
  | { kind: 'unlink'; accountId: string }
  | { kind: 'follow'; accountId: string | null }
  | { kind: 'meet'; accountId: string; atTick: number }
  | { kind: 'reply'; proposalId: string; accept: boolean }
  | { kind: 'askAdvance'; vesselId: string }
  /** Ask a pilot who is behind to jump to the asker's clock; accepted with `reply`. */
  | { kind: 'invite'; accountId: string };

/** Client -> server: a time request stamped with the pilot's tick (U7); answered by `commandResult`, with the reason and an alternative when refused. */
export interface TimeMessage {
  type: 'time';
  cmdId: number;
  tick: number;
  request: TimeRequest;
}

/** Client -> server: the pilot's target. */
export interface TargetMessage {
  type: 'target';
  ref: TargetRef | null;
}

/** Client -> server: replace the given parts of the session's subscriptions (absent keys keep their value). */
export interface SubscribeMessage {
  type: 'subscribe';
  change: import('./session').Subscriptions;
}

/** Client -> server: the pilot's maneuver nodes and target for one craft, opaque to the simulation (at most 1 Hz). */
export interface PlanMessage {
  type: 'plan';
  craftId: string;
  data: Uint8Array;
}

/**
 * What pilots can say to each other, by the id on the wire. A fixed list: strangers share the universe and nobody
 * moderates it, so there is no free text.
 */
export const QUICK_PHRASES: Readonly<Record<string, string>> = {
  hello: 'Hello!',
  yes: 'Yes.',
  no: 'No.',
  thanks: 'Thanks!',
  coming: 'On my way.',
  wait: 'Wait for me.',
  follow: 'Follow me.',
  dock: "Let's dock.",
  ready: 'Ready.',
  go: 'Go!',
  launching: 'Launching.',
  hold: 'Hold still, I am docking.',
  help: 'I need help.',
  nice: 'Nice flying!',
  sorry: 'Sorry!',
  bye: 'Goodbye!',
};

/**
 * Client -> server: a phrase of `QUICK_PHRASES` to one pilot, or to everybody online (null). It arrives, at the sender
 * too, as a `feed` line of kind 'quick' with the sender's callsign.
 */
export interface QuickMessage {
  type: 'quick';
  phrase: string;
  toAccountId: string | null;
}

/** Either side: keep-alive (every `disconnect.pingInterval`); answered by `pong` with the same `seq`. */
export interface PingMessage {
  type: 'ping';
  seq: number;
}

export interface PongMessage {
  type: 'pong';
  seq: number;
}

/** Client -> server: a time-sync probe; `clientMs` is the client's clock when sent. */
export interface TimeSyncMessage {
  type: 'timeSync';
  seq: number;
  clientMs: number;
}

/** Server -> client: the answer, with the server's wall clock at receipt and at send, and the directory up-time at send (ms). */
export interface TimeSyncReplyMessage {
  type: 'timeSyncReply';
  seq: number;
  clientMs: number;
  serverRecvMs: number;
  serverSendMs: number;
  upMs: number;
}

// ------------------------------------------------------------------------------- server -> client (13.3)

/** Server -> client: session-local handles for strings; sent before the first message that uses them. */
export interface HandlesMessage {
  type: 'handles';
  entries: { handle: number; id: string }[];
}

/** Server -> client: the pilot's clock (`role: 'own'`) or the live clock (`'live'`) changed (5.2), with what the time strip needs that the clock does not hold. */
export interface ClockMessage {
  type: 'clock';
  role: 'own' | 'live';
  clock: ClockState;
  /** Highest rate the pilot may request now, as a factor. */
  maxRate: number;
  /** The actions the time model offers the pilot now. */
  offers: TimeOffer[];
}

/** Server -> client: the complete state of the pilot's island, on entering it or when it re-formed (7.2). */
export interface IslandEnterMessage {
  type: 'islandEnter';
  /** The island's number in every frame of this island (u32, unique in the lobby while the island lives). */
  island: number;
  islandId: string;
  /** The clock the island is on. An island can arrive before the word of the pilot's new clock, which waits to be durable: by this the client knows that the clock it holds says nothing of the island. */
  clockId: string;
  epoch: number;
  tick: number;
  /** Vessel ids in slot order: frames name a vessel by its index here. */
  members: string[];
  /** The island in the island codec (src/sim/island, `island-core`), opaque to the wire layer. */
  state: WireBlob;
}

/**
 * What a structural operation does; parts by index in `Vessel.parts`. A `slot` (and
 * a rebase's `anchor`) is the SENDER's: the slot the vessel had on the island that executed the operation, at
 * the moment it did. Inside a step slots shift, so it is informational: a receiver finds its member by
 * `IslandOpMessage.vesselId`, never by a slot of the body.
 */
export type IslandOpBody =
  /** `separateVessel` at the cut joints (the child part of each cut joint); the new vessels are appended to the members in this order. */
  | { op: 'split'; slot: number; cutJoints: number[]; newVesselIds: string[] }
  /** The docking merge of `other` into `base` through the two ports, at a roll step; `other`'s slot is removed. */
  | { op: 'merge'; base: number; other: number; basePort: number; otherPort: number; rollStep: number }
  | { op: 'destroy'; slot: number; parts: number[]; cause: 'impact' | 'overheat' | 'overstress' | 'explosion' | 'collision' }
  /** Soft capture on between two ports; `state` is the constraint's initial state in the island codec's form. */
  | { op: 'capture'; a: number; aPort: number; b: number; bPort: number; state: Uint8Array }
  | { op: 'release'; a: number; aPort: number; b: number; bPort: number }
  /** A vessel enters the island (appended), in the vessel codec. */
  | { op: 'add'; vesselId: string; vessel: WireBlob }
  | { op: 'remove'; slot: number; reason: 'left' | 'destroyed' | 'removed' }
  /**
   * A new reference orbit: the anchor's slot and the orbit's state about its body, BCI, float64. `tick` is the
   * tick the orbit's state `r`, `v` is of, a whole tick. By the stamp rule it always EQUALS the message's
   * `tick` (an encoder and a decoder refuse any other); it is in the body so that an island handed the body
   * alone cannot take the orbit at another tick.
   */
  | { op: 'rebase'; anchor: number; bodyId: BodyId; r: import('../math/vec3').Vec3; v: import('../math/vec3').Vec3; tick: number }
  /** The complete state of one vessel (the answer to a checksum mismatch). */
  | { op: 'replace'; slot: number; vessel: WireBlob }
  /**
   * A threshold outcome the authoritative island journals for one member after a step (island-core
   * `OutcomeOp`): what happened (each kind once, in the island's order) and the WHOLE member in the island
   * codec's own form (`encodeMember`), carried opaquely, at most `MAX_OUTCOME_MEMBER_BYTES`. A predicting
   * replica holds at the limit and applies it when it arrives. Reliable and counted against the downstream
   * budget like every island operation (about 2.2 kB for a capsule, 7.7 kB for a 42-part stack).
   */
  | { op: 'outcome'; slot: number; outcomes: WireThresholdOutcome[]; member: Uint8Array }
  /**
   * A pose-only correction of one member (island-core `PoseOp`): position and velocity of its VES origin in
   * the island's frame (BCI of the island's body, or the offset from the reference point where the island has
   * a reference orbit), float64; attitude (VES to inertial, unit) on the delta's grid (smallest three, 2^-34);
   * body rates on the delta's grid (1 urad/s). The receiver holds `canonicalPoseOp(op)`, which is what the
   * sender's island applies too. Beyond the island's correction bounds the server sends `replace`.
   */
  | { op: 'pose'; slot: number; r: import('../math/vec3').Vec3; v: import('../math/vec3').Vec3; q: import('../math/quat').Quat; w: import('../math/vec3').Vec3 }
  /**
   * THE SCHEDULE (protocol 9; request contact-docking-6 and the lead's decision of 2026-12-07: WHERE AN AUTHORITATIVE
   * ISLAND INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD): a run of `count` ticks from `first` at which the
   * authoritative island INTEGRATED (a step from each of `first` ... `first + count - 1`; island-core
   * `AdvanceReport.stepped`); at every other tick it advanced on rails. `first` is a whole tick, `count` at least 1 and
   * at most the codec's bound (src/net/codec/messages.ts `MAX_STEPPED_RUN_TICKS`: a sender cuts a longer run into
   * adjacent records, which a receiver joins: src/sim/island/schedule.ts `joinRuns`). The message is STAMPED at
   * `first + count` (the tick the island stood at when the run was complete; an encoder and a decoder refuse any
   * other), its `vesselId` is '' (the record is the island's, not a member's: no receiver looks a member up for it;
   * the one kind with an empty id) and its `checksum` null. A replica follows it: src/sim/island/schedule.ts.
   */
  | { op: 'stepped'; first: number; count: number }
  /**
   * AN ISLAND INPUT (protocol 10; the lead's decision on requests universe-directory-6 and netcode-client-8: ONE operation
   * carries every island input a replica must apply that no other message carries, in place of the island said again): the
   * input IN THE ISLAND'S OWN INPUT ENCODING (`encodeIslandInput` of src/sim/island: its codec version, then the input as an
   * island blob writes a queued one), never a second encoding of it; opaque to the wire but for its head, the codec version
   * (u16), the kind (u8) and THE TICK (float64, little-endian, bytes 3 to 10).
   * THE STAMP RULE: the message is stamped at the input's tick (an encoder and a decoder refuse any other, as for
   * `rebase`): the tick the authoritative island applies it at (an input applied late is sent restamped there). Its
   * `vesselId` is the input's (`vesselId` of the kinds that name one) or '' (`add`, `rate`, `mergeAt`, `clearing`); its
   * `checksum` null. At most `MAX_ISLAND_INPUT_BYTES`.
   * `ahead` (protocol 11): HOW FAR AHEAD OF THE AUTHORITATIVE ISLAND THE INPUT WAS TAKEN, ticks - 0 when the island took it
   * in the call (it stood at the stamp), k > 0 when it QUEUED it, standing at `tick - k`. The two routes apply differently:
   * one taken in the call where its stamp stands among the operations, before those its call made; a queued one at the
   * head of the advance from its stamp, after the operations of the step that ended there, in the canonical order of the
   * inputs due there - and a stream carries a queued input WHEN IT IS QUEUED. A replica applies it by the route `ahead`
   * states, a queued one given to its island's queue where the authoritative island stood (`tick - ahead`); nothing of the
   * route is inferred from the frames around it. A kind `INPUT_REPLICATION` marks authoritative-only is refused
   * (src/client/net/replica.ts).
   * What a stream sends as this operation, and when: docs/requests/universe-directory-43.md; `ahead`.
   */
  | { op: 'input'; input: Uint8Array; ahead: number };

/**
 * Largest island input an `input` operation carries, bytes (protocol 10). The largest input is an `add`: the vessel's own
 * bytes (at most a wire blob's, src/net `MAX_BLOB_BYTES`, 6 MiB) and at most 297 B of its own (the island codec version,
 * its kind, tick, an account id of the wire's bound, sequence, the vessel's length, its tick of birth and old head), the
 * rest rounded up; every other kind is a few hundred bytes at most (a seat 71 B, a `lights` command 52 B, a rate 32 B).
 */
export const MAX_ISLAND_INPUT_BYTES = 6 * 1024 * 1024 + 512;

/** A threshold outcome of a member, as the island names them (island-core `ThresholdOutcome`; a type test keeps the two equal). */
export type WireThresholdOutcome = 'partDestroyed' | 'jointBroken' | 'crewLost' | 'chuteFailed' | 'touchdown' | 'splash' | 'splashed' | 'asleep' | 'awake';

/** Largest member blob an `outcome` operation carries, bytes (a 42-part stack is about 7.7 kB). */
export const MAX_OUTCOME_MEMBER_BYTES = 64 * 1024;

/** The check both sides compute after an operation: parts, a hash of the craft ids in order, and the summed mass (compared to 1e-9 relative). */
export interface IslandOpChecksum {
  partCount: number;
  /** FNV-1a 32-bit over the vessel's craft ids joined by '\n' (src/net `craftListHash`). */
  craftHash: number;
  massKg: number;
}

/** Server -> client: a structural change at a tick, executed by both sides (reliable). */
export interface IslandOpMessage {
  type: 'islandOp';
  island: number;
  epoch: number;
  /** THE STAMP: the tick the server's island stood at when the operation was complete. The client applies it when its own island stands at this tick: after its own step from tick - 1, before the inputs and the step of this tick. */
  tick: number;
  /**
   * The island's count of its operations: it increases by one per operation at the SENDER, and the operations
   * of one stamp are applied in its order (`tick`, then `seq`). What a client RECEIVES is NOT contiguous: a gap
   * means outcomes were superseded (a later `outcome` of the same vessel took the place of one that was still
   * waiting to be sent; no other operation is ever dropped), and a gap is no fault. Every operation that is not
   * an `outcome` arrives in strictly increasing `seq`. An `outcome` arrives after every operation of a lower
   * `seq` that is not an outcome, and before every operation of a higher `seq` that names its own vessel; it
   * may arrive AFTER operations of a higher `seq` that name other vessels (it waits its turn under the
   * downstream budget while they are sent ahead). A receiver applies by stamp and `seq`, never by arrival.
   */
  seq: number;
  /**
   * The vessel the operation names, by the id it had BEFORE the operation (the member at the body's slot; the
   * anchor of a rebase; the vessel added). `AppliedOp.vesselId` of the island. The receiver finds its member
   * by this, never by the body's slot. Never empty but for a `stepped` record, whose id is always '' (protocol 9), and an
   * `input` of a kind that names no vessel (protocol 10); an encoder and a decoder refuse an empty id of any other kind, a
   * `stepped` record that names one, and an `add` of another id.
   */
  vesselId: string;
  body: IslandOpBody;
  /** The result for the vessel the operation leaves at `body`'s first slot (the base for a merge); null for `remove`, `stepped` and `input`. */
  checksum: IslandOpChecksum | null;
}

/** One stepped vessel of a key: the exact pose, ISL frame (offsets from the island's reference orbit at the tick). */
export interface KeyVessel {
  slot: number;
  /** Position and velocity offsets, m and m/s, float64 (exact). */
  pos: import('../math/vec3').Vec3;
  vel: import('../math/vec3').Vec3;
  /** Attitude (VES -> inertial axes) and angular velocity (VES axes, rad/s), float32 values. */
  att: import('../math/quat').Quat;
  rate: import('../math/vec3').Vec3;
  /**
   * The vessel's non-gravitational acceleration at the key (thrust over mass, island axes, m/s^2), float32
   * values; null when it is not thrusting. Deltas of a thrusting vessel are predicted from it (position
   * key + v dt + a dt^2 / 2, velocity key + a dt), which keeps their residuals small under thrust; the residuals'
   * quantisation and its bounds are those of every delta. A coasting vessel's key costs nothing for it.
   */
  acc: import('../math/vec3').Vec3 | null;
  controls: WireControlState;
}

/** Server -> client, 1 Hz: the exact state of every stepped vessel of the island at `tick`. */
export interface IslandKeyMessage {
  type: 'islandKey';
  island: number;
  tick: number;
  vessels: KeyVessel[];
}

/**
 * The POSE group of a delta: residuals against the last key, in fixed units.
 *  - position: 1/64 mm (a 1 mm grid when `coarsePos`), against keyPos + keyVel x (tick - keyTick) / 120;
 *  - velocity: 1 um/s (16 um/s when `coarseVel`), against keyVel;
 *  - attitude: smallest three of the unit quaternion (the largest component, `attLargest`, is dropped and
 *    made positive) on a 2^-34 grid; residuals against the key's attitude advanced by its rate to first
 *    order and normalised, unless `attAbsolute` (the components themselves on the grid);
 *  - angular velocity: 1 urad/s, against the key's rate.
 * `src/net` `quantizePose` / `dequantizePose` are the two sides; both use only IEEE-exact operations, so the
 * reconstruction is bit-identical in every runtime. Quantisation error: 7.8 um, 0.5 um/s, 2e-10 rad, 0.5 urad/s.
 */
export interface DeltaPose {
  coarsePos: boolean;
  coarseVel: boolean;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  attLargest: 0 | 1 | 2 | 3;
  attAbsolute: boolean;
  qa: number;
  qb: number;
  qc: number;
  wx: number;
  wy: number;
  wz: number;
}

/** Fast part state of a delta (PART-FAST): what changed against the key. */
export type PartFastEntry =
  /** Gimbal about the part's X and Z axes on a 1e-4 rad grid (-3.2767 .. 3.2767 rad). */
  | { kind: 'engine'; part: number; ignited: boolean; flameout: boolean; gimbalX: number; gimbalZ: number }
  /** Deployment 0..255 (stowed .. deployed). */
  | { kind: 'legs'; part: number; deploy: number; broken: boolean }
  /** Inflation 0..255 (none .. full canopy). */
  | { kind: 'chute'; part: number; state: import('./sim').ChuteState; inflation: number };

/** A vessel in contact or soft capture, sent exact (float64) with its probe anchors and port states. */
export interface ContactState {
  pos: import('../math/vec3').Vec3;
  vel: import('../math/vec3').Vec3;
  att: import('../math/quat').Quat;
  rate: import('../math/vec3').Vec3;
  /** Contact probes by index: touching and wet flags and the friction anchor (body-fixed frame of the body touched, m; vessel frame of the other vessel for a vessel contact). */
  probes: { probe: number; touching: boolean; wet: boolean; anchor: import('../math/vec3').Vec3 }[];
  /** Docking ports by part index. */
  ports: { part: number; state: DockingPortStateName; armed: boolean; progress: number }[];
}

/** The states of a docking port (the lead's `DockingPortState.state`). */
export type DockingPortStateName = 'disabled' | 'ready' | 'occupied' | 'soft' | 'hard' | 'cooldown';

/** One vessel of a delta: only the groups that changed against the key. */
export interface DeltaVessel {
  slot: number;
  /** Null when the vessel is sent in the exact contact form instead, and when the entry carries no pose at all (a control frame: `IslandDeltaMessage`). */
  pose: DeltaPose | null;
  controls: WireControlState | null;
  partFast: PartFastEntry[] | null;
  contact: ContactState | null;
}

/**
 * Server -> client, 10 / 30 / 60 Hz: the island at `tick` against the key at `keyTick` (never against another delta).
 *
 * A CONTROL FRAME (protocol 7) is a delta whose ONE vessel carries the `controls`
 * group ALONE (no pose, no part state, no contact form): the control state an input of that member's helm
 * leaves on it. Its `tick` is THE TICK THE INPUT IS APPLIED AT, which may lie ahead of the island and of every
 * key and delta sent so far; a client holds the state until its replica stands at `tick` and applies it there,
 * after the operations of that stamp, the states of one tick in the order they arrived. `keyTick` is the tick
 * of the key the session holds (`tick` when it holds none). Unlike every other delta a control frame is
 * RELIABLE: it is never replaced by a newer delta or made useless by a key, never shed, and it travels in the
 * order of the island's operations (src/net `isControlFrame`).
 *
 * THE ORDER OF THE STREAM (protocol 7): a key or a delta never crosses an operation of its island on the way.
 * What a client receives before an `islandOp` was made before it, what it receives after it was made after
 * it: the slots of a frame are read in the member list as it stands where the frame arrives in the stream.
 */
export interface IslandDeltaMessage {
  type: 'islandDelta';
  island: number;
  tick: number;
  keyTick: number;
  vessels: DeltaVessel[];
}

/**
 * Server -> client, with every key and delta (the per-client header of ARCHITECTURE 13.4): the pilot's
 * inputs, as applied.
 */
export interface InputAckMessage {
  type: 'inputAck';
  /** How early (positive) or late (negative) the pilot's inputs reach the server for their stamped tick, ms, on a 0.1 ms grid; null before the first input. */
  marginMs: number | null;
  /** Inputs applied at their stamped tick, as inclusive seq ranges. */
  stamped: { from: number; to: number }[];
  /** Inputs applied later than stamped, one entry each, with the tick they were applied at. */
  late: { seq: number; appliedTick: number }[];
}

/** Why an input sample was not applied (`InputDroppedMessage`). */
export type InputDropReason =
  /** Stamped beyond clock(up) + `time.roundTripAllowance` on the pilot's clock. */
  | 'future'
  /** Stamped before the gateway's input buffer span (`WIRE_CONSTANTS.inputBufferMs`). */
  | 'past'
  /** Over `limits.inputsPerSecond` (the `rateLimited` message of the window follows as well). */
  | 'rate'
  /** The session has no pilot clock to measure a stamp on. */
  | 'noClock'
  /** The gateway placed it and the universe did not take it (the directory or the island's holder refused it). */
  | 'refused';

/**
 * Server -> client, AT ONCE (protocol 7): input samples that were not applied
 * and never will be. Before this message a sample the gateway dropped for its stamp was dropped without a
 * word, and a client flew on levers the server did not hold until its own rule took the sample for lost.
 * A sample named here steers nothing, is never acknowledged, and its number is spent (the same number sent
 * again is a repeat): the client takes it out of its replica and states its levers again under a new number.
 * Reliable, in the island's class; it leaves in the flush of the frame that carried the sample.
 */
export interface InputDroppedMessage {
  type: 'inputDropped';
  /** The tick of the pilot's clock at the gateway when it looked at the samples; null when the session had no pilot clock ('noClock') and for `refused` samples (the universe looked, later). */
  clockTick: number | null;
  /** Inclusive ranges of the client's own sample numbers, ascending, each with its reason. */
  ranges: { from: number; to: number; reason: InputDropReason }[];
}

/**
 * Client -> server (protocol 7): the replica of the pilot's island cannot be
 * reconciled (an operation stamped before the oldest state kept, a checksum that differs after an operation,
 * a pose beyond the island's correction bounds): send the island again. THE ANSWER IS THE `islandEnter` of the
 * session's next frame; a request for an island or an epoch the session is no longer in is dropped (the
 * `islandEnter` of the new one is already on its way). Counted in the seat window
 * (`limits.seatRequestsPerSecond`); one dropped by the rate is said by `rateLimited { what: 'seat' }`.
 */
export interface ResyncMessage {
  type: 'resync';
  /** The island the client holds (the number and the epoch of the `islandEnter` its replica was made from), and the tick its replica stands at. */
  island: number;
  epoch: number;
  tick: number;
  /** Why, for the gateway's metrics. */
  reason: 'ring' | 'checksum' | 'bound' | 'operation';
}

/** Server -> client, 2 Hz: slow part state that changed (round robin over the parts; the server's values overwrite the replica's). */
export interface IslandSlowMessage {
  type: 'islandSlow';
  island: number;
  tick: number;
  vessels: {
    slot: number;
    /** Resource `index` of the part (in `PartDef.resources` order) as a fraction of its capacity, on a 1/65535 grid. */
    resources: { part: number; index: number; fraction: number }[];
    /** Part temperatures, K, on a 0.1 K grid (0 .. 6553.5 K). */
    temps: { part: number; kelvin: number }[];
  }[];
}

/** Server -> client: a simulation event with its tick and the epoch of the holder that produced it (reliable). */
export interface EventMessage {
  type: 'event';
  tick: number;
  epoch: number;
  event: import('./sim').SimEvent;
}

/** Server -> client: the outcome of a command, a time request or a detach. */
export interface CommandResultMessage {
  type: 'commandResult';
  cmdId: number;
  ok: boolean;
  /** The tick it took effect at (a late command is re-timed, never refused for being late; 6.2); null when refused. */
  appliedTick: number | null;
  reason: string | null;
  /** For a refused time request: the alternative the server offers. */
  alternative: TimeOffer | null;
}

/** Server -> client: the reference orbit of a near-tier island (sent when it is first used and at every rebase; reliable). */
export interface NearOriginMessage {
  type: 'nearOrigin';
  island: number;
  bodyId: BodyId;
  tick: number;
  r: import('../math/vec3').Vec3;
  v: import('../math/vec3').Vec3;
}

/** One near-tier vessel: a quantised pose relative to its own island's reference orbit (`NearOriginMessage`). */
export interface NearVessel {
  vesselId: string;
  island: number;
  /** Position and velocity offsets on a 1 mm / 1 mm/s grid, or a 1 m / 1 m/s grid when `coarse`. Integers in those units. */
  coarse: boolean;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  /** Attitude: smallest three on a 2^-15 grid (integers -23170 .. 23170), the largest component's index. */
  attLargest: 0 | 1 | 2 | 3;
  qa: number;
  qb: number;
  qc: number;
  /** 0..255. */
  throttle: number;
  /** Thrust direction in VES axes, -127..127 per axis (unit vector / 127); null when no engine burns. */
  thrust: { x: number; y: number; z: number } | null;
  /** Next stage index of the base craft; any engine burning; a flameout. */
  stage: number;
  burning: boolean;
  flameout: boolean;
  /** The pilot's controls when the island is warm (tau <= 60 s); null otherwise. */
  controls: WireControlState | null;
}

/**
 * Server -> client, 10 Hz within 20 km (`band: 'near'`) and 2 Hz beyond (`'far'`): the near tier (14, tier B). What stands
 * at rest outside every island is in the `far` band's message at any distance (each vessel says its own grid, `coarse`).
 * The two bands are separate messages, each superseding only its own band. (`band` is an addition to 13.3.)
 */
export interface NearMessage {
  type: 'near';
  band: 'near' | 'far';
  tick: number;
  vessels: NearVessel[];
}

/**
 * Server -> client (an addition to 13.3): requests of one kind were dropped by a rate limit.
 * One message per kind per window, whatever the number dropped: `ids` lists the request ids dropped (at most
 * 64; the client answers those still pending as refused), `dropped` counts every message dropped.
 */
export interface RateLimitedMessage {
  type: 'rateLimited';
  what: 'command' | 'time' | 'seat' | 'subscribe' | 'plan' | 'quick' | 'target' | 'input' | 'names';
  dropped: number;
  ids: number[];
  /** When the client may send this kind again, ms from now. */
  retryAfterMs: number;
}

/** Osculating elements of a thrusting craft of the relevant set (1 Hz while it thrusts). */
export interface OsculatingElements {
  vesselId: string;
  tick: number;
  bodyId: BodyId;
  conic: ConicElements;
}

/**
 * "For ever" as a census entry states it: the largest distance from its
 * `headTick` at which a tick of an entry travels, 2^52 - 1 ticks (1.2 million years: beyond every tick a
 * clock reaches under the lead cap). `chainEndTick`, `horizonTick` and `limitTick` go as their distance from
 * the head in the codec's signed varint; a patch that ends at `chainEndTick` says so with a flag, any other
 * patch end goes as its distance from the patch's start. A sender whose own "for ever" is later (the chain
 * of a clear orbit, a vessel at rest) states `headTick + CENSUS_FOR_EVER_TICKS`, and ends the last patch
 * there; a receiver shows a `chainEndTick` at exactly that distance from the head as "for ever", not as a
 * date. The encoder refuses a tick further from the head. A protocol constant, not a rule.
 */
export const CENSUS_FOR_EVER_TICKS = 2 ** 52 - 1;

/**
 * Server -> client: the pilot's relevant set (tier C1), in full. Entries travel in the census
 * entry codec. A `CensusPatch.conic` travels as six float64 elements (p, e, inc, lan, argPe, tPeriapsis; `a`
 * when it is not p / (1 - e^2), as for (near-)radial orbits) and the body's mu: P, Q, W and the period are
 * recomputed on decode (equal to the sent ones to a few ulps), and a decoded conic re-encodes to the same
 * bytes. `radius` travels on a 1 cm grid, rounded up; `expiresWallMs` as whole ms.
 */
export interface RelevantFullMessage {
  type: 'relevantFull';
  seq: number;
  tick: number;
  entries: CensusEntry[];
}

/** Server -> client: changes of the relevant set against the set at `baseSeq` (reliable; a full set replaces it). */
export interface RelevantDeltaMessage {
  type: 'relevantDelta';
  seq: number;
  baseSeq: number;
  tick: number;
  changed: CensusEntry[];
  removed: string[];
  elements: OsculatingElements[];
}

/** A piece of a committed worldline. */
export type WorldlineSegment =
  | { kind: 'conic'; bodyId: BodyId; conic: ConicElements; fromTick: number; toTick: number }
  /** Sampled integrated arc: BCI state at each sample tick (1 Hz). */
  | { kind: 'arc'; bodyId: BodyId; samples: { tick: number; r: import('../math/vec3').Vec3; v: import('../math/vec3').Vec3 }[] }
  | { kind: 'rest'; bodyId: BodyId; latitude: number; longitude: number; altitude: number; fromTick: number; toTick: number };

/** Server -> client, on request (`Subscriptions.worldlineOf`): committed segments of one vessel between two ticks. */
export interface WorldlineMessage {
  type: 'worldline';
  vesselId: string;
  fromTick: number;
  toTick: number;
  segments: WorldlineSegment[];
}

/** Server -> client: the pilot's screened encounters and proximity warnings (replaces the previous list). */
export interface ConjunctionsMessage {
  type: 'conjunctions';
  list: Conjunction[];
}

/** Server -> client, 1 Hz: the tick up to which the pilot's island is durable. */
export interface DurableMessage {
  type: 'durable';
  tick: number;
}

/** Server -> client: pads of the subscribed sites (replaces the list). */
export interface PadsMessage {
  type: 'pads';
  pads: PadState[];
}

/**
 * A ship of the account that ended, or stopped being its own, while the player was not aboard: never a stage or a
 * piece it left behind. The menu words the line from the reason and the date; the server sends no sentence.
 */
export interface RemovedShip {
  craftId: string;
  /** The vessel that held it then. */
  vesselId: string;
  /** The craft's name as its owner gave it (a client's name: at most `WIRE_RANGES.maxNameBytes`, no control characters). */
  name: string;
  vehicleId: VehicleId;
  /**
   * Why (15.5): a rule of the universe, or how the flight ended. 'collision': another craft hit it; 'crewLost': its crew
   * died, and nobody else could fly it; 'destroyed': it broke up.
   */
  reason: 'expired' | 'limit' | 'pressure' | 'rolledBack' | 'recovered' | 'lost' | 'burnedUp' | 'impact' | 'collision' | 'crewLost' | 'destroyed' | 'unreadable';
  /** Wall time it ended, or stopped being the player's ('expired'), ms since the Unix epoch. */
  removedWallMs: number;
  /** It is still there, nobody's, and can be flown: whoever attaches to `vesselId` owns it. */
  boardable: boolean;
}

/**
 * A craft of the account that the range MOVED clear of another craft while its owner had no session
 * (ARCHITECTURE 5 U5 at the timeout: by the commit order the later arrival of a pair can
 * be a ship whose owner is away). Nothing was removed: the craft is where the range put it. The menu words the
 * line from the distance and the date; the server sends no sentence.
 */
export interface MovedShip {
  craftId: string;
  /** The vessel that holds it. */
  vesselId: string;
  /** The craft's name as its owner gave it (a client's name: at most `WIRE_RANGES.maxNameBytes`, no control characters). */
  name: string;
  vehicleId: VehicleId;
  /** What it was moved clear of (a vessel, or the pad `site/pad` it was towed off), and how far, m (finite, not negative). */
  awayFromVesselId: string;
  distance: number;
  /** Wall time of the move, ms since the Unix epoch. */
  movedWallMs: number;
}

export interface ShipsMessage {
  type: 'ships';
  ships: ShipRecord[];
  /**
   * The ships lost since the account's last session began, oldest first; empty or absent when none was.
   * Stated in the first `ships` of a session and until that session ends (a resume states it again). BOUNDED,
   * whatever the universe hands the gateway session: a removal older than `UniverseRules.expiry.accountRetention`
   * is left out (an account away that long is itself removed), and of the rest the newest
   * `WIRE_CONSTANTS.removedShipsMax` (64) travel; the codec refuses a longer list.
   */
  removed?: RemovedShip[];
  /**
   * What the range moved since the account's last session ended (protocol 6),
   * oldest first; empty or absent when nothing was. Stated as `removed` is: in the first `ships` of a session
   * and until that session ends. BOUNDED BY ITS SENDER (the universe keeps the newest
   * `WIRE_CONSTANTS.removedShipsMax` of an account and states none older than
   * `UniverseRules.expiry.accountRetention`); the codec refuses a longer list.
   */
  moved?: MovedShip[];
}

export interface AssemblyMessage {
  type: 'assembly';
  view: AssemblyView | null;
}

/** Server -> client: the other pilots who are online (replaces the list). */
export interface RosterMessage {
  type: 'roster';
  entries: RosterEntry[];
}

/** Server -> client: the open prompt cards (replaces the list). */
export interface PromptsMessage {
  type: 'prompts';
  prompts: Prompt[];
}

/** Server -> client: new lines of the feed ticker and the ops log, oldest first. */
export interface FeedMessage {
  type: 'feed';
  events: FeedEvent[];
}

/** Server -> client: the rules document in force. */
export interface RulesMessage {
  type: 'rules';
  rules: UniverseRules;
}

export type NoticeKind = 'recovering' | 'draining' | 'maintenance' | 'buildChange' | 'resync' | 'keepOut' | 'info';

/** Server -> client: an out-of-fiction notice (a shard recovering, a drain, a keep-out zone). */
export interface NoticeMessage {
  type: 'notice';
  kind: NoticeKind;
  text: string;
  /** Directory up-time (ms) until which it applies; null = until replaced. */
  untilUpMs: number | null;
}

// --------------------------------------------------------------------------------------------- roles

/**
 * Role to role (batched per control tick): the bytes of a whole client batch, or of an
 * island's frame, forwarded unchanged to `route` (a session or an island number), so one frame between two
 * roles carries the traffic of many clients without re-encoding.
 */
export interface RouteMessage {
  type: 'route';
  route: number;
  payload: Uint8Array;
}

/**
 * NAMES ARE STATIC METADATA, fetched once (lead decision of 2026-11-17). A census document carries what moves:
 * ids, orbits, sizes, owners (as ids); it never carries a craft's `name` or an owner's callsign (a decoded
 * document entry has `name: ''` and `ownerCallsigns` all null). A census entry never needs its strings to be
 * drawn on the map: the map draws it from its orbit and kind and labels it when the name is known.
 * Who sends the strings, and when:
 *  - over the socket, the relevant set and the near tier carry their strings as session handles, sent once per
 *    session before first use (the `handles` message): an object's name arrives with its first sight;
 *  - for objects seen only in a census document, the client asks with `names` (on demand: the objects it
 *    labels, at most `limits.namesPerRequest` ids per request and `limits.nameRequestsPerSecond` requests per
 *    second), and the gateway answers with `nameInfo` from the universe; the client caches
 *    the answers for the session (a rename arrives as a new `nameInfo` for that id).
 */
/** Client -> server: the names of vessels and the callsigns of accounts the client has ids for but no strings. */
export interface NamesMessage {
  type: 'names';
  vessels: string[];
  accounts: string[];
}

/** Server -> client: what `names` asked for (ids the universe does not know are left out). */
export interface NameInfoMessage {
  type: 'nameInfo';
  vessels: { id: string; name: string }[];
  accounts: { id: string; callsign: string }[];
}

// ----------------------------------------------------------------------------------- public census (HTTP)

/** The edge of a cell of `CensusUnlisted.atRest`, degrees of latitude and of longitude. */
export const CENSUS_CELL_DEG = 10;

/**
 * What a sphere holds that its census does not name. A DOCUMENT IS BOUNDED WHATEVER THE UNIVERSE HOLDS: craft on a
 * clock and stations are always named; of the other coasting objects, and of the other objects at rest, a bounded
 * number is named, the craft somebody owns first and wreckage last, and the others are counted.
 */
export interface CensusUnlisted {
  /** Coasting objects that are not named; 0 when every one is. */
  coasting: number;
  /**
   * Objects at rest that are not named, by the cell of the body they stand in: `cell` counts cells of `CENSUS_CELL_DEG`
   * eastward from 180 W, row by row from the south pole. Only cells that hold any, by `cell`. Empty when every one is named.
   */
  atRest: { cell: number; count: number }[];
}

/** The public census of one sphere of influence (14 tier C2): identical for every viewer, served by the publisher. */
export interface CensusSnapshotDocument {
  type: 'censusSnapshot';
  soi: BodyId;
  /** Sequence number of this state of the sphere's census. */
  seq: number;
  /** When it was built: wall time (ms) and live tick. */
  wallMs: number;
  tick: number;
  /** When to poll again, s (13.1). */
  pollAfterS: number;
  entries: CensusEntry[];
  /** Null when `entries` is everything there is. */
  unlisted: CensusUnlisted | null;
}

/** The changes from the census at `baseSeq` to `seq`; a client without `baseSeq` fetches the snapshot. */
export interface CensusDeltaDocument {
  type: 'censusDelta';
  soi: BodyId;
  seq: number;
  baseSeq: number;
  wallMs: number;
  tick: number;
  pollAfterS: number;
  changed: CensusEntry[];
  /** Ids that are named no longer: gone, elsewhere, or counted in `unlisted` from now on. */
  removed: string[];
  /** As it stands at `seq`. */
  unlisted: CensusUnlisted | null;
}

export type CensusDocument = CensusSnapshotDocument | CensusDeltaDocument;

/**
 * `GET <pub>/live.json`: the menu's picture, the same for every viewer, JSON. Built by the
 * directory at most once a second and only while somebody asks, served by the publisher.
 */
export interface LiveDocument {
  /** When to ask again, s (4 by default; the publisher raises it up to 30 above its request budget and from half of the day's byte budget). */
  pollAfterS: number;
  summary: PresenceSummary;
  /** The lobbies this publisher speaks for (one today); `rttMs` is null (the client measures it), `status` is the admission state for a new session. */
  lobbies: LobbySummary[];
  /** The newest lines of the feed ticker, oldest first (the whole ticker: it replaces what a client holds). */
  feed: FeedEvent[];
  /** Every pad of every launch site. */
  pads: PadState[];
}

/** `GET <pub>/status.json`: what a client needs before it connects, JSON. */
export interface StatusDocument {
  pollAfterS: number;
  /** 'open': sessions are accepted; 'maintenance': the server is in standby, starting or draining; 'recovering': it lost its database for a moment and every clock stands (15.4). */
  state: 'open' | 'maintenance' | 'recovering';
  /** The server's build and definition library (a client of another is refused: "a new version is ready"), and the rules in force. */
  build: string;
  defsHash: string;
  rulesId: string;
  rulesVersion: number;
  liveTick: number;
  /** THE GROUND the server's height authority stands on: tile set -> `TileManifest.contentHash`. A client that reads other tiles collides with other ground. */
  tiles: Record<string, string>;
  /** Pilots connected, and the admission cap. */
  online: number;
  softCap: number;
}

// ------------------------------------------------------------------------------------------- unions

/** Everything a client sends on its socket. */
export type ClientMessage =
  | NamesMessage
  | HelloMessage
  | AuthMessage
  | SpawnMessage
  | AttachMessage
  | DetachMessage
  | SpawnCancelMessage
  | InputMessage
  | CommandMessage
  | TimeMessage
  | TargetMessage
  | SubscribeMessage
  | PlanMessage
  | QuickMessage
  | PingMessage
  | PongMessage
  | TimeSyncMessage
  | ResyncMessage
  | ByeMessage;

/** Everything a server sends on a client socket. */
export type ServerMessage =
  | ChallengeMessage
  | WelcomeMessage
  | RefusedMessage
  | TakenOverMessage
  | ByeMessage
  | SeatResultMessage
  | SpawnQueuedMessage
  | HandlesMessage
  | ClockMessage
  | IslandEnterMessage
  | IslandOpMessage
  | IslandKeyMessage
  | IslandDeltaMessage
  | InputAckMessage
  | InputDroppedMessage
  | IslandSlowMessage
  | EventMessage
  | CommandResultMessage
  | NearOriginMessage
  | NearMessage
  | RelevantFullMessage
  | RelevantDeltaMessage
  | WorldlineMessage
  | ConjunctionsMessage
  | DurableMessage
  | PadsMessage
  | ShipsMessage
  | AssemblyMessage
  | RosterMessage
  | PromptsMessage
  | FeedMessage
  | RulesMessage
  | NoticeMessage
  | RateLimitedMessage
  | NameInfoMessage
  | PingMessage
  | PongMessage
  | TimeSyncReplyMessage;

/** Every message of the wire: socket messages, role links and the census documents. */
export type WireMessage = ClientMessage | ServerMessage | RouteMessage | CensusDocument;
export type WireMessageType = WireMessage['type'];
