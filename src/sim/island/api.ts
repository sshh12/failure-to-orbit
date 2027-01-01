/**
 * The island API.
 *
 * An ISLAND is the unit of simulation: N vessels on one clock's tick grid, in one frame, stepped by one
 * loop on one thread. It knows no player, no socket, no storage and no clock other than its own tick:
 * EVERYTHING FROM OUTSIDE REACHES IT AS A TICK-STAMPED INPUT (`applyInput`) or as a structural operation
 * given as data (`applyOp`). The state of an island at a tick is a function of that tick, its vessels and
 * the island's own items of ARCHITECTURE 7.2 (what `encode` writes): there is no clock base, no phase of
 * the control tick and no phase of the sun sample to carry (src/sim/clock.ts).
 *
 * The same code is the shard's authority, the in-process universe's and the client's replica. Two step
 * modes: 'authoritative' produces every outcome; 'predict' suppresses threshold transitions (a part is
 * held at its limit, a canopy does not fail, a joint does not break, the crew is not lost) so that a
 * client never shows an outcome before the server's event.
 *
 * This file is types only and is what `universe-directory`, `netcode-client`, `server-persistence` and the
 * thin `World` host compile against. The functions are exported by ./index.ts with exactly the signatures
 * of `IslandFactory` below.
 *
 * FRAME. Every member's `Vessel.r`, `Vessel.v` are those of its VES origin in the island's frame: BCI of
 * `bodyId` when `reference` is null, and OFFSETS from the reference-orbit point (frame ISL) when it is
 * set. An island changes frame as a unit (the SOI hand-over, a rebase); nothing ever subtracts the states
 * of two members that were expressed about different origins.
 *
 * ORDER. Members are ordered by vessel id (code-unit order); a member's SLOT is its index in that order
 * at the tick. Inputs queued for a tick are applied in the order (tick, account id, sequence); an input
 * that arrives when the island already stands at its tick is applied at once, so two such inputs in the order
 * of the two calls; operations in the order they are given.
 */
import type { FlowAsk } from '../assembly/flow';
import type { Access } from '@/core/contracts/assembly';
import type { ActionArg, ControlProfile, Controls, Offer } from '@/core/contracts/control';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { AccountId, CraftId, GoalId, PartKey, SettlementId } from '@/core/contracts/ids';
import type { IslandOpBody, IslandOpChecksum, UniverseRules } from '@/core/contracts/net';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { SettlementDeed, SettlementReport, SettlementState } from '@/core/contracts/settlement';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import type { PairGroup } from '../contact/pass';
import type { Orbit } from '../orbit/kepler';
import type { Fixture, SettlementBody } from '../settlement/types';
import type { DefResolver, Vessel, VesselIntegrationCause, VesselShape } from '../vessel';
import type { StationRuntime } from '../vessel/types';
import type { Homes } from '../world/homes';
import type { GroundOptions } from './frames';
import type { RailsEvent } from './rails';
import type { TerrainPolicy, TerrainRefusal } from './terrainPolicy';
import type { SeatWord, StationWord } from './wire';

// ------------------------------------------------------------------------------------------ vocabulary

/** How an island steps. */
export type StepMode = 'authoritative' | 'predict';

/**
 * The per-vessel state machine.
 *  - 'landed': held on the body (clamps, fixed to the ground, asleep); rides the rotating body.
 *  - 'rails': quiescent, on the conic of its centre of mass; no step cost between its events.
 *  - 'armed': quiescent and on its conic like 'rails', inside the island but farther than the armed margin
 *    from every other member; only the swept-sphere test at `ARMED_TEST_TICKS` looks at it.
 *  - 'integrated': stepped every tick (RK4 at 120 Hz; the sub-stepped path only as `SubstepReason` says).
 */
export type MemberMode = 'landed' | 'rails' | 'armed' | 'integrated';

/** The tier flag of a member: Armed, or Full for every other mode. */
export type MemberTier = 'armed' | 'full';

/**
 * Why a member must be integrated at the next tick and the island cannot coast: a rule of the vessel's own
 * (`VesselIntegrationCause`: a stage sequence under way, an engine burning or the helm's throttle open on one,
 * thrusters pushing, contact, an open chute, the air, the ground near), 'margin' (inside the armed margin of
 * another member) or 'entry' (it left its conic where that meets the air or the ground and has not reached either).
 */
export type IntegrationCause = VesselIntegrationCause | 'margin' | 'entry';

/** Why a vessel took the sub-stepped path in a step: its own ground or water probe, or its pair. */
export type SubstepReason = 'probe' | 'pair';

/** What the island was created with. Nothing here is state: a decoded island is given the same. */
export interface IslandDeps {
  defs: DefLibrary;
  system: BodySystem;
  terrain: TerrainProvider;
  /** The rules document in force. Every number of the time model, contact, claim and terrain triggers is read from it. */
  rules: UniverseRules;
  /** Resolves the vehicle references of vessel blobs (`add`, `replace`, `decode`). Default: the library. */
  resolver?: DefResolver;
  /**
   * The terrain request policy the island pins its discs with. Default: one of its own. A host that holds
   * several islands over one terrain store, or that outlives its island, hands them its own.
   */
  policy?: TerrainPolicy;
  /** What the host knows of the ground beyond the library (`GroundOptions`: the bound of a body's real ground above its stable surface). */
  ground?: GroundOptions;
  /**
   * A settlement as something to run into, by its id and revision; null = its document is not there yet (the island asks again).
   * The same object for the same revision: the solids are kept with it. Absent = nothing is known of any.
   */
  settlements?: (id: SettlementId, revision: number) => SettlementBody | null;
  /** The world's things at home, for people to walk on. Absent = nothing is known of any. */
  homes?: Homes;
  /** Whether an account may do so with a craft, or with a module of a settlement. Absent = everybody may do everything. */
  rights?: (account: AccountId, craft: CraftId, act: keyof Access) => boolean;
}

/** The reference orbit of an island in the Sun's sphere of influence (frame ISL): an exact Kepler orbit about `bodyId`. */
export interface ReferenceOrbit {
  /** State of the reference point in BCI(bodyId) at `tick`; the orbit is evaluated from it (never accumulated). */
  r0: Vec3;
  v0: Vec3;
  tick: number;
}

/** One member as the host and the view read it. The vessel object is the island's live state: read it, never write it. */
export interface IslandMember {
  readonly vessel: Vessel;
  readonly slot: number;
  readonly mode: MemberMode;
  readonly tier: MemberTier;
  /** Orbit of the centre of mass in the island's frame body while the mode is 'rails' or 'armed'; null otherwise. */
  readonly orbit: Orbit | null;
  /** The next event of that conic (the end of its first patch); null = none, or not on a conic. */
  readonly railsEvent: RailsEvent | null;
  /** Account whose latched controls steer this vessel (the pilot at the helm); null = nobody: neutral controls. */
  readonly pilot: string | null;
  /** A connected pilot is aboard, or the server still carries the vessel for one ("attended"). */
  readonly attended: boolean;
  /** Tick the vessel came into being. `Vessel.age` is kept equal to (island tick - bornTick) / 120 for every member. */
  readonly bornTick: number;
  /** Changes when the vessel's orbit changes other than by coasting (`VesselSnapshot.revision`). */
  readonly revision: number;
  /** A command part with authority is aboard. */
  readonly controllable: boolean;
  /** The vessel is under a threshold watch: evaluated at control ticks. */
  readonly thresholdWatch: boolean;
  /** In the terrain regime (low, or slow near the ground): final terrain data must be resident under it. */
  readonly terrainRegime: boolean;
  /** Pose at the start of the last step of this member (presentation interpolation); null after anything but a step. */
  readonly previous: { r: Vec3; v: Vec3; q: Quat } | null;
  /** Attitude follows the SAS hold direction across a rails advance. */
  readonly trackHold: boolean;
  /** The head the member had as a passive vessel when it was admitted as a copy (ARCHITECTURE U4); null = not an admitted copy. */
  readonly admittedFromHead: number | null;
  /** Where the reservation of an admitted copy stands ('committed': the directory committed it, and only then may a copy be welded). */
  readonly reservation: ReservationState;
  /** The host keeps the member apart from every weld (the `protect` input; `Island.weldable` has the rule). State: in the bytes and the hash. */
  readonly protected: boolean;
}

// ---------------------------------------------------------------------------------------------- inputs

/**
 * What the reservation of an admitted copy stands at (ARCHITECTURE U4). 'none': not reserved (a member that is no
 * copy is always 'none'; a copy is 'none' when admitted, and again when its reservation is released while it stays
 * admitted); 'requested', 'granted', 'denied': the directory's words on a reservation; 'committed' (island codec
 * version 4): THE DIRECTORY COMMITTED THE COPY (U4) - it is this island's vessel, no longer a
 * copy of a passive vessel the directory holds. Only a committed copy may be welded (`Island.weldable`): a copy that
 * is 'none' is a passive vessel's, and a weld would put the parts of the directory's row into another vessel.
 */
export type ReservationState = 'none' | 'requested' | 'granted' | 'denied' | 'committed';

/** What a pilot's absence does to her levers: the host turns its up-time timers into "at tick k" (U16). */
export type IslandTimer =
  /** Her link is lost: rotation and translation are released, and a vessel whose SAS is off is held where it points. */
  | 'handsOff'
  /** She is away and the vessel stays up without its engines (the directory's judgement): the throttle is closed. */
  | 'enginesOff';

interface InputBase {
  /** The tick the input is stamped for. Applied at that tick when it arrives before the island steps it; later, at the island's tick. */
  tick: number;
  /** Order among the inputs QUEUED for one tick: by account id, then by this sequence number. */
  accountId: string;
  seq: number;
}

/**
 * Everything that reaches an island from outside ("Nothing reaches an island except as a
 * tick-stamped, journaled input"). A journal of these, applied to the island state of a checkpoint,
 * reproduces the island hash.
 *
 * A HAND'S INPUT IS THE HAND'S, NOT A VESSEL'S: a sample, an act and an exit name no vessel. They are applied at the station their
 * principal sits at when they come due, on the server's island and in every replica by the same code, so nothing has to follow a
 * craft that changed its id between the press and the stamp. A `station` naming a craft is taken in whatever member holds that
 * craft then. Everything else acts on what it names.
 */
