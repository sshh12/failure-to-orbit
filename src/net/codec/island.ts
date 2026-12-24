/**
 * THE OWN ISLAND, by hand: samples up, keys, deltas and acknowledgements down, and what changes slowly. All integers are varints
 * unless named; "s" is a signed one.
 *
 *   input        n * 2 + presence; per sample seq, tick (the first whole, the tick as f64; then s from the last), station u8, the
 *                hand as counted bytes
 *   islandKey    island, tick f64, n; per member slot * 4 + thrusting * 2 + supported, then free: p 3 f64, v 3 f64 | supported:
 *                frame u8, p 3 f64, v 3 f32; q 4 f32, w 3 f32, [felt acceleration 3 f32], stations
 *   islandDelta  island * 2 + wide, tick s (f64 when wide), age (tick - keyTick), n; per member slot * 4 + largest, mask u8 (1 free,
 *                2 stations, 4 fast, 8 supported, 16 coarse position, 32 coarse velocity, 64 whole attitude), [12 s residuals],
 *                [frame u8, p 3 i24, v 3 i16, q 6 bytes, w 3 i16], [stations], [fast as counted bytes]
 *   station      index u8, the hand as counted bytes, drivers u16, level u8, set-points, in a key its law's memory as f32
 *   inputAck     flags u8 (1 = margin), [margin s (0.1 ms)], ranges: n, from (the first whole, then s from the last `to`), to - from;
 *                late: n, seq, tick f64
 *
 * Hands and module fields are bytes whoever holds the vessel wrote and reads: nothing here needs a definition.
 */
import type { DeltaPose, InputAckMessage } from '@/core/contracts/net';
import { FRAME_NUMBERS } from '@/core/contracts/wire';
import type { DeltaVessel, InputMessage, InputSample, IslandDeltaMessage, IslandKeyMessage, IslandSlowMessage, KeyVessel, SupportedPose, WireSetPoint, WireStation } from '@/core/contracts/wire';
import { WIRE_RANGES } from '@/core/contracts/net';
import { MAX_CONTROLS_BYTES } from '@/core/controls/pack';
import type { Vec3 } from '@/core/math/vec3';
import { beside, FrameBytes, FrameQuat, FrameVec3, MAX_VARINT_SIGNED, WireEncodeError, type ByteReader, type ByteWriter } from './bytes';
import { exhaustive } from './common';
import { check, copied, isSint, isUint, isWithin, MAX_ISLAND, MAX_VESSELS, Pool, randomAttitude15, randomBytes, randomSint, readAttitude15, writeAttitude15, type HotCodec } from './hot';
import { array, blob, nullable, struct, tick, uint, varUint, type Codec, type Gen } from './schema';

const MAX_SAMPLES = 64;
const MAX_SLOT = 1_000_000;
/** Most stations with a profile one vessel has, set-points one of them holds, numbers its law remembers, points of a path. */
const MAX_STATIONS = 64;
const MAX_SET_POINTS = 32;
const MAX_MEMORY = 128;
const MAX_POINTS = 8;
/** Most bytes the fields of one member's modules take in one message. */
const MAX_FIELD_BYTES = 64 * 1024;

const I16 = 32_767;
const I24 = 8_388_607;

function writeVec64(w: ByteWriter, v: Vec3, what: string): void {
  beside[0] = v.x;
  beside[1] = v.y;
  beside[2] = v.z;
  w.f64s(3, what);
}
function writeVec32(w: ByteWriter, v: Vec3, what: string): void {
  beside[0] = v.x;
  beside[1] = v.y;
  beside[2] = v.z;
  w.f32s(3, what);
}

/** A tick as float64. Of the object that has it: see `beside`. */
export function writeTick(w: ByteWriter, m: { readonly tick: number }, what: string): void {
  beside[0] = m.tick;
  if (!Number.isSafeInteger(beside[0])) throw new WireEncodeError(`${what}: the tick is no integer`);
  w.f64s(1, what);
}

export function writeFrameNumber(w: ByteWriter, frame: number): void {
  check(Number.isInteger(frame) && frame >= 0 && frame < FRAME_NUMBERS, 'frame: not a number of the frame table');
  w.u8(frame);
}
export function readFrameNumber(r: ByteReader): number {
  const n = r.u8();
  if (n >= FRAME_NUMBERS) r.fail('badValue');
  return n;
}
const isByte = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 255;

const vec64 = (g: Gen): Vec3 => ({ x: g.f64(), y: g.f64(), z: g.f64() });
const vec32 = (g: Gen): Vec3 => ({ x: g.f32(), y: g.f32(), z: g.f32() });

