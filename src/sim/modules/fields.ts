/**
 * THE STATE OF A MODULE BY ITS TABLE OF FIELDS (`ModuleKind.fields`): into bytes and back, into a rollback copy and back. The table
 * is held against a new module's state once per definition, and what comes of it is kept (`Layout`).
 */
import type { FieldDef, ModuleDefBase } from '@/core/contracts/modules';
import type { Reader, Writer } from '../vessel/codec';
import type { StateBuffer } from '../vessel/state';
import type { ModuleKind } from './kind';

/** How a field's value lies in the state. */
export const NUMBER = 0;
export const FLAG = 1;
/** A string, or null. */
export const WORD = 2;
export const NUMBERS = 3;
export const FLAGS = 4;
/** `{ x, y, z }`. */
export const VECTOR = 5;

type Holder = Record<string, unknown>;
interface Vector {
  x: number;
  y: number;
  z: number;
}

export interface Slot {
  readonly field: FieldDef;
  /** It is in the run-time record, not in the state. */
  readonly inRecord: boolean;
  readonly form: number;
  /** Values it has. */
  readonly count: number;
  /** The member it is, and for `a.b` the member `a` it is in; null = the state itself. */
  readonly key: string;
  readonly inside: string | null;
}

export type Layout = readonly Slot[];

const shapeOf = (x: unknown): { form: number; count: number } | null => {
  if (typeof x === 'number') return { form: NUMBER, count: 1 };
  if (typeof x === 'boolean') return { form: FLAG, count: 1 };
  if (typeof x === 'string') return { form: WORD, count: 1 };
  if (Array.isArray(x)) return { form: x.some((y) => typeof y === 'boolean') ? FLAGS : NUMBERS, count: x.length };
  if (typeof x === 'object' && x !== null && Object.keys(x).length === 3 && 'x' in x && 'y' in x && 'z' in x) return { form: VECTOR, count: 3 };
  return null;
};

/** The layout of the modules a definition makes. Throws when the table and the state do not name the same members. */
export function layoutOf(kind: ModuleKind<ModuleDefBase, { type: string }, unknown, { type: string }>, def: ModuleDefBase): Layout {
  const state = kind.create(def) as Holder;
  const record = (kind.createRuntime?.(def) ?? {}) as Holder;
  const bad = (why: string): never => {
    throw new Error(`module kind "${kind.type}": ${why}`);
  };
  const named = new Set<string>();
  const slots = kind.fields(def).map((field): Slot => {
    const [first, second] = field.name.split('.') as [string, string | undefined];
    const inRecord = !(first in state);
    const home = inRecord ? record : state;
    if (!(first in home) || first === 'type') bad(`the field "${field.name}" is not in its state`);
    named.add(`${inRecord ? 'record' : 'state'} ${first}`);
    if (field.as === 'text' && field.words === undefined && field.wire !== 'never') bad(`the field "${field.name}" is an id: the wire's rounds carry numbers`);
    const place = { field, inRecord, key: second ?? first, inside: second === undefined ? null : first };
    const x = home[first];
    // (A member that is null when new says nothing of its shape: the table does.)
    if (second !== undefined || x === null) {
      if (field.none !== true) bad(`the field "${field.name}" is null when new and is not said to be`);
      return { ...place, form: field.as === 'text' ? WORD : NUMBER, count: 1 };
    }
    const shape = shapeOf(x) ?? bad(`the field "${field.name}" is neither a number, a flag, a word, a list nor a vector`);
    const listed = field.length ?? 1;
    if (listed > 0 && shape.form >= NUMBERS && listed !== shape.count) bad(`the field "${field.name}" has ${shape.count} values, the table says ${listed}`);
    if (shape.count > 0 && ((field.as === 'bool') !== (shape.form === FLAG || shape.form === FLAGS) || (field.as === 'text') !== (shape.form === WORD))) bad(`the field "${field.name}" is not held as "${field.as}"`);
    return { ...place, ...shape, form: shape.count === 0 && field.as === 'bool' ? FLAGS : shape.form };
  });
  for (const [home, words] of [[state, 'state'], [record, 'record']] as const) for (const k of Object.keys(home)) if (k !== 'type' && !named.has(`${words} ${k}`)) bad(`no field names "${k}" of its state`);
  if (slots.length > 48) bad('more than 48 fields');
  return slots;
}

