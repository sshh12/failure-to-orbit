/**
 * Structural operations as data (`IslandOpBody` of src/core/contracts/net.ts): what
 * anyone who holds the island state applies to get the same result, with the checksum both sides compute
 * after it. They wrap the vessel package's own functions (`separateVessel`, `destroyParts`), so an operation
 * applied here is the change the authoritative step made, part for part and id for id.
 *
 * An operation is REPORTED as `AppliedOp`: its stamp (the tick the island stood at when it was complete) and
 * the id of the vessel it names. A replica takes it through `Island.applyReported`: at the stamp's tick, the
 * member by id, its own copy of the operation skipped.
 */
import type { IslandOpBody, IslandOpChecksum } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { destroyParts } from '../dynamics/failure';
import { decodeVessel, isControllable, libraryResolver, separateVessel, type Vessel } from '../vessel';
import type { StepContext, StructuralRecord } from '../vessel/types';
import type { AppliedOp, IslandErrorInfo, IslandOp } from './api';
import { POSE_CORRECTION_MAX_ANGLE, POSE_CORRECTION_MAX_DISTANCE, POSE_CORRECTION_MAX_RATE, POSE_CORRECTION_MAX_SPEED } from './api';
import { restoreMemberBytes } from './codec';
import { applyCaptureOp, applyMergeOp, applyReleaseOp } from './docking';
import { blast } from './breakage';
import { issue } from './divisions';
import type { IslandImpl } from './island';
import { adopt, afterStructureChange, depart, fresh, newPose, posed, wake, type Rec } from './members';
import { takingAlong } from './persons';
import { envAt, holdsReference, rebaseTo, sunToEnv } from './reference';
import { pushEvents, pushOp } from './report';
import { wakeUnsupported } from './rest';
import { reseat } from './seats';
import { settled } from './step';
import { voidShadows } from './twins';

/** Thrown by `applyOp`, `applyReported` and `decodeIsland`: the data does not fit the state or the codec. */
export class IslandOpError extends Error {
  readonly info: IslandErrorInfo;
  constructor(problem: IslandErrorInfo['problem'], detail: string, tick?: number) {
    super(`island: ${detail}`);
    this.name = 'IslandOpError';
    this.info = tick === undefined ? { problem, detail } : { problem, detail, tick };
  }
}

/** FNV-1a, 32 bit, over the code units of the vessel's craft ids joined by '\n' (`IslandOpChecksum.craftHash`). */
export function craftListHash(vessel: Vessel): number {
  let h = 0x811c9dc5;
  for (let c = 0; c < vessel.crafts.length; c++) {
    const id = c === 0 ? vessel.crafts[c]!.craftId : `\n${vessel.crafts[c]!.craftId}`;
    for (let i = 0; i < id.length; i++) {
      const u = id.charCodeAt(i);
      h = Math.imul(h ^ (u & 0xff), 0x01000193);
      h = Math.imul(h ^ (u >>> 8), 0x01000193);
    }
  }
  return h >>> 0;
}

/** The check of a vessel after an operation: parts, the craft list and the summed mass. */
export function checksumOfVessel(vessel: Vessel): IslandOpChecksum {
  return { partCount: vessel.parts.length, craftHash: craftListHash(vessel), massKg: vessel.mp.mass };
}

/** True when two checksums agree (the mass to 1e-9 relative, as the contract says). */
export function checksumsAgree(a: IslandOpChecksum | null, b: IslandOpChecksum | null): boolean {
  if (a === null || b === null) return a === b;
  return a.partCount === b.partCount && a.craftHash === b.craftHash && Math.abs(a.massKg - b.massKg) <= 1e-9 * Math.max(Math.abs(a.massKg), Math.abs(b.massKg));
}

/** The operation a structural record of the vessel code is, for the member at `slot`. */
export function opFromRecord(r: StructuralRecord, slot: number): IslandOp {
  if (r.op === 'split') return { op: 'split', slot, cutJoints: r.cut.slice(), newVesselIds: r.newVesselIds.slice() };
  return { op: 'destroy', slot, parts: r.parts.slice(), cause: r.cause };
}

