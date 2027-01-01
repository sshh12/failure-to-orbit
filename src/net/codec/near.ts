/**
 * WHAT IS NEAR AND IN NO ISLAND OF ONE'S OWN, by hand.
 *
 *   near     band u8, tick f64, n; per thing its handle, head u8 (bit 0 supported, 2 burning, 3 flameout, 4 piloted, 5 channels), then
 *            free: island, p 3 s, v 3 s, q 6 bytes, felt acceleration 3 i8, [n, thrust u16 of each engine that burns]
 *            supported: frame u8, p 3 i24 (1 mm), v 3 i16 (1 cm/s), q 6 bytes, turn 3 i8, felt acceleration 3 i8
 *            [channels as counted bytes]
 *   nearSet  tick f64, n; per entry what u8, handle, then a vessel that came: vehicle, revision, its crafts' owners and access;
 *            a settlement: revision; what came to rest: frame u8, p 3 i24 (1 mm), q 6 bytes, [channels as counted bytes]; what left: nothing
 */
import type { NearArc, NearMessage, NearSample, NearSetMessage, NearSupported } from '@/core/contracts/wire';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { beside, FrameBytes, type ByteReader, type ByteWriter } from './bytes';
import { accessCode } from './census';
import { handle, handleOrNull } from './common';
import { check, copied, isUint, isWithin, MAX_ISLAND, MAX_VESSELS, Pool, randomAttitude15, randomBytes, randomSint, readAttitude15, writeAttitude15, type HotCodec } from './hot';
import { readFrameNumber, writeFrameNumber, writeTick } from './island';
import { ofAttitude15, toAttitude15, type Attitude15 } from './quant';
import { array, struct, uint, type Codec, type Gen } from './schema';

const H_SUPPORTED = 1;
const H_BURNING = 4;
const H_FLAMEOUT = 8;
const H_PILOTED = 16;
const H_CHANNELS = 32;
const H_ALL = H_SUPPORTED | H_BURNING | H_FLAMEOUT | H_PILOTED | H_CHANNELS;

const I24 = 8_388_607;
const I16 = 32_767;
const I8 = 127;
const MAX_ENGINES = 256;
/** A bit for each channel and a byte for each that is said: in a sample, and of something at rest, where all of them are. */
const MAX_CHANNEL_BYTES = 64;
const MAX_REST_BYTES = 288;

class NearSlot {
  readonly sample: NearSample = { id: '', arc: null, supported: null, flameout: false, piloted: false, channels: null };
  // (Positions of far things in millimetres pass the small integers: their fields start as doubles, see `FrameVec3`.)
  readonly arc: NearArc = { island: 0, px: -0, py: -0, pz: -0, vx: -0, vy: -0, vz: -0, attLargest: 0, qa: 0, qb: 0, qc: 0, ax: 0, ay: 0, az: 0, thrust: [] };
  readonly supported: NearSupported = { frame: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, attLargest: 0, qa: 0, qb: 0, qc: 0, tx: 0, ty: 0, tz: 0, ax: 0, ay: 0, az: 0 };
  readonly channels = new FrameBytes();
}

export class NearFrame implements NearMessage {
  readonly type = 'near' as const;
  band: 'near' | 'far' = 'near';
  tick = -0;
  vessels: NearSample[] = [];
  readonly pool = new Pool(() => new NearSlot());
}

function readByte(r: ByteReader): number {
  const n = r.i8();
  if (n < -I8) r.fail('badValue');
  return n;
}
function readShort(r: ByteReader): number {
  const n = r.i16();
  if (n < -I16) r.fail('badValue');
  return n;
}
function readMedium(r: ByteReader): number {
  const n = r.i24();
  if (n < -I24) r.fail('badValue');
  return n;
}