// ---------------------------------------------------------------------------------------------- input

/** Sample objects are kept, and their numbers start as doubles (see `FrameVec3`). */
class SampleSlot {
  readonly bytes = new FrameBytes();
  readonly sample: InputSample = { seq: 0, applyTick: -0, station: 0, controls: this.bytes.at(0) };
}

export class InputFrame implements InputMessage {
  readonly type = 'input' as const;
  presence = false;
  samples: InputSample[] = [];
  readonly pool = new Pool(() => new SampleSlot());
}

export const inputCodec: HotCodec<InputMessage> = {
  min: 1,
  write(w, m) {
    const n = m.samples.length;
    check(n <= MAX_SAMPLES, 'input: more than 64 samples');
    check(typeof m.presence === 'boolean', 'input.presence: not a boolean');
    w.varUint(n * 2 + (m.presence ? 1 : 0));
    let seq = 0;
    let tick = 0;
    for (let i = 0; i < n; i++) {
      const s = m.samples[i]!;
      check(isUint(s.seq) && Number.isSafeInteger(s.applyTick), 'input: seq or applyTick is not an integer');
      if (i === 0) {
        w.varUint(s.seq);
        beside[0] = s.applyTick;
        w.f64s(1, 'input.applyTick');
      } else {
        check(isSint(s.seq - seq) && isSint(s.applyTick - tick), 'input: samples too far apart');
        w.varInt(s.seq - seq);
        w.varInt(s.applyTick - tick);
      }
      seq = s.seq;
      tick = s.applyTick;
      check(isByte(s.station) && s.controls.length <= MAX_CONTROLS_BYTES, 'input: station, or more than a hand');
      w.u8(s.station);
      w.blob(s.controls);
    }
  },
  read(r) {
    const f = new InputFrame();
    inputCodec.readInto(r, f);
    return { type: 'input', presence: f.presence, samples: copied(f.samples) };
  },
  readInto(r, out) {
    const f = out as InputFrame;
    const head = r.varUintMax(MAX_SAMPLES * 2 + 1);
    f.presence = head % 2 === 1;
    const n = Math.floor(head / 2);
    f.samples.length = n;
    let seq = 0;
    let tick = 0;
    for (let i = 0; i < n; i++) {
      const { sample: s, bytes } = f.pool.at(i);
      if (i === 0) {
        seq = r.varUint();
        r.tickBeside();
        tick = beside[0]!;
      } else {
        seq += r.varInt();
        tick += r.varInt();
        if (!isUint(seq) || !Number.isSafeInteger(tick)) r.fail('badValue');
      }
      s.seq = seq;
      s.applyTick = tick;
      s.station = r.u8();
      s.controls = r.blobInto(bytes, MAX_CONTROLS_BYTES);
      f.samples[i] = s;
      if (r.failed) {
        f.samples.length = 0;
        return;
      }
    }
  },
  frame: () => new InputFrame(),
  random(g) {
    const samples: InputSample[] = [];
    let seq = g.safeInt(1e9);
    let applyTick = g.safeInt(2 ** 50);
    for (let i = g.int(0, 8); i > 0; i--) {
      samples.push({ seq, applyTick, station: g.int(0, 255), controls: randomBytes(g, 20) });
      seq += g.int(1, 3);
      applyTick += g.int(-4, 40);
    }
    return { type: 'input', presence: g.chance(0.3), samples };
  },
};

// ------------------------------------------------------------------------------------------- stations

class SetPointSlot {
  readonly value: Extract<WireSetPoint, { kind: 'value' }> = { kind: 'value', id: 0, value: -0 };
  readonly dir: Extract<WireSetPoint, { kind: 'dir' }> = { kind: 'dir', id: 0, dir: new FrameVec3(), frame: 0 };
  readonly path: Extract<WireSetPoint, { kind: 'path' }> = { kind: 'path', id: 0, frame: 0, points: [], speeds: [] };
  readonly points = new Pool(() => new FrameVec3());
}

class StationSlot {
  readonly bytes = new FrameBytes();
  readonly station: WireStation = { index: 0, controls: this.bytes.at(0), drivers: 0, level: 0, setPoints: [], memory: null };
  readonly setPoints = new Pool(() => new SetPointSlot());
  readonly memory: number[] = [];
}

/** The stations of one member, kept. */
class StationSlots {
  readonly list: WireStation[] = [];
  readonly pool = new Pool(() => new StationSlot());
}

