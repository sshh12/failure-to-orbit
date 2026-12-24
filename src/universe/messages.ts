/**
 * THE TYPED MESSAGES OF THE HOST (src/core/contracts/net.ts, protocol 4): one
 * function per message over the state of a `UniverseHost` and its directory, in the exact types of the wire
 * contract, and `HostMessages`, which listens to a host and hands each session what it must be sent, in order.
 *
 * WHAT A REPLICA OF AN ISLAND IS GIVEN (tier A). A client holds its pilot's island as a predicting replica
 * (island-core hand-off 1.4, 1.7). It is the server's island at every control tick when it is given:
 *
 *   islandEnter   the island in the island codec, ONCE when the session enters an island, and again only when
 *                 the island's identity changes for it (it is in another island after a merge, a split or a
 *                 fork; the island has a new epoch), when it asks (`HostMessages.resync`: a hash mismatch, a
 *                 resume), or for a call on the island THE WIRE HAS NO CARRIER FOR (`UNCARRIED`, the list a
 *                 request to the wire names: a directory input, a vessel entering, another pilot's abort). It
 *                 is NOT sent for another pilot's controls, for a vessel that leaves, or for a split that
 *                 leaves the session where it was;
 *   islandOp      every operation of the island's reports as it is (its stamp, its vessel id, its body, its
 *                 checksum), and a `remove` for every member the host takes out, numbered per island;
 *   inputAck      every input of the pilot with the tick it was applied at: the replica applies its own input
 *                 at that tick, after the operations of that stamp;
 *   islandDelta   A CONTROL FRAME: when another pilot's input changed the control state of its vessel
 *                 (levers, hold direction, velocity reference, SAS, RCS, fine control), a delta AT THE TICK THE
 *                 INPUT WAS APPLIED AT that names that one member with its `controls`. A replica gives that
 *                 helm the inputs that make the state (`inputsOfControlState`) when it stands at that tick;
 *   event         `stageFired` and `legsToggled` of a member carry another pilot's stage and legs commands:
 *                 their tick is the tick the command was applied at (`inputOfCommandEvent`).
 *
 * ORDER IS THE RULE: the island of an `islandEnter` holds everything that precedes it in the session's
 * stream (inputs acknowledged, operations, control frames, events); what follows it is applied on top.
 *
 * `islandKey` is the exact pose of every stepped member (for a viewer that does not predict, and as the check of
 * one that does); `islandDelta` is built against a key with the WIRE'S OWN quantiser, which the caller hands
 * in (`PoseQuantiser`: src/universe may not import src/net).
 *
 * THE PROVISIONAL FLAG (15.1, decision 53 d). An event carries `provisional: true` while the write-ahead batch
 * that holds its tick is not durable (`UniverseStorage.durableSeq` behind the directory's batch number); the
 * `durable` message says up to which tick the pilot's island is.
 *
 * Nothing here keeps simulation state: every function reads the host. No name of a body, a vehicle or a site,
 * and no number of the rules, is stated here.
 */
import type { BodyId, SiteId } from '@/core/contracts/defs';
import type {
  AssemblyCraftView,
  AssemblyMessage,
  AssemblyView,
  CensusDeltaDocument,
  CensusEntry,
  CensusPatch,
  CensusSnapshotDocument,
  CensusUnlisted,
  ClockMessage,
  CommandResultMessage,
  Conjunction,
  ConjunctionsMessage,
  DeltaPose,
  ExpiryView,
  DurableMessage,
  EventMessage,
  FeedEvent,
  FeedMessage,
  InputAckMessage,
  IslandDeltaMessage,
  IslandEnterMessage,
  IslandKeyMessage,
  IslandOpMessage,
  IslandSlowMessage,
  KeyVessel,
  NameInfoMessage,
  NearMessage,
  NearOriginMessage,
  NearVessel,
  NoticeMessage,
  OsculatingElements,
  PadsMessage,
  PresenceSummary,
  Prompt,
  PromptsMessage,
  RelevantDeltaMessage,
  RelevantFullMessage,
  RulesMessage,
  SeatResultMessage,
  ServerMessage,
  ShipRecord,
  ShipsMessage,
  SpawnQueuedMessage,
  TimeOffer,
  WireControlState,
  WorldlineMessage,
  WorldlineSegment,
} from '@/core/contracts/net';
import type { PrincipalId } from '@/core/contracts/ids';
import { CENSUS_CELL_DEG, CENSUS_FOR_EVER_TICKS } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS, type SimEvent } from '@/core/contracts/sim';
import type { InputAcceptance, JournalRow, ShipEnd, WorldlineRow } from '@/core/contracts/universe';
import type { Quat } from '@/core/math/quat';
import { quat } from '@/core/math/quat';
import { spanText } from '@/core/spans';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlsOfWire, encodeIslandInput, INPUT_REPLICATION, inputOfCommandEvent, inputsOfControlState, wireControlsOf, type AdvanceReport, type AppliedOp, type FarObject, type InputReceipt, type Island, type IslandInput, type IslandMember, type SeatWord } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { structureOf, type Vessel } from '@/sim/vessel';
import { anyEngineBurning } from '@/sim/modules/engine';
import { vesselReadouts } from '@/sim/vessel/facade';
import { lentBy, partyOf } from './access';
import { rejoinOffer } from './behind';
import { askedBy, clockState, upMsAtTick } from './clock';
import { localState, maxRateOf, screenWindowTicks } from './clockPlan';
import { headOfRow, vesselOfRows } from './core';
import { anchorCraft, expiryOf, sweep, sweepDue } from './expiry';
import { isCraft } from './kinds';
import type { HostedIsland, HostFate, HostListener, InputFate, UniverseHost } from './host';
import { standsUntil } from './pads';
import { TPS, type Effect, type TimeAnswer, type VesselRec } from './records';
import { screenVessel } from './screening';
import { limitTickFor, viewOf } from './solid';
import { localDirectory, type DirectoryPort } from './port';
import type { Universe } from './universe';

/** The pose of a member as a delta is quantised from it (the wire's `IslandPose`). */
export interface PoseState {
  pos: Vec3;
  vel: Vec3;
  att: Quat;
  rate: Vec3;
}

/** The wire's quantiser of a pose against a key (`quantizePose` of src/net): handed in by whoever may import src/net. */
export type PoseQuantiser = (key: KeyVessel, dtTicks: number, cur: PoseState, out: DeltaPose) => void;

/**
 * A key with the vessel id of each of its entries (`vesselIds[i]` is the vessel of `message.vessels[i]`). A SLOT
 * is the vessel's index in the island's member order at the key's tick (`IslandEnterMessage.members` at that
 * tick): keys and deltas name a vessel by it.
 */
export interface KeyFrame {
  message: IslandKeyMessage;
  vesselIds: string[];
  /**
   * Members the key would state and does not, because their OUTCOME WAS DUE at the key's tick (`statesPose`): in
   * no delta against this key either; the next key states them. Absent when there is none.
   */
  omitted?: string[];
}

/**
 * The key of a SESSION's island with the session's own vessel BY ID and its slot in that key (null when the
 * pilot's vessel is not among the stepped members, or the pilot has none). The wire's gateway session must be
 * told the slot before it is given the key (`ServerSession.setOwnSlot(ownSlot)`: the members near it keep the
 * delta floor, the far ones give way first); it is whoever pushes the key that tells it.
 */
export interface SessionKey extends KeyFrame {
  ownVesselId: string | null;
  ownSlot: number | null;
}

const f32 = Math.fround;

// ("For ever" as a census entry states it is the contract's `CENSUS_FOR_EVER_TICKS`: the largest distance from its
// head a tick of an entry travels. It is exported here too for those who read it off this module.)
export { CENSUS_FOR_EVER_TICKS };