/** The object a slot's member is in; null = there is none now. */
export const homeOf = (slot: Slot, state: object, record: object): Holder | null => {
  const home = (slot.inRecord ? record : state) as Holder;
  return slot.inside === null ? home : (home[slot.inside] as Holder | null);
};

/** Set a member of a member, or take the whole away (`value` null). */
function setInside(slot: Slot, state: object, record: object, value: unknown): void {
  const home = (slot.inRecord ? record : state) as Holder;
  const inner = home[slot.inside!] as Holder | null;
  if (value === null) home[slot.inside!] = null;
  else if (inner === null) home[slot.inside!] = { [slot.key]: value };
  // (Another object for another value: whoever holds the old one keeps what it said.)
  else if (inner[slot.key] !== value) home[slot.inside!] = { ...inner, [slot.key]: value };
}

/** Set a slot's value. Lists and vectors are filled where they lie: whoever holds one goes on reading it. */
export function putValue(slot: Slot, state: object, record: object, value: unknown): void {
  if (slot.inside !== null) {
    setInside(slot, state, record, value);
    return;
  }
  const home = (slot.inRecord ? record : state) as Holder;
  if (slot.form < NUMBERS) home[slot.key] = value;
  else if (slot.form === VECTOR) {
    const to = home[slot.key] as Vector;
    const from = value as Vector;
    to.x = from.x;
    to.y = from.y;
    to.z = from.z;
  } else {
    const to = home[slot.key] as unknown[];
    const from = value as unknown[];
    for (let k = 0; k < slot.count; k++) to[k] = from[k];
  }
}

/** A state that shares no object with `state`. */
export function copyState<S extends object>(state: S): S {
  const out = { ...state } as Holder;
  for (const k in out) {
    const v = out[k];
    if (typeof v === 'object' && v !== null) out[k] = Array.isArray(v) ? v.slice() : { ...v };
  }
  return out as S;
}

// ------------------------------------------------------------------------------------------- the rollback copy

/** Every value of a module into a rollback copy: numbers and flags into `a` from `n` on, words into the references; returns where the next number goes. */
export function writeCopy(b: StateBuffer, a: Float64Array, n: number, layout: Layout, state: object, record: object): number {
  for (let i = 0; i < layout.length; i++) {
    const slot = layout[i]!;
    const v = slot.inside === null ? (slot.inRecord ? (record as Holder) : (state as Holder))[slot.key] : (homeOf(slot, state, record)?.[slot.key] ?? null);
    switch (slot.form) {
      case NUMBER:
        a[n++] = v === null ? NaN : (v as number);
        break;
      case FLAG:
        a[n++] = v === true ? 1 : 0;
        break;
      case WORD:
        b.refs[b.r++] = v;
        break;
      case VECTOR: {
        const p = v as Vector;
        a[n++] = p.x;
        a[n++] = p.y;
        a[n++] = p.z;
        break;
      }
      case FLAGS: {
        const list = v as boolean[];
        for (let k = 0; k < list.length; k++) a[n++] = list[k] ? 1 : 0;
        break;
      }
      default: {
        const list = v as number[];
        for (let k = 0; k < list.length; k++) a[n++] = list[k]!;
      }
    }
  }
  return n;
}

export function readCopy(b: StateBuffer, a: Float64Array, n: number, layout: Layout, state: object, record: object): number {
  for (let i = 0; i < layout.length; i++) {
    const slot = layout[i]!;
    if (slot.inside !== null) {
      const x = slot.form === WORD ? b.refs[b.r++] : a[n++]!;
      setInside(slot, state, record, Number.isNaN(x) ? null : x);
      continue;
    }
    const home = (slot.inRecord ? record : state) as Holder;
    switch (slot.form) {
      case NUMBER: {
        const x = a[n++]!;
        home[slot.key] = slot.field.none === true && Number.isNaN(x) ? null : x;
        break;
      }
      case FLAG:
        home[slot.key] = a[n++] !== 0;
        break;
      case WORD:
        home[slot.key] = b.refs[b.r++];
        break;
      case VECTOR: {
        const p = home[slot.key] as Vector;
        p.x = a[n++]!;
        p.y = a[n++]!;
        p.z = a[n++]!;
        break;
      }
      case FLAGS: {
        const list = home[slot.key] as boolean[];
        for (let k = 0; k < list.length; k++) list[k] = a[n++] !== 0;
        break;
      }
      default: {
        const list = home[slot.key] as number[];
        for (let k = 0; k < list.length; k++) list[k] = a[n++]!;
      }
    }
  }
  return n;
}

