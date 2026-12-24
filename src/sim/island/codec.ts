/**
 * The island codec ("The island has state of its own, and it is whole too").
 *
 * Besides its vessels (blobs of the vessel codec, written WITHOUT their LABELS block) an island
 * blob carries: the tick and the frame body; the reference orbit; the member list in slot order with each
 * member's mode (the tier flag is the mode 'armed'), its conic and next event, its seat and attendance, its
 * tick of birth, the threshold-watch and terrain-regime flags, the coast timer; the anchor; nascent pairs;
 * U5 pairs with their clearing timers; capture constraints with their timers; what the pair pass remembers of the contacts; admitted copies with their
 * old heads and reservation state; the pending merge tick; per pilot the latched controls, the hold
 * direction, the velocity reference, the craft she sits in and her control point; the jump in force; and the inputs queued for ticks
 * the island has not reached. It carries NO clock base and no phase of the control tick
 * or of the sun sample: those are fixed functions of the tick (src/sim/clock.ts).
 *
 * Layout: `FSPI`, u16 version, the defsHash it was written under, the island's id, the BODY as one length-prefixed block,
 * then the NAMES block (the names of every vessel and of its craft, in slot order; absent when written
 * without names). `islandHash` is the hash of the body: it does not cover the header or the names, so two
 * replicas that call a craft differently, or run another build of the same definitions, are the same state.
 *
 * Not carried, because it is not state: the step mode (a replica reads a server checkpoint in predict
 * mode), the previous pose of presentation interpolation (the first frame after a restore is not
 * interpolated), terrain requests (they are issued again at the next control tick) and counters.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { Vec3 } from '@/core/math/vec3';
import { hashLibrary } from '@/core/defs/hash';
import { TICKS_PER_SECOND } from '../clock';
import { HELD_POINT_NUMBERS, type HeldPoint, type PairMemory } from '../contact/memory';
import { decodeVessel, encodeVessel, hashBytes, libraryResolver, rebuildStructure, VesselDecodeError, type DefResolver, type Vessel } from '../vessel';
import { Reader, Writer } from '../vessel/codec';
import { poseLeaves, sameLeaf, setVesselLeaves, vesselLeaves } from '../vessel/leaves';
import type { IslandCommand, IslandDeps, IslandInit, IslandInput, IslandTimer, MemberMode, NascentOrigin, ReservationState, StepMode } from './api';
import { isStateOutcome } from './api';
import { inputOrder, jumpAccepted } from './inputs';
import type { IslandImpl } from './island';
import { fresh, relist, restoreMember, wake, type Rec } from './members';
import { IslandOpError } from './ops';
import { setReference } from './reference';
import type { Seat } from './seats';
import type { RailsEvent, RailsEventKind } from './rails';
import { orbitOf } from './rails';

/**
 * The one layout this build writes and reads; raise it with any change of the bytes, the vessel codec's included (a
 * member's blob states its own version inside the body). A blob of another version is refused: stored islands are wiped
 * with the lobby, not converted.
 */
export const ISLAND_CODEC_VERSION = 12;
const MAGIC = [0x46, 0x53, 0x50, 0x49]; // "FSPI"

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const MODES: readonly MemberMode[] = ['landed', 'rails', 'armed', 'integrated'];
const EVENT_KINDS: readonly RailsEventKind[] = ['soiEnter', 'soiExit', 'atmosphere', 'impact', 'recheck', 'terrain'];
/** (The index is in the bytes, of this list and those below: a new order is a new version.) */
const RESERVATIONS: readonly ReservationState[] = ['none', 'requested', 'granted', 'denied', 'committed'];
const TIMERS: readonly IslandTimer[] = ['handsOff', 'enginesOff'];
const INPUT_KINDS: readonly IslandInput['kind'][] = ['controls', 'reference', 'command', 'seat', 'helm', 'add', 'remove', 'reservation', 'destruct', 'timer', 'rate', 'mergeAt', 'protect', 'settle', 'clearing', 'jump'];
/** The births of a nascent pair in the order of their byte. */
const ORIGINS: readonly NascentOrigin[] = ['separation', 'undock'];
const COMMAND_KINDS: readonly IslandCommand['kind'][] = ['stage', 'abort', 'sas', 'sasMode', 'rcs', 'legs', 'lights', 'fineControl', 'armPort', 'undock', 'controlPoint'];
const SAS_MODES: readonly string[] = ['stability', 'prograde', 'retrograde', 'normal', 'antinormal', 'radialOut', 'radialIn', 'maneuver', 'target', 'antiTarget', 'portAlign'];

const indexIn = <T>(list: readonly T[], x: T, what: string): number => {
  const i = list.indexOf(x);
  if (i < 0) throw new Error(`island codec: unknown ${what} "${String(x)}"`);
  return i;
};
const fromIndex = <T>(list: readonly T[], i: number, what: string): T => {
  const x = list[i];
  if (x === undefined) throw new IslandOpError('format', `unknown ${what} ${i}`);
  return x;
};

