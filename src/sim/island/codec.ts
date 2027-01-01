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
 * the island has not reached; the settlements near it by id, revision and the joints under way; the people in it, each with where their
 * frame was when they were last stepped. It carries NO clock base and no phase of the control tick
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
import type { FlowAsk } from '../assembly/flow';
import type { ActionArg, Controls } from '@/core/contracts/control';
import type { PartKey } from '@/core/contracts/ids';
import type { PersonOp } from '@/core/contracts/person';
import type { JointDrive } from '@/core/contracts/settlement';
import type { Vec3 } from '@/core/math/vec3';
import { hashLibrary } from '@/core/defs/hash';
import { TICKS_PER_SECOND } from '../clock';
import { deckContacts } from './carriers';
import { HELD_POINT_NUMBERS, type HeldPoint, type PairMemory } from '../contact/memory';
import type { Fixture } from '../settlement/types';
import { decodeVessel, encodeVessel, hashBytes, libraryResolver, rebuildStructure, VesselDecodeError, type DefResolver, type Vessel } from '../vessel';
import { readPerson, rQuat, wQuat, writePerson } from '../person/codec';
import { Reader, Writer } from '../vessel/codec';
import { poseLeaves, sameLeaf, setVesselLeaves, vesselLeaves } from '../vessel/leaves';
import type { IslandDeps, IslandInit, IslandInput, IslandTimer, MemberMode, NascentOrigin, ReservationState, StepMode } from './api';
import { isStateOutcome } from './api';
import { inputOrder, jumpAccepted } from './inputs';
import type { IslandImpl } from './island';
import { fresh, newPose, relist, restoreMember, wake, type Rec } from './members';
import { IslandOpError } from './ops';
import { setReference } from './reference';
import { seenNow, type Somebody } from './persons';
import { Seat } from './seats';
import type { RailsEvent, RailsEventKind } from './rails';
import { orbitOf } from './rails';

/**
 * The one layout this build writes and reads; raise it with any change of the bytes, the vessel codec's included (a
 * member's blob states its own version inside the body). A blob of another version is refused: stored islands are wiped
 * with the lobby, not converted.
 */
export const ISLAND_CODEC_VERSION = 23;
const MAGIC = [0x46, 0x53, 0x50, 0x49]; // "FSPI"

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const MODES: readonly MemberMode[] = ['landed', 'rails', 'armed', 'integrated'];
const EVENT_KINDS: readonly RailsEventKind[] = ['soiEnter', 'soiExit', 'atmosphere', 'impact', 'recheck', 'terrain'];
/** (The index is in the bytes, of this list and those below: a new order is a new version.) */
const RESERVATIONS: readonly ReservationState[] = ['none', 'requested', 'granted', 'denied', 'committed'];
const TIMERS: readonly IslandTimer[] = ['handsOff', 'enginesOff'];
const INPUT_KINDS: readonly IslandInput['kind'][] = ['controls', 'act', 'enter', 'exit', 'station', 'engage', 'helm', 'add', 'remove', 'reservation', 'destruct', 'timer', 'rate', 'mergeAt', 'protect', 'settle', 'clearing', 'jump', 'fixture', 'fixtureState', 'flow', 'person', 'joint', 'upright', 'latch'];
/** Channels a profile may have: more is no sample. */
const MOST_CHANNELS = 32;
/** The births of a nascent pair in the order of their byte. */
const ORIGINS: readonly NascentOrigin[] = ['separation', 'undock', 'met'];
/** Of a joint that was sent somewhere, one that something is in the way of, and one that goes on. */
const MET = ['', 'halt', 'stop', 'go'] as const;
type PathArg = Extract<ActionArg, { kind: 'path' }>;
const ARG_KINDS: readonly ActionArg['kind'][] = ['none', 'number', 'part', 'partNumber', 'use', 'path'];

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
const wOptNum = (w: Writer, x: number | null): void => {
  w.bool(x !== null);
  if (x !== null) w.uint(x);
};
const rOptNum = (r: Reader): number | null => (r.bool() ? r.uint() : null);