type PointOf<K extends WireSetPoint['kind']> = Extract<WireSetPoint, { kind: K }>;

// (One function a kind, called through the table below: each sees one shape of object, whose numbers are then read without a copy.)
function writeValue(w: ByteWriter, s: PointOf<'value'>): void {
  beside[0] = s.value;
  w.f64s(1, 'set-point.value');
}
function writeDirection(w: ByteWriter, s: PointOf<'dir'>): void {
  writeFrameNumber(w, s.frame);
  writeVec64(w, s.dir, 'set-point.dir');
}
function writePath(w: ByteWriter, s: PointOf<'path'>): void {
  check(s.points.length <= MAX_POINTS && s.speeds.length === s.points.length, 'set-point: a path has at most 8 points and a speed at each');
  writeFrameNumber(w, s.frame);
  w.u8(s.points.length);
  for (let i = 0; i < s.points.length; i++) {
    const at = s.points[i]!;
    beside[0] = at.x;
    beside[1] = at.y;
    beside[2] = at.z;
    beside[3] = s.speeds[i]!;
    w.f64s(4, 'set-point.point');
  }
}

const SET_POINT_KINDS = exhaustive<WireSetPoint['kind']>()(['value', 'dir', 'path'] as const);
const SET_POINT_WRITERS = [writeValue, writeDirection, writePath] as readonly ((w: ByteWriter, s: WireSetPoint) => void)[];

function writeSetPoint(w: ByteWriter, s: WireSetPoint): void {
  const kind = SET_POINT_KINDS.indexOf(s.kind);
  check(kind >= 0 && isByte(s.id), 'set-point: kind or id');
  w.u8(kind);
  w.u8(s.id);
  SET_POINT_WRITERS[kind]!(w, s);
}

function readSetPoint(r: ByteReader, slot: SetPointSlot): WireSetPoint {
  const kind = SET_POINT_KINDS[r.u8()];
  if (kind === 'value') {
    slot.value.id = r.u8();
    r.f64s(1);
    slot.value.value = beside[0]!;
    return slot.value;
  }
  if (kind === 'dir') {
    slot.dir.id = r.u8();
    slot.dir.frame = readFrameNumber(r);
    r.vec3f64Into(slot.dir.dir);
    return slot.dir;
  }
  if (kind !== 'path') r.fail('badEnum');
  const p = slot.path;
  p.id = r.u8();
  p.frame = readFrameNumber(r);
  const n = r.u8();
  if (n > MAX_POINTS) r.fail('badCount');
  if (r.failed) return p;
  p.points.length = n;
  p.speeds.length = n;
  for (let i = 0; i < n; i++) {
    const at = slot.points.at(i);
    r.f64s(4);
    at.x = beside[0]!;
    at.y = beside[1]!;
    at.z = beside[2]!;
    p.points[i] = at;
    p.speeds[i] = beside[3]!;
  }
  return p;
}

function writeStations(w: ByteWriter, list: readonly WireStation[], key: boolean): void {
  check(list.length <= MAX_STATIONS, 'stations: too many');
  w.u8(list.length);
  for (let i = 0; i < list.length; i++) {
    const s = list[i]!;
    check(isByte(s.index) && isByte(s.level) && s.controls.length <= MAX_CONTROLS_BYTES && Number.isInteger(s.drivers) && s.drivers >= 0 && s.drivers <= 0xffff, 'station: index, level, drivers, or more than a hand');
    check(s.setPoints.length <= MAX_SET_POINTS, 'station: too many set-points');
    w.u8(s.index);
    w.blob(s.controls);
    w.u16(s.drivers);
    w.u8(s.level);
    w.u8(s.setPoints.length);
    for (let j = 0; j < s.setPoints.length; j++) writeSetPoint(w, s.setPoints[j]!);
    check((s.memory !== null) === key, "station: the law's memory is in keys and nowhere else");
    if (s.memory === null) continue;
    check(s.memory.length <= MAX_MEMORY, 'station: a law remembers too much');
    w.u8(s.memory.length);
    for (let j = 0; j < s.memory.length; j++) {
      beside[0] = s.memory[j]!;
      w.f32s(1, 'station.memory');
    }
  }
}

const STATION_MIN = 6;

