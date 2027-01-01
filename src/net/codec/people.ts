/**
 * PEOPLE ON THE WIRE.
 *
 * `people`: tick s, presence s, n, then bits without gaps, the lowest first, zeros to the end of the last byte. Per person: slot 6,
 * frame 6, mode 3, flags 6, moving 1. Who holds a station is where the station is, and nothing follows. Else p 3 x 20 (1 mm),
 * pitch 7, afloat 1, then heading 10, or afloat the attitude in 2 + 3 x 10, then while moving v 3 x 9 (5 cm/s). Ten who walk are 171 bytes.
 * A speed beyond the 9 bits is said as their end: it only shapes the way drawn between two places, and one who falls must not keep
 * everybody else from being seen.
 */
import { FRAME_NUMBERS } from '@/core/contracts/wire';
import type { PeopleMessage, PersonKeyMessage, PersonOpMessage, PersonsMessage } from '@/core/contracts/wire';
import type { Person, PersonHold, PersonMode, PersonOp } from '@/core/contracts/person';
import { directionOf, directionSteps } from '@/core/controls/bind';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { beside, FrameQuat, FrameVec3, WireEncodeError, type ByteReader, type ByteWriter } from './bytes';
import { exhaustive, frameRef, handle, handleOrNull, partKey, quat32, vec3, vec3f32 } from './common';
import { check, copied, isSint, isWithin, Pool, type HotCodec } from './hot';
import { array, enumOf, f32, i16, id, name, nullable, opt, record, sint, struct, tick, u16, uint, union, varUint, type Codec, type Gen } from './schema';

/** The place in this list is the mode on the wire: 3 bits. */
export const PERSON_MODES = exhaustive<PersonMode>()(['stand', 'air', 'ladder', 'station', 'path', 'float', 'swim', 'down'] as const);
const STATION = PERSON_MODES.indexOf('station');
/** People have a slot of the session: 6 bits. */
export const MAX_PERSON_SLOT = 63;
const MAX_FLAGS = 63;

const P_STEP = 1000;
const P_MAX = 2 ** 19 - 1;
const V_STEP = 20;
const V_MAX = 255;
const HEADING_STEP = 64;
const PITCH_STEP = 520;
const PITCH_MAX = 63;
/** 1/sqrt(2) is 511 of them. */
const Q_STEP = 722;
const Q_MAX = 511;

type Sample = PeopleMessage['samples'][number];

// ----------------------------------------------------------------------------------------------- bits

class Bits {
  private kept = 0;
  private n = 0;
  begin(): void {
    this.kept = 0;
    this.n = 0;
  }
  /** `v` of 0 or more in `bits` bits, at most 20. */
  put(w: ByteWriter, v: number, bits: number): void {
    this.kept |= v << this.n;
    this.n += bits;
    while (this.n >= 8) {
      w.u8(this.kept & 255);
      this.kept >>>= 8;
      this.n -= 8;
    }
  }
  end(w: ByteWriter): void {
    if (this.n > 0) w.u8(this.kept);
  }
  take(r: ByteReader, bits: number): number {
    while (this.n < bits) {
      this.kept |= r.u8() << this.n;
      this.n += 8;
    }
    const v = this.kept & ((1 << bits) - 1);
    this.kept >>>= bits;
    this.n -= bits;
    return v;
  }
  /** What is left of the last byte must say nothing. */
  over(r: ByteReader): void {
    if (this.kept !== 0) r.fail('badValue');
  }
  /** The first `n` numbers of `beside`, whole by now, each within +-max. */
  putSteps(w: ByteWriter, n: number, max: number, bits: number, what: string): void {
    for (let i = 0; i < n; i++) {
      const v = beside[i]!;
      if (!(v >= -max && v <= max)) throw new WireEncodeError(what);
      this.put(w, v + max, bits);
    }
  }
  /** `n` numbers into `beside`, in units of `scale` a step. */
  takeSteps(r: ByteReader, n: number, max: number, bits: number, scale: number): void {
    for (let i = 0; i < n; i++) {
      const v = this.take(r, bits) - max;
      if (v > max) r.fail('badValue');
      beside[i] = v / scale;
    }
  }
}
const bits = new Bits();