function wStr(w: Writer, s: string): void {
  const b = utf8.encode(s);
  w.uint(b.length);
  w.bytes(b);
}
function rStr(r: Reader): string {
  return utf8Decoder.decode(r.bytes(r.uint()));
}
function wOptStr(w: Writer, s: string | null): void {
  w.bool(s !== null);
  if (s !== null) wStr(w, s);
}
const rOptStr = (r: Reader): string | null => (r.bool() ? rStr(r) : null);
function wVec(w: Writer, v: Vec3): void {
  w.f64(v.x);
  w.f64(v.y);
  w.f64(v.z);
}
const rVec = (r: Reader): Vec3 => ({ x: r.f64(), y: r.f64(), z: r.f64() });
function wOptTick(w: Writer, t: number | null): void {
  w.bool(t !== null);
  if (t !== null) w.f64(t);
}
const rOptTick = (r: Reader): number | null => (r.bool() ? r.f64() : null);
function wControls(w: Writer, c: ControlInputs): void {
  w.f64(c.pitch);
  w.f64(c.yaw);
  w.f64(c.roll);
  wVec(w, c.translate);
  w.f64(c.throttle);
}
const rControls = (r: Reader): ControlInputs => ({ pitch: r.f64(), yaw: r.f64(), roll: r.f64(), translate: rVec(r), throttle: r.f64() });
function wBytes(w: Writer, b: Uint8Array): void {
  w.uint(b.length);
  w.bytes(b);
}
const rBytes = (r: Reader): Uint8Array => r.bytes(r.uint()).slice();

function wInput(w: Writer, i: IslandInput): void {
  w.u8(indexIn(INPUT_KINDS, i.kind, 'input kind'));
  w.f64(i.tick);
  wStr(w, i.accountId);
  w.f64(i.seq);
  switch (i.kind) {
    case 'controls':
      wStr(w, i.vesselId);
      wControls(w, i.controls);
      w.bool(i.sasHold !== null);
      if (i.sasHold !== null) wVec(w, i.sasHold);
      break;
    case 'reference':
      wStr(w, i.vesselId);
      w.bool(i.reference === 'orbit');
      break;
    case 'command':
      wStr(w, i.vesselId);
      w.u8(indexIn(COMMAND_KINDS, i.command.kind, 'command'));
      if (i.command.kind === 'sas' || i.command.kind === 'rcs' || i.command.kind === 'fineControl') w.bool(i.command.on);
      if (i.command.kind === 'sasMode') w.u8(indexIn(SAS_MODES, i.command.mode, 'SAS mode'));
      if (i.command.kind === 'armPort' || i.command.kind === 'undock') wStr(w, i.command.portId);
      if (i.command.kind === 'armPort') w.bool(i.command.armed);
      if (i.command.kind === 'controlPoint') wOptStr(w, i.command.partKey);
      break;
    case 'seat':
      wStr(w, i.vesselId);
      w.bool(i.aboard);
      wOptStr(w, i.craftId ?? null);
      break;
    case 'helm':
      wStr(w, i.vesselId);
      wOptStr(w, i.pilot);
      wOptStr(w, i.craftId);
      wOptStr(w, i.controlPartKey);
      break;
    case 'add':
      wBytes(w, i.vessel);
      w.f64(i.bornTick);
      wOptTick(w, i.admittedFromHead);
      break;
    case 'remove':
      wStr(w, i.vesselId);
      w.bool(i.reason === 'removed');
      break;
    case 'reservation':
      wStr(w, i.vesselId);
      w.u8(indexIn(RESERVATIONS, i.state, 'reservation state'));
      break;
    case 'destruct':
      wStr(w, i.vesselId);
      break;
    case 'timer':
      wStr(w, i.vesselId);
      w.u8(indexIn(TIMERS, i.timer, 'timer'));
      break;
    case 'rate':
      w.f64(i.rate);
      break;
    case 'mergeAt':
      wOptTick(w, i.mergeTick);
      break;
    case 'protect':
      wStr(w, i.vesselId);
      w.bool(i.on);
      break;
    case 'settle':
      wStr(w, i.vesselId);
      break;
    case 'clearing':
      wStr(w, i.a);
      wStr(w, i.b);
      w.bool(i.on);
      w.f64(i.sinceTick);
      break;
    case 'jump':
      w.f64(i.toTick);
      break;
  }
}