export type IslandInput =
  /**
   * What the hands ask, latched until replaced. `station`: the number of the station the hand believes it is at (0: whoever gives it
   * sits nowhere, a goal); a sample meant for the last one moves nothing.
   */
  | (InputBase & { kind: 'controls'; station: number; controls: Controls })
  /** A button: `action` is the place of the action in the station's profile. */
  | (InputBase & { kind: 'act'; station: number; action: number; arg: ActionArg })
  /** Somebody comes into the island, as their record states them. */
  | (InputBase & { kind: 'enter'; person: Uint8Array })
  /** An account leaves the island: its station is free and at rest. */
  | (InputBase & { kind: 'exit'; account: string })
  /**
   * An account sits down. `key` and `item` name the station; both null: the first free one of the craft `craftId`, and with that null
   * too, of the craft the helm of `vesselId` is of. `number` counts the stations the account has had, 1 to 255 and round again.
   */
  | (InputBase & { kind: 'station'; account: string; vesselId: string; craftId: string | null; key: PartKey | null; item: string | null; number: number })
  /**
   * A goal takes channel groups of a station (`groups`: bits, in the profile's order) or, null, gives back all it has. `confirm`: a hand
   * needs a second press to take over. Given by whoever carries goals out, never by a page.
   */
  | (InputBase & { kind: 'engage'; key: PartKey; item: string; goal: GoalId | null; groups: number; confirm: boolean })
  /** Helm grant: the account that flies the vessel from now on (null = vacant), its craft and control part by key. */
  | (InputBase & { kind: 'helm'; vesselId: string; pilot: string | null; craftId: string | null; controlPartKey: string | null })
  /** A vessel enters the island in the vessel codec (the host's add; also the admission of a passive copy, with its old head). */
  | (InputBase & { kind: 'add'; vessel: Uint8Array; bornTick: number; admittedFromHead: number | null })
  /** A vessel leaves the island: parted, handed over, removed at safing, or expired. */
  | (InputBase & { kind: 'remove'; vesselId: string; reason: 'left' | 'removed' })
  /** Reservation of an admitted copy: requested by the island's host, granted, denied or released by the directory. */
  | (InputBase & { kind: 'reservation'; vesselId: string; state: ReservationState })
  /** Range-safety destruct: every part of the vessel is destroyed at the tick. */
  | (InputBase & { kind: 'destruct'; vesselId: string })
  | (InputBase & { kind: 'timer'; timer: IslandTimer; vesselId: string })
  /** The clock's rate from this tick on. Above the rules' `physicsWarpMax` the island is advanced on rails only. */
  | (InputBase & { kind: 'rate'; rate: number })
  /** The directory has decided a merge at `mergeTick` (null = withdrawn): `step` and `advanceTo` never pass it. */
  | (InputBase & { kind: 'mergeAt'; mergeTick: number | null })
  /**
   * THE HOST PROTECTS A MEMBER FROM EVERY WELD, or takes the protection back (`on` false): a vessel some session
   * targets or has selected, a row owned in a slot - what the island cannot read off the member. Applied at its tick
   * like every input; its result is THE MEMBER'S FLAG (`IslandMember.protected`), state in the island's bytes and
   * hash and in the member's outcome blobs. Refused, changing nothing, for an id that is no
   * member ('No vessel'). The rule of what it protects from: `Island.weldable`. THE CAP (review 2's finding 4): the island
   * protects at most `contact.contactPairBudget` pieces of debris at once and refuses a protection of a piece beyond it
   * ('Protection cap: ...'): a protected piece keeps its pairs out of the weld backstop, so few may be. A craft is never
   * counted nor refused.
   */
  | (InputBase & { kind: 'protect'; vesselId: string; on: boolean })
  /**
   * THE HOST DECIDES A MEMBER'S MODE NOW (`Island.settle` is a thin sender of this input): on rails at once when nothing forces integration (a vessel that starts on a coast), else
   * integrated; a vessel held on the body is 'landed'. Its result is state in the island's bytes and hash (the member's mode,
   * and on rails its conic and next event). Refused, changing nothing, for an id that is no member ('No vessel').
   */
  | (InputBase & { kind: 'settle'; vesselId: string })
  /**
   * A U5 CLEARING PAIR MADE (`on`) OR TAKEN AWAY (`Island.setClearing` is a thin sender of this input): contact and capture are off between `a` and `b` until they are clear;
   * `sinceTick` is the tick the exemption began (it may be before the input's: a pair the directory carries from an island
   * before). State in the island's bytes and hash (the clearing list). A pair made of an id that is no member is refused
   * ('No vessel'); a pair taken away that is not there changes nothing.
   */
  | (InputBase & { kind: 'clearing'; a: string; b: string; on: boolean; sinceTick: number })
  /**
   * A CLOCK'S JUMP (the lead's decision of 2026-12-08): FROM THIS INPUT'S
   * TICK THE ISLAND'S NEXT LANDING IS AT `toTick`, IN ONE ADVANCE. Its result is state in the island's bytes and hash: THE JUMP
   * IN FORCE (`Island.jumpTo`). WHAT IT MEANS, EXACTLY:
   *  - WHO GIVES IT: THE HOST ALONE, for a jump of the island's clock (U8 `jumpToTick`, U9 an advance), stamped WHERE THE
   *    ISLAND STANDS (its own tick, not the directory's tick of it), with `toTick` the tick the directory holds it at after the
   *    jump. A REPLICA NEVER MAKES ONE: it applies the bytes it is carried (the `input` operation) at the stamp, as every input
   *    of `INPUT_REPLICATION`'s 'apply'.
   *  - WHAT IT DOES: applied at its tick S (a queued one lands the island at S, as every queued input does), the island's
   *    next landing UNDER THE CANONICAL CUT is `toTick` (T) in place of the next tick of its grid: `advanceTo(T)` lands at T in
   *    one rails advance, and a replica that follows the log by the cut does the same (`nextCutTick`, `landingsBetween`,
   *    `followSchedule`). It holds until the island stands at T (or past it: there it is let go); from T the grid of the rate
   *    in force goes on (the next landing is `nextGridTick(T, rate)`). T is a landing whether or not it is a tick of the grid.
   *    A later jump replaces it (the last applied names the next landing). WITHOUT THE CUT IT CHANGES NO LANDING: there is no
   *    grid to lift - an advance lands where it is asked or at the island's events, as it always did.
   *  - IT MAKES NO STEP (`INPUT_REPLICATION` 'never'): due, or applied at once, it changes no member; a tick where only a
   *    jump is applied is a landing (its stamp) and no run of the step schedule.
   *  - REFUSED ('Invalid jump'), CHANGING NOTHING AND FORCING NO LANDING: a `toTick` that is not a whole number, or not after
   *    the input's own tick (a jump into the past, or nowhere) - judged WHEN IT IS GIVEN, at once and not queued; and,
   *    applied where the island stands, a `toTick` not after the island's tick (it stands at or past T already: nothing to
   *    land). A queued jump is never refused when it comes due (the island stands at S, before T): no refused jump is a
   *    landing.
   *  - NOT REFUSED - AN INPUT QUEUED BETWEEN S AND T: it is applied at its tick. The island lands there (a queued input is a
   *    landing, as ever), steps there when its kind steps, and GOES ON TO T: the jump stays in force. Why not refuse the jump:
   *    the queue is state both sides hold (in the bytes; carried when queued), so both land alike at each; a refusal would
   *    put the host back to walking the grid (the fault this cures); each costs one landing, bounded by the queue. A rate
   *    changed there sets the grid that goes on from T.
   *  - NOT REFUSED - A MEMBER THAT MUST INTEGRATE (under thrust, in the air, inside a margin, in a contact): the island steps
   *    as it always does (`mustIntegrate`), the jump stays in force, and its first rails advance lands at T. Why not refuse:
   *    whether a member must integrate changes with every step (a burn ends) - a refusal judged at S would be undone by
   *    the next tick and is no rule a host can foresee; kept, the jump costs nothing until the island can coast, and both
   *    sides step where the log's runs say. (A host does not land an island that must integrate: universe host.ts `land`.)
   *  - THE GUARDS STAY - A JUMP DOES NOT FLY A CRAFT THROUGH A PLANET: it replaces the grid's bound and nothing else. A rails
   *    advance still ends at the first of a queued input's tick, the merge tick, a member's conic event (the atmosphere's
   *    edge, the ground: 'atmosphere', 'impact'), a member that waits for its ground (the next tick), an Armed member that
   *    leaves the tier, a hand-over into a sphere with ground or with Armed members, and the Armed tier's look-ahead - every
   *    bound the host's two-landing jump had before the cut (`advanceTo`) - and goes on to T from there. Those are the
   *    island's own events: every holder of its state finds them alike (no record).
   *  - THE STATE AT T is one rails advance's from the last landing: each member's conic sampled at T; a member still
   *    turning turned by its body rate times the span in one rotation; one tracking its SAS hold turned from the hold at the
   *    start to the hold at T; temperatures and resources stand, as on every rails advance.
   */
  | (InputBase & { kind: 'jump'; toTick: number })
  /** A settlement near the island stands in this revision from here on; null = it is near no more. */
  | (InputBase & { kind: 'fixture'; id: SettlementId; revision: number | null })
  /** What moved in it, without another revision: a door, a lift. `stateSeq` is the settlement's (`SettlementState.seq`), `seq` the input's own as ever. */
  | (InputBase & { kind: 'fixtureState'; id: SettlementId; stateSeq: number; patch: Partial<Omit<SettlementState, 'id' | 'seq'>> })
  /** A pump between two craft begins, or ends. */
  | (InputBase & { kind: 'flow'; start: FlowAsk } | (InputBase & { kind: 'flow'; stop: number }))
  /** One that went to or from a settlement is booked there, or there is nothing left to book: it is forgotten. */
  | (InputBase & { kind: 'flow'; drop: number })
  /** What came of what somebody did, judged by the server: a replay applies it and judges nothing. */
  | (InputBase & { kind: 'person'; account: string; op: PersonOp })
  /**
   * The same of a joint of a craft: it moves to `to`. `met`: something is in the way of one that is going there, so it comes to rest, as
   * it can ('halt') or dead where it is ('stop'); or what it stood waiting for is so, and it goes on ('go').
   */
  | (InputBase & { kind: 'joint'; key: PartKey; joint: string; to: number; met?: 'halt' | 'stop' | 'go' })
  /** And of a vehicle that lay on its side or its roof: hands turn it over onto its wheels. */
  | (InputBase & { kind: 'upright'; key: PartKey })
  /** A latch of a craft closes on a part, which with all that it is one craft with becomes a load of the vessel, or lets go of what it holds (`load` null). */
  | (InputBase & { kind: 'latch'; key: PartKey; latch: string; load: PartKey | null });

/**
 * The account of the input an island's own call makes (`Island.settle`, `Island.setClearing`): such an input is applied at once where the island stands, before anything queued for that tick
 * (as the call was), and is neither queued nor journaled as an input by the island. A host that sends the input itself
 * (journaled, carried to replicas) stamps it with its own account and sequence.
 */
export const ISLAND_CALL_ACCOUNT = '#island-call';

/** What a replica does with an input of one kind (`INPUT_REPLICATION`). */
export interface InputReplication {
  /**
   * 'apply': A REPLICA APPLIES IT (`applyInput`) AT ITS TICK, as the authoritative island did: it changes state that is in
   * the island's bytes and hash (`what`), which no operation tells. 'authoritative': AUTHORITATIVE-ONLY - what it drives is
   * the authoritative island's to do and reaches a replica otherwise (`what` says how): refused on a replica.
   */
  readonly replica: 'apply' | 'authoritative';
  /**
   * WHETHER AN INPUT OF THE KIND THAT COMES DUE IN AN ADVANCE MAKES THE ISLAND STEP AT ITS TICK: 'always' - accepted or
   * refused (what it will do is not judged ahead); 'accepted' - only when it will be applied (judged from what a rails
   * advance does not change: `refusedAtTheHelm` of ./inputs.ts); 'never' - it changes no member and makes no step (the `jump`:
   * its tick is a landing, and a rails advance applies it).
   */
  readonly steps: 'always' | 'accepted' | 'never';
  /** What it changes of the island's state (in its bytes and hash) - or, authoritative-only, what it drives and how a replica is told the result. */
  readonly what: string;
}