// ------------------------------------------------------------------------------------------------- the bytes

/** The flags of a part's modules, in their order: they go behind the other values, eight to a byte. */
export class Flags {
  private readonly on: boolean[] = [];
  put(x: boolean): void {
    this.on.push(x);
  }
  write(w: Writer): void {
    for (let i = 0; i < this.on.length; i += 8) w.u8(this.on.slice(i, i + 8).reduce((bits, x, k) => bits | (x ? 1 << k : 0), 0));
  }
}

/**
 * The values of a module in the table's order, each exact and in its shortest form; its flags into `flags`. `ref`: the place of
 * a string in the blob's table.
 */
export function writeFields(w: Writer, flags: Flags, ref: (s: string) => number, layout: Layout, state: object, record: object): void {
  for (const slot of layout) {
    const { field, form } = slot;
    const v = homeOf(slot, state, record)?.[slot.key] ?? null;
    const none = field.none === true;
    if (v === null && !none) throw new Error(`module codec: "${field.name}" is null`);
    if (form === WORD) {
      const at = v === null ? -1 : field.words === undefined ? ref(v as string) : field.words.indexOf(v as string);
      if (v !== null && at < 0) throw new Error(`module codec: "${v as string}" is not one of the words of "${field.name}"`);
      w.uint(none ? at + 1 : at);
    } else if (form === FLAG) flags.put(v as boolean);
    else if (form === FLAGS) for (const x of v as boolean[]) flags.put(x);
    else {
      if (none) {
        w.bool(v !== null);
        if (v === null) continue;
      }
      const put = (x: number): void => (field.as === 'f64' || field.as === 'f32' ? w.num(x) : field.as === 'i32' ? w.int(x) : w.uint(x));
      if (form === NUMBER) put(v as number);
      else if (form === NUMBERS) for (const x of v as number[]) put(x);
      else for (const k of ['x', 'y', 'z'] as const) put((v as Vector)[k]);
    }
  }
}

/** Read what `writeFields` wrote of a module, but its flags, into a new one. `text`: the string at a place of the blob's table. Null, or what is wrong. */
export function readFields(r: Reader, text: (i: number) => string, layout: Layout, state: object, record: object): string | null {
  for (const slot of layout) {
    const { field, form, count } = slot;
    if (form === FLAG || form === FLAGS) continue;
    const none = field.none === true;
    let v: unknown;
    if (form === WORD) {
      const at = r.uint() - (none ? 1 : 0);
      v = at < 0 ? null : field.words === undefined ? text(at) : field.words[at];
      if (v === undefined) return `unknown "${field.name}" ${at} (this build knows ${field.words!.length})`;
    } else {
      const real = field.as === 'f64' || field.as === 'f32';
      const get = (): number => (real ? r.num() : field.as === 'i32' ? r.int() : r.uint());
      if (none && !r.bool()) v = null;
      else if (form === NUMBER) v = get();
      else if (form === VECTOR) v = { x: get(), y: get(), z: get() };
      else {
        const list: number[] = [];
        for (let k = 0; k < count; k++) list.push(get());
        v = list;
      }
    }
    putValue(slot, state, record, v);
  }
  return null;
}

/** The flags of a part's modules, once every other value of them is read: the function gives the next. */
export function readFlags(r: Reader): () => boolean {
  let bits = 0;
  let left = 0;
  return () => {
    if (left === 0) {
      bits = r.u8();
      left = 8;
    }
    const on = (bits & 1) !== 0;
    bits >>= 1;
    left--;
    return on;
  };
}

export function readFlagFields(next: () => boolean, layout: Layout, state: object, record: object): void {
  for (const slot of layout) {
    if (slot.form === FLAG) putValue(slot, state, record, next());
    else if (slot.form === FLAGS) putValue(slot, state, record, Array.from({ length: slot.count }, next));
  }
}