function readStations(r: ByteReader, slots: StationSlots, key: boolean): WireStation[] {
  const list = slots.list;
  const n = r.count(key ? STATION_MIN + 1 : STATION_MIN, MAX_STATIONS);
  list.length = n;
  for (let i = 0; i < n && !r.failed; i++) {
    const slot = slots.pool.at(i);
    const s = slot.station;
    s.index = r.u8();
    s.controls = r.blobInto(slot.bytes, MAX_CONTROLS_BYTES);
    s.drivers = r.u16();
    s.level = r.u8();
    const points = r.count(4, MAX_SET_POINTS);
    s.setPoints.length = points;
    for (let j = 0; j < points && !r.failed; j++) s.setPoints[j] = readSetPoint(r, slot.setPoints.at(j));
    s.memory = null;
    if (key) {
      const m = r.count(4, MAX_MEMORY);
      slot.memory.length = m;
      for (let j = 0; j < m; j++) {
        r.f32s(1);
        slot.memory[j] = beside[0]!;
      }
      s.memory = slot.memory;
    }
    list[i] = s;
  }
  if (r.failed) list.length = 0;
  return list;
}

function randomSetPoint(g: Gen): WireSetPoint {
  const id = g.int(0, 20);
  const frame = g.int(0, FRAME_NUMBERS - 1);
  const k = g.int(0, 2);
  if (k === 0) return { kind: 'value', id, value: g.f64() };
  if (k === 1) return { kind: 'dir', id, dir: vec64(g), frame };
  const n = g.int(0, MAX_POINTS);
  return { kind: 'path', id, frame, points: Array.from({ length: n }, () => vec64(g)), speeds: Array.from({ length: n }, () => g.f64()) };
}

function randomStations(g: Gen, key: boolean): WireStation[] {
  return Array.from({ length: g.int(0, 3) }, () => ({
    index: g.int(0, 20),
    controls: randomBytes(g, 20),
    drivers: g.int(0, 0xffff),
    level: g.int(0, 4),
    setPoints: Array.from({ length: g.int(0, 2) }, () => randomSetPoint(g)),
    memory: key ? Array.from({ length: g.int(0, 6) }, () => g.f32()) : null,
  }));
}

// ------------------------------------------------------------------------------------------ islandKey

const K_SUPPORTED = 1;
const K_ACC = 2;

class KeySlot {
  readonly vessel: KeyVessel = { slot: 0, frame: null, pos: new FrameVec3(), vel: new FrameVec3(), att: new FrameQuat(), rate: new FrameVec3(), acc: null, stations: [] };
  readonly acc = new FrameVec3();
  readonly stations = new StationSlots();
}

export class IslandKeyFrame implements IslandKeyMessage {
  readonly type = 'islandKey' as const;
  island = 0;
  tick = -0;
  vessels: KeyVessel[] = [];
  readonly pool = new Pool(() => new KeySlot());
}

/** Slot, a supported pose, no stations. */
const KEY_VESSEL_MIN = 1 + 65 + 1;

export const islandKeyCodec: HotCodec<IslandKeyMessage> = {
  min: 10,
  write(w, m) {
    check(isUint(m.island) && m.island <= MAX_ISLAND && m.vessels.length <= MAX_VESSELS, 'islandKey: island, or too many vessels');
    w.varUint(m.island);
    writeTick(w, m, 'islandKey');
    w.varUint(m.vessels.length);
    for (let i = 0; i < m.vessels.length; i++) {
      const v = m.vessels[i]!;
      check(isUint(v.slot) && v.slot <= MAX_SLOT, 'islandKey: slot');
      w.varUint(v.slot * 4 + (v.frame !== null ? K_SUPPORTED : 0) + (v.acc ? K_ACC : 0));
      if (v.frame !== null) writeFrameNumber(w, v.frame);
      writeVec64(w, v.pos, 'islandKey.pos');
      if (v.frame === null) writeVec64(w, v.vel, 'islandKey.vel');
      else writeVec32(w, v.vel, 'islandKey.vel');
      beside[0] = v.att.x;
      beside[1] = v.att.y;
      beside[2] = v.att.z;
      beside[3] = v.att.w;
      w.f32s(4, 'islandKey.att');
      writeVec32(w, v.rate, 'islandKey.rate');
      if (v.acc) writeVec32(w, v.acc, 'islandKey.acc');
      writeStations(w, v.stations, true);
    }
  },
  read(r) {
    const f = new IslandKeyFrame();
    islandKeyCodec.readInto(r, f);
    return { type: 'islandKey', island: f.island, tick: f.tick, vessels: copied(f.vessels) };
  },
  readInto(r, out) {
    const f = out as IslandKeyFrame;
    f.island = r.varUintMax(MAX_ISLAND);
    r.tickBeside();
    f.tick = beside[0]!;
    const n = r.count(KEY_VESSEL_MIN, MAX_VESSELS);
    f.vessels.length = n;
    for (let i = 0; i < n; i++) {
      const slot = f.pool.at(i);
      const v = slot.vessel;
      const head = r.varUintMax(MAX_SLOT * 4 + 3);
      v.slot = Math.floor(head / 4);
      v.frame = head & K_SUPPORTED ? readFrameNumber(r) : null;
      r.vec3f64Into(v.pos);
      if (head & K_SUPPORTED) r.vec3f32Into(v.vel);
      else r.vec3f64Into(v.vel);
      r.quatInto(v.att, true);
      r.vec3f32Into(v.rate);
      if (head & K_ACC) {
        r.vec3f32Into(slot.acc);
        v.acc = slot.acc;
      } else v.acc = null;
      v.stations = readStations(r, slot.stations, true);
      f.vessels[i] = v;
      if (r.failed) {
        f.vessels.length = 0;
        return;
      }
    }
  },
  frame: () => new IslandKeyFrame(),
  random(g) {
    const vessels = Array.from({ length: g.int(0, 4) }, (): KeyVessel => {
      const frame = g.chance(0.5) ? g.int(0, FRAME_NUMBERS - 1) : null;
      return {
        slot: g.int(0, 70),
        frame,
        pos: vec64(g),
        vel: frame === null ? vec64(g) : vec32(g),
        att: { x: g.f32(), y: g.f32(), z: g.f32(), w: g.f32() },
        rate: vec32(g),
        acc: g.chance(0.5) ? vec32(g) : null,
        stations: randomStations(g, true),
      };
    });
    return { type: 'islandKey', island: g.safeInt(MAX_ISLAND), tick: g.safeInt(2 ** 50), vessels };
  },
};

