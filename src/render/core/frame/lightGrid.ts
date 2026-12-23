/**
 * THE FRAME'S LOCAL LIGHTS AND WHERE THEY REACH (bind group 0, binding 7; the WGSL side is chunk local_lights).
 *
 * Features hand over as many lights as their scene has. Each frame the lights whose reach comes into the view are
 * kept, at most MAX_LIGHTS of them, and two sets of bit masks say which light can reach what: one mask per tile of
 * the picture and one per slice of depth. A shader takes the lights in BOTH masks of its point, so a pixel pays for
 * the lamps round it and not for the scene's. The masks are conservative (a light's reach is its sphere of `range`),
 * and the lights keep the order the features gave them, so a sum over them is the same sum however they are masked.
 *
 * Layout, 4-byte units: slices, tiles, lights. Uniform, not storage: an effect's vertex stage reads it too, and the
 * passes that use many storage buffers keep their own.
 */
import type { LocalLight } from '@/core/contracts/render';
import type { Mat4 } from '@/core/math';
import { LIGHT_GRID, MAX_LIGHTS } from '../shaders/chunksFrame';
import type { Projection } from './math';
import { octEncodeUnit } from './uniforms';

/** 32-bit words of one mask. */
export const LIGHT_MASK_WORDS = MAX_LIGHTS / 32;
/** Floats of one LightUniform (posRange, endKind, intensity, shape). */
export const LIGHT_UNIFORM_FLOATS = 16;
const TILES = LIGHT_GRID.tilesX * LIGHT_GRID.tilesY;
export const LIGHT_GRID_OFFSET = { slices: 0, tiles: LIGHT_GRID.slices * LIGHT_MASK_WORDS, lights: (LIGHT_GRID.slices + TILES) * LIGHT_MASK_WORDS } as const;
export const LIGHT_GRID_FLOATS = LIGHT_GRID_OFFSET.lights + MAX_LIGHTS * LIGHT_UNIFORM_FLOATS;

/**
 * Lights within this much of the picture's edge (NDC) are kept too: a puff of smoke whose middle is just outside
 * shows its lit side, and the jitter moves the picture by a part of a pixel.
 */
const EDGE_MARGIN = 0.125;
/** Places at the end of the ranking that dim their lights, the last one to almost nothing. */
const DIMMED = 64;

/** The camera as the grid needs it. */
export interface LightView {
  /** ROOT -> view (rotation). */
  view: Mat4;
  projection: Pick<Projection, 'tanHalfFovX' | 'tanHalfFovY' | 'lensShift'>;
}

/** Where a light's reach lies in the picture: the rectangle it covers (NDC, y up; infinite where it passes the eye plane) and its depths, m. */
export interface LightReach {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  near: number;
  far: number;
  /** 0..1: how deep it has come in from the picture's edge. */
  inside: number;
}

/**
 * One axis of a reach: the interval of NDC the disc of radius r at (x, z) covers for its part in front of the eye
 * plane (infinite where it passes it), and how deep it has come into the picture (0..1). Null when it is not in it.
 */
function span(x: number, z: number, r: number, k: number, shift: number): { lo: number; hi: number; inside: number } | null {
  const d = Math.hypot(x, z);
  // The disc's middle to the wedge between the picture's two sides (its margin included), m.
  let outside = 0;
  for (const [across, t] of [[x, (1 + EDGE_MARGIN - shift) * k], [-x, (1 + EDGE_MARGIN + shift) * k]] as const) {
    const past = (across - t * z) / Math.hypot(1, t);
    if (past > 0) outside = Math.max(outside, across * t + z > 0 ? past : d);
  }
  if (outside >= r) return null;
  const inside = Math.min(1, (r - outside) / (0.25 * r));
  if (d <= r) return { lo: -Infinity, hi: Infinity, inside };
  const at = Math.atan2(x, z);
  const half = Math.asin(r / d);
  const right = Math.PI / 2 - 1e-6;
  return { lo: at - half <= -right ? -Infinity : Math.tan(at - half) / k + shift, hi: at + half >= right ? Infinity : Math.tan(at + half) / k + shift, inside };
}

