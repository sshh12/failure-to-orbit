/**
 * THE ISLAND'S STATE COPY (decided by the lead on 2026-12-03): `Island.saveState()` and
 * `Island.restoreState()`, a copy of the island's DYNAMIC state for a rollback ring, without ids, definitions
 * or structure, written into typed arrays that are reused between saves and put back into the island's own
 * objects.
 *
 * WHAT IS IN IT: everything `encode` writes that is not the island's shape. The tick, the rate, the pending
 * merge tick, the jump in force (`Island.jumpTo`), the rails-warp flag, the reference orbit; of every member the island's items about it (mode and
 * tier, attendance, the helm's pilot, the tick of birth, the revision, the watch, regime and track flags, the
 * coast time, force-integrate, near-other, the admitted head, the reservation, the conic and its event, the host's
 * protection) and its vessel's state (src/sim/vessel/state.ts: every number, switch and enumeration a step, a command
 * or an input changes); the nascent pairs with how each was born, the clearing pairs with their ticks, the capture items with their state
 * bytes and their three timers (the soft capture's, the cooldown's, the strain's); what the pair pass remembers of the
 * contacts (src/sim/contact/memory.ts); the seats with their latched
 * controls, hold direction and velocity reference (no tick of an outage: island codec 9), the vessel each is in and THE CRAFT SHE SITS IN (a
 * `seat` input changes it, which is no structural operation); the queued inputs.
 *
 * WHAT IT IS VALID FOR, AND THE RULE FOR A STRUCTURAL OPERATION: a state is of ONE SHAPE of the island
 * (`IslandShape`): the frame body, the member ids in slot order and each member's part set, craft, links and
 * identity (src/sim/vessel/ident.ts: its parts' origins and counts, its craft's solo ids - a weld and a division change
 * them, each a structural operation; since island codec 8 the island remembers no ids of its own).
 * A stage, a break, a destroyed part, a dock, an undock, a member that comes or goes, a whole member taken with
 * other parts, a hand-over to another body: each makes another shape, and A STATE OF ANOTHER SHAPE IS REFUSED
 * (`IslandStateError`, the island unchanged): `restoreState` holds the shape against the island, by content,
 * before it writes anything. A STATE IS NOT CARRIED ACROSS A STRUCTURAL OPERATION; whoever keeps states across
 * one keeps the island's bytes (`encode`) of the shape too, taken when a save first shows a shape
 * (`IslandState.shape` is another object exactly then), decodes them and restores the state onto that island:
 * the shape is content, so the island decoded from bytes of the shape takes every state of it. Everything
 * that is NOT structure is in the state, however it changed: a command (a stage that only arms an engine, a
 * port armed, SAS, the legs), an input (a seat, the helm, a timer), an operation applied (a pose, an outcome
 * in the state form, a whole member of the same parts), a hold made or released, a canopy that opened.
 *
 * WHAT IT IS NOT, and what `restoreState` does about each (ALWAYS what `decodeIsland` of an `encode` leaves, so
 * that the island restored and the island decoded are one island from there on: the proof of
 * tests/unit/sim-island/stateCopy.test.ts and of the fuzz lanes in decoded.test.ts):
 *  - the twins of the state-form outcome and what is due of a contact (`compactOutcomes`; authoritative only):
 *    NOT in a state. A predicting island has none, and nothing to do. An authoritative island that is restored
 *    drops every twin and every outcome not yet written, as a decode does: its replicas are sent the island,
 *    or told member by member with `replicaLost`.
 *  - the receipts brought forward, the operations the island made itself in its last step (a replica's own
 *    copies are then known by the state, as on a decoded island), a predicting island's nascent pairs before
 *    its own upkeep, the pair pass's record of the tick under way, the previous pose of the presentation, the
 *    Armed tier's schedule (made again): dropped or made again.
 *  - the host's settings (`recordOps`, `compactOutcomes`, the pair hook, the mode), the counters, the terrain
 *    requests, hints and holds, the members' environments and names: left as they are on the island.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import { HELD_POINT_NUMBERS, type HeldPoint, type PairMemory } from '../contact/memory';
import type { Orbit } from '../orbit/kepler';
import { hasVesselShape, readVesselState, sameVesselShape, StateBuffer, vesselShapeOf, writeVesselState, type VesselShape } from '../vessel/state';
import type { CaptureConstraint, ClearingPair, IslandInput, IslandState, IslandShape, MemberMode, NascentOrigin, NascentPair, ReservationState } from './api';
import { inputOrder } from './inputs';
import type { IslandImpl } from './island';
import { setReference } from './reference';
import type { Seat } from './seats';
import type { RailsEventKind } from './rails';

const MODES: readonly MemberMode[] = ['landed', 'rails', 'armed', 'integrated'];
const RESERVATIONS: readonly ReservationState[] = ['none', 'requested', 'granted', 'denied', 'committed'];
const EVENT_KINDS: readonly RailsEventKind[] = ['soiEnter', 'soiExit', 'atmosphere', 'impact', 'recheck', 'terrain'];
const ORIGINS: readonly NascentOrigin[] = ['separation', 'undock'];

/** Why a state was not taken or not made (`Island.restoreState`, `Island.saveState`): the island is unchanged. */
export class IslandStateError extends Error {
  constructor(
    readonly problem: 'structure' | 'foreign' | 'midStep',
    message: string,
  ) {
    super(message);
  }
}

