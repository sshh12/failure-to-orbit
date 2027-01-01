/**
 * THE MESSAGES BETWEEN PAGE AND SERVER. Those that say what they always said stand in ./net.ts; the unions at the end name all of
 * them. Their codes and bytes are in src/net/codec (messages.ts has the table).
 */
import type { ActionArg } from './control';
import type { FrameRef } from './frames';
import type { AccountId, CraftId, CrewId, GoalId, OwnerId, PersonId, SettlementId } from './ids';
import type { GoalRecord, PlanAnswer, Task } from './plan';
import type { Person, PersonOp } from './person';
import type { SettlementAsk } from './settlement';
import type { Access, AccessLevel } from './assembly';
import type { Crew, EnterRequest, LoadRequest, RosterSlot } from './things';
import type { SessionRates, View } from './view';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';
import type { SiteId, VehicleId } from './defs';
import type * as Net from './net';
import type { DeltaPose, LaunchDelay, PadClass, WireBlob, WireThresholdOutcome } from './net';
import type { Subscriptions } from './session';

/** The version of all these bytes: what `hello` states. Two ends of different versions refuse each other. */
export const WIRE_PROTOCOL_VERSION = 41;

/** Most numbers of the frame table of a session (`FramesMessage`). */
export const FRAME_NUMBERS = 64;
/** Largest part of a document, bytes: so none holds up a delta for long. */
export const MAX_DOCUMENT_PART_BYTES = 8192;
/** Largest member an `outcome` carries, bytes on the wire. */
export const MAX_OUTCOME_MEMBER_BYTES = 256 * 1024;

/** 2, up: `auth` and what the device asks for. 24, up: the same again when the line or the device changed. */
export interface AuthRates {
  rates: SessionRates;
}
export interface RatesMessage extends AuthRates {
  type: 'rates';
}
export interface AuthMessage extends Net.AuthMessage, AuthRates {}

/** 33, down: the session is open. The rules, the clocks and what surrounds the player follow by themselves. */
export interface WelcomeMessage {
  type: 'welcome';
  /** Token of this socket, for `hello.resume`. */
  session: string;
  /** Wall time and up-time when it was sent, ms: the first sample of the time sync. */
  serverMs: number;
  upMs: number;
  liveTick: number;
  callsign: string;
  /** Rates in force. */
  rates: SessionRates;
  /** Null for a new session, a watcher, or when nobody of this account is awake. */
  resumed: {
    clockId: string;
    craft: CraftId | null;
    /** Station number; 0 = own body. */
    station: number;
    queued: Omit<EnterQueuedMessage, 'type'> | null;
    lastInputSeq: number;
    /** Where the relevant set goes on from; null = a full one follows. */
    relevantSeq: number | null;
  } | null;
}

/** 11, up: replaces what it names. */
export interface SubscribeMessage {
  type: 'subscribe';
  change: Pick<Subscriptions, 'censusBodies' | 'relevantDistance'>;
}
/** 23, up: the page is hidden or back. Hidden: next to nothing is sent. */
export interface AwayMessage {
  type: 'away';
  on: boolean;
}

/** 7, up. The whole hand, every time: any one sample is enough. */
export interface InputSample {
  seq: number;
  /** Tick it is meant for; the presence tick when the message says `presence`. */
  applyTick: number;
  /** Station number; 0 = own body. */
  station: number;
  /** By `packControls(profile, values, out)` of src/core/controls/pack.ts, so codec and gateway need no definitions. */
  controls: Uint8Array;
}
export interface InputMessage {
  type: 'input';
  /** Own body while the clock runs above 1x. */
  presence: boolean;
  samples: InputSample[];
}

/** 8, up, reliable, tick-stamped, applied before the sample of the same tick. Offers are the action `use`. */
export interface ActMessage {
  type: 'act';
  cmdId: number;
  tick: number;
  station: number;
  /** Index in the profile's list. */
  action: number;
  arg: ActionArg;
}

/** 3, up. Answered by `entered` (36), after `enterQueued` (37) while pads are full. 5 `exit`, 6 `enterCancel`: reqId only. */
export interface EnterMessage {
  type: 'enter';
  reqId: number;
  request: EnterRequest;
}
export interface EnteredMessage {
  type: 'entered';
  reqId: number;
  result:
    | { ok: true; clockId: string; person: number; station: number; profile: string; craft: CraftId | null; say: string | null }
    | { ok: false; reason: string; instead: EnterRequest | null };
}