/** Where the reach of a light lies in the picture, or null when none of it is in the view (with its margin). */
export function lightReach(l: LocalLight, v: LightView): LightReach | null {
  let { x, y, z } = l.posRelCam;
  let r = l.range;
  if (l.kind === 'capsule' && l.endRelCam) {
    const e = l.endRelCam;
    r += 0.5 * Math.hypot(e.x - x, e.y - y, e.z - z);
    x = 0.5 * (x + e.x);
    y = 0.5 * (y + e.y);
    z = 0.5 * (z + e.z);
  }
  if (!(r > 0)) return null;
  const m = v.view;
  const vx = m[0]! * x + m[4]! * y + m[8]! * z;
  const vy = m[1]! * x + m[5]! * y + m[9]! * z;
  const depth = -(m[2]! * x + m[6]! * y + m[10]! * z);
  if (depth + r <= 0) return null;
  const { tanHalfFovX, tanHalfFovY, lensShift } = v.projection;
  const h = span(vx, depth, r, tanHalfFovX, lensShift[0]);
  const w = h && span(vy, depth, r, tanHalfFovY, lensShift[1]);
  return w && { x0: h.lo, x1: h.hi, y0: w.lo, y1: w.hi, near: Math.max(0, depth - r), far: depth + r, inside: Math.min(h.inside, w.inside) };
}

/** A light's contribution to what the camera sees: its luminous intensity over the square of its distance from the eye (no nearer than its own radius; a line's nearest point). */
export function lightScore(l: LocalLight): number {
  const i = 0.2126 * l.intensity[0] + 0.7152 * l.intensity[1] + 0.0722 * l.intensity[2];
  let d2 = l.posRelCam.x * l.posRelCam.x + l.posRelCam.y * l.posRelCam.y + l.posRelCam.z * l.posRelCam.z;
  if (l.kind === 'capsule' && l.endRelCam) {
    const a = l.posRelCam;
    const b = l.endRelCam;
    const ab = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    const len2 = ab.x * ab.x + ab.y * ab.y + ab.z * ab.z;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(a.x * ab.x + a.y * ab.y + a.z * ab.z) / len2)) : 0;
    const p = { x: a.x + ab.x * t, y: a.y + ab.y * t, z: a.z + ab.z * t };
    d2 = p.x * p.x + p.y * p.y + p.z * p.z;
  }
  const r = Math.max(l.radius ?? 0, 1e-3);
  return i / Math.max(d2, r * r);
}

export interface GridLight {
  light: LocalLight;
  reach: LightReach;
  /** 0..1, multiplies the light's intensity: below 1 only where the places run out. */
  weight: number;
}

/**
 * The lights of this frame, in the order given: every one whose reach is in the view while there are few enough;
 * with more, the `places` that contribute most. NONE COMES OR GOES AT ONCE: a light counts for less as its reach
 * leaves the picture, and the last DIMMED places of the ranking hold their lights ever fainter, so a light that is
 * overtaken, or that a new one pushes down, dims a step at a time. The choice needs no memory: it does not depend on
 * how the camera came here.
 */
export function chooseLights(lights: readonly LocalLight[], v: LightView, places = MAX_LIGHTS): GridLight[] {
  const seen: GridLight[] = [];
  for (const light of lights) {
    const reach = lightReach(light, v);
    if (reach) seen.push({ light, reach, weight: 1 });
  }
  if (seen.length <= places - DIMMED) return seen;
  const scores = seen.map(({ light, reach }) => lightScore(light) * reach.inside);
  const order = seen.map((_, i) => i).sort((a, b) => scores[b]! - scores[a]! || a - b);
  order.length = Math.min(order.length, places);
  order.forEach((i, rank) => (seen[i]!.weight = Math.min(1, (places - rank) / DIMMED)));
  return order.sort((a, b) => a - b).map((i) => seen[i]!);
}

