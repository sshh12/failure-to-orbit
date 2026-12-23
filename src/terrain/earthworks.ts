/**
 * EARTHWORKS: shaped and surfaced ground as data (EarthworkDef, contracts/defs.ts), compiled to strips.
 *
 * A strip is a chain of straight segments in the tangent plane of its owner, with a height running smoothly along
 * it and a constant section across it: paving, shoulders at the paving's height, and a blend back to the ground.
 * An area is a strip of one segment. Two neighbouring segments share the plane that bisects their corner, and a
 * point's place along a segment is its share between the segment's two planes, so height and distance have no step
 * at a corner. The renderer draws paving, markings and lamps from the same strips (strips are never sampled).
 */
import type { EarthworkDef, LaunchSiteDef, SurfaceDef } from '../core/contracts/defs';
import type { BodyDef } from '../core/contracts/defs';
import { padLocationOf, padsOf } from '../core/defs/sites';
import { latLonToDir } from '../core/geo/cubeSphere';
import { DEG } from '../core/math/scalar';
import type { Vec3 } from '../core/math/vec3';
import { smoothstep01 } from './util';

/** East and north axes at a unit direction: the tangent plane a strip is laid out in. */
export interface TangentFrame {
  origin: Vec3;
  east: Vec3;
  north: Vec3;
}

/** The spin axis is +Z of the body-fixed frame; at a pole east is +X. */
export function tangentFrame(d: Vec3): TangentFrame {
  const l = Math.hypot(d.x, d.y);
  const east = l < 1e-12 ? { x: 1, y: 0, z: 0 } : { x: -d.y / l, y: d.x / l, z: 0 };
  return { origin: d, east, north: { x: -d.z * east.y, y: d.z * east.x, z: d.x * east.y - d.y * east.x } };
}

/** Numbers of a segment in `Strip.segs`. */
export const SEG = 14;
/** ax ay bx by: its ends. pax pay pbx pby: unit normals of the planes at its ends, along the strip. */
const AX = 0;
const AY = 1;
const BX = 2;
const BY = 3;
const PAX = 4;
const PAY = 5;
const PBX = 6;
const PBY = 7;
/** Distance along the strip at its ends; height there, and the height's slope along the strip. */
const S0 = 8;
const S1 = 9;
const H0 = 10;
const H1 = 11;
const M0 = 12;
const M1 = 13;

export interface Strip {
  /** Where it is stated (messages). */
  source: string;
  def: EarthworkDef;
  frame: TangentFrame;
  /** SEG numbers per segment. */
  segs: Float64Array;
  count: number;
  length: number;
  /** Half the paved width, and the half width out to the shoulder's edge. */
  half: number;
  edge: number;
  /** 0 = a surface alone: the ground keeps its height. */
  blend: number;
  mode: 'both' | 'cut' | 'fill';
  /** What its heights are measured from, m above the reference radius. NaN while the owner's own level is not resolved. */
  datum: () => number;
  hMin: number;
  hMax: number;
}

/** Chords of a corner leave its circle by no more than this, m. */
const SAGITTA_M = 0.02;