/** 37, down: the pads are full. Said again when the place or the wait changes. */
export interface EnterQueuedMessage {
  type: 'enterQueued';
  reqId: number;
  /** 1 = next. */
  position: number;
  /** The wait from `serverMs` on, whole seconds, rounded up. */
  etaSeconds: number;
  /** Wall time when it was worked out, whole ms. */
  serverMs: number;
  padClass: PadClass;
  /** Why it is longer than the timetable's plain plan; null while it is not. */
  reason: LaunchDelay | null;
}
/** 5, up: to the menu. The person stays where they are and is out of sight after a while. */
export interface ExitMessage {
  type: 'exit';
  reqId: number;
}
/** 6, up: leaves the queue. */
export interface EnterCancelMessage {
  type: 'enterCancel';
  reqId: number;
}

/** 4, up. What concerns the directory and no tick; answered by `commandResult`. */
export interface ManageMessage {
  type: 'manage';
  cmdId: number;
  ask:
    | { kind: 'settlement'; settlement: SettlementId | null; op: SettlementAsk }
    | { kind: 'thing'; craft: CraftId; name?: string; access?: Access; owner?: OwnerId }
    /** (`invite`: an account, or a callsign.) */
    | { kind: 'crew'; crew: CrewId | null; name?: string; invite?: AccountId; answer?: boolean; remove?: AccountId; lead?: AccountId }
    | { kind: 'claim'; craft: CraftId }
    | { kind: 'scrap'; craft: CraftId }
    /** A vehicle stood ready on a pad with nobody aboard. */
    | { kind: 'prepare'; vehicle: VehicleId; site: SiteId; pad: string | null; name: string; access: AccessLevel; load?: LoadRequest[] };
}

/** 20, up, 2 to 5 Hz while it moves. */
export interface ViewMessage {
  type: 'view';
  seq: number;
  view: View;
}

/** 21, up. */
export interface GoalMessage {
  type: 'goal';
  cmdId: number;
  ask:
    | { kind: 'set'; id: GoalId | null; enter: EnterRequest | null; tasks: Task[]; after: GoalId[]; coast: 'soon' | 'live' }
    | { kind: 'preview'; enter: EnterRequest | null; tasks: Task[] }
    | { kind: 'resume' | 'hold' | 'cancel'; id: GoalId }
    /** What was asked for with that command of the same session is wanted no more: the ship goes on as if it had never been asked, also where the way had been found by then. */
    | { kind: 'takeBack'; cmdId: number };
}

/** 22, up: documents the client does not have. */
export interface WantMessage {
  type: 'want';
  docs: { kind: 'settlement' | 'settlementState' | 'structure' | 'thing'; id: string; revision: number }[];
}

/** 67, down, lane 0: this session's numbers for frames, 0..63, before their first use. 0 = the orbit frame of its body, always. */
export interface FramesMessage {
  type: 'frames';
  entries: { index: number; ref: FrameRef; anchor: Vec3 | null }[];
}
/** A set-point as stations carry it: `id` is its place in the law's list, `frame` a number of `FramesMessage`. */
export type WireSetPoint =
  | { kind: 'value'; id: number; value: number }
  | { kind: 'dir'; id: number; dir: Vec3; frame: number }
  | { kind: 'path'; id: number; frame: number; points: Vec3[]; speeds: number[] };

/** What a station's hand, law and switches stand at. All a replica needs to step a craft somebody else flies. */
export interface WireStation {
  /** Place in the vessel's stations. */
  index: number;
  /** Every channel, by `packState` of src/core/controls/pack.ts. */
  controls: Uint8Array;
  /** Two bits a channel group, the first group lowest: the place in `DRIVERS` of src/core/controls/pack.ts. */
  drivers: number;
  /** Place in the profile's levels. */
  level: number;
  setPoints: WireSetPoint[];
  /** The law's memory in the order it names it, float32; null outside a key. */
  memory: number[] | null;
}