function writeArc(w: ByteWriter, a: NearArc): void {
  check(isUint(a.island) && a.island <= MAX_ISLAND, 'near: island');
  check(isWithin(a.ax, I8) && isWithin(a.ay, I8) && isWithin(a.az, I8) && a.thrust.length <= MAX_ENGINES, 'near: acceleration, or too many engines');
  w.varUint(a.island);
  beside[0] = a.px;
  beside[1] = a.py;
  beside[2] = a.pz;
  beside[3] = a.vx;
  beside[4] = a.vy;
  beside[5] = a.vz;
  w.varInts(6, 'near: an arc');
  writeAttitude15(w, a);
  w.i8(a.ax);
  w.i8(a.ay);
  w.i8(a.az);
  if (a.thrust.length === 0) return;
  w.varUint(a.thrust.length);
  for (let i = 0; i < a.thrust.length; i++) {
    const t = a.thrust[i]!;
    check(Number.isInteger(t) && t >= 0 && t <= 65_535, 'near.thrust: not a share of 65535');
    w.u16(t);
  }
}

function readArc(r: ByteReader, a: NearArc, burning: boolean): void {
  a.island = r.varUintMax(MAX_ISLAND);
  r.varInts(6);
  a.px = beside[0]!;
  a.py = beside[1]!;
  a.pz = beside[2]!;
  a.vx = beside[3]!;
  a.vy = beside[4]!;
  a.vz = beside[5]!;
  readAttitude15(r, a);
  a.ax = readByte(r);
  a.ay = readByte(r);
  a.az = readByte(r);
  const n = burning ? r.count(2, MAX_ENGINES) : 0;
  if (burning && n === 0) r.fail('badCount');
  a.thrust.length = n;
  for (let i = 0; i < n; i++) a.thrust[i] = r.u16();
}

function writeSupported(w: ByteWriter, s: NearSupported): void {
  check(
    isWithin(s.px, I24) && isWithin(s.py, I24) && isWithin(s.pz, I24) && isWithin(s.vx, I16) && isWithin(s.vy, I16) && isWithin(s.vz, I16) && isWithin(s.tx, I8) && isWithin(s.ty, I8) && isWithin(s.tz, I8) && isWithin(s.ax, I8) && isWithin(s.ay, I8) && isWithin(s.az, I8),
    'near: a supported pose is beyond its range; it is sent as an arc',
  );
  writeFrameNumber(w, s.frame);
  w.i24(s.px);
  w.i24(s.py);
  w.i24(s.pz);
  w.i16(s.vx);
  w.i16(s.vy);
  w.i16(s.vz);
  writeAttitude15(w, s);
  w.i8(s.tx);
  w.i8(s.ty);
  w.i8(s.tz);
  w.i8(s.ax);
  w.i8(s.ay);
  w.i8(s.az);
}

function readSupported(r: ByteReader, s: NearSupported): void {
  s.frame = readFrameNumber(r);
  s.px = readMedium(r);
  s.py = readMedium(r);
  s.pz = readMedium(r);
  s.vx = readShort(r);
  s.vy = readShort(r);
  s.vz = readShort(r);
  readAttitude15(r, s);
  s.tx = readByte(r);
  s.ty = readByte(r);
  s.tz = readByte(r);
  s.ax = readByte(r);
  s.ay = readByte(r);
  s.az = readByte(r);
}