/** The number of an island in every frame of it (u32, unique in the lobby while the island lives): the directory's own count of its islands. */
export function islandNumber(islandId: string): number {
  const n = /^i(\d+)$/.exec(islandId);
  if (n) return Number(n[1]) >>> 0;
  // An island that was not numbered by this directory: FNV-1a of its id.
  let h = 0x811c9dc5;
  for (let i = 0; i < islandId.length; i++) h = Math.imul(h ^ islandId.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

// ------------------------------------------------------------------------------------------- the island

/** `islandEnter`: the complete island at its tick, in the island codec (raw; a gateway may deflate the blob). */
export function islandEnterOf(host: UniverseHost, islandId: string): IslandEnterMessage | null {
  const h = host.islands.get(islandId);
  const rec = host.u.islands.get(islandId);
  if (!h || !rec) return null;
  const bytes = h.island.encode();
  return { type: 'islandEnter', island: islandNumber(islandId), islandId, clockId: rec.clockId, epoch: rec.epoch, tick: h.island.tick, members: h.island.members.map((m) => m.vessel.id), state: { encoding: 'raw', rawLength: bytes.length, bytes } };
}

/** `islandOp`: one operation of an island's report, as it is. `seq` is the island's count of its operations. */
export function islandOpOf(host: UniverseHost, islandId: string, op: AppliedOp, seq: number): IslandOpMessage {
  return { type: 'islandOp', island: islandNumber(islandId), epoch: host.u.islands.get(islandId)?.epoch ?? 0, tick: op.tick, seq, vesselId: op.vesselId, body: op.body, checksum: op.checksum };
}

const axis = (x: number): number => Math.max(-127, Math.min(127, Math.round(x * 127)));

/**
 * THE CONTROL STATE OF A HELM ON THE WIRE AND BACK is src/sim/island/wire.ts: the
 * rule a server and a client must make alike, where src/client may import it. The four names are re-exported
 * here, where they were.
 */
export { controlsOfWire, inputOfCommandEvent, inputsOfControlState, wireControlsOf };

const poseOf = (m: IslandMember): PoseState => ({ pos: m.vessel.r, vel: m.vessel.v, att: m.vessel.q, rate: m.vessel.w });

/**
 * THE MEMBERS A KEY STATES: every STEPPED member, AND EVERY MEMBER WITH A PILOT AT
 * ITS HELM, WHATEVER ITS MODE. A member on rails, at rest or Armed is a function of the tick on both sides only
 * while both sides hold it in the same mode, and a PREDICTING replica can hold its pilot's craft in another: it
 * integrates under a lever the server never took, the server holds the craft at rest on its pad, and no key and
 * no delta stated it. With the helm's craft in every key, nothing a predicting client draws of the craft it
 * flies is unchecked for longer than a key (its exact pose and its control state, once a second while it rests).
 * A member without a pilot at its helm that is not stepped is stated by nothing, as before.
 */
function statedInKey(m: IslandMember): boolean {
  return m.mode === 'integrated' || m.pilot !== null;
}

/**
 * NO POSE IS SENT OF A MEMBER WHOSE OUTCOME IS DUE (`Island.outcomePending`; the lead's order of 2026-12-03 after
 * contact-docking's pair pass, c6404a10; landed on that package's 40bc1d25, where the read means what it says).
 * Contact is the server's alone: a replica solves none, steps the member as if nothing touched it, and is sent
 * the member WHOLE by the `outcome` operation of the control tick. From the step in which the island finds that
 * an outcome is due until the step that puts the operation into its report, the pose a key or a delta would
 * state of the member is a pose the replica is metres a second from: taken as a correction it is beyond the
 * island's bounds, refused, and the client asks for the island again. A key leaves the member out
 * (`KeyFrame.omitted`), a delta carries no pose of it (its control state as ever). ALSO AT THE TICK WHOSE OWN
 * OPERATION SENT THE MEMBER WHOLE (`sentWhole`: an `outcome` or a `replace` stamped with the island's tick): the
 * operation is the statement, and a frame does not wait where a whole member may (the session layer's budget).
 * NOT of a member that rests: one held on its body, asleep, or lying against another within the tolerances is
 * not due (the island's read is false for it), no operation states it, and its pose is the only thing that does.
 * AN OPTION OF THE ASSEMBLER, ON BY DEFAULT (`MessagesOptions.withholdDuePoses`, which says with what it belongs).
 */
function statesPose(island: Island, m: IslandMember, sentWhole: ((vesselId: string) => boolean) | null, withhold: boolean): boolean {
  // (`withhold`: `MessagesOptions.withholdDuePoses`, on by default; the exported functions state every pose unless asked.)
  if (!withhold) return true;
  if (sentWhole !== null && sentWhole(m.vessel.id)) return false;
  return !island.outcomePending(m.vessel.id);
}

/**
 * `islandKey`: the exact state at the island's tick of every member a key states (`statedInKey`: the stepped
 * ones, and the craft with a pilot at its helm also on rails or at rest, where its pose is the island's own of
 * that tick). Position and velocity are the member's own in the island's frame (offsets from the reference
 * orbit where the island has one), float64; attitude and rates as float32 values; `acc` the proper acceleration
 * of a thrusting member in island axes.
 */
export function islandKeyOf(host: UniverseHost, islandId: string, controlsOf: ((m: IslandMember) => WireControlState) | null = null, sentWhole: ((vesselId: string) => boolean) | null = null, withhold = false): KeyFrame | null {
  const h = host.islands.get(islandId);
  if (!h) return null;
  const vessels: KeyVessel[] = [];
  const vesselIds: string[] = [];
  const omitted: string[] = [];
  for (const m of h.island.members) {
    if (!statedInKey(m)) continue;
    const v = m.vessel;
    // (Its outcome is due: the operation states it whole, `statesPose`.)
    if (!statesPose(h.island, m, sentWhole, withhold)) {
      omitted.push(v.id);
      continue;
    }
    const a = v.thrust > 0 ? quat.rotate(v.q, v.properAccel) : null;
    vessels.push({
      slot: m.slot,
      pos: { ...v.r },
      vel: { ...v.v },
      att: { x: f32(v.q.x), y: f32(v.q.y), z: f32(v.q.z), w: f32(v.q.w) },
      rate: { x: f32(v.w.x), y: f32(v.w.y), z: f32(v.w.z) },
      acc: a ? { x: f32(a.x), y: f32(a.y), z: f32(a.z) } : null,
      controls: controlsOf ? controlsOf(m) : wireControlsOf(h.island, m),
    });
    vesselIds.push(v.id);
  }
  const message: IslandKeyMessage = { type: 'islandKey', island: islandNumber(islandId), tick: h.island.tick, vessels };
  return omitted.length > 0 ? { message, vesselIds, omitted } : { message, vesselIds };
}

/**
 * `islandDelta`: the STEPPED members at the island's tick against `key`, quantised by the wire's own
 * quantiser. Null when the members a key states are no longer those of the key (a key must be sent: a delta
 * names a vessel by its slot in the last key) or the island is gone. A member the key states that is not
 * stepped (the helm's craft on rails or at rest: `statedInKey`) is in no delta: between two keys it is the
 * function of the tick it always was, and the next key states it again.
 */
export function islandDeltaOf(host: UniverseHost, islandId: string, key: KeyFrame, quantise: PoseQuantiser, controlsOf: ((m: IslandMember) => WireControlState) | null = null, sentWhole: ((vesselId: string) => boolean) | null = null, withhold = false): IslandDeltaMessage | null {
  const h = host.islands.get(islandId);
  if (!h || h.island.tick < key.message.tick) return null;
  // (A member the key left out for its due outcome is in no delta against it, due still or not: `KeyFrame.omitted`.)
  const stated = key.omitted ? h.island.members.filter((m) => statedInKey(m) && !key.omitted!.includes(m.vessel.id)) : h.island.members.filter(statedInKey);
  // (The same members at the same slots: a member that came or went, stepped or not, moves the slots; one that
  // began to be stepped, or took a pilot, is not in the key.)
  if (stated.length !== key.vesselIds.length || stated.some((m, i) => m.vessel.id !== key.vesselIds[i] || m.slot !== key.message.vessels[i]!.slot)) return null;
  const dt = h.island.tick - key.message.tick;
  return {
    type: 'islandDelta',
    island: key.message.island,
    tick: h.island.tick,
    keyTick: key.message.tick,
    vessels: stated.flatMap((m, i): IslandDeltaMessage['vessels'] => {
      if (m.mode !== 'integrated') return [];
      const slot = m.slot;
      const now = controlsOf ? controlsOf(m) : wireControlsOf(h.island, m);
      const was = key.message.vessels[i]!.controls;
      const same = (Object.keys(now) as (keyof WireControlState)[]).every((k) => (k === 'sasHold' ? JSON.stringify(now.sasHold) === JSON.stringify(was.sasHold) : now[k] === was[k]));
      // (Its outcome is due: no pose, `statesPose`; its control state when it changed, as a control frame carries it.)
      if (!statesPose(h.island, m, sentWhole, withhold)) return same ? [] : [{ slot, pose: null, controls: now, partFast: null, contact: null }];
      const pose = {} as DeltaPose;
      quantise(key.message.vessels[i]!, dt, poseOf(m), pose);
      return [{ slot, pose, controls: same ? null : now, partFast: null, contact: null }];
    }),
  };
}

/** One acknowledged input of a pilot: its sequence number, the tick it was stamped for and the tick it was applied at. */
export interface AppliedInput {
  seq: number;
  stampTick: number;
  appliedTick: number;
  /** The island stood at the stamp or past it when the input came: it was applied within the call, not queued for its stamp (`InputFate` 'atOnce'). */
  atOnce?: boolean;
}

/** An input that was answered "queued for its stamp" and is never applied: its vessel left the island at `tick`, before the island applied it (`UniverseHost.dropQueued`). */
export interface DroppedInput {
  /** The host's number of the input (`UniverseHost.input`'s `seq`). */
  seq: number;
  stampTick: number;
  /** The tick its vessel left the island at. */
  tick: number;
}

/**
 * `inputAck`: the pilot's inputs as applied: inclusive ranges of those that WAITED FOR THEIR STAMP and were
 * applied there, one entry for each that was applied at once when it came, with the tick it was applied at. THAT
 * TICK MAY BE ITS STAMP: an input that finds its island at its stamp is
 * not queued, the island makes no step for it, and a replica that queued it does not hold the server's island
 * until it is told. No member of the wire: `late` says "applied at once at this tick", which is what a client
 * does with a late input.
 */
export function inputAckOf(inputs: readonly AppliedInput[], marginMs: number | null): InputAckMessage {
  const stamped: { from: number; to: number }[] = [];
  const late: { seq: number; appliedTick: number }[] = [];
  for (const a of [...inputs].sort((x, y) => x.seq - y.seq)) {
    if (a.appliedTick !== a.stampTick || a.atOnce === true) late.push({ seq: a.seq, appliedTick: a.appliedTick });
    else if (stamped.length > 0 && stamped[stamped.length - 1]!.to === a.seq - 1) stamped[stamped.length - 1]!.to = a.seq;
    else stamped.push({ from: a.seq, to: a.seq });
  }
  return { type: 'inputAck', marginMs: marginMs === null ? null : Math.round(marginMs * 10) / 10, stamped, late };
}

// ------------------------------------------------------------------------------ another pilot's inputs

/**
 * The control state an input of a pilot leaves on its vessel, AT THE TICK THE INPUT IS APPLIED AT: said when the
 * input is journaled, which for an input stamped ahead is before the island stands there (`HostMessages.foretell`).
 */
export interface ControlChange {
  tick: number;
  vesselId: string;
  /** The member's slot (when the input was journaled; a slot that has moved by the tick is a resync: `HostMessages.seen`). */
  slot: number;
  author: string;
  controls: WireControlState;
}

/** What a gateway holds for a session when it asks for its messages: the key it last pushed and the wire's quantiser. */
export interface SessionFrames {
  key: KeyFrame;
  quantise: PoseQuantiser;
}

/**
 * A CONTROL FRAME: an `islandDelta` STAMPED WITH THE TICK AN INPUT OF ANOTHER PILOT IS APPLIED AT, naming that one
 * member with the `controls` group alone: the control state the input leaves. It is made when the input is
 * journaled ("with inputs"), so its tick may lie AHEAD of the
 * island by the input's margin: a receiver holds it until its replica stands at that tick and applies it there
 * (`inputsOfControlState`), after the operations of that stamp. It carries no pose (an input moves nothing, and
 * the pose of a tick that has not been stepped does not exist): the gateway's own deltas carry the poses.
 * Null when the change is older than the session's key (the key states it).
 */
export function controlFrameOf(island: number, c: ControlChange, frames: SessionFrames | null): IslandDeltaMessage | null {
  const key = frames ? frames.key.message : null;
  if (key && (key.island !== island || c.tick < key.tick)) return null;
  return { type: 'islandDelta', island, tick: c.tick, keyTick: key ? key.tick : c.tick, vessels: [{ slot: c.slot, pose: null, controls: c.controls, partFast: null, contact: null }] };
}

/**
 * THE CONTROL STATE AN INPUT LEAVES, from the state before it: what `Island.applyInput` does to what
 * `wireControlsOf` reads, and nothing else. What the island refuses changes nothing: an input of an account that
 * is not at the vessel's helm; a lever or a switch of a vessel without command authority; SAS switched on where
 * there is none. Levers are taken to the wire's grid as `wireControlsOf` takes the seat's.
 */
export function controlsAfter(island: Island, m: IslandMember, state: WireControlState, input: IslandInput): WireControlState {
  const word = island.wordOf(input);
  if (word === null) return state;
  const seat = island.seatOf(input.accountId);
  if (!seat || seat.vesselId !== m.vessel.id || m.pilot !== input.accountId) return state;
  if (word.kind === 'reference') return { ...state, velocityReference: word.reference };
  if (!m.controllable) return state;
  if (word.kind === 'controls') {
    const c = word.controls;
    const hold = word.sasHold;
    return {
      ...state,
      throttle: Math.max(0, Math.min(255, Math.round(c.throttle * 255))),
      pitch: axis(c.pitch),
      yaw: axis(c.yaw),
      roll: axis(c.roll),
      tx: axis(c.translate.x),
      ty: axis(c.translate.y),
      tz: axis(c.translate.z),
      sasHold: hold ? { x: f32(hold.x), y: f32(hold.y), z: f32(hold.z) } : null,
    };
  }
  switch (word.command.kind) {
    case 'sas':
      return word.command.on && !structureOf(m.vessel).sasAvailable ? state : { ...state, sasEnabled: word.command.on };
    case 'sasMode':
      return { ...state, sasMode: word.command.mode };
    case 'rcs':
      return { ...state, rcsEnabled: word.command.on };
    case 'fineControl':
      return { ...state, fineControl: word.command.on };
    default:
      return state;
  }
}

// --------------------------------------------------------------------------------------------- the clock

/** The actions the time model offers a pilot now (5.4): the rejoin of U18, what its target's relation offers, a fixed meeting. */
export function offersOf(u: Universe, accountId: string): TimeOffer[] {
  const pilot = u.pilots.get(accountId);
  const clock = pilot?.clockId ? u.clocks.get(pilot.clockId) : null;
  if (!pilot || !clock) return [];
  const out: TimeOffer[] = [];
  const rejoin = rejoinOffer(u, accountId);
  if (rejoin) out.push(rejoin);
  const target = pilot.target !== null ? u.vessel(pilot.target) : null;
  if (target && target.id !== pilot.vesselId) out.push(...viewOf(u, target, clock, accountId, u.tickOf(clock)).offers);
  const meet = u.meets.get(accountId);
  if (meet) out.push({ kind: 'meet', accountId: meet.with, atTick: meet.tick, label: 'MEET' });
  return out;
}

/** `clock`: the pilot's own clock (`own`) or the live clock (`live`), with what the time strip needs beside it. */
export function clockMessageOf(u: Universe, accountId: string, role: 'own' | 'live'): ClockMessage | null {
  const pilot = u.pilots.get(accountId);
  const clock = role === 'live' ? u.live : pilot?.clockId ? u.clocks.get(pilot.clockId) ?? null : null;
  if (!clock) return null;
  // (A read: where the pilot's craft and its target are NOW is asked of their coasts without the answer being kept, `UniverseCore.reading`.)
  return u.reading(() => ({
    type: 'clock',
    role,
    clock: clockState(clock, (id) => u.callsignOf(id), (id) => u.isIdle(id)),
    maxRate: role === 'own' ? maxRateOf(u, accountId) : 1,
    offers: role === 'own' ? offersOf(u, accountId) : [],
  }));
}

// -------------------------------------------------------------------------------------------- the census

/** The wall time a row is removed at as a document carries it: a whole, finite number of milliseconds, or null (kept). */
export function expiryWallMs(e: ExpiryView): number | null {
  return e.atWallMs !== null && Number.isFinite(e.atWallMs) && e.atWallMs < Number.MAX_SAFE_INTEGER ? Math.round(e.atWallMs) : null;
}

/** The expiry of a row as My Ships shows it: the directory's view with a date a document can carry. */
export function expiryViewOf(u: Universe, rec: VesselRec): ExpiryView {
  const e = expiryOf(u, rec);
  return { ...e, atWallMs: expiryWallMs(e) };
}

/**
 * THE CENSUS ENTRY OF A ROW (13.3, 14): the one place it is assembled, for the relevant set on a socket, the
 * public documents and the stores of an in-process session alike. Its craft and owners, its forecast as conic
 * patches with their validity (what the directory has computed: at least its first patch; a landed vessel has
 * none; the first patch starts at the head and the last ends at `chainEndTick`), where it rests when it is
 * landed, the head, the horizon, the end of the computed chain, its clock, its reservation, the tick a visitor
 * may take it to, when it expires. Whether it is solid for a viewer is the viewer's to decide from this (U2).
 * `viewer`: the account whose own and party craft have no limit (`limitTick`); null for a document that is
 * the same for everybody. `name`: the vessel's own name where the caller holds the vessel (a row's craft carry
 * their launch names).
 */
export function censusEntryOf(u: Universe, rec: VesselRec, viewer: string | null = null, name: string | null = null): CensusEntry {
  const head = u.headOf(rec);
  // (The chain is asked for past its head only: what a viewer, a screening or a horizon search has had computed
  // further is published as it is, U14.)
  // (A read, `UniverseCore.reading`: of a row an island flies the entry states what a decision or an earlier read of this pass had computed, and keeps nothing.)
  const chain = rec.landed ? null : u.reading(() => u.chainOf(rec, rec.headTick + 1));
  // A chain that never ends (a clear orbit; a vessel at rest has none) ends "for ever" after its head.
  const forEver = head + CENSUS_FOR_EVER_TICKS;
  const chainEndTick = chain ? Math.min(chain.endTick, forEver) : forEver;
  const patches: CensusPatch[] = [];
  if (chain) for (const p of chain.patches) patches.push({ bodyId: p.bodyId, conic: p.orbit.conic, fromTick: p.fromTick, toTick: Math.min(p.toTick, chainEndTick), forecast: true });
  const limit = limitTickFor(u, rec, viewer);
  return {
    vesselId: rec.id,
    craftIds: rec.crafts.map((c) => c.craftId),
    kind: rec.kind,
    name: name ?? rec.crafts[0]?.name ?? rec.id,
    vehicleId: rec.crafts[0]?.vehicleId ?? '',
    ownerIds: rec.crafts.map((c) => c.ownerId),
    ownerCallsigns: rec.crafts.map((c) => (c.ownerId === null ? null : u.callsignOf(c.ownerId))),
    bodyId: rec.bodyId,
    patches,
    landed: rec.landed ? { bodyId: rec.bodyId, latitude: rec.x, longitude: rec.y, altitude: rec.z } : null,
    headTick: head,
    horizonTick: chain && chain.horizonTick !== null && Number.isFinite(chain.horizonTick) ? chain.horizonTick : null,
    chainEndTick,
    clockId: rec.status === 'passive' ? null : rec.clockId,
    reservedBy: rec.reservation ? rec.reservation.clockId : null,
    limitTick: limit !== null && Number.isFinite(limit) ? limit : null,
    // (On the wire the radius travels on a 1 cm grid, rounded up: stated so here, so that both sides hold one number.)
    radius: Math.ceil(rec.radius * 100) / 100,
    expiresWallMs: expiryWallMs(expiryOf(u, rec)),
    thrusting: rec.integrated,
    revision: rec.revision,
  };
}

/** A census entry as a public document carries it: no name and no callsign (names are static metadata, fetched once). */
export function documentEntryOf(entry: CensusEntry): CensusEntry {
  return { ...entry, name: '', ownerCallsigns: entry.ownerCallsigns.map(() => null) };
}

/** `nameInfo`: the names of vessels and the callsigns of accounts a client asked for; ids the universe does not know are left out. */
export function nameInfoOf(u: Universe, vesselIds: readonly string[], accountIds: readonly string[]): NameInfoMessage {
  const vessels: { id: string; name: string }[] = [];
  for (const id of vesselIds) {
    const rec = u.vessels.get(id);
    if (rec && rec.status !== 'tombstone') vessels.push({ id, name: rec.crafts[0]?.name ?? id });
  }
  const accounts: { id: string; callsign: string }[] = [];
  for (const id of accountIds) {
    const a = u.accounts.get(id);
    if (a) accounts.push({ id, callsign: a.callsign });
  }
  return { type: 'nameInfo', vessels, accounts };
}

/** How many coasting objects, and how many objects at rest, a sphere's census names beside craft on a clock and stations; the others are counted (`CensusUnlisted`). */
export interface CensusBounds {
  coasting: number;
  atRest: number;
}

/** (An entry is some 60 to 80 bytes on the wire: a document of both classes at their bounds is about 150 kB.) */
const CENSUS_BOUNDS: CensusBounds = { coasting: 1000, atRest: 1000 };

/** Changes kept of a sphere nobody asks for; past it the next build looks at the whole sphere. */
const SPHERE_CHANGES_KEPT = 4096;

/** Who is named first where not all are: a craft somebody owns, a craft nobody owns, wreckage. */
const CENSUS_RANKS = 3;
const censusRankOf = (u: Universe, rec: VesselRec): number => {
  let rank = CENSUS_RANKS - 1;
  for (const c of rec.crafts) if (isCraft(u, c)) rank = Math.min(rank, c.ownerId !== null ? 0 : 1);
  return rank;
};

/** The objects of a sphere of one class and rank. Who has a name keeps it for as long as there is room for it. */
interface BookGroup {
  named: Set<string>;
  counted: Set<string>;
}

/** What the book holds of a row: where it is entered. */
interface BookRow {
  soi: BodyId;
  /** Always named (on a clock, or a station), or one of a class of which a bounded number is named. */
  as: 'always' | 'coasting' | 'atRest';
  rank: number;
  cell: number;
}

interface BookSphere {
  seq: number;
  always: Set<string>;
  /** By rank. */
  coasting: BookGroup[];
  atRest: BookGroup[];
  /** The objects at rest that are counted, by cell. */
  cells: Map<number, number>;
  /** What the last build named, with the revision it was named at, and what it counted. */
  listed: Map<string, number>;
  counts: string;
  /** Rows to look at in the next build; null: all of them. */
  changed: Set<string> | null;
  log: { seq: number; changed: string[]; removed: string[] }[];
}

/**
 * The public census of the spheres of influence (tier C2): a snapshot and sequence-numbered deltas, the same
 * for every viewer. BOUNDED IN SIZE AND IN COST: a document names every craft on a clock and every station, and of
 * the rest as many as `bounds` allows, by rank (`CensusUnlisted` counts the others). The first build of a book reads
 * every row; from there a build looks at the rows that changed since. A delta is answered from the changes of the last
 * `keep` builds, else the client fetches the snapshot. A universe has one book: it takes the changed rows as it reads them.
 */
export class CensusBook {
  private readonly rows = new Map<string, BookRow>();
  private readonly spheres = new Map<BodyId, BookSphere>();
  /** Every row was read once. */
  private begun = false;

  constructor(
    private readonly u: Universe,
    /** When a client polls again, s (the publisher's setting, 13.1), and how many builds of changes are kept for deltas. */
    private readonly pollAfterS: number,
    private readonly keep: number,
    private readonly bounds: CensusBounds = CENSUS_BOUNDS,
  ) {}

  private sphere(soi: BodyId): BookSphere {
    let s = this.spheres.get(soi);
    const groups = (): BookGroup[] => Array.from({ length: CENSUS_RANKS }, () => ({ named: new Set<string>(), counted: new Set<string>() }));
    if (!s) this.spheres.set(soi, (s = { seq: 0, always: new Set(), coasting: groups(), atRest: groups(), cells: new Map(), listed: new Map(), counts: '', changed: null, log: [] }));
    return s;
  }

  /** The row `id` is entered where it is now. */
  private enter(id: string): void {
    const was = this.rows.get(id);
    const rec = this.u.vessels.get(id);
    const row: BookRow | null = rec && rec.status !== 'tombstone' ? { soi: rec.bodyId, as: rec.status !== 'passive' || rec.crafts.some((c) => c.station) ? 'always' : rec.landed ? 'atRest' : 'coasting', rank: censusRankOf(this.u, rec), cell: rec.landed ? censusCellOf(rec.x, rec.y) : 0 } : null;
    if (was) this.sphere(was.soi).changed?.add(id);
    // (What stays in its place keeps its name.)
    if (was && row && was.soi === row.soi && was.as === row.as && was.rank === row.rank && was.cell === row.cell) return;
    if (was) {
      const s = this.sphere(was.soi);
      if (was.as === 'always') s.always.delete(id);
      else {
        const g = s[was.as][was.rank]!;
        g.named.delete(id);
        if (g.counted.delete(id)) this.count(s, was, -1);
      }
      this.rows.delete(id);
    }
    if (!row) return;
    const s = this.sphere(row.soi);
    if (row.as === 'always') s.always.add(id);
    else {
      s[row.as][row.rank]!.counted.add(id);
      this.count(s, row, 1);
    }
    s.changed?.add(id);
    this.rows.set(id, row);
  }

  private count(s: BookSphere, row: BookRow, by: number): void {
    if (row.as !== 'atRest') return;
    const n = (s.cells.get(row.cell) ?? 0) + by;
    if (n > 0) s.cells.set(row.cell, n);
    else s.cells.delete(row.cell);
  }

  /** Names go to the first ranks of a class, as many as there is room for. */
  private assign(s: BookSphere, as: 'coasting' | 'atRest'): void {
    let room = this.bounds[as];
    for (const g of s[as]) {
      const most = Math.min(room, g.named.size + g.counted.size);
      room -= most;
      for (const id of g.named.size > most ? [...g.named].slice(most) : []) {
        g.named.delete(id);
        g.counted.add(id);
        this.count(s, this.rows.get(id)!, 1);
        s.changed?.add(id);
      }
      for (const id of g.counted) {
        if (g.named.size >= most) break;
        g.counted.delete(id);
        g.named.add(id);
        this.count(s, this.rows.get(id)!, -1);
        s.changed?.add(id);
      }
    }
  }

  /** The rows that changed since the last look are entered where they are. */
  private refresh(): void {
    const changed = this.u.rowsChanged.take();
    if (changed && this.begun) for (const id of changed) this.enter(id);
    else for (const id of new Set([...this.rows.keys(), ...this.u.vessels.keys()])) this.enter(id);
    this.begun = true;
    for (const s of this.spheres.values()) if (s.changed && s.changed.size > SPHERE_CHANGES_KEPT) s.changed = null;
  }

  /** Look at the sphere again: a new sequence number when anything changed since the last look. */
  build(soi: BodyId): number {
    // 6.2: the sweep "runs first, before the answer, when the next request arrives" (review 1, finding 19): with
    // every pilot in the menu and no island nothing else runs it, and a document showed objects past their date.
    if (sweepDue(this.u)) sweep(this.u);
    this.refresh();
    const s = this.sphere(soi);
    this.assign(s, 'coasting');
    this.assign(s, 'atRest');
    const names = (id: string): boolean => {
      const row = this.rows.get(id);
      return row !== undefined && row.soi === soi && (row.as === 'always' || s[row.as][row.rank]!.named.has(id));
    };
    const look = s.changed ?? new Set([...s.listed.keys(), ...s.always, ...[...s.coasting, ...s.atRest].flatMap((g) => [...g.named])]);
    s.changed = new Set();
    const changed: string[] = [];
    const removed: string[] = [];
    for (const id of look) {
      const revision = names(id) ? this.u.vessels.get(id)!.revision : null;
      if (revision !== null) {
        if (s.listed.get(id) === revision) continue;
        s.listed.set(id, revision);
        changed.push(id);
      } else if (s.listed.delete(id)) removed.push(id);
    }
    const counts = JSON.stringify(this.unlisted(s));
    if (changed.length > 0 || removed.length > 0 || counts !== s.counts || s.seq === 0) {
      s.counts = counts;
      s.seq++;
      s.log.push({ seq: s.seq, changed, removed });
      if (s.log.length > this.keep) s.log.splice(0, s.log.length - this.keep);
    }
    return s.seq;
  }

  private unlisted(s: BookSphere): CensusUnlisted | null {
    const coasting = s.coasting.reduce((n, g) => n + g.counted.size, 0);
    if (coasting === 0 && s.cells.size === 0) return null;
    return { coasting, atRest: [...s.cells].map(([cell, count]) => ({ cell, count })).sort((a, b) => a.cell - b.cell) };
  }

  snapshot(soi: BodyId): CensusSnapshotDocument {
    const seq = this.build(soi);
    const s = this.sphere(soi);
    return { type: 'censusSnapshot', soi, seq, wallMs: Math.round(this.u.wall), tick: this.u.liveTick(), pollAfterS: this.pollAfterS, entries: this.entriesOf(s.listed.keys()), unlisted: this.unlisted(s) };
  }

  private entriesOf(ids: Iterable<string>): CensusEntry[] {
    return [...ids].sort().map((id) => documentEntryOf(censusEntryOf(this.u, this.u.vessels.get(id)!)));
  }

  /** The changes from `baseSeq` to now; null when that base is no longer kept (or was never built), and when they are more than the sphere itself: the snapshot is the answer. */
  delta(soi: BodyId, baseSeq: number): CensusDeltaDocument | null {
    const seq = this.build(soi);
    const s = this.sphere(soi);
    if (baseSeq > seq || baseSeq < 1) return null;
    const first = s.log[0];
    if (baseSeq < seq && (!first || first.seq > baseSeq + 1)) return null;
    const changed = new Set<string>();
    const removed = new Set<string>();
    for (const entry of s.log) {
      if (entry.seq <= baseSeq) continue;
      for (const id of entry.changed) {
        changed.add(id);
        removed.delete(id);
      }
      for (const id of entry.removed) {
        removed.add(id);
        changed.delete(id);
      }
    }
    if (removed.size > this.bounds.coasting + this.bounds.atRest) return null;
    return { type: 'censusDelta', soi, seq, baseSeq, wallMs: Math.round(this.u.wall), tick: this.u.liveTick(), pollAfterS: this.pollAfterS, changed: this.entriesOf(changed), removed: [...removed].sort(), unlisted: this.unlisted(s) };
  }
}

/** The cell of `CensusUnlisted.atRest` a place lies in (radians). */
function censusCellOf(latitude: number, longitude: number): number {
  const row = Math.min(180 / CENSUS_CELL_DEG - 1, Math.max(0, Math.floor(((latitude / Math.PI) * 180 + 90) / CENSUS_CELL_DEG)));
  const columns = 360 / CENSUS_CELL_DEG;
  const east = (((longitude / Math.PI) * 180 + 180) % 360 + 360) % 360;
  return row * columns + Math.min(columns - 1, Math.floor(east / CENSUS_CELL_DEG));
}

/**
 * How far past a flying ship's head its state still says where it is, ticks (one second). An island is stepped up to its
 * clock, so its ships' heads stand a few ticks short of the clock's tick most of the time.
 */
const HEAD_REACH = TPS;

/** Where a row is about `bodyId` at `tick` on its committed coast (no chain is kept for a clear orbit); null when it is not there. */
function coastAt(u: Universe, rec: VesselRec, bodyId: string, tick: number): { r: Vec3; v: Vec3 } | null {
  if (rec.landed) {
    if (rec.bodyId !== bodyId) return null;
    const s = u.stateAt(rec, Math.max(tick, rec.headTick));
    if (!s) return null;
    const about = u.system.stateRoot(bodyId, Math.max(tick, rec.headTick) / TPS);
    return { r: v3.sub(s.r, about.r), v: v3.sub(s.v, about.v) };
  }
  if (rec.status === 'passive' && u.shells.get(rec.bodyId)?.has(rec.id)) {
    if (rec.bodyId !== bodyId) return null;
    const at = propagate(makeOrbit(bodyId, u.system.body(bodyId).mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), Math.max(tick, rec.headTick) / TPS);
    return { r: at.r, v: at.v };
  }
  // (Close to its head a straight line is good to metres. A forecast chain is not asked there: that of a ship in thrust or
  // in air is no path it flies, and may end at the head itself, which made the ship nowhere and hid everybody from its pilot.)
  const ahead = Math.max(0, tick - rec.headTick);
  if (ahead <= HEAD_REACH) {
    const dt = ahead / TPS;
    return rec.bodyId === bodyId ? { r: { x: rec.x + rec.vx * dt, y: rec.y + rec.vy * dt, z: rec.z + rec.vz * dt }, v: { x: rec.vx, y: rec.vy, z: rec.vz } } : null;
  }
  const s = u.reading(() => localState(u, rec, Math.max(tick, u.headOf(rec))));
  return s && s.bodyId === bodyId ? { r: s.r, v: s.v } : null;
}

/** How far inside a distance the index of what rests must place a row for it to be there by any measure, m. */
const INDEX_MARGIN = 10;

/**
 * The ids of a pilot's RELEVANT SET (tier C1): its own ships, its target, the vessels of its party, stations,
 * every ship another pilot flies about its body, and every vessel there within `distance` of its own (the
 * session's subscription; the directory states no default). Sorted.
 */
export function relevantIdsOf(u: Universe, accountId: string, distance: number): string[] {
  const out = new Set<string>();
  for (const id of u.owned.get(accountId) ?? []) out.add(id);
  const pilot = u.pilots.get(accountId);
  if (pilot?.target) {
    const t = u.vessel(pilot.target);
    if (t) out.add(t.id);
  }
  const party = partyOf(u, accountId);
  for (const p of u.pilots.values()) if (p.vesselId !== null && party.has(p.accountId)) out.add(p.vesselId);
  const own = pilot?.vesselId ? u.vessel(pilot.vesselId) : null;
  if (own) for (const p of u.pilots.values()) if (p.vesselId !== null && u.vessel(p.vesselId)?.bodyId === own.bodyId) out.add(u.vessel(p.vesselId)!.id);
  const clock = pilot?.clockId ? u.clocks.get(pilot.clockId) : null;
  const tick = clock ? u.tickOf(clock) : null;
  const me = own && tick !== null ? coastAt(u, own, own.bodyId, tick) : null;
  const look = (id: string): void => {
    const rec = u.vessels.get(id);
    if (!rec || rec.status === 'tombstone' || out.has(rec.id)) return;
    if (rec.crafts.some((c) => c.station)) {
      out.add(rec.id);
      return;
    }
    if (!me || !own || tick === null || rec.bodyId !== own.bodyId) return;
    const s = coastAt(u, rec, own.bodyId, tick);
    if (s && v3.dist(s.r, me.r) <= distance) out.add(rec.id);
  };
  // (What moves is looked at one by one; of what rests, what stands near and the stations.)
  for (const c of u.clocks.values()) for (const id of c.vessels) look(id);
  for (const shell of u.shells.values()) for (const id of shell) look(id);
  for (const id of u.wanderers) look(id);
  for (const id of u.resting.stations) look(id);
  if (me && own && tick !== null) {
    // (What the index places well inside the distance is; the rest of its answer is measured.)
    const inside = new Set(distance > INDEX_MARGIN ? u.resting.near(own.bodyId, me.r, tick, distance - INDEX_MARGIN) : []);
    for (const id of u.resting.near(own.bodyId, me.r, tick, distance)) {
      if (inside.has(id) && u.vessels.get(id)!.headTick <= tick) out.add(id);
      else look(id);
    }
  }
  return [...out].filter((id) => u.vessels.get(id)?.status !== 'tombstone').sort();
}

/** The osculating elements of a thrusting craft of the relevant set (sent at 1 Hz while it thrusts). */
export function elementsOf(u: Universe, rec: VesselRec): OsculatingElements | null {
  if (rec.landed || !rec.integrated) return null;
  const tick = u.headOf(rec);
  const o = makeOrbit(rec.bodyId, u.system.body(rec.bodyId).mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS);
  return { vesselId: rec.id, tick, bodyId: rec.bodyId, conic: o.conic };
}

/** `conjunctions`: the pilot's screened encounters (inside `Ra + Rb + encounterMargin`) and warnings (inside the arrival clearance) over the window a warp is screened with. */
export function conjunctionsOf(u: Universe, accountId: string): ConjunctionsMessage | null {
  const pilot = u.pilots.get(accountId);
  const clock = pilot?.clockId ? u.clocks.get(pilot.clockId) : null;
  const rec = pilot?.vesselId ? u.vessel(pilot.vesselId) : null;
  if (!pilot || !clock || !rec) return null;
  const list: Conjunction[] = [];
  if (!rec.landed && !rec.integrated) {
    const from = u.tickOf(clock);
    const to = from + screenWindowTicks(u, Math.max(1, clock.rate));
    const exempt = partyOf(u, accountId);
    const t = u.rules.time;
    const seen = new Set<string>();
    for (const hit of screenVessel(u, rec, clock, exempt, from, to, t.encounterMargin).hits) {
      seen.add(hit.id);
      list.push({ otherVesselId: hit.id, tick: hit.tick, distance: hit.distance, relSpeed: hit.relSpeed, severity: 'encounter' });
    }
    for (const hit of screenVessel(u, rec, clock, exempt, from, to, t.jumpArrivalClearance).hits) {
      if (!seen.has(hit.id)) list.push({ otherVesselId: hit.id, tick: hit.tick, distance: hit.distance, relSpeed: hit.relSpeed, severity: 'warning' });
    }
    list.sort((a, b) => a.tick - b.tick || (a.otherVesselId < b.otherVesselId ? -1 : 1));
  }
  return { type: 'conjunctions', list };
}

// ---------------------------------------------------------------------------------- events and durability

/**
 * True while what the directory has decided so far is not durable: the batch that holds it (the next one,
 * when writes are pending) is beyond the store's `durableSeq`.
 */
export function provisionalNow(u: Universe): boolean {
  return u.storage.durableSeq < u.writeSeq;
}

/** `event`: a simulation event with its tick and the epoch of its holder, provisional until its batch is durable. */
export function eventMessageOf(event: SimEvent, tick: number, epoch: number, provisional: boolean): EventMessage {
  return { type: 'event', tick, epoch, event: provisional ? { ...event, provisional: true } : event };
}

/** `durable`: the tick up to which an island is durable (what a batch that the store has made durable held of it). */
export function durableOf(tick: number): DurableMessage {
  return { type: 'durable', tick };
}

// ------------------------------------------------------------------------- the menu's and the map's stores

/** `pads`: the pads of the sites a session watches (replaces the list). */
export function padsMessageOf(u: Universe, siteIds: readonly SiteId[]): PadsMessage {
  return { type: 'pads', pads: siteIds.flatMap((id) => u.padStates(id)) };
}

/** `spawnQueued` from the directory's effect: the place and the honest wait, with the server's wall clock, and why the wait is longer than the plain plan (lead decision F12). */
export function spawnQueuedOf(u: Universe, e: Extract<Effect, { kind: 'spawnQueued' }>): SpawnQueuedMessage {
  return { type: 'spawnQueued', reqId: e.reqId, position: e.position, etaSeconds: e.etaSeconds, serverMs: Math.round(u.wall), padClass: e.padClass, reason: e.reason };
}

/** `seatResult` from the directory's effect. */
export function seatResultOf(e: Extract<Effect, { kind: 'seatResult' }>): SeatResultMessage {
  return { type: 'seatResult', reqId: e.reqId, result: e.ok && e.vesselId !== null ? { ok: true, vesselId: e.vesselId, clockId: e.clockId } : { ok: false, reason: e.reason ?? 'Refused', alternative: null } };
}

/** `notice` from the directory's effect: the keep-out of an island above its budget, else information. */
export function noticeOf(e: Extract<Effect, { kind: 'notice' }>): NoticeMessage {
  return { type: 'notice', kind: e.notice === 'keepOut' ? 'keepOut' : 'info', text: e.text, untilUpMs: e.untilUpMs };
}

/** `prompts`: the open prompt cards of an account (replaces the list): proposals it must answer, links and meetings asked of it. */
export function promptsOf(u: Universe, accountId: string): PromptsMessage {
  const prompts: Prompt[] = [];
  for (const clock of u.clocks.values()) {
    const member = clock.members.get(accountId);
    if (!member) continue;
    for (const p of clock.proposals) {
      if (p.accepted.has(accountId) || p.declined.has(accountId) || p.fromAccountId === accountId) continue;
      const visitor = p.forVesselId !== null;
      if (!askedBy(clock, p).includes(member) && !(visitor && clock.host === accountId)) continue;
      const text = visitor ? `${p.fromCallsign} asks you to advance to their time` : p.kind === 'home' ? `${p.fromCallsign} asks you to go home to the live clock together` : `${p.fromCallsign} asks you to warp together, ${p.toTick !== null ? `${spanText((p.toTick - u.tickOf(clock)) / TPS)} ahead` : `at ${p.rate}x`}`;
      prompts.push({ id: p.id, kind: visitor ? 'advanceRequest' : 'warpProposal', fromCallsign: p.fromCallsign, text, expiresUpMs: p.expiresUpMs, onExpire: 'decline' });
    }
  }
  for (const [id, link] of u.pendingLinks) {
    if (link.to !== accountId) continue;
    const from = u.callsignOf(link.from);
    const text = link.invite ? inviteText(u, link.from, accountId) : `${from} asks to ${link.meetTick === null ? 'link' : 'meet'}`;
    prompts.push({ id, kind: link.invite ? 'invite' : link.meetTick === null ? 'link' : 'meet', fromCallsign: from, text, expiresUpMs: link.untilUpMs, onExpire: 'decline' });
  }
  return { type: 'prompts', prompts: prompts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

/** What accepting an invitation does, with how far ahead the inviter is now. */
function inviteText(u: Universe, from: string, to: string): string {
  const tickOf = (accountId: string): number => {
    const id = u.pilots.get(accountId)?.clockId ?? null;
    return u.tickOf((id !== null ? u.clocks.get(id) : null) ?? u.live);
  };
  const ahead = (tickOf(from) - tickOf(to)) / TPS;
  return ahead < 1 ? `${u.callsignOf(from)} invites you to their time` : `${u.callsignOf(from)} invites you to their time, ${spanText(ahead)} ahead`;
}

/** `rules`: the rules document in force. */
export function rulesOf(u: Universe): RulesMessage {
  return { type: 'rules', rules: u.rules };
}

/** Who is where, for the title and the hub. */
export function presenceOf(u: Universe): PresenceSummary {
  const byBody: Record<BodyId, number> = {};
  let flying = 0;
  const sessions = [...u.pilots.values()].filter((p) => p.kind === 'session');
  for (const p of sessions) {
    const rec = p.vesselId !== null ? u.vessel(p.vesselId) : null;
    if (!rec) continue;
    flying++;
    byBody[rec.bodyId] = (byBody[rec.bodyId] ?? 0) + 1;
  }
  return { online: sessions.length, flying, byBody, queued: u.queue.length };
}

/** What the holder of a vessel knows of a craft of an account beyond its row (My Ships, 23). */
export interface ShipFacts {
  name: string;
  situation: string;
  orbit: ShipRecord['orbit'];
  surface: ShipRecord['surface'];
  crew: number;
  deltaVRemaining: number;
  nodesSaved: number;
  /** This session flies it. */
  flownHere: boolean;
  lastFlownWallMs: number;
  /** Who else flies it, where the caller knows of other sessions (a server): the callsign and which case it is. */
  flownBy?: { callsign: string; state: 'flownElsewhere' | 'flownByOther' } | null;
  /** How it exists for the account's clock; default solid (an in-process session of one clock). */
  presence?: ShipRecord['presence'];
}

/** ONE OF AN ACCOUNT'S SHIPS (My Ships) from its row and what the holder of the vessel knows: the one place a `ShipRecord` is assembled. */
export function shipRecordOf(u: Universe, rec: VesselRec, craftId: string, accountId: string, facts: ShipFacts): ShipRecord {
  const craft = rec.crafts.find((c) => c.craftId === craftId)!;
  return {
    craftId,
    vesselId: rec.id,
    name: facts.name,
    vehicleId: craft.vehicleId,
    isAssembly: rec.crafts.filter((c) => c.parent === null).length > 1,
    members: [...new Set(rec.crafts.filter((c) => c.ownerId !== null && c.ownerId !== accountId).map((c) => u.callsignOf(c.ownerId!)))].sort(),
    situation: facts.situation,
    bodyId: rec.bodyId,
    orbit: facts.orbit,
    surface: facts.surface,
    crew: facts.crew,
    deltaVRemaining: facts.deltaVRemaining,
    lastFlownWallMs: facts.lastFlownWallMs,
    expiry: expiryViewOf(u, rec),
    nodesSaved: facts.nodesSaved,
    sessionState: facts.flownHere ? 'flownHere' : facts.flownBy ? facts.flownBy.state : 'idle',
    flownBy: facts.flownHere ? u.callsignOf(accountId) : facts.flownBy ? facts.flownBy.callsign : null,
    headTick: u.headOf(rec),
    presence: facts.presence ?? 'solid',
    liftoffTick: rec.liftoffTick,
    padUntilTick: standsUntil(u, rec),
    damaged: craft.damaged ?? null,
  };
}

/** What only the holder of a vessel knows of a ship of My Ships (`shipFiguresOf`): the seats taken and the delta-v it has left. */
export interface ShipFigures {
  vesselId: string;
  crew: number;
  deltaVRemaining: number;
}

/** The rows of an account's ships, by id, sorted: what `shipsOf` states, and what it wants the figures of (`shipFiguresOf`). */
export function shipIdsOf(u: Universe, accountId: string): string[] {
  return [...(u.owned.get(accountId) ?? [])].sort().filter((id) => {
    const rec = u.vessels.get(id);
    return rec !== undefined && rec.status !== 'tombstone';
  });
}

/**
 * THE TWO FIGURES OF A SHIP THAT ONLY THE HOLDER OF THE VESSEL HAS, WHERE THE HOST STANDS:
 * for each id the host holds a vessel of (a member of an island, or an object of a far
 * set) its crew, off the vessel's command parts, and the delta-v it has left in the environment it is in. An id
 * the host holds no vessel of is left out. It reads the host and its port and nothing of the directory: a
 * gateway asks it in the worker for the ids `shipIdsOf` names and carries the answer to `shipsOf(u, accountId,
 * figures)`.
 */
export function shipFiguresOf(host: UniverseHost, vesselIds: readonly string[]): ShipFigures[] {
  const u = host.u;
  const out: ShipFigures[] = [];
  for (const id of vesselIds) {
    const at = host.vesselOf(id);
    if (!at) continue;
    let crew = 0;
    let deltaV = 0;
    for (const p of at.vessel.parts) crew += p.command ? p.command.crew.length : 0;
    const h = at.islandId !== null ? host.islands.get(at.islandId) : null;
    const far = h ? null : host.farObject(id);
    const rec = u.vessels.get(id);
    // (A far object where its row's head is: the clock's committed tick while it cruises, `headOfRow`.)
    const env = h ? h.island.environmentOf(id) : far && rec ? far.far.envOf(far.object, headOfRow(rec, (clockId) => u.clocks.get(clockId), (clock) => u.tickOf(clock)) / TPS) : null;
    if (env) deltaV = vesselReadouts(at.vessel, env).deltaVTotal;
    out.push({ vesselId: id, crew, deltaVRemaining: deltaV });
  }
  return out;
}

/**
 * `ships`: the account's ships (My Ships), each with the row's facts and the vessel's own figures where the host
 * holds the vessel. `shipsOf(host, accountId)`: for a host with its directory in its isolate (it takes the
 * figures itself). `shipsOf(u, accountId, figures)`: WHERE THE DIRECTORY STANDS, with the figures the holder of
 * the vessels made where it stands (`shipFiguresOf`); a ship that is not named among them has no crew and no
 * delta-v stated (0), as a ship the host does not hold always had.
 */
export function shipsOf(host: UniverseHost, accountId: string): ShipsMessage;
export function shipsOf(u: Universe, accountId: string, figures: readonly ShipFigures[]): ShipsMessage;
export function shipsOf(where: UniverseHost | Universe, accountId: string, given?: readonly ShipFigures[]): ShipsMessage {
  const u: Universe = given === undefined ? localDirectory(where as UniverseHost) : (where as Universe);
  // (The ids before the figures: the figures are asked of the host for exactly the rows the message states.)
  const ids = shipIdsOf(u, accountId);
  const figures = new Map<string, ShipFigures>();
  for (const f of given ?? shipFiguresOf(where as UniverseHost, ids)) figures.set(f.vesselId, f);
  const ships: ShipRecord[] = [];
  const pilot = u.pilots.get(accountId);
  const live = u.liveTick();
  for (const id of ids) {
    const rec = u.vessels.get(id)!;
    const crew = figures.get(id)?.crew ?? 0;
    const deltaV = figures.get(id)?.deltaVRemaining ?? 0;
    const body = u.system.body(rec.bodyId);
    let orbit: ShipRecord['orbit'] = null;
    let situation = 'Landed';
    if (!rec.landed) {
      const o = makeOrbit(rec.bodyId, body.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS);
      const c = o.conic;
      const closed = c.e < 1;
      orbit = { apoapsisAltitude: closed ? c.p / (1 - c.e) - body.radius : Number.MAX_VALUE, periapsisAltitude: c.p / (1 + c.e) - body.radius, inclination: c.inc };
      const top = Math.max(body.def.atmosphere ? body.def.atmosphere.simTop : 0, body.def.terrain ? body.def.terrain.maxElevation : 0);
      situation = rec.integrated ? 'In flight' : !closed ? 'Escaping' : orbit.periapsisAltitude > top ? 'In orbit' : 'Sub-orbital';
    }
    const aboard = u.pilotsAboard(rec.id, true).map((p) => p.accountId);
    const flownHere = pilot?.vesselId === rec.id;
    const flownBy = flownHere || aboard.length === 0 ? null : aboard.includes(accountId) ? { callsign: u.callsignOf(accountId), state: 'flownElsewhere' as const } : { callsign: u.callsignOf(aboard[0]!), state: 'flownByOther' as const };
    for (const c of rec.crafts) {
      if (c.ownerId !== accountId || !isCraft(u, c)) continue;
      ships.push(
        shipRecordOf(u, rec, c.craftId, accountId, {
          name: c.name,
          situation,
          orbit,
          surface: rec.landed ? { latitude: rec.x, longitude: rec.y } : null,
          crew,
          deltaVRemaining: deltaV,
          nodesSaved: 0,
          flownHere,
          lastFlownWallMs: Math.round(u.accounts.get(accountId)?.lastSessionWallMs ?? rec.expiryBaseWallMs),
          flownBy,
          presence: u.headOf(rec) > live ? 'recordedEcho' : 'solid',
        }),
      );
    }
  }
  // What was removed while the owner had no session (15.5; review 1, finding 17), newest first: the gateway's session bounds and orders what travels.
  // WHAT THE RANGE MOVED while the owner had no session (U5 at the timeout; review 2, N2), as the wire states it: oldest first, none older than the account retention on the wall
  // clock (an account away that long is itself removed), at most the directory's `removedShipsMax` (it keeps no
  // more: `UniverseCore.rangeMoved`). The gateway's session does not bound this list: its sender does.
  const oldest = u.wall - u.rules.expiry.accountRetention * 1000;
  const moved = u.movedWhileAway(accountId).filter((m) => m.movedWallMs >= oldest).reverse();
  return { type: 'ships', ships, removed: u.removedWhileAway(accountId), moved };
}

// -------------------------------------------------------------------------- the slow part state (2 Hz)

/** The fraction grid of a resource and the grid of a temperature in `islandSlow` (the wire's: 1 / 65535 and 0.1 K in a u16). */
const SLOW_GRID = 65535;
const KELVIN_GRID = 10;

/** One slow value of a member's part on the wire's grid: a resource (its index in `PartDef.resources`) or the part's temperature (`index` -1: its hottest surface). */
export interface SlowValue {
  vesselId: string;
  slot: number;
  part: number;
  index: number;
  q: number;
}

/** Every slow value of an island's members at its tick, in member and part order. */
export function slowValuesOf(island: Island): SlowValue[] {
  const out: SlowValue[] = [];
  for (const m of island.members) {
    const v = m.vessel;
    v.parts.forEach((p, part) => {
      (p.def.resources ?? []).forEach((r, index) => {
        if (r.capacity > 0) out.push({ vesselId: v.id, slot: m.slot, part, index, q: Math.round(Math.max(0, Math.min(1, (p.resources[index] ?? 0) / r.capacity)) * SLOW_GRID) });
      });
      if (p.temps.length > 0) out.push({ vesselId: v.id, slot: m.slot, part, index: -1, q: Math.round(Math.max(0, Math.min(SLOW_GRID / KELVIN_GRID, Math.max(...p.temps))) * KELVIN_GRID) });
    });
  }
  return out;
}

const slowKey = (s: SlowValue): string => `${s.vesselId}|${s.part}|${s.index}`;

/** `islandSlow` of the given values (resource fractions and part temperatures on the wire's grids), by member. */
export function islandSlowOf(islandId: string, tick: number, values: readonly SlowValue[]): IslandSlowMessage {
  const bySlot = new Map<number, IslandSlowMessage['vessels'][number]>();
  for (const s of values) {
    let entry = bySlot.get(s.slot);
    if (!entry) bySlot.set(s.slot, (entry = { slot: s.slot, resources: [], temps: [] }));
    if (s.index >= 0) entry.resources.push({ part: s.part, index: s.index, fraction: s.q / SLOW_GRID });
    else entry.temps.push({ part: s.part, kelvin: s.q / KELVIN_GRID });
  }
  return { type: 'islandSlow', island: islandNumber(islandId), tick, vessels: [...bySlot.values()].sort((a, b) => a.slot - b.slot) };
}

// --------------------------------------------------------------------------------- the near tier (14, B)

/** The wire's near-tier attitude (`nearAttitude` of src/net: the index of the largest component and the three others on its grid). */
export type NearAttitude = (q: Quat) => [0 | 1 | 2 | 3, number, number, number];

/**
 * What a gateway asks the near tier with: the wire's attitude grid. THE TIER'S NUMBERS ARE THE RULES'
 * (`UniverseRules.limits` since protocol 8): `near` reads `nearReach`, `nearBand` and
 * `nearWarmTau` of the rules in force. A caller that states one here asks for THAT session's tier with another
 * number (a subscription that reaches further or less far); one that states none gets the rules'.
 */
export interface NearOptions {
  /** Vessels within this distance of the pilot's vessel are in the tier, m (the session's subscription). Absent: `limits.nearReach`. */
  reach?: number;
  /** Within this distance a vessel is in the `near` band (fine grid); beyond it in the `far` band (coarse grid), m. Absent: `limits.nearBand`. */
  nearBand?: number;
  /** An island whose reach time to another owner's vessel is at most this is warm: its pilots' controls are sent, s (7.3). Absent: `limits.nearWarmTau`. */
  warmTau?: number;
  /** False: the far band is not due, and nothing that it states is looked at. */
  far?: boolean;
  attitude: NearAttitude;
}

/** The near tier of one session: the reference orbits that are new to it, and its two bands (null when a band is empty, or not asked for). */
export interface NearTier {
  origins: NearOriginMessage[];
  near: NearMessage | null;
  far: NearMessage | null;
}

/** The reference orbit a session holds for a near-tier island: an exact Kepler orbit about a body through `r`, `v` at `tick`. */
interface NearOrigin {
  bodyId: BodyId;
  tick: number;
  r: Vec3;
  v: Vec3;
}

/** The number of the objects of a clock that are outside every island, in near-tier frames (they have no island; their origin is the tier's own). */
export function farSetNumber(clockId: string): number {
  return islandNumber(`far:${clockId}`);
}

/** Units per metre of the near tier's fine and coarse grids (1 mm and 1 m; the wire's `NEAR_FINE`, `NEAR_COARSE`). */
const NEAR_FINE_GRID = 1000;
const NEAR_COARSE_GRID = 1;

function nearVesselOf(vessel: Vessel, island: number, s: { r: Vec3; v: Vec3; q?: Quat }, at: { r: Vec3; v: Vec3 }, coarse: boolean, controls: WireControlState | null, attitude: NearAttitude): NearVessel {
  const grid = coarse ? NEAR_COARSE_GRID : NEAR_FINE_GRID;
  // (Its attitude at the sample's tick where the host states one, `UniverseHost.memberShownAt`: a craft that turns while its island rests.)
  const [attLargest, qa, qb, qc] = attitude(s.q ?? vessel.q);
  const burning = anyEngineBurning(vessel);
  const push = vessel.thrust > 0 && v3.len(vessel.properAccel) > 0 ? v3.normalize(vessel.properAccel) : null;
  let flameout = false;
  for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'engine' && m.flameout) flameout = true;
  const craft = vessel.crafts[vessel.helm.craft];
  return {
    vesselId: vessel.id,
    island,
    coarse,
    // (An integer of the grid, never a negative zero: what the wire's decoder gives back is what was sent.)
    px: Math.round((s.r.x - at.r.x) * grid) + 0,
    py: Math.round((s.r.y - at.r.y) * grid) + 0,
    pz: Math.round((s.r.z - at.r.z) * grid) + 0,
    vx: Math.round((s.v.x - at.v.x) * grid) + 0,
    vy: Math.round((s.v.y - at.v.y) * grid) + 0,
    vz: Math.round((s.v.z - at.v.z) * grid) + 0,
    attLargest,
    qa: qa + 0,
    qb: qb + 0,
    qc: qc + 0,
    throttle: Math.max(0, Math.min(255, Math.round((controls ? controls.throttle / 255 : vessel.appliedControls.throttle) * 255))),
    thrust: push ? { x: axis(push.x), y: axis(push.y), z: axis(push.z) } : null,
    stage: craft ? craft.nextStage : 0,
    burning,
    flameout,
    controls,
  };
}

// ----------------------------------------------------------------------------------------- the worldline

/**
 * `worldline`: the COMMITTED segments of one vessel between two ticks, from the worldline rows the directory
 * wrote ahead (the store's; a forecast row is no committed segment). A conic row is the conic through its
 * state at its first tick, a landed row a rest on the body, an arc row its 1 Hz samples; a segment ends where
 * the next row begins, the last at its own end or at `toTick`.
 */
export function worldlineOf(u: Universe, rows: readonly WorldlineRow[], vesselId: string, fromTick: number, toTick: number): WorldlineMessage {
  const mine = rows.filter((r) => r.vesselId === vesselId && r.kind !== 'forecast').sort((a, b) => a.fromTick - b.fromTick);
  const segments: WorldlineSegment[] = [];
  mine.forEach((row, i) => {
    const next = mine[i + 1];
    const from = Math.max(row.fromTick, fromTick);
    const to = Math.min(next ? next.fromTick : Math.max(row.toTick, toTick), toTick);
    if (to < from) return;
    if (row.kind === 'landed') segments.push({ kind: 'rest', bodyId: row.bodyId, latitude: row.r.x, longitude: row.r.y, altitude: row.r.z, fromTick: from, toTick: to });
    else if (row.kind === 'conic') segments.push({ kind: 'conic', bodyId: row.bodyId, conic: makeOrbit(row.bodyId, u.system.body(row.bodyId).mu, row.r, row.v, row.fromTick / TPS).conic, fromTick: from, toTick: to });
    else {
      const samples: { tick: number; r: Vec3; v: Vec3 }[] = [];
      const s = row.samples ?? [];
      for (let k = 0; k * 6 + 5 < s.length; k++) {
        const tick = row.fromTick + k * TPS;
        if (tick >= from && tick <= to) samples.push({ tick, r: { x: s[k * 6]!, y: s[k * 6 + 1]!, z: s[k * 6 + 2]! }, v: { x: s[k * 6 + 3]!, y: s[k * 6 + 4]!, z: s[k * 6 + 5]! } });
      }
      if (samples.length > 0) segments.push({ kind: 'arc', bodyId: row.bodyId, samples });
    }
  });
  return { type: 'worldline', vesselId, fromTick, toTick, segments };
}

// ------------------------------------------------------------------------------------------ the assembly

const partKeyOf = (vessel: Vessel, part: number): string => `${vessel.crafts[vessel.parts[part]!.craft]!.craftId}/${vessel.parts[part]!.instanceId}`;

/**
 * The assembly a vessel is (7.5): its craft by seniority, their ports and the dock links, the anchor and the
 * helm. Null for a single craft. The lend policy is the rules' default (a craft's own policy and the helm
 * request are contact-docking's commands; the directory holds neither yet).
 */
export function assemblyViewOf(host: UniverseHost, vesselId: string): AssemblyView | null {
  const u = localDirectory(host);
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.crafts.length < 2) return null;
  const vessel = host.vesselOf(vesselId)?.vessel ?? null;
  const senior = [...rec.crafts].sort((a, b) => a.joinedTick - b.joinedTick || (a.craftId < b.craftId ? -1 : 1));
  const helmCraft = vessel ? (vessel.crafts[vessel.helm.craft]?.craftId ?? null) : null;
  // (Who steers: the pilot the island has at the vessel's helm; outside an island, the pilot the directory has aboard.)
  const member = host.islandOfMember(vesselId)?.island.member(vesselId) ?? null;
  const helmPilot = member ? member.pilot : (u.pilotsAboard(vesselId)[0]?.principal ?? null);
  const helm = helmPilot !== null ? (u.pilots.get(helmPilot)?.accountId ?? helmPilot) : null;
  const crafts: AssemblyCraftView[] = senior.map((c, seniority) => {
    const ports: AssemblyCraftView['ports'] = [];
    if (vessel) {
      vessel.parts.forEach((p, part) => {
        if (vessel.crafts[p.craft]!.craftId !== c.craftId) return;
        p.modules.forEach((m, k) => {
          const def = p.def.modules[k];
          if (m.type !== 'dockingPort' || !def || def.type !== 'dockingPort') return;
          ports.push({ portId: partKeyOf(vessel, part), portType: def.portType, state: m.state, armed: m.armed, peerCraftId: m.peer ? (m.peer.partKey.split('/')[0] ?? null) : null });
        });
      });
    }
    return { craftId: c.craftId, name: c.name, vehicleId: c.vehicleId, ownerId: c.ownerId, ownerCallsign: c.ownerId !== null ? u.callsignOf(c.ownerId) : null, attended: helmPilot !== null && helmCraft === c.craftId, seniority, policy: lentBy(u, c), ports };
  });
  const anchor = anchorCraft(u, rec) ?? senior[0]!;
  return {
    vesselId,
    crafts,
    links: vessel ? vessel.links.map((l) => ({ a: partKeyOf(vessel, l.a), b: partKeyOf(vessel, l.b) })) : [],
    anchorCraftId: anchor.craftId,
    helm: { accountId: helm, callsign: helm !== null ? u.callsignOf(helm) : null, craftId: helmCraft ?? anchor.craftId },
  };
}

/** `assembly`: the assembly the session's pilot is aboard; `view` null aboard a single craft, or aboard nothing. */
export function assemblyOf(host: UniverseHost, accountId: string): AssemblyMessage {
  const vesselId = host.u.pilots.get(accountId)?.vesselId ?? null;
  return { type: 'assembly', view: vesselId !== null ? assemblyViewOf(host, vesselId) : null };
}

// ------------------------------------------------------------------------- the feed, the command result

/** A line of the feed ticker and the ops log, as a local session's store and the `feed` message both hold it. */
export function feedEventOf(n: number, wallMs: number, tick: number | null, kind: FeedEvent['kind'], text: string, vesselIds: readonly string[], callsigns: readonly string[], provisional: boolean): FeedEvent {
  return { id: `f${n}-${tick ?? 'n'}`, wallMs: Math.round(wallMs), tick, kind, text, vesselIds: [...vesselIds], callsigns: [...callsigns], provisional };
}

/** How many lines of the feed the stream keeps for whoever takes them (`IslandStream.takeNews`). */
const NEWS_KEPT = 64;

/** The rows the feed names ships by. */
interface FeedRows {
  readonly vessels: ReadonlyMap<string, { readonly splitInto?: readonly string[] | null; readonly crafts: readonly { readonly craftId: string; readonly name: string; readonly command: boolean }[] }>;
}

/**
 * The feed line of a simulation event for the pilots of its island; null for an event the feed does not tell. (Launches,
 * orbits and docks are everybody's: ./news.ts.) THE FEED TELLS OF SHIPS: a spent stage and a broken-off piece carry the name of the
 * ship they came off, and what becomes of them would read as the ship's own fate. A ship's end is `shipEndLine`'s.
 */
export function feedLineOf(u: FeedRows, e: SimEvent): { kind: FeedEvent['kind']; text: string; vesselIds: string[] } | null {
  // (The rows have followed the advance already: an assembly that parted in it is known by its pieces.)
  const pieces = (id: string): readonly string[] => u.vessels.get(id)?.splitInto ?? [id];
  const ship = (id: string): string | null => pieces(id).flatMap((p) => u.vessels.get(p)?.crafts ?? []).find((c) => c.command)?.name ?? null;
  const name = ship(e.vesselId);
  if (name === null) return null;
  const one = (kind: FeedEvent['kind'], text: string, other?: string): { kind: FeedEvent['kind']; text: string; vesselIds: string[] } => ({ kind, text, vesselIds: other === undefined ? [e.vesselId] : [e.vesselId, other] });
  switch (e.type) {
    case 'undocked': {
      const left = e.newVesselIds.map(ship).find((n) => n !== null);
      const stayed = pieces(e.vesselId).filter((id) => !e.newVesselIds.includes(id));
      const from = stayed.map(ship).find((n) => n !== null);
      return { kind: 'undocked', text: left && from ? `${left} undocked from ${from}` : `${left ?? name} undocked`, vesselIds: [...stayed, ...e.newVesselIds] };
    }
    case 'collision': {
      // (An island tells of a collision from either side: two ships make one line.)
      const other = ship(e.otherVesselId);
      if (other !== null && e.otherVesselId < e.vesselId) return null;
      return one('collision', `${name} collided with ${other ?? 'debris'} at ${e.relSpeed.toFixed(1)} m/s`, e.otherVesselId);
    }
    case 'touchdown':
      return e.surface === 'water' ? null : one('landing', `${name} touched down at ${e.speed.toFixed(1)} m/s`);
    case 'splash':
      return one('splashdown', `${name} splashed down at ${e.speed.toFixed(1)} m/s`);
    default:
      return null;
  }
}

/** The feed line of a ship's end, everybody's; null for a removal by a rule (a roll-back, a lapse, a limit), which is its owner's business alone. */
export function shipEndLine(name: string, reason: ShipEnd): string | null {
  switch (reason) {
    case 'burnedUp':
      return `${name} burned up in the atmosphere`;
    case 'impact':
      return `${name} was destroyed on impact`;
    case 'collision':
      return `${name} was destroyed in a collision`;
    case 'crewLost':
      return `${name} lost its crew`;
    case 'destroyed':
      return `${name} broke up`;
    case 'lost':
      return `${name} was lost in deep space`;
    default:
      return null;
  }
}

/** `commandResult` of a seat's command: applied at its tick (a late one is re-timed, never refused for being late), or refused with the reason. */
export function commandResultOf(cmdId: number, answer: { acceptance: InputAcceptance; receipt: InputReceipt | null }): CommandResultMessage {
  const refused = (reason: string): CommandResultMessage => ({ type: 'commandResult', cmdId, ok: false, appliedTick: null, reason, alternative: null });
  if (!answer.acceptance.accepted) return refused(answer.acceptance.reason === 'beyondClock' ? 'Stamped beyond what the server accepts' : answer.acceptance.reason === 'fenced' ? 'The island changed hands: send it again' : 'Not aboard a vessel in flight');
  const receipt = answer.receipt;
  if (!receipt || !receipt.accepted) return refused(receipt?.reason ?? 'Not applied');
  if (receipt.outcome && !receipt.outcome.ok) return refused(receipt.outcome.reason ?? 'Refused');
  return { type: 'commandResult', cmdId, ok: true, appliedTick: receipt.appliedTick, reason: null, alternative: null };
}

/** `commandResult` of a time request (or a detach): where it was refused, the reason and the alternative the directory offers (the latest clean tick of a refused jump, U8). */
export function timeResultOf(u: Universe, accountId: string, reqId: number, answer: TimeAnswer): CommandResultMessage {
  const pilot = u.pilots.get(accountId);
  const clock = pilot && pilot.clockId !== null ? u.clocks.get(pilot.clockId) : null;
  const alternative: TimeOffer | null = !answer.ok && answer.alternativeTick !== undefined ? { kind: 'jump', toTick: answer.alternativeTick, toClockId: null, vesselId: pilot?.vesselId ?? null, inPhase: false, label: 'Jump to the latest clean tick' } : null;
  return { type: 'commandResult', cmdId: reqId, ok: answer.ok, appliedTick: answer.ok ? (clock ? u.tickOf(clock) : u.liveTick()) : null, reason: answer.ok ? null : (answer.reason ?? 'Refused'), alternative };
}

// ------------------------------------------------------------------------------------------ the assembler

/**
 * THE PLACE OF AN ENTRY IN A SESSION'S STREAM (the lead's answer of
 * 2026-12-03: TODAY'S ORDER IS KEPT, TO THE BYTE). What a session is sent is made by TWO objects, each where its
 * records stand: `IslandStream` where the host stands and `DirectoryDocuments` where the directory stands.
 * Neither restates the order of a pass: every entry either hands out carries its place, and whoever holds both
 * (`HostMessages`; the shard's directory half) puts them in order by it (`TakeJoin`).
 *
 *   `pass`   the take the entry leaves in: the stream counts a session's takes and the documents' take of the
 *            same pass is told the number (`DirectoryDocuments.take(accountId, of)`).
 *   `part`   0 the acknowledgement of the pilot's inputs; 1 WHAT WAS SAID (the island's events, a fate, the
 *            range's clearing, and what the directory decided for the session: a notice, an offer, a pad
 *            released, the launch queue, a seat result); 2 the island (`islandEnter`, or its operations and the
 *            control frames of the other pilots' inputs); 3 the clocks that changed and the prompts.
 *   `at`     its place within the part. In part 1 it is THE HOST'S SEQUENCE: the stream numbers what its host
 *            says as it says it, and what the directory decided is told at a synchronous point of that
 *            sequence (the host carries out an effect and says so, `StreamOptions.told`), with the number it has there. In the other parts it is the
 *            entry's index.
 *
 * Entries of one object are handed out in order; two entries of the two objects never have the same place.
 */
export interface StreamPlace {
  pass: number;
  part: 0 | 1 | 2 | 3;
  at: number;
}

/** A message of a session's stream with its place. */
export interface Placed {
  place: StreamPlace;
  message: ServerMessage;
}

/** What `IslandStream.take` hands a session in one pass: the entries of parts 0, 1 and 2, in order. */
export interface StreamTake {
  pass: number;
  /** The host's sequence when it was taken: what the directory's side was told up to here is of this pass (`DirectoryDocuments.take`). */
  at: number;
  entries: Placed[];
}

/** What `DirectoryDocuments.take` hands a session in one pass: the entries of parts 1 and 3, in order. */
export interface DocumentsTake {
  pass: number;
  /**
   * WRITE, THEN TELL, ACROSS THE TWO: the place (part 1) of the first decision that still waits for its batch to
   * be durable; null when none waits. What the island said AFTER that place waits with it, as it did in the one
   * queue (`TakeJoin` keeps it): a session is never told what followed a decision before the decision.
   */
  heldFrom: number | null;
  entries: Placed[];
}

/**
 * WHOEVER HOLDS BOTH PUTS THEM IN ORDER (`StreamPlace`): the acknowledgement; what was said, the two objects'
 * entries by their place in the host's sequence, up to the first decision that waits for its batch; the island;
 * the clocks and the prompts. It keeps, per session, what the island said after a decision that waits
 * (`DocumentsTake.heldFrom`), and hands it out in the pass in which the decision leaves, in its place.
 */
export class TakeJoin {
  private readonly waiting = new Map<string, Placed[]>();
  join(accountId: string, stream: StreamTake, documents: DocumentsTake): ServerMessage[] {
    const out: ServerMessage[] = [];
    const said = this.waiting.get(accountId) ?? [];
    const island: Placed[] = [];
    for (const e of stream.entries) {
      if (e.place.part === 0) out.push(e.message);
      else if (e.place.part === 1) said.push(e);
      else island.push(e);
    }
    const decided = documents.entries;
    const held: Placed[] = [];
    let d = 0;
    for (const e of said) {
      if (documents.heldFrom !== null && e.place.at > documents.heldFrom) {
        held.push(e);
        continue;
      }
      while (d < decided.length && decided[d]!.place.part === 1 && decided[d]!.place.at < e.place.at) out.push(decided[d++]!.message);
      out.push(e.message);
    }
    while (d < decided.length && decided[d]!.place.part === 1) out.push(decided[d++]!.message);
    for (const e of island) out.push(e.message);
    while (d < decided.length) out.push(decided[d++]!.message);
    if (held.length > 0) this.waiting.set(accountId, held);
    else this.waiting.delete(accountId);
    return out;
  }

  /** The session is gone. */
  drop(accountId: string): void {
    this.waiting.delete(accountId);
  }
}

/**
 * A line of the feed as the island's stream makes it where the host stands: numbered, dated and worded there
 * (the names of its vessels are their rows'), with THE OWNERS of those vessels' craft where the feed states
 * callsigns. Accounts are the directory's: `DirectoryDocuments.feed` names them.
 */
export interface FeedLine extends Omit<FeedEvent, 'callsigns'> {
  ownerIds: string[];
}

/** A message with its place in the host's sequence; `batch`: the batch whose durability it waits for (0: none). */
interface Said {
  at: number;
  batch: number;
  message: ServerMessage;
}

/** What was said of an island, in order, read by each session from where it stands (`from`) and cut where every session has read (`trim`). */
class Trail<T> {
  private base = 0;
  private readonly items: T[] = [];

  get end(): number {
    return this.base + this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
  }

  from(cursor: number): T[] {
    return this.items.slice(Math.max(0, cursor - this.base));
  }

  trim(read: number): void {
    const n = Math.min(this.items.length, Math.max(0, read - this.base));
    if (n > 0) {
      this.items.splice(0, n);
      this.base += n;
    }
  }
}

/**
 * WHAT A STREAM STILL HAS NO CARRIER FOR, as `HostMessages.entersOf` names it: each costs the sessions aboard the
 * island said again. SINCE PROTOCOL 10 (`MessagesOptions.carryInputs`) every island
 * input is carried - the levers and the reference by the control frames, `stage` and `legs` by their events, a
 * destruct by its `destroy` operation, every other kind by the `input` operation (`carriedByInput`) - and two remain:
 *  - 'add': THE HOST'S `add` CALL, no input (formation, an admitted copy, a merge, a vessel that arrives): the wire's
 *    `add` operation holds the vessel alone, and the island needs the call's `AddOptions` (`bornTick`, `revision`, its
 *    conic and next event, `entering`, `admittedFromHead`) and the seats of the pilots aboard;
 *  - 'input unplaced': A PILOT'S LEVERS THE FRAMES FORETOLD AND THE ISLAND DID NOT DO SO (`IslandStream.seen`): a member
 *    order that moved between the row and the tick, a refusal that arose in between - the frames told a state the
 *    island does not hold, and no message takes it back.
 * With `carryInputs` false (the stream of protocol 9, for a gateway whose receiver does not read the operation) every
 * input the operation would carry, and a destruct, is one more (`UNCARRIED_BEFORE_PROTOCOL_10`).
 */
export const UNCARRIED = ['add', 'input unplaced'] as const;
/** What the stream of protocol 9 had no carrier for besides (`carryInputs` false), each said again in the island: an input of its kind other than the levers, the reference and the helm's four, `stage` and `legs`; every other command as 'command abort' or 'command lights'. */
export const UNCARRIED_BEFORE_PROTOCOL_10 = ['input exit', 'input station', 'input engage', 'input helm', 'input add', 'input remove', 'input reservation', 'input destruct', 'input timer', 'input rate', 'input mergeAt', 'input protect', 'input settle', 'input clearing', 'command abort', 'command lights'] as const;
export type Uncarried = (typeof UNCARRIED)[number] | `input ${IslandInput['kind']}` | 'command abort' | 'command lights';

/**
 * The inputs the `input` operation carries: every one a replica applies as the island did, but the levers and the ball's reference (the
 * control frames carry them, and a refused one is no landing) and the stage and the legs (events of the island tell of them). The other
 * switches of a helm are carried besides the frames that foretell them: a division gives them to both pieces, and a frame of the same
 * stamp, set after the operations, cannot say one that was applied before it.
 */
export function carriedByInput(island: Pick<Island, 'wordOf'>, input: IslandInput): boolean {
  if (INPUT_REPLICATION[input.kind].replica !== 'apply' || input.kind === 'controls') return false;
  const word = island.wordOf(input);
  return word === null || (word.kind === 'command' && word.command.kind !== 'stage' && word.command.kind !== 'legs');
}

/** What the control frames of a vessel say. */
const inFrames = (word: SeatWord | null): boolean =>
  word !== null && (word.kind !== 'command' || word.command.kind === 'sas' || word.command.kind === 'sasMode' || word.command.kind === 'rcs' || word.command.kind === 'fineControl');

/** The member a hand's input is for: where its principal sits, or will by the queue. */
function memberOf(island: Island, accountId: string): IslandMember | null {
  const seat = island.seatOf(accountId);
  if (seat !== null) return island.member(seat.vesselId);
  for (const i of island.queued()) if (i.kind === 'station' && i.account === accountId) return island.member(i.vesselId);
  return null;
}

/** Why a session was sent an island: it entered one, it is in another, the island's epoch changed, it asked, or a call the wire cannot carry. */
export type EnterReason = 'entered' | 'moved' | 'epoch' | 'asked' | Uncarried;

/** An input of a pilot that changes its vessel's control state, between its journal row and its effect. */
interface PendingInput {
  /** The tick it is applied at: the island's own for one given where the island stands, else its stamp. */
  tick: number;
  vesselId: string;
  author: string;
  /** The member's slot when the input was journaled (what a frame of it names). */
  slot: number;
  /** Queued for a later tick (applied at the head of the advance that leaves it), not in the host's call. */
  queued: boolean;
  input: IslandInput;
  /** The control state of its vessel once it is applied, as foretold, and whether that is another than the state before it. */
  after: WireControlState;
  changes: boolean;
  /** What the watchers were told for its tick (`after` as it was foretold then); null: nothing yet. */
  told: WireControlState | null;
}

function sameControls(a: WireControlState, b: WireControlState): boolean {
  const hold = a.sasHold === null ? b.sasHold === null : b.sasHold !== null && a.sasHold.x === b.sasHold.x && a.sasHold.y === b.sasHold.y && a.sasHold.z === b.sasHold.z;
  return hold && a.throttle === b.throttle && a.pitch === b.pitch && a.yaw === b.yaw && a.roll === b.roll && a.tx === b.tx && a.ty === b.ty && a.tz === b.tz && a.sasEnabled === b.sasEnabled && a.rcsEnabled === b.rcsEnabled && a.fineControl === b.fineControl && a.sasMode === b.sasMode && a.velocityReference === b.velocityReference;
}

interface IslandLog {
  /** Every operation since the island was made that a session aboard has still to be sent, as its message. */
  ops: Trail<IslandOpMessage>;
  /** The control states the pilots' inputs left, in the order they were applied. */
  controls: Trail<ControlChange>;
  /** Calls no message carries, with the pilot who made one (who needs no island for its own command). */
  uncarried: Trail<{ what: Uncarried; author: string | null }>;
  /** Inputs journaled and not yet seen applied: those applied in the call itself, and those queued for a later tick. */
  pending: PendingInput[];
  /** (batch number, island tick) at the control-tick writes that are not durable yet, and the tick up to which the island is. */
  written: { seq: number; tick: number }[];
  durableTick: number;
  /**
   * THE NEWEST CALL MADE ON THE ISLAND WHERE IT STOOD, outside an advance (a pilot's command applied at once, a
   * directory input, a vessel put in or taken out): the number of the batch that holds its journal row, and the
   * tick. While that batch is not durable an event of the island says `provisional` whatever its tick, and the
   * island is not said durable up to that tick (`IslandStream.events`, `durable`).
   */
  rowBatch: number;
  rowTick: number;
  /** The members an `outcome` or a `replace` operation of the latest stamp sent whole, with that stamp (`statesPose`). */
  whole: { tick: number; ids: string[] };
  /** The island is closed and a session that follows it out has still to take what it said (`IslandStream.followOut`): the log goes when the last of them has. */
  closed: boolean;
  /** THE OPEN RUN of the island's step schedule (`IslandStream.stepped`): the last record of `ops` while it is, and its place there; null when none is open. */
  run: { message: IslandOpMessage; at: number } | null;
}

/** What the island's stream keeps for a session (`IslandStream`). */
interface StreamFeed {
  islandId: string | null;
  epoch: number;
  /** How far this session has read the island's operations, control changes and uncarried calls. */
  opCursor: number;
  controlCursor: number;
  uncarriedCursor: number;
  /** The session asked for its island again (`resync`). */
  resync: boolean;
  /** How often the session was sent an island, by reason. */
  enters: Map<EnterReason, number>;
  /** The slow values the session holds (those of the island it was sent, then what `slow` sent), and where the round robin stands. */
  slowSent: Map<string, number>;
  slowCursor: number;
  /** The reference orbits the session holds for the islands of its near tier, by island number. */
  nearOrigins: Map<number, NearOrigin>;
  /** Feed lines not yet taken. */
  lines: FeedLine[];
  /** The acknowledgements not yet told, in the order the inputs came, EACH WITH THE NUMBER OF THE BATCH THAT HOLDS ITS JOURNAL ROW (`take`). */
  acks: (AppliedInput & { batch: number })[];
  /** The inputs that were told queued and are never applied, not yet handed out (`dropped`). */
  dropped: DroppedInput[];
  marginMs: number | null;
  /** What the island said to the session and it has not taken (its events, a fate, the range's clearing), each with its place in the host's sequence. */
  said: Said[];
  durableTick: number;
  /** The last batch the store had made durable when the session was last told a durable tick (`IslandStream.durable`). */
  durableBatch: number;
  /** The count of the session's takes (`StreamPlace.pass`). */
  pass: number;
  /** The pilot's vessel when the session was last handed its island (`IslandStream.watched`: a vessel that is GONE leaves its pilot watching, one the pilot left does not). */
  vesselId: string | null;
}

/** A message of part 3 as it was worded, and the batch that holds the decision it states (`Universe.writeSeq` then); null: there was nothing to tell (no clock). */
interface Standing {
  batch: number;
  message: ServerMessage | null;
}

/** What is kept for a session of what the DIRECTORY decided and of its documents. */
interface DecidedFeed {
  /** What the directory decided for the session and it has not been told, each with its place in the host's sequence and the batch that holds the decision. */
  queue: Said[];
  /**
   * PART 3: of the own clock's message, the live clock's and the prompts, each
   * worded where the decision that changed it was told, with the batch that holds that decision, since the last
   * one that was told; oldest first, one a batch (`DirectoryDocuments.stand`).
   */
  ownClock: Standing[];
  liveClock: Standing[];
  prompts: Standing[];
  relevantSeq: number;
  relevantSent: Map<string, number> | null;
  /** The count of the takes that were told no pass (`StreamPlace.pass`: a session nobody takes an island's stream for). */
  pass: number;
}

/** How a `HostMessages` assembles its stream, where a gateway decides it. */
export interface MessagesOptions {
  /**
   * NO POSE OF A MEMBER WHOSE OUTCOME IS DUE (`statesPose`, builder F11's 0bc1b4dd). ON BY DEFAULT (the lead's
   * word of 2026-12-03 on the contact stream; it was an option that was off, request universe-directory-23,
   * while an outcome was a whole member that could wait a second in the session layer's downstream budget: a
   * pose withheld that long put a wreck's piece back by 13 to 24 m when its outcome arrived). THE RULE BELONGS
   * WITH THE ISLAND'S COMPACT OUTCOMES (contact-docking's 319117c1, 3f1934ea: a break-up's first second is state
   * forms, not whole members, and they leave within a few ticks of the touch): a pose withheld for those ticks
   * is right, and one stated in them is what a predicting client refuses and asks its island again for. A
   * gateway that still sends whole members under a budget states `false`.
   */
  withholdDuePoses?: boolean;
  /**
   * A pilot whose ship ended goes on watching its island (`IslandStream.watched`, `followOut`). On by default; a gateway
   * whose receiver cannot hold a replica without its own ship states `false`, and is handed nothing from the pass in
   * which the ship is gone.
   */
  followOut?: boolean;
  /**
   * PROTOCOL 10's CARRIER (request universe-directory-43 and its amendment; the lead's decision on request
   * universe-directory-6): EVERY INPUT THE ISLAND TAKES of a kind `carriedByInput` names goes to the sessions of
   * the island as the `input` operation - one island input in the island's own encoding (`encodeIslandInput`) -
   * WHEN THE ISLAND TAKES IT: one queued for a later tick when it is queued, stamped at its tick; one applied in the
   * call at the island's tick - EXACTLY ONCE to each session that holds the island's bytes from before it, never to
   * the author of a command - IN PLACE OF THE ISLAND SAID AGAIN (`UNCARRIED`). `IslandStream.inputTaken` has the
   * rule. ON BY DEFAULT SINCE F20 (resolved by the client's builder 15 in 9ba228f2: its
   * harness flies this stream and carries nothing over it; server-persistence-20: the shard states true): false is
   * the stream of protocol 9 (the island said again for each, `UNCARRIED_BEFORE_PROTOCOL_10`), for a receiver that
   * does not read the operation - a gateway that feeds one states it.
   */
  carryInputs?: boolean;
}

/**
 * How an `IslandStream` is made where the host stands: how it assembles its stream, and WHERE THE DIRECTORY'S SIDE
 * HEARS WHAT THE HOST TOLD THAT IS THE DIRECTORY'S TO WORD.
 */
export interface StreamOptions extends MessagesOptions {
  /**
   * The host has carried out an effect the directory decided FOR A SESSION (its clock, a seat, a prompt, a
   * notice, an offer, a pad released, the launch queue, a seat result) and says so: the stream hands it on, AT
   * THE MOMENT IT IS TOLD AND WITH ITS PLACE IN THE HOST'S SEQUENCE (`StreamPlace.at`), to whatever stands
   * beside the directory (`DirectoryDocuments.effect`). In one isolate that is a call; where the host stands in
   * a worker it is an exchange the host waits for (a synchronous point of its sequence: the directory's records
   * are then what they were when the effect was told).
   */
  told: (effect: Effect, at: number) => void;
}

/**
 * THE ISLAND'S STREAM, WHERE THE HOST STANDS: listens to a host
 * (`host.taps`) and assembles, per session, what it must be sent OF ITS ISLAND since the last `take`, in order:
 * the acknowledgements of its inputs, the island's events, `islandEnter` or the operations and the control
 * frames; and, when the gateway asks, the key, a delta, the slow part state, the near tier, the durable tick,
 * the feed's lines without their callsigns. IT REACHES THE HOST AND ITS PORT AND NOTHING OF THE DIRECTORY
 * (`this.port` is `host.u`: the records as a host reads them; the batch number, the
 * durable number and the two times of `DIRECTORY_PORT_STREAM`), so it is made where the host is made. What the
 * directory decided for a session is not its to word: it says where it was told (`StreamOptions.told`).
 *
 * The policy of WHEN to send keys, deltas and the view models (their rates and the downstream budget) is the
 * gateway's: it asks `key`, `delta`, `slow`, `near` when it wants them.
 */
export class IslandStream implements HostListener {
  private readonly logs = new Map<string, IslandLog>();
  private readonly feeds = new Map<string, StreamFeed>();

  /** `MessagesOptions.withholdDuePoses`. */
  private readonly withholdDuePoses: boolean;
  /** `MessagesOptions.followOut`. */
  private readonly followsOut: boolean;
  /** `MessagesOptions.carryInputs`. */
  private readonly carriesInputs: boolean;
  /** The author of every carried command in a log (`inputTaken`): she is not handed her own (`handed`). */
  private readonly commandAuthors = new WeakMap<IslandOpMessage, string>();
  /** `StreamOptions.told`. */
  private readonly told: (effect: Effect, at: number) => void;
  /**
   * THE HOST'S SEQUENCE (`StreamPlace.at`): a number for everything the host said that a session is told in the
   * order it was said, taken as it is said: an event of an island for a pilot aboard, a fate for an owner, the
   * range's clearing, and every effect that is handed to the directory's side (`told`).
   */
  private sequence = 0;

  constructor(
    readonly host: UniverseHost,
    options: StreamOptions,
  ) {
    this.withholdDuePoses = options.withholdDuePoses ?? true;
    this.followsOut = options.followOut ?? true;
    this.carriesInputs = options.carryInputs ?? true;
    this.told = options.told;
    host.taps.push(this);
  }

  /** The host's own port (./port.ts): the stream's one handle on the directory. */
  private get port(): DirectoryPort {
    return this.host.u;
  }

  /** True while what was decided so far is not durable: the batch that holds it (the next one, when writes are pending) is beyond the store's durable number (`provisionalNow`, where the host stands). */
  private get provisional(): boolean {
    return this.port.durableSeq < this.port.writeSeq;
  }

  private log(islandId: string): IslandLog {
    let l = this.logs.get(islandId);
    if (!l) this.logs.set(islandId, (l = { ops: new Trail(), controls: new Trail(), uncarried: new Trail(), pending: [], written: [], durableTick: -1, rowBatch: 0, rowTick: -1, whole: { tick: -1, ids: [] }, closed: false, run: null }));
    return l;
  }

  /** Somebody takes what is kept for this pilot. A goal has nobody who reads: nothing is ever kept for one. */
  private reads(who: PrincipalId): boolean {
    return this.port.pilots.get(who)?.kind === 'session';
  }

  private feed(accountId: string): StreamFeed {
    let f = this.feeds.get(accountId);
    if (!f) this.feeds.set(accountId, (f = { islandId: null, epoch: 0, opCursor: 0, controlCursor: 0, uncarriedCursor: 0, resync: false, enters: new Map(), slowSent: new Map(), slowCursor: 0, nearOrigins: new Map(), lines: [], acks: [], dropped: [], marginMs: null, said: [], durableTick: -1, durableBatch: 0, pass: 0, vesselId: null }));
    return f;
  }

  private feedSeq = 0;
  /** The lines nobody has taken yet (`takeNews`), the newest `NEWS_KEPT`. */
  private readonly news: FeedLine[] = [];

  /** The last input row the host journaled, with the number of the batch that holds it (`journal`, `inputApplied`). */
  private journaled: { accountId: string; seq: number; batch: number } | null = null;

  /** Something the host said that a session is told in the order it was said (`sequence`). NOT HELD for a batch: 15.1 lets at most one batch of flight be flown again after a crash, and an event says `provisional` while that can still happen. */
  private say(accountId: string, message: ServerMessage): void {
    this.feed(accountId).said.push({ at: ++this.sequence, batch: 0, message });
  }

  /**
   * The session's replica is not the server's island any more (the client found a pose out of tolerance, or
   * resumed, or its page is another one): its next `take` holds the island, and the near tier's origins are said again.
   */
  resync(accountId: string): void {
    const f = this.feed(accountId);
    f.resync = true;
    f.nearOrigins.clear();
  }

  /** How often a session was sent an island, by reason (a gateway's count; the test of the rule of a replica). */
  entersOf(accountId: string): ReadonlyMap<EnterReason, number> {
    return this.feed(accountId).enters;
  }

  /** The sessions that follow an island: the pilots aboard its vessels, and those who watch it. */
  private aboard(islandId: string): string[] {
    const rec = this.port.islands.get(islandId);
    if (!rec) return [];
    const out: string[] = [];
    for (const p of this.port.pilots.values()) if (p.kind === 'session' && (p.vesselId !== null ? rec.vessels.has(p.vesselId) : this.watched(p.accountId) === islandId)) out.push(p.accountId);
    return out.sort();
  }

  // ------------------------------------------------------------------------------------ what the host says

  ops(islandId: string, ops: readonly AppliedOp[]): void {
    const h = this.host.islands.get(islandId);
    if (!h) return;
    const l = this.log(islandId);
    for (const op of ops) {
      l.ops.push(islandOpOf(this.host, islandId, op, ++h.opSeq));
      // (The members an operation of the latest stamp sent whole: no key and no delta of that tick states their pose, `statesPose`.)
      if (op.body.op !== 'outcome' && op.body.op !== 'replace') continue;
      if (l.whole.tick !== op.tick) l.whole = { tick: op.tick, ids: [] };
      l.whole.ids.push(op.vesselId);
    }
  }

  /** True when an operation stamped with the island's tick sent the member whole (`IslandLog.whole`); null when none did. */
  private sentWhole(islandId: string): ((vesselId: string) => boolean) | null {
    const h = this.host.islands.get(islandId);
    const l = this.logs.get(islandId);
    if (!h || !l || l.whole.tick !== h.island.tick) return null;
    const ids = l.whole.ids;
    return (vesselId) => ids.includes(vesselId);
  }

  /**
   * Every call that changes an island, as the host writes it, BEFORE the call is made. A step and a rails advance
   * are the replica's own; the margins are derived at control ticks on both sides. A member the host takes out
   * is a `remove` operation at the island's tick. A pilot's input is its own acknowledgement and, for the
   * others aboard, a control frame or the island's event. Everything else has no carrier (`UNCARRIED`).
   */
  journal(islandId: string, row: JournalRow): void {
    // THE BATCH OF AN INPUT'S ROW: the host has just written the row ahead, into the batch that is made next. (Not
    // read when the input is acknowledged, a few lines later in the host: applying it may have made that batch.)
    if (row.kind === 'input') {
      const input = row.input as IslandInput;
      this.journaled = { accountId: input.accountId, seq: input.seq, batch: this.port.writeSeq };
    }
    // (A CALL MADE WHERE THE ISLAND STANDS, with the batch that will hold its row: `IslandLog.rowBatch`. The steps and
    // the rails advances are the ticks themselves, whose batch `advanced` records.)
    if (row.kind !== 'step' && row.kind !== 'advance' && row.kind !== 'margins' && row.kind !== 'refused') {
      const at = this.log(islandId);
      at.rowBatch = this.port.writeSeq;
      at.rowTick = row.tick;
    }
    // (A pose correction is the island's own `pose` operation: it comes with the operations of its next report.)
    if (row.kind === 'step' || row.kind === 'advance' || row.kind === 'margins' || row.kind === 'pose' || row.kind === 'refused') return;
    const h = this.host.islands.get(islandId);
    if (!h) return;
    const l = this.log(islandId);
    this.seen(l, h.island);
    if (row.kind === 'remove') {
      const gone = row.input as { vesselId: string; reason?: 'left' | 'removed' };
      const m = h.island.member(gone.vesselId);
      if (m) l.ops.push(islandOpOf(this.host, islandId, { tick: h.island.tick, vesselId: gone.vesselId, body: { op: 'remove', slot: m.slot, reason: gone.reason ?? 'left' }, checksum: null }, ++h.opSeq));
      return;
    }
    if (row.kind !== 'input') {
      if (row.kind === 'add') l.uncarried.push({ what: 'add', author: null });
      return;
    }
    const input = row.input as IslandInput;
    const word = h.island.wordOf(input);
    if (inFrames(word)) {
      // Applied in the call that follows (the island stands at its tick), or queued for a later one. EITHER WAY THE
      // WATCHERS ARE TOLD NOW what it leaves at the tick it is applied at (`foretell`). (The helm's four are carried
      // besides, as the island applies them: `inputTaken`.)
      const m = memberOf(h.island, input.accountId);
      if (!m) return;
      const vesselId = m.vessel.id;
      const now = input.tick <= h.island.tick;
      const before = wireControlsOf(h.island, m);
      l.pending.push({ tick: now ? h.island.tick : input.tick, vesselId, author: input.accountId, slot: m.slot, queued: !now, input, after: before, changes: false, told: null });
      this.foretell(l, h.island, vesselId);
      return;
    }
    // A stage and the legs are told by the island's own events, at the tick they are applied at.
    if (word?.kind === 'command' && (word.command.kind === 'stage' || word.command.kind === 'legs')) return;
    // PROTOCOL 10: the input goes as the `input` operation when the island has taken it (`inputTaken`).
    if (this.carriesInputs) return;
    if (input.kind === 'act') l.uncarried.push({ what: word?.kind === 'command' && word.command.kind === 'abort' ? 'command abort' : 'command lights', author: input.accountId });
    else l.uncarried.push({ what: `input ${input.kind}`, author: null });
  }

  /**
   * THE `input` OPERATION (protocol 10; request universe-directory-43 with its amendments A to D of 2026-12-08; the
   * lead's law for builder F19): A SESSION THAT IS GIVEN AN ISLAND'S BYTES AT ONE TICK IS HANDED, FROM THEN ON, EVERY
   * INPUT THE ISLAND TAKES THAT THOSE BYTES DO NOT HOLD (of a kind `carriedByInput` names), EXACTLY ONCE, WITH ITS
   * STAMP - in place of the island said again. Told by the host right after the island's call on an input it journaled
   * (`HostListener.inputTaken`), before anything the call made is told, the input goes into the island's log NOW:
   *  - TAKEN INTO THE QUEUE (stamped after the island's tick; amendment D): CARRIED WHEN IT IS QUEUED, stamped at its
   *    own tick, so that it reaches a replica before its tick whenever its lead is longer than the trip. A replica gives
   *    it to its own island's queue, which applies it at its tick in the canonical order as the server's does
   *    (amendment B: the island's order within a stamp is the island's own, from the queue both hold).
   *  - APPLIED IN THE CALL (the input's tick at or before the island's): stamped at the island's tick - the input
   *    restamped there when it came late (the bytes are the input as applied) - before every operation the call made.
   *    The island applied with it whatever was queued for its tick; those inputs were carried when they were queued.
   *    One the island refused changed nothing and is not carried.
   *  - NOT HANDED (`handed`): to the author of a command (her replica applies her own, acknowledged). A session sent
   *    the island after the queueing holds the input in the island's queue and its cursor is past the operation.
   *    A destruct is never carried: its `destroy` operation is.
   */
  inputTaken(islandId: string, input: IslandInput, receipt: InputReceipt): void {
    if (!this.carriesInputs || !receipt.accepted) return;
    const h = this.host.islands.get(islandId);
    if (!h || !carriedByInput(h.island, input)) return;
    const l = this.log(islandId);
    const tick = Math.max(input.tick, h.island.tick);
    const applied: IslandInput = input.tick === tick ? input : { ...input, tick };
    const vesselId = 'vesselId' in applied ? applied.vesselId : applied.kind === 'act' || applied.kind === 'exit' ? (receipt.outcome?.vesselId ?? receipt.left ?? memberOf(h.island, applied.accountId)?.vessel.id ?? '') : '';
    // THE ROUTE (protocol 11, `ahead`; request lead-25, universe-directory-49 A): the stamp less the tick the island stood at
    // when it took the input. The host tells this right after the island's `applyInput` (`UniverseHost.giveInput`), which
    // moves no island: so 0 for an input taken in the call (a late one restamped at the island's tick among them) and the
    // queue's lead for a queued one. THE ONE SENDER of an `input` operation (the codec, the shard and the session layer
    // carry it as it is; tests/universe/input-carrier.test.ts 'THE ROUTE STATED').
    const message: IslandOpMessage = { type: 'islandOp', island: islandNumber(islandId), epoch: this.port.islands.get(islandId)?.epoch ?? 0, tick, seq: ++h.opSeq, vesselId, body: { op: 'input', input: encodeIslandInput(applied), ahead: tick - h.island.tick }, checksum: null };
    l.ops.push(message);
    if (input.kind === 'act') this.commandAuthors.set(message, input.accountId);
  }

  /**
   * A WATCHER IS TOLD OF ANOTHER PILOT'S INPUT WHEN IT IS JOURNALED
   * (the near tier "with inputs"): the control state each pending input of a vessel leaves, at the tick it is
   * applied at, is worked out from the state the island holds now and the inputs before it (`controlsAfter`, in
   * the order the island applies them: by tick, and within a tick as its one helm gave them), and every state
   * that is another than the one before it, or than what was told for that input before, goes into the control
   * frames. An input stamped ahead is therefore told one input margin before the island stands at its tick (a
   * watcher that predicts ahead of the server no longer draws the other craft without the input until the input
   * has been applied and has come back: 250 ms at a 150 ms round trip, 1.25 mm at 0.04 m/s^2). One given where
   * the island stands is told in the same call, as before. What was foretold is checked against the island when
   * the input has been applied (`seen`).
   */
  private foretell(l: IslandLog, island: Island, vesselId: string): void {
    const m = island.member(vesselId);
    if (!m) return;
    let state = wireControlsOf(island, m);
    // (Stable: the inputs of one tick in the order they were journaled, which is the order of their helm's numbers.)
    const mine = l.pending.filter((p) => p.vesselId === vesselId).sort((a, b) => a.tick - b.tick);
    // (A state that is told AGAIN, because an input stamped for an earlier tick came after it, is followed by every
    // state after it once more: a receiver applies the states of one tick in the order they arrive.)
    let again = false;
    for (const p of mine) {
      const next = controlsAfter(island, m, state, p.input);
      p.changes = !sameControls(next, state);
      p.after = next;
      if (p.told !== null ? again || !sameControls(p.told, next) : p.changes) {
        if (p.told !== null) again = true;
        l.controls.push({ tick: p.tick, vesselId, slot: p.slot, author: p.author, controls: next });
        p.told = next;
      }
      state = next;
    }
  }

  /**
   * What the pending inputs of an island did, read off the island as it stands. APPLIED: an input given where the
   * island stood (in the host's call that followed its row), whatever was queued for that tick or an earlier one
   * when it was (the island applies the due inputs together), and a queued one whose tick the island has left
   * (it is applied at the head of the advance that leaves it). WHAT WAS FORETOLD IS THE ISLAND'S, OR THE WATCHERS
   * ARE SENT THE ISLAND: the state of each vessel after the last of its applied inputs is what `foretell` said,
   * at the slot its frames named; where it is not (a member order that moved between the row and the tick, an
   * input the island refused for a reason that arose in between) the call has no carrier (`input unplaced`).
   */
  private seen(l: IslandLog, island: Island): void {
    if (l.pending.length === 0) return;
    let given = -1;
    for (let i = 0; i < l.pending.length; i++) if (!l.pending[i]!.queued) given = i;
    const left: PendingInput[] = [];
    const last = new Map<string, PendingInput>();
    for (let i = 0; i < l.pending.length; i++) {
      const p = l.pending[i]!;
      const applied = island.tick > p.tick || !p.queued || (i < given && p.tick <= l.pending[given]!.tick);
      if (!applied) {
        left.push(p);
        continue;
      }
      const held = last.get(p.vesselId);
      if (!held || held.tick <= p.tick) last.set(p.vesselId, p);
      // (With the rule `frame.early` off: a queued input is told here, when it has been applied.)
      if (p.told === null && p.changes) l.controls.push({ tick: p.tick, vesselId: p.vesselId, slot: p.slot, author: p.author, controls: p.after });
    }
    l.pending = left;
    for (const [vesselId, p] of last) {
      const m = island.member(vesselId);
      // (A member that is gone went by an operation of its own.)
      if (!m) continue;
      if ((m.slot !== p.slot || !sameControls(wireControlsOf(island, m), p.after))) l.uncarried.push({ what: 'input unplaced', author: null });
      // What is still to come of this vessel stands on the state the island holds now.
      if (left.some((x) => x.vesselId === vesselId)) this.foretell(l, island, vesselId);
    }
  }

  /**
   * The control state a key or a delta states for a member AT THE ISLAND'S TICK: with the inputs queued for that
   * tick, which the island applies before it steps from it (a replica that stands there steps with them too, and
   * a frame of such an input, told when it was journaled, says the same state for the same tick).
   */
  private controlsAt(l: IslandLog, island: Island, m: IslandMember): WireControlState {
    let out: WireControlState | null = null;
    for (const p of l.pending) if (p.queued && p.vesselId === m.vessel.id && p.tick <= island.tick) out = p.after;
    return out ?? wireControlsOf(island, m);
  }

  inputApplied(accountId: string, islandId: string, seq: number, stampTick: number, appliedTick: number, fate: InputFate): void {
    if (!this.reads(accountId)) {
      const taken = fate === 'atOnce' || fate === 'queued' ? this.host.islands.get(islandId) : undefined;
      if (taken) this.seen(this.log(islandId), taken.island);
      return;
    }
    const f = this.feed(accountId);
    // WHAT WAS NEVER APPLIED IS NOT ACKNOWLEDGED. An input the island
    // refused is not told "applied"; one that was queued and whose vessel left before its tick has its waiting
    // acknowledgement withdrawn and is handed to the session layer (`dropped`), which tells the client in the
    // client's own numbers: `inputDropped { reason: 'refused' }` for a lever sample, a `commandResult` that is
    // not ok for a command.
    if (fate === 'refused') return;
    if (fate === 'dropped') {
      f.acks = f.acks.filter((a) => a.seq !== seq);
      f.dropped.push({ seq, stampTick, tick: appliedTick });
      return;
    }
    // (The batch of its journal row, as `journal` saw the host write it; a host that told of no row: the next batch.)
    const row = this.journaled;
    f.acks.push({ seq, stampTick, appliedTick, ...(fate === 'atOnce' ? { atOnce: true } : {}), batch: row && row.accountId === accountId && row.seq === seq ? row.batch : this.port.writeSeq });
    const applied = this.host.islands.get(islandId);
    if (applied) this.seen(this.log(islandId), applied.island);
    const h = this.host.islands.get(islandId);
    const clock = h ? this.port.clocks.get(h.clockId) : null;
    const at = clock ? upMsAtTick(clock, stampTick) : null;
    f.marginMs = at === null ? f.marginMs : at - this.port.up;
  }

  events(source: { islandId: string | null; clockId: string; bodyId: string; tick: number; wrecked?: ReadonlySet<string> }, events: readonly SimEvent[]): void {
    // An island's event is provisional until the island is durable up to its tick (the batch of that control tick
    // is written after the step that made the event); an event of the directory's own, while writes are pending.
    // AND UNTIL THE CALL THAT MADE IT IS DURABLE (the lead's word of 2026-12-03: what is told before it is durable
    // says so, or an event that is rolled back is a silent reversal by construction). A command applied where the
    // island stands, and a directory input, make their events at a tick the store may hold already, while their
    // own journal row is in a batch that is not durable: the flag read the tick alone and said nothing.
    const l = source.islandId !== null ? this.log(source.islandId) : null;
    const provisional = l !== null ? source.tick > this.durableTickOf(l) || l.rowBatch > this.port.durableSeq : this.provisional;
    const to = source.islandId !== null ? this.aboard(source.islandId) : [...(this.port.clocks.get(source.clockId)?.members.keys() ?? [])].filter((id) => this.reads(id)).sort();
    const epoch = source.islandId !== null ? this.port.islands.get(source.islandId)?.epoch ?? 0 : 0;
    // (A stage and the legs are a helm's commands: their event says the tick the command was applied at, which a
    // replica of another session applies it at. Every other event has the tick its advance ended at.)
    const tickOf = (e: SimEvent): number => (source.islandId !== null && (e.type === 'stageFired' || e.type === 'legsToggled') ? Math.round(e.ut * TPS) : source.tick);
    for (const accountId of to) for (const e of events) this.say(accountId, eventMessageOf(e, tickOf(e), epoch, provisional));
    // (Who the island's own event told of a removal: the fate of that vessel, which follows, does not tell them again.)
    if (source.islandId !== null && to.length > 0) {
      for (const e of events) {
        if (e.type !== 'vesselRemoved') continue;
        this.removalTold.set(e.vesselId, new Set(to));
        // (A removal whose fate never comes is forgotten with the oldest: an id is never used again.)
        if (this.removalTold.size > 256) this.removalTold.delete(this.removalTold.keys().next().value!);
      }
    }
    // The feed ticker and the ops log: a line for what the feed tells of, to the same pilots, with the same flag.
    // (Worded, numbered and dated here; the callsigns of the owners are the directory's to state: `FeedLine`.)
    const ended = new Set([...(source.wrecked ?? []), ...events.flatMap((e) => (e.type === 'vesselRemoved' ? [e.vesselId] : []))]);
    for (const e of events) {
      // (A ship that did not survive its touchdown did not land: its end is the line.)
      if ((e.type === 'touchdown' || e.type === 'splash') && ended.has(e.vesselId)) continue;
      const line = feedLineOf(this.port, e);
      if (!line) continue;
      const ownerIds = new Set<string>();
      for (const id of line.vesselIds) for (const c of this.port.vessels.get(id)?.crafts ?? []) if (c.ownerId !== null) ownerIds.add(c.ownerId);
      this.line(to, source.tick, line.kind, line.text, line.vesselIds, [...ownerIds], provisional);
    }
  }

  /** A line of the feed: to the sessions of `to`, and to the public's ticker whoever is there to see it. */
  private line(to: Iterable<string>, tick: number, kind: FeedEvent['kind'], text: string, vesselIds: readonly string[], ownerIds: string[], provisional: boolean): void {
    const { callsigns: _none, ...worded } = feedEventOf(++this.feedSeq, this.port.wall, tick, kind, text, vesselIds, [], provisional);
    const event: FeedLine = { ...worded, ownerIds };
    for (const accountId of to) this.feed(accountId).lines.push(event);
    this.news.push(event);
    if (this.news.length > NEWS_KEPT) this.news.shift();
  }

  /** Every line of the feed since the last call, oldest first, whoever was told of it. */
  takeNews(): FeedLine[] {
    return this.news.splice(0);
  }

  advanced(islandId: string, report?: AdvanceReport): void {
    // The write-ahead batch of a control tick: which batch holds the island up to this tick.
    const h = this.host.islands.get(islandId);
    if (!h) return;
    const l = this.log(islandId);
    this.seen(l, h.island);
    const seq = this.port.writeSeq;
    const last = l.written[l.written.length - 1];
    if (last && last.seq === seq) last.tick = h.island.tick;
    else l.written.push({ seq, tick: h.island.tick });
    if (report?.stepped) this.stepped(islandId, h, l, report.stepped.first, report.stepped.count);
    // (An island nobody follows - a goal flies in it alone - says nothing that is ever read: who comes is sent the island.)
    if (this.followed(islandId)) return;
    this.durableTickOf(l);
    this.trim(islandId, l);
  }

  /**
   * THE STREAM CARRIES THE STEP SCHEDULE (protocol 9; request universe-directory-38, the lead's decision of request
   * contact-docking-6: WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD). Every step a
   * recording island made (`AdvanceReport.stepped`) goes into the island's log as a `stepped` record, in stamp order
   * with the operations (the record is stamped at `first + count`, the tick the island stood at when the run was
   * complete; the operations of the advance are in the log before it), to every session that holds the island, as
   * every operation is: reliable, never superseded (its `seq` is the island's operation count as it stands). A STEP
   * THAT FOLLOWS THE OPEN RUN JOINS IT (one record while the island integrates between two sends): the open run is the last record of the log, ends where the step begins,
   * is of the island's epoch, and no session has been handed it; else a new record begins, so A RUN STILL OPEN AT A
   * SEND IS SENT AS IT STANDS and the steps after it are another record (adjacent records are one run to a receiver:
   * src/sim/island/schedule.ts `joinRuns`). A SESSION THAT ENTERS THE ISLAND (`islandEnter`) is told the runs from the
   * tick of the island's bytes it is sent: its cursor is the log's end, so a run that began before the enter is in
   * the bytes, and the next step begins a new record, at or after that tick.
   */
  private stepped(islandId: string, h: HostedIsland, l: IslandLog, first: number, count: number): void {
    const epoch = this.port.islands.get(islandId)?.epoch ?? 0;
    const open = l.run;
    if (open !== null && open.at === l.ops.end - 1 && open.message.epoch === epoch && open.message.body.op === 'stepped' && open.message.body.first + open.message.body.count === first) {
      let handed = false;
      for (const f of this.feeds.values()) if (f.islandId === islandId && f.opCursor > open.at) handed = true;
      if (!handed) {
        const body = open.message.body;
        open.message.body = { op: 'stepped', first: body.first, count: body.count + count };
        open.message.tick = body.first + body.count + count;
        return;
      }
    }
    // (Its `seq` is the island's count of its operations as it stands, NOT ONE MORE: a record of the schedule is no
    // operation of the island, a receiver orders and counts none by it (src/client/net/replica.ts), and the count is
    // the host's state, in its `hosted` document: a stream that is or is not taken must not change what is stored.)
    const message: IslandOpMessage = { type: 'islandOp', island: islandNumber(islandId), epoch, tick: first + count, seq: h.opSeq, vesselId: '', body: { op: 'stepped', first, count }, checksum: null };
    l.ops.push(message);
    l.run = { message, at: l.ops.end - 1 };
  }

  /**
   * A REMOVAL IS TOLD TO A SESSION ONCE (13.5: "each ... event is shown once"; 17.2: an event is an edge).
   * Two paths tell of a vessel that went from an island: the island's own event, to every
   * pilot aboard the island (`events`: in the island's stream, at its epoch, in order with the operations a
   * replica applies), and the fate, to every connected owner of a craft of the vessel. A session that is both was
   * told twice. THE ISLAND'S EVENT TELLS WHOEVER IS ABOARD; THE FATE TELLS THE OWNERS WHO ARE NOT: the host says
   * the island's events before the fate, and the fate leaves out whom those told.
   */
  private readonly removalTold = new Map<string, Set<string>>();

  gone(fate: HostFate): void {
    const told = this.removalTold.get(fate.vesselId);
    this.removalTold.delete(fate.vesselId);
    const reason = fate.reason === 'destroyed' || fate.reason === 'unreadable' ? null : fate.reason;
    if (reason === null) return;
    const rec = fate.vessel;
    const owners = rec ? this.port.ownersOf(rec) : [];
    const event: SimEvent = { type: 'vesselRemoved', ut: fate.ut, vesselId: fate.vesselId, reason };
    for (const accountId of owners) {
      if (!this.reads(accountId) || told?.has(accountId)) continue;
      this.say(accountId, eventMessageOf(event, Math.round(fate.ut * TPS), 0, this.provisional));
    }
  }

  islandClosed(islandId: string): void {
    // (What the island said to its end is still to be handed to a session that follows it out: `followOut`. The log
    // goes with the last session that follows it, `letGo`.)
    const l = this.logs.get(islandId);
    if (l && this.followsOut) {
      for (const f of this.feeds.values()) {
        if (f.islandId !== islandId || f.opCursor >= l.ops.end) continue;
        l.closed = true;
        return;
      }
    }
    this.logs.delete(islandId);
  }

  /** A session no longer follows `islandId`: the log of an island that is closed goes with the last session that did. */
  private letGo(islandId: string): void {
    const l = this.logs.get(islandId);
    if (!l || !l.closed || this.followed(islandId)) return;
    this.logs.delete(islandId);
  }

  private followed(islandId: string): boolean {
    for (const f of this.feeds.values()) if (f.islandId === islandId) return true;
    return false;
  }

  /**
   * THE LAST OF A CLOSED ISLAND, for a pilot whose ship ended in it: everything it said to its end, the operation that
   * ended the ship and what followed it, in the island's order, and then nothing. (An island that lives on is watched:
   * `watched`.) Without it the pilot's replica would keep the ship and everything beside it for good.
   * True when the session was handed its island's log by this rule.
   */
  private followOut(accountId: string, f: StreamFeed, frames: SessionFrames | null, hand: (message: ServerMessage) => void): boolean {
    // (An option of the assembler, on by default: `MessagesOptions.followOut` says for whose sake a gateway states `false`.)
    if (!this.followsOut || f.islandId === null || f.vesselId === null) return false;
    const l = this.logs.get(f.islandId);
    const pilot = this.port.pilots.get(accountId);
    if (!l || !pilot || pilot.vesselId !== null) return false;
    const row = vesselOfRows(this.port.vessels, f.vesselId);
    if (row !== null && row.status !== 'tombstone') return false;
    const islandId = f.islandId;
    for (const op of l.ops.from(f.opCursor)) if (this.handed(accountId, op)) hand(op);
    const number = islandNumber(islandId);
    for (const c of l.controls.from(f.controlCursor)) {
      const frame = c.author === accountId ? null : controlFrameOf(number, c, frames);
      if (frame) hand(frame);
    }
    f.opCursor = l.ops.end;
    f.controlCursor = l.controls.end;
    f.uncarriedCursor = l.uncarried.end;
    this.trim(islandId, l);
    f.islandId = null;
    f.vesselId = null;
    this.letGo(islandId);
    return true;
  }

  /**
   * AN EFFECT THE HOST HAS CARRIED OUT. The range's clearing is the island's own (the host tells it of an island
   * it holds with both vessels in it): an event in the stream, at the island's epoch. What the directory decided
   * FOR A SESSION is the directory's to word and to hold for its batch: it is handed on where the directory
   * stands, with its place in the host's sequence (`StreamOptions.told`).
   */
  effect(e: Effect): void {
    const u = this.port;
    switch (e.kind) {
      case 'clearing': {
        // U5, "RANGE: CLEARING": told to the pilots of both vessels, each about the other.
        for (const [mine, other] of [[e.a, e.b], [e.b, e.a]] as const) {
          for (const p of u.pilotsAboard(mine)) if (p.kind === 'session') this.say(p.accountId, eventMessageOf({ type: 'rangeClearing', ut: e.tick / TPS, vesselId: mine, otherVesselId: other, active: e.on }, e.tick, u.islands.get(e.islandId)?.epoch ?? 0, this.provisional));
        }
        return;
      }
      case 'shipEnded': {
        const text = shipEndLine(e.name, e.reason);
        if (text === null) return;
        this.line([...u.pilots.keys()].filter((id) => this.reads(id)), e.tick, 'removed', text, [e.vesselId], e.ownerId !== null ? [e.ownerId] : [], this.provisional);
        return;
      }
      case 'clock':
      case 'seat':
      case 'prompt':
      case 'notice':
      case 'offer':
      case 'padReleased':
      case 'spawnQueued':
      case 'seatResult':
      case 'home':
        this.told(e, ++this.sequence);
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------------------------- what a session is sent

  /** Whether an operation of the log goes to this session: every one but a carried command of its own (`inputTaken`). */
  private handed(accountId: string, op: IslandOpMessage): boolean {
    return op.body.op !== 'input' || this.commandAuthors.get(op) !== accountId;
  }

  /** The island a session's pilot is in, as the host holds it, or watches (`watched`). */
  islandOf(accountId: string): string | null {
    const pilot = this.port.pilots.get(accountId);
    if (pilot?.vesselId == null) return this.watched(accountId);
    const rec = vesselOfRows(this.port.vessels, pilot.vesselId);
    return rec && rec.islandId !== null && this.host.islands.has(rec.islandId) ? rec.islandId : null;
  }

  /**
   * A PILOT WHOSE SHIP ENDED GOES ON WATCHING ITS ISLAND, until the pilot takes another seat, leaves (`leaves`) or the
   * island closes: a friend's ship that flew on is still in the picture, and only the server knows where it is.
   */
  private watched(accountId: string): string | null {
    const f = this.feeds.get(accountId);
    if (!this.followsOut || !f || f.islandId === null || f.vesselId === null || this.port.pilots.get(accountId)?.vesselId !== null) return null;
    const row = vesselOfRows(this.port.vessels, f.vesselId);
    return (row === null || row.status === 'tombstone') && this.host.islands.has(f.islandId) ? f.islandId : null;
  }

  /** The pilot leaves: whatever was watched is watched no more. */
  leaves(accountId: string): void {
    const f = this.feeds.get(accountId);
    if (f) f.vesselId = null;
  }

  /**
   * What one session is handed OF ITS ISLAND since the last call, each entry with its place (`StreamPlace`), in
   * order: `inputAck` (part 0); what the island said, its events (part 1, in the host's sequence); then the
   * island (part 2): `islandEnter` when the session entered one, is in another, asked, or a call was made that
   * the wire cannot carry (the island of an `islandEnter` holds everything before it in the stream); else its
   * operations and the control frames of the other pilots' inputs, against the key the gateway last pushed
   * (`frames`; a gateway takes BEFORE it makes its next key). What the directory decided for the session, its
   * clocks and its prompts are the other object's (`DirectoryDocuments.take`, told this take's `pass` and `at`).
   */
  take(accountId: string, frames: SessionFrames | null = null): StreamTake {
    const f = this.feed(accountId);
    const pass = ++f.pass;
    const entries: Placed[] = [];
    // Write, then tell: the batch of what was decided so far goes to the store before anything of it goes out.
    this.port.flush();
    const durable = this.port.durableSeq;
    // AN ACKNOWLEDGEMENT IS WRITTEN FIRST TOO (the lead's decision on review 1, finding 3). An `inputAck` promises
    // an applied tick: after a crash that input IS applied at that tick (the restored island replays its journal
    // row), or the acknowledgement was never sent. EACH IS KEPT WITH THE NUMBER OF THE BATCH THAT HOLDS ITS OWN
    // JOURNAL ROW (`inputApplied`) and leaves when THAT batch is durable,
    // as a decision of the directory does (`writtenAt`). Not when the batch just handed over is: an island under
    // thrust makes a batch at every `take`, and a store that commits a batch later than it takes it (any
    // database) would then never have made "the batch of this take" durable, and no acknowledgement would leave.
    // THE REST OF THE ISLAND'S STREAM IS NOT HELD, as 15.1 has it: operations, control frames and the island
    // itself go out at their tick (a replica applies an operation AT its tick: one that arrives after the replica
    // has left the tick is no operation any more), events flagged `provisional`. What a crash may undo of them is
    // at most the flight since the last durable batch, and every session is sent the island after a restart.
    let acked = 0;
    while (acked < f.acks.length && f.acks[acked]!.batch <= durable) acked++;
    if (acked > 0) entries.push({ place: { pass, part: 0, at: 0 }, message: inputAckOf(f.acks.splice(0, acked), f.marginMs) });
    // (What the island said is not held here. What of it follows a decision that waits for its batch waits with it where the two are joined: `DocumentsTake.heldFrom`.)
    for (const s of f.said.splice(0)) entries.push({ place: { pass, part: 1, at: s.at }, message: s.message });
    let n = 0;
    const island = (message: ServerMessage): void => void entries.push({ place: { pass, part: 2, at: n++ }, message });
    const islandId = this.islandOf(accountId);
    const h = islandId !== null ? this.host.islands.get(islandId) : null;
    if (islandId !== null && h) {
      const l = this.log(islandId);
      this.seen(l, h.island);
      const epoch = this.port.islands.get(islandId)?.epoch ?? 0;
      const uncarried = l.uncarried.from(f.uncarriedCursor).find((x) => x.author !== accountId);
      const why: EnterReason | null = f.islandId === null ? 'entered' : f.islandId !== islandId ? 'moved' : f.epoch !== epoch ? 'epoch' : f.resync ? 'asked' : uncarried ? uncarried.what : null;
      if (why !== null) {
        const enter = islandEnterOf(this.host, islandId);
        if (enter) island(enter);
        f.enters.set(why, (f.enters.get(why) ?? 0) + 1);
        const left = f.islandId;
        f.islandId = islandId;
        if (left !== null && left !== islandId) this.letGo(left);
        f.epoch = epoch;
        f.resync = false;
        // (The slow part state of the island it was sent is what the session holds.)
        f.slowSent = new Map(slowValuesOf(h.island).map((s) => [slowKey(s), s.q]));
      } else {
        for (const op of l.ops.from(f.opCursor)) if (this.handed(accountId, op)) island(op);
        const number = islandNumber(islandId);
        for (const c of l.controls.from(f.controlCursor)) {
          const frame = c.author === accountId ? null : controlFrameOf(number, c, frames);
          if (frame) island(frame);
        }
      }
      f.opCursor = l.ops.end;
      f.controlCursor = l.controls.end;
      f.uncarriedCursor = l.uncarried.end;
      this.trim(islandId, l);
      // (The vessel the session follows its island by: once it is GONE the session watches, `watched`.)
      f.vesselId = this.port.pilots.get(accountId)?.vesselId ?? f.vesselId;
    } else if (!this.followOut(accountId, f, frames, island)) {
      const left = f.islandId;
      f.islandId = null;
      f.vesselId = null;
      if (left !== null) this.letGo(left);
    }
    return { pass, at: this.sequence, entries };
  }

  /** What every session that follows the island has read is dropped. */
  private trim(islandId: string, l: IslandLog): void {
    let ops = l.ops.end;
    let controls = l.controls.end;
    let uncarried = l.uncarried.end;
    for (const f of this.feeds.values()) {
      if (f.islandId !== islandId) continue;
      ops = Math.min(ops, f.opCursor);
      controls = Math.min(controls, f.controlCursor);
      uncarried = Math.min(uncarried, f.uncarriedCursor);
    }
    l.ops.trim(ops);
    l.controls.trim(controls);
    l.uncarried.trim(uncarried);
  }

  /**
   * `durable` (the gateway sends it at 1 Hz): the tick up to which the session's island is durable, when that
   * has moved since it was last asked; null otherwise. WHAT CLEARS `provisional`: an event the session was told
   * is durable once a `durable` message that ARRIVES AFTER IT names its tick or a later one. No batch number is
   * on the wire and none is needed: the events of an advance are of ticks past the durable tick, and for an event
   * of a call made where the island stood (its tick may be one the session was told durable before, while the
   * call's row is not) the tick is NOT SAID AGAIN PAST THAT CALL while its row waits, and IS SAID AGAIN, the same
   * tick if the island has not moved, when the row is durable (`IslandLog.rowBatch`).
   */
  durable(accountId: string): DurableMessage | null {
    const f = this.feed(accountId);
    const islandId = this.islandOf(accountId);
    if (islandId === null) return null;
    const l = this.log(islandId);
    let tick = this.durableTickOf(l);
    const durable = this.port.durableSeq;
    // (A call made where the island stood whose row is not durable: the island is durable up to the tick before it.)
    if (l.rowBatch > durable) tick = Math.min(tick, l.rowTick - 1);
    // (Such a call's row became durable since this session was last told: said again, though the tick may be the same.)
    const again = l.rowBatch <= durable && l.rowBatch > f.durableBatch && l.rowTick <= Math.max(tick, f.durableTick);
    if (tick <= f.durableTick && !again) return null;
    f.durableTick = Math.max(tick, f.durableTick);
    f.durableBatch = durable;
    return durableOf(f.durableTick);
  }

  /**
   * `islandSlow` (the gateway sends it at 2 Hz): the resources and part temperatures of the session's island
   * that differ, on the wire's grids, from what the session holds, at most `limit` values a message, round
   * robin over the parts so that every one has its turn. Null when nothing changed.
   */
  slow(accountId: string, limit: number): IslandSlowMessage | null {
    const f = this.feed(accountId);
    const islandId = this.islandOf(accountId);
    const h = islandId !== null ? this.host.islands.get(islandId) : null;
    if (islandId === null || !h || f.islandId !== islandId) return null;
    const all = slowValuesOf(h.island);
    const picked: SlowValue[] = [];
    let at = all.length > 0 ? f.slowCursor % all.length : 0;
    for (let n = 0; n < all.length && picked.length < limit; n++) {
      const s = all[at]!;
      at = (at + 1) % all.length;
      if (f.slowSent.get(slowKey(s)) === s.q) continue;
      f.slowSent.set(slowKey(s), s.q);
      picked.push(s);
      f.slowCursor = at;
    }
    return picked.length > 0 ? islandSlowOf(islandId, h.island.tick, picked) : null;
  }

  /**
   * The near tier of the session (14, tier B): the vessels of the OTHER islands of its clock about its body
   * and the objects of that clock outside every island (debris in the Reduced tier, an unattended run on its
   * way), within `reach` of the pilot's vessel; each as a pose against a reference orbit the session holds for
   * its island (`nearOrigin`: the island's own where it has one, else the orbit through the first vessel seen
   * of it; sent when it is first used and when a vessel has moved further than `reach` from it).
   */
  near(accountId: string, o: NearOptions): NearTier {
    const out: NearTier = { origins: [], near: null, far: null };
    const u = this.port;
    const f = this.feed(accountId);
    const pilot = u.pilots.get(accountId);
    const islandId = this.islandOf(accountId);
    const h = islandId !== null ? this.host.islands.get(islandId) : null;
    const mine = h && pilot && pilot.vesselId !== null ? h.island.member(pilot.vesselId) : null;
    if (!h || !mine) return out;
    // AT THE TICK OF THE SESSION'S CLOCK: an island that rests (`UniverseHost.rests`) stands at the tick of its last
    // landing, and what its session draws of the others is where each is NOW (its own craft from its conic, the
    // others from theirs, a craft that is being integrated from its island, which stands at the clock).
    const clock = u.clocks.get(h.clockId);
    const tick = Math.max(h.island.tick, clock ? u.tickOf(clock) : h.island.tick);
    // (WHERE EACH IS AT THAT TICK, `memberShownAt`: a member its island integrates is carried on from the island's
    // tick along its own conic. An island whose engine has just stopped rests, and its member has no conic yet:
    // request universe-directory-19.)
    const me = this.host.memberShownAt(h, mine, tick);
    const bodyId = h.island.bodyId;
    const mu = u.system.body(bodyId).mu;
    const near: NearVessel[] = [];
    const far: NearVessel[] = [];
    const used = new Set<number>();
    // (The tier's numbers are the rules' unless the caller states one for this session: `NearOptions`.)
    const limits = u.rules.limits;
    const reach = o.reach ?? limits.nearReach;
    const nearBand = o.nearBand ?? limits.nearBand;
    const warmTau = o.warmTau ?? limits.nearWarmTau;
    // (A ship with a pilot and the target are followed wherever they are about the body: a rendezvous begins an orbit apart.)
    const farDue = o.far !== false;
    /** Where a reference orbit is at this tick: most of a crowd shares one. */
    const origins = new Map<NearOrigin, { r: Vec3; v: Vec3 }>();
    const originAt = (origin: NearOrigin): { r: Vec3; v: Vec3 } => {
      let at = origins.get(origin);
      if (!at) origins.set(origin, (at = origin.tick === tick ? { r: origin.r, v: origin.v } : propagate(makeOrbit(bodyId, mu, origin.r, origin.v, origin.tick / TPS), tick / TPS)));
      return at;
    };
    const place = (island: number, own: NearOrigin | null, vessel: Vessel, s: { r: Vec3; v: Vec3; q?: Quat }, controls: WireControlState | null, piloted: boolean, resting = false): void => {
      const distance = v3.dist(s.r, me.r);
      if (distance > reach && !piloted && vessel.id !== pilot!.target) return;
      const coarse = distance > nearBand;
      if (coarse && !farDue) return;
      let origin = own ?? f.nearOrigins.get(island) ?? null;
      let at = origin && origin.bodyId === bodyId ? originAt(origin) : null;
      if (!origin || !at || (own === null && v3.dist(s.r, at.r) > reach)) {
        origin = { bodyId, tick, r: { ...s.r }, v: { ...s.v } };
        at = { r: origin.r, v: origin.v };
      }
      const held = f.nearOrigins.get(island);
      if (!held || held.bodyId !== origin.bodyId || held.tick !== origin.tick || v3.dist(held.r, origin.r) !== 0 || v3.dist(held.v, origin.v) !== 0) {
        f.nearOrigins.set(island, origin);
        out.origins.push({ type: 'nearOrigin', island, bodyId, tick: origin.tick, r: { ...origin.r }, v: { ...origin.v } });
      }
      used.add(island);
      (coarse || resting ? far : near).push(nearVesselOf(vessel, island, s, at, coarse, controls, o.attitude));
    };
    for (const other of this.host.islands.values()) {
      if (other.id === h.id || other.clockId !== h.clockId || other.island.bodyId !== bodyId) continue;
      const tau = this.host.factsOf(other.id)?.tau ?? null;
      const warm = tau !== null && tau <= warmTau;
      const ref = other.island.reference;
      const own: NearOrigin | null = ref ? { bodyId, tick: ref.tick, r: ref.r0, v: ref.v0 } : null;
      // (Each member where it IS at this session's tick: an island that rests stands at the tick of its last landing.)
      for (const m of other.island.members) place(islandNumber(other.id), own, m.vessel, this.host.memberShownAt(other, m, tick), warm && m.pilot !== null ? wireControlsOf(other.island, m) : null, m.pilot !== null);
    }
    const outside = this.host.far(h.clockId);
    // WHAT RESTS IS STATED AT THE FAR BAND'S RATE HOWEVER NEAR IT STANDS, on the grid of its distance: it does not move
    // between two samples. (What stands within reach, and what is followed wherever it is.)
    const shown = new Set<FarObject>();
    const followed = farDue ? [pilot!.target, ...(clock?.vessels ?? [])] : [];
    for (const id of [...(farDue ? u.resting.near(bodyId, me.r, tick, reach + 2 * u.resting.widestOn(bodyId)) : []), ...followed]) {
      const obj = id !== null ? outside.find(id) : null;
      if (obj?.resting) shown.add(obj);
    }
    for (const obj of shown.size > 0 ? [...outside.moving, ...shown].sort((a, b) => a.order - b.order) : outside.moving) {
      if (obj.removed || obj.bodyId !== bodyId) continue;
      // (On its conic at this tick, wherever the far set last brought it to.)
      place(farSetNumber(h.clockId), null, obj.vessel, this.host.farStateAt(outside, obj, tick), null, u.pilotsAboard(obj.vessel.id).length > 0, obj.resting);
    }
    // (Which orbits are still used is known when both bands were looked at.)
    if (farDue) for (const island of [...f.nearOrigins.keys()]) if (!used.has(island)) f.nearOrigins.delete(island);
    if (near.length > 0) out.near = { type: 'near', band: 'near', tick, vessels: near };
    if (far.length > 0) out.far = { type: 'near', band: 'far', tick, vessels: far };
    return out;
  }

  /**
   * The pilot's inputs that were answered "queued" and are never applied, since the last call,
   * in the HOST's numbers (`UniverseHost.input`'s `seq`, as `inputAck` out of
   * `take`): whoever holds the wire session tells its client in the client's numbers. Not a message of `take`:
   * the wire's `inputDropped` names the client's sample numbers, which the universe does not know.
   */
  dropped(accountId: string): DroppedInput[] {
    const f = this.feeds.get(accountId);
    if (!f || f.dropped.length === 0) return [];
    const out = f.dropped;
    f.dropped = [];
    return out;
  }

  /** The lines of the feed ticker and the ops log since the last call, oldest first, as the stream makes them (`FeedLine`: `DirectoryDocuments.feed` states the callsigns and makes the `feed` message). */
  feedOf(accountId: string): FeedLine[] {
    const f = this.feed(accountId);
    if (f.lines.length === 0) return [];
    const lines = f.lines;
    f.lines = [];
    return lines;
  }

  /** What is durable of an island: the last tick whose batch the store has made durable. */
  private durableTickOf(l: IslandLog): number {
    const durable = this.port.durableSeq;
    for (const w of l.written) if (w.seq <= durable && w.tick > l.durableTick) l.durableTick = w.tick;
    // (A call made where the island stood whose row is durable: the island is durable up to that call's tick, whether or not it has advanced since.)
    if (l.rowBatch > 0 && l.rowBatch <= durable && l.rowTick > l.durableTick) l.durableTick = l.rowTick;
    l.written = l.written.filter((w) => w.seq > durable);
    return l.durableTick;
  }

  /**
   * The key of the session's island now (the gateway sends one a second, and after a change of the stepped
   * members), with the session's own vessel by id and its slot in this key: the gateway tells its wire session
   * the slot (`setOwnSlot`) before it pushes the key.
   */
  key(accountId: string): SessionKey | null {
    const islandId = this.islandOf(accountId);
    if (islandId !== null && !this.operationsTaken(accountId, islandId)) return null;
    const frame = islandId !== null ? islandKeyOf(this.host, islandId, this.controlsNow(islandId), this.sentWhole(islandId), this.withholdDuePoses) : null;
    if (!frame) return null;
    const ownVesselId = this.port.pilots.get(accountId)?.vesselId ?? null;
    const at = ownVesselId !== null ? frame.vesselIds.indexOf(ownVesselId) : -1;
    return { ...frame, ownVesselId, ownSlot: at >= 0 ? frame.message.vessels[at]!.slot : null };
  }

  /** A delta of the session's island against `key`; null when a key must be sent instead, and while the session has operations of the island still to take (`operationsTaken`). */
  delta(accountId: string, key: KeyFrame, quantise: PoseQuantiser): IslandDeltaMessage | null {
    const islandId = this.islandOf(accountId);
    if (islandId !== null && !this.operationsTaken(accountId, islandId)) return null;
    return islandId !== null && islandNumber(islandId) === key.message.island ? islandDeltaOf(this.host, islandId, key, quantise, this.controlsNow(islandId), this.sentWhole(islandId), this.withholdDuePoses) : null;
  }

  /**
   * THE ORDER OF THE STREAM, STATED (builder F11, 2026-12-03; the lead's question after the pair pass): A FRAME OF
   * TICK T DESCRIBES THE ISLAND AFTER EVERY OPERATION STAMPED T OR EARLIER, AND THOSE OPERATIONS ARE HANDED TO THE
   * SESSION BEFORE THE FRAME. A key names members by their slot in the member list as it stands when the key is
   * made, that is after the `split`, `destroy`, `add` and `remove` of its tick; a session that reads a key
   * against a list one of those has still to change puts a neighbour's pose on a member (the client's reversal
   * line after contact-docking's pass, whose collisions stamp `split` and `destroy` at any tick: a piece that
   * lived three ticks was "corrected" by 45.68 m/s, the speed of the neighbour that had destroyed it). Every
   * operation is in the island's log the moment its advance reports it (`ops`), so the first half holds by
   * construction; the second was the caller's habit (`take`, then `key` or `delta`: the shard, the client's
   * harness and the suites all do) and is now the stream's: while the session has operations of its island still
   * to take, it is given no frame. True when nothing waits.
   */
  private operationsTaken(accountId: string, islandId: string): boolean {
    const f = this.feeds.get(accountId);
    const l = this.logs.get(islandId);
    return !f || !l || f.islandId !== islandId || f.opCursor >= l.ops.end;
  }

  /** The control states of an island's members for a key or a delta made now (`controlsAt`); null when the island is not held. */
  private controlsNow(islandId: string): ((m: IslandMember) => WireControlState) | null {
    const h = this.host.islands.get(islandId);
    if (!h) return null;
    const l = this.log(islandId);
    this.seen(l, h.island);
    return (m) => this.controlsAt(l, h.island, m);
  }

  /** The session is gone: what was kept for it is dropped. */
  drop(accountId: string): void {
    const f = this.feeds.get(accountId);
    this.feeds.delete(accountId);
    if (f && f.islandId !== null) this.letGo(f.islandId);
  }
}

/**
 * WHAT THE DIRECTORY DECIDED FOR A SESSION, AND ITS DOCUMENTS, WHERE THE DIRECTORY STANDS:
 * made of the `Universe` alone (it has no handle on a host). It keeps, per
 * session, what the directory decided for it, HELD FOR ITS BATCH ("write, then tell"), and hands it out with its
 * place (`take`); the clocks and the prompts; the relevant set; the callsigns of a feed line. The effects it
 * words are told it by the stream of the host that carried them out (`effect`: `StreamOptions.told`).
 */
export class DirectoryDocuments {
  private readonly feeds = new Map<string, DecidedFeed>();

  constructor(readonly universe: Universe) {}

  private feed(accountId: string): DecidedFeed {
    let f = this.feeds.get(accountId);
    if (!f) {
      // (A session is told both its clocks at its first take that may tell them: worded here, held for the batch that holds what they state.)
      const u = this.universe;
      f = { queue: [], ownClock: [{ batch: u.writeSeq, message: clockMessageOf(u, accountId, 'own') }], liveClock: [{ batch: u.writeSeq, message: clockMessageOf(u, accountId, 'live') }], prompts: [], relevantSeq: 0, relevantSent: null, pass: 0 };
      this.feeds.set(accountId, f);
    }
    return f;
  }

  /**
   * A MESSAGE OF PART 3 WAITS FOR THE BATCH THAT HELD ITS DECISION, NOT FOR THE NEWEST
   * (part 1's rule, `decided`). An effect that changes a session's clock or its prompts words
   * the message there, of the directory's records as they stand at that point of the host's sequence (everything
   * in them is in the batch `Universe.writeSeq` names then, or in one before it), and keeps it with that batch; a
   * later one of the same batch replaces it. `take` tells, of each kind, the newest whose batch is durable.
   */
  private stand(list: Standing[], message: ServerMessage | null): void {
    const batch = this.universe.writeSeq;
    if (list.length > 0 && list[list.length - 1]!.batch === batch) list[list.length - 1] = { batch, message };
    else list.push({ batch, message });
  }

  /**
   * WRITE, THEN TELL (15.1; review 1, finding 3). What the DIRECTORY decided for a session (a seat result, a
   * place in the launch queue, a notice, a pad released, an offer, its clock, a prompt) is not handed out by
   * `take` before the batch that holds the decision is durable: a crash after a player was told would
   * otherwise restore a universe in which it never happened. Each such message is kept with the number of
   * that batch (`Universe.writeSeq` when it was made); `take` stops at the first message whose batch the store
   * has not made durable. With a store that is durable when it takes a batch nothing ever waits. (The island's
   * own stream, its operations, control frames, input acknowledgements and events, is NOT held: 15.1 lets at
   * most one batch of flight be flown again after a crash, and an event says `provisional` while that can
   * still happen.)
   */
  private decided(accountId: string, at: number, message: ServerMessage): void {
    this.feed(accountId).queue.push({ at, batch: this.universe.writeSeq, message });
  }

  /**
   * AN EFFECT THE DIRECTORY DECIDED FOR A SESSION, WHICH A HOST HAS CARRIED OUT, at its place in that host's
   * sequence (`StreamOptions.told`, `StreamPlace.at`). Worded of the directory's records as they stand now: the
   * host is at the point of its sequence where it told the effect.
   */
  effect(e: Effect, at: number): void {
    const u = this.universe;
    // (A goal has nobody who reads.)
    const reads = (who: PrincipalId): boolean => u.pilots.get(who)?.kind !== 'goal';
    if ('accountId' in e && e.accountId !== null && !reads(e.accountId)) return;
    switch (e.kind) {
      case 'clock': {
        const clock = u.clocks.get(e.clockId);
        if (e.clockId === u.live.id) for (const [accountId, f] of this.feeds) this.stand(f.liveClock, clockMessageOf(u, accountId, 'live'));
        if (clock) for (const accountId of clock.members.keys()) if (reads(accountId)) this.stand(this.feed(accountId).ownClock, clockMessageOf(u, accountId, 'own'));
        return;
      }
      case 'seat':
        if (u.pilots.has(e.accountId)) this.stand(this.feed(e.accountId).ownClock, clockMessageOf(u, e.accountId, 'own'));
        return;
      case 'prompt':
        this.stand(this.feed(e.accountId).prompts, promptsOf(u, e.accountId));
        return;
      case 'notice':
        if (e.notice === 'inconsistency') return;
        for (const accountId of new Set(e.accountIds)) this.decided(accountId, at, noticeOf(e));
        return;
      case 'offer': {
        // The loser's offer by relation (U4): the event `claimLost` with the action open to this pilot.
        const pilot = u.pilots.get(e.accountId);
        if (!pilot || pilot.vesselId === null || e.vesselId === null) return;
        const clock = pilot.clockId ? u.clocks.get(pilot.clockId) : null;
        const tick = clock ? u.tickOf(clock) : u.liveTick();
        this.decided(e.accountId, at, eventMessageOf({ type: 'claimLost', ut: tick / TPS, vesselId: pilot.vesselId, otherVesselId: e.vesselId, offer: e.offers[0] ?? null }, tick, 0, false));
        return;
      }
      case 'padReleased': {
        if (e.accountId === null || !u.pilots.has(e.accountId)) return;
        const tick = u.liveTick();
        this.decided(e.accountId, at, eventMessageOf({ type: 'padReleased', ut: tick / TPS, vesselId: '', siteId: e.siteId, padId: e.padId, reason: e.reason }, tick, 0, false));
        return;
      }
      case 'spawnQueued':
        this.decided(e.accountId, at, spawnQueuedOf(u, e));
        return;
      case 'seatResult':
        this.decided(e.accountId, at, seatResultOf(e));
        return;
      default:
        return;
    }
  }

  /**
   * What the directory decided for one session and may be told now (part 1, each at its place in the host's
   * sequence), and its clocks and prompts (part 3), since the last call. `of`: THE PASS THE ISLAND'S STREAM TOOK
   * FOR THIS SESSION (`StreamTake`): its number, and the host's sequence up to which what was decided is of that
   * pass; the stream has handed the pass's batch to the store. Without it (a session nobody takes an island's
   * stream for; a directory with no host) this take hands the batch to the store itself and counts its own
   * passes. A DECISION IS NOT HANDED OUT BEFORE ITS BATCH IS DURABLE, and `heldFrom` says from which place.
   */
  take(accountId: string, of: { pass: number; at: number } | null = null): DocumentsTake {
    const u = this.universe;
    const f = this.feed(accountId);
    const pass = of ? of.pass : ++f.pass;
    const upTo = of ? of.at : Infinity;
    // Write, then tell: the batch of what was decided so far goes to the store before anything of it goes out.
    if (!of) u.flush();
    const entries: Placed[] = [];
    const durable = u.durableSeq;
    let told = 0;
    while (told < f.queue.length && f.queue[told]!.batch <= durable && f.queue[told]!.at <= upTo) told++;
    for (const s of f.queue.splice(0, told)) entries.push({ place: { pass, part: 1, at: s.at }, message: s.message });
    const heldFrom = f.queue.length > 0 ? f.queue[0]!.at : null;
    // PART 3: of each kind the newest message whose batch is durable (`stand`); what was worded before it is
    // replaced by it, what was worded after it waits for its own batch.
    let n = 0;
    for (const list of [f.ownClock, f.liveClock, f.prompts]) {
      let k = -1;
      while (k + 1 < list.length && list[k + 1]!.batch <= durable) k++;
      if (k < 0) continue;
      const m = list[k]!.message;
      list.splice(0, k + 1);
      if (m) entries.push({ place: { pass, part: 3, at: n++ }, message: m });
    }
    return { pass, heldFrom, entries };
  }

  /** `feed`: the lines the island's stream made (`IslandStream.feedOf`) with the callsigns of the owners of their vessels, as the directory has them; null when there is none. */
  feedOf(lines: readonly FeedLine[]): FeedMessage | null {
    if (lines.length === 0) return null;
    const u = this.universe;
    return { type: 'feed', events: lines.map((l) => ({ id: l.id, wallMs: l.wallMs, tick: l.tick, kind: l.kind, text: l.text, vesselIds: l.vesselIds, callsigns: [...new Set(l.ownerIds.map((id) => u.callsignOf(id)))].sort(), provisional: l.provisional })) };
  }

  /**
   * The session's relevant set within `distance` of its vessel (null: the rules' `limits.relevantDistance`, the
   * distance of a session that has subscribed to no other): in full the first
   * time and whenever `full` is asked (a resume without the client's sequence number), else the changes against
   * what it was last sent. Null when nothing changed.
   */
  relevant(accountId: string, distance: number | null = null, full = false): RelevantFullMessage | RelevantDeltaMessage | null {
    const u = this.universe;
    const f = this.feed(accountId);
    const ids = relevantIdsOf(u, accountId, distance ?? u.rules.limits.relevantDistance);
    const tick = u.liveTick();
    const revisions = new Map<string, number>();
    for (const id of ids) revisions.set(id, u.vessels.get(id)!.revision);
    if (full || f.relevantSent === null) {
      f.relevantSent = revisions;
      f.relevantSeq++;
      return { type: 'relevantFull', seq: f.relevantSeq, tick, entries: ids.map((id) => censusEntryOf(u, u.vessels.get(id)!)) };
    }
    const changed: CensusEntry[] = [];
    const elements: OsculatingElements[] = [];
    for (const id of ids) {
      const rec = u.vessels.get(id)!;
      if (f.relevantSent.get(id) !== rec.revision) changed.push(censusEntryOf(u, rec));
      const e = elementsOf(u, rec);
      if (e) elements.push(e);
    }
    const removed = [...f.relevantSent.keys()].filter((id) => !revisions.has(id)).sort();
    if (changed.length === 0 && removed.length === 0 && elements.length === 0) return null;
    const baseSeq = f.relevantSeq;
    f.relevantSent = revisions;
    f.relevantSeq++;
    return { type: 'relevantDelta', seq: f.relevantSeq, baseSeq, tick, changed, removed, elements };
  }

  /** The session is gone: what was kept for it is dropped. */
  drop(accountId: string): void {
    this.feeds.delete(accountId);
  }
}

/**
 * Both halves of a session's stream, for a caller that holds them together (`LocalSession`, the suites): the
 * island's stream beside the host and the directory's documents, joined in one ordered list (`take`: `TakeJoin`).
 */
export class HostMessages {
  /** The island's stream, where the host stands: it listens to the host (`host.taps`). */
  readonly stream: IslandStream;
  /** What the directory decided and its documents, where the directory stands. */
  readonly documents: DirectoryDocuments;
  /** Where the two are joined: what a session still waits for, and what it was told `provisional` (`TakeJoin`). */
  readonly joined = new TakeJoin();

  constructor(host: UniverseHost, options: MessagesOptions = {}) {
    const documents = new DirectoryDocuments(localDirectory(host));
    this.documents = documents;
    this.stream = new IslandStream(host, { ...options, told: (e, at) => documents.effect(e, at) });
  }

  get host(): UniverseHost {
    return this.stream.host;
  }

  /**
   * The session's replica is not the server's island any more (the client found a pose out of tolerance, or
   * resumed): its next `take` holds the island.
   */
  resync(accountId: string): void {
    this.stream.resync(accountId);
  }

  leaves(accountId: string): void {
    this.stream.leaves(accountId);
  }

  /** How often a session was sent an island, by reason (a gateway's count; the test of the rule of a replica). */
  entersOf(accountId: string): ReadonlyMap<EnterReason, number> {
    return this.stream.entersOf(accountId);
  }

  /**
   * Everything for one session since the last call, IN THE ORDER IT IS TRUE IN: `inputAck`, what the directory
   * and the island said (events, notices, the launch queue, seat results), then the island: `islandEnter` when
   * the session entered one, is in another, asked, or a call was made that the wire cannot carry (the island
   * of an `islandEnter` holds everything before it in the stream); else its operations and the control frames
   * of the other pilots' inputs, against the key the gateway last pushed (`frames`; a gateway takes BEFORE it
   * makes its next key). Then the clocks that changed and the prompts.
   */
  take(accountId: string, frames: SessionFrames | null = null): ServerMessage[] {
    const stream = this.stream.take(accountId, frames);
    return this.joined.join(accountId, stream, this.documents.take(accountId, stream));
  }

  /** `durable` (the gateway sends it at 1 Hz): `IslandStream.durable`. */
  durable(accountId: string): DurableMessage | null {
    return this.stream.durable(accountId);
  }

  /** `islandSlow` (the gateway sends it at 2 Hz): `IslandStream.slow`. */
  slow(accountId: string, limit: number): IslandSlowMessage | null {
    return this.stream.slow(accountId, limit);
  }

  /** The near tier of the session (14, tier B): `IslandStream.near`. */
  near(accountId: string, o: NearOptions): NearTier {
    return this.stream.near(accountId, o);
  }

  /** The pilot's inputs that were answered "queued" and are never applied, since the last call: `IslandStream.dropped`. */
  dropped(accountId: string): DroppedInput[] {
    return this.stream.dropped(accountId);
  }

  /** `feed`: the lines of the feed ticker and the ops log since the last call, oldest first; null when there is none. */
  feedOf(accountId: string): FeedMessage | null {
    return this.documents.feedOf(this.stream.feedOf(accountId));
  }

  /** The key of the session's island now, with the session's own vessel by id and its slot in this key: `IslandStream.key`. */
  key(accountId: string): SessionKey | null {
    return this.stream.key(accountId);
  }

  /** A delta of the session's island against `key`: `IslandStream.delta`. */
  delta(accountId: string, key: KeyFrame, quantise: PoseQuantiser): IslandDeltaMessage | null {
    return this.stream.delta(accountId, key, quantise);
  }

  /** The session's relevant set: `DirectoryDocuments.relevant`. */
  relevant(accountId: string, distance: number | null = null, full = false): RelevantFullMessage | RelevantDeltaMessage | null {
    return this.documents.relevant(accountId, distance, full);
  }

  /** The session is gone: what was kept for it is dropped. */
  drop(accountId: string): void {
    this.stream.drop(accountId);
    this.documents.drop(accountId);
    this.joined.drop(accountId);
  }
}