/** One member of a key, exact. */
export interface KeyVessel {
  slot: number;
  /** Number of the frame the pose is stated in; null = free: island axes. */
  frame: number | null;
  pos: Vec3;
  vel: Vec3;
  /** float32 values, as `rate` and `acc`; with a frame `vel` is one of them. */
  att: Quat;
  /** In the vessel's own axes, relative to the frame. */
  rate: Vec3;
  /** What it feels but gravity, m/s^2, while it thrusts: deltas are predicted from it. Null = nothing. */
  acc: Vec3 | null;
  stations: WireStation[];
}
/** 42, down, 1 Hz. A member at rest is in the first one only. */
export interface IslandKeyMessage {
  type: 'islandKey';
  island: number;
  tick: number;
  vessels: KeyVessel[];
}

/** The pose of a supported member in the frame of its support, whole: 0.25 mm, 5 mm/s, 1 mrad/s, attitude to 0.1 mrad (`supportedPose` of src/net/codec/quant.ts). */
export interface SupportedPose {
  frame: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  attLargest: 0 | 1 | 2 | 3;
  qa: number;
  qb: number;
  qc: number;
  wx: number;
  wy: number;
  wz: number;
}
/** One member of a delta: `pose` against the key, or `supported` by itself, or neither. */
export interface DeltaVessel {
  slot: number;
  pose: DeltaPose | null;
  supported: SupportedPose | null;
  stations: WireStation[] | null;
  /** What changed of its modules: bytes of src/sim/modules/wireFields.ts, round 'fast'. */
  fast: Uint8Array | null;
}
/**
 * 43, down: the island at `tick` against the key at `keyTick`.
 *
 * A CONTROL FRAME is one whose only member carries its stations alone: what an input leaves them at, at the tick it is applied
 * at, which may lie ahead. It is reliable, travels in the order of the operations and is never replaced.
 */
export interface IslandDeltaMessage {
  type: 'islandDelta';
  island: number;
  tick: number;
  keyTick: number;
  vessels: DeltaVessel[];
}
/** 45, down, 2 Hz: what changes slowly, some parts each time. */
export interface IslandSlowMessage {
  type: 'islandSlow';
  island: number;
  tick: number;
  vessels: (Net.IslandSlowMessage['vessels'][number] & {
    /** Bytes of src/sim/modules/wireFields.ts, round 'slow'; null = nothing changed. */
    fields: Uint8Array | null;
  })[];
}

/** `whole`: the member's whole state, so a later one may take its place while it waits. Else what differs from what the replica holds: it must arrive. */
export type IslandOpBody = Exclude<Net.IslandOpBody, { op: 'outcome' }> | { op: 'outcome'; slot: number; outcomes: WireThresholdOutcome[]; whole: boolean; member: WireBlob };
/** 41, down. */
export type IslandOpMessage = Omit<Net.IslandOpMessage, 'body'> & { body: IslandOpBody };

/** Why a sample steered nothing; station: it named a station its sender did not hold at that tick. */
export type InputDropReason = Net.InputDropReason | 'station';
/** 66, down. */
export interface InputDroppedMessage {
  type: 'inputDropped';
  /** Tick of the sender's clock when it was looked at; null without one, and for what the island refused later. */
  clockTick: number | null;
  /** Inclusive, ascending. */
  ranges: { from: number; to: number; reason: InputDropReason }[];
}
/** 64, down: messages of one kind were dropped by a limit; `ids` are the requests among them. */
export interface RateLimitedMessage {
  type: 'rateLimited';
  what: 'enter' | 'manage' | 'input' | 'act' | 'time' | 'target' | 'subscribe' | 'quick' | 'names' | 'resync' | 'view' | 'goal' | 'want' | 'rates';
  dropped: number;
  ids: number[];
  retryAfterMs: number;
}

/** Attitude on the wire's 15-bit grid, and what it feels but gravity, for something seen from outside. */
interface NearPose {
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  attLargest: 0 | 1 | 2 | 3;
  qa: number;
  qb: number;
  qc: number;
  ax: number;
  ay: number;
  az: number;
}
/** Free, about the reference orbit of `island` (`nearOrigin`): mm and mm/s in the band 'near', m and m/s in 'far'. */
export interface NearArc extends NearPose {
  island: number;
  /** Of each engine that burns, in the order of the parts, the share of its greatest thrust, 0..65535. */
  thrust: number[];
}
/** On something, in its frame: mm and cm/s. */
export interface NearSupported extends NearPose {
  frame: number;
  tx: number;
  ty: number;
  tz: number;
}
/** One thing near that is not in the own island: either of the two. What rests is said once, in `nearSet`. */
export interface NearSample {
  id: string;
  arc: NearArc | null;
  supported: NearSupported | null;
  flameout: boolean;
  piloted: boolean;
  /** Published channels that others see (src/sim/modules/told.ts): a bit for each, then a byte of each that is said; null = as last told. */
  channels: Uint8Array | null;
}
/** 49, down. Each band replaces itself while it waits. */
export interface NearMessage {
  type: 'near';
  band: 'near' | 'far';
  tick: number;
  vessels: NearSample[];
}