// ---------------------------------------------------------------------------------------- islandDelta

const M_POSE = 1;
const M_STATIONS = 2;
const M_FAST = 4;
const M_SUPPORTED = 8;
const M_COARSE_POS = 16;
const M_COARSE_VEL = 32;
const M_ATT_ABS = 64;

class DeltaSlot {
  readonly vessel: DeltaVessel = { slot: 0, pose: null, supported: null, stations: null, fast: null };
  readonly pose: DeltaPose = { coarsePos: false, coarseVel: false, px: -0, py: -0, pz: -0, vx: -0, vy: -0, vz: -0, attLargest: 0, attAbsolute: false, qa: -0, qb: -0, qc: -0, wx: -0, wy: -0, wz: -0 };
  readonly supported: SupportedPose = { frame: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, attLargest: 0, qa: 0, qb: 0, qc: 0, wx: 0, wy: 0, wz: 0 };
  readonly stations = new StationSlots();
  readonly fast = new FrameBytes();
}

export class IslandDeltaFrame implements IslandDeltaMessage {
  readonly type = 'islandDelta' as const;
  island = 0;
  tick = -0;
  keyTick = -0;
  vessels: DeltaVessel[] = [];
  readonly pool = new Pool(() => new DeltaSlot());
}

function writeResiduals(w: ByteWriter, p: DeltaPose): void {
  beside[0] = p.px;
  beside[1] = p.py;
  beside[2] = p.pz;
  beside[3] = p.vx;
  beside[4] = p.vy;
  beside[5] = p.vz;
  beside[6] = p.qa;
  beside[7] = p.qb;
  beside[8] = p.qc;
  beside[9] = p.wx;
  beside[10] = p.wy;
  beside[11] = p.wz;
  w.varInts(12, 'delta pose');
}

function readResiduals(r: ByteReader, p: DeltaPose): void {
  r.varInts(12);
  p.px = beside[0]!;
  p.py = beside[1]!;
  p.pz = beside[2]!;
  p.vx = beside[3]!;
  p.vy = beside[4]!;
  p.vz = beside[5]!;
  p.qa = beside[6]!;
  p.qb = beside[7]!;
  p.qc = beside[8]!;
  p.wx = beside[9]!;
  p.wy = beside[10]!;
  p.wz = beside[11]!;
}

function writeSupported(w: ByteWriter, p: SupportedPose): void {
  check(
    isWithin(p.px, I24) && isWithin(p.py, I24) && isWithin(p.pz, I24) && isWithin(p.vx, I16) && isWithin(p.vy, I16) && isWithin(p.vz, I16) && isWithin(p.wx, I16) && isWithin(p.wy, I16) && isWithin(p.wz, I16),
    'supported pose: beyond its range; such a member is sent free',
  );
  writeFrameNumber(w, p.frame);
  w.i24(p.px);
  w.i24(p.py);
  w.i24(p.pz);
  w.i16(p.vx);
  w.i16(p.vy);
  w.i16(p.vz);
  writeAttitude15(w, p);
  w.i16(p.wx);
  w.i16(p.wy);
  w.i16(p.wz);
}

