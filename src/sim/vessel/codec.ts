/**
 * The vessel codec: the complete dynamic state of a vessel as bytes, exact in
 * every regime, versioned because ships outlive deploys. Used by persistence, hand-over between workers,
 * keyframes, and (through `stateHash`) the determinism checks.
 *
 * Exact: every float64 is written so that it reads back bit for bit: NaN and the infinities by a tag of
 * their own, the sign of zero kept.
 *
 * Layout:
 *
 *   magic 'FSPV' | u16 codec version | string defsHash       the header: what wrote the blob, under which library
 *   blocks: [u8 tag | varuint byte length | payload] ...      the body; a tag of 0 ends it
 *
 * Blocks of this version: STRINGS (every string of the body, referenced by index), DEFS (the id and the
 * FINGERPRINT of every part definition in use), CRAFTS (each with its vehicle reference: a library id plus
 * the hash of that VehicleDef's simulation projection, or an embedded design), VESSEL (the vessel-level
 * state), PARTS (each part a length-prefixed record whose resource block and block of modules are
 * length-prefixed in turn; the block of modules holds the fields of each by its kind's table, `ModuleKind.fields`, in their
 * order, then the flags of them all), CARRIED (contact, wetness and wake state), LABELS (the names of the vessel and
 * of its craft: carried, never hashed). A block this build does not know is reported and skipped,
 * never mis-read. A module or resource block whose content does not fit the part's definition is an error,
 * and so is a part whose definition has another fingerprint than the one the blob was written under. A blob
 * of another codec version is refused.
 *
 * Definitions never travel by index into a library: vehicles and parts are resolved through an injected
 * `DefResolver`.
 *
 * The STATE HASH is the hash of the body WITHOUT the LABELS block: it does not depend on `defsHash` (a
 * change of an unrelated definition does not move it), only on what the vessel is and on the SIMULATION
 * PROJECTION of the definitions its parts and craft use (src/core/defs/simProjection.ts).
 *
 * Not in the hash: the presentation fields of a definition. A vehicle is referenced by the hash of its
 * simulation projection and a part by the fingerprint of its own, so cameras, the cockpit interior, display
 * names and labels, plume and sound references are not in either. A command part's record holds who sits
 * where and the g dose, nothing copied from a definition. The names of the vessel and of its craft are
 * display strings (the name of a vehicle, of a part, the label of a stage group, or what a player typed):
 * they are saved in the LABELS block and left out of the hash. So a name, a camera, a cockpit, a plume or a
 * sound can change in a definition file, and a craft can be renamed, without moving a state hash.
 */
import { SAS_MODES, SAS_TARGET_MODES } from '@/core/contracts/controls';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import { partSimProjection, vehicleSimProjection } from '@/core/defs/simProjection';
import { rememberStages } from '@/core/defs/stageWords';
import { hashU32 } from '@/core/math/hash';
import { createCraft, createPart, emptyVessel } from './assemble';
import { defaultRooted, identStated, originOf, rootedOf, type PartOrigin } from './ident';
import { launchedCraftId, singleCraftVesselId } from './ids';
import { commandRuntime } from '../modules/command';
import { layoutsOf } from '../modules';
import { Flags, readFields, readFlagFields, readFlags, writeFields } from '../modules/fields';
import { ruinPart } from './ruin';
import { nameStations, readStationBytes, writeStationBytes } from './stationState';
import type { Flow } from '@/core/contracts/assembly';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { Hold } from '@/core/contracts/support';
import type { HoldKind } from '../support/hold';
import { JOINS, type CarriedState, type CommandRuntime, type CraftRuntime, type PartRuntime, type PendingAction, type SurfaceState, type Vessel } from './types';

/**
 * The one layout this build writes and reads; raise it with any change of the bytes. A blob of another version is
 * refused: stored vessels are wiped with the lobby, not converted.
 *
 * The keys of every plain object (command data, queued actions) are written in sorted order, so the
 * bytes do not depend on the order in which code happened to set the fields.
 *
 * The IDENT block (after CARRIED; ./ident.ts) holds every part's origin and count and every craft's solo id where each
 * is not what its place says, and is written only when it states something. A count, then for each craft that states
 * (ascending index) its index and its solo id; a count, then for each part that states (ascending index) its index, one
 * byte (1 the origin, 2 the count, 3 both), the origin as two strings (craft, name), the count.
 *
 * The JOINS block (after CARRIED) holds how each link joins that is not two faces mated: a count, then for each its index
 * (ascending), its join and its gap. It is written only when there is one. The FLOWS block (after JOINS) holds the pumps that run,
 * and is written only when one does.
 */
export const CODEC_VERSION = 14;

const MAGIC = [0x46, 0x53, 0x50, 0x56];

const BLOCK_END = 0;
const BLOCK_STRINGS = 1;
const BLOCK_DEFS = 2;
const BLOCK_CRAFTS = 3;
const BLOCK_VESSEL = 4;
const BLOCK_PARTS = 5;
const BLOCK_CARRIED = 6;
/** Names of the vessel and of its craft: in the blob, not in the state hash. */
const BLOCK_LABELS = 7;
/** How links join that are not mated: in the state hash; absent when all are. */
const BLOCK_JOINS = 8;
/** The pumps that run: in the state hash; absent when none does. */
const BLOCK_FLOWS = 10;
/** The identity a vessel states (./ident.ts): in the state hash; absent when it states nothing. */
const BLOCK_IDENT = 9;

// ------------------------------------------------------------------------------------------------ errors

export type DecodeProblem = 'format' | 'version' | 'vehicle' | 'part' | 'fingerprint' | 'block';

/** Why a blob cannot be decoded. `problem` says which rule failed; the message names the craft, part or block. */
export class VesselDecodeError extends Error {
  constructor(
    readonly problem: DecodeProblem,
    message: string,
  ) {
    super(`vessel codec: ${message}`);
    this.name = 'VesselDecodeError';
  }
}

// ------------------------------------------------------------------------------------------- definitions

/** How a craft names its vehicle: a library id with the content hash of that VehicleDef, or the design itself. */
export type VehicleRef = { kind: 'library'; id: string; hash: string } | { kind: 'embedded'; design: VehicleDef };

/** Resolves the definitions a blob names. Injected: the codec never indexes a library itself. */
export interface DefResolver {
  /** The vehicle a library reference names (the library's current one for that id), or null when it has none. */
  vehicle(ref: Extract<VehicleRef, { kind: 'library' }>): VehicleDef | null;
  /** The part definition of that id, or null when there is none. */
  part(defId: string): PartDef | null;
}

/** Says how a craft's vehicle is written: by reference when the reader will have it, embedded otherwise. */
export interface VehicleRefSource {
  refOf(vehicle: VehicleDef): VehicleRef;
}

const f64 = new Float64Array(1);
const f64Bytes = new Uint8Array(f64.buffer);
const f32 = new Float32Array(1);