/**
 * WHAT A REPLICA DOES WITH AN ISLAND INPUT - THE ONE TABLE (the lead's decision on request
 * universe-directory-6: THE WIRE CARRIES AN ISLAND INPUT IT HAS NO CARRIER OF ITS OWN FOR AS ONE OPERATION `{ op: 'input';
 * input: bytes }` IN THE ISLAND'S OWN INPUT ENCODING, `encodeIslandInput` / `decodeIslandInput` of ./codec.ts, stamped at the
 * input's tick, in place of saying the whole island again to every session). For every kind of `IslandInput`:
 *  - `replica` 'apply': a replica applies it at its tick - whatever carries it to the replica: the control frame (the levers,
 *    the navball's reference, the helm's commands), the island's events (`stage`, `legs`), the `input` operation (every
 *    other) - EXACTLY AS THE AUTHORITATIVE ISLAND APPLIED IT: it is the same input, judged on the same state (a seat, a helm,
 *    the membership), so it is accepted or refused alike. What the authoritative island keeps besides (the twins of the
 *    members it follows through a contact, an outcome owed for a member whose protection changed) is its own and no state.
 *    'authoritative': `applyInput` ON A REPLICA (the predict mode) REFUSES IT, changing nothing, with `what` in its reason;
 *    a replica that holds one queued (it came in the island's bytes) refuses it when it comes due.
 *  - `steps`: an input QUEUED FOR A LATER TICK that comes due in an advance makes the island step at its tick (this column is
 *    what `dueInputMayStep` of ./inputs.ts reads): 'always', or 'accepted' only - a refused one forces no step and makes no
 *    landing. A TICK AN INPUT MAKES THE ISLAND STEP IS A RUN OF THE STEP SCHEDULE
 *    (`AdvanceReport.stepped`) AND A LANDING OF THE CANONICAL CUT (./schedule.ts): a replica steps there by the run. An input
 *    applied at once, where the island stands, makes no step of its own.
 * `settle` and `clearing` (ISLAND CODEC VERSION 6; request contact-docking-8, decided by the island's owner and the lead):
 * the host's calls `Island.settle` and `Island.setClearing` became inputs - both change state in the island's bytes - and
 * the two methods are thin senders of them.
 * `jump` (ISLAND CODEC VERSION 7): a clock's jump, one landing - 'apply', and 'never' steps: a
 * replica applies it at its stamp and lands at its `toTick` in one advance as its server does (the input's own comment).
 */
export const INPUT_REPLICATION: { readonly [K in IslandInput['kind']]: InputReplication } = {
  controls: { replica: 'apply', steps: 'accepted', what: 'what the hands ask of the station their principal sits at' },
  act: { replica: 'apply', steps: 'accepted', what: "what the button does to the craft and to the station: its stack, ports, links and lamps, and at the helm its attitude hold and thrusters" },
  station: { replica: 'apply', steps: 'always', what: 'who sits where, the attendance, a vacant helm taken, the one that was left passed by rule' },
  exit: { replica: 'apply', steps: 'always', what: 'a station free and at rest, the attendance, the helm passed by rule' },
  engage: { replica: 'apply', steps: 'always', what: 'which groups of a station a goal drives' },
  helm: { replica: 'apply', steps: 'always', what: "the vessel's helm (its pilot, craft and control part) handed over by its holder" },
  add: { replica: 'apply', steps: 'always', what: 'the membership: the vessel, its tick of birth and, for an admitted copy, its old head' },
  remove: { replica: 'apply', steps: 'always', what: 'the membership: the member leaves (its departure)' },
  reservation: { replica: 'apply', steps: 'always', what: "an admitted copy's reservation, and with it what the weld rule may take (`Island.weldable`)" },
  destruct: { replica: 'authoritative', steps: 'always', what: "a range-safety destruct is told to a replica by the 'destroy' operation it makes (every part of the vessel, cause 'explosion', stamped at its tick) and the departure that follows; a replica follows that operation as it follows every other, and the input applied as well would destroy the vessel a second time" },
  timer: { replica: 'apply', steps: 'always', what: "a pilot away: her stick released with the SAS on, her throttle closed" },
  rate: { replica: 'apply', steps: 'always', what: "the island's clock rate (and with it the canonical cut's grid)" },
  mergeAt: { replica: 'apply', steps: 'always', what: 'the merge tick the island does not pass' },
  protect: { replica: 'apply', steps: 'always', what: "the member's protection from every weld (`Island.weldable`)" },
  settle: { replica: 'apply', steps: 'always', what: "the member's mode decided now (rails, integrated or landed) and, on rails, its conic and next event: judged from the member's state (`memberMustIntegrate`), so a replica that holds the member to the bit decides alike (one the server follows through a contact is held within the tolerances: settle a member in contact on the authoritative island only)" },
  clearing: { replica: 'apply', steps: 'always', what: 'the U5 clearing pairs (contact and capture off between the two until they are clear) with the tick each began' },
  jump: { replica: 'apply', steps: 'never', what: "the jump in force (`Island.jumpTo`): the island's next landing under the canonical cut, in one rails advance" },
  enter: { replica: 'apply', steps: 'always', what: 'who is in the island on their feet' },
  person: { replica: 'apply', steps: 'always', what: 'what came of what somebody did' },
  joint: { replica: 'apply', steps: 'always', what: 'where a joint of a craft goes' },
  upright: { replica: 'apply', steps: 'always', what: 'how long hands still turn a vehicle over, which is awake for it' },
  latch: { replica: 'apply', steps: 'always', what: 'what a latch holds' },
  fixture: { replica: 'apply', steps: 'always', what: 'the settlements near the island and their revisions' },
  fixtureState: { replica: 'apply', steps: 'always', what: 'the doors and lifts of a settlement near the island' },
  flow: { replica: 'apply', steps: 'always', what: 'the pumps that run' },
};

/** The answer to `applyInput`: where the input will be (or was) applied, and why it was refused if it was. */
export interface InputReceipt {
  /** The tick the input is applied at (`InputAck.appliedTick`). */
  appliedTick: number;
  /** False when the input can never apply (unknown vessel, a pilot who is not at the helm): it is not queued. */
  accepted: boolean;
  reason?: string;
  /** The result of a command that was applied at once (an input stamped at or before the island's tick). */
  outcome?: CommandOutcome;
  /** Events, operations, arrivals and deeds of an input that was applied at once (a staging command's, a destruct's). */
  report?: AdvanceReport;
  /** The vessel an account left by an `exit` applied at once: no seat says so any more. */
  left?: string;
}

/** The result of a command once it has been applied at its tick (`CommandResult` of the seat). */
export interface CommandOutcome {
  accountId: string;
  seq: number;
  vesselId: string;
  tick: number;
  ok: boolean;
  reason?: string;
}

// ------------------------------------------------------------------------------------------ operations

/**
 * A structural operation as data (`IslandOpBody` of the wire contract): what this wave
 * executes. `merge`, `capture` and `release` are contact-docking's and join this type with it.
 * A body names its vessel by the SLOT it had on the island that executed the operation, at the moment it did
 * (inside a step slots shift), and parts by index in `Vessel.parts`. A slot is therefore good only on that
 * island at that moment: whoever hands an operation on hands on `AppliedOp`, which names the vessel by id.
 */
export type IslandOp = Extract<IslandOpBody, { op: 'split' | 'destroy' | 'add' | 'remove' | 'replace' | 'merge' | 'capture' | 'release' }> | RebaseOp | OutcomeOp | PoseOp;

/**
 * THE STATE-ONLY OUTCOME (the lead's decision of 2026-12-03): where a
 * contact changed nothing of a member but what a step changes, an `outcome` operation's `member` is NOT the
 * whole member but the numbers that make a replica's copy the server's member to the bit: the island codec's
 * state form (`encodeStateOutcome`: a first byte 0, which no whole member's blob has; then THE FORM'S OWN
 * VERSION, the tick, the island's items about the member, from form 2 on the vessel's surface state, the shape
 * of its vessel, and the leaves by which it differs from what a replica holds, the pose always). FORM 2 is
 * written since contact-docking's builder 5 (the surface state stated: a piece that lies landed on a held
 * vessel is 'landed' by the server's contact alone, which a replica does not solve); a reader of this build
 * takes forms 1 and 2. `isStateOutcome(member)` tells the two apart. Written, with
 * `Island.compactOutcomes`, for a member that is due an outcome and of which the island knows what a replica
 * holds: a member in contact, a member under the threshold watch, and A PIECE BORN OF A BREAK of either (the
 * island follows what a replica makes of the step's `split` and `destroy`: `followOps` of ./twins.ts); `outcomes`
 * names the threshold kinds as in every outcome. A replica applies it at its stamp like every outcome (and
 * makes the vessel's structure again of the new leaves, as a decoded vessel's is made); `IslandOpError` 'tick'
 * on an island at another tick, 'format' on a member of another shape.
 * UNLIKE A WHOLE MEMBER IT IS A DIFFERENCE AGAINST WHAT THE REPLICA HOLDS: a sender must not drop one in favour
 * of a later one; a sender that does not deliver one says so (`Island.outcomeLost`; `Island.replicaLost` until
 * contact-docking's builder 7: it voids the member's twin and no more, which is right for a session that was
 * sent the island whole and misses a member the island no longer follows) and the member's next outcome is whole.
 */
export function isStateOutcome(member: Uint8Array): boolean {
  return member.length > 0 && member[0] === 0;
}

/**
 * A new reference orbit (the star's sphere of influence): the orbit through `r`, `v` (BCI of `bodyId`,
 * float64) AT THE TICK `tick`, which is the tick the island stood at when it was made, and the stamp of the
 * operation. `anchor` is the slot of the member whose centre of mass the orbit was made at. The wire's `rebase`
 * body is this exactly (protocol 4): its `tick` is the message's stamp, and `opOfWire` refuses one that states another.
 */
export interface RebaseOp {
  op: 'rebase';
  anchor: number;
  bodyId: string;
  r: Vec3;
  v: Vec3;
  tick: number;
}

/**
 * The threshold outcomes: what a predicting replica never produces by itself and receives
 * as operations. `partDestroyed` (heat, impact, burial, overstress; the parts themselves leave by a `destroy`
 * operation), `jointBroken` (the pieces part by a `split` operation), `crewLost`, `chuteFailed`, `touchdown`
 * and `splash` (the confirmed first contact), `splashed` (the splashdown confirmed after its dwell),
 * `asleep` and `awake` (a vessel at rest is held on the ground, and released from it).
 * WHEN EACH IS TOLD: the `outcome` operation of a member is written at the control tick after the step it happened in -
 * BUT FOR `asleep` AND `awake` (the lead's ruling 5 of netcode-client-17) AND THE FAMILY OF
 * DECISIONS ABOUT A MEMBER's OWN STATE - `splashed`, `crewLost`, `chuteFailed`, and `jointBroken` where a leg collapsed
 * (request contact-docking-23 C) - written at the end of the very step (stamped with its tick, the member whole, with every
 * kind it had since the last control tick), so a replica holds the member as the server does from that tick. (What a part
 * destroyed or a joint that divides the vessel changes comes with its own `destroy` or `split` operation at its tick;
 * `touchdown` and `splash` are events and change nothing of the member.) A predicting island never puts a vessel to sleep; it counts
 * the rest as the server does (the vessel's `restTimer`), and wakes a sleeping one by the same rule (thrust wanted: inputs and
 * the switches of a vessel it holds to the bit).
 */
export type ThresholdOutcome = 'partDestroyed' | 'jointBroken' | 'crewLost' | 'chuteFailed' | 'touchdown' | 'splash' | 'splashed' | 'asleep' | 'awake';