/** What the hands ask: a bit for each channel that is not at rest, then those. */
function wControls(w: Writer, c: Controls): void {
  w.u8(c.profile);
  w.uint(c.values.length);
  w.uint(c.values.reduce((mask, x, i) => (x === 0 ? mask : mask + 2 ** i), 0));
  for (const x of c.values) if (x !== 0) w.int(x);
}
function rControls(r: Reader): Controls {
  const profile = r.u8();
  const count = r.uint();
  if (count > MOST_CHANNELS) throw new IslandOpError('format', `a sample of ${count} channels`);
  const mask = r.uint();
  return { profile, values: Array.from({ length: count }, (_, i) => (Math.floor(mask / 2 ** i) % 2 === 1 ? r.int() : 0)) };
}

const wKey = (w: Writer, key: PartKey): void => {
  wStr(w, key.craft);
  wStr(w, key.part);
};
const rKey = (r: Reader): PartKey => ({ craft: rStr(r), part: rStr(r) });
const wOptKey = (w: Writer, key: PartKey | null): void => {
  w.bool(key !== null);
  if (key !== null) wKey(w, key);
};
const rOptKey = (r: Reader): PartKey | null => (r.bool() ? rKey(r) : null);

/** A joint under way, started at a tick of the island (`setFixtureState` takes no other). */
function wDrive(w: Writer, d: JointDrive): void {
  wKey(w, d.key);
  wStr(w, d.joint);
  w.num(d.from);
  w.num(d.to);
  w.num(d.rate);
  w.f64('tick' in d.at ? d.at.tick : 0);
}
const rDrive = (r: Reader): JointDrive => ({ key: rKey(r), joint: rStr(r), from: r.num(), to: r.num(), rate: r.num(), at: { tick: r.f64() } });

function wArg(w: Writer, a: ActionArg): void {
  w.u8(indexIn(ARG_KINDS, a.kind, 'argument'));
  if (a.kind === 'number' || a.kind === 'partNumber') w.num(a.value);
  if (a.kind === 'part' || a.kind === 'partNumber') {
    wKey(w, a.key);
    wOptStr(w, a.item ?? null);
  }
  if (a.kind === 'use') {
    wKey(w, a.key);
    wStr(w, a.verb);
    wStr(w, a.item);
  }
  if (a.kind === 'path') wPlain(w, [a.frame, a.points, a.speeds]);
}
function rArg(r: Reader): ActionArg {
  const kind = fromIndex(ARG_KINDS, r.u8(), 'argument');
  if (kind === 'none') return { kind };
  if (kind === 'use') return { kind, key: rKey(r), verb: rStr(r), item: rStr(r) };
  if (kind === 'path') {
    const [frame, points, speeds] = rPlain(r) as [PathArg['frame'], PathArg['points'], PathArg['speeds']];
    return { kind, frame, points, speeds };
  }
  const value = kind === 'number' || kind === 'partNumber' ? r.num() : 0;
  if (kind === 'number') return { kind, value };
  const key = rKey(r);
  const item = rOptStr(r);
  const named = item === null ? { key } : { key, item };
  return kind === 'part' ? { kind, ...named } : { kind, ...named, value };
}