/** Points of a line with its corners rounded: [x, y, distance along the line's own legs as a share of leg + index]. */
function roundedLine(points: readonly (readonly [number, number, number?])[], bend: number): { x: number; y: number; knot: number }[] {
  const out: { x: number; y: number; knot: number }[] = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const [px, py] = points[i]!;
    if (i === 0 || i === n - 1 || bend <= 0) {
      out.push({ x: px, y: py, knot: i });
      continue;
    }
    const [ax, ay] = points[i - 1]!;
    const [bx, by] = points[i + 1]!;
    const la = Math.hypot(px - ax, py - ay);
    const lb = Math.hypot(bx - px, by - py);
    const ux = (px - ax) / la;
    const uy = (py - ay) / la;
    const vx = (bx - px) / lb;
    const vy = (by - py) / lb;
    const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    if (Math.abs(turn) < 1e-4) {
      out.push({ x: px, y: py, knot: i });
      continue;
    }
    const k = Math.tan(Math.abs(turn) / 2);
    // Two corners share the leg between them.
    const cut = Math.min(bend * k, 0.499 * la, 0.499 * lb);
    const r = cut / k;
    const steps = Math.max(2, Math.ceil(Math.abs(turn) / Math.sqrt((8 * SAGITTA_M) / Math.max(r, 1))));
    // Centre: from the arc's first point, r to the side the line turns to.
    const sx = px - ux * cut;
    const sy = py - uy * cut;
    const side = Math.sign(turn);
    const cx = sx - uy * side * r;
    const cy = sy + ux * side * r;
    for (let j = 0; j <= steps; j++) {
      const a = (turn * j) / steps;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const dx = sx - cx;
      const dy = sy - cy;
      const f = j / steps;
      const knot = f < 0.5 ? i - (1 - 2 * f) * (cut / la) : i + (2 * f - 1) * (cut / lb);
      out.push({ x: cx + c * dx - s * dy, y: cy + s * dx + c * dy, knot });
    }
  }
  return out;
}

/** Slopes of the monotone cubic through (s, h): no height beyond its neighbours', no kink at a point. */
function slopes(s: readonly number[], h: readonly number[]): number[] {
  const n = s.length;
  const d: number[] = [];
  for (let i = 0; i + 1 < n; i++) d.push((h[i + 1]! - h[i]!) / (s[i + 1]! - s[i]!));
  const m = new Array<number>(n).fill(0);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const a = d[i - 1]!;
    const b = d[i]!;
    if (a * b <= 0) continue;
    const la = s[i]! - s[i - 1]!;
    const lb = s[i + 1]! - s[i]!;
    const wa = 2 * lb + la;
    const wb = lb + 2 * la;
    m[i] = (wa + wb) / (wa / a + wb / b);
  }
  return m;
}

/** Value and slope of the cubic between two of its points. */
function hermite(s: number, s0: number, s1: number, h0: number, h1: number, m0: number, m1: number): [number, number] {
  const L = s1 - s0;
  const t = (s - s0) / L;
  const t2 = t * t;
  const t3 = t2 * t;
  const h = (2 * t3 - 3 * t2 + 1) * h0 + (t3 - 2 * t2 + t) * L * m0 + (3 * t2 - 2 * t3) * h1 + (t3 - t2) * L * m1;
  const m = ((6 * t2 - 6 * t) * h0 + (3 * t2 - 4 * t + 1) * L * m0 + (6 * t - 6 * t2) * h1 + (3 * t2 - 2 * t) * L * m1) / L;
  return [h, m];
}

