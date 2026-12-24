/**
 * What the high-rate messages share. Each is written by hand for size and speed, is a `Codec` like those the schema makes, and
 * adds `readInto(reader, frame)`, which decodes into a reusable frame: once its pools have grown to the sizes seen, decoding
 * allocates nothing, and neither does encoding into a reused `ByteWriter`.
 */
import { MAX_VARINT_SIGNED, WireEncodeError, type ByteReader, type ByteWriter } from './bytes';
import { ATT_15_MAX, isAttitude15, type Attitude15 } from './quant';
import type { Codec, Gen } from './schema';

export interface HotCodec<T> extends Codec<T> {
  readInto(r: ByteReader, out: T): void;
  /** A fresh frame to decode into. */
  frame(): T;
}

export const MAX_VESSELS = 4096;
export const MAX_ISLAND = 0xffffffff;

export function check(cond: boolean, msg: string): void {
  if (!cond) throw new WireEncodeError(msg);
}
export const isUint = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;
export const isSint = (v: number): boolean => Number.isSafeInteger(v) && Math.abs(v) <= MAX_VARINT_SIGNED;
export const isWithin = (v: number, max: number): boolean => Number.isInteger(v) && v >= -max && v <= max;

/** Grows a list of reusable objects. */
export class Pool<T> {
  private readonly items: T[] = [];
  constructor(private readonly make: () => T) {}
  at(i: number): T {
    while (this.items.length <= i) this.items.push(this.make());
    return this.items[i]!;
  }
}

/** Three times 15 bits, each in 16 of its own: the top bits of the first two are the index of the largest. */
export function writeAttitude15(w: ByteWriter, p: Attitude15): void {
  check(isAttitude15(p.qa, p.qb, p.qc) && isWithin(p.attLargest, 3) && p.attLargest >= 0, 'attitude: not the smaller three of a unit quaternion');
  w.u16((p.qa & 0x7fff) | ((p.attLargest & 1) << 15));
  w.u16((p.qb & 0x7fff) | ((p.attLargest >> 1) << 15));
  w.u16(p.qc & 0x7fff);
}

export function readAttitude15(r: ByteReader, p: Attitude15): void {
  const a = r.u16();
  const b = r.u16();
  const c = r.u16();
  p.attLargest = ((a >> 15) | ((b >> 15) << 1)) as 0 | 1 | 2 | 3;
  p.qa = (a << 17) >> 17;
  p.qb = (b << 17) >> 17;
  p.qc = (c << 17) >> 17;
  if (c > 0x7fff || !isAttitude15(p.qa, p.qb, p.qc)) r.fail('badValue');
}

export function randomAttitude15(g: Gen): Attitude15 {
  for (;;) {
    const p = { attLargest: g.int(0, 3) as 0 | 1 | 2 | 3, qa: g.int(-ATT_15_MAX, ATT_15_MAX), qb: g.int(-ATT_15_MAX, ATT_15_MAX), qc: g.int(-ATT_15_MAX, ATT_15_MAX) };
    if (isAttitude15(p.qa, p.qb, p.qc)) return p;
  }
}

/** An integer of any size a signed varint carries. */
export function randomSint(g: Gen): number {
  const k = g.int(0, 3);
  const m = k === 0 ? g.int(0, 63) : k === 1 ? g.int(0, 1e6) : k === 2 ? g.safeInt(4294967295) : g.safeInt(MAX_VARINT_SIGNED);
  return g.chance(0.5) && m !== 0 ? -m : m;
}

export function randomBytes(g: Gen, most: number, least = 0): Uint8Array {
  const out = new Uint8Array(g.int(least, most));
  for (let i = 0; i < out.length; i++) out[i] = g.int(0, 255);
  return out;
}

/** A value of its own of what a reused frame holds. */
export function copied<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Uint8Array) return v.slice() as T;
  if (Array.isArray(v)) return v.map(copied) as T;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) out[k] = copied((v as Record<string, unknown>)[k]);
  return out as T;
}