/** Two shapes are one (by content: a shape of an island and of the island decoded from its bytes are). */
export function sameIslandShape(a: IslandShape, b: IslandShape): boolean {
  if (a === b) return true;
  if (a.bodyId !== b.bodyId || a.vessels.length !== b.vessels.length) return false;
  for (let i = 0; i < a.vessels.length; i++) if (!sameVesselShape(a.vessels[i]!, b.vessels[i]!)) return false;
  return true;
}

/** The state as the island keeps it: the public face is `IslandState`. */
export class SavedState implements IslandState {
  tick = 0;
  shape: IslandShape = { bodyId: '', vessels: [] };
  readonly buffer: StateBuffer;
  queue: IslandInput[] = [];
  get numbers(): number {
    return this.buffer.n;
  }

  constructor(capacity: number) {
    this.buffer = new StateBuffer(capacity);
  }
}

/**
 * The shape of the island as it stands: the cached one when it still is it (the same object: nothing structural
 * since). A member whose vessel is THE SAME OBJECT UNDER THE SAME STRUCTURE CACHE as when the cached shape was
 * last held against it has the shape it had (every change of a part set, of a pose in the vessel, of an id
 * replaces the cache: `invalidateStructure`); any other member is held against its shape by content.
 */
function shapeOf(island: IslandImpl): IslandShape {
  const recs = island.recs;
  const cached = island.stateShape;
  const seen = island.stateSeen;
  let vessels: VesselShape[] | null = null;
  if (cached === null || cached.bodyId !== island.bodyId || cached.vessels.length !== recs.length) vessels = [];
  for (let i = 0; i < recs.length; i++) {
    const v = recs[i]!.vessel;
    if (vessels === null && seen[2 * i] === v && seen[2 * i + 1] === v.struct && v.struct !== null) continue;
    const have = cached !== null ? cached.vessels[i] : undefined;
    seen[2 * i] = v;
    seen[2 * i + 1] = v.struct;
    if (have !== undefined && hasVesselShape(v, have)) {
      if (vessels !== null) vessels.push(have);
      continue;
    }
    if (vessels === null) vessels = cached!.vessels.slice(0, i);
    // (A member that moved a slot keeps its shape object where one of the cached ones is its own.)
    let own: VesselShape | undefined;
    if (cached !== null) for (const c of cached.vessels) if (c.id === v.id && hasVesselShape(v, c)) own = c;
    vessels.push(own ?? vesselShapeOf(v));
  }
  seen.length = 2 * recs.length;
  if (vessels === null) return cached!;
  const shape: IslandShape = { bodyId: island.bodyId, vessels };
  island.stateShape = shape;
  return shape;
}

