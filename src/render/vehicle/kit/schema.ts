import type { WallDef } from '@/core/contracts/form';
import type { MeshBuilder } from '../geom/builder';

/** One argument of a piece. `or`: its value when a look leaves it out; without it the argument must be given. Lengths are metres. */
export type ArgDef =
  | { is: 'number'; over?: number; or?: number }
  | { is: 'numbers'; size: number; or?: number[] }
  /** A list of points or sections, `size` numbers each. */
  | { is: 'rows'; size: number; or?: number[][] }
  /** Several outlines of [x, y]. */
  | { is: 'outlines'; or?: number[][][] }
  | { is: 'word'; of: readonly string[]; or?: string }
  | { is: 'text'; or?: string }
  | { is: 'flag'; or?: boolean };

export interface PieceContext {
  /** 0 as near as one can stand .. 3 a shape at the horizon. A piece makes its own coarser levels. */
  level: 0 | 1 | 2 | 3;
  /** The wall this piece is the skin of, and what its openings left of it, [u0, v0, u1, v1] each: the very cells its solids are made of. */
  wall?: { def: WallDef; cells: readonly (readonly [number, number, number, number])[] };
  mirrored: boolean;
  /** What is made from here on belongs to this face group of the piece and gets the material the look gives it. */
  face(group: string): void;
  /** The same for a mark that is laid over the face it is painted on, which stays whole. Absent: a mark is let into its face. */
  lay?(group: string): void;
}

/** `args` have been through `argsOf`: every argument is there and has its type. UVs in metres; vertex colour carries baked shade. */
export type MakePiece = (args: Readonly<Record<string, unknown>>, ctx: PieceContext, b: MeshBuilder) => void;

export interface PieceDef {
  id: string;
  faces: readonly string[];
  args: Readonly<Record<string, ArgDef>>;
  make: MakePiece;
}

/** A look that uses a piece nobody has made yet stops with its name instead of drawing a hole. */
export const notMade: MakePiece = () => {
  throw new Error('this piece cannot be made yet');
};

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isRow = (x: unknown, size: number): boolean => Array.isArray(x) && x.length === size && x.every(isNumber);
const isRows = (x: unknown, size: number): boolean => Array.isArray(x) && x.length > 0 && x.every((row) => isRow(row, size));

/** What is wrong with a value, or null. */
function fault(def: ArgDef, x: unknown): string | null {
  switch (def.is) {
    case 'number':
      if (!isNumber(x)) return 'must be a number';
      return def.over !== undefined && x <= def.over ? `must be over ${def.over}` : null;
    case 'numbers':
      return isRow(x, def.size) ? null : `must be ${def.size} numbers`;
    case 'rows':
      return isRows(x, def.size) ? null : `must be a list of ${def.size} numbers each`;
    case 'outlines':
      return Array.isArray(x) && x.every((o) => isRows(o, 2)) ? null : 'must be a list of outlines, 2 numbers a point';
    case 'word':
      return typeof x === 'string' && def.of.includes(x) ? null : `must be one of ${def.of.join(', ')}`;
    case 'text':
      return typeof x === 'string' && x !== '' ? null : 'must be a text';
    case 'flag':
      return typeof x === 'boolean' ? null : 'must be true or false';
  }
}

/** The arguments of a piece, with what was left out filled in. Whatever is wrong is added to `errors`, each with `where` it stands. */
export function argsOf(piece: PieceDef, given: Readonly<Record<string, unknown>>, where: string, errors: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(piece.args, name)) errors.push(`${where}: piece "${piece.id}" has no argument "${name}"`);
  }
  for (const [name, def] of Object.entries(piece.args)) {
    const x = Object.hasOwn(given, name) ? given[name] : def.or;
    const wrong = x === undefined ? 'is missing' : fault(def, x);
    if (wrong !== null) errors.push(`${where}: "${name}" of piece "${piece.id}" ${wrong}`);
    else out[name] = x;
  }
  return out;
}
