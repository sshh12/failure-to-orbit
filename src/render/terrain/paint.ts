/**
 * THE GROUND'S PAINT: paving, shoulders and markings of the earthworks (src/terrain/earthworks.ts), as each tile's
 * fragments read them. A tile that any surfaced work reaches gets a block of the paint buffer: the works' segments
 * that meet it, in the tile's own tangent plane, and a small grid that says which of them each part of the tile has
 * to look at, so a fragment tests a handful of segments however many there are. The same strips give the height
 * under the paint, so paving lies on its own level.
 *
 * The block (rows of vec4, mirrored by `paintAt` in shaders/paint.ts):
 *   0  east axis of the tile's plane (xyz, body-fixed)
 *   1  north axis
 *   2  corner of the grid (m), 1 / cell size (1/m)
 *   3  PAINT_CELLS^2 cells, four a row: first index entry << 8 | count (u32)
 *   …  index entries, four a row (u32)
 *   …  segments, PAINT_SEGMENT_ROWS rows each
 */
import type { SurfaceDef, SurfaceLibrary, SurfaceLook } from '@/core/contracts/defs';
import type { Vec3 } from '@/core/math';
import { segmentEnds, stripReach, tangentFrame, SEG, type Strip } from '@/terrain/earthworks';

export const PAINT_ROWS = 512;
export const PAINT_BYTES = PAINT_ROWS * 16;
export const PAINT_CELLS = 4;
export const PAINT_SEGMENT_ROWS = 4;
const CELL_ROW = 3;
const INDEX_ROW = CELL_ROW + (PAINT_CELLS * PAINT_CELLS) / 4;
const INDEX_ROWS = 101;
const MAX_ENTRIES = INDEX_ROWS * 4;
const SEGMENT_ROW = INDEX_ROW + INDEX_ROWS;
/** Segments a tile's block holds. */
export const MAX_SEGMENTS = Math.floor((PAINT_ROWS - SEGMENT_ROW) / PAINT_SEGMENT_ROWS);
export const PAINT_INDEX_ROW = INDEX_ROW;
export const PAINT_SEGMENT_ROW = SEGMENT_ROW;

/** Codes of the looks and the markings in a segment's last row (shaders/paint.ts). */
export const LOOK_CODE: Record<SurfaceLook, number> = { natural: 0, concrete: 1, asphalt: 2, gravel: 3, soil: 4, rock: 5 };
export const MARKING_CODE = { none: 0, road: 1, taxiway: 2, runway: 3, launch: 4 } as const;
/** A strip narrower than this share of its tile is under a pixel wherever the tile is drawn. */
const NARROW = 1 / 1000;
/** A line is thinned to within this share of its tile, and to the second where the tile meets too much. */
const TOLERANCE = 1 / 4000;
const COARSEST = 1 / 900;

interface Line {
  /** x, y, distance along the strip, per point. */
  points: Float64Array;
  /** ends (ax ay bx by), end planes (pax pay pbx pby), s0 s1. */
  segs: Float64Array;
  count: number;
}

const LINE_SEG = 10;

/** Douglas-Peucker over the points of a line. */
function thin(p: Float64Array, tol: number): number[] {
  const n = p.length / 3;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const dx = p[3 * b]! - p[3 * a]!;
    const dy = p[3 * b + 1]! - p[3 * a + 1]!;
    const l = Math.hypot(dx, dy) || 1;
    let far = 0;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const ex = p[3 * i]! - p[3 * a]!;
      const ey = p[3 * i + 1]! - p[3 * a + 1]!;
      const t = Math.min(1, Math.max(0, (ex * dx + ey * dy) / (l * l)));
      const d = Math.hypot(ex - t * dx, ey - t * dy);
      if (d > far) {
        far = d;
        at = i;
      }
    }
    if (far <= tol) continue;
    keep[at] = 1;
    stack.push([a, at], [at, b]);
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

function lineOf(p: Float64Array, ids: readonly number[]): Line {
  const n = ids.length;
  const points = new Float64Array(n * 3);
  ids.forEach((i, k) => points.set(p.subarray(3 * i, 3 * i + 3), 3 * k));
  const dir = (i: number): [number, number] => {
    const x = points[3 * i + 3]! - points[3 * i]!;
    const y = points[3 * i + 4]! - points[3 * i + 1]!;
    const l = Math.hypot(x, y);
    return [x / l, y / l];
  };
  const plane = (i: number): [number, number] => {
    const a = dir(Math.max(0, i - 1));
    const b = dir(Math.min(n - 2, i));
    const l = Math.hypot(a[0] + b[0], a[1] + b[1]);
    return l < 1e-6 ? a : [(a[0] + b[0]) / l, (a[1] + b[1]) / l];
  };
  const segs = new Float64Array((n - 1) * LINE_SEG);
  for (let i = 0; i + 1 < n; i++) segs.set([points[3 * i]!, points[3 * i + 1]!, points[3 * i + 3]!, points[3 * i + 4]!, ...plane(i), ...plane(i + 1), points[3 * i + 2]!, points[3 * i + 5]!], i * LINE_SEG);
  return { points, segs, count: n - 1 };
}