function rInput(r: Reader): IslandInput {
  const kind = fromIndex(INPUT_KINDS, r.u8(), 'input kind');
  const base = { tick: r.f64(), accountId: rStr(r), seq: r.f64() };
  switch (kind) {
    case 'controls':
      return { ...base, kind, vesselId: rStr(r), controls: rControls(r), sasHold: r.bool() ? rVec(r) : null };
    case 'reference':
      return { ...base, kind, vesselId: rStr(r), reference: r.bool() ? 'orbit' : 'surface' };
    case 'command': {
      const vesselId = rStr(r);
      const c = fromIndex(COMMAND_KINDS, r.u8(), 'command');
      let command: IslandCommand;
      if (c === 'sas' || c === 'rcs' || c === 'fineControl') command = { kind: c, on: r.bool() };
      else if (c === 'sasMode') command = { kind: c, mode: fromIndex(SAS_MODES, r.u8(), 'SAS mode') as Extract<IslandCommand, { kind: 'sasMode' }>['mode'] };
      else if (c === 'armPort') command = { kind: c, portId: rStr(r), armed: r.bool() };
      else if (c === 'undock') command = { kind: c, portId: rStr(r) };
      else if (c === 'controlPoint') command = { kind: c, partKey: rOptStr(r) };
      else command = { kind: c };
      return { ...base, kind, vesselId, command };
    }
    case 'seat': {
      const seat: Extract<IslandInput, { kind: 'seat' }> = { ...base, kind, vesselId: rStr(r), aboard: r.bool() };
      // (An input that names no craft has no such field, as it was given.)
      const craftId = rOptStr(r);
      if (craftId !== null) seat.craftId = craftId;
      return seat;
    }
    case 'helm':
      return { ...base, kind, vesselId: rStr(r), pilot: rOptStr(r), craftId: rOptStr(r), controlPartKey: rOptStr(r) };
    case 'add':
      return { ...base, kind, vessel: rBytes(r), bornTick: r.f64(), admittedFromHead: rOptTick(r) };
    case 'remove':
      return { ...base, kind, vesselId: rStr(r), reason: r.bool() ? 'removed' : 'left' };
    case 'reservation':
      return { ...base, kind, vesselId: rStr(r), state: fromIndex(RESERVATIONS, r.u8(), 'reservation state') };
    case 'destruct':
      return { ...base, kind, vesselId: rStr(r) };
    case 'timer':
      return { ...base, kind, vesselId: rStr(r), timer: fromIndex(TIMERS, r.u8(), 'timer') };
    case 'rate':
      return { ...base, kind, rate: r.f64() };
    case 'mergeAt':
      return { ...base, kind, mergeTick: rOptTick(r) };
    case 'protect':
      return { ...base, kind, vesselId: rStr(r), on: r.bool() };
    case 'settle':
      return { ...base, kind, vesselId: rStr(r) };
    case 'clearing':
      return { ...base, kind, a: rStr(r), b: rStr(r), on: r.bool(), sinceTick: r.f64() };
    case 'jump':
      return { ...base, kind, toTick: r.f64() };
  }
}

/** Refuses the bytes of another codec version, in words. */
function checkVersion(version: number, what: string): void {
  if (version !== ISLAND_CODEC_VERSION) throw new IslandOpError('version', `${what} is of island codec version ${version} and this build reads version ${ISLAND_CODEC_VERSION} only`);
}

/**
 * One island input as bytes, standing alone: the codec version (u16), then the input exactly as an island blob writes a
 * queued input, and nothing after it. So there is one encoding of an input: the queue in an island's bytes and the
 * wire's `input` operation.
 */
export function encodeIslandInput(input: IslandInput): Uint8Array {
  const w = new Writer();
  w.u16(ISLAND_CODEC_VERSION);
  wInput(w, input);
  return w.done();
}

/**
 * The island input `encodeIslandInput` wrote. Throws `IslandOpError`: 'version' for another codec version; 'format' for
 * bytes that are not one input, whole (cut short, an unknown kind or value, bytes after it).
 */