export function compileStrip(def: EarthworkDef, frame: TangentFrame, datum: () => number, source: string): Strip {
  let line: { x: number; y: number; knot: number }[];
  let heights: number[] | null;
  if (def.kind === 'area') {
    const a = def.headingDeg * DEG;
    const x = (Math.sin(a) * def.length) / 2;
    const y = (Math.cos(a) * def.length) / 2;
    line = [
      { x: def.east - x, y: def.north - y, knot: 0 },
      { x: def.east + x, y: def.north + y, knot: 1 },
    ];
    heights = def.heights ? [...def.heights] : null;
  } else {
    line = roundedLine(def.points, def.bend);
    heights = def.points[0]!.length === 3 ? def.points.map((p) => p[2]!) : null;
  }
  // Points that fall together (two arcs that meet on a leg) make no segment.
  line = line.filter((p, i) => i === 0 || i === line.length - 1 || Math.hypot(p.x - line[i - 1]!.x, p.y - line[i - 1]!.y) > 1e-3);
  const n = line.length;
  const at: number[] = [0];
  for (let i = 1; i < n; i++) at.push(at[i - 1]! + Math.hypot(line[i]!.x - line[i - 1]!.x, line[i]!.y - line[i - 1]!.y));
  // The heights are stated at the line's own points: their distances along the rounded line.
  const h = new Array<number>(n).fill(0);
  const m = new Array<number>(n).fill(0);
  if (heights) {
    const s = heights.map((_, k) => {
      let i = 0;
      while (i + 1 < n - 1 && line[i + 1]!.knot < k) i++;
      const a = line[i]!;
      const b = line[i + 1]!;
      return at[i]! + (b.knot > a.knot ? Math.min(1, Math.max(0, (k - a.knot) / (b.knot - a.knot))) : 0) * (at[i + 1]! - at[i]!);
    });
    const ms = slopes(s, heights);
    for (let i = 0; i < n; i++) {
      let k = 0;
      while (k + 2 < s.length && s[k + 1]! <= at[i]!) k++;
      [h[i], m[i]] = hermite(at[i]!, s[k]!, s[k + 1]!, heights[k]!, heights[k + 1]!, ms[k]!, ms[k + 1]!);
    }
  }
  const count = n - 1;
  const segs = new Float64Array(count * SEG);
  const tangent = (i: number): [number, number] => {
    const a = line[i]!;
    const b = line[i + 1]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    return [(b.x - a.x) / l, (b.y - a.y) / l];
  };
  const plane = (i: number): [number, number] => {
    if (i === 0) return tangent(0);
    if (i === n - 1) return tangent(n - 2);
    const a = tangent(i - 1);
    const b = tangent(i);
    const l = Math.hypot(a[0] + b[0], a[1] + b[1]);
    return l < 1e-6 ? a : [(a[0] + b[0]) / l, (a[1] + b[1]) / l];
  };
  for (let i = 0; i < count; i++) {
    segs.set([line[i]!.x, line[i]!.y, line[i + 1]!.x, line[i + 1]!.y, ...plane(i), ...plane(i + 1), at[i]!, at[i + 1]!, h[i]!, h[i + 1]!, m[i]!, m[i + 1]!], i * SEG);
  }
  const half = def.width / 2;
  return {
    source,
    def,
    frame,
    segs,
    count,
    length: at[n - 1]!,
    half,
    edge: half + (def.shoulder?.width ?? 0),
    blend: heights ? def.blend! : 0,
    mode: def.mode ?? 'both',
    datum,
    hMin: heights ? Math.min(...heights) : 0,
    hMax: heights ? Math.max(...heights) : 0,
  };
}

/** A point against a strip: written by `locate`. */
export interface StripPoint {
  /** Distance outside the shoulder's edge, m (negative inside). */
  out: number;
  /** Distance outside the paving's edge, m (negative inside). */
  paved: number;
  /** Distance along the strip, m, and to its left, m. */
  along: number;
  across: number;
  height: number;
}

export const stripPoint = (): StripPoint => ({ out: Infinity, paved: Infinity, along: 0, across: 0, height: 0 });

