/**
 * The numbers of a vessel: every numeric and boolean leaf of the vessel's own object graph, in ONE fixed
 * order, with a mark of the graph's shape. What a step changes of a vessel that keeps its structure is among
 * these leaves and nowhere else, so two vessels of one shape differ exactly by the leaves that differ, and a
 * vessel is made another by assigning them (the island's state-only outcome: src/sim/island/codec.ts).
 *
 * THE ORDER: depth first; an object's members by their names in code-unit order (never the order they were
 * put in: a vessel that was decoded and one that was assembled are walked alike); an array's and a typed
 * array's elements by index. LEFT OUT: the members named `def` (a part's definition), `vehicle` (a craft's
 * vehicle definition) and `struct` (the structure cache, derived): shared, never state; `stations` (every holder
 * of the vessel is given what hands and plans ask by itself, as inputs); and `name` (the
 * vessel's and its craft's labels, which the island's member blobs do not carry: a replica may hold others).
 *
 * THE SHAPE MARK is a hash over everything that is not a number or a boolean: the member names, the lengths
 * of the arrays, every string, and where a null stands. Two vessels with the same mark have the same leaves
 * in the same places; a vessel whose mark differs (a part gone, an anchor made, a pending action queued) is
 * not reached by leaves alone.
 */
import type { Vessel } from './types';

const SKIP = new Set(['def', 'vehicle', 'struct', 'name', 'stations']);

/** FNV-1a over the UTF-16 code units of a string, continued from `h`. */
function mix(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Called for every leaf in order: its holder, the member (a name or an index) and its value as a number. */
type Visit = (holder: Record<string, unknown> | unknown[] | Float64Array, key: string | number, value: number) => void;

function walk(x: unknown, holder: Record<string, unknown> | unknown[] | Float64Array, key: string | number, visit: Visit, mark: { h: number }): void {
  if (typeof x === 'number') {
    visit(holder, key, x);
    return;
  }
  if (typeof x === 'boolean') {
    mark.h = mix(mark.h, 'b');
    visit(holder, key, x ? 1 : 0);
    return;
  }
  if (x === null || x === undefined) {
    mark.h = mix(mark.h, 'n');
    return;
  }
  if (typeof x === 'string') {
    mark.h = mix(mix(mark.h, 's'), x);
    return;
  }
  if (Array.isArray(x)) {
    mark.h = mix(mark.h, `[${x.length}`);
    for (let i = 0; i < x.length; i++) walk(x[i], x, i, visit, mark);
    return;
  }
  if (ArrayBuffer.isView(x)) {
    const a = x as unknown as Float64Array;
    mark.h = mix(mark.h, `t${a.length}`);
    for (let i = 0; i < a.length; i++) visit(a, i, a[i]!);
    return;
  }
  if (typeof x === 'object') {
    const o = x as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    mark.h = mix(mark.h, '{');
    for (const k of keys) {
      if (SKIP.has(k)) continue;
      mark.h = mix(mix(mark.h, k), ':');
      walk(o[k], o, k, visit, mark);
    }
    mark.h = mix(mark.h, '}');
  }
}

/** The leaves of a vessel in order, appended to `out`, and the mark of its shape. */
export function vesselLeaves(vessel: Vessel, out: number[]): number {
  const mark = { h: 0x811c9dc5 };
  walk(vessel, [], 0, (_holder, _key, value) => out.push(value), mark);
  return mark.h;
}

/**
 * Give a vessel the leaves `values` at the places `indices` (ascending, by the order of `vesselLeaves`).
 * Returns the mark of the vessel's shape and the number of its leaves: the caller holds both against what the
 * sender stated BEFORE it trusts the result (a vessel of another shape has other leaves at those places).
 */
export function setVesselLeaves(vessel: Vessel, indices: readonly number[], values: readonly number[]): { shape: number; count: number } {
  const mark = { h: 0x811c9dc5 };
  let at = 0;
  let next = 0;
  walk(
    vessel,
    [],
    0,
    (holder, key, was) => {
      if (next < indices.length && indices[next] === at) {
        const v = values[next]!;
        const slot = holder as Record<string | number, unknown>;
        slot[key] = typeof slot[key] === 'boolean' ? v !== 0 : v;
        next++;
      }
      void was;
      at++;
    },
    mark,
  );
  return { shape: mark.h, count: at };
}

/** The speed of light, m/s; what turns by as many rad/s has points a metre out that go as fast. */
const LIGHT = 299_792_458;

/** Where a vessel is, how it moves and turns are numbers a ship can have. (One sum of all: a number that is none, or has no end, leaves it no number. An attitude is about of length one.) */
export function sound({ r, v, q, w }: Vessel): boolean {
  const all = r.x + r.y + r.z;
  return all - all === 0 && Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z) < LIGHT && Math.abs(w.x) + Math.abs(w.y) + Math.abs(w.z) < LIGHT && Math.abs(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w - 1) < 0.5;
}

/** Every number of a vessel that is none, or of a part of it that has no end, is made nought and named by its place ("parts.capsule.temps.0"): what it was nobody knows any more, and it would spoil every step to come. (Its mass is worked out again of its parts.) */
export function mendLeaves(vessel: Vessel): string[] {
  const named: string[] = [];
  const look = (x: Record<string, unknown>, at: string): void => {
    for (const k of Object.keys(x)) {
      const y = x[k];
      if (SKIP.has(k) || k === 'mp') continue;
      if (typeof y === 'number' && (Number.isNaN(y) || (at.startsWith('parts.') && !Number.isFinite(y)))) {
        x[k] = 0;
        named.push(at + k);
      } else if (typeof y === 'object' && y !== null) look(y as Record<string, unknown>, `${at}${(y as { instanceId?: string }).instanceId ?? k}.`);
    }
  };
  look(vessel as unknown as Record<string, unknown>, '');
  return named;
}

/** The places, in the order of `vesselLeaves`, of the thirteen leaves of a vessel's pose and rates (`r`, `v`, `q`, `w`), ascending. */
export function poseLeaves(vessel: Vessel): number[] {
  const out: number[] = [];
  let at = 0;
  walk(
    vessel,
    [],
    0,
    (holder) => {
      const h: unknown = holder;
      if (h === vessel.r || h === vessel.v || h === vessel.q || h === vessel.w) out.push(at);
      at++;
    },
    { h: 0 },
  );
  return out;
}

/** Two numbers are the same leaf value: the same bits (NaN equals NaN, +0 differs from -0). */
export const sameLeaf = (a: number, b: number): boolean => Object.is(a, b);
