/**
 * A KIND WHOSE STATE IS A FLAT RECORD: numbers, flags, words, and lists of numbers or flags whose length its definition fixes.
 * Its copies and its place in a rollback copy follow from the state's own fields, so the kind's file says what a new module is
 * like and what it does, and nothing of how it is kept.
 */
import type { StateBuffer } from '../state';
import type { DefOf, KindHooks, StateOf } from './kind';
import type { ModuleType } from '@/core/contracts/modules';

type Leaf = number | boolean | string | null;
type Flat = Record<string, Leaf | number[] | boolean[]>;

function copy(state: Flat): Flat {
  const out: Flat = { ...state };
  for (const k in out) {
    const v = out[k]!;
    if (Array.isArray(v)) out[k] = v.slice() as number[] | boolean[];
  }
  return out;
}

/** Every field in the order of a new module's: a number or a flag into `a`, a word into the references. */
function write(b: StateBuffer, a: Float64Array, n: number, state: Flat): number {
  for (const k in state) {
    if (k === 'type') continue;
    const v = state[k]!;
    if (Array.isArray(v)) for (let i = 0; i < v.length; i++) a[n++] = Number(v[i]);
    else if (typeof v === 'number' || typeof v === 'boolean') a[n++] = Number(v);
    else b.refs[b.r++] = v;
  }
  return n;
}

function read(b: StateBuffer, a: Float64Array, n: number, state: Flat): number {
  for (const k in state) {
    if (k === 'type') continue;
    const v = state[k]!;
    if (Array.isArray(v)) {
      const flags = typeof v[0] === 'boolean';
      for (let i = 0; i < v.length; i++) (v as Leaf[])[i] = flags ? a[n++] !== 0 : a[n++]!;
    } else if (typeof v === 'number') state[k] = a[n++]!;
    else if (typeof v === 'boolean') state[k] = a[n++] !== 0;
    else state[k] = b.refs[b.r++] as string | null;
  }
  return n;
}

/** The hooks every kind must have, for a kind that keeps a flat state; what it does is laid over them. */
export const flat = <K extends ModuleType>(kind: K, create: (def: DefOf<K>) => StateOf<K>): Pick<KindHooks<K>, 'kind' | 'create' | 'copy' | 'write' | 'read' | 'work'> => ({
  kind,
  create,
  copy: (s) => copy(s as unknown as Flat) as unknown as StateOf<K>,
  write: (b, a, n, s) => write(b, a, n, s as unknown as Flat),
  read: (b, a, n, s) => read(b, a, n, s as unknown as Flat),
  work: 0,
});