/** The place of (e, n) in the strip's plane, over the segments listed (all of them when null). False when it lies between no segment's planes. */
export function locate(strip: Strip, list: Int32Array | null, e: number, n: number, into: StripPoint): boolean {
  const q = strip.segs;
  const N = list ? list.length : strip.count;
  into.out = Infinity;
  let best = -1;
  let bestT = 0;
  for (let k = 0; k < N; k++) {
    const i = list ? list[k]! : k;
    const o = i * SEG;
    const da = (e - q[o + AX]!) * q[o + PAX]! + (n - q[o + AY]!) * q[o + PAY]!;
    const db = (q[o + BX]! - e) * q[o + PBX]! + (q[o + BY]! - n) * q[o + PBY]!;
    if ((da < 0 && i !== 0) || (db < 0 && i !== strip.count - 1) || !(da + db > 0)) continue;
    const L = q[o + S1]! - q[o + S0]!;
    const tx = (q[o + BX]! - q[o + AX]!) / L;
    const ty = (q[o + BY]! - q[o + AY]!) / L;
    const across = (n - q[o + AY]!) * tx - (e - q[o + AX]!) * ty;
    const over = da < 0 ? -da : db < 0 ? -db : 0;
    const side = Math.abs(across);
    const out = over > 0 ? Math.hypot(over, Math.max(0, side - strip.edge)) : side - strip.edge;
    if (out >= into.out) continue;
    into.out = out;
    into.paved = over > 0 ? Math.hypot(over, Math.max(0, side - strip.half)) : side - strip.half;
    into.across = across;
    best = o;
    bestT = da <= 0 ? 0 : db <= 0 ? 1 : da / (da + db);
  }
  if (best < 0) return false;
  const s = q[best + S0]! + bestT * (q[best + S1]! - q[best + S0]!);
  into.along = s;
  into.height = strip.blend > 0 ? hermite(s, q[best + S0]!, q[best + S1]!, q[best + H0]!, q[best + H1]!, q[best + M0]!, q[best + M1]!)[0] : 0;
  return true;
}

/** The weight of a strip's level at a distance outside its shoulder's edge. */
export const stripWeight = (strip: Strip, out: number): number => (out <= 0 ? 1 : out >= strip.blend ? 0 : 1 - smoothstep01(out / strip.blend));

/** The surface class of a strip at a place, or null beyond its shoulder. */
export function stripSurface(strip: Strip, p: StripPoint): string | null {
  if (p.paved <= 0) return strip.def.surface;
  return p.out <= 0 ? strip.def.shoulder!.surface : null;
}

/** Everything a work can reach from its line, m. */
export const stripReach = (s: Strip): number => Math.SQRT2 * (s.edge + s.blend);

/** What a pad's works stand on: the pad's own level. */
export interface PadLevel {
  source: string;
  elevation: number;
}

export const padSource = (siteId: string, padId: string): string => `sites/${siteId}.json pad "${padId}"`;

/** The sites on a body, in the order their ground is laid. */
export const sitesOn = (body: BodyDef, sites: readonly LaunchSiteDef[]): LaunchSiteDef[] => sites.filter((s) => s.bodyId === body.id).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/**
 * Every strip of a body in the order they are laid: the body's own, then per site the works of its pads and the
 * works of the site. `levelOf` answers the level of a pad by its source; without it only the plan is of use.
 */
export function bodyStrips(body: BodyDef, sites: readonly LaunchSiteDef[], levelOf: (source: string) => number = () => NaN): Strip[] {
  const out: Strip[] = [];
  const add = (works: readonly EarthworkDef[], latDeg: number, lonDeg: number, datum: () => number, source: string): void => {
    const frame = tangentFrame(latLonToDir(latDeg * DEG, lonDeg * DEG));
    for (const w of works) out.push(compileStrip(w, frame, datum, `${source} earthwork "${w.id}"`));
  };
  const zero = (): number => 0;
  for (const m of body.terrain?.modifiers ?? []) if (m.kind === 'earthworks') add(m.works, m.latDeg, m.lonDeg, zero, `bodies/${body.id}.json`);
  for (const s of sitesOn(body, sites)) {
    for (const pad of padsOf(s)) {
      if (!pad.earthworks) continue;
      const at = padLocationOf(s, pad.id);
      const source = padSource(s.id, pad.id);
      add(pad.earthworks, at.latDeg, at.lonDeg, () => levelOf(source), source);
    }
    if (s.earthworks) add(s.earthworks, s.location.latDeg, s.location.lonDeg, zero, `sites/${s.id}.json`);
  }
  return out;
}

/** Endpoints of segment i in the strip's plane. */
export function segmentEnds(s: Strip, i: number): [number, number, number, number] {
  const o = i * SEG;
  return [s.segs[o + AX]!, s.segs[o + AY]!, s.segs[o + BX]!, s.segs[o + BY]!];
}

export type { SurfaceDef };
