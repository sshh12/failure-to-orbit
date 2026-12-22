/**
 * Documents as text, to the bit (the storage contract of src/core/contracts/universe.ts:
 * "numbers must come back to the bit, the sign of a zero included"). `JSON.stringify` writes -0 as `0`, and a
 * Postgres `jsonb` keeps neither the sign of a zero nor the text of a number, so every document a store or a
 * role link carries is this text: JSON in which a negative zero is written `-0` (which `JSON.parse` reads back
 * as -0), every other finite number as JavaScript's shortest round-trip form. A value no document keeps (a
 * number that is not finite, a typed array, an instance of a class) throws: it would not read back.
 */
import type { StoredValue } from '@/core/contracts/universe';

function write(value: unknown, out: string[], where: string): void {
  if (value === null || value === undefined) {
    out.push('null');
    return;
  }
  switch (typeof value) {
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`doc: ${where} holds the number ${value}, which no document keeps`);
      out.push(Object.is(value, -0) ? '-0' : String(value));
      return;
    case 'string':
      out.push(JSON.stringify(value));
      return;
    case 'boolean':
      out.push(value ? 'true' : 'false');
      return;
    case 'object':
      break;
    default:
      throw new Error(`doc: ${where} holds a ${typeof value}, which no document keeps`);
  }
  if (Array.isArray(value)) {
    out.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out.push(',');
      write(value[i], out, where);
    }
    out.push(']');
    return;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new Error(`doc: ${where} holds a ${(value as object).constructor?.name ?? 'value of a class'}, which no document keeps`);
  out.push('{');
  let first = true;
  for (const k of Object.keys(value)) {
    const v = (value as Record<string, unknown>)[k];
    if (v === undefined) continue;
    if (!first) out.push(',');
    first = false;
    out.push(JSON.stringify(k), ':');
    write(v, out, where);
  }
  out.push('}');
}

/** The text of a document; `where` names it in the error of a value no document keeps. */
export function docToText(value: unknown, where = 'a document'): string {
  const out: string[] = [];
  write(value, out, where);
  return out.join('');
}

/** The document of a text written by `docToText`. */
export function docFromText(text: string): StoredValue {
  return JSON.parse(text) as StoredValue;
}