/**
 * A threshold outcome of one member as data. The authoritative island journals one per member and step in
 * which the member had an outcome and still exists, AFTER the `destroy` and `split` operations of that
 * step, and one for every vessel such a step brought into being. `member` is the member in the island
 * codec's own form (`encodeMember`: its vessel without labels and the island's items about it, raw bytes),
 * as it is after the step: the continuous state a predicting replica held at a limit (a temperature, a
 * stress, a dose, a canopy) is the sender's again, to the bit. The blob is a state of ONE tick (it holds the
 * vessel's age and its tick of birth): `applyOp` refuses it ('tick') on an island that stands at another, so
 * an outcome that arrives late can never be laid over a later state. A replica applies the operations
 * stamped k when it stands at k (`AppliedOp`), in order.
 */
export interface OutcomeOp {
  op: 'outcome';
  slot: number;
  /** What happened to the member in the step, each kind once, in the order of `ThresholdOutcome`; empty for a vessel the step brought into being. */
  outcomes: ThresholdOutcome[];
  member: Uint8Array;
}

/**
 * A pose-only correction of one member at the operation's tick: position and velocity of its VES origin IN
 * THE ISLAND'S FRAME (BCI of the island's body, or the offset from the reference point where the island
 * has a reference orbit: the member vessel's own `r`, `v`), attitude (VES to inertial axes, unit) and body
 * rates (VES axes, rad/s), all float64. Nothing else of the member changes. It is accepted only within
 * `POSE_CORRECTION_MAX_DISTANCE`, `_SPEED`, `_ANGLE` and `_RATE` of the member's state; beyond them
 * `applyOp` throws `IslandOpError` ('bound') and the sender sends the whole vessel (`replace`). A member on
 * a conic is integrated from the corrected state.
 */
export interface PoseOp {
  op: 'pose';
  slot: number;
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
}

/**
 * An operation the island executed, with the check both sides compute after it.
 *
 * THE STAMP, one rule for every operation: `tick` is the tick the executing island STOOD AT WHEN THE OPERATION
 * WAS COMPLETE, so the state it leaves is a state of that tick. The operations of a `step()` from T to T + 1
 * (its splits and destroys, the rebase and the floor of its upkeep, its outcomes) are stamped T + 1; those of
 * a rails advance its landing tick; those of an input or of an `applyOp` executed with the island at T (before
 * the step from T) are stamped T. A replica applies the operations stamped k, in the order they were reported,
 * WHEN ITS OWN ISLAND STANDS AT k: after its own step from k - 1 has returned, before it applies an input of
 * tick k or steps from k (`Island.applyReported`, which refuses any other tick).
 */
export interface AppliedOp {
  tick: number;
  /**
   * The vessel the operation names, by the id it had BEFORE the operation: the member at the body's slot
   * (`anchor` for a rebase), the vessel added for an `add`. A replica finds the member by this id, never by
   * the slot, and knows its own copy of the operation by it.
   */
  vesselId: string;
  body: IslandOp;
  /**
   * Result for the vessel the operation leaves at the body's first slot; null for `remove`, and for a `destroy`
   * that left nothing. For the splits and destroys of a step it is taken when the vessel's step is over: after
   * every operation of that step on that vessel.
   */
  checksum: IslandOpChecksum | null;
}

// ------------------------------------------------------------------------------------------- advancing

/** A vessel that left the island in an advance, with what became of it. */
export interface Departure {
  vesselId: string;
  name: string;
  /** Instant of the fate, s (an event instant may lie inside a tick). */
  ut: number;
  reason: 'burnedUp' | 'impact' | 'destroyed' | 'left' | 'removed';
  /** Body and sub-point of the vessel when it went (planetocentric, rad). */
  bodyId: string;
  latitude: number;
  longitude: number;
  /** The vessel as it was when it went (no longer the island's) and its revision counter. */
  vessel: Vessel;
  revision: number;
}

/** What one `step` or `advanceTo` did. The arrays are fresh per call and in canonical order. */
export interface AdvanceReport {
  /** Events of the advance. In predict mode no threshold outcome is among them. */
  events: SimEvent[];
  /**
   * Structural operations executed, each with its stamp (`AppliedOp`). Authoritative: the rebases, and with
   * `recordOps` every split, destroy and outcome. Predict: the island's own (the separations its own step
   * makes on a timer, its rebases); never a threshold outcome.
   */
  ops: AppliedOp[];
  commands: CommandOutcome[];
  departures: Departure[];
  /** Vessels that came into being (a split, a jettison): each with the vessel it left, in the order they were made. */
  arrivals: { vesselId: string; fromVesselId: string }[];
  /**
   * Members whose trajectory changed otherwise than by coasting, or whose conic was examined again (it went
   * on rails or left them, left the ground, passed the end of its predicted patch): a host that holds a
   * prediction for one of them refreshes it. An id may be listed more than once.
   */
  replan: string[];
  /** A terrain query of the advance ran on data that was not final. */
  incompleteTerrain: boolean;
  /**
   * THE ADVANCE WAS NOT MADE: the island needs ground that is not in (`Island.terrainHeld`). Its tick stands;
   * the inputs that were due are applied and reported here. A host that awaits `terrainPending` before every
   * advance never sees it; one that does not asks again later (and counts no step for this call).
   */
  held: boolean;
  /** The frame changed: the SOI body before, or a new reference orbit (the view starts a new frame epoch). */
  frameChange: { fromBodyId: string; toBodyId: string; ut: number } | null;
  /**
   * FLUSH NOW: a collision of this advance destroyed a part or broke a joint between
   * vessels of different owners. The host commits the island's journal up to this advance at once and carries
   * the outcome as provisional until it is durable. Absent in every other report.
   */
  flushNow?: true;
  /**
   * FRAGMENT MERGING (`Island.weldable` says the rule): the pieces of debris this advance welded into others,
   * in the order they were welded. Each is also a departure (reason 'removed': the object is gone, its parts
   * fly on in the other; `Departure.vessel` is the piece as it was), a `vesselRemoved` event with the reason
   * 'limit', and, for a replica, a `remove` (reason 'removed') and a `replace` operation. THE LINEAGE OF THE MERGED OBJECT is here: the vessel and the craft that ended,
   * the craft that one had left, and the vessel that holds its parts now. Absent in every other report.
   */
  merged?: MergedFragment[];
  /** Members whose step came to numbers no ship can have, and was not taken (`flyOver`): the tick it began at, and every number of theirs that was none, by its place. Absent in every other report. */
  broken?: BrokenStep[];
  /**
   * THE SCHEDULE'S RECORD (the lead's decision of 2026-12-07: WHERE AN AUTHORITATIVE ISLAND
   * INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD): the run of ticks this advance INTEGRATED - a `step()` that was
   * made reports `{ first: <the tick it began at>, count: 1 }`; a rails advance and a held step report none. Given by
   * an island that journals its operations (`recordOps`). THE RULE, ONE FOR BOTH SIDES (./schedule.ts): a replica
   * integrates EXACTLY the ticks its server's records name and advances on rails everywhere else, whatever its own
   * `mustIntegrate()` would say - every step of a recording island is named, for no rule that a replica could apply
   * by itself sees every reason a server steps (a contact it follows, an input of another account, a lever of another
   * pilot). Adjacent records are one run (`SteppedRun`: `joinRuns`); a stream carries runs, stamped (the operations'
   * rule) at `first + count`, the tick the island stood at when the run was complete.
   */
  stepped?: SteppedRun;
  /**
   * WHAT THE CRAFT OF THE ISLAND DID TO SETTLEMENTS, for whoever keeps those: `damage` is what each blow adds. Nothing of it is
   * applied here: the settlement comes back in another revision (the `fixture` input). One a craft and module in a tenth of a
   * second, unless it strikes harder. Absent in every other report, and in predict mode.
   */
  strikes?: ({ settlement: SettlementId } & Extract<SettlementReport, { report: 'strike' }>)[];
  /**
   * WHAT CAME OF WHAT PEOPLE DID, judged and done here already, each stamped with the tick it holds from: for the journal and for the
   * replicas, who apply it and judge nothing. Absent when nobody did anything, and in predict mode.
   */
  deeds?: Extract<IslandInput, { kind: 'person' | 'joint' | 'upright' | 'latch' }>[];
  /**
   * WHAT PEOPLE HERE DID TO THE DOORS AND LIFTS OF SETTLEMENTS, judged already, for whoever keeps those. Nothing of it is applied
   * here: it comes back as the state of the settlement (the `fixtureState` input). Absent when nobody did anything, and in predict mode.
   */
  orders?: { settlement: SettlementId; deed: SettlementDeed }[];
  /**
   * WHAT PEOPLE HERE DID TO THE DOORS AND LIFTS OF THE WORLD'S THINGS AT HOME, judged already. Such a thing has no joints that move:
   * whoever keeps them makes a vessel of it, gives it to this island, and gives it this input then.
   */
  atHome?: Extract<IslandInput, { kind: 'joint' }>[];
}

/** A step that was not taken (`AdvanceReport.broken`). */
export interface BrokenStep {
  vesselId: string;
  tick: number;
  what: string[];
}

/** Somebody in the island: on their feet, on a ladder, in a seat, falling. */
export interface SomebodyHere {
  readonly person: Readonly<Person>;
}

/** A run of ticks an island integrated: a `step()` from each of `first` ... `first + count - 1` (`AdvanceReport.stepped`). */
export interface SteppedRun {
  first: number;
  count: number;
}

/** One piece of debris welded into another (`AdvanceReport.merged`). */
export interface MergedFragment {
  /** The vessel that ended, and the vessel its parts are part of now. */
  vesselId: string;
  intoVesselId: string;
  /** The craft that ended with it (a piece's own craft id), and the craft that one had separated from. */
  craftId: string;
  parent: string | null;
  /** Its mass, kg, and how many parts it had. */
  mass: number;
  parts: number;
  /** The rule that welded it: the two pieces touched and the step's pairs in contact were above the rules' `contactPairBudget` ('contact'), or the island was above its vessel budget and the other piece was the nearest ('budget'). */
  rule: 'contact' | 'budget';
  /** Instance ids the merged object's craft already had: each part's id before and after (`+2`, `+3`, ...). */
  renamed: [from: string, to: string][];
}

/**
 * The next instant at which the island cannot go on coasting on rails: a member enters an atmosphere or
 * meets the ground and must be integrated from there, an Armed member comes down to the terrain gate and
 * leaves its tier ('wake'), a moving piece of a settlement is on its way about a sleeping member (also 'wake'), or a queued input is due ('input': it is applied at its own tick, `vesselId` is
 * empty). A rails advance also lands, without it being known here, on the first test tick at which an Armed
 * member is inside another member's margin, and on the tick of the hand-over of an island that has Armed members. (A sphere-of-influence change does not stop a rails advance: the island
 * hands over at the event's own instant and goes on.)
 */
export interface IslandEvent {
  /** Event instant, s; a rails advance lands on the first whole tick at or after it. */
  ut: number;
  tick: number;
  kind: 'atmosphere' | 'impact' | 'input' | 'wake';
  vesselId: string;
}

/** Counters of the step loop since the island was made (not state: not encoded, not hashed). */
export interface IslandCounters {
  steps: number;
  railsAdvances: number;
  /** Vessel steps on the RK4 path and on the sub-stepped path, the latter by reason. */
  freeSteps: number;
  probeSubsteps: number;
  pairSubsteps: number;
  /** Pairs of members in the contact regime, summed over the steps (what the rules' `contactPairBudget` is a budget of, per step). */
  contactPairs: number;
  /** Evaluations of the armed-margin condition on a pair with an Armed member, and sweeps of the Armed tier's schedule. */
  armedTests: number;
  armedSweeps: number;
  /**
   * WHY A PIECE OF DEBRIS IN A CONTACT WAS DUE AN OUTCOME (`Island.contactTolerance` has the rule; an authoritative
   * island that records its operations): it had left the debris tolerance of POSITION (its origin, or its rim
   * by its attitude); of VELOCITY (its own, or its rim's by its body rate); what stood between it and the
   * replica's prediction had STOPPED CHANGING (it is put right once, at rest); or it had stayed APART from the
   * contact it left for the rules' `outcomeFollowTime` and was not the prediction to the bit (put right once).
   * For whoever owns the stream: which tolerance its outcomes of debris are made of.
   */
  debrisDuePosition: number;
  debrisDueVelocity: number;
  debrisDueStill: number;
  debrisDueApart: number;
}

