/**
 * The message table of the wire: for every message type of src/core/contracts/net.ts its one-byte code, who
 * may send it, how it is delivered, and its codec.
 *
 * Delivery: 'reliable' messages are never dropped; 'latest' messages carry a tick and are superseded by a
 * newer message with the same supersede key (a gateway drops a queued delta when a newer
 * one is ready; the same messages would survive an unreliable transport).
 *
 * Codes are part of the protocol: never renumber one; a new message takes a free code and bumps
 * WIRE_PROTOCOL_VERSION.
 */
import type {
  CensusDeltaDocument,
  CensusSnapshotDocument,
  CensusUnlisted,
  RelevantDeltaMessage,
  RelevantFullMessage,
  WireMessage,
  WireMessageType,
  WorldlineMessage,
} from '@/core/contracts/net';
import { ByteWriter, WireEncodeError, type ByteReader } from '../bytes';
import { documentEntry, readElements, readEntryList, readFrames, readSegments, randomElements, randomEntry, randomSegment, writeElements, writeEntryList, writeSegments, writeWithFrames } from './census';
import {
  exhaustive,
  assemblyView,
  clockState,
  conjunction,
  feedEvent,
  handle,
  launchDelay,
  boardAccess,
  lendPolicyPatch,
  movedShip,
  padClass,
  padState,
  prompt,
  removedShip,
  rosterEntry,
  sasMode,
  seatResult,
  shipRecord,
  spawnRequest,
  subscriptions,
  targetRef,
  timeOffer,
  universeRules,
  vec3,
  wireBlob,
} from './common';
import { simEvent } from '../events';
import { DocumentStrings } from '../handles';
import { inputAckCodec, inputCodec, islandDeltaCodec, islandKeyCodec, islandSlowCodec, nearCodec, type HotCodec } from './island';
import { array, blob, bool, enumOf, f64, id, name as clientName, nullable, opt, ranged, str, struct, text, tick, uint, union, varUint, type Codec, type Fields, type Gen } from '../schema';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { CENSUS_CELL_DEG, MAX_ISLAND_INPUT_BYTES, MAX_OUTCOME_MEMBER_BYTES, WIRE_CONSTANTS, WIRE_RANGES, type InputDropReason, type IslandDeltaMessage, type WireThresholdOutcome } from '@/core/contracts/net';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';

/** Who sends a message. */
export type Sender = 'client' | 'server' | 'both' | 'role' | 'document';
export type Delivery = 'reliable' | 'latest';

type MsgOf<K extends WireMessageType> = Extract<WireMessage, { type: K }>;

export interface MessageSpec<K extends WireMessageType = WireMessageType> {
  type: K;
  code: number;
  sender: Sender;
  delivery: Delivery;
  codec: Codec<MsgOf<K>>;
  /** The decode-into-frame path of a high-rate message. */
  hot?: HotCodec<MsgOf<K>>;
}

/** A codec of a message from the codec of its fields. */
function fieldsOf<K extends WireMessageType>(type: K, fields: Fields<Omit<MsgOf<K>, 'type'>>): Codec<MsgOf<K>> {
  const inner = struct<Omit<MsgOf<K>, 'type'>>(fields);
  return {
    min: inner.min,
    write: (w, v) => inner.write(w, v),
    read: (r) => ({ type, ...inner.read(r) }) as MsgOf<K>,
    random: (g) => ({ type, ...inner.random(g) }) as MsgOf<K>,
  };
}

/** A codec of a message written by hand (the `type` tag is added on read and on random). */
function handWritten<K extends WireMessageType>(type: K, c: Codec<Omit<MsgOf<K>, 'type'>>): Codec<MsgOf<K>> {
  return {
    min: c.min,
    write: (w, v) => c.write(w, v),
    read: (r) => ({ type, ...c.read(r) }) as MsgOf<K>,
    random: (g) => ({ type, ...c.random(g) }) as MsgOf<K>,
  };
}

const scratch = new ByteWriter(4096);
const MAX_PLAN_BYTES = 64 * 1024;
const MAX_NONCE_BYTES = 256;
const MAX_SIGNATURE_BYTES = 512;
const MAX_ROUTE_BYTES = 8 * 1024 * 1024;

// --------------------------------------------------------------------------------- relevant set, census

const relevantFull: Codec<Omit<RelevantFullMessage, 'type'>> = {
  min: 11,
  write(w, v) {
    if (!Number.isSafeInteger(v.seq) || v.seq < 0 || !Number.isSafeInteger(v.tick)) throw new WireEncodeError('relevantFull: seq or tick');
    w.varUint(v.seq);
    w.f64(v.tick);
    writeWithFrames(w, scratch, false, (sw, frames) => writeEntryList(sw, v.entries, { baseTick: v.tick, frames, names: true }));
  },
  read(r) {
    const seq = r.varUint();
    const t = r.tick();
    const frames = readFrames(r, false);
    return { seq, tick: t, entries: readEntryList(r, { baseTick: t, frames, names: true }) };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return { seq: g.safeInt(1e9), tick: t, entries: Array.from({ length: g.int(0, 3) }, () => randomEntry(g, t)) };
  },
};

const relevantDelta: Codec<Omit<RelevantDeltaMessage, 'type'>> = {
  min: 15,
  write(w, v) {
    if (!Number.isSafeInteger(v.seq) || v.seq < 0 || !Number.isSafeInteger(v.baseSeq) || v.baseSeq < 0 || !Number.isSafeInteger(v.tick)) throw new WireEncodeError('relevantDelta: seq, baseSeq or tick');
    w.varUint(v.seq);
    w.varUint(v.baseSeq);
    w.f64(v.tick);
    writeWithFrames(w, scratch, false, (sw, frames) => {
      writeEntryList(sw, v.changed, { baseTick: v.tick, frames, names: true });
      array(handle, 1_000_000).write(sw, v.removed);
      writeElements(sw, v.elements, frames);
    });
  },
  read(r) {
    const seq = r.varUint();
    const baseSeq = r.varUint();
    const t = r.tick();
    const frames = readFrames(r, false);
    const changed = readEntryList(r, { baseTick: t, frames, names: true });
    const removed = array(handle, 1_000_000).read(r);
    return { seq, baseSeq, tick: t, changed, removed, elements: readElements(r, frames) };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return {
      seq: g.safeInt(1e9),
      baseSeq: g.safeInt(1e9),
      tick: t,
      changed: Array.from({ length: g.int(0, 2) }, () => randomEntry(g, t)),
      removed: Array.from({ length: g.int(0, 2) }, () => g.id(8)),
      elements: Array.from({ length: g.int(0, 2) }, () => randomElements(g)),
    };
  },
};

