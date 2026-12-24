/**
 * THE FIELDS OF THE MODULES ON THE WIRE, by their tables (`FieldDef.wire`): what changed of a vessel's modules since it was last
 * told, for one that has the same parts. The bytes are entries of
 *
 *   part varuint | module u8 | mask varuint, one bit per field of the round, the first of the table lowest | integers of those fields
 *
 * A value is a whole number of its field's quantum, zigzag where it may be negative; one that may be null is 0 for null, else one
 * more than that. A word is its place among its field's, flags are bits, 32 to an integer.
 */
import type { FieldDef } from '@/core/contracts/modules';
import { Reader, VesselDecodeError, Writer } from '../vessel/codec';
import type { PartRuntime, Vessel } from '../vessel/types';
import { FLAG, FLAGS, homeOf, NUMBER, putValue, VECTOR, WORD, type Layout, type Slot } from './fields';
import { layoutsOf } from './index';

/** `fast`: told when it changes. `slow`: twice a second. */
export type WireRound = Exclude<FieldDef['wire'], 'never'>;

const BITS = 32;
const integers = (s: Slot): number => (s.form === FLAGS ? Math.ceil(s.count / BITS) : s.count);
const signed = (f: FieldDef): boolean => f.as === 'i32' || f.as === 'f32' || f.as === 'f64';

const ROUNDS = new WeakMap<Layout, Record<WireRound, readonly Slot[]>>();
function slotsOf(layout: Layout, round: WireRound): readonly Slot[] {
  let r = ROUNDS.get(layout);
  if (r === undefined) ROUNDS.set(layout, (r = { fast: layout.filter((s) => s.field.wire === 'fast'), slow: layout.filter((s) => s.field.wire === 'slow') }));
  return r[round];
}

/** Every module that has fields of the round, in the order of the bytes. */
function eachModule(v: Vessel, round: WireRound, visit: (slots: readonly Slot[], part: number, module: number, p: PartRuntime) => void): void {
  for (let i = 0; i < v.parts.length; i++) {
    const p = v.parts[i]!;
    const layouts = layoutsOf(p.def);
    for (let m = 0; m < layouts.length; m++) {
      const slots = slotsOf(layouts[m]!, round);
      if (slots.length > 0) visit(slots, i, m, p);
    }
  }
}

const whole = (x: number, quantum: number): number => (Number.isFinite(x) ? Math.round(x / quantum) + 0 : 0);

/** The values of a round as the wire's integers (NaN = null): what `writeWireFields` compares. */
export function wireValues(v: Vessel, round: WireRound): Float64Array {
  const out: number[] = [];
  eachModule(v, round, (slots, _part, m, p) => {
    for (const s of slots) {
      const q = s.field.quantum ?? 1;
      const x = homeOf(s, p.modules[m]!, p.rt[m]!)?.[s.key] ?? null;
      if (x === null) out.push(NaN);
      else if (s.form === NUMBER) out.push(whole(x as number, q));
      else if (s.form === FLAG) out.push(x === true ? 1 : 0);
      else if (s.form === WORD) out.push(s.field.words!.indexOf(x as string));
      else if (s.form === VECTOR) for (const k of ['x', 'y', 'z'] as const) out.push(whole((x as Record<string, number>)[k]!, q));
      else if (s.form === FLAGS) {
        const flags = x as boolean[];
        for (let k = 0; k < s.count; k += BITS) out.push(flags.slice(k, k + BITS).reduce((sum, on, b) => sum + (on ? 2 ** b : 0), 0));
      } else for (const y of x as number[]) out.push(whole(y, q));
    }
  });
  return Float64Array.from(out);
}

/**
 * The bytes of a round: the fields whose values in `now` differ from `since`, the values last told of the same vessel; null for
 * `since`, or values of another set of parts, tells them all. Null = nothing changed.
 */
export function writeWireFields(v: Vessel, round: WireRound, now: Float64Array, since: Float64Array | null): Uint8Array | null {
  const all = since === null || since.length !== now.length;
  const w = new Writer();
  let at = 0;
  eachModule(v, round, (slots, part, m) => {
    let mask = 0;
    const said: (() => void)[] = [];
    slots.forEach((s, bit) => {
      const from = at;
      const n = integers(s);
      at += n;
      let changed = all;
      for (let k = from; !changed && k < at; k++) changed = !Object.is(now[k], since![k]);
      if (!changed) return;
      mask += 2 ** bit;
      said.push(() => {
        for (let k = from; k < from + n; k++) {
          const x = now[k]!;
          const code = Number.isNaN(x) ? -1 : signed(s.field) ? (x < 0 ? -2 * x - 1 : 2 * x) : x;
          w.uint(s.field.none === true ? code + 1 : code);
        }
      });
    });
    if (mask === 0) return;
    w.uint(part);
    w.u8(m);
    w.uint(mask);
    for (const say of said) say();
  });
  return w.length === 0 ? null : w.done();
}

/** Put what `writeWireFields` wrote into a vessel of the same parts. Throws (`VesselDecodeError`) where it does not fit it. */
export function readWireFields(v: Vessel, round: WireRound, bytes: Uint8Array): void {
  const r = new Reader(bytes);
  while (r.left > 0) {
    const part = r.uint();
    const m = r.u8();
    let mask = r.uint();
    const p = v.parts[part];
    const layout = p && layoutsOf(p.def)[m];
    if (p === undefined || layout === undefined) throw new VesselDecodeError('block', `fields of a module ${m} of part ${part}, which vessel "${v.id}" does not have`);
    for (const s of slotsOf(layout, round)) {
      const on = mask % 2 === 1;
      mask = Math.floor(mask / 2);
      if (!on) continue;
      const { field } = s;
      const get = (): number | null => {
        const code = r.uint() - (field.none === true ? 1 : 0);
        if (code < 0) return null;
        return signed(field) ? (code % 2 === 1 ? -(code + 1) / 2 : code / 2) : code;
      };
      const scaled = (): number | null => {
        const x = get();
        if (x === null) return null;
        // (By division where the quantum is a part of one: 0.3 is 300 / 1000, and 300 times 0.001 is not.)
        const q = field.quantum ?? 1;
        const y = q < 1 ? x / Math.round(1 / q) : x * q;
        return field.as === 'f32' ? Math.fround(y) : y;
      };
      let x: unknown;
      if (s.form === WORD) {
        const i = get();
        x = i === null ? null : field.words![i];
        if (x === undefined) throw new VesselDecodeError('block', `unknown "${field.name}" ${i}`);
      } else if (s.form === FLAG) x = get() === 1;
      else if (s.form === NUMBER) x = scaled();
      else if (s.form === VECTOR) x = { x: scaled(), y: scaled(), z: scaled() };
      else if (s.form === FLAGS) {
        const flags: boolean[] = [];
        for (let k = 0; k < s.count; k += BITS) {
          const bits = get()!;
          for (let b = 0; b < BITS && k + b < s.count; b++) flags.push(Math.floor(bits / 2 ** b) % 2 === 1);
        }
        x = flags;
      } else x = Array.from({ length: s.count }, scaled);
      putValue(s, p.modules[m]!, p.rt[m]!, x);
    }
    if (mask !== 0) throw new VesselDecodeError('block', `fields that a module ${m} of part ${part} does not have`);
  }
}