function readSupported(r: ByteReader, p: SupportedPose): void {
  p.frame = readFrameNumber(r);
  p.px = r.i24();
  p.py = r.i24();
  p.pz = r.i24();
  p.vx = r.i16();
  p.vy = r.i16();
  p.vz = r.i16();
  readAttitude15(r, p);
  p.wx = r.i16();
  p.wy = r.i16();
  p.wz = r.i16();
  if (p.px < -I24 || p.py < -I24 || p.pz < -I24 || p.vx < -I16 || p.vy < -I16 || p.vz < -I16 || p.wx < -I16 || p.wy < -I16 || p.wz < -I16) r.fail('badValue');
}

export const islandDeltaCodec: HotCodec<IslandDeltaMessage> = {
  min: 4,
  write(w, m) {
    check(isUint(m.island) && m.island <= MAX_ISLAND && Number.isSafeInteger(m.tick) && Number.isSafeInteger(m.keyTick) && m.tick >= m.keyTick, 'islandDelta: island, tick or keyTick');
    check(m.vessels.length <= MAX_VESSELS, 'islandDelta: too many vessels');
    const narrow = Math.abs(m.tick) <= MAX_VARINT_SIGNED;
    w.varUint(m.island * 2 + (narrow ? 0 : 1));
    beside[0] = m.tick;
    if (narrow) w.varInts(1, 'islandDelta.tick');
    else w.f64s(1, 'islandDelta.tick');
    w.varUint(m.tick - m.keyTick);
    w.varUint(m.vessels.length);
    for (let i = 0; i < m.vessels.length; i++) {
      const v = m.vessels[i]!;
      const p = v.pose;
      check(isUint(v.slot) && v.slot <= MAX_SLOT, 'islandDelta: slot');
      check(!(p && v.supported), 'islandDelta: a member is free or supported, not both');
      w.varUint(v.slot * 4 + (p ? p.attLargest : 0));
      w.u8(
        (p ? M_POSE : 0) |
          (v.stations ? M_STATIONS : 0) |
          (v.fast ? M_FAST : 0) |
          (v.supported ? M_SUPPORTED : 0) |
          (p && p.coarsePos ? M_COARSE_POS : 0) |
          (p && p.coarseVel ? M_COARSE_VEL : 0) |
          (p && p.attAbsolute ? M_ATT_ABS : 0),
      );
      if (p) writeResiduals(w, p);
      if (v.supported) writeSupported(w, v.supported);
      if (v.stations) writeStations(w, v.stations, false);
      if (v.fast) {
        check(v.fast.length <= MAX_FIELD_BYTES, 'islandDelta.fast: too long');
        w.blob(v.fast);
      }
    }
  },
  read(r) {
    const f = new IslandDeltaFrame();
    islandDeltaCodec.readInto(r, f);
    return { type: 'islandDelta', island: f.island, tick: f.tick, keyTick: f.keyTick, vessels: copied(f.vessels) };
  },
  readInto(r, out) {
    const f = out as IslandDeltaFrame;
    const head = r.varUintMax(MAX_ISLAND * 2 + 1);
    f.island = Math.floor(head / 2);
    if (head % 2 === 0) {
      r.varInts(1);
      f.tick = beside[0]!;
    } else {
      r.tickBeside();
      f.tick = beside[0]!;
      // A tick has one form: one that fits the varint never travels as float64.
      if (!r.failed && Math.abs(f.tick) <= MAX_VARINT_SIGNED) r.fail('badValue');
    }
    f.keyTick = f.tick - r.varUint();
    if (!Number.isSafeInteger(f.keyTick)) r.fail('badTick');
    const n = r.count(2, MAX_VESSELS);
    f.vessels.length = n;
    for (let i = 0; i < n; i++) {
      const s = f.pool.at(i);
      const v = s.vessel;
      const sq = r.varUintMax(MAX_SLOT * 4 + 3);
      v.slot = Math.floor(sq / 4);
      const mask = r.u8();
      if (mask > 127 || (mask & M_POSE && mask & M_SUPPORTED) || (!(mask & M_POSE) && (mask & (M_COARSE_POS | M_COARSE_VEL | M_ATT_ABS) || sq % 4 !== 0))) r.fail('badEnum');
      v.pose = null;
      v.supported = null;
      if (mask & M_POSE) {
        const p = s.pose;
        p.coarsePos = (mask & M_COARSE_POS) !== 0;
        p.coarseVel = (mask & M_COARSE_VEL) !== 0;
        p.attAbsolute = (mask & M_ATT_ABS) !== 0;
        p.attLargest = (sq % 4) as 0 | 1 | 2 | 3;
        readResiduals(r, p);
        v.pose = p;
      } else if (mask & M_SUPPORTED) {
        readSupported(r, s.supported);
        v.supported = s.supported;
      }
      v.stations = mask & M_STATIONS ? readStations(r, s.stations, false) : null;
      v.fast = mask & M_FAST ? r.blobInto(s.fast, MAX_FIELD_BYTES) : null;
      f.vessels[i] = v;
      if (r.failed) {
        f.vessels.length = 0;
        return;
      }
    }
  },
  frame: () => new IslandDeltaFrame(),
  random(g) {
    const tick = g.safeInt(2 ** 50);
    return { type: 'islandDelta', island: g.safeInt(MAX_ISLAND), tick, keyTick: tick - g.int(0, 240), vessels: Array.from({ length: g.int(0, 4) }, () => randomDeltaVessel(g)) };
  },
};