function writeControls(a: Float64Array, n: number, c: ControlInputs): number {
  a[n++] = c.pitch;
  a[n++] = c.yaw;
  a[n++] = c.roll;
  a[n++] = c.translate.x;
  a[n++] = c.translate.y;
  a[n++] = c.translate.z;
  a[n++] = c.throttle;
  return n;
}

/** Everything of the island but its members' vessels, appended to the buffer. */
function writeIslandItems(island: IslandImpl, b: StateBuffer): void {
  const a = b.num;
  const refs = b.refs;
  let n = b.n;
  a[n++] = island.rate;
  a[n++] = island.mergeTick === null ? 0 : 1;
  a[n++] = island.mergeTick === null ? 0 : island.mergeTick;
  a[n++] = island.jumpTo === null ? 0 : 1;
  a[n++] = island.jumpTo === null ? 0 : island.jumpTo;
  a[n++] = island.railsWarp ? 1 : 0;
  const ref = island.reference;
  a[n++] = ref === null ? 0 : 1;
  a[n++] = ref === null ? 0 : ref.r0.x;
  a[n++] = ref === null ? 0 : ref.r0.y;
  a[n++] = ref === null ? 0 : ref.r0.z;
  a[n++] = ref === null ? 0 : ref.v0.x;
  a[n++] = ref === null ? 0 : ref.v0.y;
  a[n++] = ref === null ? 0 : ref.v0.z;
  a[n++] = ref === null ? 0 : ref.tick;
  const nascent = island.nascentPairs;
  a[n++] = nascent.length;
  for (let i = 0; i < nascent.length; i++) {
    refs[b.r++] = nascent[i]!.a;
    refs[b.r++] = nascent[i]!.b;
    a[n++] = ORIGINS.indexOf(nascent[i]!.origin);
  }
  const clearing = island.clearingPairs;
  a[n++] = clearing.length;
  for (let i = 0; i < clearing.length; i++) {
    refs[b.r++] = clearing[i]!.a;
    refs[b.r++] = clearing[i]!.b;
    a[n++] = clearing[i]!.sinceTick;
  }
  const captures = island.captures;
  a[n++] = captures.length;
  for (let i = 0; i < captures.length; i++) {
    const c = captures[i]!;
    refs[b.r++] = c.a;
    refs[b.r++] = c.b;
    a[n++] = c.aPort;
    a[n++] = c.bPort;
    a[n++] = c.clampTicks;
    a[n++] = c.ageTicks;
    a[n++] = c.dwellTicks;
    a[n++] = c.state.length;
    for (let k = 0; k < c.state.length; k++) a[n++] = c.state[k]!;
  }
  const contacts = island.pass.memory();
  a[n++] = contacts.length;
  for (const c of contacts) {
    refs[b.r++] = c.a;
    refs[b.r++] = c.b;
    a[n++] = c.toldTick;
    a[n++] = c.toldSpeed;
    a[n++] = c.points.length;
    for (const p of c.points) {
      a[n++] = p.pieceA;
      a[n++] = p.pieceB;
      for (const f of HELD_POINT_NUMBERS) a[n++] = p[f];
    }
  }
  // The seats in the order of their accounts (the order they were made in is no state: the codec's rule).
  a[n++] = island.seats.size;
  const r0 = b.r;
  for (const s of island.seats.values()) {
    // (An insertion sort on the references: one or two seats, and no array made.)
    let at = b.r;
    while (at > r0 && (refs[at - 1] as Seat).accountId > s.accountId) {
      refs[at] = refs[at - 1];
      at--;
    }
    refs[at] = s;
    b.r++;
  }
  for (let k = r0; k < b.r; k++) {
    const s = refs[k] as Seat;
    // (The slot of the seat object becomes the account's: the object is the island's, the state holds its values.)
    refs[k] = s.accountId;
    n = writeControls(a, n, s.controls);
    a[n++] = s.sasHold === null ? 0 : 1;
    a[n++] = s.sasHold === null ? 0 : s.sasHold.x;
    a[n++] = s.sasHold === null ? 0 : s.sasHold.y;
    a[n++] = s.sasHold === null ? 0 : s.sasHold.z;
    a[n++] = s.reference === 'orbit' ? 1 : 0;
  }
  // (The vessel each seat is in, after the accounts; then the craft of it she sits in; then the part she controls from.)
  const seats = b.r - r0;
  for (let k = 0; k < seats; k++) {
    const s = island.seats.get(refs[r0 + k] as string)!;
    refs[b.r + k] = s.vesselId;
    refs[b.r + seats + k] = s.craftId;
    refs[b.r + 2 * seats + k] = s.controlPart;
  }
  b.r += 3 * seats;
  b.n = n;
}