const worldline: Codec<Omit<WorldlineMessage, 'type'>> = {
  min: 20,
  write(w, v) {
    id.write(w, v.vesselId);
    tick.write(w, v.fromTick);
    tick.write(w, v.toTick);
    writeWithFrames(w, scratch, true, (sw, frames) => writeSegments(sw, v.segments, frames));
  },
  read(r) {
    const vesselId = id.read(r);
    const fromTick = r.tick();
    const toTick = r.tick();
    const frames = readFrames(r, true);
    return { vesselId, fromTick, toTick, segments: readSegments(r, frames) };
  },
  random: (g) => ({ vesselId: g.id(10), fromTick: g.safeInt(2 ** 50), toTick: g.safeInt(2 ** 50), segments: Array.from({ length: g.int(0, 3) }, () => randomSegment(g)) }),
};

/** Most ids one `names` or `nameInfo` message carries (the rules' `namesPerRequest` is at most this). */
export const MAX_NAMES_PER_MESSAGE = 256;

/** The strings of a census document's table: ids and craft names (UTF-8 of at most `WIRE_RANGES.maxIdBytes`). */
const tableString = str(WIRE_RANGES.maxIdBytes);

/** A census document: header, its own string table, then the frames and entries. */
function writeDocBody(w: ByteWriter, body: (sw: ByteWriter, strings: DocumentStrings) => void): void {
  const strings = new DocumentStrings();
  const inner = new ByteWriter(1024);
  inner.table = strings;
  body(inner, strings);
  if (strings.list.length > 4_000_000) throw new WireEncodeError('census document: too many strings');
  w.varUint(strings.list.length);
  for (const s of strings.list) tableString.write(w, s);
  w.raw(inner.bytes());
}

function readDocStrings(r: ByteReader): DocumentStrings {
  const strings = new DocumentStrings();
  const n = r.count(1, 4_000_000);
  const list: string[] = [];
  for (let i = 0; i < n && !r.failed; i++) list.push(tableString.read(r));
  strings.load(list);
  return strings;
}

const unlisted = nullable(struct<CensusUnlisted>({ coasting: uint, atRest: array(struct<CensusUnlisted['atRest'][number]>({ cell: uint, count: uint }), (180 / CENSUS_CELL_DEG) * (360 / CENSUS_CELL_DEG)) }));

const censusSnapshot: Codec<Omit<CensusSnapshotDocument, 'type'>> = {
  min: 30,
  write(w, v) {
    id.write(w, v.soi);
    uint.write(w, v.seq);
    f64.write(w, v.wallMs);
    tick.write(w, v.tick);
    f64.write(w, v.pollAfterS);
    writeDocBody(w, (sw) =>
      writeWithFrames(sw, scratch, false, (s2, frames) => {
        writeEntryList(s2, v.entries, { baseTick: v.tick, frames, names: false });
        unlisted.write(s2, v.unlisted);
      }),
    );
  },
  read(r) {
    const soi = id.read(r);
    const seq = r.varUint();
    const wallMs = r.finiteF64();
    const t = r.tick();
    const pollAfterS = r.finiteF64();
    const outer = r.table;
    r.table = readDocStrings(r);
    const frames = readFrames(r, false);
    const entries = readEntryList(r, { baseTick: t, frames, names: false });
    const rest = unlisted.read(r);
    r.table = outer;
    return { soi, seq, wallMs, tick: t, pollAfterS, entries, unlisted: rest };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return { soi: g.id(6), seq: g.safeInt(1e9), wallMs: g.f64(), tick: t, pollAfterS: g.f64(), entries: Array.from({ length: g.int(0, 3) }, () => documentEntry(randomEntry(g, t))), unlisted: unlisted.random(g) };
  },
};

const censusDelta: Codec<Omit<CensusDeltaDocument, 'type'>> = {
  min: 32,
  write(w, v) {
    id.write(w, v.soi);
    uint.write(w, v.seq);
    uint.write(w, v.baseSeq);
    f64.write(w, v.wallMs);
    tick.write(w, v.tick);
    f64.write(w, v.pollAfterS);
    writeDocBody(w, (sw) =>
      writeWithFrames(sw, scratch, false, (s2, frames) => {
        writeEntryList(s2, v.changed, { baseTick: v.tick, frames, names: false });
        array(handle, 1_000_000).write(s2, v.removed);
        unlisted.write(s2, v.unlisted);
      }),
    );
  },
  read(r) {
    const soi = id.read(r);
    const seq = r.varUint();
    const baseSeq = r.varUint();
    const wallMs = r.finiteF64();
    const t = r.tick();
    const pollAfterS = r.finiteF64();
    const outer = r.table;
    r.table = readDocStrings(r);
    const frames = readFrames(r, false);
    const changed = readEntryList(r, { baseTick: t, frames, names: false });
    const removed = array(handle, 1_000_000).read(r);
    const rest = unlisted.read(r);
    r.table = outer;
    return { soi, seq, baseSeq, wallMs, tick: t, pollAfterS, changed, removed, unlisted: rest };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return {
      soi: g.id(6),
      seq: g.safeInt(1e9),
      baseSeq: g.safeInt(1e9),
      wallMs: g.f64(),
      tick: t,
      pollAfterS: g.f64(),
      changed: Array.from({ length: g.int(0, 2) }, () => documentEntry(randomEntry(g, t))),
      removed: Array.from({ length: g.int(0, 2) }, () => g.id(8)),
      unlisted: unlisted.random(g),
    };
  },
};

// ------------------------------------------------------------------------------------------ the table

const resumeCodec = nullable(struct<{ session: string; relevantSeq: number | null }>({ session: text, relevantSeq: nullable(uint) }));

const wireCommand = union<import('@/core/contracts/net').WireCommand, 'kind'>('kind', {
  stage: {},
  abort: {},
  sas: { on: bool },
  sasMode: { mode: sasMode },
  rcs: { on: bool },
  legs: {},
  lights: {},
  fineControl: { on: bool },
  armPort: { portId: id, armed: bool },
  undock: { portId: id },
  controlPoint: { partKey: nullable(id) },
  lendPolicy: { craftId: id, policy: lendPolicyPatch },
  advanceLimit: { craftId: id, seconds: ranged(0, WIRE_RANGES.advanceLimitMaxSeconds) },
  transfer: { from: id, to: id, resource: id, rate: ranged(0, WIRE_RANGES.transferRateMax) },
  crossfeed: { portId: id, on: bool },
  rename: { craftId: id, name: clientName },
  abandon: { craftId: id, scrap: bool },
  prepare: { vehicleId: id, site: id, pad: nullable(id), name: clientName, access: boardAccess },
  velocityReference: { reference: enumOf(['surface', 'orbit'] as const) },
  cycleVessel: { direction: enumOf([1, -1] as const) },
});