export function randomDeltaPose(g: Gen): DeltaPose {
  const n = (): number => randomSint(g);
  return { coarsePos: g.chance(0.2), coarseVel: g.chance(0.2), px: n(), py: n(), pz: n(), vx: n(), vy: n(), vz: n(), attLargest: g.int(0, 3) as 0 | 1 | 2 | 3, attAbsolute: g.chance(0.3), qa: n(), qb: n(), qc: n(), wx: n(), wy: n(), wz: n() };
}

function randomSupported(g: Gen): SupportedPose {
  const p = (): number => g.int(-I24, I24);
  const v = (): number => g.int(-I16, I16);
  return { frame: g.int(0, FRAME_NUMBERS - 1), px: p(), py: p(), pz: p(), vx: v(), vy: v(), vz: v(), ...randomAttitude15(g), wx: v(), wy: v(), wz: v() };
}

function randomDeltaVessel(g: Gen): DeltaVessel {
  const k = g.int(0, 5);
  return {
    slot: g.int(0, 70),
    pose: k < 3 ? randomDeltaPose(g) : null,
    supported: k === 3 || k === 4 ? randomSupported(g) : null,
    stations: g.chance(0.4) ? randomStations(g, false) : null,
    fast: g.chance(0.3) ? randomBytes(g, 24) : null,
  };
}

// ------------------------------------------------------------------------------------------- inputAck

/** Margin grid: 0.1 ms. */
const MARGIN_SCALE = 10;
/** Margins are reported within +-this, ms (`WIRE_RANGES.marginMaxMs`). */
const MARGIN_MAX_MS = WIRE_RANGES.marginMaxMs;

export class InputAckFrame implements InputAckMessage {
  readonly type = 'inputAck' as const;
  /** The margin in 0.1 ms units, kept as an integer so decoding stores no fractional double. */
  marginTenths = 0;
  hasMargin = false;
  get marginMs(): number | null {
    return this.hasMargin ? this.marginTenths / MARGIN_SCALE : null;
  }
  stamped: { from: number; to: number }[] = [];
  late: { seq: number; appliedTick: number }[] = [];
  readonly ranges = new Pool(() => ({ from: 0, to: 0 }));
  readonly lates = new Pool(() => ({ seq: 0, appliedTick: -0 }));
}

