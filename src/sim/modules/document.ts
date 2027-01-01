/**
 * THE MODULES OF A PART IN THE DOCUMENT OF A PARKED CRAFT: by the module's name and the field's, what `FieldDef.save` says is
 * kept and is not what a new module has. So a document outlives a change of a part: a name it has that the part has not is
 * passed over, and what it does not say is as new.
 *
 * A kind that starts from the vehicle's file (`ModuleKind.place`: the crew in their seats) says all it keeps. What it has as
 * new is not what the reader's part has, and people who got out would be aboard again.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { StateBlock } from '@/core/contracts/settlement';
import type { PartRuntime } from '../vessel/types';
import { FLAG, FLAGS, homeOf, NUMBER, NUMBERS, putValue, VECTOR, WORD, type Slot } from './fields';
import { createModuleRt, createModuleState, kindOf, layoutsOf, moduleIdsOf } from './index';

type Said = StateBlock[string];

/** The value as a document has it; undefined for null, which a document leaves out. */
function said(s: Slot, state: object, record: object): Said | undefined {
  const x = homeOf(s, state, record)?.[s.key] ?? null;
  if (x === null) return undefined;
  if (s.form === FLAGS) return (x as boolean[]).map(Number);
  if (s.form === VECTOR) return [(x as Record<string, number>)['x']!, (x as Record<string, number>)['y']!, (x as Record<string, number>)['z']!];
  return s.form === NUMBERS ? (x as number[]).slice() : (x as Said);
}

const same = (a: Said | undefined, b: Said | undefined): boolean => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b);

/** What the modules of a part keep while it is parked; a module that is as new says nothing, unless the vehicle's file set it up. */
export function moduleBlocks(p: PartRuntime): Record<string, StateBlock> {
  const out: Record<string, StateBlock> = {};
  const layouts = layoutsOf(p.def);
  const ids = moduleIdsOf(p.def);
  layouts.forEach((layout, m) => {
    const md = p.def.modules[m]!;
    const state = createModuleState(md);
    const rt = createModuleRt(md);
    const placed = kindOf(md.type).place !== undefined;
    const block: StateBlock = {};
    for (const s of layout) {
      if (!s.field.save) continue;
      const x = said(s, p.modules[m]!, p.rt[m]!);
      if (x !== undefined && (placed || !same(x, said(s, state, rt)))) block[s.field.name] = x;
    }
    if (Object.keys(block).length > 0) out[ids[m]!] = block;
  });
  return out;
}

// ---------------------------------------------------------------------------------------------- as others see it

const measured = ({ field }: Slot): boolean => field.as === 'f32' || field.as === 'f64';
const isShown = (s: Slot): boolean => s.field.save && (s.field.shown ?? !measured(s));
const atEnd = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : 0.5);
/** A value as others are told it: of what is measured only which end it is at, so it is the same whenever somebody looks. */
const roughly = (s: Slot, x: Said): Said => (!measured(s) ? x : Array.isArray(x) ? x.map(atEnd) : atEnd(x as number));

/** What of the blocks of a part others are told (`FieldDef.shown`). */
export function shownBlocks(def: PartDef, blocks: Readonly<Record<string, StateBlock>>): Record<string, StateBlock> {
  const out: Record<string, StateBlock> = {};
  const ids = moduleIdsOf(def);
  layoutsOf(def).forEach((layout, m) => {
    const block = blocks[ids[m]!];
    if (block === undefined) return;
    const told: StateBlock = {};
    for (const s of layout) if (isShown(s) && Object.hasOwn(block, s.field.name)) told[s.field.name] = roughly(s, block[s.field.name]!);
    if (Object.keys(told).length > 0) out[ids[m]!] = told;
  });
  return out;
}

const shownSlots = new WeakMap<PartDef, readonly (readonly [m: number, slot: Slot])[]>();

/** The same of a part in flight, to compare with what it was: it is asked for often, and nothing is written down. */
export function shownValues(p: PartRuntime): string {
  let slots = shownSlots.get(p.def);
  if (slots === undefined) shownSlots.set(p.def, (slots = layoutsOf(p.def).flatMap((layout, m) => layout.filter(isShown).map((s) => [m, s] as const))));
  let out = '';
  for (const [m, s] of slots) {
    const x = said(s, p.modules[m]!, p.rt[m]!);
    out += `${x === undefined ? '' : roughly(s, x)};`;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------- reading

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The value a document's says, or undefined where it does not fit the field. */
function meant(s: Slot, x: unknown): unknown {
  switch (s.form) {
    case NUMBER:
      return isNumber(x) ? x : undefined;
    case FLAG:
      return typeof x === 'boolean' ? x : undefined;
    case WORD:
      return typeof x === 'string' && (s.field.words?.includes(x) ?? true) ? x : undefined;
  }
  if (!Array.isArray(x) || x.length !== s.count || !x.every(isNumber)) return undefined;
  if (s.form === VECTOR) return { x: x[0], y: x[1], z: x[2] };
  return s.form === FLAGS ? x.map((y) => y !== 0) : x.slice();
}

/** Put what a document says into the modules of a part made new, bare or as the vehicle's file places it. What a part set says of itself is settled after it (`settleStored`). */
export function setModuleBlocks(p: PartRuntime, blocks: Readonly<Record<string, StateBlock>>): void {
  const layouts = layoutsOf(p.def);
  const ids = moduleIdsOf(p.def);
  layouts.forEach((layout, m) => {
    const block = Object.hasOwn(blocks, ids[m]!) ? blocks[ids[m]!]! : undefined;
    if (block === undefined) return;
    for (const s of layout) {
      if (!s.field.save || !Object.hasOwn(block, s.field.name)) continue;
      const x = meant(s, block[s.field.name]);
      if (x !== undefined) putValue(s, p.modules[m]!, p.rt[m]!, x);
    }
  });
}
