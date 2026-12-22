/**
 * The vessel codec (docs/ARCHITECTURE.md 7.2): the complete dynamic state of a vessel as bytes, exact in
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
 * state), PARTS (each part a length-prefixed record whose resource block and module blocks are
 * length-prefixed in turn), CARRIED (contact, wetness and wake state), LABELS (the names of the vessel and
 * of its craft: carried, never hashed). A block this build does not know is reported and skipped,
 * never mis-read. A module or resource block whose content does not fit the part's definition is an error
 * unless the migration registry (./migrations) holds the way from the fingerprint the blob was written
 * under to the current one.
 *
 * Definitions never travel by index into a library: vehicles and parts are resolved through an injected
 * `DefResolver`.
 *
 * The STATE HASH is the hash of the body WITHOUT the LABELS block: it does not depend on `defsHash` (a
 * change of an unrelated definition does not move it), only on what the vessel is and on the SIMULATION
 * PROJECTION of the definitions its parts and craft use (src/core/defs/simProjection.ts).
 *
 * WHAT IS NOT IN THE HASH, since version 4 (lead decision of 2026-11-12, made at the tighten step after
 * sub-wave 3.2): the presentation fields of a definition. A vehicle is referenced by the hash of its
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
import { cloneModuleState, commandRuntime, createCraft, createModuleRt, createModuleState, createPart, emptyVessel } from './assemble';
import { defaultRooted, endedRecordsOf, identStated, originOf, readBefore, rootedOf, type PartOrigin } from './ident';
import { launchedCraftId, pieceCraftId, singleCraftVesselId } from './ids';
import { computeMassProps } from './massProps';
import { MIGRATIONS, type MigrationRegistry, type SavedModule, type SavedPart } from './migrations';
import { LEGACY_PART_FINGERPRINTS, LEGACY_VEHICLE_HASHES } from './migrations/legacyV3';
import type { CarriedState, CommandRuntime, CraftRuntime, EndedRecord, HoldKind, ModuleRt, PartRuntime, PendingAction, SurfaceState, Vessel } from './types';

/**
 * Version this build writes.
 *   1  the carried probe states as one flag byte per probe;
 *   2  the carried probe states as three bit sets;
 *   3  a craft carries its lineage (parent craft id) and the instance id of its root part; the vessel
 *      carries its sun sample; a command part carries its crew's g dose; the keys of every plain object
 *      (module states, command data, queued actions) are written in sorted order, so the bytes do not
 *      depend on the order in which code happened to set the fields.
 *   4  (the tighten step after sub-wave 3.2, 2026-11-24) presentation fields leave the hashed state: a
 *      vehicle reference carries the hash of the vehicle's SIMULATION PROJECTION and a part definition the
 *      fingerprint of its own (src/core/defs/simProjection.ts), where versions 1 to 3 hashed the whole
 *      vehicle and the whole module definitions; a command part's record is the seats of its crew and
 *      their g dose (versions 1 to 3 wrote the names, the cockpit id, the camera seat and the sensor mount
 *      that the assembler had copied from the definitions); the names of the vessel and of its craft are in
 *      the LABELS block and no longer in the CRAFTS and VESSEL blocks.
 *      READING 1 TO 3: a hash or a fingerprint of the old kind is brought to the new kind through the table
 *      recorded at this step (./migrations/legacyV3.ts), so a blob written before it reads without a
 *      migration whatever presentation field changes afterwards; what a command record copied from the
 *      definitions is dropped and read from the definitions, as for version 4.
 *   5  (contact-docking builder 16, 2026-12-08; way 2 of docs/handoff/contact-docking.md 17.3c, the lead's decision)
 *      THE ENDED IDS: the ids a weld had ended that the vessel could derive again, in a block of their own (ENDED, after
 *      CARRIED) written only when there were any.
 *   6  (contact-docking builder 22, 2026-12-08; request contact-docking-14, the design approved by the lead: VESSEL AND
 *      CRAFT IDS UNIQUE BY CONSTRUCTION, ./ident.ts) THE IDENTITY: every part's ORIGIN and COUNT, every craft's SOLO id,
 *      where each is not what its place says, in ONE OPTIONAL BLOCK (IDENT, after CARRIED; its strings interned after
 *      every other block's) WRITTEN ONLY WHEN IT STATES SOMETHING: a vessel none of whose parts passed through a weld
 *      has none, and its body is version 4's to the byte (so is its state hash). The ENDED block is not written; a
 *      version-6 blob that holds one is refused. THE BLOCK: a count, then for each craft that states (ascending
 *      index) its index and its solo id; a count, then for each part that states (ascending index) its index, one byte
 *      (1 the origin, 2 the count, 3 both), the origin as two strings (craft, name), the count. Refused: a default
 *      stated, an index out of order or out of range, a block that states nothing.
 *      READING 1 TO 5 (./ident.ts `readBefore`): a craft's solo id is the vessel's own where it is of one craft; the
 *      ENDED records of version 5 raise the counts of the parts they name (one that names no part aboard is dropped and
 *      named: `DecodeReport.endedDropped`); a piece whose id states a generation has rooted that many. WRITTEN IN
 *      VERSION 5: the counts as ENDED records (`endedRecordsOf`), for a vessel that states no origin and no solo id but
 *      its own id where it is of one craft (any other is refused); IN VERSIONS 1 TO 4: a vessel that states nothing.
 * Versions 1 and 2 were written by earlier states of THIS build during the package that introduced the
 * codec; no released build wrote them. Reading them proves the version dispatch and the conversions below
 * (a piece that carried a copy of its parent's craft record becomes a craft of its own), not compatibility
 * with a blob in the field.
 */