export function decodeIslandInput(bytes: Uint8Array): IslandInput {
  try {
    const r = new Reader(bytes);
    checkVersion(r.u16(), 'the input');
    const input = rInput(r);
    if (r.left !== 0) throw new IslandOpError('format', `the input is followed by ${r.left} bytes`);
    return input;
  } catch (e) {
    if (e instanceof IslandOpError) throw e;
    throw new IslandOpError('format', `the input does not read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const defsHashCache = new WeakMap<object, string>();
/** The hash of a library, made once: it takes longer than a pass has. */
export function defsHashOf(deps: Pick<IslandDeps, 'defs'>): string {
  let h = defsHashCache.get(deps.defs);
  if (h === undefined) {
    h = hashLibrary(deps.defs);
    defsHashCache.set(deps.defs, h);
  }
  return h;
}

/** The whole island as bytes. `names` false leaves the NAMES block out (the body, and so the hash, is the same). */
export function encodeIsland(island: IslandImpl, names: boolean, form: IslandForm = 'authoritative'): Uint8Array {
  const defsHash = defsHashOf(island.deps);
  const b = new Writer();
  b.f64(island.tick);
  wStr(b, island.bodyId);
  b.f64(island.rate);
  wOptTick(b, island.mergeTick);
  wOptTick(b, island.jumpTo);
  b.bool(island.railsWarp);
  const ref = island.reference;
  b.bool(ref !== null);
  if (ref !== null) {
    wVec(b, ref.r0);
    wVec(b, ref.v0);
    b.f64(ref.tick);
  }
  b.uint(island.recs.length);
  for (const rec of island.recs) wMember(b, rec, defsHash, form);
  const anchor = island.anchorId;
  b.uint(anchor === null ? 0 : island.recs.findIndex((r) => r.vessel.id === anchor) + 1);
  b.uint(island.nascentPairs.length);
  for (const p of island.nascentPairs) {
    wStr(b, p.a);
    wStr(b, p.b);
    b.u8(indexIn(ORIGINS, p.origin, 'nascent origin'));
  }
  b.uint(island.clearingPairs.length);
  for (const p of island.clearingPairs) {
    wStr(b, p.a);
    wStr(b, p.b);
    b.f64(p.sinceTick);
  }
  b.uint(island.captures.length);
  for (const c of island.captures) {
    wStr(b, c.a);
    wStr(b, c.b);
    b.uint(c.aPort);
    b.uint(c.bPort);
    wBytes(b, c.state);
    b.f64(c.clampTicks);
    b.f64(c.ageTicks);
    b.f64(c.dwellTicks);
  }
  const contacts = form === 'authoritative' ? island.pass.memory() : [];
  b.uint(contacts.length);
  for (const c of contacts) {
    wStr(b, c.a);
    wStr(b, c.b);
    b.bool(c.toldTick > -Infinity);
    if (c.toldTick > -Infinity) {
      b.f64(c.toldTick);
      b.num(c.toldSpeed);
    }
    b.uint(c.points.length);
    for (const p of c.points) {
      b.uint(p.pieceA);
      b.uint(p.pieceB);
      for (const k of HELD_POINT_NUMBERS) b.num(p[k]);
    }
  }
  const seats = [...island.seats.values()].sort((x, y) => (x.accountId < y.accountId ? -1 : x.accountId > y.accountId ? 1 : 0));
  b.uint(seats.length);
  for (const s of seats) {
    wStr(b, s.accountId);
    wStr(b, s.vesselId);
    wControls(b, s.controls);
    b.bool(s.sasHold !== null);
    if (s.sasHold !== null) wVec(b, s.sasHold);
    b.bool(s.reference === 'orbit');
    wOptStr(b, s.craftId);
    wOptStr(b, s.controlPart);
  }
  // The queue in the canonical order of inputs: the order they arrived in is no state.
  const queue = island.queue.slice().sort(inputOrder);
  b.uint(queue.length);
  for (const i of queue) wInput(b, i);

  const out = new Writer();
  for (const m of MAGIC) out.u8(m);
  out.u16(ISLAND_CODEC_VERSION);
  wStr(out, defsHash);
  wStr(out, island.id);
  out.block(b);
  if (names) {
    const n = new Writer();
    for (const rec of island.recs) {
      wStr(n, rec.vessel.name);
      n.uint(rec.vessel.crafts.length);
      for (const c of rec.vessel.crafts) wStr(n, c.name);
    }
    out.bool(true);
    out.block(n);
  } else out.bool(false);
  return out.done();
}

function openIsland(bytes: Uint8Array): { defsHash: string; id: string; body: Reader; names: Reader | null } {
  try {
    const r = new Reader(bytes);
    for (const m of MAGIC) if (r.left < 1 || r.u8() !== m) throw new IslandOpError('format', 'not an island blob (the magic bytes are missing)');
    checkVersion(r.u16(), 'the island');
    const defsHash = rStr(r);
    const id = rStr(r);
    const body = r.block();
    const names = r.bool() ? r.block() : null;
    return { defsHash, id, body, names };
  } catch (e) {
    if (e instanceof VesselDecodeError) throw new IslandOpError('format', e.message);
    throw e;
  }
}

/**
 * THE TWO FORMS OF AN ISLAND'S BYTES. 'authoritative': the island's own bytes, as every encoding of it (`encode`, the journal, a checkpoint, a
 * migration, the golden flight) has always been. 'replicated': the same bytes with WHAT OF A MEMBER'S RECORD IS THE
 * AUTHORITATIVE ISLAND'S ALONE written as a fixed value - what a replica and its server compare (`Island.replicatedHash`,
 * `Island.replicatedMember`). No reader ever sees the replicated form: it is for comparing, never for decoding.
 */
export type IslandForm = 'authoritative' | 'replicated';

/**
 * WHAT OF A MEMBER'S RECORD IS THE AUTHORITATIVE ISLAND'S ALONE, IN THIS ONE PLACE, with the value the replicated form
 * writes for it:
 *  - `thresholdWatch` (false): derived at every control tick (`watchThresholds` of ./watch.ts) from the members' states, a
 *    COLLISION AHEAD among them; the other member of such a pair may be one the server FOLLOWS through a contact, which a
 *    replica holds within the tolerances and not to the bit, so a replica cannot derive it for a member no contact
 *    follows. It decides which followed members the server keeps shadows of (`stepShadows`) and what its host reports
 *    (`thresholdWatch()`): nothing a replica steps by (a replica's `following()` is false).
 * And of the island's own items, what the pair pass remembers of the contacts (written as none): a replica solves no contact.
 */
export const AUTHORITATIVE_ONLY: { readonly thresholdWatch: boolean } = { thresholdWatch: false };

/** One member as the codec writes it: its vessel (without labels) and everything the island keeps about it. */
function wMember(b: Writer, rec: Rec, defsHash: string, form: IslandForm = 'authoritative'): void {
  wBytes(b, encodeVessel(rec.vessel, { defsHash, labels: false }));
  wMemberItems(b, rec, form);
}

/**
 * Everything the island keeps about a member, as the codec writes it after the member's vessel. `form`:
 * 'replicated' writes `AUTHORITATIVE_ONLY`'s values in place of the record's.
 */
function wMemberItems(b: Writer, rec: Rec, form: IslandForm = 'authoritative'): void {
  b.u8(indexIn(MODES, rec.mode, 'mode'));
  b.bool(rec.attended);
  wOptStr(b, rec.pilot);
  b.f64(rec.bornTick);
  b.f64(rec.revision);
  b.bool(form === 'replicated' ? AUTHORITATIVE_ONLY.thresholdWatch : rec.thresholdWatch);
  b.bool(rec.terrainRegime);
  b.bool(rec.trackHold);
  b.f64(rec.coastTime);
  b.bool(rec.forceIntegrate);
  b.bool(rec.nearOther);
  wOptTick(b, rec.admittedFromHead);
  b.u8(indexIn(RESERVATIONS, rec.reservation, 'reservation state'));
  b.bool(rec.orbit !== null);
  if (rec.orbit !== null) {
    wVec(b, rec.orbit.r0);
    wVec(b, rec.orbit.v0);
    b.f64(rec.orbit.t0);
  }
  const ev = rec.railsEvent;
  b.bool(ev !== null);
  if (ev !== null) {
    b.f64(ev.ut);
    b.u8(indexIn(EVENT_KINDS, ev.kind, 'event kind'));
    wOptStr(b, ev.nextBodyId);
  }
  b.bool(rec.protected);
}

/** What `wMember` wrote. */
interface MemberState {
  vessel: Vessel;
  mode: Rec['mode'];
  attended: boolean;
  pilot: string | null;
  bornTick: number;
  revision: number;
  thresholdWatch: boolean;
  terrainRegime: boolean;
  trackHold: boolean;
  coastTime: number;
  forceIntegrate: boolean;
  nearOther: boolean;
  admittedFromHead: number | null;
  reservation: Rec['reservation'];
  orbit: Rec['orbit'];
  railsEvent: RailsEvent | null;
  protected: boolean;
}

function rMember(island: IslandImpl, r: Reader, resolver: DefResolver): MemberState {
  const { vessel } = decodeVessel(rBytes(r), { resolver });
  return { vessel, ...rMemberItems(island, r) };
}

/** What `wMemberItems` wrote. */
function rMemberItems(island: IslandImpl, r: Reader): Omit<MemberState, 'vessel'> {
  const mode = fromIndex(MODES, r.u8(), 'mode');
  const attended = r.bool();
  const pilot = rOptStr(r);
  const bornTick = r.f64();
  const revision = r.f64();
  const thresholdWatch = r.bool();
  const terrainRegime = r.bool();
  const trackHold = r.bool();
  const coastTime = r.f64();
  const forceIntegrate = r.bool();
  const nearOther = r.bool();
  const admittedFromHead = rOptTick(r);
  const reservation = fromIndex(RESERVATIONS, r.u8(), 'reservation state');
  let orbit: Rec['orbit'] = null;
  if (r.bool()) {
    const r0 = rVec(r);
    const v0 = rVec(r);
    orbit = orbitOf(island.frames, island.bodyId, { r: r0, v: v0 }, r.f64());
  }
  let railsEvent: RailsEvent | null = null;
  if (r.bool()) {
    railsEvent = { ut: r.f64(), kind: fromIndex(EVENT_KINDS, r.u8(), 'event kind'), nextBodyId: null };
    railsEvent.nextBodyId = rOptStr(r);
  }
  const prot = r.bool();
  return { mode, attended, pilot, bornTick, revision, thresholdWatch, terrainRegime, trackHold, coastTime, forceIntegrate, nearOther, admittedFromHead, reservation, orbit, railsEvent, protected: prot };
}

/** Put what the codec carries of a member into its record (the vessel is set by the caller). */
function setMember(rec: Rec, m: Omit<MemberState, 'vessel'>): void {
  rec.bornTick = m.bornTick;
  rec.mode = m.mode;
  rec.tier = m.mode === 'armed' ? 'armed' : 'full';
  rec.thresholdWatch = m.thresholdWatch;
  rec.terrainRegime = m.terrainRegime;
  rec.trackHold = m.trackHold;
  rec.coastTime = m.coastTime;
  rec.forceIntegrate = m.forceIntegrate;
  rec.nearOther = m.nearOther;
  rec.admittedFromHead = m.admittedFromHead;
  rec.reservation = m.reservation;
  rec.orbit = m.orbit;
  rec.railsEvent = m.railsEvent;
  rec.protected = m.protected;
}

/**
 * One member in the island codec's own form (an `outcome` operation's blob): the vessel and every item the
 * island keeps about it, as `encode` writes them, its protection included. THE MEMBER AT THE ISLAND'S TICK: an Armed
 * member's vessel is brought to the tick first (`fresh` of ./members.ts: it is not stepped, and stands where it was last
 * looked at) - a blob of an earlier tick under the island's stamp is one every holder refuses ('tick').
 */
export function encodeMember(island: IslandImpl, rec: Rec, form: IslandForm = 'authoritative'): Uint8Array {
  fresh(island, rec);
  const b = new Writer();
  wMember(b, rec, defsHashOf(island.deps), form);
  return b.done();
}

// ------------------------------------------------------------------------ the state-only outcome

/** The layout of a state outcome, its second byte: raised with any change of it, and any other is refused. */
const STATE_FORM = 3;
/** The surface states in the order the form's byte counts them (the form's own list: the vessel codec's is its own). */
const FORM_SURFACES: readonly Vessel['surface'][] = ['none', 'prelaunch', 'landed', 'splashed'];

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * THE STATE-ONLY OUTCOME of a member (the `state` operation): what makes
 * a replica's copy the server's member TO THE BIT when a contact changed nothing but what a step changes.
 * `twin` is what a replica holds of the member (the island's shadow). The blob: the form, the island's tick,
 * the island's items about the member, the mark of the vessel's shape and the number of its leaves
 * (`vesselLeaves`), and the leaves stated, each by the gap to the one before with its float64: the thirteen
 * of the pose ALWAYS (a replica that a pose put right meanwhile differs from the twin in the pose alone),
 * every other leaf where the member differs from the twin.
 *
 * AND THE SURFACE STATE, always (one byte after the island's items). `Vessel.surface` is a string, no
 * leaf, and it is the one string a step changes that A REPLICA CANNOT ARRIVE AT BY ITSELF: a piece that lies on
 * a vessel held on the body is 'landed' on the server because the pair pass tells its step it is in contact
 * with the ground through its support; a replica solves no contact, steps the piece alone and has 'none'. The holder takes the stated
 * surface BEFORE its vessel's shape is held against the sender's mark (the mark covers every string, the
 * surface among them): the twin here, a replica's member in `applyStateBytes`.
 *
 * EXACT BY THE CODEC'S OWN MEASURE: the blob is applied to the twin here, and it is returned only when the
 * twin's vessel then encodes to the member's bytes. Null when the two have another shape (the whole member is
 * sent) or the bytes differ (then the twin is no longer what a replica holds: the caller makes it again).
 */
export function encodeStateOutcome(island: IslandImpl, rec: Rec, twin: Vessel): Uint8Array | null {
  const mine: number[] = [];
  const theirs: number[] = [];
  const shape = vesselLeaves(rec.vessel, mine);
  // The twin takes the member's surface state as a replica takes it from the form, then the shapes are compared.
  const had = twin.surface;
  twin.surface = rec.vessel.surface;
  if (vesselLeaves(twin, theirs) !== shape || theirs.length !== mine.length) {
    twin.surface = had;
    return null;
  }
  const pose = poseLeaves(rec.vessel);
  const indices: number[] = [];
  const values: number[] = [];
  let p = 0;
  for (let i = 0; i < mine.length; i++) {
    const isPose = p < pose.length && pose[p] === i;
    if (isPose) p++;
    if (!isPose && sameLeaf(mine[i]!, theirs[i]!)) continue;
    indices.push(i);
    values.push(mine[i]!);
  }
  const b = new Writer();
  // (A whole member's blob begins with the length of its vessel's, never 0: `isStateOutcome`.)
  b.u8(0);
  b.u8(STATE_FORM);
  b.f64(island.tick);
  wMemberItems(b, rec);
  b.u8(indexIn(FORM_SURFACES, rec.vessel.surface, 'surface state'));
  b.f64(shape);
  b.uint(mine.length);
  b.uint(indices.length);
  let last = -1;
  for (let k = 0; k < indices.length; k++) {
    b.uint(indices[k]! - last - 1);
    b.f64(values[k]!);
    last = indices[k]!;
  }
  // The proof, before it is reported: the twin with these leaves IS the member, in the vessel codec's bytes.
  setVesselLeaves(twin, indices, values);
  // (And its structure is made again of them, as `applyStateBytes` makes a replica's: what it holds from here.)
  rebuildStructure(twin);
  const defsHash = defsHashOf(island.deps);
  if (!sameBytes(encodeVessel(twin, { defsHash, labels: false }), encodeVessel(rec.vessel, { defsHash, labels: false }))) return null;
  return b.done();
}

/** Apply a state-only outcome to a member (`encodeStateOutcome`). Refused, changing nothing, at another tick ('tick') and on a member of another shape ('format'). */
export function applyStateBytes(island: IslandImpl, rec: Rec, bytes: Uint8Array): void {
  let tick: number;
  let items: Omit<MemberState, 'vessel'>;
  let shape: number;
  let count: number;
  let surface: Vessel['surface'];
  const indices: number[] = [];
  const values: number[] = [];
  try {
    const r = new Reader(bytes, 1);
    const form = r.u8();
    if (form !== STATE_FORM) throw new IslandOpError('format', `a state outcome of form ${form}: this build reads form ${STATE_FORM} only`);
    tick = r.f64();
    items = rMemberItems(island, r);
    surface = fromIndex(FORM_SURFACES, r.u8(), 'surface state');
    shape = r.f64();
    count = r.uint();
    let at = -1;
    for (let n = r.uint(); n > 0; n--) {
      at += r.uint() + 1;
      indices.push(at);
      values.push(r.f64());
    }
  } catch (e) {
    if (e instanceof IslandOpError) throw e;
    throw new IslandOpError('format', `the state outcome does not read: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (tick !== island.tick) throw new IslandOpError('tick', `the state outcome of "${rec.vessel.id}" is its state at tick ${tick}, the island stands at ${island.tick}`, tick);
  wake(island, rec);
  // The member here must have the sender's shape: the same leaves at the same places, under the surface state the
  // form states (the mark covers it; refused, the member keeps the surface state it had).
  const have: number[] = [];
  const was = rec.vessel.surface;
  rec.vessel.surface = surface;
  if (vesselLeaves(rec.vessel, have) !== shape || have.length !== count) {
    rec.vessel.surface = was;
    throw new IslandOpError('format', `the state outcome of "${rec.vessel.id}" is of a vessel of another shape (${count} numbers there, ${have.length} here)`);
  }
  setVesselLeaves(rec.vessel, indices, values);
  // THE STRUCTURE IS MADE AGAIN OF THE NEW LEAVES, as a decoded vessel's is (its carried state is kept: it has the
  // structure's lengths). The cache is derived from the parts AND from leaves a threshold changes (a crew that
  // was lost counts for no command authority, no seat): a holder that kept the old one stepped another vessel
  // than the sender's from here (found by island-core's seeded entries when the form first carried `crewLost`).
  rebuildStructure(rec.vessel);
  rec.previous = null;
  rec.revision = items.revision;
  setMember(rec, items);
  if (items.mode === 'armed') relist(island);
}

/** A vessel as an operation carries it (`add`, `replace`): the vessel codec's blob under the island's definitions, with its labels. */
export function encodeVesselBlob(island: IslandImpl, vessel: Vessel): Uint8Array {
  return encodeVessel(vessel, { defsHash: defsHashOf(island.deps) });
}

/** The vessel of a member blob (`encodeMember`): what a holder that takes the blob has of the member from there. */
export function memberVessel(island: IslandImpl, bytes: Uint8Array): Vessel {
  return rMember(island, new Reader(bytes), island.deps.resolver ?? libraryResolver(island.deps.defs)).vessel;
}

/** Make a member what `encodeMember` wrote of it on another island in the same state otherwise: its vessel and the island's items about it. Who sits where is not touched. */
export function restoreMemberBytes(island: IslandImpl, rec: Rec, bytes: Uint8Array): void {
  // (The state-only form of an outcome: the leaves by which the sender's member differs, not the member.)
  if (isStateOutcome(bytes)) {
    applyStateBytes(island, rec, bytes);
    return;
  }
  let m: MemberState;
  try {
    m = rMember(island, new Reader(bytes), island.deps.resolver ?? libraryResolver(island.deps.defs));
  } catch (e) {
    if (e instanceof IslandOpError) throw e;
    throw new IslandOpError('format', `the member blob does not read: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (m.vessel.id !== rec.vessel.id) throw new IslandOpError('ids', `the blob holds vessel "${m.vessel.id}", the slot holds "${rec.vessel.id}"`);
  // The blob is the member at ONE tick: its age counts from its tick of birth (`Vessel.age` of a member is the island's
  // time since then). On an island that stands at another tick it would lay an old state over a later one (parts that
  // have left since, a place it has flown on from): refused, with the tick it belongs to.
  const of = m.bornTick + Math.round(m.vessel.age * TICKS_PER_SECOND);
  if (of !== island.tick) throw new IslandOpError('tick', `the member blob of "${m.vessel.id}" is its state at tick ${of}, the island stands at ${island.tick}`, of);
  wake(island, rec);
  // THE NAMES STAY THE MEMBER'S (the lead's word, 17.3a): a member blob holds no labels (`encodeMember`), and a vessel read
  // without them is called as its vehicle - a piece told whole would bear its parent's name ("Meridian / Heron / Kestrel
  // lunar stack" for "Meridian M-3 third stage"). The member's names were given at its birth by the server's rule: the
  // replica's own split of the same operation names a piece as the server does (`pieceName` of its parts, split.ts), and an
  // `add` or a `replace` carries them; an outcome changes no name.
  m.vessel.name = rec.vessel.name;
  for (const c of m.vessel.crafts) {
    const was = rec.vessel.crafts.find((x) => x.craftId === c.craftId);
    if (was) c.name = was.name;
  }
  rec.vessel = m.vessel;
  rec.previous = null;
  rec.revision = m.revision;
  setMember(rec, m);
  // The blob may state the Armed tier: the lists that follow the modes are made again.
  if (m.mode === 'armed') relist(island);
}

/** Hash of island codec bytes (16 hex digits): the body, which is every byte but the header and the names. */
export function islandHash(bytes: Uint8Array): string {
  const o = openIsland(bytes);
  return hashBytes(o.body.bytes(o.body.left));
}

/** Restore an island from its bytes. `make` builds the empty island of the same kind the encoder had. */
export function decodeIslandInto(make: (init: IslandInit) => IslandImpl, deps: IslandDeps, bytes: Uint8Array, mode: StepMode | undefined): IslandImpl {
  const o = openIsland(bytes);
  const id = o.id;
  const resolver = deps.resolver ?? libraryResolver(deps.defs);
  try {
    const r = o.body;
    const tick = r.f64();
    const bodyId = rStr(r);
    if (!deps.defs.bodies[bodyId]) throw new IslandOpError('frame', `the island is about body "${bodyId}", which the library does not have`);
    const island = make({ id, tick, bodyId, mode, rate: r.f64() });
    island.mergeTick = rOptTick(r);
    const jumpTo = rOptTick(r);
    if (jumpTo !== null && !jumpAccepted(jumpTo, tick)) throw new IslandOpError('format', `the jump in force (tick ${jumpTo}) is not after the island's tick ${tick}`);
    island.jumpTo = jumpTo;
    island.railsWarp = r.bool();
    if (r.bool()) setReference(island, { r0: rVec(r), v0: rVec(r), tick: r.f64() });
    const count = r.uint();
    for (let k = 0; k < count; k++) {
      const m = rMember(island, r, resolver);
      const rec = restoreMember(island, m.vessel, { bornTick: m.bornTick, revision: m.revision, pilot: m.pilot, attended: m.attended });
      setMember(rec, m);
    }
    relist(island);
    const anchorSlot = r.uint();
    const anchor = island.anchorId;
    if ((anchorSlot === 0 ? null : (island.recs[anchorSlot - 1]?.vessel.id ?? '?')) !== anchor) throw new IslandOpError('format', 'the anchor the blob states is not the anchor of its members');
    for (let n = r.uint(); n > 0; n--) island.nascentPairs.push({ a: rStr(r), b: rStr(r), origin: fromIndex(ORIGINS, r.u8(), 'nascent origin') });
    for (let n = r.uint(); n > 0; n--) island.clearingPairs.push({ a: rStr(r), b: rStr(r), sinceTick: r.f64() });
    for (let n = r.uint(); n > 0; n--) island.captures.push({ a: rStr(r), b: rStr(r), aPort: r.uint(), bPort: r.uint(), state: rBytes(r), clampTicks: r.f64(), ageTicks: r.f64(), dwellTicks: r.f64() });
    const contacts: PairMemory[] = [];
    for (let n = r.uint(); n > 0; n--) {
      const c: PairMemory = { a: rStr(r), b: rStr(r), points: [], toldTick: -Infinity, toldSpeed: 0 };
      if (r.bool()) {
        c.toldTick = r.f64();
        c.toldSpeed = r.num();
      }
      for (let k = r.uint(); k > 0; k--) {
        const p: HeldPoint = { pieceA: r.uint(), pieceB: r.uint(), ln: 0, fx: 0, fy: 0, fz: 0, ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0 };
        for (const f of HELD_POINT_NUMBERS) p[f] = r.num();
        c.points.push(p);
      }
      contacts.push(c);
    }
    island.pass.remember(contacts);
    for (let n = r.uint(); n > 0; n--) {
      const accountId = rStr(r);
      const seat: Seat = { accountId, vesselId: rStr(r), craftId: null, controlPart: null, controls: rControls(r), sasHold: r.bool() ? rVec(r) : null, reference: r.bool() ? 'orbit' : 'surface' };
      seat.craftId = rOptStr(r);
      seat.controlPart = rOptStr(r);
      island.seats.set(accountId, seat);
    }
    for (let n = r.uint(); n > 0; n--) island.queue.push(rInput(r));
    if (r.left !== 0) throw new IslandOpError('format', `the body has ${r.left} bytes after its queue`);
    if (o.names) {
      const nr = o.names;
      for (const rec of island.recs) {
        rec.vessel.name = rStr(nr);
        const crafts = nr.uint();
        if (crafts !== rec.vessel.crafts.length) throw new IslandOpError('format', `the names block names ${crafts} craft of "${rec.vessel.id}", which has ${rec.vessel.crafts.length}`);
        for (const c of rec.vessel.crafts) c.name = rStr(nr);
      }
    }
    return island;
  } catch (e) {
    if (e instanceof VesselDecodeError) throw new IslandOpError(e.problem === 'format' ? 'format' : 'vessel', e.message);
    throw e;
  }
}