/** 68..71, down: who is near on foot or in a seat, how they move, what changed their place, and one whole person. */
export interface PersonsMessage {
  type: 'persons';
  /** An entry with an empty id: nobody has the slot any more. */
  entries: { slot: number; id: PersonId; account: AccountId; name: string; look: Record<string, string>; suit: string | null }[];
}
export interface PeopleMessage {
  type: 'people';
  tick: number;
  /** Tick of the axis people move on (30 a second of real time, at any rate of the clock). */
  presence: number;
  /**
   * `mode`: place in `PERSON_MODES` of src/net/codec/people.ts. `flags`: six bits (src/sim/person/presence.ts). `p`: 1 mm, up to 524 m from the frame's anchor; null =
   * in a station, and then nothing more is said. `v`: how they went in the last step: they were `v`/30 back one of `presence` before;
   * 5 cm/s, held at 12.7 m/s an axis; null = stands. `heading`, `pitch`: in
   * the steps of `Person`, to 0.35 and 1.4 degrees. `q`: their body axes, in place of `heading`, while they have an up of their own
   * (`attitudeOf`): afloat, along a ladder or a rail, on a timed way.
   */
  samples: { slot: number; frame: number; mode: number; flags: number; p: Vec3 | null; v: Vec3 | null; heading: number; pitch: number; q: Quat | null }[];
}
export interface PersonOpMessage {
  type: 'personOp';
  tick: number;
  slot: number;
  body: PersonOp;
}
export interface PersonKeyMessage {
  type: 'personKey';
  tick: number;
  presence: number;
  /** The number of the newest sample of the receiver's that is in it (0: none): what the server took after it had made this is not. */
  heard: number;
  person: Person;
}
/**
 * 72, down, in parts of at most 8 kB. settlementOp: a `SettlementChange`; it leaves before the island input that uses it.
 * Revision 0 is the definition itself and is never sent.
 */
export interface DocumentMessage {
  type: 'document';
  kind: 'settlement' | 'settlementOp' | 'settlementState' | 'structure' | 'thing';
  id: string;
  revision: number;
  part: number;
  parts: number;
  /** Encoding and `rawLength` are the whole document's, the bytes this part's: join the bytes of all parts, then inflate. */
  blob: WireBlob;
}
/** 73, down: on change, and the leg's line at 1 Hz. `plan` answers a preview, and is the card of the goal that flies. */
export interface GoalsMessage {
  type: 'goals';
  goals: GoalRecord[];
  plan: { goal: GoalId | null; cmdId: number | null; answer: PlanAnswer } | null;
}
/** 74, down: the rows of `rosterSlot`; every other place holds its first thing, at home, drawn by formula. */
export interface WorldThingsMessage {
  type: 'worldThings';
  seq: number;
  slots: RosterSlot[];
}
/**
 * 75, down, reliable, in order: who is near, how each is built, where it came to rest, who left. `near` may be replaced while
 * it waits to be sent, so a fact that is said once must not be in it.
 */
export interface NearSetMessage {
  type: 'nearSet';
  tick: number;
  entries: (
    /**
     * `vehicle`: index in the sorted vehicle list + 1; 0 = only the document says. `revision` counts the build only; 0: exactly as the definition builds it.
     * `rights`: the craft's owner and its access (3 x 2 bits: use, take, edit), one entry a craft in the vessel's order; said again when either changes. Null for a settlement: its document says it.
     */
    | { is: 'came'; what: 'vessel' | 'settlement'; id: string; vehicle: number; revision: number; rights: { owner: OwnerId | null; access: number }[] | null }
    | { is: 'rest'; id: string; frame: number; p: Vec3; q: Quat; channels: Uint8Array | null }
    | { is: 'gone'; id: string }
  )[];
}
/** 76, down, reliable: at welcome and on every change. With its own crews a client can answer every question of `mayUse`. */
export interface CrewsMessage {
  type: 'crews';
  mine: Crew[];
  invited: { crew: CrewId; name: string; by: AccountId; untilUpMs: number }[];
}