/**
 * THE PAIR WORK OF THE STEPS (the universe bounds an island's work a tick by the counts it reports,
 * fitted to what a step costs - request universe-directory-44 - and the four of `IslandCounters` do not name what a PILE'S step
 * spends its time on: the distance queries between members that stand within each other's reach, in the contact regime or not;
 * contact-docking hand-off 29.2 has the measure and the fit). Counted since the island was made, as `IslandCounters` (not state:
 * not encoded, not hashed; an island decoded from bytes begins at nought), and DETERMINISTIC: a function of the island's states
 * and the code alone - the same on every machine and in every replay of the same ticks (what the pass keeps between ticks is state of the island).
 * A type of its own beside `IslandCounters` (`Island.counters` has both): a literal of the older fields stays one.
 */
export interface PairWorkCounters {
  /** Pairs of Full-tier members the pair pass's broad phase swept over the tick (their bounding spheres), summed over the steps. */
  pairSweeps: number;
  /** Of them, the pairs the sweep put within reach, whose colliders were advanced over the tick (the time of impact), or a nascent pair's pieces looked at. */
  pairAdvances: number;
  /**
   * PAIRS OF PART PIECES the step's distance queries took within reach of each other (`walkPairs`: their bounding spheres
   * met), in the pass's advance and in every sub-step of its solve, and in the island's own pair rules of the step and of its
   * upkeep (a nascent pair's clearance, the welds of pieces that touch). THE UNIT A PILE'S STEP GROWS IN.
   */
  pieceTests: number;
  /** Of them, the pairs measured (the distance or the overlap of the two hulls), not parted by the pre-test's separating axis. */
  pieceMeasures: number;
  /** Contact points the pass's solver took, summed over the sub-steps (each solved `solverIterations` times; one of a pile that takes twice the sweeps counts twice). */
  contactPoints: number;
}

/**
 * THE HELD MEMBERS' STEPS (the lead's addition to request contact-docking-23, 2026-12-15; request lead-26: the universe bounds an
 * island's work a tick by its counts, src/universe/host.ts `workBetween`, and a base of sleeping craft cost it nothing). A type of
 * its own beside `IslandCounters` (whose `freeSteps` counts the steps on the free path), as `PairWorkCounters` is: a literal of the
 * older fields stays one. Counted since the island was made, NOT STATE (not encoded, not hashed; an island decoded from its bytes
 * begins at nought), deterministic - the same on a server and on every replica that steps the same ticks.
 */
export interface HeldStepCounters {
  /**
   * ONE PER HELD MEMBER PER ISLAND STEP: a member the step visits and does not integrate because it is HELD ON THE BODY (its
   * `hold` set: 'asleep' - at rest on the ground - or 'clamps' - in its launch clamps; the integrator's 'held' path, whatever
   * holds it). A member on rails is never held (a held member is 'landed'), and is not one of them; nor is a member of the Armed
   * tier, which a step does not visit; nor a rails advance (it steps no member).
   */
  heldSteps: number;
  /** What the modules of the vessels stepped weigh beside a vessel step (`ModuleKind.work`), summed over the steps: thousandths of the rules' unit of work. */
  moduleWork: number;
}

/**
 * WHAT BECAME OF THE INPUTS (the lead's design; `Island.counters.inputs`): counted since the island was
 * made, not state (not encoded, not hashed; an island decoded from bytes begins at nought), deterministic - the measure the client
 * and the tests take of how often the law of an input's address mattered, and of what was lost without a word.
 */
export interface InputCounters {
  /**
   * INPUTS APPLIED TO ANOTHER MEMBER THAN THE ONE THEY NAMED: a `station`
   * naming a craft, which is addressed to the member that holds that craft - where that member is not the vessel id the input
   * states. Counted where the input is applied (at once or at its stamp), whatever its authority rules then judge.
   */
  rebound: number;
  /**
   * QUEUED INPUTS REFUSED WHEN THEY CAME DUE: an input the island answered "queued" (`accepted` true, its tick ahead) and refused
   * at its stamp - which leaves no word in any report (its author's replica refuses it at the same tick by the same code). Not
   * counted: an input refused at once (its caller has the refusal), and a replica's refusal of a queued input of a kind only the
   * authoritative island applies (`INPUT_REPLICATION` 'authoritative': the server applied it, and tells its result otherwise).
   */
  refusedAtStamp: number;
}

/** Distance and time of reach between the island and a point outside it (ARCHITECTURE 6.2 `tau`, 7.3). */
export interface Reach {
  /** Smallest distance between the point's bounding sphere and a member's, m (negative = overlapping). */
  distance: number;
  /** Closing speed along the line to that member, m/s (positive = approaching). */
  closingSpeed: number;
  /** `joinDistanceBase + joinClosingTime x closing speed` for that pair. */
  joinDistance: number;
  /** Inside the join distance now. */
  joins: boolean;
  /** Past `islandPartFactor` times the join distance from every member: a member there has parted. */
  parted: boolean;
  /** (distance - join distance) / closing speed with the worst-case mutual acceleration included, s; Infinity when it is never reached, 0 when inside. */
  tau: number;
  /** The member the numbers refer to (the nearest by reach time); null for an empty island. */
  vesselId: string | null;
}

// ------------------------------------------------------------------------------------- the pair hook

/** A pair of members by vessel id, `a < b` in code-unit order. */
export interface PairRef {
  a: string;
  b: string;
}

/**
 * HOW A NASCENT PAIR WAS BORN. 'separation' - a craft's own hardware parted it (a decoupler, a fairing's jettison, a stage's
 * drop): it is made to slide out of what it is in, and the two do not touch until they are clear. 'undock' - the two lay against
 * each other and were let go where they lay: a docked link (by command, by a stage action, broken), or whatever a load, heat,
 * a blow or a blast broke. They are looked at part by part from the start: what is broken off falls on the ship and not through it.
 * 'met' - an 'undock' that a blow has reached since: for the contacts an ordinary pair, for all else nascent until it is clear.
 * The authoritative island's alone: a replica solves no such contact, and has it as the 'undock' it was.
 */
export type NascentOrigin = 'separation' | 'undock' | 'met';

/** A pair born overlapping (`Island.nascentPairs`), with how it was born. */
export interface NascentPair extends PairRef {
  origin: NascentOrigin;
}

/**
 * A U5 pair: contact and capture are off between the two until they are clear, or the timer runs out (universe ticks).
 * FOR TOOLS (B17): a craft a host ENTERS within the universe's join distance of another
 * (`LocalUniverseSession.addVessel`, `UniverseHost.enter`: src/universe/claims.ts makes the pair) is in such a pair with
 * it, BY DESIGN - two craft that come into one island overlapping or closing must not crash for being put there - so
 * it passes through the other, and no port captures, until the two have been clear once. A tool or a scene that wants
 * the two to meet places the craft beyond the join distance and lets it come in, or takes the pair away after the
 * entry (`Island.setClearing(pair, false)`; what the universe's own entry would do with an "as approached" placement
 * is the universe's to offer).
 */
export interface ClearingPair extends PairRef {
  /** Tick the exemption began. */
  sinceTick: number;
}

/** A soft-capture constraint slot. Defined here and carried by the codec; filled and solved by contact-docking. */
export interface CaptureConstraint extends PairRef {
  /** Port part indices in the two vessels. */
  aPort: number;
  bPort: number;
  /** The constraint's own state, opaque to the island (`IslandOpBody` capture `state`). */
  state: Uint8Array;
  /** Universe-tick timers: ticks the constraint was clamped, ticks since capture, ticks inside the hard-dock envelope. */
  clampTicks: number;
  ageTicks: number;
  dwellTicks: number;
}

/**
 * The pair pass. The island calls `regime` for every pair of Full-tier members at each
 * tick BEFORE stepping; a pair it answers 'contact' for takes the sub-stepped path TOGETHER in that tick,
 * both vessels, whatever their own probes say, and leaves it together at the first tick it answers 'free'.
 * `solve` is called once per sub-step for each group such pairs connect, after the per-vessel force evaluation of EVERY
 * vessel of the group and before any of them is integrated: it reads and changes the runs (the bodies'
 * sub-states and the force and torque totals; src/sim/dynamics/integrator.ts, `SubstepRun`). A run is null
 * for a vessel that does not move in the step (held on the body, or gone).
 *
 * EVERY ISLAND HAS THE PAIR PASS OF src/sim/contact AS ITS HOOK (contact-docking): the sweep, the speculative
 * contacts, the times of impact and the response, with the damage rules applied by the island when the
 * vessels of a group have finished their steps. `setPairHook` REPLACES it (tests that force a regime): an
 * island with another hook solves what that hook solves and applies no collision damage.
 */
export interface PairHook {
  regime(a: IslandMember, b: IslandMember, tick: number): 'free' | 'contact';
  solve(group: PairGroup, tick: number, subStep: number): void;
}

// ---------------------------------------------------------------------------------------- state copy

/**
 * What a state copy is valid for: the frame body, the ids, part set and identity of every member in slot order
 * (`VesselShape`). Compare with `sameIslandShape`.
 */
export interface IslandShape {
  readonly bodyId: string;
  readonly vessels: readonly VesselShape[];
}

/** A copy of an island's dynamic state (`Island.saveState`). Opaque but for what it is of. */
export interface IslandState {
  /** The tick the state is of. */
  readonly tick: number;
  /** The shape the state is valid for. */
  readonly shape: IslandShape;
  /** How many numbers the state holds (8 bytes each). */
  readonly numbers: number;
}

// ---------------------------------------------------------------------------------------------- island