export const CODEC_VERSION = 6;
/** Versions this build reads. */
export const CODEC_VERSIONS_READ: readonly number[] = [1, 2, 3, 4, 5, 6];

const MAGIC = [0x46, 0x53, 0x50, 0x56];

const BLOCK_END = 0;
const BLOCK_STRINGS = 1;
const BLOCK_DEFS = 2;
const BLOCK_CRAFTS = 3;
const BLOCK_VESSEL = 4;
const BLOCK_PARTS = 5;
const BLOCK_CARRIED = 6;
/** Names of the vessel and of its craft (version 4): in the blob, not in the state hash. */
const BLOCK_LABELS = 7;
/** The ended ids a vessel of version 5 kept (read into the counts of its parts; written in version 5 from them). */
const BLOCK_ENDED = 8;
/** The identity a vessel states (version 6; ./ident.ts): in the state hash; absent when it states nothing. */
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
 * The UTF-8 of a string of a blob's tables, encoded ONCE (request island-core-12: a quarter of the time of a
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
 * PROJECTION of the definition (src/core/defs/simProjection.ts). A change of its modules' simulated fields,
 * its resources or its mass is a new fingerprint (and needs an entry in the migration registry); a change
 * of its looks, bounds, aerodynamics, cockpit, cameras, plume or sound is not.
 */
export function partFingerprint(def: PartDef): string {
  let f = fingerprints.get(def);
  if (f === undefined) {
    f = contentHash(partSimProjection(def));
    fingerprints.set(def, f);
  }
  return f;
}