interface PaintStrip {
  strip: Strip;
  surface: number;
  shoulder: number;
  marking: number;
  /** The two designators of a runway, d0 * 64 + d1. */
  designators: number;
  lines: Map<number, Line>;
  cap: { x: number; y: number; z: number; r: number };
}

/** The paint of one body: the strips that show. */
export class GroundPaint {
  private readonly strips: PaintStrip[] = [];

  constructor(
    strips: readonly Strip[],
    surfaces: SurfaceLibrary,
    private readonly radius: number,
  ) {
    const look = (id: string | undefined): number => (id === undefined ? 0 : LOOK_CODE[(surfaces.classes[id] as SurfaceDef).look]);
    for (const strip of strips) {
      const surface = look(strip.def.surface);
      const shoulder = look(strip.def.shoulder?.surface);
      if (surface === 0 && shoulder === 0) continue;
      const m = strip.def.markings;
      const [d0, d1] = m?.designators ?? ['00', '00'];
      let e0 = Infinity;
      let e1 = -Infinity;
      let n0 = Infinity;
      let n1 = -Infinity;
      for (let i = 0; i < strip.count; i++) {
        const [ax, ay, bx, by] = segmentEnds(strip, i);
        e0 = Math.min(e0, ax, bx);
        e1 = Math.max(e1, ax, bx);
        n0 = Math.min(n0, ay, by);
        n1 = Math.max(n1, ay, by);
      }
      const c = this.onSphere(strip, (e0 + e1) / 2, (n0 + n1) / 2);
      this.strips.push({
        strip,
        surface,
        shoulder,
        marking: MARKING_CODE[m?.kind ?? 'none'],
        designators: Number(d0) * 64 + Number(d1),
        lines: new Map(),
        cap: { ...c, r: 1.001 * Math.hypot(e1 - e0, n1 - n0) / 2 + stripReach(strip) + 1 },
      });
    }
  }

  get empty(): boolean {
    return this.strips.length === 0;
  }

  /** A place of a strip's plane on the reference sphere (body-fixed, m). */
  private onSphere(s: Strip, e: number, n: number): Vec3 {
    const R = this.radius;
    const w = Math.sqrt(Math.max(0, R * R - e * e - n * n));
    const { origin: o, east, north } = s.frame;
    return { x: o.x * w + east.x * e + north.x * n, y: o.y * w + east.y * e + north.y * n, z: o.z * w + east.z * e + north.z * n };
  }

  /** The strip's line thinned to about `tol` metres (kept per power of two). */
  private line(p: PaintStrip, tol: number): Line {
    const level = tol < 0.05 ? -99 : Math.floor(Math.log2(tol));
    let line = p.lines.get(level);
    if (!line) {
      const s = p.strip;
      const all = new Float64Array((s.count + 1) * 3);
      for (let i = 0; i < s.count; i++) {
        const [ax, ay, bx, by] = segmentEnds(s, i);
        all.set([ax, ay, s.segs[i * SEG + 8]!, bx, by, s.segs[i * SEG + 9]!], 3 * i);
      }
      const ids = level === -99 ? Array.from({ length: s.count + 1 }, (_, i) => i) : thin(all, 2 ** level);
      line = lineOf(all, ids);
      p.lines.set(level, line);
    }
    return line;
  }

  /**
   * The block of a tile of about `size` metres whose middle lies in the unit direction `dir`, or null where no
   * work shows. Where a tile meets more than a block holds its lines are thinned further, by no more than a pixel,
   * and then the narrowest works are left out, a few at a time.
   */
  block(dir: Vec3, size: number): Float32Array<ArrayBuffer> | null {
    const R = this.radius;
    // (A cube face's tiles are up to a fifth longer than the mean, and their corners are half a diagonal away.)
    const half = 0.62 * size;
    const reach = Math.SQRT2 * half;
    const near = this.strips.filter((p) => {
      if (2 * p.strip.edge < NARROW * size) return false;
      return Math.hypot(dir.x * R - p.cap.x, dir.y * R - p.cap.y, dir.z * R - p.cap.z) < p.cap.r + reach;
    });
    if (near.length === 0) return null;
    const fine = this.pack(near, dir, half, TOLERANCE * size);
    if (fine !== 'full') return fine;
    for (let kept = near.sort((a, b) => b.strip.edge - a.strip.edge); kept.length > 0; kept = kept.slice(0, Math.floor(0.85 * kept.length))) {
      // (Laid in their own order: the last paving is the one that shows.)
      const block = this.pack(this.strips.filter((p) => kept.includes(p)), dir, half, COARSEST * size);
      if (block !== 'full') return block;
    }
    return null;
  }

