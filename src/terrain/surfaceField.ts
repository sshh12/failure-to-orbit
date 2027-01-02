/**
 * THE BOUND OF THE STABLE SURFACE BY PLACE (the contract's `stableSurfaceBoundAt`; the lead's decision of
 * 2026-12-01). surfaceBounds.ts proves how far the ground can stand above the stable surface anywhere on a body;
 * one number for a whole body makes the island's terrain regime begin as high over a plain as over the body's
 * worst mountain. Here the same proof is kept PER CELL of a cube-sphere grid and answered as a CONTINUOUS UPPER
 * ENVELOPE of the cells.
 *
 * THE FIELD. A grid of level F divides every face of the cube into 2^F x 2^F cells, uniform in the face
 * coordinates (s, t) of src/core/geo/cubeSphere.ts (a cell of the field is a whole number of cells of every
 * height tile it is made from). The exhaustive pass (tools/bodies/terrain-bounds.ts for tile sets of global
 * levels, tools/bodies/terrain-bounds-home.ts for the home bodies with their sparse levels) writes for each
 * cell the greatest value, over every baked tile of every level above the stable level R that reaches into the
 * cell, of (the tile's Bezier net - the net of its level-R ancestor on the same cells): the data part of
 * (ground - stable surface) at every point of the cell (surfaceBounds.ts, facts 1 to 3).
 *
 * THE ENVELOPE. A NODE is a corner of a cell; its value is the greatest value of the cells that touch it (four
 * inside a face, the cells of both faces along a cube edge, three at a cube corner: nodes are identified by
 * their point on the cube, so the two faces of an edge read the same values). At a point the envelope is the
 * bilinear interpolation, in the face coordinates of the cell the point lies in, of the cell's four nodes.
 *  - IT COVERS EVERY POINT OF EVERY CELL: a point lies in a cell C; each of C's four nodes touches C, so each of
 *    the four values is at least C's; a bilinear interpolation is a convex combination of its four values; so
 *    the envelope at the point is at least C's value, which bounds the ground over the stable surface there.
 *    (A point on a cell edge or a face edge lies in every cell that shares it, and the argument holds for each.)
 *  - IT HAS NO STEP: inside a face it is the bilinear interpolant of one grid of nodes; along a cube edge both
 *    faces interpolate linearly, in the edge's own coordinate, between the same two nodes. Its change per metre
 *    of ground is bounded by `slopeBound`.
 *
 * STORAGE. One byte a cell: the value in units of `unit` metres, rounded UP; the top code stands for the body's
 * greatest value (`max`), so a cell beyond 254 units is answered by the body's own bound. Rows of equal bytes
 * are run-length coded and the stream is base64 text in a generated module (provenFields.ts,
 * provenFieldsHome.ts) keyed by the content hash of the tile set, like the proofs: the field is part of what
 * the simulation IS (the trigger of the terrain regime), so it is compiled in with the code, the same on every
 * host, and never a file that one host has and another has not.
 */
import { CUBE_FACES, dirToFaceSt } from '../core/geo/cubeSphere';
import type { Vec3 } from '../core/math/vec3';

/** The code of a cell beyond 254 units: the body's greatest value. */
export const FIELD_TOP_CODE = 255;
/** The coarsest unit of a field, m: what rounding up costs at most. */
export const FIELD_MAX_UNIT = 16;

/** What a pass proved about (ground - stable surface) of one tile set as a whole (every number in metres). */
export interface SurfaceFieldBounds {
  /** The level whose surface is the stable surface the field is measured from (the resident level in use). */
  stableLevel: number;
  /** The deepest data level the pass covered (global and sparse): the tile set's deepest. */
  topLevel: number;
  /** The grid level F: 6 x 2^F x 2^F cells. */
  level: number;
  /** Metres per count of a cell's byte. */
  unit: number;
  /** The greatest data value anywhere on the body, rounded up to the centimetre: what the top code stands for. */
  max: number;
  /** What the pass does not reconcile and adds to every value (the seams of a streaming pass; 0 otherwise). */
  allowance: number;
  /** `coarse[c][L]`, c and L in 0..stableLevel: the greatest value anywhere of (surface of level L - surface of level c). */
  coarse: number[][];
  /** Per level 0..stableLevel: the greatest slope of the level's surface anywhere, m per m of ground. */
  slope: number[];
}