export const nearCodec: HotCodec<NearMessage> = {
  min: 10,
  write(w, m) {
    check(m.vessels.length <= MAX_VESSELS && (m.band === 'near' || m.band === 'far'), 'near: band or count');
    w.u8(m.band === 'near' ? 0 : 1);
    writeTick(w, m, 'near');
    w.varUint(m.vessels.length);
    for (let i = 0; i < m.vessels.length; i++) {
      const v = m.vessels[i]!;
      check((v.arc === null) !== (v.supported === null), 'near: a thing is free or supported');
      handle.write(w, v.id);
      w.u8((v.supported ? H_SUPPORTED : 0) | (v.arc && v.arc.thrust.length > 0 ? H_BURNING : 0) | (v.flameout ? H_FLAMEOUT : 0) | (v.piloted ? H_PILOTED : 0) | (v.channels ? H_CHANNELS : 0));
      if (v.arc) writeArc(w, v.arc);
      if (v.supported) writeSupported(w, v.supported);
      if (v.channels) {
        check(v.channels.length <= MAX_CHANNEL_BYTES, 'near.channels: too long');
        w.blob(v.channels);
      }
    }
  },
  read(r) {
    const f = new NearFrame();
    nearCodec.readInto(r, f);
    return { type: 'near', band: f.band, tick: f.tick, vessels: copied(f.vessels) };
  },
  readInto(r, out) {
    const f = out as NearFrame;
    const band = r.u8();
    if (band > 1) r.fail('badEnum');
    f.band = band === 0 ? 'near' : 'far';
    r.tickBeside();
    f.tick = beside[0]!;
    const n = r.count(18, MAX_VESSELS);
    f.vessels.length = n;
    for (let i = 0; i < n; i++) {
      const s = f.pool.at(i);
      const v = s.sample;
      v.id = handle.read(r);
      const head = r.u8();
      if ((head & ~H_ALL) !== 0 || (head & H_SUPPORTED && head & H_BURNING)) r.fail('badEnum');
      v.flameout = (head & H_FLAMEOUT) !== 0;
      v.piloted = (head & H_PILOTED) !== 0;
      if (head & H_SUPPORTED) {
        readSupported(r, s.supported);
        v.supported = s.supported;
        v.arc = null;
      } else {
        readArc(r, s.arc, (head & H_BURNING) !== 0);
        v.arc = s.arc;
        v.supported = null;
      }
      v.channels = head & H_CHANNELS ? r.blobInto(s.channels, MAX_CHANNEL_BYTES) : null;
      f.vessels[i] = v;
      if (r.failed) {
        f.vessels.length = 0;
        return;
      }
    }
  },
  frame: () => new NearFrame(),
  random(g) {
    const n = (): number => randomSint(g);
    const byte = (): number => g.int(-I8, I8);
    const arc = (): NearArc => ({ island: g.safeInt(MAX_ISLAND), px: n(), py: n(), pz: n(), vx: n(), vy: n(), vz: n(), ...randomAttitude15(g), ax: byte(), ay: byte(), az: byte(), thrust: Array.from({ length: g.int(0, 3) }, () => g.int(0, 65_535)) });
    const supported = (): NearSupported => ({
      frame: g.int(0, 63),
      px: g.int(-I24, I24),
      py: g.int(-I24, I24),
      pz: g.int(-I24, I24),
      vx: g.int(-I16, I16),
      vy: g.int(-I16, I16),
      vz: g.int(-I16, I16),
      ...randomAttitude15(g),
      tx: byte(),
      ty: byte(),
      tz: byte(),
      ax: byte(),
      ay: byte(),
      az: byte(),
    });
    return {
      type: 'near',
      band: g.chance(0.5) ? 'near' : 'far',
      tick: g.safeInt(2 ** 50),
      vessels: Array.from({ length: g.int(0, 4) }, () => {
        const free = g.chance(0.5);
        return { id: g.id(10), arc: free ? arc() : null, supported: free ? null : supported(), flameout: g.chance(0.1), piloted: g.chance(0.5), channels: g.chance(0.4) ? randomBytes(g, 8) : null };
      }),
    };
  },
};

// ------------------------------------------------------------------------------------------- nearSet

/** Millimetres within 8.3 km of the frame's anchor, in 3 bytes each. */
const place: Codec<Vec3> = {
  min: 9,
  write(w, v) {
    for (const x of [v.x, v.y, v.z]) {
      const n = Math.round(x * 1000) + 0;
      check(isWithin(n, I24), `a place ${x} m from its frame's anchor is out of range`);
      w.i24(n);
    }
  },
  read: (r) => ({ x: readMedium(r) / 1000, y: readMedium(r) / 1000, z: readMedium(r) / 1000 }),
  random: (g) => ({ x: g.int(-I24, I24) / 1000, y: g.int(-I24, I24) / 1000, z: g.int(-I24, I24) / 1000 }),
};

const nothing = (): Attitude15 => ({ attLargest: 0, qa: 0, qb: 0, qc: 0 });