export interface Island {
  readonly id: string;
  /** The island's tick: every member's state is the state at this tick. */
  readonly tick: number;
  /** `tick / 120`, s. */
  readonly ut: number;
  /** SOI body of the island's frame. */
  readonly bodyId: string;
  /** The reference orbit while the island integrates offsets (the Sun's sphere of influence); null = BCI(bodyId). */
  readonly reference: ReferenceOrbit | null;
  readonly mode: StepMode;
  /** Members in slot order (by vessel id). */
  readonly members: readonly IslandMember[];
  /** The anchor: the lowest vessel id among the attended members, else the lowest id; null for an empty island. */
  readonly anchorId: string | null;
  /**
   * The clock's rate the island was last told (state, in its bytes; changed only by the `rate` input, at its tick). Under
   * THE CANONICAL CUT it sets the stride of the grid the island lands on (`canonicalCut`).
   */
  readonly rate: number;
  /** The settlements near it, by id, as its inputs named them (state, in its bytes and its state copy). */
  readonly fixtures: readonly Readonly<Fixture>[];
  /** A pending merge tick the island does not pass; null = none. */
  readonly mergeTick: number | null;
  /**
   * THE JUMP IN FORCE: the tick a `jump` input named, the island's next
   * landing under the canonical cut in place of the next tick of its grid (`nextCutTick` of schedule.ts); null = none. State,
   * in its bytes and its state copy; set only by the `jump` input and let go when the island stands at or past it - so
   * never at or behind the island's tick.
   */
  readonly jumpTo: number | null;
  /**
   * THE ISLAND'S NEXT LANDING OF THE CUT'S GRID AS AN ADVANCE THAT BEGINS NOW FINDS IT: the tick of its jump in force - or of
   * a `jump` input due at its tick, which that advance applies first - else the next tick of the grid of its rate
   * (`nextGridTick`). What `advanceTo` under the canonical cut never passes, what a replica's `followSchedule` reads, and
   * what a host reads for where its island's next landing of the grid is. (A read: it changes nothing.)
   */
  nextCutTick(): number;
  /** The step loop's counters, the held members' steps, the pair work of the steps and what became of the inputs (`IslandCounters`, `HeldStepCounters`, `PairWorkCounters`, `InputCounters` under `inputs`): not state. */
  readonly counters: Readonly<IslandCounters & HeldStepCounters & PairWorkCounters & { readonly inputs: Readonly<InputCounters> }>;
  /**
   * Journal the operations of the steps: with it set, `AdvanceReport.ops` holds every `split` and `destroy`
   * a step executed and, in the authoritative mode, an `outcome` for every member that had a threshold
   * outcome (a host that sends or stores operations sets it; without it an authoritative step reports the
   * rebases only). An island in predict mode journals its own splits whatever this says: it must know them
   * to tell the server's copy of them (`applyReported`). Not state.
   */
  recordOps: boolean;
  /**
   * THE CANONICAL CUT (the lead's decision of 2026-12-08 on review 2's finding 5; src/sim/island/schedule.ts has the rule,
   * `landingsBetween`): IN A SHARED UNIVERSE AN ISLAND ON RAILS LANDS ONLY AT every control tick, every tick it steps, and
   * every tick a record of its log names (an operation; an accepted input, which steps; an outcome due, at a control tick)
   * - and nowhere else; a refused input is no landing as it is no step. The host of a shared universe sets it on every
   * island it runs, and a replica on its own island (not state, like `recordOps`: set again on an island decoded from its
   * bytes). With it set: a rails advance never passes the next tick of THE GRID, WHICH SCALES WITH THE ISLAND'S RATE (the
   * lead's correction of 2026-12-08: a multiple of the control interval times `rate`, `cutStride` / `nextGridTick` of
   * schedule.ts - at rate 1 every control tick, at 1,000 every 4,000th tick: about 30 landings a second of real time at
   * any warp); a queued input that will be refused (the levers or the navball's reference of an account not at the helm)
   * makes no landing; and AN AUTHORITATIVE ISLAND DOES NOT LAND OFF THE CUT: `advanceTo(t)` with `t` short of the next
   * tick of the grid and of every event it knows before it moves (a queued input it will take - a `rate` input among
   * them, the merge tick, a conic's event) does not move - it stands where it stood, which is where its log and every
   * replica stand too. A CLOCK'S JUMP (`jumpTo`, the `jump` input) puts the next landing at the tick
   * it names in place of the grid's: one rails advance, however long. Unset (a LocalSession): the island lands where it
   * always landed.
   */
  canonicalCut: boolean;
  /** Whose page predicts this island (that page's setting, not state); null: it is no page's. A page is told where others on foot are, and walks only those beside its player. */
  page: string | null;
  /**
   * The island is made again from its journal, which has no word of how anybody walked: whoever moves by themselves is left alone,
   * and nothing is judged. A setting of whoever replays, not state. `putPeople` ends it.
   */
  replays: boolean;
  /**
   * With the server's judgement, but a replica's look ahead: past the tick of a merge it goes on as if alone, as the replica does. A
   * setting of whoever looks, not state.
   */
  onward: boolean;
  /** The replay is over: people are where their records have them, but who sits, or is on the way to a seat, is there already. */
  putPeople(records: Iterable<Omit<Person, 'values'>>): void;

  member(vesselId: string): IslandMember | null;

  // ---- membership (the host's direct calls; `applyInput` 'add' / 'remove' are the journaled forms of the same)

  /** Put a vessel into the island at the current tick. Its state is given in BCI of the island's body at that tick. */
  add(vessel: Vessel, options?: AddOptions): IslandMember;
  /** Take a vessel out at the current tick; returns it in BCI of the island's body at that tick (null = no such member). */
  remove(vesselId: string, reason?: 'left' | 'removed'): Vessel | null;
  /**
   * Decide a member's mode now: on rails at once when nothing forces integration (a vessel that starts on a
   * coast), else integrated. Without it a free member is integrated until it has coasted `COAST_TIME_TO_RAILS`.
   * A THIN SENDER OF THE `settle` INPUT: the input of `ISLAND_CALL_ACCOUNT` applied at once where
   * the island stands, as the call always was (an id that is no member changes nothing). A host whose islands have replicas
   * sends the input itself (`applyInput`, journaled, carried as every input).
   */
  settle(vesselId: string): void;
  /**
   * Evaluate the armed margin between the members now (the island does it at every control tick). A host
   * that changed the membership between two control ticks calls it once it is done.
   */
  refreshMargins(): void;
  /** See now what the held members rest on (the island does it wherever a member may have been changed). A host that held members itself calls it once it is done. */
  refreshSupports(): void;

  // ---- time

  /**
   * One tick: inputs stamped for this tick, the control-tick work when `tick % 4 = 0`, every member by its
   * mode, the hand-overs. Never passes a pending merge tick (it throws: the host asks `mergeTick` first).
   */
  step(): AdvanceReport;
  /**
   * Rails advance to `tick` (a whole tick after the island's): every member must be quiescent
   * (`mustIntegrate()` false, else nothing moves and the report is empty). Lands on the first whole tick
   * at or after the next island event when that comes earlier; SOI events are processed at their own
   * instants. Returns the report; `island.tick` says where it landed.
   */
  advanceTo(tick: number): AdvanceReport;
  /** True when any member must be integrated, or is being turned by its pilot or SAS in real time, at the next tick (no rails advance is possible). */
  mustIntegrate(): boolean;
  /**
   * Why that member must be integrated at the next tick; null = it need not (or there is no such member). A
   * host that refuses a coast says with it WHICH vessel holds the island and why (a read: off the step path).
   */
  integrationCause(vesselId: string): IntegrationCause | null;
  /**
   * The member under way that this one goes with: tied down on it, or come to stand or lie on it, through all that is between the two.
   * Null: it goes its own way, or what bears it stands still. Of one that is free it is known from its last step on.
   */
  ridesOn(vesselId: string): string | null;
  /** The earliest instant at which a rails member starts to integrate or the island changes frame; null = none known. */
  nextEvent(): IslandEvent | null;

  // ---- inputs and operations

  /** Queue an input for its tick (see `IslandInput`). Queued inputs are island state: the codec carries them. */
  applyInput(input: IslandInput): InputReceipt;
  /**
   * THE INPUTS THE ISLAND HOLDS FOR A LATER TICK: its queue,
   * READ ONLY, IN THE ORDER IT WILL APPLY THEM - the canonical order (tick, account, sequence; `applyInput`). Every input given
   * for a tick after the island's that it has not applied yet, and those stamped for the tick it stands at that the head of its
   * next advance applies (an island stepped or landed onto an input's stamp applies it as that advance begins). A new array at
   * every call; the inputs are the island's own (state: the codec carries them) - not to be changed. An input applied at once
   * (stamped at or before the island's tick when nothing was queued for it) is never here.
   */
  queued(): readonly IslandInput[];
  /**
   * Execute a structural operation given as data, at the current tick: what a replica does with the
   * server's operation, and what `step` does internally with the operations of its own outcomes. Returns
   * the checksum of the result (null for `remove`). Throws `IslandOpError` when the operation does not fit
   * the state (unknown slot, a cut joint that is not a joint, ids that differ from the stated ones).
   */
  applyOp(op: IslandOp): IslandOpChecksum | null;
  /**
   * What a replica does with an operation another island executed and reported (the server's): execute it
   * here, the member found by `op.vesselId` (the body's slot is not read). The island must stand at the
   * operation's stamp (`AppliedOp`): at any other tick it throws `IslandOpError` 'tick' with the stamp in
   * `info.tick` and changes nothing (a client that has predicted past it rolls back to that tick, applies,
   * replays). An operation this island made itself with the same stamp, vessel and content (a timed
   * separation of its own step, a rebase by the same rule) is not executed again: its own checksum is
   * returned. Otherwise as `applyOp`. `gone`: whoever it takes out of the island is put there, as no report of an advance tells it.
   */
  applyReported(op: AppliedOp, gone?: Departure[]): IslandOpChecksum | null;
  /** The checksum of a member as it stands (what an operation's sender states and its receiver compares). */
  checksumOf(vesselId: string): IslandOpChecksum | null;

  // ---- state