/** The same by place. */
export interface SurfaceFieldRecord extends SurfaceFieldBounds {
  /** The cells, index (face 2^F + y) 2^F + x: run-length coded bytes as base64 (`encodeFieldCells`). */
  cells: string;
}

/** The unit of a field whose greatest value is `max`: the smallest power of two that keeps it within 254 counts, at most FIELD_MAX_UNIT. */
export function fieldUnit(max: number): number {
  let unit = 1;
  while (unit < FIELD_MAX_UNIT && max > 254 * unit) unit *= 2;
  return unit;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += B64[a >> 2]! + B64[((a & 3) << 4) | (b >> 4)]! + (i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)]! : '=') + (i + 2 < bytes.length ? B64[c & 63]! : '=');
  }
  return out;
}

const B64_VALUE = new Int8Array(128).fill(-1);
for (let k = 0; k < B64.length; k++) B64_VALUE[B64.charCodeAt(k)] = k;
B64_VALUE['='.charCodeAt(0)] = 0;

function fromBase64(text: string): Uint8Array {
  if (text.length % 4 !== 0) throw new Error('surface field: the cells are not base64');
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = B64_VALUE[text.charCodeAt(i) & 127]!;
    const b = B64_VALUE[text.charCodeAt(i + 1) & 127]!;
    const c = B64_VALUE[text.charCodeAt(i + 2) & 127]!;
    const d = B64_VALUE[text.charCodeAt(i + 3) & 127]!;
    if (a < 0 || b < 0 || c < 0 || d < 0) throw new Error('surface field: the cells are not base64');
    const v = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = v >> 16;
    if (o < out.length) out[o++] = (v >> 8) & 255;
    if (o < out.length) out[o++] = v & 255;
  }
  return out;
}

/** The byte of a value: its count of units rounded up, the top code beyond 254. */
export function fieldCode(value: number, unit: number): number {
  if (!(value > 0)) return 0;
  const q = Math.ceil(value / unit);
  return q > 254 ? FIELD_TOP_CODE : q;
}

/**
 * The cells of a field as text: each value's byte (`fieldCode`), then runs: a control byte c < 128 is followed by
 * c + 1 bytes as they are, c >= 128 by one byte that stands c - 126 times (2 to 129).
 */
export function encodeFieldCells(values: ArrayLike<number>, unit: number): string {
  const n = values.length;
  const codes = new Uint8Array(n);
  for (let i = 0; i < n; i++) codes[i] = fieldCode(values[i]!, unit);
  const out: number[] = [];
  let i = 0;
  while (i < n) {
    let run = 1;
    while (i + run < n && run < 129 && codes[i + run] === codes[i]) run++;
    if (run >= 2) {
      out.push(126 + run, codes[i]!);
      i += run;
      continue;
    }
    const start = i;
    i++;
    while (i < n && i - start < 128 && !(i + 1 < n && codes[i + 1] === codes[i])) i++;
    out.push(i - start - 1);
    for (let k = start; k < i; k++) out.push(codes[k]!);
  }
  return toBase64(Uint8Array.from(out));
}