/** A vector in whole steps, into `beside`. */
function steps(v: Vec3, scale: number): void {
  beside[0] = Math.round(v.x * scale);
  beside[1] = Math.round(v.y * scale);
  beside[2] = Math.round(v.z * scale);
}
/** The three of `beside` no further than +-max. What is no number stays, and is refused where it is written. */
function holdWithin(max: number): void {
  for (let i = 0; i < 3; i++) {
    const n = beside[i]!;
    if (n - n === 0) beside[i] = n > max ? max : n < -max ? -max : n;
  }
}
function vectorOf(out: Vec3): Vec3 {
  out.x = beside[0]!;
  out.y = beside[1]!;
  out.z = beside[2]!;
  return out;
}

const parts = new Float64Array(4);

function putAfloat(w: ByteWriter, q: Quat): void {
  parts[0] = q.x;
  parts[1] = q.y;
  parts[2] = q.z;
  parts[3] = q.w;
  let largest = 0;
  for (let i = 1; i < 4; i++) if (Math.abs(parts[i]!) > Math.abs(parts[largest]!)) largest = i;
  const sign = parts[largest]! < 0 ? -1 : 1;
  for (let i = 0, j = 0; i < 4; i++) if (i !== largest) beside[j++] = Math.round(parts[i]! * sign * Q_STEP);
  bits.put(w, largest, 2);
  bits.putSteps(w, 3, Q_MAX, 10, 'people.q: not a unit quaternion');
}

function takeAfloat(r: ByteReader, out: Quat): void {
  const largest = bits.take(r, 2);
  bits.takeSteps(r, 3, Q_MAX, 10, Q_STEP);
  const a = beside[0]!;
  const b = beside[1]!;
  const c = beside[2]!;
  const rest = 1 - a * a - b * b - c * c;
  // The one left out is the largest of the four, but for the rounding.
  if (!(a * a <= rest + 0.01 && b * b <= rest + 0.01 && c * c <= rest + 0.01)) r.fail('badValue');
  const d = rest > 0 ? Math.sqrt(rest) : 0;
  out.x = largest === 0 ? d : a;
  out.y = largest === 1 ? d : largest === 0 ? a : b;
  out.z = largest === 2 ? d : largest === 3 ? c : b;
  out.w = largest === 3 ? d : c;
}

// --------------------------------------------------------------------------------------------- people

class PersonSlot {
  readonly sample: Sample = { slot: 0, frame: 0, mode: 0, flags: 0, p: null, v: null, heading: 0, pitch: 0, q: null };
  readonly p = new FrameVec3();
  readonly v = new FrameVec3();
  readonly q = new FrameQuat();
}

export class PeopleFrame implements PeopleMessage {
  readonly type = 'people' as const;
  tick = -0;
  presence = -0;
  samples: Sample[] = [];
  readonly pool = new Pool(() => new PersonSlot());
}

