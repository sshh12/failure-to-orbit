/**
 * THE OPERATIONS OF AN ISLAND: what happens to its members at a tick and cannot be read off their poses, and the queue rules that
 * keep them in order. (`stepped` and `input` carry what the server's island was stepped with, so a replica steps the same.)
 */
import type { IslandOpChecksum, WireThresholdOutcome } from '@/core/contracts/net';
import { MAX_ISLAND_INPUT_BYTES } from '@/core/contracts/net';
import { MAX_OUTCOME_MEMBER_BYTES } from '@/core/contracts/wire';
import type { IslandOpBody, IslandOpMessage } from '@/core/contracts/wire';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { WireEncodeError } from './bytes';
import { exhaustive, MAX_BLOB_BYTES, vec3, wireBlob } from './common';
import { array, blob, bool, enumOf, f64, id, nullable, struct, tick, uint, union, varUint, type Codec } from './schema';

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

type PoseBody = Extract<IslandOpBody, { op: 'pose' }>;

/** Longest run one `stepped` record carries, ticks. A longer one is cut into adjacent records, which a receiver joins (`joinRuns` of src/sim/island/schedule.ts). */
export const MAX_STEPPED_RUN_TICKS = 2 ** 16;

/** Head of an island input as the island writes it: version u16, kind u8, tick f64. The tick is all the wire reads of it. */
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

const whole = wireBlob(MAX_BLOB_BYTES);
const islandOpBody: Codec<IslandOpBody> = union<IslandOpBody, 'op'>('op', {
  split: { slot: uint, cutJoints: array(uint, 4096), newVesselIds: array(id, 4096) },
  merge: { base: uint, other: uint, basePort: uint, otherPort: uint, rollStep: f64 },
  destroy: { slot: uint, parts: array(uint, 4096), cause: enumOf(['impact', 'overheat', 'overstress', 'explosion', 'collision'] as const) },
  capture: { a: uint, aPort: uint, b: uint, bPort: uint, state: blob(64 * 1024) },
  release: { a: uint, aPort: uint, b: uint, bPort: uint },
  add: { vesselId: id, vessel: whole },
  remove: { slot: uint, reason: enumOf(['left', 'destroyed', 'removed'] as const) },
  rebase: { anchor: uint, bodyId: id, r: vec3, v: vec3, tick },
  replace: { slot: uint, vessel: whole },
  outcome: { slot: uint, outcomes: array(enumOf(THRESHOLD_OUTCOMES), THRESHOLD_OUTCOMES.length), whole: bool, member: wireBlob(MAX_OUTCOME_MEMBER_BYTES) },
  pose: { slot: uint, r: vec3, v: vec3, q: poseQuat, w: poseRate },
  stepped: { first: tick, count: varUint(MAX_STEPPED_RUN_TICKS) },
  input: { input: blob(MAX_ISLAND_INPUT_BYTES), ahead: uint },
});

const checksum = struct<IslandOpChecksum>({ partCount: uint, craftHash: uint, massKg: f64 });

type IslandOpFields = Omit<IslandOpMessage, 'type'>;

const islandOpFields = struct<IslandOpFields>({ island: uint, epoch: uint, tick, seq: uint, vesselId: id, body: islandOpBody, checksum: nullable(checksum) });

/**
 * What of an operation contradicts itself, or null. It names its vessel and its tick; a body that states either again must state
 * the same. (The new vessels of a split are no such statement: the piece that keeps the id can be among them.)
 *
 * A `stepped` record is the island's: it names no vessel, is stamped at the end of its run and has no checksum. An `input` is
 * stamped at the tick its bytes state, names its vessel or none, has no checksum, and says how it was taken: `ahead` 0 is in the
 * call, at the tick the island stands at; k > 0 is queued while the island stood k ticks before the stamp.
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
export const islandOp: Codec<IslandOpFields> = {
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

/** What a queue must know of an operation to keep the order the island needs. */
export interface OperationRole {
  /**
   * The member an `outcome` is the whole state of, as a key: a later one with the same key may take its place while it waits. Null
   * for everything else, a difference among it, which is never dropped.
   */
  outcomeOf: string | null;
  /** The members it names, as keys: their waiting outcomes are sent before it, for it applies to the state they establish. */
  names: string[];
}

export function roleOf(m: Pick<IslandOpMessage, 'island' | 'vesselId' | 'body'>): OperationRole {
  const member = (vesselId: string): string => `${m.island}:${vesselId}`;
  // (A stepped record names no member, an input may name none.)
  const names = m.vesselId.length > 0 ? [member(m.vesselId)] : [];
  if (m.body.op === 'split') for (const made of m.body.newVesselIds) if (made !== m.vesselId) names.push(member(made));
  return { outcomeOf: m.body.op === 'outcome' && m.body.whole ? member(m.vesselId) : null, names };
}