/** The bytes of `count` cells from their text (`encodeFieldCells`). */
export function decodeFieldCells(cells: string, count: number): Uint8Array {
  const steps = decodeFieldCellsInSteps(cells, count);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** Characters of base64, and cells of the run-length stream, decoded in one step of a field's build. */
const FIELD_STEP_CHARS = 1 << 16;
const FIELD_STEP_CELLS = 1 << 16;

/** `decodeFieldCells` in steps of at most `FIELD_STEP_CHARS` characters of text, then `FIELD_STEP_CELLS` cells (a step ends at each `yield`). */
function* decodeFieldCellsInSteps(cells: string, count: number): Generator<void, Uint8Array> {
  if (cells.length % 4 !== 0) throw new Error('surface field: the cells are not base64');
  // the text in pieces of whole quads: the same bytes as `fromBase64` of the whole
  const pad = cells.endsWith('==') ? 2 : cells.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((cells.length / 4) * 3 - pad);
  for (let from = 0; from < cells.length; from += FIELD_STEP_CHARS) {
    const piece = fromBase64(cells.slice(from, Math.min(cells.length, from + FIELD_STEP_CHARS)));
    bytes.set(piece.subarray(0, Math.min(piece.length, bytes.length - (from / 4) * 3)), (from / 4) * 3);
    yield;
  }
  const out = new Uint8Array(count);
  let o = 0;
  let i = 0;
  let mark = FIELD_STEP_CELLS;
  while (i < bytes.length) {
    const c = bytes[i++]!;
    if (c < 128) {
      if (o + c + 1 > count || i + c + 1 > bytes.length) throw new Error('surface field: the cells do not decode');
      out.set(bytes.subarray(i, i + c + 1), o);
      o += c + 1;
      i += c + 1;
    } else {
      const run = c - 126;
      if (o + run > count || i >= bytes.length) throw new Error('surface field: the cells do not decode');
      out.fill(bytes[i++]!, o, o + run);
      o += run;
    }
    if (o >= mark) {
      mark = o + FIELD_STEP_CELLS;
      yield;
    }
  }
  if (o !== count) throw new Error(`surface field: ${o} cells decoded, ${count} expected`);
  return out;
}

/**
 * THE BUILD OF A FIELD IN STEPS (the Earth's field is 393,216 cells, its build
 * 4 to 10 ms of a thread in one piece): the text in pieces of `FIELD_STEP_CHARS`, the cells in pieces of
 * `FIELD_STEP_CELLS`, the nodes a face at a time, the edges of the faces; each `next()` is one step and the last
 * returns the field. What it builds is what the constructor builds (the constructor runs the same steps to the
 * end), so a field built in steps answers the same bits.
 */
export function* buildSurfaceField(record: SurfaceFieldRecord): Generator<void, SurfaceField> {
  const n = 2 ** record.level;
  if (!(Number.isInteger(record.level) && record.level >= 0 && record.level <= 12)) throw new Error(`surface field: level ${record.level}`);
  const codes = yield* decodeFieldCellsInSteps(record.cells, 6 * n * n);
  const m = n + 1;
  const nodes = new Uint8Array(6 * m * m);
  for (let face = 0; face < 6; face++) {
    for (let y = 0; y < n; y++) {
      const cell = (face * n + y) * n;
      const node = (face * m + y) * m;
      for (let x = 0; x < n; x++) {
        const c = codes[cell + x]!;
        const k = node + x;
        if (c > nodes[k]!) nodes[k] = c;
        if (c > nodes[k + 1]!) nodes[k + 1] = c;
        if (c > nodes[k + m]!) nodes[k + m] = c;
        if (c > nodes[k + m + 1]!) nodes[k + m + 1] = c;
      }
    }
    yield;
  }
  // The nodes on the edges of the faces: one value for one point of the cube, whichever face names it.
  const span = 2 * n + 1;
  const shared = new Map<number, number>();
  const visit = (write: boolean): void => {
    for (let face = 0; face < 6; face++) {
      const f = CUBE_FACES[face]!;
      for (let j = 0; j <= n; j++) {
        const inner = j > 0 && j < n;
        for (let i = 0; i <= n; i += inner ? n : 1) {
          const a = 2 * i - n;
          const b = 2 * j - n;
          const px = n * f.n[0] + a * f.u[0] + b * f.v[0] + n;
          const py = n * f.n[1] + a * f.u[1] + b * f.v[1] + n;
          const pz = n * f.n[2] + a * f.u[2] + b * f.v[2] + n;
          const key = (px * span + py) * span + pz;
          const k = (face * m + j) * m + i;
          if (write) nodes[k] = shared.get(key)!;
          else {
            const seen = shared.get(key);
            if (seen === undefined || nodes[k]! > seen) shared.set(key, nodes[k]!);
          }
        }
      }
    }
  };
  visit(false);
  visit(true);
  let top = 0;
  for (let k = 0; k < nodes.length; k++) if (nodes[k]! > top) top = nodes[k]!;
  return new SurfaceField(record, { codes, nodes, top });
}

/** A field in memory: the nodes of the envelope (module comment). */
export class SurfaceField {
  readonly level: number;
  /** Cells per side of a face. */
  readonly n: number;
  /** The greatest value of the envelope, m. */
  readonly top: number;
  private readonly codes: Uint8Array;
  private readonly nodes: Uint8Array;
  /** Metres of a byte. */
  private readonly metres = new Float64Array(256);

  /** The field of `record`, built at once; `built`: what `buildSurfaceField` made of it in steps. */
  constructor(
    readonly record: SurfaceFieldRecord,
    built?: { codes: Uint8Array; nodes: Uint8Array; top: number },
  ) {
    if (!built) {
      const steps = buildSurfaceField(record);
      for (;;) {
        const r = steps.next();
        if (r.done) {
          built = { codes: r.value.codes, nodes: r.value.nodes, top: r.value.topCode };
          break;
        }
      }
    }
    this.level = record.level;
    this.n = 2 ** record.level;
    for (let q = 0; q < FIELD_TOP_CODE; q++) this.metres[q] = q * record.unit;
    this.metres[FIELD_TOP_CODE] = Math.max(record.max, FIELD_TOP_CODE * record.unit);
    this.codes = built.codes;
    this.nodes = built.nodes;
    this.topCode = built.top;
    this.top = this.metres[built.top]!;
  }

  /** The greatest byte of the nodes. */
  private readonly topCode: number;

  /** The value of a cell as stored, m (at least what the pass found in it). */
  cell(face: number, x: number, y: number): number {
    return this.metres[this.codes[(face * this.n + y) * this.n + x]!]!;
  }

  /** The value of a node, m: i, j in 0..n. */
  node(face: number, i: number, j: number): number {
    return this.metres[this.nodes[(face * (this.n + 1) + j) * (this.n + 1) + i]!]!;
  }

  /** THE ENVELOPE at a direction (need not be unit), m: at least the value of every cell the point lies in. */
  at(dir: Vec3): number {
    const { face, s, t } = dirToFaceSt(dir);
    const n = this.n;
    const m = n + 1;
    const fx = Math.min(Math.max((s + 1) * 0.5 * n, 0), n);
    const fy = Math.min(Math.max((t + 1) * 0.5 * n, 0), n);
    const i = Math.min(Math.floor(fx), n - 1);
    const j = Math.min(Math.floor(fy), n - 1);
    const u = fx - i;
    const v = fy - j;
    const k = (face * m + j) * m + i;
    const nodes = this.nodes;
    const metres = this.metres;
    const a00 = metres[nodes[k]!]!;
    const a10 = metres[nodes[k + 1]!]!;
    const a01 = metres[nodes[k + m]!]!;
    const a11 = metres[nodes[k + m + 1]!]!;
    const low = a00 + u * (a10 - a00);
    return low + v * (a01 + u * (a11 - a01) - low);
  }

  /**
   * An upper bound of the envelope's change per metre of ground on a body of `radius`, m per m. In a cell the
   * envelope is bilinear in (s, t): its derivative along s is at most the larger of the two differences of
   * nodes along s over the cell's width 2 / n, the same along t; a step ds of the face coordinates at (s, t) is
   * at least radius ds / (1 + s^2 + t^2) of ground (the gnomonic map's smallest scale, along the radius from
   * the face centre).
   */
  slopeBound(radius: number): number {
    const n = this.n;
    const m = n + 1;
    let worst = 0;
    for (let face = 0; face < 6; face++) {
      for (let j = 0; j < n; j++) {
        const t = Math.max(Math.abs(-1 + (2 * j) / n), Math.abs(-1 + (2 * (j + 1)) / n));
        for (let i = 0; i < n; i++) {
          const k = (face * m + j) * m + i;
          const a00 = this.metres[this.nodes[k]!]!;
          const a10 = this.metres[this.nodes[k + 1]!]!;
          const a01 = this.metres[this.nodes[k + m]!]!;
          const a11 = this.metres[this.nodes[k + m + 1]!]!;
          const ds = Math.max(Math.abs(a10 - a00), Math.abs(a11 - a01));
          const dt = Math.max(Math.abs(a01 - a00), Math.abs(a11 - a10));
          if (ds === 0 && dt === 0) continue;
          const s = Math.max(Math.abs(-1 + (2 * i) / n), Math.abs(-1 + (2 * (i + 1)) / n));
          const g = (Math.hypot(ds, dt) * (n / 2) * (1 + s * s + t * t)) / radius;
          if (g > worst) worst = g;
        }
      }
    }
    return worst;
  }

  /**
   * The share of the sphere where the envelope exceeds `limit` metres (the solid angle, by `k` x `k` points a
   * cell weighted with the gnomonic map's area element (1 + s^2 + t^2)^-3/2): a description of the field for
   * the record, not a proof of anything.
   */
  shareAbove(limit: number, k = 4): number {
    const n = this.n;
    const m = n + 1;
    let over = 0;
    let all = 0;
    for (let face = 0; face < 6; face++) {
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const q = (face * m + j) * m + i;
          const a00 = this.metres[this.nodes[q]!]!;
          const a10 = this.metres[this.nodes[q + 1]!]!;
          const a01 = this.metres[this.nodes[q + m]!]!;
          const a11 = this.metres[this.nodes[q + m + 1]!]!;
          const none = a00 <= limit && a10 <= limit && a01 <= limit && a11 <= limit;
          for (let b = 0; b < k; b++) {
            const v = (b + 0.5) / k;
            const t = -1 + (2 * (j + v)) / n;
            for (let a = 0; a < k; a++) {
              const u = (a + 0.5) / k;
              const s = -1 + (2 * (i + u)) / n;
              const w = (1 + s * s + t * t) ** -1.5;
              all += w;
              if (none) continue;
              const low = a00 + u * (a10 - a00);
              if (low + v * (a01 + u * (a11 - a01) - low) > limit) over += w;
            }
          }
        }
      }
    }
    return over / all;
  }
}