/** A unit quaternion in 6 bytes, good to 0.1 mrad. */
export const attitude: Codec<Quat> = {
  min: 6,
  write(w, q) {
    const a = nothing();
    toAttitude15(q, a);
    writeAttitude15(w, a);
  },
  read(r) {
    const a = nothing();
    readAttitude15(r, a);
    return r.failed ? { x: 0, y: 0, z: 0, w: 1 } : ofAttitude15(a, { x: 0, y: 0, z: 0, w: 1 });
  },
  // (Away from a tie of the two largest, where the steps may name either.)
  random(g) {
    for (;;) {
      const a = randomAttitude15(g);
      const q = ofAttitude15(a, { x: 0, y: 0, z: 0, w: 1 });
      const sizes = [q.x, q.y, q.z, q.w].map(Math.abs);
      if (sizes.every((s, i) => i === a.attLargest || s < sizes[a.attLargest]! - 0.001)) return q;
    }
  },
};

type Entry = NearSetMessage['entries'][number];
type Rights = NonNullable<Extract<Entry, { is: 'came' }>['rights']>;
const rights: Codec<Rights> = array(struct<Rights[number]>({ owner: handleOrNull, access: accessCode }), 4096);

const CAME_VESSEL = 0;
const CAME_SETTLEMENT = 1;
const REST = 2;
const GONE = 3;
/** At rest, with where its pieces stand. */
const REST_SHOWN = 4;

const nearSetEntry: Codec<Entry> = {
  min: 2,
  write(w, e) {
    const what = e.is === 'gone' ? GONE : e.is === 'rest' ? (e.channels ? REST_SHOWN : REST) : e.what === 'vessel' ? CAME_VESSEL : CAME_SETTLEMENT;
    w.u8(what);
    handle.write(w, e.id);
    if (e.is === 'came') {
      check((e.rights === null) === (e.what === 'settlement'), 'nearSet: a vessel comes with the rights of its crafts, a settlement without');
      if (e.rights) uint.write(w, e.vehicle);
      else check(e.vehicle === 0, 'nearSet: a settlement is of no vehicle');
      uint.write(w, e.revision);
      if (e.rights) rights.write(w, e.rights);
    } else if (e.is === 'rest') {
      writeFrameNumber(w, e.frame);
      place.write(w, e.p);
      attitude.write(w, e.q);
      if (e.channels) {
        check(e.channels.length <= MAX_REST_BYTES, 'nearSet.channels: too long');
        w.blob(e.channels);
      }
    }
  },
  read(r) {
    const what = r.u8();
    const id = handle.read(r);
    if (what === CAME_VESSEL) return { is: 'came', what: 'vessel', id, vehicle: r.varUint(), revision: r.varUint(), rights: rights.read(r) };
    if (what === CAME_SETTLEMENT) return { is: 'came', what: 'settlement', id, vehicle: 0, revision: r.varUint(), rights: null };
    if (what === REST || what === REST_SHOWN) return { is: 'rest', id, frame: readFrameNumber(r), p: place.read(r), q: attitude.read(r), channels: what === REST_SHOWN ? r.blob(MAX_REST_BYTES) : null };
    if (what !== GONE) r.fail('badEnum');
    return { is: 'gone', id };
  },
  random(g: Gen) {
    const id = g.id(10);
    const revision = g.chance(0.5) ? 0 : g.int(1, 9999);
    switch (g.int(0, 3)) {
      case 0:
        return { is: 'came', what: 'vessel', id, vehicle: g.int(0, 60), revision, rights: rights.random(g) };
      case 1:
        return { is: 'came', what: 'settlement', id, vehicle: 0, revision, rights: null };
      case 2:
        return { is: 'rest', id, frame: g.int(0, 63), p: place.random(g), q: attitude.random(g), channels: g.chance(0.5) ? randomBytes(g, 40) : null };
      default:
        return { is: 'gone', id };
    }
  },
};
export const nearSetEntries: Codec<Entry[]> = array(nearSetEntry, 65_536);