/** A record of another part of the game, whole: said seldom, and its shape is not this codec's. Members in the order of their names. */
function wPlain(w: Writer, x: unknown): void {
  if (x === null) w.u8(0);
  else if (typeof x === 'boolean') w.u8(x ? 2 : 1);
  else if (typeof x === 'number') {
    w.u8(3);
    w.num(x);
  } else if (typeof x === 'string') {
    w.u8(4);
    wStr(w, x);
  } else if (Array.isArray(x)) {
    w.u8(5);
    w.uint(x.length);
    for (const e of x) wPlain(w, e);
  } else if (typeof x === 'object') {
    const all = Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    w.u8(6);
    w.uint(all.length);
    for (const [k, v] of all) {
      wStr(w, k);
      wPlain(w, v);
    }
  } else throw new Error(`island codec: a ${typeof x} has no bytes`);
}
function rPlain(r: Reader): unknown {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1 || tag === 2) return tag === 2;
  if (tag === 3) return r.num();
  if (tag === 4) return rStr(r);
  if (tag === 5) {
    const out: unknown[] = [];
    for (let n = r.uint(); n > 0; n--) out.push(rPlain(r));
    return out;
  }
  if (tag === 6) {
    const out: [string, unknown][] = [];
    for (let n = r.uint(); n > 0; n--) out.push([rStr(r), rPlain(r)]);
    return Object.fromEntries(out);
  }
  throw new IslandOpError('format', `an unknown value ${tag}`);
}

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
      w.u8(i.station);
      wControls(w, i.controls);
      break;
    case 'act':
      w.u8(i.station);
      w.u8(i.action);
      wArg(w, i.arg);
      break;
    case 'enter':
      wBytes(w, i.person);
      break;
    case 'exit':
      wStr(w, i.account);
      break;
    case 'station':
      wStr(w, i.account);
      wStr(w, i.vesselId);
      wOptStr(w, i.craftId);
      wOptKey(w, i.key);
      wOptStr(w, i.item);
      w.u8(i.number);
      break;
    case 'engage':
      wKey(w, i.key);
      wStr(w, i.item);
      wOptStr(w, i.goal);
      w.uint(i.groups);
      w.bool(i.confirm);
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
    case 'fixture':
      wStr(w, i.id);
      wOptNum(w, i.revision);
      break;
    case 'fixtureState':
      wStr(w, i.id);
      w.uint(i.stateSeq);
      wPlain(w, i.patch);
      break;
    case 'flow':
      w.uint('start' in i ? 0 : 'stop' in i ? 1 : 2);
      if ('start' in i) wPlain(w, i.start);
      else w.uint('stop' in i ? i.stop : i.drop);
      break;
    case 'person':
      wStr(w, i.account);
      wPlain(w, i.op);
      break;
    case 'joint':
      wKey(w, i.key);
      wStr(w, i.joint);
      w.f64(i.to);
      w.u8(indexIn(MET, i.met ?? '', 'way a joint is met'));
      break;
    case 'latch':
      wKey(w, i.key);
      wStr(w, i.latch);
      wOptKey(w, i.load);
      break;
    case 'upright':
      wKey(w, i.key);
      break;
  }
}

const metIn = (met: (typeof MET)[number]): Pick<Of<'joint'>, 'met'> => (met === '' ? {} : { met });

type Of<K extends IslandInput['kind']> = Extract<IslandInput, { kind: K }>;