export const peopleCodec: HotCodec<PeopleMessage> = {
  min: 3,
  write(w, m) {
    check(m.presence >= 0 && m.samples.length <= MAX_PERSON_SLOT + 1, 'people: presence or count');
    beside[0] = m.tick;
    beside[1] = m.presence;
    w.varInts(2, 'people: tick or presence');
    w.varUint(m.samples.length);
    bits.begin();
    for (let i = 0; i < m.samples.length; i++) {
      const s = m.samples[i]!;
      check(isWithin(s.slot, MAX_PERSON_SLOT) && s.slot >= 0 && isWithin(s.frame, FRAME_NUMBERS - 1) && s.frame >= 0, 'people: slot or frame');
      check(PERSON_MODES[s.mode] !== undefined && isWithin(s.flags, MAX_FLAGS) && s.flags >= 0, 'people: mode or flags');
      check((s.p === null) === (s.mode === STATION), 'people: whoever holds a station has no place of their own, and nobody else is without');
      let moving = false;
      if (s.p && s.v) {
        steps(s.v, V_STEP);
        moving = beside[0] !== 0 || beside[1] !== 0 || beside[2] !== 0;
      }
      bits.put(w, s.slot, 6);
      bits.put(w, s.frame, 6);
      bits.put(w, s.mode, 3);
      bits.put(w, s.flags, 6);
      bits.put(w, moving ? 1 : 0, 1);
      if (s.p === null) continue;
      steps(s.p, P_STEP);
      bits.putSteps(w, 3, P_MAX, 20, 'people.p: over 524 m from the anchor of its frame');
      beside[0] = Math.round(s.pitch / PITCH_STEP);
      bits.putSteps(w, 1, PITCH_MAX, 7, 'people.pitch: beyond upright');
      bits.put(w, s.q ? 1 : 0, 1);
      if (s.q) putAfloat(w, s.q);
      else {
        check(isWithin(s.heading, 65_535) && s.heading >= 0, 'people.heading: not in 0 .. 65535');
        bits.put(w, Math.round(s.heading / HEADING_STEP) & 1023, 10);
      }
      if (!moving || !s.v) continue;
      steps(s.v, V_STEP);
      holdWithin(V_MAX);
      bits.putSteps(w, 3, V_MAX, 9, 'people.v: not a number');
    }
    bits.end(w);
  },
  read(r) {
    const f = new PeopleFrame();
    peopleCodec.readInto(r, f);
    return { type: 'people', tick: f.tick, presence: f.presence, samples: copied(f.samples) };
  },
  readInto(r, out) {
    const f = out as PeopleFrame;
    r.varInts(2);
    f.tick = beside[0]!;
    f.presence = beside[1]!;
    if (f.presence < 0) r.fail('badValue');
    const n = r.count(2, MAX_PERSON_SLOT + 1);
    f.samples.length = n;
    bits.begin();
    for (let i = 0; i < n; i++) {
      const slot = f.pool.at(i);
      const s = slot.sample;
      s.slot = bits.take(r, 6);
      s.frame = bits.take(r, 6);
      s.mode = bits.take(r, 3);
      s.flags = bits.take(r, 6);
      const moving = bits.take(r, 1) === 1;
      s.p = null;
      s.v = null;
      s.q = null;
      s.heading = 0;
      s.pitch = 0;
      if (s.mode === STATION) {
        if (moving) r.fail('badValue');
      } else {
        bits.takeSteps(r, 3, P_MAX, 20, P_STEP);
        s.p = vectorOf(slot.p);
        bits.takeSteps(r, 1, PITCH_MAX, 7, 1);
        s.pitch = beside[0]! * PITCH_STEP;
        if (bits.take(r, 1) === 1) {
          takeAfloat(r, slot.q);
          s.q = slot.q;
        } else s.heading = bits.take(r, 10) * HEADING_STEP;
        if (moving) {
          bits.takeSteps(r, 3, V_MAX, 9, V_STEP);
          s.v = vectorOf(slot.v);
          if (s.v.x === 0 && s.v.y === 0 && s.v.z === 0) r.fail('badValue');
        }
      }
      f.samples[i] = s;
      if (r.failed) {
        f.samples.length = 0;
        return;
      }
    }
    bits.over(r);
    if (r.failed) f.samples.length = 0;
  },
  frame: () => new PeopleFrame(),
  random(g) {
    return { type: 'people', tick: g.safeInt(2 ** 50), presence: g.safeInt(2 ** 40), samples: Array.from({ length: g.int(0, 5) }, () => randomSample(g)) };
  },
};