/**
 * The proven upper bound of the DATA part of (ground - stable surface) from a field, m, where the envelope (or
 * the body's `max`) is `local`: `level` = log2(lambda0 / band) of the stable surface's band, as in
 * `stableBoundFromProof`. At the pinned band (level >= stableLevel) it is `local` itself. At a coarser band
 * the stable surface is a convex combination of the surfaces of levels a = floor(level) and b = a + 1, and the
 * ground of the surfaces from a up: for a level L above the stable level R, (S_L - S_c) = (S_L - S_R) +
 * (S_R - S_c) <= local + coarse[c][R]; for a <= L <= R it is at most coarse[c][L].
 */
export function fieldDataBound(record: SurfaceFieldBounds, level: number, local: number): { data: number; slope: number } {
  const R = record.stableLevel;
  if (level >= R) return { data: local, slope: record.slope[R]! };
  const a = Math.max(0, Math.floor(level));
  const b = Math.min(a + 1, R);
  let data = 0;
  let slope = 0;
  for (let c = a; c <= b; c++) {
    const row = record.coarse[c]!;
    if (local + row[R]! > data) data = local + row[R]!;
    for (let L = a; L <= R; L++) if (row[L]! > data) data = row[L]!;
    if (record.slope[c]! > slope) slope = record.slope[c]!;
  }
  return { data, slope };
}