function rInput(r: Reader): IslandInput {
  const kind = fromIndex(INPUT_KINDS, r.u8(), 'input kind');
  const base = { tick: r.f64(), accountId: rStr(r), seq: r.f64() };
  switch (kind) {
    case 'controls':
      return { ...base, kind, station: r.u8(), controls: rControls(r) };
    case 'act':
      return { ...base, kind, station: r.u8(), action: r.u8(), arg: rArg(r) };
    case 'enter':
      return { ...base, kind, person: rBytes(r) };
    case 'exit':
      return { ...base, kind, account: rStr(r) };
    case 'station':
      return { ...base, kind, account: rStr(r), vesselId: rStr(r), craftId: rOptStr(r), key: rOptKey(r), item: rOptStr(r), number: r.u8() };
    case 'engage':
      return { ...base, kind, key: rKey(r), item: rStr(r), goal: rOptStr(r), groups: r.uint(), confirm: r.bool() };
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
    case 'fixture':
      return { ...base, kind, id: rStr(r), revision: rOptNum(r) };
    case 'fixtureState':
      return { ...base, kind, id: rStr(r), stateSeq: r.uint(), patch: rPlain(r) as Of<'fixtureState'>['patch'] };
    case 'flow': {
      const what = r.uint();
      return what === 0 ? { ...base, kind, start: rPlain(r) as FlowAsk } : what === 1 ? { ...base, kind, stop: r.uint() } : { ...base, kind, drop: r.uint() };
    }
    case 'person':
      return { ...base, kind, account: rStr(r), op: rPlain(r) as PersonOp };
    case 'joint':
      return { ...base, kind, key: rKey(r), joint: rStr(r), to: r.f64(), ...metIn(fromIndex(MET, r.u8(), 'way a joint is met')) };
    case 'upright':
      return { ...base, kind, key: rKey(r) };
    case 'latch':
      return { ...base, kind, key: rKey(r), latch: rStr(r), load: rOptKey(r) };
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
    b.u8(indexIn(ORIGINS, form === 'replicated' && p.origin === 'met' ? 'undock' : p.origin, 'nascent origin'));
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
  const contacts = form === 'authoritative' ? island.pass.memory() : deckContacts(island);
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
    for (const x of [s.craftId, s.controlPart, s.item]) wOptStr(b, x);
    wOptKey(b, s.part);
    b.u8(s.number);
  }
  // The queue in the canonical order of inputs: the order they arrived in is no state.
  const queue = island.queue.slice().sort(inputOrder);
  b.uint(queue.length);
  for (const i of queue) wInput(b, i);
  // The settlements near it by their numbers alone: their documents come from elsewhere.
  b.uint(island.fixtures.length);
  for (const f of island.fixtures) {
    wStr(b, f.id);
    b.uint(f.revision);
    b.uint(f.seq);
    b.uint(f.drives.length);
    for (const d of f.drives) wDrive(b, d);
  }
  // People, by their accounts. A replica is told what they do and not how they walk: of that nothing is compared.
  b.uint(island.persons.length);
  for (const s of island.persons) {
    if (form !== 'authoritative') {
      wStr(b, s.person.account);
      continue;
    }
    writePerson(b, s.person);
    const seen = seenNow(island, s);
    b.bool(seen !== null);
    if (seen === null) continue;
    b.f64(seen.tick);
    wVec(b, seen.state.o);
    wQuat(b, seen.state.r);
    wVec(b, seen.state.v);
    wVec(b, seen.state.w);
  }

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
 * And of the island's own items, that a blow has reached a nascent pair ('met'), what the pair pass remembers of the contacts, and when a collision was last told: a replica solves
 * those alone in which one feels nothing of the other (`deckContacts`), and tells none.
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
  b.num(rec.revision);
  b.bool(form === 'replicated' ? AUTHORITATIVE_ONLY.thresholdWatch : rec.thresholdWatch);
  b.bool(rec.terrainRegime);
  b.bool(rec.trackHold);
  b.num(rec.coastTime);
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
  b.uint(rec.laid.length);
  for (const { on, f, m } of rec.laid) {
    wStr(b, on);
    wVec(b, f);
    wVec(b, m);
  }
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
  laid: Rec['laid'];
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
  const revision = r.num();
  const thresholdWatch = r.bool();
  const terrainRegime = r.bool();
  const trackHold = r.bool();
  const coastTime = r.num();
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
  const laid: Rec['laid'][number][] = [];
  for (let n = r.uint(); n > 0; n--) laid.push({ on: rStr(r), f: rVec(r), m: rVec(r) });
  return { mode, attended, pilot, bornTick, revision, thresholdWatch, terrainRegime, trackHold, coastTime, forceIntegrate, nearOther, admittedFromHead, reservation, orbit, railsEvent, protected: prot, laid };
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
  rec.laid = m.laid;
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
const STATE_FORM = 5;
/** The leaves of a pose: three of the place, three of the velocity, four of the attitude, three of the rates. */
const POSE_LEAVES = 13;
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
 * (`vesselLeaves`), and the leaves stated, as float64: the thirteen of the pose ALWAYS (a replica that a pose put
 * right meanwhile differs from the twin in the pose alone), in their order and without their places, which the
 * holder finds in its own copy; then every other leaf where the member differs from the twin, each by the gap to the
 * one before.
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
  const others: number[] = [];
  let p = 0;
  for (let i = 0; i < mine.length; i++) {
    if (pose[p] === i) p++;
    else if (!sameLeaf(mine[i]!, theirs[i]!)) others.push(i);
  }
  const b = new Writer();
  // (A whole member's blob begins with the length of its vessel's, never 0: `isStateOutcome`.)
  b.u8(0);
  b.u8(STATE_FORM);
  b.uint(island.tick);
  wMemberItems(b, rec);
  b.u8(indexIn(FORM_SURFACES, rec.vessel.surface, 'surface state'));
  b.u16(shape);
  b.u16(shape >>> 16);
  b.uint(mine.length);
  for (const i of pose) b.f64(mine[i]!);
  b.uint(others.length);
  let last = -1;
  for (const i of others) {
    b.uint(i - last - 1);
    b.f64(mine[i]!);
    last = i;
  }
  // The proof, before it is reported: the twin with these leaves IS the member, in the vessel codec's bytes.
  setStated(twin, pose, others, mine);
  // (And its structure is made again of them, as `applyStateBytes` makes a replica's: what it holds from here.)
  rebuildStructure(twin);
  const defsHash = defsHashOf(island.deps);
  if (!sameBytes(encodeVessel(twin, { defsHash, labels: false }), encodeVessel(rec.vessel, { defsHash, labels: false }))) return null;
  return b.done();
}