function randomSample(g: Gen): Sample {
  const mode = g.int(0, PERSON_MODES.length - 1);
  const who = { slot: g.int(0, MAX_PERSON_SLOT), frame: g.int(0, FRAME_NUMBERS - 1), mode, flags: g.int(0, MAX_FLAGS) };
  if (mode === STATION) return { ...who, p: null, v: null, heading: 0, pitch: 0, q: null };
  const p = (): number => g.int(-P_MAX, P_MAX) / P_STEP;
  const v = (): number => g.int(-V_MAX, V_MAX) / V_STEP;
  const q = g.chance(0.4) ? randomAfloat(g) : null;
  return { ...who, p: { x: p(), y: p(), z: p() }, v: g.chance(0.6) ? { x: v(), y: v(), z: g.int(1, V_MAX) / V_STEP } : null, heading: q ? 0 : g.int(0, 1023) * HEADING_STEP, pitch: g.int(-PITCH_MAX, PITCH_MAX) * PITCH_STEP, q };
}

function randomAfloat(g: Gen): Quat {
  const c = (): number => g.int(-350, 350) / Q_STEP;
  const [a, b, d] = [c(), c(), c()];
  const most = Math.sqrt(1 - a * a - b * b - d * d);
  return Math.max(Math.abs(a), Math.abs(b), Math.abs(d)) < most - 0.01 ? { x: a, y: b, z: d, w: most } : randomAfloat(g);
}

// ------------------------------------------------------------------------------- who they are, one whole

type PersonsEntry = PersonsMessage['entries'][number];
export const personsEntries: Codec<PersonsEntry[]> = array(struct<PersonsEntry>({ slot: varUint(MAX_PERSON_SLOT), id: handle, account: handle, name, look: record(id, 32), suit: handleOrNull }), MAX_PERSON_SLOT + 1);

/** Whole millimetres, or mm/s: 1 to 5 bytes each. */
const milli: Codec<Vec3> = {
  min: 3,
  write(w, v) {
    for (const x of [v.x, v.y, v.z]) {
      const n = Math.round(x * 1000) + 0;
      check(isSint(n), `${x} m is no place`);
      w.varInt(n);
    }
  },
  read: (r) => ({ x: r.varInt() / 1000, y: r.varInt() / 1000, z: r.varInt() / 1000 }),
  random: (g) => ({ x: g.int(-7e9, 7e9) / 1000, y: g.int(-1e6, 1e6) / 1000, z: g.int(-1000, 1000) / 1000 }),
};

const place = frameRef(handle);
const key = partKey(handle);
const personOp: Codec<PersonOp> = union<PersonOp, 'op'>('op', {
  frame: { frame: place, p: milli, v: milli },
  station: { key, item: handle, path: handle, station: uint, from: tick },
  leave: { frame: place, p: milli },
  take: { carries: handleOrNull },
  hurt: { hurt: f32, cause: id },
  lost: { cause: id },
  woke: { frame: place, p: milli },
});
export const personOpFields: Codec<Omit<PersonOpMessage, 'type'>> = struct<Omit<PersonOpMessage, 'type'>>({ tick, slot: varUint(MAX_PERSON_SLOT), body: personOp });

type Timers = Person['timers'];
type Body = Person['body'];
/**
 * What of a person is mostly nothing: a bit for each whose float32 is not 0, then that. (A mean that fades is below the least float32
 * long before it is 0.)
 */
