/**
 * A PERSON AS BYTES, exact to the last bit: in the island's bytes, in its hash, and in the input that brings somebody in. (What a page
 * is told of others is rounded and smaller: src/net/codec/people.ts.)
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { Person, PersonHold, PersonMode } from '@/core/contracts/person';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { Reader, Writer } from '../vessel/codec';

const MODES: readonly PersonMode[] = ['stand', 'air', 'ladder', 'station', 'path', 'float', 'swim', 'down'];
const THEN: readonly NonNullable<PersonHold['then']>['do'][] = ['station', 'stand', 'ladder'];
const FRAMES: readonly FrameRef['kind'][] = ['body', 'part', 'orbit'];
/** Texts of a person are ids; none is longer than this. */
const LONGEST = 4096;

const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });

function wText(w: Writer, s: string): void {
  const b = utf8.encode(s);
  w.uint(b.length);
  w.bytes(b);
}
function rText(r: Reader): string {
  const n = r.uint();
  if (n > LONGEST) throw new Error(`person codec: an id of ${n} bytes`);
  return text.decode(r.bytes(n));
}
function wMaybe(w: Writer, s: string | null | undefined): void {
  w.bool(s !== null && s !== undefined);
  if (s !== null && s !== undefined) wText(w, s);
}
const rMaybe = (r: Reader): string | null => (r.bool() ? rText(r) : null);

export function wVec(w: Writer, v: Vec3): void {
  w.num(v.x);
  w.num(v.y);
  w.num(v.z);
}
export const rVec = (r: Reader): Vec3 => ({ x: r.num(), y: r.num(), z: r.num() });
export function wQuat(w: Writer, q: Quat): void {
  wVec(w, q);
  w.num(q.w);
}
export const rQuat = (r: Reader): Quat => ({ x: r.num(), y: r.num(), z: r.num(), w: r.num() });

function oneOf<T>(list: readonly T[], i: number, what: string): T {
  const x = list[i];
  if (x === undefined) throw new Error(`person codec: ${i} is no ${what}`);
  return x;
}

function wFrame(w: Writer, f: FrameRef): void {
  w.u8(FRAMES.indexOf(f.kind));
  if (f.kind !== 'part') return wText(w, f.body);
  wText(w, f.craft);
  wText(w, f.part);
  wMaybe(w, f.joint);
}
function rFrame(r: Reader): FrameRef {
  const kind = oneOf(FRAMES, r.u8(), 'frame');
  if (kind !== 'part') return { kind, body: rText(r) };
  const craft = rText(r);
  const part = rText(r);
  const joint = rMaybe(r);
  return { kind, craft, part, ...(joint === null ? {} : { joint }) };
}

function wHold(w: Writer, h: PersonHold): void {
  wText(w, h.key.craft);
  wText(w, h.key.part);
  wText(w, h.item);
  w.num(h.s);
  w.bool(h.then !== undefined);
  if (h.then !== undefined) {
    w.u8(THEN.indexOf(h.then.do));
    wText(w, h.then.item);
    w.uint(h.then.number);
  }
  w.bool(h.length !== undefined);
  if (h.length !== undefined) w.num(h.length);
}
function rHold(r: Reader): PersonHold {
  const h: PersonHold = { key: { craft: rText(r), part: rText(r) }, item: rText(r), s: r.num() };
  if (r.bool()) h.then = { do: oneOf(THEN, r.u8(), 'end of a path'), item: rText(r), number: r.uint() };
  if (r.bool()) h.length = r.num();
  return h;
}

export function writePerson(w: Writer, p: Person): void {
  wText(w, p.id);
  wText(w, p.account);
  wFrame(w, p.frame);
  w.u8(MODES.indexOf(p.mode));
  wVec(w, p.p);
  wVec(w, p.v);
  wVec(w, p.up);
  w.u16(p.base);
  w.u16(p.seenTurn);
  w.u16(p.seenTilt);
  w.int(p.pitch);
  w.num(p.k);
  const { coyote, hurt, water, still, tip } = p.timers;
  for (const t of [coyote, hurt, water, still, tip]) w.num(t);
  w.bool(p.q !== null);
  if (p.q !== null) wQuat(w, p.q);
  w.bool(p.hold !== null);
  if (p.hold !== null) wHold(w, p.hold);
  const b = p.body;
  wMaybe(w, b.suit);
  w.u8((b.helmet ? 1 : 0) | (b.lamp ? 2 : 0) | (b.boots ? 4 : 0));
  wMaybe(w, b.tool);
  w.num(b.pack);
  w.num(b.o2);
  w.num(b.hurt);
  wMaybe(w, b.carries);
  w.uint(p.values.length);
  for (const v of p.values) w.int(v);
}

export function readPerson(r: Reader): Person {
  const id = rText(r);
  const account = rText(r);
  const frame = rFrame(r);
  const mode = oneOf(MODES, r.u8(), 'mode');
  const p = rVec(r);
  const v = rVec(r);
  const up = rVec(r);
  const base = r.u16();
  const seenTurn = r.u16();
  const seenTilt = r.u16();
  const pitch = r.int();
  const k = r.num();
  const timers = { coyote: r.num(), hurt: r.num(), water: r.num(), still: r.num(), tip: r.num() };
  const q = r.bool() ? rQuat(r) : null;
  const hold = r.bool() ? rHold(r) : null;
  const suit = rMaybe(r);
  const worn = r.u8();
  const body = { suit, helmet: (worn & 1) !== 0, lamp: (worn & 2) !== 0, boots: (worn & 4) !== 0, tool: rMaybe(r), pack: r.num(), o2: r.num(), hurt: r.num(), carries: rMaybe(r) };
  const values: number[] = [];
  for (let n = r.uint(); n > 0; n--) values.push(r.int());
  return { id, account, frame, mode, p, v, base, seenTurn, seenTilt, pitch, k, timers, q, up, hold, body, values };
}

export function encodePerson(p: Person): Uint8Array {
  const w = new Writer();
  writePerson(w, p);
  return w.done();
}

/** Null: the bytes are not one person, whole and with a place. */
export function decodePerson(bytes: Uint8Array): Person | null {
  try {
    const r = new Reader(bytes);
    const p = readPerson(r);
    const numbers = [p.p.x, p.p.y, p.p.z, p.v.x, p.v.y, p.v.z, p.up.x, p.up.y, p.up.z, p.k, ...Object.values(p.timers), p.body.hurt, p.hold?.s ?? 0, p.hold?.length ?? 0];
    return r.left === 0 && numbers.every(Number.isFinite) ? p : null;
  } catch {
    return null;
  }
}

/** The same person, sharing nothing that is written to. */
export const clonePerson = (p: Person): Person => ({
  ...p,
  p: { ...p.p }, v: { ...p.v }, up: { ...p.up }, timers: { ...p.timers }, q: p.q && { ...p.q },
  hold: p.hold && { ...p.hold, ...(p.hold.then ? { then: { ...p.hold.then } } : {}) },
  body: { ...p.body }, values: p.values.slice(),
});