/** The slice of a depth along the view axis, m (the WGSL `lightSliceOf`). */
export function lightSlice(depth: number): number {
  const s = Math.floor(Math.log2(Math.max(depth, LIGHT_GRID.nearest) / LIGHT_GRID.nearest) * LIGHT_GRID.slicesPerOctave);
  return Math.min(LIGHT_GRID.slices - 1, s);
}

const tileOf = (ndc: number, tiles: number): number => Math.max(0, Math.min(tiles - 1, Math.floor((ndc * 0.5 + 0.5) * tiles)));

/**
 * Write the chosen lights and their masks; returns the 4-byte units to upload (0 without a light: no shader reads
 * the grid then). `spotShadowIndex` names the spots that have a shadow map this frame.
 */
export function packLightGrid(f: Float32Array, u: Uint32Array, chosen: readonly GridLight[], spotShadowIndex?: ReadonlyMap<LocalLight, number>): number {
  const n = Math.min(MAX_LIGHTS, chosen.length);
  if (n === 0) return 0;
  u.fill(0, 0, LIGHT_GRID_OFFSET.lights);
  // (A hair wider than the reach: the shader finds its tile and slice in single precision, from a jittered pixel.)
  const slack = 0.004;
  for (let i = 0; i < n; i++) {
    const { light: l, reach, weight } = chosen[i]!;
    const word = i >> 5;
    const bit = 1 << (i & 31);
    const s1 = lightSlice(reach.far * 1.001);
    for (let s = lightSlice(reach.near * 0.999); s <= s1; s++) u[LIGHT_GRID_OFFSET.slices + s * LIGHT_MASK_WORDS + word]! |= bit;
    const x0 = tileOf(reach.x0 - slack, LIGHT_GRID.tilesX);
    const x1 = tileOf(reach.x1 + slack, LIGHT_GRID.tilesX);
    const y1 = tileOf(reach.y1 + slack, LIGHT_GRID.tilesY);
    for (let y = tileOf(reach.y0 - slack, LIGHT_GRID.tilesY); y <= y1; y++) {
      for (let x = x0; x <= x1; x++) u[LIGHT_GRID_OFFSET.tiles + (y * LIGHT_GRID.tilesX + x) * LIGHT_MASK_WORDS + word]! |= bit;
    }

    const o = LIGHT_GRID_OFFSET.lights + i * LIGHT_UNIFORM_FLOATS;
    const p = l.posRelCam;
    const e = l.kind === 'capsule' ? (l.endRelCam ?? p) : p;
    // endKind.w: 0 point, 1 capsule, 2 spot, 3 + k a spot with shadow map k.
    const shadowMap = spotShadowIndex?.get(l);
    f[o] = p.x;
    f[o + 1] = p.y;
    f[o + 2] = p.z;
    f[o + 3] = l.range;
    f[o + 4] = e.x;
    f[o + 5] = e.y;
    f[o + 6] = e.z;
    f[o + 7] = l.kind === 'capsule' ? 1 : l.kind === 'spot' ? (shadowMap !== undefined ? 3 + shadowMap : 2) : 0;
    f[o + 8] = l.intensity[0] * weight;
    f[o + 9] = l.intensity[1] * weight;
    f[o + 10] = l.intensity[2] * weight;
    f[o + 11] = Math.max(l.radius ?? 0, 0);
    const [inner, outer] = l.cone ?? [0, Math.PI / 4];
    const cosOuter = Math.cos(Math.min(Math.max(outer, 1e-4), Math.PI));
    const axis = octEncodeUnit(l.kind === 'spot' && l.dirRelCam ? l.dirRelCam : { x: 0, y: 0, z: -1 });
    f[o + 12] = axis[0];
    f[o + 13] = axis[1];
    f[o + 14] = Math.max(Math.cos(Math.max(inner, 0)), cosOuter + 1e-6);
    f[o + 15] = cosOuter;
  }
  return LIGHT_GRID_OFFSET.lights + n * LIGHT_UNIFORM_FLOATS;
}