  /** The whole island in the island codec. `names` false leaves the LABELS blocks of its vessels out. */
  encode(options?: { names?: boolean }): Uint8Array;
  /** `islandHash` of the island as it stands: the hash of its codec output without any name. */
  hash(): string;
  /**
   * `hash()` IN THE REPLICATED FORM (src/sim/island/codec.ts, `IslandForm`): the bytes with what of a member's record is the
   * authoritative island's alone (`AUTHORITATIVE_ONLY`: `thresholdWatch`) written as its fixed value. WHAT A REPLICA AND ITS
   * SERVER COMPARE: equal whenever every member and every other item is the server's to the bit. The island's own bytes,
   * `hash()`, the journal and every encoding are not touched.
   */
  replicatedHash(): string;
  /** The member's blob (`encodeMember`: its vessel without labels and the island's items about it) IN THE REPLICATED FORM; null for no member. What a replica and its server compare of a member no contact follows. */
  replicatedMember(vesselId: string): Uint8Array | null;
  /**
   * FRAGMENT MERGING UNDER THE VESSEL BUDGET (the lead's note of 2026-12-01; `rules.docking.islandVesselBudget` is
   * a performance budget: nothing is ever refused for it). An AUTHORITATIVE island that has more members than
   * the budget at a control tick welds debris into debris until it is at the budget or nothing more can be
   * welded: the lightest piece first (ties by id), into the nearest other piece (ties by id), the heavier of
   * the two being the one that stays; mass, linear and angular momentum of the pair are the merged object's
   * (`weldDebris`). WHAT MAY BE WELDED is read off the member: free (not held), integrated or on rails in the
   * Full tier, debris by its vessel (`isDebris`: no command authority, nobody aboard, no chute open, no docked
   * link), a PIECE (its craft separated from another: a craft that was launched as one is somebody's ship,
   * wrecked or not), with no pilot, no seat, no attendance and no reservation; AND NOT PROTECTED BY THE HOST.
   * AN ADMITTED COPY (`admittedFromHead` not null) ONLY ONCE THE DIRECTORY HAS COMMITTED IT (reservation
   * 'committed'): a copy that is 'none' (admitted and never
   * reserved, or its reservation released while it stays admitted) is a copy of a passive vessel the directory
   * still holds, and is neither welded away nor takes a weld. (For the outcomes' debris tolerances a copy that is
   * 'none' or 'committed' is debris.) The thresholds are the rules' `fragmentMergeMass` and `fragmentMergeDistance` (`contactTuning` of
   * src/sim/contact/tuning.ts). A replica is sent each weld as a `remove` and a `replace`; `AdvanceReport.merged`
   * has the lineage.
   *
   * THE COST BACKSTOP OF CONTACT (the lead's order of 2026-12-03) welds by the same rule of WHAT MAY BE WELDED and
   * with the same weld, whatever the member count: what a wreck costs is its pairs in contact. At a control
   * tick, when the pair pass solved more pairs of members in the step that ended there than the rules'
   * `contactPairBudget`, pieces of debris that TOUCH are welded, the pair that is slowest at its contact first,
   * the lighter into the heavier, until the step's pairs are no more than the budget or nothing that touches may
   * be welded; the limits of mass and distance above do not apply to pieces that touch. It runs before the
   * vessel budget's rule and keeps nothing between control ticks.
   *
   * THE HOST'S PROTECTION IS AN INPUT (the lead's decision of 2026-12-07; until then a setting by id that was in
   * neither the bytes nor the journal, so that a replay or a restore welded otherwise): `{ kind: 'protect',
   * vesselId, on }`, applied at its tick, refused for an id that is no member. Its result is THE MEMBER'S FLAG
   * (`IslandMember.protected`), in the island's bytes and hash and in the member's outcome blobs; an island that
   * changes it owes the member an outcome at the next control tick (a replica is not given the host's inputs: it
   * is told the flag as it is told the member). A PROTECTED MEMBER IS NEVER WELDED AWAY AND TAKES NO WELD: debris
   * is not welded INTO it either (its parts, which is what a session targets or a slot owns, stay what they are).
   * WHAT UN-PROTECTS: the input with `on` false; the member ceasing to be one (removed, departed, destroyed whole,
   * absorbed into another at a dock); nothing else. A piece that breaks off a protected member is a new member,
   * not protected; the member that keeps its record keeps the flag. Nothing is kept for an id nobody bears.
   *
   * `weldable` reads the rule of WHAT MAY BE WELDED for a member as it stands now (false for an id that is no member).
   */
  weldable(vesselId: string): boolean;
  /**
   * THE STATE COPY (./state.ts says what is in it): the island's dynamic state, without
   * ids, definitions or structure, for a rollback ring. A read: it changes nothing. `into` is a state of an
   * earlier `saveState` that is no longer needed: its arrays are written again (no allocation once they have
   * their size). `IslandState.shape` is what the state is valid for; it is THE SAME OBJECT as the last save's
   * for as long as no structural operation was made between the two (whoever keeps states across one takes the
   * island's bytes when it sees another object).
   */
  saveState(into?: IslandState): IslandState;
  /**
   * Put a state of `saveState` back: the island is, from here on, the island `decodeIsland` makes of the bytes
   * `encode` gave when the state was saved (the same hash at every later tick under the same calls), in the
   * mode it is in. THROWS `IslandStateError` 'structure', changing nothing, when the island has not the shape
   * the state is of (a stage, a break, a dock, an undock, a destroyed part, a member that came or went, another
   * frame body since or before): a state is NOT carried across a structural operation. The state is not
   * consumed. What an authoritative island follows of its replicas (twins, outcomes not yet written) is
   * dropped, as by a decode.
   */
  restoreState(state: IslandState): void;

  // ---- queries

  tierOf(vesselId: string): MemberTier | null;
  /** Position and velocity of a member's VES origin in BCI of the island's body (the vessel's own `r`, `v` while there is no reference orbit). */
  stateOf(vesselId: string): { r: Vec3; v: Vec3 } | null;
  /** What carries a member at rest, by id in order: the members it stands on, and those it only leans on or touches from the side; none: the ground carries it. The authoritative island's to say. */
  carriersOf(vesselId: string): { on: string[]; by: string[] };
  /** Who is in this island as a person, by their accounts. */
  readonly persons: readonly SomebodyHere[];
  /** The person of an account, or null: they are not here. */
  person(accountId: string): SomebodyHere | null;
  /**
   * Nobody here moves by themselves: everybody sits, or stands where another step would leave them just as they are. A function of the
   * steps they have taken: an island that was just made says so after the next one.
   */
  everybodyRests(): boolean;
  /** What the Use button of an account offers now, the best first; `shown`: what it said last. Made from what this island holds, and changes nothing. */
  offers(accountId: string, shown?: Pick<Offer, 'verb' | 'key' | 'item'> | null): Offer[];
  /** Where an account sits in this island; null = nowhere. */
  seatOf(accountId: string): Seated | null;
  /** The act is one of its author's own hands, which only the authoritative island judges, and only at its tick: no replica of theirs can tell whether it will be taken. */
  byHand(act: Extract<IslandInput, { kind: 'act' }>): boolean;
  /** What a pilot says from their seat, as an input of the station they sit at or will sit at by the queue. The island refuses that of one who sits nowhere. */
  inputOf(accountId: string, word: SeatWord | StationWord, at: { tick: number; seq: number }): IslandInput;
  /** The same read backwards; null for an input that is no hand's. */
  wordOf(input: IslandInput): SeatWord | null;
  /**
   * THE ID GUARD (contact-docking-14, S8; NOT STATE, counted from this object's making): how often a division brought into
   * being a vessel of one craft whose solo id another member bore, and the island named it anew - its root part's count
   * raised to the first generation no member bears (the craft's solo id following), or, its root part gone, `<id>~<n>`.
   * The construction excludes it: two parts never have one origin. 0 is the law.
   */
  readonly idGuard: number;
  /**
   * The environment of a member's READ-OUTS at the island's tick: the step's values (start-of-step values for the
   * next step), in an object of its own, with the altitude read-outs' surface a function of the member's state
   * (`IslandEnv.readout`: the stable surface above the radar altitude of the terrain regime, the step's surface
   * under it, blended between).
   */
  environmentOf(vesselId: string): VesselEnvironment | null;
  /**
   * Reach between the island and a sphere, given in BCI of the island's body at the island's tick. With
   * `exceptId` the member of that id is left out: the reach between a member and the rest of its island
   * (`parted` then says that the member has left it).
   */
  reach(point: { r: Vec3; v: Vec3; radius: number }, exceptId?: string): Reach;
  /**
   * The ids of the members that hang together with `vesselId` (itself included): linked one to the next by
   * less than the parting distance, `islandPartFactor` times the pair's join distance between their bounding
   * spheres. A member that is not in the set has parted from that member's island; an
   * island that is one set for any of its members has nothing to split off. Empty for an unknown id.
   */
  linkedTo(vesselId: string): ReadonlySet<string>;
  /** Any member under a threshold watch (the commit lag is 0 then). */
  thresholdWatch(): boolean;
  /** The same of one member as it stands this moment, between two control ticks as well. False for an id that is no member. */
  closeToOutcome(vesselId: string): boolean;
  /**
   * The island is written down here: no late input goes back behind this tick any more (./rewind.ts). Whoever keeps the bytes to give them
   * the journal's next inputs calls it when it takes them, and when it takes them up again, or the two go back differently.
   */
  letPastGo(): void;
  /**
   * Null when no terrain request is in flight; otherwise a promise that settles when every request so far is
   * ANSWERED. Asked before every `step` and `advanceTo` and awaited, it is the whole protocol while the
   * authority has room: what the members need at the island's tick is requested by this call itself (the BODY
   * of an away body whose ground a member is within reach of, as the discs of the terrain regime are requested
   * by the step). A request the authority REFUSED for its byte budget is answered too: the promise settles at
   * the refusal, nothing is pending after it, and the island is held all the same. So ask `terrainRefusal()`
   * after every call of this, before awaiting and before taking a null to mean that the island can move.
   */
  terrainPending(): Promise<void> | null;
  /**
   * True while the island may not move: an away body a member is within reach of is not in, or the next step of a
   * member would read full-detail ground that no disc has (a request that is late or was refused holds nobody while
   * the disc before it still reaches: `TerrainPolicy.follow`). `step` and `advanceTo` then do nothing (`AdvanceReport.held`). The call asks for what is needed, and is a LOOK at a refused
   * request: `TerrainPolicy` says at which looks it is asked again (at the first after a body its refusal named
   * was released, at every 120th otherwise; `terrainPending`, `step` and `advanceTo` look once each as well).
   */
  terrainHeld(): boolean;
  /**
   * The authority's refusal that holds the island (its body, or the disc under a member): what a session shows
   * (`refusalText`). Null = none, also while the refused request is being asked again (it is in flight then,
   * and `terrainPending` is its promise). A read.
   */
  terrainRefusal(): TerrainRefusal | null;
  /**
   * True when the member has the ground of the island's body: the body is home, or the member is within reach
   * of the ground and the island holds the body. Without it every height the member is given is the top of the
   * body's range, a bound (`IslandEnv.ground`).
   */
  hasGround(vesselId: string): boolean;
  /** The island ends: everything its slots held is given back to the terrain authority. The host calls it for an island it lets go of. */
  dispose(): void;
  /** True when the full-detail surface under the member is built from final data. */
  terrainFinalUnder(vesselId: string): boolean;
  /**
   * The predicted impact point of a member, for the terrain disc there. The host that
   * has a prediction passes it at control ticks; a hint changes which data is requested and never a number
   * of the state, so it is not an input. `null`: there is no such point (any more), and the disc that held an
   * away body for the hint is given back. THE HOST PASSES NULL WHENEVER IT HAS NO POINT, and a point only on
   * ground the member has (`hasGround`; a home body): the slot of a hint holds its body like any other
   * request, so a point on a body the island does not hold would load that whole body, and one that is never
   * taken back keeps it (review 2 of solar-system-sim, N2; `PilotSeat.hintImpact` of src/sim/view is that host).
   * A POINT FOR A VESSEL THAT IS NO MEMBER IS NOT KEPT (nothing would give its disc back: a member's hint goes
   * with the member when it leaves); and a member whose id changes (a dock, an undock) leaves its hint with the
   * old id: the host hints again under the new one.
   */
  hintImpact(vesselId: string, point: { bodyId: string; latitude: number; longitude: number } | null): void;

  // ---- the pair pass