/** Give a vessel the numbers a state outcome states, out of `all` by their places: the pose's and the others', both ascending. */
function setStated(vessel: Vessel, pose: readonly number[], others: readonly number[], all: ArrayLike<number>): void {
  const places = [...pose, ...others].sort((x, y) => x - y);
  setVesselLeaves(vessel, places, places.map((i) => all[i]!));
}

/** Apply a state-only outcome to a member (`encodeStateOutcome`). Refused, changing nothing, at another tick ('tick') and on a member of another shape ('format'). */
export function applyStateBytes(island: IslandImpl, rec: Rec, bytes: Uint8Array): void {
  let tick: number;
  let items: Omit<MemberState, 'vessel'>;
  let shape: number;
  let count: number;
  let surface: Vessel['surface'];
  const posed: number[] = [];
  const others: number[] = [];
  const values: number[] = [];
  try {
    const r = new Reader(bytes, 1);
    const form = r.u8();
    if (form !== STATE_FORM) throw new IslandOpError('format', `a state outcome of form ${form}: this build reads form ${STATE_FORM} only`);
    tick = r.uint();
    items = rMemberItems(island, r);
    surface = fromIndex(FORM_SURFACES, r.u8(), 'surface state');
    shape = r.u16() + r.u16() * 0x10000;
    count = r.uint();
    for (let n = 0; n < POSE_LEAVES; n++) posed.push(r.f64());
    let at = -1;
    for (let n = r.uint(); n > 0; n--) {
      at += r.uint() + 1;
      others.push(at);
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
  const pose = poseLeaves(rec.vessel);
  pose.forEach((place, k) => (have[place] = posed[k]!));
  others.forEach((place, k) => (have[place] = values[k]!));
  setStated(rec.vessel, pose, others, have);
  // THE STRUCTURE IS MADE AGAIN OF THE NEW LEAVES, as a decoded vessel's is (its carried state is kept: it has the
  // structure's lengths). The cache is derived from the parts AND from leaves a threshold changes (a crew that
  // was lost counts for no command authority, no seat): a holder that kept the old one stepped another vessel
  // than the sender's from here (found by island-core's seeded entries when the form first carried `crewLost`).
  rebuildStructure(rec.vessel);
  newPose(rec);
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
  newPose(rec);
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
      const seat = new Seat(island, accountId);
      seat.vesselId = rStr(r);
      seat.craftId = rOptStr(r);
      seat.controlPart = rOptStr(r);
      seat.item = rOptStr(r);
      seat.part = rOptKey(r);
      seat.number = r.u8();
      island.seats.set(accountId, seat);
    }
    for (let n = r.uint(); n > 0; n--) island.queue.push(rInput(r));
    const fixtures: Fixture[] = [];
    for (let n = r.uint(); n > 0; n--) {
      const [id, revision, seq] = [rStr(r), r.uint(), r.uint()];
      const drives: JointDrive[] = [];
      for (let k = r.uint(); k > 0; k--) drives.push(rDrive(r));
      const body = deps.settlements?.(id, revision) ?? null;
      fixtures.push({ id, revision, seq, drives, body, made: body === null ? -1 : revision });
    }
    island.fixtures = fixtures;
    const persons: Somebody[] = [];
    for (let n = r.uint(); n > 0; n--) {
      const person = readPerson(r);
      const seen = r.bool() ? { tick: r.f64(), bodyId: island.bodyId, reference: island.reference?.tick ?? null, state: { o: rVec(r), r: rQuat(r), v: rVec(r), w: rVec(r) } } : null;
      persons.push({ person, seen });
    }
    island.persons = persons;
    if (r.left !== 0) throw new IslandOpError('format', `the body has ${r.left} bytes after its people`);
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