  private pack(strips: readonly PaintStrip[], dir: Vec3, half: number, tol: number): Float32Array<ArrayBuffer> | 'full' | null {
    const f = tangentFrame(dir);
    const out = new Float32Array(PAINT_ROWS * 4);
    const u = new Uint32Array(out.buffer);
    const cell = (2 * half) / PAINT_CELLS;
    const cells: number[][] = Array.from({ length: PAINT_CELLS * PAINT_CELLS }, () => []);
    let count = 0;
    let entries = 0;
    for (const p of strips) {
      const { strip } = p;
      const line = this.line(p, tol);
      // The strip's plane turned into the tile's: far from their owner the two easts differ.
      const place = (x: number, y: number): [number, number] => {
        const q = this.onSphere(strip, x, y);
        return [q.x * f.east.x + q.y * f.east.y + q.z * f.east.z, q.x * f.north.x + q.y * f.north.y + q.z * f.north.z];
      };
      const { east: E, north: N } = strip.frame;
      const turn = (x: number, y: number): [number, number] => {
        const a = x * (E.x * f.east.x + E.y * f.east.y + E.z * f.east.z) + y * (N.x * f.east.x + N.y * f.east.y + N.z * f.east.z);
        const b = x * (E.x * f.north.x + E.y * f.north.y + E.z * f.north.z) + y * (N.x * f.north.x + N.y * f.north.y + N.z * f.north.z);
        const l = Math.hypot(a, b);
        return [a / l, b / l];
      };
      // (The ragged edge of a shoulder and the pixel's own width reach a little further.)
      const r = Math.SQRT2 * strip.edge + 3 + half / 256;
      for (let i = 0; i < line.count; i++) {
        const o = i * LINE_SEG;
        const q = line.segs;
        const [ax, ay] = place(q[o]!, q[o + 1]!);
        const [bx, by] = place(q[o + 2]!, q[o + 3]!);
        if (Math.min(ax, bx) - r > half || Math.max(ax, bx) + r < -half || Math.min(ay, by) - r > half || Math.max(ay, by) + r < -half) continue;
        const L2 = Math.max(1e-9, (bx - ax) ** 2 + (by - ay) ** 2);
        const rc = r + (cell * Math.SQRT2) / 2;
        let meets = false;
        for (let c = 0; c < cells.length; c++) {
          const cx = -half + ((c % PAINT_CELLS) + 0.5) * cell;
          const cy = -half + (Math.floor(c / PAINT_CELLS) + 0.5) * cell;
          const t = Math.min(1, Math.max(0, ((cx - ax) * (bx - ax) + (cy - ay) * (by - ay)) / L2));
          if (Math.hypot(cx - ax - t * (bx - ax), cy - ay - t * (by - ay)) > rc) continue;
          cells[c]!.push(count);
          entries++;
          meets = true;
        }
        if (!meets) continue;
        if (count >= MAX_SEGMENTS || entries > MAX_ENTRIES) return 'full';
        const ends = (i === 0 ? 1 : 0) + (i === line.count - 1 ? 2 : 0);
        out.set([ax, ay, bx, by, ...turn(q[o + 4]!, q[o + 5]!), ...turn(q[o + 6]!, q[o + 7]!), q[o + 8]!, q[o + 9]!, strip.half, strip.edge], (SEGMENT_ROW + count * PAINT_SEGMENT_ROWS) * 4);
        const w = (SEGMENT_ROW + count * PAINT_SEGMENT_ROWS + 3) * 4;
        u[w] = p.surface | (p.shoulder << 4) | (p.marking << 8) | (ends << 12);
        out[w + 1] = strip.length;
        u[w + 2] = p.designators;
        count++;
      }
    }
    if (count === 0) return null;
    out.set([f.east.x, f.east.y, f.east.z, 0, f.north.x, f.north.y, f.north.z, 0, -half, -half, 1 / cell, 1 / cell]);
    let at = 0;
    cells.forEach((list, c) => {
      u[CELL_ROW * 4 + c] = (at << 8) | list.length;
      for (const s of list) u[INDEX_ROW * 4 + at++] = s;
    });
    return out;
  }
}