  /** Replace the pair hook (contact-docking; tests force the pair regime with it). */
  /**
   * AN `outcome` OPERATION OF THE MEMBER IS DUE, NOT YET REPORTED, AND A POSE WOULD NOT DO MEANWHILE
   * (authoritative, `recordOps`; false on every other island). An outcome is DUE from the step in which the
   * island found that a replica must be sent the member whole (a threshold outcome, a blast, or a contact that
   * changed its state: `contactOutcomes` of island.ts) UNTIL THE STEP THAT ENDS ON THE NEXT CONTROL TICK HAS PUT
   * THE OPERATION INTO ITS REPORT (A SLEEP OR A WAKE, request contact-docking-21, AND THE FAMILY - A SPLASHDOWN CONFIRMED, A
   * CREW LOST, A CANOPY FAILED, A LEG COLLAPSED - request contact-docking-23 C: the step that made it puts it there at once,
   * never due between two steps): the island's own record of what it reported, no call of the sender's (a
   * sender that then drops the operation knows that itself). While one is due this answers TRUE when
   *  - it is a threshold's (the replica holds the member at its limits), or
   *  - the island does not know what a replica holds of the member (a first touch, a blast, a structural
   *    change: no state a replica stepped alone from), or
   *  - the member is beyond HALF THE BOUNDS OF A POSE CORRECTION (`POSE_CORRECTION_MAX_*`) from what a replica
   *    that steps it alone since its last outcome holds: a pose of it would be refused there ('bound').
   * FALSE otherwise: for a member held on the body (none is ever due for contact), one asleep and told so, two
   * craft at rest against each other within the tolerances (none due), AND for a member that lies awake on its
   * support under its weight: it is due in every control interval (a replica lets it fall), but millimetres and
   * a third of a metre per second from the replica's copy, so its pose is a correction the replica takes and
   * that keeps it on its support between two outcomes. A host that states poses leaves a member out WHILE THIS
   * IS TRUE and states it like any other member otherwise. A read; not state.
   */
  outcomePending(vesselId: string): boolean;
  /**
   * The member is FOLLOWED THROUGH A CONTACT (authoritative, `recordOps`): it took the sub-stepped path with
   * another member since the last control tick, or has since its last outcome and has not been told its state
   * exactly since it left. Of such a member a replica holds what it stepped alone, which is the server's state
   * within the reconciliation tolerances and not to the bit (whoever compares two islands compares such a
   * member by them). A read; not state: an island restored from its bytes follows nobody until the next touch.
   * (False for a member the island follows under the threshold watch alone, `compactOutcomes`: a replica holds
   * that one to the bit.)
   */
  inContact(vesselId: string): boolean;
  /**
   * WHAT A REPLICA'S COPY OF A MEMBER IN CONTACT IS HELD TO (`inContact`; null for a member that is not): the
   * rules' reconciliation tolerances (m, m/s, rad) - and for A PIECE OF DEBRIS (a piece nobody flies, sits in,
   * attends, reserves or protects: what may be welded, `protect`) THE DEBRIS TOLERANCES, the rules'
   * `contact.debrisOutcomePositionTolerance` and `...VelocityTolerance` (0.25 m and 1 m/s; the angle is the
   * position's over the piece's bounding radius): a debris member that grinds in a lasting contact is told when
   * it has left THOSE against what a replica predicts of it from its last outcome, not at every control tick,
   * and once more when it moves as predicted again (the hand-off of contact-docking, 14.2). A piloted or
   * targeted craft is held to the reconciliation tolerances as before. Whoever compares a replica with its
   * server compares a member in contact by these. A read; not state.
   */
  contactTolerance(vesselId: string): { position: number; velocity: number; angle: number } | null;
  /**
   * Write the STATE-ONLY form of a contact's outcome where it is exact (`isStateOutcome`), the whole member
   * otherwise. A host's setting like `recordOps` (not state; false until the sender keeps the one rule of the
   * form: none is dropped). With it the island also knows what a replica holds of a member FROM THE TICK IT
   * ENTERS A CONTACT (its state before that step), so a first touch is told in the compact form, and a pair
   * that only passes through the margin is not told at all. AND IT FOLLOWS THE BREAK-UPS (builder 3): a member
   * under the threshold watch has a twin before anything breaks; the twin takes every `split` and `destroy` of
   * a step as a replica applies them (its pieces are what the replica holds of the server's pieces; the
   * replica's own blast pushes the other twins), a stage command and the switches of the helm likewise; so the
   * pieces of a break, and the vessel that broke, are told in the state form. Whole stays: a member the replica
   * HELD ON THE BODY that a contact broke loose (its hold and anchor are no numbers), a member whose shape a
   * threshold changed otherwise (a canopy's state, a rest on the ground), a member that broke without a twin
   * (no watch and no contact before the step that broke it) with its pieces and whatever its explosion pushed.
   * Cost while it is on: one predicting step per followed member per tick, one member blob made and read when
   * a member comes under the watch or into a contact.
   */
  compactOutcomes: boolean;
  /**
   * The sender did not deliver an outcome of this member (or the replica is not what the island was told it
   * is): the island no longer knows what a replica holds of it, NOR OF ANY MEMBER WHOSE TWIN WAS CUT FROM ITS
   * TWIN while both are followed (a piece of a break after the undelivered outcome), and the next outcome of
   * each is whole. (A piece that is no longer followed is not reached: tell the island of it by its own id.)
   * WHAT THIS ENTRY IS FOR: A REPLICA THAT IS NOT THE ONE THE ISLAND'S DIFFERENCES ARE AGAINST - a session that
   * was sent the island whole (it joined, it asked again, the island moved) holds every member as the island's
   * bytes have it, so what an older replica held of a member in contact (the twin) is not what it holds, and a
   * member without a twin it holds to the bit: nothing is due of that one, and nothing is written for it. FOR
   * AN OUTCOME THAT WAS NOT DELIVERED the entry is `outcomeLost`.
   */
  replicaLost(vesselId: string): void;
  /**
   * A SENDER DID NOT DELIVER AN OUTCOME OF THIS MEMBER (a session's budget let its state form go): as
   * `replicaLost`, AND WHERE THE ISLAND HAS NO TWIN OF THE MEMBER TO VOID IT IS DUE A WHOLE OUTCOME AT ONCE
   * (`outcomePending` is true until the next control tick writes it). Two such members: one the island no
   * longer follows (its last outcome put it right and its twin was let go: a piece of debris a second after it
   * left its contact) - the island would take it, at its next touch, for a member a replica holds to the bit
   * and tell it in a state form against a state the replica never had; and one held on the body (asleep, on
   * its clamps: told nothing for a contact) - a replica that lost the word that put it to sleep would step it
   * on. Nothing for a vessel that is no member any more (the operation that took it away is what a replica is
   * told) and on a predicting island.
   */
  outcomeLost(vesselId: string): void;
  setPairHook(hook: PairHook): void;
  /** Pairs born overlapping (each with how it was born), U5 pairs and capture constraints, as the codec carries them. */
  readonly nascentPairs: readonly NascentPair[];
  readonly clearingPairs: readonly ClearingPair[];
  readonly captures: readonly CaptureConstraint[];
  /** Add or clear an item of the three lists (contact-docking and the universe's materialisation; tests). A nascent pair added without an origin is a 'separation'. */
  setNascent(pair: PairRef, on: boolean, origin?: NascentOrigin): void;
  /**
   * A THIN SENDER OF THE `clearing` INPUT: the input of `ISLAND_CALL_ACCOUNT` applied at once where
   * the island stands (`sinceTick` the pair's, else the island's tick); a pair made of an id that is no member changes
   * nothing. A host whose islands have replicas sends the input itself (`applyInput`, journaled, carried as every input).
   */
  setClearing(pair: ClearingPair | PairRef, on: boolean): void;
  setCapture(constraint: CaptureConstraint | PairRef, on: boolean): void;
}

/**
 * WHERE A PRINCIPAL SITS: a person's account, or a goal that holds a seat like one. At every division the seat goes with its part; where
 * that is gone, with the craft: to a free station of the first crewed command part the craft has left.
 */
export interface Seated {
  readonly accountId: string;
  readonly vesselId: string;
  /** The craft the seat is of (kept through a dock: a craft keeps its id in an assembly). Null: the vessel has none. */
  readonly craftId: string | null;
  /** The part whose station it is and the station's name; null: a seat without one, from which nothing is steered. */
  readonly part: PartKey | null;
  readonly item: string | null;
  /** The count of the stations this principal has had: samples and acts carry it. */
  readonly number: number;
  /** The part of the craft it is flown from, by its key; null = the craft's own command part. At the helm, the helm's control part. */
  readonly controlPart: string | null;
  /** What the hands may do there. Null: a passenger. */
  readonly profile: ControlProfile | null;
  readonly station: StationRuntime | null;
  /** What is asked, in a pilot's words. */
  readonly controls: ControlInputs;
  /** The way the pilot's own instruments hold to; null = they name none. */
  readonly sasHold: Vec3 | null;
  /** What the hands there ask: the same, but of what a plan flies where the hands themselves stand. Said again it takes nothing over. */
  readonly hand: { controls: ControlInputs; sasHold: Vec3 | null };
  /** What prograde, normal and radial are relative to. */
  readonly reference: 'surface' | 'orbit';
}

/** How a vessel enters an island (`Island.add`). */
export interface AddOptions {
  /** Tick the vessel came into being; default the island's tick. */
  bornTick?: number;
  /** The account whose controls steer it, and whether it is attended. Defaults: nobody, not attended. */
  pilot?: string | null;
  attended?: boolean;
  /**
   * The conic the vessel is on (a passive vessel's committed orbit of its centre of mass about the island's
   * body, with its next event): the member is on rails on it from the same epoch state, so nothing moves
   * by a rounding at the admission. Absent: the member is integrated until it has coasted
   * `COAST_TIME_TO_RAILS`.
   */
  conic?: { orbit: Orbit; event: RailsEvent | null };
  /** Counter the member's `revision` continues from. */
  revision?: number;
  /**
   * The vessel is at the point where its conic meets the air or the ground (a ship that waited there for this
   * island, `FarSet.runsInto`): it is integrated from here until its own state says it must be, exactly as a
   * member that leaves its conic at that event. Without it the vessel would be quiescent by its own rule for
   * the tick or two its origin is still above the top of the air, and a rails advance would put it back on
   * the conic it must not ride.
   */
  entering?: boolean;
  /** A sleeper whose support went while no island was there: it wakes as it comes, and what rests on it with it. */
  unsupported?: boolean;
  /** The head the admitted copy had as a passive vessel (ARCHITECTURE U4); null or absent = not an admitted copy. */
  admittedFromHead?: number | null;
}

/** What `createIsland` starts from. */
export interface IslandInit {
  id: string;
  /** The tick of the island's state. */
  tick: number;
  bodyId: string;
  mode?: StepMode;
  /** The clock's rate (default 1). */
  rate?: number;
}

/** Thrown by `applyOp` and `decodeIsland`: the data does not fit the state or the codec. */
export interface IslandErrorInfo {
  /**
   * 'tick': the operation is of another tick than the island stands at (a reported operation applied at a
   * tick that is not its stamp, an `outcome` whose member blob is of another tick, a `rebase` of another
   * epoch): nothing was changed, and `tick` is the tick the island must stand at to take it.
   */
  problem: 'format' | 'version' | 'slot' | 'joint' | 'ids' | 'vessel' | 'frame' | 'bound' | 'tick';
  detail: string;
  /** With 'tick': the tick the operation belongs to. */
  tick?: number;
}

/** The functions of ./index.ts. */
export interface IslandFactory {
  createIsland(deps: IslandDeps, init: IslandInit): Island;
  /** Restore an island from its codec bytes; `mode` may differ from the encoder's (a server checkpoint read by a replica). */
  decodeIsland(deps: IslandDeps, bytes: Uint8Array, options?: { mode?: StepMode }): Island;
  /** Hash of island codec bytes (16 hex digits): every byte but the names. Equal for two islands in the same state. */
  islandHash(bytes: Uint8Array): string;
}

/** Step of the Reduced tier, s (2 Hz), a whole number of ticks. */
export const REDUCED_DT = 0.5;
/**
 * The reference orbit of an island in the star's sphere of influence is replaced by one at the anchor's centre
 * of mass (a `rebase` operation) when the anchor's offset from the reference point passes
 * the rules' `claim.referenceOffsetMax`, and when the anchor has finished a burn: it coasts (no thrust, no thruster force) with its centre of
 * mass off the reference orbit by more than this distance, m, or this speed, m/s. Both are far above what
 * coasting on the reference orbit leaves (the rounding of two Kepler evaluations) and far below any burn.
 */
export const REFERENCE_SETTLE_DISTANCE = 1;
export const REFERENCE_SETTLE_SPEED = 1e-3;
/** Bounds of a pose-only correction (`PoseOp`): farther from the member's state than these it is refused. m, m/s, rad, rad/s. */
export const POSE_CORRECTION_MAX_DISTANCE = 100;
export const POSE_CORRECTION_MAX_SPEED = 10;
export const POSE_CORRECTION_MAX_ANGLE = 0.2;
export const POSE_CORRECTION_MAX_RATE = 1;