/** Hash of bytes as 16 hex digits (two 32-bit lanes). */
export function hashBytes(bytes: Uint8Array, from = 0, to = bytes.length): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  a = hashU32((a ^ (to - from)) >>> 0);
  for (let i = from; i < to; i += 4) {
    const at = (k: number): number => (i + k < to ? bytes[i + k]! : 0);
    const w = (at(0) | (at(1) << 8) | (at(2) << 16) | (at(3) << 24)) >>> 0;
    a = hashU32((a ^ w) >>> 0);
    b = hashU32((Math.imul(b, 31) + w) >>> 0);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** JSON with the keys of every object sorted: equal content gives equal text. */
export function canonicalJson(x: unknown): string {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null';
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(',')}]`;
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * The UTF-8 of a string of a blob's tables, encoded ONCE (a quarter of the time of a
 * copy of an island was `TextEncoder.encode` of the same ids, definition names and member keys at every copy).
 * A memo of a pure function: the bytes are the encoder's. Short strings only; emptied when it reaches its bound.
 */
const utf8Memo = new Map<string, Uint8Array>();
const UTF8_MEMO_MAX = 8192;
function utf8Of(s: string): Uint8Array {
  let b = utf8Memo.get(s);
  if (b !== undefined) return b;
  b = utf8.encode(s);
  if (s.length <= 96) {
    if (utf8Memo.size >= UTF8_MEMO_MAX) utf8Memo.clear();
    utf8Memo.set(s, b);
  }
  return b;
}

/** Content hash of a definition (its canonical JSON). */
export function contentHash(def: unknown): string {
  return hashBytes(utf8.encode(canonicalJson(def)));
}

const fingerprints = new WeakMap<PartDef, string>();
/**
 * Fingerprint of a part definition: the hash of what its saved state depends on, which is the SIMULATION
 * PROJECTION of the definition (src/core/defs/simProjection.ts) and the tables its modules' state is written by. A
 * change of its modules' simulated fields, of what a kind of module keeps, of its resources or its mass is a new
 * fingerprint (blobs written under the old one are refused); a change of its looks, bounds, aerodynamics, cockpit,
 * cameras, plume or sound is not.
 */
export function partFingerprint(def: PartDef): string {
  let f = fingerprints.get(def);
  if (f === undefined) {
    f = contentHash([partSimProjection(def), layoutsOf(def).map((layout) => layout.map(({ field, count }) => [field.name, field.as, count, field.none === true, field.words ?? null]))]);
    fingerprints.set(def, f);
  }
  return f;
}

const vehicleHashes = new WeakMap<VehicleDef, string>();
/** The hash a vehicle is referenced by: of its SIMULATION PROJECTION (its name, cameras, cockpit and labels are not in it). */
export function vehicleHash(vehicle: VehicleDef): string {
  let h = vehicleHashes.get(vehicle);
  if (h === undefined) {
    h = contentHash(vehicleSimProjection(vehicle));
    vehicleHashes.set(vehicle, h);
  }
  return h;
}

/** A vehicle named by its id and content, whoever holds it: the reference a state hash is computed with. */
export const REFS_BY_CONTENT: VehicleRefSource = { refOf: (vehicle) => ({ kind: 'library', id: vehicle.id, hash: vehicleHash(vehicle) }) };

/**
 * Resolver and reference source over a definition library: a craft whose vehicle is the library's own is
 * written by reference, any other design is embedded.
 */
export function libraryResolver(defs: DefLibrary): DefResolver & VehicleRefSource {
  return {
    vehicle: (ref) => defs.vehicles[ref.id] ?? null,
    part: (defId) => defs.parts[defId] ?? ruinPart(defId),
    refOf: (vehicle) => (defs.vehicles[vehicle.id] === vehicle ? { kind: 'library', id: vehicle.id, hash: vehicleHash(vehicle) } : { kind: 'embedded', design: vehicle }),
  };
}

// ------------------------------------------------------------------------------------------------- bytes

/** The byte writer of the codec (the island codec writes with the same one). */
export class Writer {
  private buf = new Uint8Array(1024);
  length = 0;

  private room(n: number): void {
    if (this.length + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.length + n));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  u8(x: number): void {
    this.room(1);
    this.buf[this.length++] = x & 0xff;
  }
  bool(x: boolean): void {
    this.u8(x ? 1 : 0);
  }
  u16(x: number): void {
    this.u8(x);
    this.u8(x >>> 8);
  }
  /** Unsigned integer below 2^53, seven bits per byte. */
  uint(x: number): void {
    if (!Number.isInteger(x) || x < 0) throw new Error(`vessel codec: ${x} is not an unsigned integer`);
    while (x >= 0x80) {
      this.u8((x % 0x80) | 0x80);
      x = Math.floor(x / 0x80);
    }
    this.u8(x);
  }
  /** Signed integer (zigzag). */
  int(x: number): void {
    this.uint(x < 0 ? -2 * x - 1 : 2 * x);
  }
  /** A float64, eight raw bytes: exact for every value. */
  f64(x: number): void {
    f64[0] = x;
    this.room(8);
    this.buf.set(f64Bytes, this.length);
    this.length += 8;
  }
  /**
   * A float64 in its shortest exact form, by tag: +0, -0, NaN, +Infinity, -Infinity, a small integer, a
   * value a float32 holds exactly, or the eight raw bytes.
   */
  num(x: number): void {
    if (x === 0) this.u8(Object.is(x, -0) ? 1 : 0);
    else if (Number.isNaN(x)) this.u8(2);
    else if (x === Infinity) this.u8(3);
    else if (x === -Infinity) this.u8(4);
    else if (Number.isInteger(x) && x >= -0x8000 && x < 0x8000) {
      if (x >= 0 && x < 200) this.u8(16 + x);
      else {
        this.u8(5);
        this.u16(x & 0xffff);
      }
    } else if (Math.fround(x) === x) {
      this.u8(6);
      f32[0] = x;
      const b = new Uint8Array(f32.buffer);
      this.room(4);
      this.buf.set(b, this.length);
      this.length += 4;
    } else {
      this.u8(7);
      this.f64(x);
    }
  }
  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }
  /** A length-prefixed run of bytes. */
  block(b: Writer): void {
    this.uint(b.length);
    this.bytes(b.done());
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

/** The byte reader of the codec. Reading past the end throws `VesselDecodeError` ('format'). */
export class Reader {
  at: number;
  constructor(
    private readonly buf: Uint8Array,
    from = 0,
    private readonly end = buf.length,
  ) {
    this.at = from;
  }
  get left(): number {
    return this.end - this.at;
  }
  private need(n: number): void {
    if (this.at + n > this.end) throw new VesselDecodeError('format', 'the data ends inside a value');
  }
  u8(): number {
    this.need(1);
    return this.buf[this.at++]!;
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  u16(): number {
    const lo = this.u8();
    return lo | (this.u8() << 8);
  }
  uint(): number {
    let x = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.u8();
      x += (b & 0x7f) * scale;
      if (b < 0x80) return x;
      scale *= 0x80;
    }
    throw new VesselDecodeError('format', 'an integer is longer than 53 bits');
  }
  int(): number {
    const z = this.uint();
    return z % 2 === 1 ? -(z + 1) / 2 : z / 2;
  }
  f64(): number {
    this.need(8);
    f64Bytes.set(this.buf.subarray(this.at, this.at + 8));
    this.at += 8;
    return f64[0]!;
  }
  num(): number {
    const tag = this.u8();
    switch (tag) {
      case 0:
        return 0;
      case 1:
        return -0;
      case 2:
        return NaN;
      case 3:
        return Infinity;
      case 4:
        return -Infinity;
      case 5: {
        const u = this.u16();
        return u >= 0x8000 ? u - 0x10000 : u;
      }
      case 6: {
        this.need(4);
        new Uint8Array(f32.buffer).set(this.buf.subarray(this.at, this.at + 4));
        this.at += 4;
        return f32[0]!;
      }
      case 7:
        return this.f64();
      default:
        if (tag >= 16 && tag < 216) return tag - 16;
        throw new VesselDecodeError('format', `unknown number tag ${tag}`);
    }
  }
  /** A reader over the next length-prefixed run of bytes. */
  block(): Reader {
    const n = this.uint();
    this.need(n);
    const r = new Reader(this.buf, this.at, this.at + n);
    this.at += n;
    return r;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
}

/** Interns the strings of a body. */
class Strings {
  private readonly index = new Map<string, number>();
  readonly list: string[] = [];
  ref(s: string): number {
    let i = this.index.get(s);
    if (i === undefined) {
      i = this.list.length;
      this.index.set(s, i);
      this.list.push(s);
    }
    return i;
  }
}

// --------------------------------------------------------------------------------------- plain data form

const PLAIN_NULL = 0;
const PLAIN_FALSE = 1;
const PLAIN_TRUE = 2;
const PLAIN_NUMBER = 3;
const PLAIN_STRING = 4;
const PLAIN_ARRAY = 5;
const PLAIN_OBJECT = 6;

/** Plain data (numbers, booleans, strings, null, arrays, objects) in a self-describing form: keys by string reference, sorted. */
function writePlain(w: Writer, st: Strings, x: unknown): void {
  if (x === null || x === undefined) w.u8(PLAIN_NULL);
  else if (x === false) w.u8(PLAIN_FALSE);
  else if (x === true) w.u8(PLAIN_TRUE);
  else if (typeof x === 'number') {
    w.u8(PLAIN_NUMBER);
    w.num(x);
  } else if (typeof x === 'string') {
    w.u8(PLAIN_STRING);
    w.uint(st.ref(x));
  } else if (Array.isArray(x)) {
    w.u8(PLAIN_ARRAY);
    w.uint(x.length);
    for (const e of x) writePlain(w, st, e);
  } else {
    const o = x as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    w.u8(PLAIN_OBJECT);
    w.uint(keys.length);
    for (const k of keys) {
      w.uint(st.ref(k));
      writePlain(w, st, o[k]);
    }
  }
}

function readPlain(r: Reader, strings: readonly string[]): unknown {
  const tag = r.u8();
  switch (tag) {
    case PLAIN_NULL:
      return null;
    case PLAIN_FALSE:
      return false;
    case PLAIN_TRUE:
      return true;
    case PLAIN_NUMBER:
      return r.num();
    case PLAIN_STRING:
      return str(strings, r.uint());
    case PLAIN_ARRAY: {
      const n = r.uint();
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(readPlain(r, strings));
      return out;
    }
    case PLAIN_OBJECT: {
      const n = r.uint();
      const out: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) {
        const k = str(strings, r.uint());
        out[k] = readPlain(r, strings);
      }
      return out;
    }
    default:
      throw new VesselDecodeError('format', `unknown value tag ${tag}`);
  }
}

function str(strings: readonly string[], i: number): string {
  const s = strings[i];
  if (s === undefined) throw new VesselDecodeError('format', `string ${i} is not in the table`);
  return s;
}

/** The member of an enumeration a byte names; a byte this build has no member for is refused, never mapped to a neutral value. */
function enumOf<T>(members: readonly T[], byte: number, what: string): T {
  if (byte >= members.length) throw new VesselDecodeError('format', `unknown ${what} ${byte} (this build knows ${members.length})`);
  return members[byte]!;
}

/**
 * A design that travels inside a blob (a craft whose vehicle the library does not have): parsed and held
 * to what the simulation reads of a VehicleDef before anything is built from it.
 */
function embeddedDesign(json: string, craftId: string): VehicleDef {
  const bad = (what: string): never => {
    throw new VesselDecodeError('vehicle', `craft "${craftId}": the embedded design ${what}`);
  };
  let d: unknown;
  try {
    d = JSON.parse(json);
  } catch {
    return bad('is not JSON');
  }
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  if (!isObj(d)) return bad('is not an object');
  if (typeof d['id'] !== 'string' || d['id'] === '' || typeof d['name'] !== 'string') bad('needs a string id and name');
  const parts = d['parts'];
  if (!Array.isArray(parts) || parts.length === 0) return bad('has no parts');
  const ids = new Set<string>();
  for (const p of parts as unknown[]) {
    if (!isObj(p) || typeof p['id'] !== 'string' || p['id'] === '' || typeof p['def'] !== 'string' || typeof p['stageGroup'] !== 'string' || !(p['parent'] === null || typeof p['parent'] === 'string')) return bad('has a part without id, def, stageGroup or parent');
    if (ids.has(p['id'])) bad(`has two parts "${p['id']}"`);
    ids.add(p['id']);
  }
  let roots = 0;
  for (const p of parts as Record<string, unknown>[]) {
    if (p['parent'] === null) roots++;
    else if (!ids.has(p['parent'] as string)) bad(`has a part "${String(p['id'])}" whose parent "${String(p['parent'])}" it does not have`);
  }
  if (roots !== 1) bad(`has ${roots} root parts (one is needed)`);
  const groups = d['stageGroups'];
  if (!Array.isArray(groups) || !groups.every((g) => isObj(g) && typeof g['id'] === 'string')) return bad('needs stageGroups with ids');
  const groupIds = new Set((groups as Record<string, unknown>[]).map((g) => g['id']));
  for (const p of parts as Record<string, unknown>[]) if (!groupIds.has(p['stageGroup'])) bad(`has a part "${String(p['id'])}" in a stage group it does not list`);
  if (!Array.isArray(d['stages']) || !d['stages'].every((s) => isObj(s) && Array.isArray(s['actions']))) bad('needs stages with actions');
  if (!Array.isArray(d['crew'])) bad('needs a crew list (it may be empty)');
  const cameras = d['cameras'];
  const chase = isObj(cameras) ? cameras['chase'] : undefined;
  if (!isObj(chase) || !['defaultDistance', 'minDistance', 'maxDistance'].every((k) => typeof chase[k] === 'number' && Number.isFinite(chase[k]))) bad('needs cameras.chase with its three distances');
  return d as unknown as VehicleDef;
}

// ------------------------------------------------------------------------------------------------ encode

const HOLDS: readonly (HoldKind | null)[] = [null, 'clamps', 'fixed', 'asleep', 'moored', 'berth'];
const FRAMES: readonly FrameRef['kind'][] = ['body', 'part', 'orbit'];
const SURFACES: readonly SurfaceState[] = ['none', 'prelaunch', 'landed', 'splashed'];

const vec = (w: Writer, v: { x: number; y: number; z: number }): void => {
  w.f64(v.x);
  w.f64(v.y);
  w.f64(v.z);
};
const quatOut = (w: Writer, q: { x: number; y: number; z: number; w: number }): void => {
  w.f64(q.x);
  w.f64(q.y);
  w.f64(q.z);
  w.f64(q.w);
};
const optStr = (w: Writer, st: Strings, s: string | null): void => {
  w.uint(s === null ? 0 : st.ref(s) + 1);
};
const controlsOut = (w: Writer, c: ControlInputs): void => {
  w.num(c.pitch);
  w.num(c.yaw);
  w.num(c.roll);
  w.num(c.translate.x);
  w.num(c.translate.y);
  w.num(c.translate.z);
  w.num(c.throttle);
};

function writeCrafts(st: Strings, crafts: readonly CraftRuntime[], refs: VehicleRefSource): Writer {
  const w = new Writer();
  w.uint(crafts.length);
  for (const c of crafts) {
    w.uint(st.ref(c.craftId));
    optStr(w, st, c.parent);
    w.uint(st.ref(c.root));
    const ref = refs.refOf(c.vehicle);
    if (ref.kind === 'library') {
      w.u8(0);
      w.uint(st.ref(ref.id));
      w.uint(st.ref(ref.hash));
    } else {
      w.u8(1);
      const json = utf8.encode(canonicalJson(ref.design));
      w.uint(json.length);
      w.bytes(json);
    }
    optStr(w, st, c.ownerId);
    w.num(c.joinedTick);
    w.uint(c.nextStage);
    w.num(c.stageLockout);
    w.num(c.sinceStaging);
    w.bool(c.policy.lendAttitude);
    w.bool(c.policy.lendEngines);
    w.bool(c.policy.lendPropellant);
    writePlain(w, st, c.policy.helm);
    w.uint(c.pending.length);
    for (const pa of c.pending) {
      w.num(pa.timeLeft);
      w.int(pa.stageIndex);
      writePlain(w, st, pa.action);
    }
  }
  return w;
}

function holdOut(w: Writer, st: Strings, h: Hold | null): void {
  w.u8(HOLDS.indexOf(h === null ? null : h.kind));
  if (h === null) return;
  const f = h.frame;
  w.u8(FRAMES.indexOf(f.kind));
  if (f.kind === 'part') {
    w.uint(st.ref(f.craft));
    w.uint(st.ref(f.part));
    optStr(w, st, f.joint ?? null);
  } else w.uint(st.ref(f.body));
  vec(w, h.p);
  quatOut(w, h.q);
  w.bool(h.grip !== null);
  if (h.grip !== null) {
    vec(w, h.grip.n);
    w.f64(h.grip.limit);
  }
  w.bool(h.berth !== null);
  if (h.berth !== null) {
    for (const k of [h.berth.own, h.berth.host]) {
      w.uint(st.ref(k.craft));
      w.uint(st.ref(k.part));
    }
    w.f64(h.berth.roll);
    w.f64(h.berth.gap);
  }
}

function writeVesselCore(st: Strings, v: Vessel): Writer {
  const w = new Writer();
  w.uint(st.ref(v.id));
  // (An unused slot of the layout, always none: who is at the helm is the island's, `IslandMember.pilot`.)
  optStr(w, st, null);
  w.uint(v.helm.craft);
  w.uint(v.helm.controlPart);
  w.uint(v.links.length);
  for (const l of v.links) {
    w.uint(l.a);
    w.uint(l.b);
    w.num(l.roll);
  }
  vec(w, v.r);
  vec(w, v.v);
  quatOut(w, v.q);
  vec(w, v.w);
  w.num(v.age);
  w.num(v.stepCount);
  const s = v.sas;
  w.bool(s.enabled);
  w.uint(st.ref(s.mode));
  w.bool(s.holdDir !== null);
  if (s.holdDir) vec(w, s.holdDir);
  quatOut(w, s.target);
  w.bool(s.hasTarget);
  for (let i = 0; i < 3; i++) {
    w.bool(s.inputActive[i]!);
    w.num(s.releaseTimer[i]!);
    w.num(s.hold[i]!);
    w.num(s.integral[i]!);
    w.num(s.externalTorque[i]!);
  }
  w.bool(v.rcsEnabled);
  w.bool(v.fineControl);
  w.bool(v.lightsOn);
  w.num(v.throttle);
  controlsOut(w, v.appliedControls);
  holdOut(w, st, v.hold);
  w.u8(SURFACES.indexOf(v.surface));
  w.f64(v.mp.mass);
  vec(w, v.mp.com);
  for (let i = 0; i < 6; i++) w.f64(v.mp.i[i]!);
  for (let i = 0; i < 6; i++) w.f64(v.mp.inv[i]!);
  const a = v.aero;
  w.num(a.q);
  w.num(a.mach);
  w.num(a.aoa);
  w.num(a.density);
  w.num(a.pressure);
  w.num(a.temperature);
  vec(w, a.airVelocity);
  w.num(a.heatFlux);
  w.num(a.plasmaIntensity);
  w.bool(a.liftDirVes !== null);
  if (a.liftDirVes) vec(w, a.liftDirVes);
  vec(w, a.force);
  vec(w, a.torque);
  w.num(v.thrust);
  for (let i = 0; i < 3; i++) w.num(v.authority[i]!);
  w.num(v.gLoad);
  vec(w, v.properAccel);
  w.num(v.gDose);
  w.bool(v.crewAlive);
  vec(w, v.sun.dir);
  w.num(v.sun.visibility);
  w.bool(v.contact.anyContact);
  w.num(v.contact.maxForce);
  w.num(v.contact.waterSubmersion);
  w.num(v.groundClearance);
  w.num(v.restTimer);
  w.num(v.splashTimer);
  w.num(v.airborneTime);
  w.bool(v.inWater);
  w.bool(v.destroyed);
  return w;
}

function writeParts(st: Strings, v: Vessel, defIndex: Map<PartDef, number>): Writer {
  const w = new Writer();
  w.uint(v.parts.length);
  for (const p of v.parts) {
    const rec = new Writer();
    rec.uint(st.ref(p.instanceId));
    rec.uint(defIndex.get(p.def)!);
    rec.uint(p.craft);
    rec.uint(p.parent + 1);
    rec.uint(st.ref(p.stageGroup));
    vec(rec, p.pos);
    // The identity attitude of a stack part is one flag.
    const identity = p.rot.x === 0 && p.rot.y === 0 && p.rot.z === 0 && p.rot.w === 1 && !Object.is(p.rot.x, -0) && !Object.is(p.rot.y, -0) && !Object.is(p.rot.z, -0);
    rec.bool(identity);
    if (!identity) quatOut(rec, p.rot);
    const res = new Writer();
    const defs = p.def.resources ?? [];
    res.uint(p.resources.length);
    for (let k = 0; k < p.resources.length; k++) {
      res.uint(st.ref(defs[k]?.resource ?? ''));
      res.num(p.resources[k]!);
    }
    rec.block(res);
    rec.uint(p.temps.length);
    for (const t of p.temps) rec.num(t);
    rec.bool(p.shielded);
    rec.bool(p.panel !== null);
    if (p.panel) {
      rec.uint(p.panel.index);
      rec.uint(p.panel.count);
    }
    rec.num(p.stress);
    rec.num(p.wear);
    rec.bool(p.command !== null);
    if (p.command) {
      // Who sits where, and their g dose: the state of a command part. The rest is the definitions'.
      rec.uint(p.command.crew.length);
      for (const c of p.command.crew) rec.uint(st.ref(c.seat));
      rec.num(p.command.gDose);
    }
    const modules = new Writer();
    const flags = new Flags();
    modules.uint(p.modules.length);
    layoutsOf(p.def).forEach((layout, m) => writeFields(modules, flags, (s) => st.ref(s), layout, p.modules[m]!, p.rt[m]!));
    flags.write(modules);
    rec.block(modules);
    writeStationBytes(rec, { text: (s) => rec.uint(st.ref(s)), plain: (x) => writePlain(rec, st, x) }, p.stations);
    w.block(rec);
  }
  return w;
}

function writeCarried(c: CarriedState | null): Writer {
  const w = new Writer();
  w.bool(c !== null);
  if (!c) return w;
  w.uint(c.probes.length);
  // Three bit sets (touching, wet, anchored), then the anchors of the anchored probes.
  for (const pick of [(p: CarriedState['probes'][number]) => p.inContact, (p: CarriedState['probes'][number]) => p.wet, (p: CarriedState['probes'][number]) => p.hasAnchor]) {
    for (let i = 0; i < c.probes.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8 && i + k < c.probes.length; k++) if (pick(c.probes[i + k]!)) b |= 1 << k;
      w.u8(b);
    }
  }
  for (const p of c.probes) {
    if (!p.hasAnchor) continue;
    w.f64(p.ax);
    w.f64(p.ay);
    w.f64(p.az);
  }
  w.uint(c.buoyWet.length);
  for (const b of c.buoyWet) w.bool(b);
  w.uint(c.wake.length);
  for (const x of c.wake) w.num(x);
  return w;
}

/** The LABELS block: the vessel's name, then the name of each craft in order. Its strings are its own (not in the table the hash covers). */
function writeLabels(vessel: Vessel): Writer {
  const w = new Writer();
  const text = (s: string): void => {
    const b = utf8Of(s);
    w.uint(b.length);
    w.bytes(b);
  };
  text(vessel.name);
  w.uint(vessel.crafts.length);
  for (const c of vessel.crafts) text(c.name);
  return w;
}

/**
 * The IDENT block (./ident.ts): the solo id of every craft and the origin and count of every part THAT ARE NOT
 * WHAT THEIR PLACE SAYS. Null when nothing is (a field that holds its default states nothing: the bytes are those of the
 * canonical form whatever the object holds).
 */
function writeIdent(st: Strings, v: Vessel): Writer | null {
  const crafts: [number, string][] = [];
  v.crafts.forEach((c, i) => {
    if (c.solo !== undefined && c.solo !== singleCraftVesselId(c)) crafts.push([i, c.solo]);
  });
  const parts: [number, number, PartOrigin, number][] = [];
  v.parts.forEach((p, i) => {
    const craft = v.crafts[p.craft]!;
    const o = originOf(v, p);
    const g = rootedOf(v, p);
    const flags = (o.craft !== launchedCraftId(craft.craftId) || o.name !== p.instanceId ? 1 : 0) | (g !== defaultRooted(craft, p) ? 2 : 0);
    if (flags !== 0) parts.push([i, flags, o, g]);
  });
  if (crafts.length === 0 && parts.length === 0) return null;
  const w = new Writer();
  w.uint(crafts.length);
  for (const [i, solo] of crafts) {
    w.uint(i);
    w.uint(st.ref(solo));
  }
  w.uint(parts.length);
  for (const [i, flags, o, g] of parts) {
    w.uint(i);
    w.u8(flags);
    if (flags & 1) {
      w.uint(st.ref(o.craft));
      w.uint(st.ref(o.name));
    }
    if (flags & 2) w.uint(g);
  }
  return w;
}

function writeFlows(st: Strings, v: Vessel): Writer | null {
  if (v.flows.length === 0) return null;
  const w = new Writer();
  w.uint(v.flows.length);
  for (const f of v.flows) {
    w.uint(f.id);
    w.uint(st.ref(f.from));
    w.uint(st.ref(f.to));
    w.uint(f.mix.length);
    for (const m of f.mix) {
      w.uint(st.ref(m.resource));
      w.num(m.share);
    }
    w.num(f.rate);
    w.bool(f.left !== null);
    if (f.left !== null) w.num(f.left);
    w.num(f.settled);
    w.uint(st.ref(f.by));
    w.bool(f.line !== undefined);
    if (f.line === undefined) continue;
    for (const k of [f.line.own, f.line.host]) for (const s of [k.craft, k.part]) w.uint(st.ref(s));
    w.num(f.line.rate);
  }
  return w;
}

function readFlows(r: Reader, strings: readonly string[], v: Vessel): void {
  for (let n = r.uint(); n > 0; n--) {
    const [id, from, to] = [r.uint(), str(strings, r.uint()), str(strings, r.uint())];
    const mix: Flow['mix'] = [];
    for (let k = r.uint(); k > 0; k--) mix.push({ resource: str(strings, r.uint()), share: r.num() });
    const flow: Flow = { id, from, to, mix, rate: r.num(), left: r.bool() ? r.num() : null, settled: r.num(), by: str(strings, r.uint()) };
    const key = (): PartKey => ({ craft: str(strings, r.uint()), part: str(strings, r.uint()) });
    if (r.bool()) flow.line = { own: key(), host: key(), rate: r.num() };
    v.flows.push(flow);
  }
  if (r.left !== 0) throw new VesselDecodeError('block', `the flows block has ${r.left} bytes this version does not read`);
}

/** How each link joins that is not two faces mated; null = all are. */
function writeJoins(v: Vessel): Writer | null {
  const other = [...v.links.entries()].filter(([, l]) => l.join !== 'mated' || l.gap !== 0);
  if (other.length === 0) return null;
  const w = new Writer();
  w.uint(other.length);
  for (const [i, l] of other) {
    w.uint(i);
    w.u8(JOINS.indexOf(l.join));
    w.num(l.gap);
  }
  return w;
}

function readJoins(r: Reader, v: Vessel): void {
  let last = -1;
  for (let n = r.uint(); n > 0; n--) {
    const i = r.uint();
    const l = v.links[i];
    const join = JOINS[r.u8()];
    if (i <= last || l === undefined || join === undefined) throw new VesselDecodeError('format', `the joins block names link ${i} out of order, out of range or with an unknown join`);
    l.join = join;
    l.gap = r.num();
    last = i;
  }
  if (r.left !== 0) throw new VesselDecodeError('block', `the joins block has ${r.left} bytes this version does not read`);
}

/**
 * The body of a blob (everything after the header). `labels`: with the LABELS block (a blob) or without it (what the
 * state hash is taken of).
 */
function writeBody(vessel: Vessel, refs: VehicleRefSource, labels: boolean): Uint8Array {
  const st = new Strings();
  const defIndex = new Map<PartDef, number>();
  const defs = new Writer();
  const defList: PartDef[] = [];
  for (const p of vessel.parts) {
    if (!defIndex.has(p.def)) {
      defIndex.set(p.def, defList.length);
      defList.push(p.def);
    }
  }
  defs.uint(defList.length);
  for (const d of defList) {
    defs.uint(st.ref(d.id));
    defs.uint(st.ref(partFingerprint(d)));
  }
  const crafts = writeCrafts(st, vessel.crafts, refs);
  const core = writeVesselCore(st, vessel);
  const parts = writeParts(st, vessel, defIndex);
  const carried = writeCarried(vessel.carried);
  // The identity, only when there is something to state: its strings come after every other block's in the table.
  const ident = identStated(vessel) ? writeIdent(st, vessel) : null;
  const flows = writeFlows(st, vessel);
  const strings = new Writer();
  strings.uint(st.list.length);
  for (const s of st.list) {
    const b = utf8Of(s);
    strings.uint(b.length);
    strings.bytes(b);
  }
  const out = new Writer();
  for (const [tag, block] of [
    [BLOCK_STRINGS, strings],
    [BLOCK_DEFS, defs],
    [BLOCK_CRAFTS, crafts],
    [BLOCK_VESSEL, core],
    [BLOCK_PARTS, parts],
    [BLOCK_CARRIED, carried],
  ] as const) {
    out.u8(tag);
    out.block(block);
  }
  const joins = writeJoins(vessel);
  if (joins !== null) {
    out.u8(BLOCK_JOINS);
    out.block(joins);
  }
  if (flows !== null) {
    out.u8(BLOCK_FLOWS);
    out.block(flows);
  }
  if (ident !== null) {
    out.u8(BLOCK_IDENT);
    out.block(ident);
  }
  if (labels) {
    out.u8(BLOCK_LABELS);
    out.block(writeLabels(vessel));
  }
  out.u8(BLOCK_END);
  return out.done();
}

export interface EncodeOptions {
  /** Hash of the definition library the blob is written under (the header says so; it is not part of the state hash). */
  defsHash: string;
  /** How each craft's vehicle is written. Default: by id and content hash. */
  refs?: VehicleRefSource;
  /**
   * Write the LABELS block (the names of the vessel and of its craft). Default true. The island codec writes
   * its vessels without it and carries the names in a section of its own that the island hash leaves out.
   */
  labels?: boolean;
}

/** The complete dynamic state of a vessel as bytes. */
export function encodeVessel(vessel: Vessel, options: EncodeOptions): Uint8Array {
  const body = writeBody(vessel, options.refs ?? REFS_BY_CONTENT, options.labels ?? true);
  const head = new Writer();
  for (const b of MAGIC) head.u8(b);
  head.u16(CODEC_VERSION);
  const hash = utf8Of(options.defsHash);
  head.uint(hash.length);
  head.bytes(hash);
  head.bytes(body);
  return head.done();
}

/**
 * Hash of the complete dynamic state of a vessel: the hash of its codec body without the LABELS block. Two
 * vessels with the same hash are the same state under the same simulation projection of the definitions;
 * they may be called differently.
 */
export function stateHash(vessel: Vessel, refs: VehicleRefSource = REFS_BY_CONTENT): string {
  return hashBytes(writeBody(vessel, refs, false));
}

// ------------------------------------------------------------------------------------------------ decode

export interface DecodeReport {
  /** The library hash the blob was written with. */
  defsHash: string;
  /** Block tags this build does not know (skipped, not read). */
  unknownBlocks: number[];
  /** Craft whose library vehicle has another content hash now than when the blob was written. */
  vehicleChanged: { craftId: string; vehicleId: string; written: string; current: string }[];
}

export interface DecodeOptions {
  resolver: DefResolver;
}

const vecIn = (r: Reader): { x: number; y: number; z: number } => ({ x: r.f64(), y: r.f64(), z: r.f64() });
const quatIn = (r: Reader): { x: number; y: number; z: number; w: number } => ({ x: r.f64(), y: r.f64(), z: r.f64(), w: r.f64() });
const optStrIn = (r: Reader, strings: readonly string[]): string | null => {
  const i = r.uint();
  return i === 0 ? null : str(strings, i - 1);
};

function holdIn(r: Reader, strings: readonly string[]): Hold | null {
  const kind = enumOf(HOLDS, r.u8(), 'hold');
  if (kind === null) return null;
  const on = enumOf(FRAMES, r.u8(), 'frame');
  const name = (): string => str(strings, r.uint());
  let frame: FrameRef;
  if (on === 'part') {
    const [craft, part, joint] = [name(), name(), optStrIn(r, strings)];
    frame = joint === null ? { kind: on, craft, part } : { kind: on, craft, part, joint };
  } else frame = { kind: on, body: name() };
  const p = vecIn(r);
  const q = quatIn(r);
  const grip = r.bool() ? { n: vecIn(r), limit: r.f64() } : null;
  const key = (): PartKey => ({ craft: name(), part: name() });
  const berth = r.bool() ? { own: key(), host: key(), roll: r.f64(), gap: r.f64() } : null;
  return { kind, frame, p, q, grip, berth };
}

/** Read the header of a blob without decoding it: its version, the library hash it was written under, and where the body starts. */
export function readHeader(bytes: Uint8Array): { version: number; defsHash: string; bodyAt: number } {
  const r = new Reader(bytes);
  for (const b of MAGIC) if (r.left < 1 || r.u8() !== b) throw new VesselDecodeError('format', 'not a vessel blob (the magic bytes are missing)');
  const version = r.u16();
  const n = r.uint();
  const defsHash = utf8Decoder.decode(r.bytes(n));
  return { version, defsHash, bodyAt: r.at };
}

/**
 * Rebuild a vessel from bytes. Vehicles and parts are resolved through `options.resolver`; a part whose
 * definition has another fingerprint than the one the blob was written under makes the decode
 * fail naming it. Throws `VesselDecodeError`; never returns a vessel it could not read whole.
 */
export function decodeVessel(bytes: Uint8Array, options: DecodeOptions): { vessel: Vessel; report: DecodeReport } {
  const head = readHeader(bytes);
  if (head.version !== CODEC_VERSION) throw new VesselDecodeError('version', `the blob is of codec version ${head.version} and this build reads version ${CODEC_VERSION} only`);
  const report: DecodeReport = { defsHash: head.defsHash, unknownBlocks: [], vehicleChanged: [] };
  const blocks = new Map<number, Reader>();
  const r = new Reader(bytes, head.bodyAt);
  for (;;) {
    const tag = r.u8();
    if (tag === BLOCK_END) break;
    const block = r.block();
    if ((tag >= BLOCK_STRINGS && tag <= BLOCK_LABELS) || tag === BLOCK_JOINS || tag === BLOCK_FLOWS || tag === BLOCK_IDENT) blocks.set(tag, block);
    else report.unknownBlocks.push(tag);
  }
  const need = (tag: number, name: string): Reader => {
    const b = blocks.get(tag);
    if (!b) throw new VesselDecodeError('format', `the ${name} block is missing`);
    return b;
  };

  // Strings.
  const sr = need(BLOCK_STRINGS, 'strings');
  const strings: string[] = [];
  for (let n = sr.uint(), i = 0; i < n; i++) strings.push(utf8Decoder.decode(sr.bytes(sr.uint())));

  // Part definitions in use, with the fingerprint each was written under.
  const dr = need(BLOCK_DEFS, 'definitions');
  const written: { id: string; fingerprint: string; def: PartDef }[] = [];
  for (let n = dr.uint(), i = 0; i < n; i++) {
    const id = str(strings, dr.uint());
    const fingerprint = str(strings, dr.uint());
    const def = options.resolver.part(id);
    if (!def) throw new VesselDecodeError('part', `part definition "${id}" is not known`);
    written.push({ id, fingerprint, def });
  }

  // Craft.
  const cr = need(BLOCK_CRAFTS, 'craft');
  const crafts: CraftRuntime[] = [];
  for (let n = cr.uint(), i = 0; i < n; i++) {
    const craftId = str(strings, cr.uint());
    const parentCraft = optStrIn(cr, strings);
    const root = str(strings, cr.uint());
    const kind = cr.u8();
    let vehicle: VehicleDef;
    if (kind === 0) {
      const id = str(strings, cr.uint());
      const hash = str(strings, cr.uint());
      const found = options.resolver.vehicle({ kind: 'library', id, hash });
      if (!found) throw new VesselDecodeError('vehicle', `craft "${craftId}": vehicle "${id}" (content ${hash}) is not known`);
      vehicle = found;
      const current = vehicleHash(found);
      if (current !== hash) report.vehicleChanged.push({ craftId, vehicleId: id, written: hash, current });
    } else if (kind === 1) {
      vehicle = embeddedDesign(utf8Decoder.decode(cr.bytes(cr.uint())), craftId);
    } else throw new VesselDecodeError('format', `craft "${craftId}": unknown vehicle reference kind ${kind}`);
    const c = createCraft(vehicle, { craftId });
    // The stage words of the craft's vehicle, from the part definitions the resolver has (not state).
    rememberStages(vehicle, (id) => options.resolver.part(id));
    c.parent = parentCraft;
    c.root = root;
    c.ownerId = optStrIn(cr, strings);
    c.joinedTick = cr.num();
    c.nextStage = cr.uint();
    c.stageLockout = cr.num();
    c.sinceStaging = cr.num();
    c.policy = { lendAttitude: cr.bool(), lendEngines: cr.bool(), lendPropellant: cr.bool(), helm: readPlain(cr, strings) as CraftRuntime['policy']['helm'] };
    for (let k = cr.uint(), j = 0; j < k; j++) {
      const timeLeft = cr.num();
      const stageIndex = cr.int();
      c.pending.push({ timeLeft, stageIndex, action: readPlain(cr, strings) as PendingAction['action'] });
    }
    crafts.push(c);
  }
  if (crafts.length === 0) throw new VesselDecodeError('format', 'a vessel has at least one craft');

  // Vessel-level state.
  const vr = need(BLOCK_VESSEL, 'vessel');
  const vesselId = str(strings, vr.uint());
  const v = emptyVessel(vesselId, crafts[0]!.name, crafts[0]!);
  v.crafts = crafts;
  // (The unused slot.)
  optStrIn(vr, strings);
  v.helm = { craft: vr.uint(), controlPart: vr.uint() };
  for (let n = vr.uint(), i = 0; i < n; i++) v.links.push({ a: vr.uint(), b: vr.uint(), roll: vr.num(), join: 'mated', gap: 0 });
  v.r = vecIn(vr);
  v.v = vecIn(vr);
  v.q = quatIn(vr);
  v.w = vecIn(vr);
  v.age = vr.num();
  v.stepCount = vr.num();
  const s = v.sas;
  s.enabled = vr.bool();
  const mode = str(strings, vr.uint());
  if (!([...SAS_MODES, ...SAS_TARGET_MODES] as readonly string[]).includes(mode)) throw new VesselDecodeError('format', `unknown SAS mode "${mode}"`);
  s.mode = mode as typeof s.mode;
  s.holdDir = vr.bool() ? vecIn(vr) : null;
  s.target = quatIn(vr);
  s.hasTarget = vr.bool();
  for (let i = 0; i < 3; i++) {
    s.inputActive[i] = vr.bool();
    s.releaseTimer[i] = vr.num();
    s.hold[i] = vr.num();
    s.integral[i] = vr.num();
    s.externalTorque[i] = vr.num();
  }
  v.rcsEnabled = vr.bool();
  v.fineControl = vr.bool();
  v.lightsOn = vr.bool();
  v.throttle = vr.num();
  v.appliedControls = { pitch: vr.num(), yaw: vr.num(), roll: vr.num(), translate: { x: vr.num(), y: vr.num(), z: vr.num() }, throttle: vr.num() };
  v.hold = holdIn(vr, strings);
  v.surface = enumOf(SURFACES, vr.u8(), 'surface state');
  v.mp.mass = vr.f64();
  v.mp.com = vecIn(vr);
  for (let i = 0; i < 6; i++) v.mp.i[i] = vr.f64();
  for (let i = 0; i < 6; i++) v.mp.inv[i] = vr.f64();
  const a = v.aero;
  a.q = vr.num();
  a.mach = vr.num();
  a.aoa = vr.num();
  a.density = vr.num();
  a.pressure = vr.num();
  a.temperature = vr.num();
  a.airVelocity = vecIn(vr);
  a.heatFlux = vr.num();
  a.plasmaIntensity = vr.num();
  a.liftDirVes = vr.bool() ? vecIn(vr) : null;
  a.force = vecIn(vr);
  a.torque = vecIn(vr);
  v.thrust = vr.num();
  for (let i = 0; i < 3; i++) v.authority[i] = vr.num();
  v.gLoad = vr.num();
  v.properAccel = vecIn(vr);
  v.gDose = vr.num();
  v.crewAlive = vr.bool();
  v.sun = { dir: vecIn(vr), visibility: vr.num() };
  v.contact = { anyContact: vr.bool(), maxForce: vr.num(), waterSubmersion: vr.num() };
  v.groundClearance = vr.num();
  v.restTimer = vr.num();
  v.splashTimer = vr.num();
  v.airborneTime = vr.num();
  v.inWater = vr.bool();
  v.destroyed = vr.bool();
  if (vr.left !== 0) throw new VesselDecodeError('block', `the vessel block has ${vr.left} bytes this version does not read`);

  // Parts.
  const pr = need(BLOCK_PARTS, 'parts');
  for (let n = pr.uint(), i = 0; i < n; i++) {
    const rec = pr.block();
    const instanceId = str(strings, rec.uint());
    const w = written[rec.uint()];
    if (!w) throw new VesselDecodeError('format', `part "${instanceId}": its definition is not in the table`);
    const craft = rec.uint();
    const parent = rec.uint() - 1;
    const stageGroup = str(strings, rec.uint());
    const pos = vecIn(rec);
    const rot = rec.bool() ? { x: 0, y: 0, z: 0, w: 1 } : quatIn(rec);
    const resBlock = rec.block();
    const resources: SavedPart['resources'] = [];
    for (let k = resBlock.uint(), j = 0; j < k; j++) resources.push({ resource: str(strings, resBlock.uint()), amount: resBlock.num() });
    if (resBlock.left !== 0) throw new VesselDecodeError('block', `part "${instanceId}": the resource block has ${resBlock.left} bytes this version does not read`);
    const temps: number[] = [];
    for (let k = rec.uint(), j = 0; j < k; j++) temps.push(rec.num());
    const shielded = rec.bool();
    const panel = rec.bool() ? { index: rec.uint(), count: rec.uint() } : null;
    const stress = rec.num();
    const wear = rec.num();
    let command: PartRuntime['command'] = null;
    if (rec.bool()) {
      // Saved: who sits where and their g dose; the rest is read from the definitions.
      const seats: string[] = [];
      for (let k = rec.uint(), j = 0; j < k; j++) seats.push(str(strings, rec.uint()));
      const gDose = rec.num();
      command = commandFromSaved(crafts[craft]!.vehicle, instanceId, w.def, seats, gDose);
    }
    const modules = rec.block();
    const stations = readStationBytes(rec, { text: () => str(strings, rec.uint()), plain: () => readPlain(rec, strings) });
    if (rec.left !== 0) throw new VesselDecodeError('block', `part "${instanceId}": the part record has ${rec.left} bytes this version does not read`);
    if (!crafts[craft]) throw new VesselDecodeError('format', `part "${instanceId}": craft ${craft} does not exist`);

    const current = partFingerprint(w.def);
    if (w.fingerprint !== current) throw new VesselDecodeError('fingerprint', `part "${instanceId}": definition "${w.id}" was ${w.fingerprint} when this was written and is ${current} now`);
    v.parts.push(partFromSaved({ instanceId, resources, temps }, modules, strings, w.def, { craft, parent, stageGroup, pos, rot, shielded, panel, stress, wear, command }));
    if (stations !== undefined) v.parts[i]!.stations = stations;
  }
  nameStations(v);
  if (pr.left !== 0) throw new VesselDecodeError('block', `the parts block has ${pr.left} bytes this version does not read`);
  if (v.helm.craft >= crafts.length || (v.parts.length > 0 && v.helm.controlPart >= v.parts.length)) throw new VesselDecodeError('format', 'the helm names a craft or a part the vessel does not have');
  // The part forest: every parent is a part of the vessel and of the same craft, and no part is its own ancestor.
  for (let i = 0; i < v.parts.length; i++) {
    const p = v.parts[i]!;
    if (p.parent < -1 || p.parent >= v.parts.length || p.parent === i) throw new VesselDecodeError('format', `part "${p.instanceId}": its parent index ${p.parent} is not a part of the vessel`);
    if (p.parent >= 0 && v.parts[p.parent]!.craft !== p.craft) throw new VesselDecodeError('format', `part "${p.instanceId}": its parent belongs to another craft (craft are joined by links, never by parent pointers)`);
    let at = p.parent;
    for (let hops = 0; at >= 0; hops++) {
      if (hops > v.parts.length) throw new VesselDecodeError('format', `part "${p.instanceId}": its parents form a loop`);
      at = v.parts[at]!.parent;
    }
  }
  // The names: display strings, outside the hashed blocks. A blob without the block is named by its definitions.
  const lr = blocks.get(BLOCK_LABELS);
  if (lr) {
    const text = (): string => utf8Decoder.decode(lr.bytes(lr.uint()));
    v.name = text();
    const n = lr.uint();
    if (n !== crafts.length) throw new VesselDecodeError('format', `the labels block names ${n} craft and the vessel has ${crafts.length}`);
    for (const c of crafts) c.name = text();
    if (lr.left !== 0) throw new VesselDecodeError('block', `the labels block has ${lr.left} bytes this version does not read`);
  }
  for (const l of v.links) if (l.a >= v.parts.length || l.b >= v.parts.length) throw new VesselDecodeError('format', 'a dock link names a part the vessel does not have');

  // Carried state.
  const kr = need(BLOCK_CARRIED, 'carried');
  v.carried = readCarried(kr);
  const jr = blocks.get(BLOCK_JOINS);
  if (jr) readJoins(jr, v);
  const fr = blocks.get(BLOCK_FLOWS);
  if (fr) readFlows(fr, strings, v);
  const ir = blocks.get(BLOCK_IDENT);
  if (ir) readIdent(ir, strings, v);
  v.struct = null;
  return { vessel: v, report };
}

/** The IDENT block (`writeIdent`): one vessel, one body - a default stated, an index out of order or out of range, or a block that states nothing, is refused. */
function readIdent(r: Reader, strings: readonly string[], v: Vessel): void {
  const bad = (why: string): never => {
    throw new VesselDecodeError('format', `the identity block ${why}`);
  };
  const nc = r.uint();
  let last = -1;
  for (let k = 0; k < nc; k++) {
    const i = r.uint();
    if (i <= last || i >= v.crafts.length) bad(`names craft ${i} out of order or out of range`);
    last = i;
    const c = v.crafts[i]!;
    const solo = str(strings, r.uint());
    if (solo === singleCraftVesselId(c)) bad(`states the solo id of craft "${c.craftId}" that its place says ("${solo}")`);
    c.solo = solo;
  }
  const np = r.uint();
  last = -1;
  for (let k = 0; k < np; k++) {
    const i = r.uint();
    if (i <= last || i >= v.parts.length) bad(`names part ${i} out of order or out of range`);
    last = i;
    const p = v.parts[i]!;
    const craft = v.crafts[p.craft]!;
    const flags = r.u8();
    if (flags < 1 || flags > 3) bad(`states ${flags} of part "${p.instanceId}" (1 the origin, 2 the count, 3 both)`);
    if (flags & 1) {
      const oc = str(strings, r.uint());
      const on = str(strings, r.uint());
      if (oc === launchedCraftId(craft.craftId) && on === p.instanceId) bad(`states the origin of part "${p.instanceId}" that its place says`);
      p.originCraft = oc;
      p.originName = on;
    }
    if (flags & 2) {
      const g = r.uint();
      if (g === defaultRooted(craft, p)) bad(`states the count of part "${p.instanceId}" that its place says (${g})`);
      p.rooted = g;
    }
  }
  if (nc === 0 && np === 0) bad('states nothing');
  if (r.left !== 0) throw new VesselDecodeError('block', `the identity block has ${r.left} bytes this version does not read`);
}

function readCarried(r: Reader): CarriedState | null {
  if (!r.bool()) return null;
  const c: CarriedState = { probes: [], buoyWet: [], wake: [] };
  const n = r.uint();
  for (let i = 0; i < n; i++) c.probes.push({ inContact: false, wet: false, hasAnchor: false, ax: 0, ay: 0, az: 0 });
  const sets: ((p: CarriedState['probes'][number], on: boolean) => void)[] = [(p, on) => (p.inContact = on), (p, on) => (p.wet = on), (p, on) => (p.hasAnchor = on)];
  for (const set of sets) {
    for (let i = 0; i < n; i += 8) {
      const b = r.u8();
      for (let k = 0; k < 8 && i + k < n; k++) set(c.probes[i + k]!, (b & (1 << k)) !== 0);
    }
  }
  for (const p of c.probes) {
    if (!p.hasAnchor) continue;
    p.ax = r.f64();
    p.ay = r.f64();
    p.az = r.f64();
  }
  for (let k = r.uint(), i = 0; i < k; i++) c.buoyWet.push(r.bool());
  for (let k = r.uint(), i = 0; i < k; i++) c.wake.push(r.num());
  if (r.left !== 0) throw new VesselDecodeError('block', `the carried block has ${r.left} bytes this version does not read`);
  return c;
}

/**
 * The command record of a part from its saved state (the seats of its crew, their g dose) and the
 * definitions: the cockpit, the cameras, the remote flag and the crew's names are what the vehicle and the
 * part's definition say now (`commandRuntime`, as at assembly).
 */
function commandFromSaved(vehicle: VehicleDef, instanceId: string, def: PartDef, seats: readonly string[], gDose: number): CommandRuntime {
  const module = def.modules.findIndex((m) => m.type === 'command');
  const md = def.modules[module];
  if (!md || md.type !== 'command') throw new VesselDecodeError('block', `part "${instanceId}": a command record on a part whose definition "${def.id}" has no command module`);
  const command = commandRuntime(vehicle, instanceId, md, module);
  command.crew = seats.map((seat) => ({ seat, name: vehicle.crew.find((c) => c.seat === seat)?.name ?? '' }));
  command.gDose = gDose;
  return command;
}

interface SavedPart {
  instanceId: string;
  /** Resource amounts, kg, in the order of the definition's tanks. */
  resources: { resource: string; amount: number }[];
  /** Temperature of each thermal surface, K. */
  temps: number[];
}

/** Build the runtime part from its saved state; any misfit with the definition is refused. */
function partFromSaved(
  saved: SavedPart,
  modules: Reader,
  strings: readonly string[],
  def: PartDef,
  rest: { craft: number; parent: number; stageGroup: string; pos: PartRuntime['pos']; rot: PartRuntime['rot']; shielded: boolean; panel: PartRuntime['panel']; stress: number; wear: number; command: PartRuntime['command'] },
): PartRuntime {
  const p = createPart(saved.instanceId, def, rest.stageGroup);
  const where = `part "${saved.instanceId}" (${def.id})`;
  const tanks = def.resources ?? [];
  if (saved.resources.length !== tanks.length || saved.resources.some((x, k) => x.resource !== tanks[k]!.resource)) {
    throw new VesselDecodeError('block', `${where}: the resource block holds [${saved.resources.map((x) => x.resource).join(', ')}], the definition has [${tanks.map((x) => x.resource).join(', ')}]`);
  }
  p.resources = saved.resources.map((x) => x.amount);
  if (saved.temps.length !== def.thermal.surfaces.length) throw new VesselDecodeError('block', `${where}: ${saved.temps.length} surface temperatures, the definition has ${def.thermal.surfaces.length} surfaces`);
  p.temps = saved.temps.slice();
  const misfit = (why: string): never => {
    throw new VesselDecodeError('block', `${where}: the block of its modules ${why}`);
  };
  const count = modules.uint();
  if (count !== def.modules.length) misfit(`holds ${count}, the definition has ${def.modules.length}`);
  const layouts = layoutsOf(def);
  layouts.forEach((layout, m) => {
    const wrong = readFields(modules, (i) => str(strings, i), layout, p.modules[m]!, p.rt[m]!);
    if (wrong !== null) misfit(`does not fit its "${def.modules[m]!.type}": ${wrong}`);
  });
  const flag = readFlags(modules);
  layouts.forEach((layout, m) => readFlagFields(flag, layout, p.modules[m]!, p.rt[m]!));
  if (modules.left !== 0) misfit(`has ${modules.left} bytes its definition does not read`);
  p.craft = rest.craft;
  p.parent = rest.parent;
  p.pos = rest.pos;
  p.rot = rest.rot;
  p.shielded = rest.shielded;
  p.panel = rest.panel;
  p.stress = rest.stress;
  p.wear = rest.wear;
  p.command = rest.command;
  return p;
}