const legacyFingerprints = new WeakMap<PartDef, string>();
/** The fingerprint of codec versions 1 to 3: over the whole module definitions, presentation fields included. */
export function legacyPartFingerprint(def: PartDef): string {
  let f = legacyFingerprints.get(def);
  if (f === undefined) {
    f = contentHash({ dryMass: def.dryMass, resources: def.resources ?? [], modules: def.modules, thermalSurfaces: def.thermal.surfaces.length });
    legacyFingerprints.set(def, f);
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

/** The vehicle hash of codec versions 1 to 3: over the whole definition. */
export function legacyVehicleHash(vehicle: VehicleDef): string {
  return contentHash(vehicle);
}

/**
 * A fingerprint read from a blob of version 1 to 3, as the fingerprint of today's kind: through the table
 * recorded at the version step; or, for a definition the table does not hold (one written since), the
 * present fingerprint when the definition is, field for field, what the blob was written under. Anything
 * else stays what it was and is the registry's to bring forward, or a refusal.
 */
function fingerprintOfLegacy(def: PartDef, written: string): string {
  const recorded = LEGACY_PART_FINGERPRINTS[def.id]?.[written];
  if (recorded !== undefined) return recorded;
  return written === legacyPartFingerprint(def) ? partFingerprint(def) : written;
}

/** The same for a vehicle hash. */
function vehicleHashOfLegacy(vehicle: VehicleDef, written: string): string {
  const recorded = LEGACY_VEHICLE_HASHES[written];
  if (recorded !== undefined) return recorded;
  return written === legacyVehicleHash(vehicle) ? vehicleHash(vehicle) : written;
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
    part: (defId) => defs.parts[defId] ?? null,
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
  /** Write the keys of plain objects in sorted order (version 3 on). */
  sorted = false;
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

/** Plain data (numbers, booleans, strings, null, arrays, objects) in a self-describing form: keys by string reference, in the order of the object. */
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
    const keys = Object.keys(o).filter((k) => o[k] !== undefined);
    if (st.sorted) keys.sort();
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

/**
 * True when `x` has the shape of `model`: the same keys with values of the same kind, arrays of the same length.
 * A member that is NULL in the model (a fresh state's: a docking port's `peer`, which names the port it is
 * captured by or docked to once it is) says nothing of the shape it has when it is set: null, a number, a
 * string or a plain object fit it (request contact-docking-1: a docked port's peer made every docked assembly
 * undecodable).
 */
function sameShape(model: unknown, x: unknown): boolean {
  if (model === null) return x === null || typeof x === 'number' || typeof x === 'string' || (typeof x === 'object' && !Array.isArray(x));
  if (x === null) return typeof model === 'number';
  if (Array.isArray(model)) return Array.isArray(x) && x.length === model.length && model.every((m, i) => sameShape(m, x[i]));
  if (typeof model === 'object') {
    if (typeof x !== 'object' || Array.isArray(x)) return false;
    const a = Object.keys(model as object);
    const b = Object.keys(x as object);
    return a.length === b.length && a.every((k) => k in (x as object) && sameShape((model as Record<string, unknown>)[k], (x as Record<string, unknown>)[k]));
  }
  return typeof model === typeof x;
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

/**
 * A vessel written before version 3 brought to the present model:
 *  - a craft without lineage: the craft of a vessel that does not hold its vehicle's root part was a piece
 *    that carried a copy of its parent's record under the parent's id; it becomes a craft of its own (the
 *    id a piece gets now, the parent recorded, its first part its root);
 *  - the g dose was the vessel's: every live crewed command part takes it.
 */
function upgradeBeforeLineage(v: Vessel): void {
  for (let ci = 0; ci < v.crafts.length; ci++) {
    const c = v.crafts[ci]!;
    const own = v.parts.filter((p) => p.craft === ci);
    if (own.length === 0 || own.some((p) => p.instanceId === c.root)) continue;
    const first = own[0]!;
    c.parent = c.craftId;
    c.craftId = pieceCraftId(c.craftId, first.instanceId);
    c.root = first.instanceId;
  }
  for (const p of v.parts) {
    const c = p.command;
    if (!c) continue;
    const m = p.modules[c.module];
    c.gDose = m && m.type === 'command' && m.crew > 0 && m.crewAlive ? v.gDose : 0;
  }
}

// ------------------------------------------------------------------------------------------------ encode

const HOLDS: readonly (HoldKind | null)[] = [null, 'clamps', 'ground', 'asleep'];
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

function writeCrafts(st: Strings, crafts: readonly CraftRuntime[], refs: VehicleRefSource, version: number): Writer {
  const w = new Writer();
  w.uint(crafts.length);
  for (const c of crafts) {
    w.uint(st.ref(c.craftId));
    if (version >= 3) {
      optStr(w, st, c.parent);
      w.uint(st.ref(c.root));
    }
    const ref = refs.refOf(c.vehicle);
    if (ref.kind === 'library') {
      w.u8(0);
      w.uint(st.ref(ref.id));
      // Versions 1 to 3 name the vehicle by the hash of the whole definition.
      w.uint(st.ref(version >= 4 ? ref.hash : legacyVehicleHash(c.vehicle)));
    } else {
      w.u8(1);
      const json = utf8.encode(canonicalJson(ref.design));
      w.uint(json.length);
      w.bytes(json);
    }
    optStr(w, st, c.ownerId);
    if (version < 4) w.uint(st.ref(c.name));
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

function writeVesselCore(st: Strings, v: Vessel, version: number): Writer {
  const w = new Writer();
  w.uint(st.ref(v.id));
  if (version < 4) w.uint(st.ref(v.name));
  // THE HELM's ACCOUNT LEFT THE STATE (review 4's N4: who is at the helm is the island's, `IslandMember.pilot`): its slot stays
  // in this layout, written as none, until the codec's next version - a vessel's bytes are what they were wherever it was none.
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
  w.u8(HOLDS.indexOf(v.hold));
  w.bool(v.anchor !== null);
  if (v.anchor) {
    vec(w, v.anchor.rFixed);
    quatOut(w, v.anchor.qFixed);
  }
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
  if (version >= 3) {
    vec(w, v.sun.dir);
    w.num(v.sun.visibility);
  }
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

function writeParts(st: Strings, v: Vessel, defIndex: Map<PartDef, number>, version: number): Writer {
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
    rec.bool(p.command !== null);
    if (p.command) {
      if (version >= 4) {
        // Who sits where, and their g dose: the state of a command part. The rest is the definitions'.
        rec.uint(p.command.crew.length);
        for (const c of p.command.crew) rec.uint(st.ref(c.seat));
        rec.num(p.command.gDose);
      } else writePlain(rec, st, p.command);
    }
    rec.uint(p.modules.length);
    for (let m = 0; m < p.modules.length; m++) {
      const block = new Writer();
      writePlain(block, st, p.modules[m]);
      writePlain(block, st, p.rt[m]);
      rec.uint(st.ref(p.modules[m]!.type));
      rec.block(block);
    }
    w.block(rec);
  }
  return w;
}

function writeCarried(c: CarriedState | null, version: number): Writer {
  const w = new Writer();
  w.bool(c !== null);
  if (!c) return w;
  w.uint(c.probes.length);
  if (version === 1) {
    for (const p of c.probes) {
      w.u8((p.inContact ? 1 : 0) | (p.wet ? 2 : 0) | (p.hasAnchor ? 4 : 0));
      if (p.hasAnchor) {
        w.f64(p.ax);
        w.f64(p.ay);
        w.f64(p.az);
      }
    }
  } else {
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
 * The IDENT block (version 6; ./ident.ts): the solo id of every craft and the origin and count of every part THAT ARE NOT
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

/**
 * The body of a blob (everything after the header) in a given layout version. `labels`: with the LABELS
 * block (a blob) or without it (what the state hash is taken of); versions 1 to 3 have the names inside.
 */
function writeBody(vessel: Vessel, refs: VehicleRefSource, version: number, labels: boolean): Uint8Array {
  const st = new Strings();
  st.sorted = version >= 3;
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
    defs.uint(st.ref(version >= 4 ? partFingerprint(d) : legacyPartFingerprint(d)));
  }
  const crafts = writeCrafts(st, vessel.crafts, refs, version);
  const core = writeVesselCore(st, vessel, version);
  const parts = writeParts(st, vessel, defIndex, version);
  const carried = writeCarried(vessel.carried, version);
  // THE IDENTITY (version 6) or, in version 5, the counts as ENDED records, only when there is something to state: their
  // strings come after every other block's in the table.
  let ended: Writer | null = null;
  let ident: Writer | null = null;
  if (version >= 6 && identStated(vessel)) ident = writeIdent(st, vessel);
  else if (version === 5) {
    const records = endedRecordsOf(vessel);
    if (records.length > 0) {
      ended = new Writer();
      ended.uint(records.length);
      for (const e of records) {
        ended.uint(st.ref(e.lineage));
        ended.uint(st.ref(e.root));
        ended.uint(e.through);
      }
    }
  }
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
  if (ended !== null) {
    out.u8(BLOCK_ENDED);
    out.block(ended);
  }
  if (ident !== null) {
    out.u8(BLOCK_IDENT);
    out.block(ident);
  }
  if (labels && version >= 4) {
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
  /** Layout version to write (for the corpus of earlier versions). Default: CODEC_VERSION. */
  version?: number;
  /**
   * Write the LABELS block (the names of the vessel and of its craft). Default true. The island codec writes
   * its vessels without it and carries the names in a section of its own that the island hash leaves out.
   */
  labels?: boolean;
}

/**
 * What of a vessel's identity a version before 6 cannot state (null: nothing). Version 5 states the counts (as ENDED
 * records) and, of a vessel of one craft, the solo id that is its own id (read back by R3); versions 1 to 4 that solo id
 * alone. No version before 6 states an origin, nor a solo id that is not the vessel's own.
 */
function identBefore(v: Vessel, version: number): string | null {
  for (const p of v.parts) {
    const craft = v.crafts[p.craft]!;
    const o = originOf(v, p);
    if (o.craft !== launchedCraftId(craft.craftId) || o.name !== p.instanceId) return `states the origin of part "${p.instanceId}" (${o.craft}~${o.name})`;
    if (version < 5 && rootedOf(v, p) !== defaultRooted(craft, p)) return `states the count of part "${p.instanceId}"`;
  }
  for (const c of v.crafts) {
    if (c.solo === undefined || c.solo === singleCraftVesselId(c)) continue;
    if (v.crafts.length !== 1 || c.solo !== v.id) return `states the solo id "${c.solo}" of craft "${c.craftId}"`;
  }
  return null;
}

/** The complete dynamic state of a vessel as bytes. */
export function encodeVessel(vessel: Vessel, options: EncodeOptions): Uint8Array {
  const version = options.version ?? CODEC_VERSION;
  if (!CODEC_VERSIONS_READ.includes(version)) throw new Error(`vessel codec: cannot write version ${version}`);
  if (version < 6) {
    const why = identBefore(vessel, version);
    if (why !== null) throw new Error(`vessel codec: "${vessel.id}" ${why}, which version ${version} cannot state (it came with version 6)`);
  }
  const body = writeBody(vessel, options.refs ?? REFS_BY_CONTENT, version, options.labels ?? true);
  const head = new Writer();
  for (const b of MAGIC) head.u8(b);
  head.u16(version);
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
  return hashBytes(writeBody(vessel, refs, CODEC_VERSION, false));
}

// ------------------------------------------------------------------------------------------------ decode

export interface DecodeReport {
  /** Codec version and library hash the blob was written with. */
  version: number;
  defsHash: string;
  /** Block tags this build does not know (skipped, not read). */
  unknownBlocks: number[];
  /** Parts whose definition changed since the blob was written and that were brought forward by the registry. */
  migrated: { part: string; defId: string; from: string; to: string; steps: string[] }[];
  /** Craft whose library vehicle has another content hash now than when the blob was written. */
  vehicleChanged: { craftId: string; vehicleId: string; written: string; current: string }[];
  /** The ENDED records of a version-5 blob that named no part aboard (./ident.ts R4): dropped, nothing they guarded is lost (a part brings its own count). */
  endedDropped: EndedRecord[];
}

export interface DecodeOptions {
  resolver: DefResolver;
  /** Default: the registry of released migrations. */
  migrations?: MigrationRegistry;
}

const vecIn = (r: Reader): { x: number; y: number; z: number } => ({ x: r.f64(), y: r.f64(), z: r.f64() });
const quatIn = (r: Reader): { x: number; y: number; z: number; w: number } => ({ x: r.f64(), y: r.f64(), z: r.f64(), w: r.f64() });
const optStrIn = (r: Reader, strings: readonly string[]): string | null => {
  const i = r.uint();
  return i === 0 ? null : str(strings, i - 1);
};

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
 * definition has another fingerprint than the one the blob was written under goes through the migration
 * registry (resource amounts clamped to the new capacities, mass properties recomputed) or the decode
 * fails naming it. Throws `VesselDecodeError`; never returns a vessel it could not read whole.
 */
export function decodeVessel(bytes: Uint8Array, options: DecodeOptions): { vessel: Vessel; report: DecodeReport } {
  const head = readHeader(bytes);
  if (!CODEC_VERSIONS_READ.includes(head.version)) throw new VesselDecodeError('version', `codec version ${head.version} is not one this build reads (${CODEC_VERSIONS_READ.join(', ')})`);
  const report: DecodeReport = { version: head.version, defsHash: head.defsHash, unknownBlocks: [], migrated: [], vehicleChanged: [], endedDropped: [] };
  const blocks = new Map<number, Reader>();
  const r = new Reader(bytes, head.bodyAt);
  for (;;) {
    const tag = r.u8();
    if (tag === BLOCK_END) break;
    const block = r.block();
    if (tag === BLOCK_ENDED && head.version >= 6) throw new VesselDecodeError('format', `a blob of version ${head.version} holds an ENDED block (version 5's; version 6 states the counts in its IDENT block)`);
    if ((tag >= BLOCK_STRINGS && tag <= BLOCK_LABELS) || (tag === BLOCK_ENDED && head.version === 5) || (tag === BLOCK_IDENT && head.version >= 6)) blocks.set(tag, block);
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
    const writtenAs = str(strings, dr.uint());
    const def = options.resolver.part(id);
    if (!def) throw new VesselDecodeError('part', `part definition "${id}" is not known`);
    // A fingerprint of versions 1 to 3 is of the whole module definitions: read it as today's kind.
    const fingerprint = head.version >= 4 ? writtenAs : fingerprintOfLegacy(def, writtenAs);
    written.push({ id, fingerprint, def });
  }

  // Craft.
  const cr = need(BLOCK_CRAFTS, 'craft');
  const crafts: CraftRuntime[] = [];
  for (let n = cr.uint(), i = 0; i < n; i++) {
    const craftId = str(strings, cr.uint());
    const lineage = head.version >= 3 ? { parent: optStrIn(cr, strings), root: str(strings, cr.uint()) } : null;
    const kind = cr.u8();
    let vehicle: VehicleDef;
    if (kind === 0) {
      const id = str(strings, cr.uint());
      const hash = str(strings, cr.uint());
      const found = options.resolver.vehicle({ kind: 'library', id, hash });
      if (!found) throw new VesselDecodeError('vehicle', `craft "${craftId}": vehicle "${id}" (content ${hash}) is not known`);
      vehicle = found;
      const current = vehicleHash(found);
      // A hash of versions 1 to 3 is of the whole definition: compared as today's kind.
      if (current !== (head.version >= 4 ? hash : vehicleHashOfLegacy(found, hash))) report.vehicleChanged.push({ craftId, vehicleId: id, written: hash, current });
    } else if (kind === 1) {
      vehicle = embeddedDesign(utf8Decoder.decode(cr.bytes(cr.uint())), craftId);
    } else throw new VesselDecodeError('format', `craft "${craftId}": unknown vehicle reference kind ${kind}`);
    const c = createCraft(vehicle, { craftId });
    // The stage words of the craft's vehicle, from the part definitions the resolver has (not state).
    rememberStages(vehicle, (id) => options.resolver.part(id));
    if (lineage) {
      c.parent = lineage.parent;
      c.root = lineage.root;
    }
    c.ownerId = optStrIn(cr, strings);
    // From version 4 the name is in the LABELS block (read at the end); until it is read the craft is called as its vehicle.
    if (head.version < 4) c.name = str(strings, cr.uint());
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
  const v = emptyVessel(vesselId, head.version >= 4 ? crafts[0]!.name : str(strings, vr.uint()), crafts[0]!);
  v.crafts = crafts;
  // (The helm's account of before review 4's N4: read and dropped - who is at the helm is the island's.)
  optStrIn(vr, strings);
  v.helm = { craft: vr.uint(), controlPart: vr.uint() };
  for (let n = vr.uint(), i = 0; i < n; i++) v.links.push({ a: vr.uint(), b: vr.uint(), roll: vr.num() });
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
  v.hold = enumOf(HOLDS, vr.u8(), 'hold');
  v.anchor = vr.bool() ? { rFixed: vecIn(vr), qFixed: quatIn(vr) } : null;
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
  if (head.version >= 3) v.sun = { dir: vecIn(vr), visibility: vr.num() };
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
  const migrations = options.migrations ?? MIGRATIONS;
  let anyMigrated = false;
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
    let command: PartRuntime['command'] = null;
    if (rec.bool()) {
      // Saved: who sits where and their g dose. Versions 1 to 3 wrote the whole record, with what the
      // assembler had copied from the definitions; that part is read from the definitions now.
      let seats: string[];
      let gDose: number;
      if (head.version >= 4) {
        seats = [];
        for (let k = rec.uint(), j = 0; j < k; j++) seats.push(str(strings, rec.uint()));
        gDose = rec.num();
      } else {
        const old = readPlain(rec, strings) as { crew?: unknown; gDose?: unknown } | null;
        if (old === null || typeof old !== 'object' || !Array.isArray(old.crew)) throw new VesselDecodeError('block', `part "${instanceId}": its command record is not one this version reads`);
        seats = old.crew.map((c) => {
          const seat = (c as { seat?: unknown } | null)?.seat;
          if (typeof seat !== 'string') throw new VesselDecodeError('block', `part "${instanceId}": a crew entry of its command record names no seat`);
          return seat;
        });
        gDose = typeof old.gDose === 'number' ? old.gDose : 0;
      }
      command = commandFromSaved(crafts[craft]!.vehicle, instanceId, w.def, seats, gDose);
    }
    const modules: SavedModule[] = [];
    for (let k = rec.uint(), j = 0; j < k; j++) {
      const type = str(strings, rec.uint());
      const block = rec.block();
      const state = readPlain(block, strings) as Record<string, unknown>;
      const rt = readPlain(block, strings) as Record<string, unknown>;
      if (block.left !== 0) throw new VesselDecodeError('block', `part "${instanceId}": the block of module ${j} ("${type}") has ${block.left} bytes this version does not read`);
      modules.push({ type, state, rt });
    }
    if (rec.left !== 0) throw new VesselDecodeError('block', `part "${instanceId}": the part record has ${rec.left} bytes this version does not read`);
    if (!crafts[craft]) throw new VesselDecodeError('format', `part "${instanceId}": craft ${craft} does not exist`);

    // The saved state belongs to the fingerprint it was written under: bring it to the current definition.
    let saved: SavedPart = { instanceId, defId: w.id, fingerprint: w.fingerprint, resources, modules, temps };
    const current = partFingerprint(w.def);
    if (saved.fingerprint !== current) {
      const path = migrations.path(w.id, saved.fingerprint, current);
      if (!path) throw new VesselDecodeError('fingerprint', `part "${instanceId}": definition "${w.id}" was ${saved.fingerprint} when this was written and is ${current} now, and the migration registry holds no way from one to the other`);
      for (const step of path) saved = step.migrate(saved, w.def);
      saved = { ...saved, fingerprint: current };
      report.migrated.push({ part: instanceId, defId: w.id, from: w.fingerprint, to: current, steps: path.map((m) => m.describe) });
      anyMigrated = true;
    }
    v.parts.push(partFromSaved(saved, w.def, { craft, parent, stageGroup, pos, rot, shielded, panel, stress, command }));
  }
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
  if (head.version < 3) upgradeBeforeLineage(v);
  // The names (version 4): display strings, outside the hashed blocks. A blob without the block is named by its definitions.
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
  v.carried = readCarried(kr, head.version);
  if (head.version < 6) {
    // BYTES OF BEFORE (./ident.ts `readBefore`): the ended records of version 5 (absent: none) - each a lineage, a root and
    // the generation ended through, sorted and unique - raise the counts of the parts they name; with the solo id of a
    // vessel of one craft and the generation its own id states.
    const records: EndedRecord[] = [];
    const er = blocks.get(BLOCK_ENDED);
    if (er) {
      for (let n = er.uint(), i = 0; i < n; i++) {
        const e = { lineage: str(strings, er.uint()), root: str(strings, er.uint()), through: er.uint() };
        const last = records[records.length - 1];
        if (e.through < 1 || (last && (last.lineage > e.lineage || (last.lineage === e.lineage && last.root >= e.root)))) throw new VesselDecodeError('format', `the ended ids are not sorted, unique and of a generation from 1 ("${e.lineage}~${e.root}" through ${e.through})`);
        records.push(e);
      }
      if (er.left !== 0) throw new VesselDecodeError('block', `the ended block has ${er.left} bytes this version does not read`);
    }
    report.endedDropped = readBefore(v, records);
  } else {
    const ir = blocks.get(BLOCK_IDENT);
    if (ir) readIdent(ir, strings, v);
  }
  // A changed definition changes the mass: the saved mass properties no longer describe the vessel.
  if (anyMigrated) {
    computeMassProps(v);
    // The lists of the carried state follow the structure of the part set; a changed definition may have another.
    v.carried = null;
  }
  v.struct = null;
  return { vessel: v, report };
}

/** The IDENT block (version 6; `writeIdent`): one vessel, one body - a default stated, an index out of order or out of range, or a block that states nothing, is refused. */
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

function readCarried(r: Reader, version: number): CarriedState | null {
  if (!r.bool()) return null;
  const c: CarriedState = { probes: [], buoyWet: [], wake: [] };
  const n = r.uint();
  if (version === 1) {
    for (let i = 0; i < n; i++) {
      const f = r.u8();
      const hasAnchor = (f & 4) !== 0;
      c.probes.push({ inContact: (f & 1) !== 0, wet: (f & 2) !== 0, hasAnchor, ax: hasAnchor ? r.f64() : 0, ay: hasAnchor ? r.f64() : 0, az: hasAnchor ? r.f64() : 0 });
    }
  } else {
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

/** Build the runtime part from saved state that is at the current fingerprint of its definition; any misfit is a changed block. */
function partFromSaved(
  saved: SavedPart,
  def: PartDef,
  rest: { craft: number; parent: number; stageGroup: string; pos: PartRuntime['pos']; rot: PartRuntime['rot']; shielded: boolean; panel: PartRuntime['panel']; stress: number; command: PartRuntime['command'] },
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
  if (saved.modules.length !== def.modules.length) throw new VesselDecodeError('block', `${where}: ${saved.modules.length} module blocks, the definition has ${def.modules.length} modules`);
  for (let m = 0; m < def.modules.length; m++) {
    const md = def.modules[m]!;
    const sm = saved.modules[m]!;
    const state = createModuleState(md);
    const rt = createModuleRt(md);
    if (sm.type !== md.type || !sameShape(state, sm.state) || !sameShape(rt, sm.rt)) {
      throw new VesselDecodeError('block', `${where}: the block of module ${m} is a "${sm.type}" state that does not fit the definition's "${md.type}" module`);
    }
    p.modules[m] = cloneModuleState(Object.assign(state, sm.state));
    p.rt[m] = Object.assign(rt, sm.rt) as ModuleRt;
  }
  p.craft = rest.craft;
  p.parent = rest.parent;
  p.pos = rest.pos;
  p.rot = rest.rot;
  p.shielded = rest.shielded;
  p.panel = rest.panel;
  p.stress = rest.stress;
  p.command = rest.command;
  return p;
}
