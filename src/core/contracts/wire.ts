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
import type { WireBlob } from './net';

/** 2, up: `auth` and what the device asks for. 24, up: the same again when the line or the device changed. */
export interface AuthRates {
  rates: SessionRates;
}
export interface RatesMessage extends AuthRates {
  type: 'rates';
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

/** 4, up. What concerns the directory and no tick; answered by `commandResult`. */
export interface ManageMessage {
  type: 'manage';
  cmdId: number;
  ask:
    | { kind: 'settlement'; settlement: SettlementId | null; op: SettlementAsk }
    | { kind: 'thing'; craft: CraftId; name?: string; access?: Access; owner?: OwnerId }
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
    | { kind: 'resume' | 'hold' | 'cancel'; id: GoalId };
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
/** 68..71, down: who is near on foot or in a seat, how they move, what changed their place, and one whole person. */
export interface PersonsMessage {
  type: 'persons';
  entries: { slot: number; id: PersonId; account: AccountId; name: string; look: Record<string, string>; suit: string | null }[];
}
export interface PeopleMessage {
  type: 'people';
  tick: number;
  presence: number;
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
    | { is: 'rest'; id: string; frame: number; p: Vec3; q: Quat }
    | { is: 'gone'; id: string }
  )[];
}
/** 76, down, reliable: at welcome and on every change. With its own crews a client can answer every question of `mayUse`. */
export interface CrewsMessage {
  type: 'crews';
  mine: Crew[];
  invited: { crew: CrewId; name: string; by: AccountId; untilUpMs: number }[];
}