const timeRequest = union<import('@/core/contracts/net').TimeRequest, 'kind'>('kind', {
  setRate: { warpIndex: varUint(WARP_LEVELS.length - 1) },
  warpTo: { tick },
  jumpToTick: { tick },
  jumpToClock: { clockId: id },
  hold: { on: bool },
  link: { accountId: id },
  unlink: { accountId: id },
  follow: { accountId: nullable(id) },
  meet: { accountId: id, atTick: tick },
  reply: { proposalId: id, accept: bool },
  askAdvance: { vesselId: id },
  invite: { accountId: id },
  home: {},
});

const THRESHOLD_OUTCOMES = exhaustive<WireThresholdOutcome>()(['partDestroyed', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash', 'splashed', 'asleep', 'awake'] as const);

// ------------------------------------------------------------------------- the pose correction, canonical
//
// A pose correction is applied by the sender's own island (as an object) and by every receiver (from the
// bytes, perhaps through a relay that decoded and encoded it again). All of them must hold the same bits, so
// a pose has ONE form on the wire and in memory, its canonical form, and nothing else is ever encoded:
//   attitude: the index L of the largest component (the first among equals), the other three as whole steps of
//     2^-34 with the sign that makes the largest positive, and the largest itself DERIVED as sqrt(1 - sum of
//     the squares of the three), which must again be the largest (the first among equals) of the four;
//   rates: whole steps k of 1 urad/s, |k| <= 2^40, held as k / 1e6.
// `canonicalPoseOp` gives the canonical form of any pose; the encoder REFUSES a pose that is not bit for bit
// its canonical form (a canonicalising encoder would put on the wire something else than the object the
// sender's island was given, and nothing would notice); the decoder refuses bytes that are not the canonical
// encoding. Every operation between steps and floats is IEEE-exact (a power-of-two scale, one division, one
// square root), so Node and Chrome agree to the bit.

/** The attitude grid of a pose correction: the delta's smallest-three grid. */
const POSE_Q_SCALE = 2 ** 34;
/** How far from unit length an attitude may be for `canonicalPoseOp` to take it (it is normalised first). */
const POSE_Q_UNIT_TOLERANCE = 1e-6;
/** The rate grid of a pose correction: the delta's 1 urad/s. */
const POSE_W_SCALE = 1e6;
/** Largest rate of a pose correction, steps of 1 urad/s (1.1e6 rad/s): up to here k / 1e6 * 1e6 rounds back to k, so a canonical rate is a fixed point of the codec. */
const POSE_W_MAX_STEPS = 2 ** 40;

type PoseBody = Extract<import('@/core/contracts/net').IslandOpBody, { op: 'pose' }>;

/**
 * THE LONGEST RUN ONE `stepped` RECORD CARRIES, ticks (protocol 9; about 9 minutes at 120 Hz). A run is sent no later
 * than the stream's next send, so a record is a pass or a few of them; a sender that ever holds a longer run cuts it
 * into adjacent records, which a receiver joins (src/sim/island/schedule.ts `joinRuns`). The bound costs no byte: the
 * count is a varint (three bytes at most here).
 */
export const MAX_STEPPED_RUN_TICKS = 2 ** 16;

/**
 * THE HEAD OF AN ISLAND INPUT'S BYTES (protocol 10, the `input` operation): the island codec version (u16), the input's kind
 * (u8) and ITS TICK (a float64, little-endian, bytes 3 to 10) - the island's own layout (src/sim/island/codec.ts
 * `encodeIslandInput`), which is all the wire reads of the bytes: the stamp rule.
 */
export const ISLAND_INPUT_HEAD_BYTES = 11;

/** The tick an island input's bytes state (their head), or null when they are shorter than the head or it is no whole tick. */
export function islandInputTick(input: Uint8Array): number | null {
  if (input.length < ISLAND_INPUT_HEAD_BYTES) return null;
  const tick = new DataView(input.buffer, input.byteOffset + 3, 8).getFloat64(0, true);
  return Number.isSafeInteger(tick) ? tick : null;
}

const sameBits = (a: number, b: number): boolean => Object.is(a, b);

/** The first index of the component largest by magnitude. */
function largestOf(c: readonly number[]): number {
  let L = 0;
  for (let i = 1; i < 4; i++) if (Math.abs(c[i]!) > Math.abs(c[L]!)) L = i;
  return L;
}

/** The component the wire does not carry, from the three it does (grid steps, in index order); NaN when the three are longer than a unit quaternion. */
function derivedOf(k: readonly number[]): number {
  let s2 = 0;
  for (let j = 0; j < 3; j++) {
    const c = k[j]! / POSE_Q_SCALE;
    s2 += c * c;
  }
  return Math.sqrt(1 - s2);
}

/** Whether the grid component `j` of an attitude with largest index `L` is as large as the derived one `d` or larger (it would be named the largest by a reader). */
function passesDerived(L: number, j: number, steps: number, d: number): boolean {
  const a = Math.abs(steps) / POSE_Q_SCALE;
  // The component's index among the four: before L a tie already names it, after L only a larger value does.
  return (j < L ? j : j + 1) < L ? a >= d : a > d;
}

/** A unit quaternion on the pose grid: the largest component's index and the other three in steps, canonical. Null when `q` is not a unit quaternion within the tolerance (or not finite). */
function quatOnGrid(q: Quat): { L: number; k: number[] } | null {
  const c = [q.x, q.y, q.z, q.w];
  const n = Math.sqrt(c[0]! * c[0]! + c[1]! * c[1]! + c[2]! * c[2]! + c[3]! * c[3]!);
  if (!(Math.abs(n - 1) <= POSE_Q_UNIT_TOLERANCE)) return null;
  const L = largestOf(c);
  const s = c[L]! < 0 ? -1 : 1;
  const k: number[] = [];
  for (let i = 0; i < 4; i++) if (i !== L) k.push(Math.round(((s * c[i]!) / n) * POSE_Q_SCALE) || 0);
  // Within a step of a tie, rounding can carry a neighbour past the derived component: such a neighbour goes one
  // step toward zero (which raises the derived one) until the derived component is the largest again.
  for (;;) {
    const d = derivedOf(k);
    let moved = false;
    for (let j = 0; j < 3; j++) {
      if (k[j] !== 0 && passesDerived(L, j, k[j]!, d)) {
        k[j] = k[j]! - Math.sign(k[j]!);
        moved = true;
      }
    }
    if (!moved) return { L, k };
  }
}

/** The quaternion of a grid form; null when the form is not canonical (the three are too long, or the derived component is not the largest). */
function quatFromGrid(L: number, k: readonly number[]): Quat | null {
  const d = derivedOf(k);
  if (!(d >= 0)) return null;
  for (let j = 0; j < 3; j++) if (passesDerived(L, j, k[j]!, d)) return null;
  const c = [0, 0, 0, 0];
  let j = 0;
  for (let i = 0; i < 4; i++) c[i] = i === L ? d : k[j++]! / POSE_Q_SCALE;
  return { x: c[0]!, y: c[1]!, z: c[2]!, w: c[3]! };
}

/** The steps of a rate on the pose grid; null when it is not finite or beyond the range. */
function rateSteps(x: number): number | null {
  const k = Math.round(x * POSE_W_SCALE) || 0;
  return Number.isFinite(k) && Math.abs(k) <= POSE_W_MAX_STEPS ? k : null;
}

/** The canonical attitude of `q` with its grid form; null when `q` is not a unit quaternion within the tolerance. */
function canonicalGrid(q: Quat): { L: number; k: number[]; q: Quat } | null {
  const g = quatOnGrid(q);
  const c = g ? quatFromGrid(g.L, g.k) : null;
  return g && c ? { L: g.L, k: g.k, q: c } : null;
}

function canonicalQuat(q: Quat): Quat {
  const g = canonicalGrid(q);
  if (!g) throw new WireEncodeError('pose.q: not a unit quaternion');
  return g.q;
}

const sameQuat = (a: Quat, b: Quat): boolean => sameBits(a.x, b.x) && sameBits(a.y, b.y) && sameBits(a.z, b.z) && sameBits(a.w, b.w);

function canonicalRate(v: Vec3): Vec3 {
  const steps = [v.x, v.y, v.z].map(rateSteps);
  if (steps.some((k) => k === null)) throw new WireEncodeError(`pose.w: (${v.x}, ${v.y}, ${v.z}) rad/s is not finite or out of range`);
  return { x: steps[0]! / POSE_W_SCALE, y: steps[1]! / POSE_W_SCALE, z: steps[2]! / POSE_W_SCALE };
}

const NOT_CANONICAL = 'is not canonical: the sender applies canonicalPoseOp(op) to its own island and sends that';

const poseQuat: Codec<Quat> = {
  min: 4,
  write(w, q) {
    const g = canonicalGrid(q);
    if (!g) throw new WireEncodeError('pose.q: not a unit quaternion');
    if (!sameQuat(g.q, q)) throw new WireEncodeError(`pose.q ${NOT_CANONICAL}`);
    w.u8(g.L);
    for (const v of g.k) w.varInt(v);
  },
  read(r) {
    const L = r.u8();
    if (L > 3) r.fail('badEnum');
    const k = [r.varInt(), r.varInt(), r.varInt()];
    const q = r.failed ? null : quatFromGrid(L, k);
    if (!q) {
      r.fail('badValue');
      return { x: 0, y: 0, z: 0, w: 1 };
    }
    return q;
  },
  random(g) {
    // One in eight within a few steps of a tie of two or more components (where rounding alone is not canonical).
    if (g.chance(0.125)) {
      const tie = g.pick([
        [1, 1, 0, 0],
        [1, 0, 1, 0],
        [0, 1, 0, 1],
        [1, 1, 1, 0],
        [0, 1, 1, 1],
        [1, 1, 1, 1],
      ] as const);
      const m = Math.sqrt(tie.reduce((s: number, x) => s + x, 0));
      const c = tie.map((x) => (x / m) * (g.chance(0.5) ? -1 : 1) + g.int(-3, 3) * 2 ** -35);
      const n = Math.sqrt(c[0]! * c[0]! + c[1]! * c[1]! + c[2]! * c[2]! + c[3]! * c[3]!);
      return canonicalQuat({ x: c[0]! / n, y: c[1]! / n, z: c[2]! / n, w: c[3]! / n });
    }
    const q = { x: g.next() - 0.5, y: g.next() - 0.5, z: g.next() - 0.5, w: g.next() - 0.5 };
    const n = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w) || 1;
    return canonicalQuat({ x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n });
  },
};

const poseRate: Codec<Vec3> = {
  min: 3,
  write(w, v) {
    for (const x of [v.x, v.y, v.z]) {
      const k = rateSteps(x);
      if (k === null) throw new WireEncodeError(`pose.w: ${x} rad/s is not finite or out of range`);
      if (!sameBits(k / POSE_W_SCALE, x)) throw new WireEncodeError(`pose.w ${NOT_CANONICAL}`);
      w.varInt(k);
    }
  },
  read(r) {
    const k = [r.varInt(), r.varInt(), r.varInt()];
    if (!r.failed && k.some((x) => Math.abs(x) > POSE_W_MAX_STEPS)) r.fail('badValue');
    return { x: k[0]! / POSE_W_SCALE, y: k[1]! / POSE_W_SCALE, z: k[2]! / POSE_W_SCALE };
  },
  random: (g) => canonicalRate({ x: (g.next() - 0.5) * 2, y: (g.next() - 0.5) * 2, z: (g.next() - 0.5) * 2 }),
};

/**
 * THE pose correction of `op`: attitude and rates on the delta's grids in their canonical form, `r` and `v`
 * exact. It is the only form the encoder takes and the form every receiver holds, to the bit: the sender
 * calls this, applies the RESULT to its own island and sends the island's report of it. Idempotent. Throws
 * `WireEncodeError` for an attitude that is not a unit quaternion within 1e-6, a rate beyond 2^40 urad/s, or
 * a value that is not finite.
 */
export function canonicalPoseOp(op: PoseBody): PoseBody {
  return { op: 'pose', slot: op.slot, r: { ...op.r }, v: { ...op.v }, q: canonicalQuat(op.q), w: canonicalRate(op.w) };
}

/** True when `op` is its own canonical form to the bit (what the encoder takes); false for any other pose, one that cannot be carried included. */
export function isCanonicalPoseOp(op: PoseBody): boolean {
  const g = canonicalGrid(op.q);
  if (!g || !sameQuat(g.q, op.q)) return false;
  return [op.w.x, op.w.y, op.w.z].every((x) => {
    const k = rateSteps(x);
    return k !== null && sameBits(k / POSE_W_SCALE, x);
  });
}

const islandOpBody = union<import('@/core/contracts/net').IslandOpBody, 'op'>('op', {
  split: { slot: uint, cutJoints: array(uint, 4096), newVesselIds: array(id, 4096) },
  merge: { base: uint, other: uint, basePort: uint, otherPort: uint, rollStep: f64 },
  destroy: { slot: uint, parts: array(uint, 4096), cause: enumOf(['impact', 'overheat', 'overstress', 'explosion', 'collision'] as const) },
  capture: { a: uint, aPort: uint, b: uint, bPort: uint, state: blob(64 * 1024) },
  release: { a: uint, aPort: uint, b: uint, bPort: uint },
  add: { vesselId: id, vessel: wireBlob },
  remove: { slot: uint, reason: enumOf(['left', 'destroyed', 'removed'] as const) },
  rebase: { anchor: uint, bodyId: id, r: vec3, v: vec3, tick },
  replace: { slot: uint, vessel: wireBlob },
  outcome: { slot: uint, outcomes: array(enumOf(THRESHOLD_OUTCOMES), THRESHOLD_OUTCOMES.length), member: blob(MAX_OUTCOME_MEMBER_BYTES) },
  pose: { slot: uint, r: vec3, v: vec3, q: poseQuat, w: poseRate },
  // Protocol 9 (appended: every older variant keeps its index and its bytes).
  stepped: { first: tick, count: varUint(MAX_STEPPED_RUN_TICKS) },
  // Protocol 10 (appended likewise): one island input in the island's own input encoding. Protocol 11: `ahead`, appended to
  // the variant's fields (every other variant keeps its bytes): how far ahead of the island it was taken, ticks.
  input: { input: blob(MAX_ISLAND_INPUT_BYTES), ahead: uint },
});

const checksum = struct<import('@/core/contracts/net').IslandOpChecksum>({ partCount: uint, craftHash: uint, massKg: f64 });

type IslandOpFields = Omit<import('@/core/contracts/net').IslandOpMessage, 'type'>;

const islandOpFields = struct<IslandOpFields>({ island: uint, epoch: uint, tick, seq: uint, vesselId: id, body: islandOpBody, checksum: nullable(checksum) });

/**
 * What of an operation contradicts itself, or null. The message names its vessel (`vesselId`, never empty)
 * and its stamp (`tick`); a body that states either again must state the same: the vessel an `add` adds, the
 * epoch of a `rebase`. (The `newVesselIds` of a split are no such statement: the piece of an assembly that
 * keeps the assembly's id is a new vessel when the root's piece is a single craft, so the split's own
 * `vesselId` can be among them. Blobs are opaque here: the island checks the id inside one.)
 * A `stepped` record (protocol 9) is the island's, not a member's: its `vesselId` is '' (the one kind with an empty
 * id), it is stamped at `first + count`, its count is at least 1 (the bound is the count's codec), and it carries no
 * checksum.
 * An `input` (protocol 10) is stamped at the tick its bytes state (`islandInputTick`: the only thing the wire reads of them),
 * names the input's vessel or none ('' allowed for this kind too: an `add`, a `rate` name none), and carries no checksum.
 *
 * ITS ROUTE IS STATED (protocol 11; request lead-25, the lead's answer of 2026-12-08: what a replica needs to place a carried
 * input is STATED, not inferred). An island takes an input one of two ways and applies the two differently: IN THE CALL,
 * stamped at or before the tick it stands at (applied there, before the operations its call made; the stream stamps it AT
 * THAT TICK, restamped when it came late), or QUEUED, stamped after it (applied at the head of the advance from its stamp,
 * after the operations of the step that ended there, in the canonical order of the inputs due there), carried WHEN IT IS
 * QUEUED (universe-directory-43 D). `ahead` says which and where: the stamp less the island's tick when it took the input -
 * 0 in the call, k > 0 queued with the island standing at `tick - k` (src/universe/messages.ts `inputTaken`). An `ahead`
 * that names a tick before 0 (greater than a stamp of 0 or more; any but 0 under a stamp below 0) contradicts the stamp:
 * the encoder throws, the decoder fails. A sender cannot leave it unset (the encoder refuses a value that is not a whole
 * number of 0 or more). One varint: 1 byte under 128 ticks (1.07 s at 120 ticks a second), 2 under 16,384, 3 beyond.
 * (Protocol 10 had no field and a rule of the frames around the operation in its place - a receiver classified a carried
 * input by the first whole frame of the island after it: inexact where the pass that took a queued input advanced the
 * island past its stamp before the take was framed, which the client's rig met on HEAD dd5a2dbe. The frame after a take
 * stays a courtesy of the shard, no longer a rule a receiver rests on.)
 */
function islandOpFault(m: IslandOpFields): string | null {
  if (m.body.op === 'input') {
    const stated = islandInputTick(m.body.input);
    if (stated === null) return `an input of ${m.body.input.length} bytes states no tick (its head is ${ISLAND_INPUT_HEAD_BYTES} bytes: version, kind, tick)`;
    if (stated !== m.tick) return `an input of tick ${stated} is stamped ${m.tick}: its stamp is its tick`;
    if (m.checksum !== null) return 'an input carries a checksum: it is no operation of the island';
    const ahead = m.body.ahead as unknown;
    if (typeof ahead !== 'number' || !Number.isSafeInteger(ahead) || ahead < 0) return `an input states no route (ahead ${String(ahead)}): a whole number of ticks, 0 or more`;
    if (ahead > 0 && ahead > m.tick) return `an input stamped ${m.tick} taken ${ahead} ticks ahead: its island stood before tick 0`;
    return null;
  }
  if (m.body.op === 'stepped') {
    if (m.vesselId.length !== 0) return `a stepped record names the vessel "${m.vesselId}": it is the island's, its vesselId is ''`;
    if (m.body.count < 1) return `a stepped record of ${m.body.count} ticks: a run is at least one`;
    if (m.body.first + m.body.count !== m.tick) return `a stepped record of ${m.body.count} ticks from ${m.body.first} is stamped ${m.tick}: its stamp is ${m.body.first + m.body.count}`;
    if (m.checksum !== null) return 'a stepped record carries a checksum: it names no vessel';
    return null;
  }
  if (m.vesselId.length === 0) return 'vesselId is empty';
  if (m.body.op === 'add' && m.body.vesselId !== m.vesselId) return `the body adds "${m.body.vesselId}", vesselId names "${m.vesselId}"`;
  if (m.body.op === 'rebase' && m.body.tick !== m.tick) return `the orbit of the rebase is of tick ${m.body.tick}, the stamp is ${m.tick}`;
  return null;
}

/** An island operation: its fields, and the refusal of one that contradicts itself (the encoder throws, the decoder fails with 'badValue'). */
const islandOp: Codec<IslandOpFields> = {
  min: islandOpFields.min,
  write(w, v) {
    islandOpFields.write(w, v);
    const fault = islandOpFault(v);
    if (fault !== null) throw new WireEncodeError(fault);
  },
  read(r) {
    const m = islandOpFields.read(r);
    if (!r.failed && islandOpFault(m) !== null) r.fail('badValue');
    return m;
  },
  random(g) {
    const m = islandOpFields.random(g);
    if (m.vesselId.length === 0) m.vesselId = `v${g.int(0, 9999)}`;
    if (m.body.op === 'add') m.body.vesselId = m.vesselId;
    if (m.body.op === 'rebase') m.body.tick = m.tick;
    if (m.body.op === 'stepped') {
      m.vesselId = '';
      m.checksum = null;
      m.body.count = Math.max(1, m.body.count);
      m.body.first = Math.min(m.body.first, Number.MAX_SAFE_INTEGER - m.body.count);
      m.tick = m.body.first + m.body.count;
    }
    if (m.body.op === 'input') {
      // (Opaque bytes with a head that states the stamp; an id or none.)
      const bytes = new Uint8Array(ISLAND_INPUT_HEAD_BYTES + g.int(0, 48));
      for (let i = 0; i < bytes.length; i++) bytes[i] = g.int(0, 255);
      new DataView(bytes.buffer).setFloat64(3, m.tick, true);
      m.body.input = bytes;
      m.checksum = null;
      if (g.chance(0.3)) m.vesselId = '';
      // (In the call, or queued up to 20,000 ticks ahead - every width of the varint - where the stamp leaves room.)
      m.body.ahead = m.tick > 0 && g.chance(0.5) ? g.int(0, Math.min(m.tick, 20_000)) : 0;
    }
    return m;
  },
};

/** The reasons of `inputDropped`, in wire order (append only). */
const INPUT_DROP_REASONS = exhaustive<InputDropReason>()(['future', 'past', 'rate', 'noClock', 'refused'] as const);
/** Most ranges one `inputDropped` carries (a frame holds at most `limits.inputSamplesPerFrame` samples; the sender cuts a longer list). */
export const MAX_DROP_RANGES = 256;

const SPECS: MessageSpec[] = [];
function add<K extends WireMessageType>(type: K, code: number, sender: Sender, delivery: Delivery, codec: Codec<MsgOf<K>>, hot?: HotCodec<MsgOf<K>>): void {
  SPECS.push({ type, code, sender, delivery, codec, ...(hot ? { hot } : {}) } as unknown as MessageSpec);
}


// Client -> server.
// FROZEN (version skew, review finding 15): the Hello (code 1) and `refused` (code 34) layouts and the order of
// `refused.reason` never change, so a peer of any version can say and read why it was refused. A new reason is
// appended at the end; tests/unit/net/review.test.ts holds their bytes.
add('hello', 1, 'client', 'reliable', fieldsOf('hello', { protocol: uint, build: id, defsHash: id, cpuScore: nullable(f64), resume: resumeCodec }));
add('auth', 2, 'client', 'reliable', fieldsOf('auth', { accountId: id, signature: blob(MAX_SIGNATURE_BYTES) }));
add('spawn', 3, 'client', 'reliable', fieldsOf('spawn', { reqId: uint, request: spawnRequest }));
add('attach', 4, 'client', 'reliable', fieldsOf('attach', { reqId: uint, vesselId: id, clockId: nullable(id) }));
add('detach', 5, 'client', 'reliable', fieldsOf('detach', { reqId: uint }));
add('spawnCancel', 6, 'client', 'reliable', fieldsOf('spawnCancel', { reqId: uint }));
// Reliable: each input message carries samples the next may not repeat (a resume sends its catch-up in several).
add('input', 7, 'client', 'reliable', inputCodec, inputCodec);
add('command', 8, 'client', 'reliable', fieldsOf('command', { cmdId: uint, tick, command: wireCommand }));
add('time', 9, 'client', 'reliable', fieldsOf('time', { cmdId: uint, tick, request: timeRequest }));
add('target', 10, 'client', 'reliable', fieldsOf('target', { ref: nullable(targetRef) }));
add('subscribe', 11, 'client', 'reliable', fieldsOf('subscribe', { change: subscriptions }));
add('plan', 12, 'client', 'reliable', fieldsOf('plan', { craftId: id, data: blob(MAX_PLAN_BYTES) }));
add('quick', 13, 'client', 'reliable', fieldsOf('quick', { phrase: id, toAccountId: nullable(id) }));
add('timeSync', 14, 'client', 'reliable', fieldsOf('timeSync', { seq: uint, clientMs: f64 }));
// Either side.
add('ping', 15, 'both', 'reliable', fieldsOf('ping', { seq: uint }));
add('pong', 16, 'both', 'reliable', fieldsOf('pong', { seq: uint }));
add('bye', 17, 'both', 'reliable', fieldsOf('bye', { reason: enumOf(['leave', 'drain', 'maintenance', 'lost'] as const), text }));
// Server -> client.
add('challenge', 32, 'server', 'reliable', fieldsOf('challenge', { nonce: blob(MAX_NONCE_BYTES), serverId: id }));
add(
  'welcome',
  33,
  'server',
  'reliable',
  fieldsOf('welcome', {
    session: text,
    accountId: id,
    callsign: id,
    rulesId: id,
    rulesVersion: uint,
    liveClock: clockState,
    serverMs: f64,
    upMs: f64,
    resumed: nullable(
      struct<import('@/core/contracts/net').ResumedSeat>({
        vesselId: nullable(id),
        queued: nullable(struct<Omit<import('@/core/contracts/net').SpawnQueuedMessage, 'type'>>({ reqId: uint, position: uint, etaSeconds: f64, serverMs: f64, padClass, reason: opt(nullable(launchDelay)) })),
        clockId: nullable(id),
        relevantSeq: nullable(uint),
        lastInputSeq: uint,
      }),
    ),
  }),
);
add(
  'refused',
  34,
  'server',
  'reliable',
  fieldsOf('refused', {
    reason: enumOf(['protocol', 'build', 'defsHash', 'auth', 'resume', 'standby', 'maintenance', 'full', 'malformed', 'outOfOrder', 'rateLimited', 'timeout'] as const),
    text,
    retryAfterMs: nullable(f64),
    queue: nullable(struct<{ position: number; etaSeconds: number }>({ position: uint, etaSeconds: f64 })),
  }),
);
add('takenOver', 35, 'server', 'reliable', fieldsOf('takenOver', { text }));
add('seatResult', 36, 'server', 'reliable', fieldsOf('seatResult', { reqId: uint, result: seatResult }));
// `reason` (protocol 5): an optional member, so one presence byte leads the record; then null or the kind and the seconds.
add('spawnQueued', 37, 'server', 'reliable', fieldsOf('spawnQueued', { reqId: uint, position: uint, etaSeconds: f64, serverMs: f64, padClass, reason: opt(nullable(launchDelay)) }));
add('handles', 38, 'server', 'reliable', fieldsOf('handles', { entries: array(struct<{ handle: number; id: string }>({ handle: uint, id: text }), 1_000_000) }));
add('clock', 39, 'server', 'reliable', fieldsOf('clock', { role: enumOf(['own', 'live'] as const), clock: clockState, maxRate: f64, offers: array(timeOffer, 64) }));
add('islandEnter', 40, 'server', 'reliable', fieldsOf('islandEnter', { island: uint, islandId: id, clockId: id, epoch: uint, tick, members: array(id, 65536), state: wireBlob }));
// Reliable. An `outcome` is the one operation a gateway's budget may drop: a later `outcome` of the same member
// takes the place of one still waiting (`operationRole`, src/net/session/budget.ts); every other operation is
// sent, in order, ahead of everything.
add('islandOp', 41, 'server', 'reliable', handWritten('islandOp', islandOp));
add('islandKey', 42, 'server', 'latest', islandKeyCodec, islandKeyCodec);
add('islandDelta', 43, 'server', 'latest', islandDeltaCodec, islandDeltaCodec);
add('inputAck', 44, 'server', 'reliable', inputAckCodec, inputAckCodec);
// Reliable: a slow message covers only the parts of its round-robin turn, so a newer one does not replace it.
add('islandSlow', 45, 'server', 'reliable', islandSlowCodec);
add('event', 46, 'server', 'reliable', fieldsOf('event', { tick, epoch: uint, event: simEvent }));
add('commandResult', 47, 'server', 'reliable', fieldsOf('commandResult', { cmdId: uint, ok: bool, appliedTick: nullable(tick), reason: nullable(text), alternative: nullable(timeOffer) }));
add('nearOrigin', 48, 'server', 'reliable', fieldsOf('nearOrigin', { island: uint, bodyId: id, tick, r: vec3, v: vec3 }));
add('near', 49, 'server', 'latest', nearCodec, nearCodec);
add('relevantFull', 50, 'server', 'reliable', handWritten('relevantFull', relevantFull));
add('relevantDelta', 51, 'server', 'reliable', handWritten('relevantDelta', relevantDelta));
add('worldline', 52, 'server', 'reliable', handWritten('worldline', worldline));
// The view models that replace the whole list are latest-wins per type (lead decision of 2026-11-16).
add('conjunctions', 53, 'server', 'latest', fieldsOf('conjunctions', { list: array(conjunction, 4096) }));
add('durable', 54, 'server', 'latest', fieldsOf('durable', { tick }));
add('pads', 55, 'server', 'latest', fieldsOf('pads', { pads: array(padState, 4096) }));
// `removed` (protocol 5): at most `WIRE_CONSTANTS.removedShipsMax` entries either way; the gateway session bounds what it is handed.
// `moved` (protocol 6): the same bound; its sender states at most that many, none older than the account retention.
add('ships', 56, 'server', 'latest', fieldsOf('ships', { ships: array(shipRecord, 1024), removed: opt(array(removedShip, WIRE_CONSTANTS.removedShipsMax)), moved: opt(array(movedShip, WIRE_CONSTANTS.removedShipsMax)) }));
add('assembly', 57, 'server', 'latest', fieldsOf('assembly', { view: nullable(assemblyView) }));
add('roster', 58, 'server', 'latest', fieldsOf('roster', { entries: array(rosterEntry, 4096) }));
add('prompts', 59, 'server', 'latest', fieldsOf('prompts', { prompts: array(prompt, 256) }));
add('feed', 60, 'server', 'reliable', fieldsOf('feed', { events: array(feedEvent, 4096) }));
add('rules', 61, 'server', 'reliable', fieldsOf('rules', { rules: universeRules }));
add('notice', 62, 'server', 'reliable', fieldsOf('notice', { kind: enumOf(['recovering', 'draining', 'maintenance', 'buildChange', 'resync', 'keepOut', 'info'] as const), text, untilUpMs: nullable(f64) }));
add('timeSyncReply', 63, 'server', 'reliable', fieldsOf('timeSyncReply', { seq: uint, clientMs: f64, serverRecvMs: f64, serverSendMs: f64, upMs: f64 }));
add(
  'rateLimited',
  64,
  'server',
  'reliable',
  fieldsOf('rateLimited', { what: enumOf(['command', 'time', 'seat', 'subscribe', 'plan', 'quick', 'target', 'input', 'names'] as const), dropped: uint, ids: array(uint, 64), retryAfterMs: f64 }),
);
// Names as static metadata (net.ts `NamesMessage`): the codec bounds a request to MAX_NAMES_PER_MESSAGE ids,
// the gateway to the rules' `namesPerRequest`.
add('names', 18, 'client', 'reliable', fieldsOf('names', { vessels: array(id, MAX_NAMES_PER_MESSAGE), accounts: array(id, MAX_NAMES_PER_MESSAGE) }));
// Protocol 7: the replica cannot be reconciled; the answer is the next `islandEnter`.
add('resync', 19, 'client', 'reliable', fieldsOf('resync', { island: uint, epoch: uint, tick, reason: enumOf(['ring', 'checksum', 'bound', 'operation'] as const) }));
// Protocol 7: the input samples that were not applied and never will be, at once.
add(
  'inputDropped',
  66,
  'server',
  'reliable',
  fieldsOf('inputDropped', {
    clockTick: nullable(tick),
    ranges: array(struct<{ from: number; to: number; reason: InputDropReason }>({ from: uint, to: uint, reason: enumOf(INPUT_DROP_REASONS) }), MAX_DROP_RANGES),
  }),
);
add(
  'nameInfo',
  65,
  'server',
  'reliable',
  fieldsOf('nameInfo', { vessels: array(struct({ id, name: str(WIRE_RANGES.maxIdBytes) }), MAX_NAMES_PER_MESSAGE), accounts: array(struct({ id, callsign: id }), MAX_NAMES_PER_MESSAGE) }),
);
// Role to role.
add('route', 96, 'role', 'reliable', fieldsOf('route', { route: uint, payload: blob(MAX_ROUTE_BYTES) }));
// Public documents (HTTP).
add('censusSnapshot', 112, 'document', 'reliable', handWritten('censusSnapshot', censusSnapshot));
add('censusDelta', 113, 'document', 'reliable', handWritten('censusDelta', censusDelta));

/** Every message spec, by type and by code. */
export const MESSAGE_SPECS: readonly MessageSpec[] = SPECS;
const BY_TYPE = new Map<string, MessageSpec>(SPECS.map((s) => [s.type, s]));
const BY_CODE: (MessageSpec | undefined)[] = new Array(256);
for (const s of SPECS) {
  if (BY_CODE[s.code]) throw new Error(`duplicate message code ${s.code}`);
  BY_CODE[s.code] = s;
}

export function specOf<K extends WireMessageType>(type: K): MessageSpec<K> {
  const s = BY_TYPE.get(type);
  if (!s) throw new WireEncodeError(`unknown message type ${type}`);
  return s as unknown as MessageSpec<K>;
}

export function specByCode(code: number): MessageSpec | undefined {
  return BY_CODE[code];
}

/** A random valid instance of a message type (the round-trip suites). */
export function randomMessage<K extends WireMessageType>(type: K, g: Gen): MsgOf<K> {
  return specOf(type).codec.random(g);
}

/**
 * The key under which a 'latest' message supersedes an older queued one, in place (null: the message is
 * never replaced by its key): the type, and the island for island frames. An island operation has no such
 * key: what may take the place of a waiting `outcome` is said by `operationRole`, and only a queue that knows
 * the operations around it (the downstream budget) may do it.
 */
export function supersedeKey(m: WireMessage): string | null {
  switch (m.type) {
    case 'islandDelta':
      // A control frame is a record of its own: no newer delta takes its place (protocol 7).
      return isControlFrame(m) ? null : `${m.type}:${m.island}`;
    case 'islandKey':
      return `${m.type}:${m.island}`;
    case 'near':
      return `near:${m.band}`;
    case 'durable':
    case 'conjunctions':
    case 'pads':
    case 'ships':
    case 'assembly':
    case 'roster':
    case 'prompts':
      return m.type;
    default:
      return null;
  }
}

/**
 * A CONTROL FRAME (protocol 7; `IslandDeltaMessage`): a delta whose ONE vessel carries the `controls` group
 * alone: the control state an input leaves on that member at `tick`, which may lie ahead of the island. It is
 * reliable where every other delta is 'latest': no supersede key, never shed, not made useless by a key, not
 * cut into a near and a far part, and sent in the order of the island's operations.
 */
export function isControlFrame(m: Pick<IslandDeltaMessage, 'vessels'>): boolean {
  if (m.vessels.length !== 1) return false;
  const v = m.vessels[0]!;
  return v.controls !== null && v.pose === null && v.partFast === null && v.contact === null;
}

/**
 * The key of the FAR part of an island's deltas. A gateway session sends the members far from the pilot's
 * own vessel in delta messages of their own (the same `islandDelta`, with those members only), at a rate of
 * their own; this is the key they supersede each other under. `supersedeKey` of a delta is the near part's.
 */
export function farDeltaKey(island: number): string {
  return `islandDeltaFar:${island}`;
}

/** What a queue must know of an island operation to keep the order the island needs. */
export interface OperationRole {
  /**
   * For an `outcome`: the member it is the whole state of, as a key (island and vessel id). A later outcome
   * with the same key may take the place of this one while it waits. Null for every other operation, which is
   * never dropped.
   */
  outcomeOf: string | null;
  /**
   * The members the operation names, as keys of the same form: its vessel, and for a split the vessels it
   * makes. An `outcome` of one of them that is still waiting must be sent BEFORE this operation (the
   * operation applies to the state that outcome establishes) and can no longer be replaced.
   */
  names: string[];
}

/**
 * Whether an `outcome`'s member blob is the island codec's STATE FORM (contact-docking's compact contact
 * outcome): its first byte is 0, which no whole member's blob has (that
 * begins with the length of its vessel's blob). The wire carries both forms as one operation, to the byte; a
 * sender tells them apart by this, because the state form is a difference against what the replica holds and
 * must not be dropped or replaced (src/net/session/budget.ts). The island's own `isStateOutcome` says the
 * same of the same byte (src/net imports src/core only).
 */
export function isStateOutcome(member: Uint8Array): boolean {
  return member.length > 0 && member[0] === 0;
}

/** The role of an island operation in a sender's queue; null for every other message. */
export function operationRole(m: WireMessage): OperationRole | null {
  if (m.type !== 'islandOp') return null;
  // (A `stepped` record names no member: nothing waits for it and it waits for nothing of a member's.)
  if (m.body.op === 'stepped') return { outcomeOf: null, names: [] };
  // (An `input`, protocol 10, names the input's vessel, or none: an outcome of that vessel goes before it, as before any operation of it.)
  if (m.body.op === 'input' && m.vesselId.length === 0) return { outcomeOf: null, names: [] };
  const member = (vesselId: string): string => `${m.island}:${vesselId}`;
  if (m.body.op === 'outcome') return { outcomeOf: member(m.vesselId), names: [member(m.vesselId)] };
  const names = [member(m.vesselId)];
  if (m.body.op === 'split') for (const made of m.body.newVesselIds) if (made !== m.vesselId) names.push(member(made));
  return { outcomeOf: null, names };
}

/**
 * Keys of queued records a message makes useless: a key of an island makes the queued deltas of that island
 * useless, near part and far part (they are against an older key the client will no longer hold when they
 * arrive). Empty for every other message.
 */
export function obsoletedKeys(m: WireMessage): string[] {
  return m.type === 'islandKey' ? [`islandDelta:${m.island}`, farDeltaKey(m.island)] : [];
}

/**
 * Whether a delta can be applied by a receiver that holds the key at `heldKeyTick` of island `heldIsland`: a
 * delta is always against the last key, never another; anything else is dropped.
 */
export function deltaMatchesKey(delta: { island: number; keyTick: number }, heldIsland: number | null, heldKeyTick: number | null): boolean {
  return heldIsland !== null && heldKeyTick !== null && delta.island === heldIsland && delta.keyTick === heldKeyTick;
}