export const inputAckCodec: HotCodec<InputAckMessage> = {
  min: 3,
  write(w, m) {
    // Clamped to the reportable range: no producer value can make the encoder fail here.
    // (A flag and a plain number, never a null-or-number value: that would box the number on the hot path.)
    const ms = m.marginMs;
    const has = ms !== null && ms - ms === 0;
    let margin = 0;
    if (has) margin = Math.round((ms > MARGIN_MAX_MS ? MARGIN_MAX_MS : ms < -MARGIN_MAX_MS ? -MARGIN_MAX_MS : ms) * MARGIN_SCALE);
    check(m.stamped.length <= 4096 && m.late.length <= 4096, 'inputAck: too many entries');
    w.u8(has ? 1 : 0);
    if (has) w.varInt(margin);
    w.varUint(m.stamped.length);
    let prevTo = 0;
    for (let i = 0; i < m.stamped.length; i++) {
      const s = m.stamped[i]!;
      check(isUint(s.from) && isUint(s.to) && s.to >= s.from, 'inputAck: a range is not from <= to');
      if (i === 0) w.varUint(s.from);
      else w.varInt(s.from - prevTo);
      w.varUint(s.to - s.from);
      prevTo = s.to;
    }
    w.varUint(m.late.length);
    for (let i = 0; i < m.late.length; i++) {
      const l = m.late[i]!;
      check(isUint(l.seq) && Number.isSafeInteger(l.appliedTick), 'inputAck: late entry');
      w.varUint(l.seq);
      beside[0] = l.appliedTick;
      w.f64s(1, 'inputAck.late');
    }
  },
  read(r) {
    const f = new InputAckFrame();
    inputAckCodec.readInto(r, f);
    return { type: 'inputAck', marginMs: f.marginMs, stamped: f.stamped.map((s) => ({ ...s })), late: f.late.map((l) => ({ ...l })) };
  },
  readInto(r, out) {
    const f = out as InputAckFrame;
    const flags = r.u8();
    if (flags > 1) r.fail('badEnum');
    f.hasMargin = flags === 1;
    f.marginTenths = flags === 1 ? r.varInt() : 0;
    const n = r.count(2, 4096);
    f.stamped.length = n;
    let prevTo = 0;
    for (let i = 0; i < n && !r.failed; i++) {
      const s = f.ranges.at(i);
      s.from = i === 0 ? r.varUint() : prevTo + r.varInt();
      s.to = s.from + r.varUint();
      if (!isUint(s.from) || !isUint(s.to)) r.fail('badValue');
      prevTo = s.to;
      f.stamped[i] = s;
    }
    const m = r.count(9, 4096);
    f.late.length = m;
    for (let i = 0; i < m && !r.failed; i++) {
      const l = f.lates.at(i);
      l.seq = r.varUint();
      r.tickBeside();
      l.appliedTick = beside[0]!;
      f.late[i] = l;
    }
    if (r.failed) {
      f.stamped.length = 0;
      f.late.length = 0;
    }
  },
  frame: () => new InputAckFrame(),
  random(g) {
    const stamped: { from: number; to: number }[] = [];
    let s = g.safeInt(1e9);
    for (let i = g.int(0, 3); i > 0; i--) {
      const to = s + g.int(0, 30);
      stamped.push({ from: s, to });
      s = to + g.int(1, 10);
    }
    return {
      type: 'inputAck',
      marginMs: g.chance(0.2) ? null : g.int(-5000, 5000) / MARGIN_SCALE,
      stamped,
      late: Array.from({ length: g.int(0, 2) }, () => ({ seq: g.safeInt(1e9), appliedTick: g.safeInt(2 ** 50) })),
    };
  },
};

// ---------------------------------------------------------------------------------------- islandSlow

/** Resource fraction grid (1/65535) and temperature grid (0.1 K). */
export const FRACTION_SCALE = 65_535;
export const KELVIN_SCALE = 10;

type SlowVessel = IslandSlowMessage['vessels'][number];

const fraction: Codec<number> = {
  min: 2,
  write(w, v) {
    const n = Math.round(v * FRACTION_SCALE);
    check(n >= 0 && n <= FRACTION_SCALE, 'islandSlow: a share of a tank beyond 0 .. 1');
    w.u16(n);
  },
  read: (r) => r.u16() / FRACTION_SCALE,
  random: (g) => g.int(0, FRACTION_SCALE) / FRACTION_SCALE,
};
const kelvin: Codec<number> = {
  min: 2,
  write(w, v) {
    const n = Math.round(v * KELVIN_SCALE);
    check(n >= 0 && n <= 65_535, 'islandSlow: a temperature beyond 0 .. 6553.5 K');
    w.u16(n);
  },
  read: (r) => r.u16() / KELVIN_SCALE,
  random: (g) => g.int(0, 65_535) / KELVIN_SCALE,
};

export const islandSlowCodec: Codec<Omit<IslandSlowMessage, 'type'>> = struct<Omit<IslandSlowMessage, 'type'>>({
  island: varUint(MAX_ISLAND),
  tick,
  vessels: array(
    struct<SlowVessel>({
      slot: varUint(MAX_SLOT),
      resources: array(struct<SlowVessel['resources'][number]>({ part: uint, index: uint, fraction }), 65_536),
      temps: array(struct<SlowVessel['temps'][number]>({ part: uint, kelvin }), 65_536),
      fields: nullable(blob(MAX_FIELD_BYTES)),
    }),
    MAX_VESSELS,
  ),
});