interface Amounts extends Timers, Pick<Body, 'pack' | 'o2'> {
  k: number;
  hurtBy: number;
}
const AMOUNTS = exhaustive<keyof Amounts>()(['k', 'coyote', 'hurt', 'water', 'still', 'tip', 'pack', 'o2', 'hurtBy'] as const) as readonly (keyof Amounts)[];
const amounts: Codec<Amounts> = {
  min: 1,
  write(w, a) {
    w.varUint(AMOUNTS.reduce((mask, name, i) => mask | (Math.fround(a[name]) !== 0 ? 1 << i : 0), 0));
    for (const name of AMOUNTS) if (Math.fround(a[name]) !== 0) f32.write(w, a[name]);
  },
  read(r) {
    const mask = r.varUintMax((1 << AMOUNTS.length) - 1);
    const a = Object.fromEntries(AMOUNTS.map((name) => [name, 0])) as unknown as Amounts;
    AMOUNTS.forEach((name, i) => {
      if (!(mask & (1 << i))) return;
      a[name] = f32.read(r);
      if (a[name] === 0) r.fail('badValue');
    });
    return a;
  },
  // (Down to the least float32 there is.)
  random: (g) => Object.fromEntries(AMOUNTS.map((name) => [name, g.chance(0.6) ? 0 : g.chance(0.2) ? g.int(1, 9) * 2 ** -149 : Math.fround(g.next() + 0.01)])) as unknown as Amounts,
};

/** A direction in 4 bytes, good to 0.005 degrees (`directionSteps`). */
const direction: Codec<Vec3> = {
  min: 4,
  write(w, v) {
    const n = directionSteps(v);
    check(n > 0, 'direction: none');
    w.u32(n);
  },
  read(r) {
    const n = r.u32();
    const out = { x: 0, y: 0, z: 1 };
    if (n < 65_536 || n % 65_536 === 0) r.fail('badValue');
    else directionOf(n, out);
    return out;
  },
  random(g) {
    const out = { x: 0, y: 0, z: 1 };
    const part = (): number => g.int(-15_000, 15_000);
    directionOf((part() + 32_768) * 65_536 + part() + 32_768, out);
    return out;
  },
};

const hold: Codec<PersonHold> = struct<PersonHold>({
  key,
  item: handle,
  s: f32,
  then: opt(struct<NonNullable<PersonHold['then']>>({ do: enumOf(['station', 'stand', 'ladder'] as const), item: handle, number: uint })),
  length: opt(f32),
});

type Shown = Omit<Person, 'k' | 'timers' | 'body'> & Pick<Body, 'suit' | 'tool' | 'carries'>;
const shown = struct<Shown>({
  id: handle,
  account: handle,
  frame: place,
  mode: enumOf(PERSON_MODES),
  p: vec3,
  v: vec3f32,
  base: u16,
  seenTurn: u16,
  seenTilt: u16,
  pitch: i16,
  q: nullable(quat32),
  up: direction,
  hold: nullable(hold),
  values: array(sint, 32),
  suit: handleOrNull,
  tool: handleOrNull,
  carries: handleOrNull,
});
const HELMET = 1;
const LAMP = 2;
const BOOTS = 4;

function personOf({ suit, tool, carries, ...of }: Shown, worn: number, { k, pack, o2, hurtBy, ...timers }: Amounts): Person {
  return { ...of, k, timers, body: { suit, helmet: (worn & HELMET) !== 0, lamp: (worn & LAMP) !== 0, boots: (worn & BOOTS) !== 0, tool, pack, o2, hurt: hurtBy, carries } };
}

const person: Codec<Person> = {
  min: shown.min + 1 + amounts.min,
  write(w, p) {
    const b = p.body;
    shown.write(w, { ...p, suit: b.suit, tool: b.tool, carries: b.carries });
    w.u8((b.helmet ? HELMET : 0) | (b.lamp ? LAMP : 0) | (b.boots ? BOOTS : 0));
    amounts.write(w, { ...p.timers, k: p.k, pack: b.pack, o2: b.o2, hurtBy: b.hurt });
  },
  read(r) {
    const of = shown.read(r);
    const worn = r.u8();
    if (worn > 7) r.fail('badEnum');
    return personOf(of, worn, amounts.read(r));
  },
  random: (g) => personOf(shown.random(g), g.int(0, 7), amounts.random(g)),
};
export const personKeyFields: Codec<Omit<PersonKeyMessage, 'type'>> = struct<Omit<PersonKeyMessage, 'type'>>({ tick: sint, presence: uint, heard: uint, person });