/** The island's items about one member, appended to the buffer (what the codec writes of a member after its vessel). */
function writeMemberItems(island: IslandImpl, b: StateBuffer, slot: number): void {
  const rec = island.recs[slot]!;
  const a = b.num;
  let n = b.n;
  a[n++] = MODES.indexOf(rec.mode);
  a[n++] = rec.attended ? 1 : 0;
  b.refs[b.r++] = rec.pilot;
  a[n++] = rec.bornTick;
  a[n++] = rec.revision;
  a[n++] = rec.thresholdWatch ? 1 : 0;
  a[n++] = rec.terrainRegime ? 1 : 0;
  a[n++] = rec.trackHold ? 1 : 0;
  a[n++] = rec.coastTime;
  a[n++] = rec.forceIntegrate ? 1 : 0;
  a[n++] = rec.nearOther ? 1 : 0;
  a[n++] = rec.admittedFromHead === null ? 0 : 1;
  a[n++] = rec.admittedFromHead === null ? 0 : rec.admittedFromHead;
  a[n++] = RESERVATIONS.indexOf(rec.reservation);
  // (A conic is made of its state and its epoch and never changed: the object is the value.)
  b.refs[b.r++] = rec.orbit;
  const ev = rec.railsEvent;
  a[n++] = ev === null ? 0 : 1;
  a[n++] = ev === null ? 0 : ev.ut;
  a[n++] = ev === null ? 0 : EVENT_KINDS.indexOf(ev.kind);
  b.refs[b.r++] = ev === null ? null : ev.nextBodyId;
  a[n++] = rec.protected ? 1 : 0;
  b.n = n;
}

/**
 * The island's state into `into` (made when absent). The Armed members' vessels are at the tick (the caller
 * brought them there, as `encode` does).
 */
export function saveIslandState(island: IslandImpl, into: SavedState | undefined): SavedState {
  const s = into ?? new SavedState(Math.max(256, island.stateSize + (island.stateSize >> 3)));
  const b = s.buffer;
  s.tick = island.tick;
  s.shape = shapeOf(island);
  const recs = island.recs;
  // A write past the buffer's end is dropped: a unit that ran past it is written again in a larger one.
  for (let unit = -1; unit < recs.length; ) {
    const n0 = unit < 0 ? 0 : b.n;
    const r0 = unit < 0 ? 0 : b.r;
    b.n = n0;
    b.r = r0;
    if (unit < 0) writeIslandItems(island, b);
    else {
      writeMemberItems(island, b, unit);
      writeVesselState(b, recs[unit]!.vessel);
    }
    if (b.n > b.num.length) {
      b.reserve(b.n + (b.n >> 1));
      b.n = n0;
      b.r = r0;
      continue;
    }
    unit++;
  }
  // (References a longer state left behind are let go.)
  if (b.refs.length > b.r) b.refs.length = b.r;
  // The queue in the canonical order of inputs (the order they arrived in is no state: the codec's rule).
  const q = s.queue;
  q.length = 0;
  for (let i = 0; i < island.queue.length; i++) q.push(island.queue[i]!);
  if (q.length > 1) q.sort(inputOrder);
  island.stateSize = b.n;
  return s;
}