/** An object of the universe, for lists, map and targets. */
export interface CensusEntry extends Omit<Net.CensusEntry, 'kind' | 'landed'> {
  kind: Net.CensusKind | 'settlement';
  /** At rest on a body: radians, m, and how it stands: its axes in those that turn with the body. */
  landed: (NonNullable<Net.CensusEntry['landed']> & { q: Quat }) | null;
  /** Of the document that says how it is built; 0 = as its definition. A settlement's own revision. */
  structureRevision: number;
  /** By craft, beside `ownerIds`: use, take, edit in two bits each (`accessBits` of src/net/codec/census.ts). */
  access: number[];
}
/** 50, 51, down. */
export type RelevantFullMessage = Omit<Net.RelevantFullMessage, 'entries'> & { entries: CensusEntry[] };
export type RelevantDeltaMessage = Omit<Net.RelevantDeltaMessage, 'changed'> & { changed: CensusEntry[] };
/** 112, 113: what is published for everybody. */
export type CensusSnapshotDocument = Omit<Net.CensusSnapshotDocument, 'entries'> & { entries: CensusEntry[] };
export type CensusDeltaDocument = Omit<Net.CensusDeltaDocument, 'changed'> & { changed: CensusEntry[] };
export type CensusDocument = CensusSnapshotDocument | CensusDeltaDocument;

/** Everything a client sends. */
export type ClientMessage =
  | Net.HelloMessage
  | AuthMessage
  | EnterMessage
  | ManageMessage
  | ExitMessage
  | EnterCancelMessage
  | InputMessage
  | ActMessage
  | Net.TimeMessage
  | Net.TargetMessage
  | SubscribeMessage
  | Net.QuickMessage
  | Net.TimeSyncMessage
  | Net.PingMessage
  | Net.PongMessage
  | Net.ByeMessage
  | Net.NamesMessage
  | Net.ResyncMessage
  | ViewMessage
  | GoalMessage
  | WantMessage
  | AwayMessage
  | RatesMessage;

/** The only ones a watcher may send once it is let in. */
export const WATCHER_MESSAGES: readonly ClientMessage['type'][] = ['view', 'want', 'names', 'rates', 'away', 'ping', 'pong', 'timeSync', 'bye'];

/** Everything a server sends on a client's socket. */
export type ServerMessage =
  | Net.PingMessage
  | Net.PongMessage
  | Net.ByeMessage
  | Net.ChallengeMessage
  | WelcomeMessage
  | Net.RefusedMessage
  | Net.TakenOverMessage
  | EnteredMessage
  | EnterQueuedMessage
  | Net.HandlesMessage
  | Net.ClockMessage
  | Net.IslandEnterMessage
  | IslandOpMessage
  | IslandKeyMessage
  | IslandDeltaMessage
  | Net.InputAckMessage
  | IslandSlowMessage
  | Net.EventMessage
  | Net.CommandResultMessage
  | Net.NearOriginMessage
  | NearMessage
  | RelevantFullMessage
  | RelevantDeltaMessage
  | Net.ConjunctionsMessage
  | Net.DurableMessage
  | Net.PadsMessage
  | Net.ShipsMessage
  | Net.AssemblyMessage
  | Net.RosterMessage
  | Net.PromptsMessage
  | Net.FeedMessage
  | Net.RulesMessage
  | Net.NoticeMessage
  | Net.TimeSyncReplyMessage
  | RateLimitedMessage
  | Net.NameInfoMessage
  | InputDroppedMessage
  | FramesMessage
  | PersonsMessage
  | PeopleMessage
  | PersonOpMessage
  | PersonKeyMessage
  | DocumentMessage
  | GoalsMessage
  | WorldThingsMessage
  | NearSetMessage
  | CrewsMessage;

/** Every message: on sockets, between roles, and the published documents. */
export type WireMessage = ClientMessage | ServerMessage | Net.RouteMessage | CensusDocument;
export type WireMessageType = WireMessage['type'];