const sameList = (a: readonly (number | string)[], b: readonly (number | string)[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Two reports of ONE operation: the same stamp, the same vessel by id, the same kind and content. The slot is
 * not compared (inside a step the two islands may count their members differently: a threshold destroy on the
 * one has removed a member that the other still holds at its limits). An operation that carries state
 * (`outcome`, `pose`, `replace`) is never another's copy: it is always applied.
 */
export function sameOperation(a: AppliedOp, b: AppliedOp): boolean {
  if (a.tick !== b.tick || a.vesselId !== b.vesselId) return false;
  const x = a.body;
  const y = b.body;
  switch (x.op) {
    case 'split':
      return y.op === 'split' && sameList(x.cutJoints, y.cutJoints) && sameList(x.newVesselIds, y.newVesselIds);
    case 'destroy':
      return y.op === 'destroy' && x.cause === y.cause && sameList(x.parts, y.parts);
    case 'remove':
      return y.op === 'remove' && x.reason === y.reason;
    case 'add':
      return y.op === 'add';
    case 'rebase':
      return y.op === 'rebase' && x.bodyId === y.bodyId && x.tick === y.tick && v3.dist(x.r, y.r) === 0 && v3.dist(x.v, y.v) === 0;
    default:
      return false;
  }
}

/**
 * The island's operation of a wire body and the stamp of its message (`IslandOpMessage.tick`). The wire's body
 * IS the island's (protocol 4): whoever sends an `AppliedOp` sends its `body`, its
 * `vesselId` and its `tick` as the message's. No body is null any more (`merge`, `capture` and `release` are
 * executed since contact-docking: ./docking.ts; the return type keeps the null for a caller's sake). A `rebase` is the
 * body itself: its epoch is the stamp by the rule of `AppliedOp`, and one that states another is refused here
 * as the wire's codec refuses it ('tick': an orbit must not be taken at another tick than its own).
 */
export function opOfWire(body: IslandOpBody, stamp: number): IslandOp | null {
  switch (body.op) {
    case 'rebase':
      if (body.tick !== stamp) throw new IslandOpError('tick', `the rebase states the epoch ${body.tick}, its message is stamped ${stamp}`, stamp);
      return body;
    case 'stepped':
      // (Protocol 9: the schedule's record is no operation of the island; a replica follows it, ./schedule.ts.)
      return null;
    default:
      // (Protocol 10: an `input` operation carries an island input, no operation of the island; a replica applies it
      // with `applyInput(decodeIslandInput(body.input))`. Before the variant exists no body has
      // an `input` and every one is returned as before; request contact-docking-11.)
      return 'input' in body ? null : body;
  }
}

/** The member an operation names: by `vesselId` when one is given (a reported operation), else by the slot. */
function memberAt(island: IslandImpl, slot: number, vesselId: string | undefined): Rec {
  const rec = vesselId === undefined ? island.recs[slot] : (island.rec(vesselId) ?? undefined);
  if (!rec) throw new IslandOpError('slot', vesselId === undefined ? `no member at slot ${slot} (the island has ${island.recs.length})` : `no member "${vesselId}"`);
  // An Armed member's own state is evaluated when it is read: an operation reads it at the island's tick.
  fresh(island, rec);
  return rec;
}

function sameIds(got: readonly Vessel[], stated: readonly string[]): boolean {
  if (got.length !== stated.length) return false;
  for (let i = 0; i < got.length; i++) if (got[i]!.id !== stated[i]) return false;
  return true;
}

/** An operation divided a member: a seat goes with its craft, as at every division the island makes itself. */
function seatPieces(island: IslandImpl, rec: Rec, pieces: readonly Rec[]): void {
  if (pieces.length > 0 && island.seats.size > 0) reseat(island, rec, pieces, null);
}

/**
 * Execute `op` on the island at its tick; `vesselId` names its member by id (the slot is then not read).
 * Returns the checksum of the vessel the operation leaves at its first slot.
 */
export function applyIslandOp(island: IslandImpl, op: IslandOp, vesselId?: string): IslandOpChecksum | null {
  const checksum = executeIslandOp(island, op, vesselId);
  // An operation applied on a control tick changes what the island's upkeep derived there from its members (the
  // armed margins, the pairs still overlapping, the watch flags): they are derived again from what it left.
  settled(island);
  return checksum;
}

/** Execute one operation WITHOUT deriving the island's margins, pairs and watch flags again: for the island's own upkeep, which derives them itself when it has made all its operations (fragment merging). */
export function executeIslandOp(island: IslandImpl, op: IslandOp, vesselId: string | undefined): IslandOpChecksum | null {
  const tick = island.tick;
  switch (op.op) {
    case 'split': {
      const rec = memberAt(island, op.slot, vesselId);
      wake(island, rec);
      const v = rec.vessel;
      const id = v.id;
      for (const i of op.cutJoints) {
        if (!Number.isInteger(i) || i < 0 || i >= v.parts.length) throw new IslandOpError('joint', `vessel "${v.id}" has no part ${i}`);
        if (v.parts[i]!.parent < 0) throw new IslandOpError('joint', `part ${i} of vessel "${v.id}" is a root: there is no joint to its parent`);
      }
      const ctx: StepContext = { ut: island.ut, env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
      const created = separateVessel(v, op.cutJoints, [], ctx);
      // The island issues the ids of the pieces (and the member's own, when it is one craft now) BEFORE they are held against the operation's.
      issue(island, rec, id, created, ctx.events, undefined);
      if (!sameIds(created, op.newVesselIds)) throw new IslandOpError('ids', `the split of "${id}" made [${created.map((x) => x.id).join(', ')}], the operation states [${op.newVesselIds.join(', ')}]`);
      pushEvents(island, ctx.events);
      seatPieces(island, rec, created.map((s) => adopt(island, s, rec)));
      afterStructureChange(island, rec);
      const checksum = checksumOfVessel(v);
      pushOp(island, { tick, vesselId: id, body: op, checksum });
      return checksum;
    }
    case 'destroy': {
      const rec = memberAt(island, op.slot, vesselId);
      wake(island, rec);
      const v = rec.vessel;
      const id = v.id;
      for (const i of op.parts) if (!Number.isInteger(i) || i < 0 || i >= v.parts.length) throw new IslandOpError('joint', `vessel "${v.id}" has no part ${i}`);
      const ctx: StepContext = { ut: island.ut, env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
      destroyParts(v, op.parts, op.cause, ctx);
      issue(island, rec, id, ctx.spawned, ctx.events, undefined);
      pushEvents(island, ctx.events);
      seatPieces(island, rec, ctx.spawned.map((s) => adopt(island, s, rec)));
      const gone = v.destroyed || v.parts.length === 0;
      const checksum = gone ? null : checksumOfVessel(v);
      pushOp(island, { tick, vesselId: id, body: op, checksum });
      // An exploding tank reaches the other members: made by every holder of the island from the state the
      // operation is applied to (a joint it breaks is the authoritative island's next operation).
      blast(island, rec, ctx.events, ctx.spawned, false);
      if (gone) depart(island, rec, 'destroyed', island.ut);
      else afterStructureChange(island, rec);
      return checksum;
    }
    case 'add': {
      const vessel = decodeBlob(island, op.vessel.bytes, op.vessel.encoding);
      if (vessel.id !== op.vesselId) throw new IslandOpError('ids', `the blob holds vessel "${vessel.id}", the operation states "${op.vesselId}"`);
      island.add(vessel);
      island.report.arrivals.push({ vesselId: vessel.id, fromVesselId: vessel.id });
      const checksum = checksumOfVessel(vessel);
      pushOp(island, { tick, vesselId: vessel.id, body: op, checksum });
      return checksum;
    }
    case 'capture': {
      // (Docking's three: an item between two ports made or changed, an item gone or a link cut, the hard dock. ./docking.ts.)
      const a = memberAt(island, op.a, vesselId);
      applyCaptureOp(island, op, a);
      const checksum = checksumOfVessel(a.vessel);
      pushOp(island, { tick, vesselId: a.vessel.id, body: op, checksum });
      return checksum;
    }
    case 'release': {
      const a = memberAt(island, op.a, vesselId);
      const id = a.vessel.id;
      applyReleaseOp(island, op, a);
      const checksum = a.removed ? null : checksumOfVessel(a.vessel);
      pushOp(island, { tick, vesselId: id, body: op, checksum });
      return checksum;
    }
    case 'merge': {
      const base = memberAt(island, op.base, vesselId);
      const id = base.vessel.id;
      wake(island, base);
      applyMergeOp(island, op, base);
      const checksum = checksumOfVessel(base.vessel);
      pushOp(island, { tick, vesselId: id, body: op, checksum });
      return checksum;
    }
    case 'remove': {
      const rec = memberAt(island, op.slot, vesselId);
      pushOp(island, { tick, vesselId: rec.vessel.id, body: op, checksum: null });
      depart(island, rec, op.reason === 'destroyed' ? 'destroyed' : op.reason === 'removed' ? 'removed' : 'left', island.ut);
      return null;
    }
    case 'rebase': {
      const anchor = memberAt(island, op.anchor, vesselId);
      if (op.bodyId !== island.bodyId) throw new IslandOpError('frame', `the rebase is about "${op.bodyId}", the island is about "${island.bodyId}"`);
      if (!v3.isFinite(op.r) || !v3.isFinite(op.v) || !Number.isInteger(op.tick)) throw new IslandOpError('frame', 'the reference state is not finite, or its epoch is no whole tick');
      // The orbit is the one through r, v AT ITS EPOCH. A replica that holds it already (it rebased by the same rule)
      // has nothing to do, at whatever tick it stands; one that does not takes it at the epoch's tick and at no other.
      if (!holdsReference(island, op.r, op.v, op.tick)) {
        if (op.tick !== tick) throw new IslandOpError('tick', `the reference orbit is of tick ${op.tick}, the island stands at ${tick}`, op.tick);
        rebaseTo(island, { r: op.r, v: op.v }, anchor);
      }
      const checksum = checksumOfVessel(anchor.vessel);
      pushOp(island, { tick, vesselId: anchor.vessel.id, body: op, checksum });
      return checksum;
    }
    case 'outcome': {
      const rec = memberAt(island, op.slot, vesselId);
      // The member as the sender has it after the step: its vessel and the island's items about it.
      const taken = takingAlong(island, rec);
      restoreMemberBytes(island, rec, op.member);
      taken();
      sunToEnv(island, rec);
      rec.controllable = isControllable(rec.vessel);
      const checksum = checksumOfVessel(rec.vessel);
      pushOp(island, { tick, vesselId: rec.vessel.id, body: op, checksum });
      return checksum;
    }
    case 'pose': {
      const rec = memberAt(island, op.slot, vesselId);
      wake(island, rec);
      const v = rec.vessel;
      if (!v3.isFinite(op.r) || !v3.isFinite(op.v) || !v3.isFinite(op.w) || ![op.q.x, op.q.y, op.q.z, op.q.w].every(Number.isFinite)) throw new IslandOpError('bound', 'the pose is not finite');
      const q = quat.normalize(op.q);
      const turned = 2 * Math.acos(Math.min(1, Math.abs(q.x * v.q.x + q.y * v.q.y + q.z * v.q.z + q.w * v.q.w)));
      if (v3.dist(op.r, v.r) > POSE_CORRECTION_MAX_DISTANCE || v3.dist(op.v, v.v) > POSE_CORRECTION_MAX_SPEED || turned > POSE_CORRECTION_MAX_ANGLE || v3.dist(op.w, v.w) > POSE_CORRECTION_MAX_RATE) {
        throw new IslandOpError('bound', `the pose of "${v.id}" is ${v3.dist(op.r, v.r).toFixed(1)} m, ${v3.dist(op.v, v.v).toFixed(2)} m/s, ${turned.toFixed(3)} rad from the member's: beyond a correction (send the vessel)`);
      }
      const moved = v3.dist(op.r, v.r) !== 0 || v3.dist(op.v, v.v) !== 0;
      const taken = takingAlong(island, rec);
      v.r = v3.clone(op.r);
      v.v = v3.clone(op.v);
      v.q = { x: op.q.x, y: op.q.y, z: op.q.z, w: op.q.w };
      v.w = v3.clone(op.w);
      posed(island, rec, moved);
      taken();
      const checksum = checksumOfVessel(v);
      pushOp(island, { tick, vesselId: v.id, body: op, checksum });
      return checksum;
    }
    case 'replace': {
      const rec = memberAt(island, op.slot, vesselId);
      const vessel = decodeBlob(island, op.vessel.bytes, op.vessel.encoding);
      if (vessel.id !== rec.vessel.id) throw new IslandOpError('ids', `the blob holds vessel "${vessel.id}", ${vesselId === undefined ? `slot ${op.slot} holds` : 'the operation names'} "${rec.vessel.id}"`);
      // The record stays (its seat, its tick of birth, its place in every pair list): the vessel's whole state is the blob's.
      wake(island, rec);
      // (The member's whole state is sent this way: its `outcome` operation is not written.)
      island.outcomes.delete(rec);
      const taken = takingAlong(island, rec);
      rec.vessel = vessel;
      taken();
      sunToEnv(island, rec);
      // (A weld is a `remove` and this `replace`: the welded vessel's bytes state its parts' origins and counts, and nothing
      // else of the weld is anyone's to remember - src/sim/vessel/ident.ts.)
      newPose(rec);
      rec.orbit = null;
      rec.railsEvent = null;
      rec.mode = rec.vessel.hold !== null ? 'landed' : 'integrated';
      rec.coastTime = 0;
      afterStructureChange(island, rec);
      const checksum = checksumOfVessel(rec.vessel);
      pushOp(island, { tick, vesselId: vessel.id, body: op, checksum });
      return checksum;
    }
  }
}

/** A vessel from a blob of an operation or an input. The wire may deflate a blob; the island is handed the raw bytes. */
export function decodeBlob(island: IslandImpl, bytes: Uint8Array, encoding: 'raw' | 'deflate-raw'): Vessel {
  if (encoding !== 'raw') throw new IslandOpError('format', 'the blob is deflated: the host inflates a blob before it hands it to the island');
  try {
    return decodeVessel(bytes, { resolver: island.deps.resolver ?? libraryResolver(island.deps.defs) }).vessel;
  } catch (e) {
    if (e instanceof IslandOpError) throw e;
    throw new IslandOpError('vessel', e instanceof Error ? e.message : String(e));
  }
}

// ---- the operations an island is given (`Island.applyOp`, `applyReported`)

export function applyOp(island: IslandImpl, op: IslandOp): IslandOpChecksum | null {
  voidShadows(island);
  const checksum = applyIslandOp(island, op);
  wakeUnsupported(island);
  return checksum;
}

export function applyReported(island: IslandImpl, op: AppliedOp): IslandOpChecksum | null {
  if (op.tick !== island.tick) throw new IslandOpError('tick', `the operation "${op.body.op}" on "${op.vesselId}" is stamped ${op.tick}, the island stands at ${island.tick}`, op.tick);
  // Its own copy: the operation this island made itself in the step that brought it here.
  const mine = island.own.findIndex((x) => sameOperation(x, op));
  if (mine >= 0) return island.own.splice(mine, 1)[0]!.checksum;
  // An island restored from its bytes does not remember its last step: when the vessels a split states it makes
  // are members already, the separation has been made here.
  const b = op.body;
  if (b.op === 'split' && b.newVesselIds.length > 0 && b.newVesselIds.every((id) => island.byVesselId.has(id))) return checksumOf(island, op.vesselId);
  island.applyingReported = true;
  try {
    return applyIslandOp(island, b, op.vesselId);
  } finally {
    island.applyingReported = false;
  }
}

export function checksumOf(island: IslandImpl, vesselId: string): IslandOpChecksum | null {
  const rec = island.member(vesselId) as Rec | null;
  return rec ? checksumOfVessel(rec.vessel) : null;
}