/** The island has the shape the state is of: null, or what differs. */
function shapeFault(island: IslandImpl, shape: IslandShape): string | null {
  if (island.bodyId !== shape.bodyId) return `the state is of an island about "${shape.bodyId}", the island is about "${island.bodyId}"`;
  const recs = island.recs;
  if (recs.length !== shape.vessels.length) return `the state is of ${shape.vessels.length} members, the island has ${recs.length}`;
  for (let i = 0; i < recs.length; i++) {
    const v = recs[i]!.vessel;
    const want = shape.vessels[i]!;
    if (hasVesselShape(v, want)) continue;
    return v.id !== want.id ? `the state's member ${i} is "${want.id}", the island's is "${v.id}"` : `"${v.id}" has another part set than the state's (${v.parts.length} parts, ${v.crafts.length} craft and ${v.links.length} links here; ${want.defs.length}, ${want.craftIds.length} and ${want.links.length / 3} there)`;
  }
  return null;
}

/**
 * Put a state back. Refused, the island unchanged, when the island has not the state's shape. What the island
 * keeps besides its state is the caller's to reset (`IslandImpl.restoreState`: this writes what a state holds).
 * `kept` is filled, per slot, with whether the member's vessel kept its structure cache.
 */
export function restoreIslandState(island: IslandImpl, s: SavedState, kept: boolean[]): void {
  if (!sameIslandShape(shapeOf(island), s.shape)) {
    throw new IslandStateError('structure', `island ${island.id}: a state of tick ${s.tick} is not this island's shape (${shapeFault(island, s.shape) ?? 'a part stands elsewhere in its vessel'}): a state is not carried across a structural operation`);
  }
  const b = s.buffer;
  const a = b.num;
  const refs = b.refs;
  const end = b.n;
  const endRefs = b.r;
  b.n = 0;
  b.r = 0;
  try {
    let n = 0;
    island.tick = s.tick;
    island.rate = a[n++]!;
    island.mergeTick = a[n] !== 0 ? a[n + 1]! : null;
    n += 2;
    island.jumpTo = a[n] !== 0 ? a[n + 1]! : null;
    n += 2;
    island.railsWarp = a[n++] !== 0;
    const ref = island.reference;
    if (a[n] === 0) {
      if (ref !== null) setReference(island, null);
    } else if (ref === null || ref.r0.x !== a[n + 1] || ref.r0.y !== a[n + 2] || ref.r0.z !== a[n + 3] || ref.v0.x !== a[n + 4] || ref.v0.y !== a[n + 5] || ref.v0.z !== a[n + 6] || ref.tick !== a[n + 7]) {
      setReference(island, { r0: { x: a[n + 1]!, y: a[n + 2]!, z: a[n + 3]! }, v0: { x: a[n + 4]!, y: a[n + 5]!, z: a[n + 6]! }, tick: a[n + 7]! });
    }
    n += 8;
    let r = 0;
    const nascent: NascentPair[] = [];
    for (let k = a[n++]!; k > 0; k--) {
      nascent.push({ a: refs[r] as string, b: refs[r + 1] as string, origin: ORIGINS[a[n++]!]! });
      r += 2;
    }
    if (nascent.length > 0 || island.nascentPairs.length > 0) island.nascentPairs = nascent;
    const clearing: ClearingPair[] = [];
    for (let k = a[n++]!; k > 0; k--) {
      clearing.push({ a: refs[r] as string, b: refs[r + 1] as string, sinceTick: a[n++]! });
      r += 2;
    }
    if (clearing.length > 0 || island.clearingPairs.length > 0) island.clearingPairs = clearing;
    const captures: CaptureConstraint[] = [];
    for (let k = a[n++]!; k > 0; k--) {
      const c: CaptureConstraint = { a: refs[r] as string, b: refs[r + 1] as string, aPort: a[n]!, bPort: a[n + 1]!, clampTicks: a[n + 2]!, ageTicks: a[n + 3]!, dwellTicks: a[n + 4]!, state: new Uint8Array(a[n + 5]!) };
      r += 2;
      n += 6;
      for (let i = 0; i < c.state.length; i++) c.state[i] = a[n++]!;
      captures.push(c);
    }
    if (captures.length > 0 || island.captures.length > 0) island.captures = captures;
    const contacts: PairMemory[] = [];
    for (let k = a[n++]!; k > 0; k--) {
      const c: PairMemory = { a: refs[r] as string, b: refs[r + 1] as string, points: [], toldTick: a[n]!, toldSpeed: a[n + 1]! };
      const points = a[n + 2]!;
      r += 2;
      n += 3;
      for (let i = 0; i < points; i++) {
        const p: HeldPoint = { pieceA: a[n]!, pieceB: a[n + 1]!, ln: 0, fx: 0, fy: 0, fz: 0, ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0 };
        n += 2;
        for (const f of HELD_POINT_NUMBERS) p[f] = a[n++]!;
        c.points.push(p);
      }
      contacts.push(c);
    }
    island.pass.remember(contacts);
    // The seats, in the order of their accounts; a seat object the island has for the account is kept.
    const seats = a[n++]!;
    let inOrder = seats === island.seats.size;
    if (inOrder) {
      let k = 0;
      for (const have of island.seats.keys()) if (have !== refs[r + k++]) inOrder = false;
    }
    const had = inOrder ? island.seats : new Map(island.seats);
    if (!inOrder) island.seats.clear();
    for (let k = 0; k < seats; k++) {
      const accountId = refs[r + k] as string;
      let seat = had.get(accountId);
      if (seat === undefined) seat = { accountId, vesselId: '', craftId: null, controlPart: null, controls: { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 }, sasHold: null, reference: 'surface' };
      seat.vesselId = refs[r + seats + k] as string;
      seat.craftId = refs[r + 2 * seats + k] as string | null;
      seat.controlPart = refs[r + 3 * seats + k] as string | null;
      const c = seat.controls;
      c.pitch = a[n++]!;
      c.yaw = a[n++]!;
      c.roll = a[n++]!;
      c.translate.x = a[n++]!;
      c.translate.y = a[n++]!;
      c.translate.z = a[n++]!;
      c.throttle = a[n++]!;
      if (a[n] === 0) seat.sasHold = null;
      else seat.sasHold = { x: a[n + 1]!, y: a[n + 2]!, z: a[n + 3]! };
      n += 4;
      seat.reference = a[n++] !== 0 ? 'orbit' : 'surface';
      if (!inOrder) island.seats.set(accountId, seat);
    }
    r += 4 * seats;
    b.n = n;
    b.r = r;
    const recs = island.recs;
    for (let slot = 0; slot < recs.length; slot++) {
      const rec = recs[slot]!;
      n = b.n;
      rec.mode = MODES[a[n++]!]!;
      rec.attended = a[n++] !== 0;
      rec.pilot = refs[b.r++] as string | null;
      rec.bornTick = a[n++]!;
      rec.revision = a[n++]!;
      rec.thresholdWatch = a[n++] !== 0;
      rec.terrainRegime = a[n++] !== 0;
      rec.fineBelow = NaN;
      rec.trackHold = a[n++] !== 0;
      rec.coastTime = a[n++]!;
      rec.forceIntegrate = a[n++] !== 0;
      rec.nearOther = a[n++] !== 0;
      rec.admittedFromHead = a[n] !== 0 ? a[n + 1]! : null;
      n += 2;
      rec.reservation = RESERVATIONS[a[n++]!]!;
      rec.orbit = refs[b.r++] as Orbit | null;
      const nextBodyId = refs[b.r++] as string | null;
      if (a[n] === 0) rec.railsEvent = null;
      else {
        const kind = EVENT_KINDS[a[n + 2]!]!;
        const ev = rec.railsEvent;
        if (ev === null || ev.ut !== a[n + 1] || ev.kind !== kind || ev.nextBodyId !== nextBodyId) rec.railsEvent = { ut: a[n + 1]!, kind, nextBodyId };
      }
      n += 3;
      rec.protected = a[n++] !== 0;
      b.n = n;
      kept[slot] = readVesselState(b, rec.vessel);
    }
    if (b.n !== end || b.r !== endRefs) throw new IslandStateError('foreign', `island ${island.id}: the state of tick ${s.tick} does not read as it was written (${end} numbers and ${endRefs} references written, ${b.n} and ${b.r} read): the island is not to be used`);
    island.queue = s.queue.slice();
    // (The island has this very shape: its next save names the same object, on an island decoded for the restore too.)
    island.stateShape = s.shape;
  } finally {
    b.n = end;
    b.r = endRefs;
  }
}
