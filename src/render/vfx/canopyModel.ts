/**
 * Geometry of a ring-sail parachute canopy as pure functions (no GPU): the meridian of the cloth for a given
 * inflation, the table of meridians the vertex shader interpolates, the mesh topology (gores, rings with
 * slots, vent), how the canopies of a cluster stand apart, how cloth lies on the sea or the ground, and how a
 * canopy that carries nothing any more comes down on it.
 *
 * `inflation` is ModuleState.parachute.inflation: the drag area as a fraction of the fully open canopy. The
 * drag area goes with the projected area, so the projected radius is R sqrt(inflation) (never thinner than
 * the streaming canopy): the canopy area follows `inflation` by construction.
 *
 * Units of the shape: the inflated projected radius R (canopyDiameter / 2), y up from the skirt.
 */
import type { OceanDef } from '@/core/contracts/defs';
import { G0, lerp, quat, saturate, smoothstep, TWO_PI, v3, wrapTwoPi, type Vec3 } from '@/core/math';
import type { CanopyStyleDef } from './data';

/** Samples of a meridian (vent edge to skirt, uniform in cloth length) and inflation levels in the table. */
export const PROFILE_SAMPLES = 33;
export const PROFILE_LEVELS = 32;
/** Subdivision of one cloth panel (a ring of one gore): columns across the gore, rows along the meridian. */
export const PANEL_COLS = 4;
export const PANEL_ROWS = 3;
/** Floats per canopy vertex: s (0 vent .. 1 skirt), gore coordinate (gore index + u), ring coordinate (ring index + v). */
export const CANOPY_VERTEX_FLOATS = 3;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Projected radius of the canopy (units of R) at an inflation. */
export function canopyRadius(style: CanopyStyleDef, inflation: number): number {
  return Math.max(Math.sqrt(Math.min(1, Math.max(inflation, 0))), style.streamRadius);
}

export interface CanopyProfile {
  /** Radius and height above the skirt at PROFILE_SAMPLES points from the vent edge to the skirt. */
  r: Float32Array;
  y: Float32Array;
  /** Largest radius (the projected radius) and the radius of the skirt (the mouth). */
  radius: number;
  mouth: number;
  height: number;
}

/**
 * Meridian of the cloth: an elliptical crown from the vent to the widest point, then a skirt that curves in
 * to the mouth. The cloth has a fixed length (goreLengthRatio, less the vent), so a reefed canopy - narrow
 * at its widest - is a bulb on a long throat, and a streaming one is a tube.
 */
export function canopyProfile(style: CanopyStyleDef, inflation: number): CanopyProfile {
  const f = Math.min(1, Math.max(inflation, 0));
  const a = canopyRadius(style, f);
  const cloth = style.goreLengthRatio * (1 - style.ventFraction);
  const vent = Math.min(style.ventFraction * style.goreLengthRatio, 0.45 * a);
  const phi0 = Math.asin(vent / a);
  const N = 96;
  // Crown: r = a sin(phi), y = b cos(phi), phi from the vent edge to the equator. A full canopy is flatter
  // than a reefed bulb; the crown may not use more than 94 % of the cloth.
  const crownLength = (b: number): number => {
    let len = 0;
    let pr = a * Math.sin(phi0);
    let py = b * Math.cos(phi0);
    for (let i = 1; i <= N; i++) {
      const phi = phi0 + ((Math.PI / 2 - phi0) * i) / N;
      const r = a * Math.sin(phi);
      const y = b * Math.cos(phi);
      len += Math.hypot(r - pr, y - py);
      pr = r;
      py = y;
    }
    return len;
  };
  let b = a * (1.25 + (0.74 - 1.25) * smooth(0.25, 1, f));
  if (crownLength(b) > 0.94 * cloth) {
    let lo = 0;
    let hi = b;
    for (let i = 0; i < 40; i++) {
      const mid = 0.5 * (lo + hi);
      if (crownLength(mid) > 0.94 * cloth) hi = mid;
      else lo = mid;
    }
    b = lo;
  }
  const lc = crownLength(b);
  const ls = Math.max(cloth - lc, 1e-4);
  // Skirt: r = a - (a - mouth) g(t), y = -h t; h from the remaining cloth length. A full canopy curves in to
  // its mouth at the hem (g = t^2); a reefed one is a swollen crown on a long, nearly straight tube of
  // gathered cloth that ends in a small OPEN mouth (g = 1 - (1 - t)^4: the cloth comes in right under the
  // crown and then hangs).
  const mouth = a * (0.72 + (0.96 - 0.72) * smooth(0.3, 1, f));
  const reef = 1 - smooth(0.12, 0.45, f);
  const g = (t: number): number => t * t + (1 - (1 - t) ** 4 - t * t) * reef;
  const skirtLength = (h: number): number => {
    let len = 0;
    let pr = a;
    let py = 0;
    for (let i = 1; i <= N; i++) {
      const t = i / N;
      const r = a - (a - mouth) * g(t);
      const y = -h * t;
      len += Math.hypot(r - pr, y - py);
      pr = r;
      py = y;
    }
    return len;
  };
  let lo = 0;
  let hi = ls;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    if (skirtLength(mid) > ls) hi = mid;
    else lo = mid;
  }
  const h = lo;

  // Polyline of the whole meridian, then resampled uniformly in cloth length.
  const pr: number[] = [];
  const py: number[] = [];
  for (let i = 0; i <= N; i++) {
    const phi = phi0 + ((Math.PI / 2 - phi0) * i) / N;
    pr.push(a * Math.sin(phi));
    py.push(h + b * Math.cos(phi));
  }
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    pr.push(a - (a - mouth) * g(t));
    py.push(h - h * t);
  }
  const cum: number[] = [0];
  for (let i = 1; i < pr.length; i++) cum.push(cum[i - 1]! + Math.hypot(pr[i]! - pr[i - 1]!, py[i]! - py[i - 1]!));
  const total = cum[cum.length - 1]!;
  const r = new Float32Array(PROFILE_SAMPLES);
  const y = new Float32Array(PROFILE_SAMPLES);
  let k = 0;
  for (let i = 0; i < PROFILE_SAMPLES; i++) {
    const target = (total * i) / (PROFILE_SAMPLES - 1);
    while (k < cum.length - 2 && cum[k + 1]! < target) k++;
    const span = Math.max(cum[k + 1]! - cum[k]!, 1e-9);
    const t = Math.min(1, Math.max(0, (target - cum[k]!) / span));
    r[i] = pr[k]! + (pr[k + 1]! - pr[k]!) * t;
    y[i] = py[k]! + (py[k + 1]! - py[k]!) * t;
  }
  return { r, y, radius: a, mouth, height: h + b * Math.cos(phi0) };
}

/** Inflation of table row `level` (the first rows are spaced finely: reefing stages are small fractions). */
export const profileLevelInflation = (level: number): number => Math.pow(level / (PROFILE_LEVELS - 1), 2);
/** Table row coordinate (0..1) of an inflation. */
export const profileLevelCoord = (inflation: number): number => Math.sqrt(Math.min(1, Math.max(inflation, 0)));

/** PROFILE_LEVELS x PROFILE_SAMPLES table, 4 floats per texel: r, y, 0, 0 (row = inflation level, column = s). */
export function buildProfileTable(style: CanopyStyleDef): Float32Array {
  const out = new Float32Array(PROFILE_LEVELS * PROFILE_SAMPLES * 4);
  for (let level = 0; level < PROFILE_LEVELS; level++) {
    const p = canopyProfile(style, profileLevelInflation(level));
    for (let i = 0; i < PROFILE_SAMPLES; i++) {
      const o = (level * PROFILE_SAMPLES + i) * 4;
      out[o] = p.r[i]!;
      out[o + 1] = p.y[i]!;
    }
  }
  return out;
}

export interface CanopyMesh {
  vertices: Float32Array;
  indices: Uint32Array;
  /** Cloth panels (rings x gores). */
  panels: number;
}

/**
 * Topology of one canopy: `rings` cloth rings of `gores` panels each. The rings of the crown leave the upper
 * `slotFraction` of their width open (the slots of a ring-sail's crown); towards the skirt the sails overlap
 * and only a hairline gap is left between them (a sixth of the crown's): seen from outside, a filled canopy
 * is closed cloth with a few dark slots round the vent, not a wall of bricks with dark joints.
 */
export function buildCanopyMesh(style: CanopyStyleDef): CanopyMesh {
  const { gores, rings } = style;
  const vertsPerPanel = (PANEL_COLS + 1) * (PANEL_ROWS + 1);
  const vertices = new Float32Array(gores * rings * vertsPerPanel * CANOPY_VERTEX_FLOATS);
  const indices = new Uint32Array(gores * rings * PANEL_COLS * PANEL_ROWS * 6);
  let v = 0;
  let i = 0;
  for (let ring = 0; ring < rings; ring++) {
    const slot = style.slotFraction * (1 - (5 / 6) * smooth(0.2, 0.55, (ring + 0.5) / rings));
    const s0 = (ring + slot) / rings;
    const s1 = (ring + 1) / rings;
    for (let gore = 0; gore < gores; gore++) {
      const base = v / CANOPY_VERTEX_FLOATS;
      for (let row = 0; row <= PANEL_ROWS; row++) {
        for (let col = 0; col <= PANEL_COLS; col++) {
          vertices[v++] = s0 + ((s1 - s0) * row) / PANEL_ROWS;
          vertices[v++] = gore + col / PANEL_COLS;
          vertices[v++] = ring + row / PANEL_ROWS;
        }
      }
      for (let row = 0; row < PANEL_ROWS; row++) {
        for (let col = 0; col < PANEL_COLS; col++) {
          const a = base + row * (PANEL_COLS + 1) + col;
          const b = a + PANEL_COLS + 1;
          indices[i++] = a;
          indices[i++] = b;
          indices[i++] = a + 1;
          indices[i++] = a + 1;
          indices[i++] = b;
          indices[i++] = b + 1;
        }
      }
    }
  }
  return { vertices, indices, panels: gores * rings };
}

/**
 * Half-angle between the axis of a cluster and the axis of each of its `count` canopies: the canopies stand
 * side by side (centres `clusterGap` projected diameters apart) at the end of lines `lineLength` long.
 * `radius` = projected radius in metres at the current inflation.
 */
export function clusterAngle(style: CanopyStyleDef, count: number, radius: number, lineLength: number): number {
  if (count <= 1) return 0;
  const spacing = 2 * radius * style.clusterGap;
  const circumradius = spacing / (2 * Math.sin(Math.PI / count));
  return Math.asin(Math.min(0.8, circumradius / Math.max(lineLength, 1e-3)));
}

// ------------------------------------------------------------------------------ what a canopy comes down on

export interface Wave {
  /** Wave vector along the surface, rad/m, and how far on its cycle it is over the foot. */
  k: Vec3;
  phase: number;
  /** m, and rad/s. */
  amplitude: number;
  omega: number;
}

/** Heights of the ground over a level, m, on a square lattice that stands still on it: asked for where they are wanted, and kept. */
export class Lattice implements Heights {
  private readonly kept = new Map<number, number>();
  private last: { i0: number; j0: number; heights: number[] } | null = null;
  /** `ask`: null = not known now. */
  constructor(private readonly ask: (i: number, j: number) => number | null) {}

  node(i: number, j: number): number {
    const key = i * 65536 + j;
    const kept = this.kept.get(key);
    if (kept !== undefined) return kept;
    const h = this.ask(i, j);
    if (h !== null) this.kept.set(key, h);
    return h ?? 0;
  }

  /** The ground may have become finer: one node tells for all. */
  check(i: number, j: number, same: number): void {
    const now = this.ask(i, j);
    if (now === null || Math.abs(now - this.node(i, j)) <= same) return;
    this.kept.clear();
    this.last = null;
  }

  /** `PIECE` x `PIECE` nodes from a corner on, row by row. (A canopy that lies there has the same one every frame.) */
  piece(i0: number, j0: number): number[] {
    if (this.last?.i0 !== i0 || this.last.j0 !== j0) this.last = { i0, j0, heights: Array.from({ length: PIECE * PIECE }, (_, k) => this.node(i0 + (k % PIECE), j0 + Math.floor(k / PIECE))) };
    return this.last.heights;
  }
}

/** Heights over a level by the nodes of a square lattice, m. */
export interface Heights {
  node(i: number, j: number): number;
  /** `PIECE` x `PIECE` of them from a corner on, row by row. */
  piece(i0: number, j0: number): number[];
}

/** What a canopy comes to rest on: the level through `foot`, square to `up`, and what rises over it: the waves of the sea or the relief of the ground. */
export interface Surface {
  up: Vec3;
  foot: Vec3;
  water: boolean;
  waves: Wave[];
  /** Steps of the lattice in a metre, along its two sides from the foot. */
  relief: { i: Vec3; j: Vec3; ground: Heights } | null;
}

/** Most waves a canopy lies on: what the shader has room for, and what the ocean draws. */
export const MAX_WAVES = 8;

/**
 * The sea under a point, body-fixed axes from the centre of the body: the swell the physics rides and the ocean draws
 * (core/geo/oceanSwell.ts), its phases reduced here in float64 so that the shader only adds the way from the foot.
 * `deep`: the same water that far down, m, where it moves the less the shorter the wave is, and not at all on the bed,
 * which lies `bed` m under the calm sea.
 */
export function seaUnder(ocean: OceanDef, mu: number, radius: number, p: Vec3, ut: number, deep = 0, bed = Infinity): Surface {
  const up = v3.normalize(p);
  const sea = radius + ocean.seaLevel;
  const gravity = mu / (radius * radius);
  const highest = ocean.swell.reduce((a, c) => a + c.amplitude, 0);
  const free = deep > 0 ? saturate((bed - deep) / Math.max(Math.min(bed, highest), 1e-3)) : 1;
  const waves = ocean.swell.slice(0, MAX_WAVES).map((c): Wave => {
    const dir = v3.fromTuple(c.dir);
    const dn = v3.dot(dir, up);
    const k = TWO_PI / c.wavelength;
    const omega = Math.sqrt(gravity * k);
    const amplitude = c.amplitude * smoothstep(0.15, 0.5, Math.sqrt(Math.max(0, 1 - dn * dn))) * free * Math.exp(-k * deep);
    return { k: v3.scale(v3.reject(dir, up), k), phase: wrapTwoPi(k * sea * dn - omega * ut + c.phase), amplitude, omega };
  });
  return { up, foot: v3.scale(up, sea - deep), water: true, waves, relief: null };
}

/** Step of a canopy's lattice in its radii, and nodes on a side of the piece of it the shader gets: as much as lies under the cloth. */
export const LATTICE_STEP = 0.2;
export const PIECE = 13;
/** Room for either in the shader, vec4. */
export const SURFACE_ROWS = Math.max(2 * MAX_WAVES, 2 + Math.ceil((PIECE * PIECE) / 4));

/** Height of the surface over its level at `d` from the foot, m. */
export function surfaceHeight(s: Surface, d: Vec3): number {
  if (s.relief) {
    const { i, j, ground } = s.relief;
    const [x, y] = [v3.dot(d, i), v3.dot(d, j)];
    const [a, b] = [Math.floor(x), Math.floor(y)];
    return lerp(lerp(ground.node(a, b), ground.node(a + 1, b), x - a), lerp(ground.node(a, b + 1), ground.node(a + 1, b + 1), x - a), y - b);
  }
  let h = 0;
  for (const w of s.waves) h += w.amplitude * Math.cos(w.phase + v3.dot(w.k, d));
  return h;
}

/**
 * What cloth at `p` comes to rest on where the sea meets the ground: the higher of the two at every node of the ground's
 * lattice. Out of reach of one it is the other alone. `wet`: whether that place is the sea's.
 */
export function shore(ground: Surface, sea: Surface, p: Vec3, wet: boolean): Surface {
  const { i, j, ground: bed } = ground.relief!;
  const e1 = v3.scale(i, 1 / v3.lenSq(i));
  const e2 = v3.scale(j, 1 / v3.lenSq(j));
  /** Of the sea without its waves over the ground's level, and of its waves. */
  const at = (a: number, b: number): Vec3 => v3.sub(v3.addScaled(v3.addScaled(ground.foot, e1, a), e2, b), sea.foot);
  const calm = (d: Vec3): number => -v3.dot(d, sea.up);
  const d = v3.sub(p, ground.foot);
  const [a0, b0] = [Math.round(v3.dot(d, i)), Math.round(v3.dot(d, j))];
  let low = Infinity;
  let high = -Infinity;
  for (let a = -6; a <= 6; a += 3)
    for (let b = -6; b <= 6; b += 3) {
      const over = bed.node(a0 + a, b0 + b) - calm(at(a0 + a, b0 + b));
      low = Math.min(low, over);
      high = Math.max(high, over);
    }
  // (Between the nodes looked at the ground may rise and fall by half as much again.)
  const room = sea.waves.reduce((sum, w) => sum + w.amplitude, 0) + 0.5 * (high - low);
  if (low > room) return { ...ground, water: wet };
  if (high < -room) return sea;
  // (Every point of the cloth and of its lines asks for four of them.)
  const known = new Map<number, number>();
  const node = (a: number, b: number): number => {
    const key = a * 2 ** 20 + b;
    let h = known.get(key);
    if (h === undefined) {
      const x = at(a, b);
      known.set(key, (h = Math.max(bed.node(a, b), calm(x) + surfaceHeight(sea, x))));
    }
    return h;
  };
  return { ...ground, water: wet, relief: { i, j, ground: { node, piece: (i0, j0) => Array.from({ length: PIECE * PIECE }, (_, k) => node(i0 + (k % PIECE), j0 + Math.floor(k / PIECE))) } } };
}

/** Height of a point over the surface, m. */
export function clearance(p: Vec3, s: Surface): number {
  const d = v3.sub(p, s.foot);
  return v3.dot(d, s.up) - surfaceHeight(s, d);
}

/** How much lower the ground lies about a point, as far as cloth reaches, than under it, m. */
function fallsAway(p: Vec3, s: Surface): number {
  if (!s.relief) return 0;
  const { i, j, ground } = s.relief;
  const d = v3.sub(p, s.foot);
  const [a, b] = [Math.round(v3.dot(d, i)), Math.round(v3.dot(d, j))];
  const reach = (PIECE - 1) / 2;
  let low = Infinity;
  for (const x of [-reach, 0, reach]) for (const y of [-reach, 0, reach]) low = Math.min(low, ground.node(a + x, b + y));
  return Math.max(0, surfaceHeight(s, d) - low);
}

/**
 * CLOTH GIVES WHERE IT TOUCHES: how much a point of it is lifted that the stiff shape of the canopy would hold `x` m above
 * the surface (negative: under it). Nothing under the surface, nothing changed high above it, and no step between the
 * two, so one shape is a canopy in the air, one that settles on the water and a sheet that lies there. `soft`: m.
 */
export const clothLift = (x: number, soft: number): number => 0.5 * (Math.sqrt(x * x + soft * soft) - x);
/** `soft` for a canopy of radius 1. */
export const CLOTH_SOFT = 0.02;

/**
 * How far a point the canopy's shape puts at `p` is dragged along the surface on its way down, m: no canopy comes to lie as a
 * round disc. The same for every layer over one spot, so that none of them passes through another. `high`: of the skirt's
 * centre over the surface.
 */
export function clothDrag(c: { origin: Vec3; X: Vec3; Z: Vec3; radius: number; seed: number; high: number }, up: Vec3, p: Vec3): Vec3 {
  const R = c.radius;
  const seed = c.seed * TWO_PI;
  const out = v3.sub(p, c.origin);
  const drag = 0.085 * R * smoothstep(0, 0.3, -(c.high + v3.dot(out, up)) / R);
  if (drag === 0) return v3.zero();
  const flat = v3.reject(out, up);
  const [x, z] = [v3.dot(flat, c.X) / R, v3.dot(flat, c.Z) / R];
  const a = Math.sin(1.9 * x + 4.7 * z + 3 * seed) + 0.5 * Math.sin(-6.1 * x + 7.3 * z + 5 * seed);
  const b = Math.sin(5.3 * x - 2.3 * z + 7 * seed) + 0.5 * Math.sin(4.1 * x + 8.9 * z + 2 * seed);
  return v3.reject(v3.add(v3.scale(c.X, drag * a), v3.scale(c.Z, drag * b)), up);
}

/** Both in the shader, with the folds the cloth lies in. Reads `canopies` (chutes.ts). */
export const CLOTH_WGSL = /* wgsl */ `
/// Height of the ground at d from the corner of the piece of its lattice that stands in 'waves' behind the lattice's two sides.
fn groundNode(ii: u32, n: vec2u) -> f32 {
  let k = n.y * ${PIECE}u + n.x;
  return canopies[ii].waves[2u + k / 4u][k % 4u];
}
fn groundHeight(ii: u32, d: vec3f) -> f32 {
  let q = clamp(vec2f(dot(d, canopies[ii].waves[0].xyz), dot(d, canopies[ii].waves[1].xyz)), vec2f(0.0), vec2f(${PIECE - 1}.0));
  let a = min(vec2u(q), vec2u(${PIECE - 2}u));
  let f = q - vec2f(a);
  return mix(mix(groundNode(ii, a), groundNode(ii, a + vec2u(1u, 0u)), f.x), mix(groundNode(ii, a + vec2u(0u, 1u)), groundNode(ii, a + vec2u(1u, 1u)), f.x), f.y);
}
/// Where a point of the cloth ends up that the shape of the canopy puts at w, over the surface at 'foot' (both
/// relative to the same eye). layer: 0 at the skirt .. 1 at the crown, which lies on top of it.
fn drape(ii: u32, w: vec3f, foot: vec3f, layer: f32, prev: bool) -> vec3f {
  if (canopies[ii].prevFoot.w == 0.0) { return w; }
  let R = canopies[ii].origin.w;
  let up = canopies[ii].up.xyz;
  let seed = canopies[ii].prevOrigin.w * TWO_PI;
  let out = w - select(canopies[ii].origin.xyz, canopies[ii].prevOrigin.xyz, prev);
  let flat = out - up * dot(out, up);
  let X = select(canopies[ii].axisX.xyz, canopies[ii].prevX.xyz, prev);
  let Z = select(canopies[ii].axisZ.xyz, canopies[ii].prevZ.xyz, prev);
  let high = select(canopies[ii].prevZ.w, canopies[ii].before.w, prev);
  var q = vec2f(dot(flat, X), dot(flat, Z)) / R;
  let drag = 0.085 * smoothstep(0.0, 0.3, -(high + dot(out, up)) / R) * vec2f(
    sin(dot(q, vec2f(1.9, 4.7)) + 3.0 * seed) + 0.5 * sin(dot(q, vec2f(-6.1, 7.3)) + 5.0 * seed),
    sin(dot(q, vec2f(5.3, -2.3)) + 7.0 * seed) + 0.5 * sin(dot(q, vec2f(4.1, 8.9)) + 2.0 * seed));
  let along = X * drag.x + Z * drag.y;
  let d = w - foot + R * (along - up * dot(along, up));
  q += drag;
  var level = 0.0;
  if (canopies[ii].up.w > 0.0) {
    level = groundHeight(ii, d);
  } else {
    for (var i = 0u; i < ${MAX_WAVES}u; i++) {
      let k = canopies[ii].waves[2u * i];
      let a = canopies[ii].waves[2u * i + 1u];
      if (a.x == 0.0) { continue; }
      level += a.x * cos(select(k.w, a.y, prev) + dot(k.xyz, d));
    }
  }
  // Folds, the same for every layer too: pillows of the air it caught, which goes, and the creases of cloth that has
  // more length than room, which stay. (Round crests: at a low sun a sharp one is a line of light.)
  let b = q + 0.16 * sin(q.yx * vec2f(4.3, 3.7) + seed * vec2f(3.0, 5.0)) + 0.05 * sin(vec2f(dot(q, vec2f(4.0, 10.0)), dot(q, vec2f(11.0, -3.0))) + seed * vec2f(1.0, 2.0));
  let pillow = 0.5 + 0.5 * sin(dot(b, vec2f(3.9, 4.9)) + 2.0 * seed) * sin(dot(b, vec2f(-6.2, 3.1)) + 7.0 * seed);
  let c = sin(vec2f(dot(b, vec2f(9.1, -5.3)), dot(b, vec2f(4.7, 11.3))) + seed * vec2f(4.0, 11.0));
  let crease = 1.0 - dot(sqrt(c * c + 0.08), vec2f(pillow, 1.0 - pillow));
  let fold = R * (0.004 + 0.006 * layer + 0.04 * canopies[ii].foot.w * pillow + 0.036 * crease);
  let x = dot(d, up) - level - fold;
  let soft = ${CLOTH_SOFT} * R;
  return foot + d + up * (0.5 * (sqrt(x * x + soft * soft) - x));
}
`;

// ------------------------------------------------------------------------------ a canopy that carries nothing

/**
 * A canopy whose lines are slack: what it carried is down, or has let it go. One motion for both, so that the release
 * of a canopy that already lies there changes nothing. All in the coordinates of the effect domain.
 */
export interface LooseCanopy {
  style: CanopyStyleDef;
  /** Radius when open and length from the craft to the skirt, m. */
  radius: number;
  lineLength: number;
  seed: number;
  /** Torn: it holds no air. */
  failed: boolean;
  /** Centre of the skirt, its velocity, the axes (Y: skirt to crown). The cloth itself never goes under the surface; this centre does. */
  pos: Vec3;
  vel: Vec3;
  X: Vec3;
  Y: Vec3;
  Z: Vec3;
  /** Where the lines meet, and the end of the riser. */
  knot: Vec3;
  knotVel: Vec3;
  end: Vec3;
  endVel: Vec3;
  /** Degree of filling now, and when the lines went slack. */
  inflation: number;
  filled: number;
  flutter: number;
  /** Seconds since the lines went slack, seconds it has lain flat, and how deep under the sea it lies, m (`LooseWorld.surface` lies as deep). */
  age: number;
  lain: number;
  depth: number;
}

/** What acts on a loose canopy. */
export interface LooseWorld {
  /** What the cloth comes to rest on. Null: nothing under it and no air (space). */
  surface: Surface | null;
  /** m/s^2, and the air's density relative to a standard sea level. */
  gravity: number;
  air: number;
  wind: Vec3;
  /** What it carried and how far that reaches, m; `tied`: the lines still end there. */
  load: { pos: Vec3; radius: number; tied: boolean } | null;
  /** Fall of a slack canopy in standard air and gravity, m/s; the time it collapses in, in falls through its own diameter. */
  sinkSpeed: number;
  collapseTime: number;
}

/** What a canopy without a load stays filled to: the air it falls through holds the crown half open. */
const SLACK_FILL = 0.35;
/** Fall of the crown once the skirt is down and the air must leave through the cloth, of the free fall; and its last breath. */
const CUSHION = 0.35;
const LAST_AIR = 0.02;
/** How far a slack canopy leans over with its drift, rad, and how quickly, s; a torn one keels over. */
const LEAN = 0.6;
const LEAN_TIME = 3;
/** Drag of the water or the ground on cloth that lies there, 1/s. */
const GRIP = 1.5;
/** Soaking: seconds a canopy floats, seconds until it goes down at its full speed, and that speed, m/s (standard gravity). */
const FLOATS = 15;
const SOAKS = 15;
const DROWN_SPEED = 0.4;
/** Longest step, s, and most steps for one frame of a warped clock: every law below holds at any step. */
const STEP = 0.05;
const MAX_STEPS = 240;
/** Fall where there is no air to speak of, m/s. */
const FREE = 200;

const profiles = new WeakMap<CanopyStyleDef, Map<number, CanopyProfile>>();
/** `canopyProfile`, kept: 200 degrees of filling per style. */
export function keptProfile(style: CanopyStyleDef, inflation: number): CanopyProfile {
  const q = Math.round(200 * saturate(inflation));
  let kept = profiles.get(style);
  if (!kept) profiles.set(style, (kept = new Map()));
  let p = kept.get(q);
  if (!p) kept.set(q, (p = canopyProfile(style, q / 200)));
  return p;
}

/** Highest point of the cloth over the centre of its skirt, m. */
export function crownHeight(c: Pick<LooseCanopy, 'style' | 'radius' | 'inflation' | 'Y'>, up: Vec3): number {
  const p = keptProfile(c.style, c.inflation);
  const cos = Math.max(0, v3.dot(c.Y, up));
  return c.radius * (p.height * cos + p.radius * Math.sqrt(1 - Math.min(1, cos * cos)));
}

/** Fall of a slack canopy here, m/s. */
const fallSpeed = (w: LooseWorld, failed: boolean): number => Math.min(FREE, w.sinkSpeed * (failed ? 2.5 : 1) * Math.sqrt(w.gravity / G0 / Math.max(w.air, 1e-6)));

/** A point of slack line: it falls through the air with the wind and lies where it comes down. */
function fallLine(p: Vec3, v: Vec3, w: LooseWorld, s: Surface, fall: number, h: number): Vec3 {
  const u = v3.sub(v, w.wind);
  const k = (w.gravity / (fall * fall)) * v3.len(u) * h;
  const vel = v3.scale(v3.add(v3.addScaled(v, s.up, -w.gravity * h), v3.scale(w.wind, k)), 1 / (1 + k));
  const to = v3.addScaled(p, vel, h);
  return clearance(to, s) < 0 ? above(p, s) : to;
}
const above = (p: Vec3, s: Surface): Vec3 => v3.addScaled(p, s.up, Math.max(0, -clearance(p, s)));
/** p, no further than `reach` from q. */
function within(p: Vec3, q: Vec3, reach: number): Vec3 {
  const d = v3.dist(p, q);
  return d > reach ? v3.lerp(q, p, reach / d) : p;
}

/** Go on for `dt` seconds. */
export function stepLoose(c: LooseCanopy, w: LooseWorld, dt: number): void {
  if (!(dt > 0)) return;
  // Once everything lies still only the water is left to work on it.
  const steps = c.lain > FLOATS + SOAKS ? 1 : Math.min(MAX_STEPS, Math.ceil(dt / STEP));
  for (let i = 0; i < steps; i++) step(c, w, dt / steps);
  // Soaked through it goes under: all of it, as it lies.
  if (!w.surface?.water || (w.load?.tied && c.depth > 0.5 * c.lineLength)) return;
  const sinks = dt * DROWN_SPEED * Math.sqrt(w.gravity / G0) * smoothstep(FLOATS, FLOATS + SOAKS, c.lain);
  c.depth += sinks;
  c.pos = v3.addScaled(c.pos, w.surface.up, -sinks);
}

function step(c: LooseCanopy, w: LooseWorld, h: number): void {
  const s = w.surface;
  c.age += h;
  const collapse = (w.collapseTime * 2 * c.radius) / w.sinkSpeed;
  c.inflation += ((c.failed ? 0.004 : SLACK_FILL * c.filled) - c.inflation) * (1 - Math.exp(-h / collapse));
  if (!s) {
    for (const [p, v] of [[c.pos, c.vel], [c.knot, c.knotVel], [c.end, c.endVel]] as const) v3.addScaledTo(p, p, v, h);
    return;
  }
  const { up } = s;
  const begun = 1 - Math.exp(-2 * c.age);
  // (On a slope it is down when its lower side is.)
  const top = crownHeight(c, up) + fallsAway(c.pos, s);
  const fall = fallSpeed(w, c.failed);
  const high = clearance(c.pos, s);
  /** 0 in the air .. 1 with the skirt down, and how much of the crown still stands. */
  const down = smoothstep(0.3 * top, -0.3 * top, high);
  const stands = Math.max(0, top + high);

  // It drifts with the wind, and glides clear of what it carried: a canopy without a load never falls straight.
  const flat = (a: Vec3): Vec3 => v3.reject(a, up);
  let along = flat(w.wind);
  const vh = flat(c.vel);
  if (w.load) {
    const left = Math.max(0, high) / fall + 1.5;
    const lands = v3.addScaled(flat(v3.sub(c.pos, w.load.pos)), vh, left);
    const clear = 1.3 * c.radius * keptProfile(c.style, c.inflation).radius + w.load.radius;
    const off = v3.len(lands);
    if (off < clear) {
      const side = off > 0.01 * c.radius ? lands : v3.reject(quat.rotate(quat.fromAxisAngle(up, TWO_PI * c.seed), v3.anyOrthogonal(up)), up);
      along = v3.addScaled(along, v3.normalize(side), begun * Math.min(0.6 * fall, (clear - off) / left));
    }
  }
  const slip = v3.len(v3.sub(c.vel, along));
  const hold = 1 - Math.exp(-h * (w.gravity / (fall * fall)) * slip * (1 - down));
  const across = v3.scale(v3.lerp(vh, along, hold), Math.exp(-h * GRIP * down));
  // Down at the speed its drag allows; on the surface the crown settles as the air leaves it.
  const settles = fall * (CUSHION * smoothstep(0, 0.4 * top, stands) + LAST_AIR);
  const speed = lerp(fall, settles, down);
  const v0 = v3.dot(c.vel, up);
  const v1 = (v0 - w.gravity * h) / (1 + (h * w.gravity * Math.abs(v0)) / (speed * speed));
  c.vel = v3.addScaled(across, up, v1);
  c.pos = v3.addScaled(c.pos, c.vel, h);
  if (w.load?.tied) {
    const skirt = above(c.pos, s);
    c.pos = v3.add(c.pos, v3.sub(within(skirt, w.load.pos, c.lineLength), skirt));
  }
  // Lying: the shape is under its ground or the lowest trough, and all of the cloth on the surface.
  const rest = -top - 0.05 * c.radius - s.waves.reduce((a, x) => a + x.amplitude, 0);
  const deep = (s.relief ? clearance(c.pos, s) : v3.dot(v3.sub(c.pos, s.foot), up)) - rest;
  if (deep < 0) {
    c.pos = v3.addScaled(c.pos, up, -deep);
    c.vel = v3.reject(c.vel, up);
  }

  const lean = v3.add(flat(c.vel), v3.scale(flat(c.Y), 0.5));
  const aim = c.failed ? 1.35 : LEAN;
  const to = v3.normalize(v3.addScaled(v3.scale(up, Math.cos(aim)), v3.normalize(v3.lenSq(lean) > 1e-6 ? lean : flat(c.X)), Math.sin(aim)));
  const share = begun * (1 - down) * (1 - Math.exp((-h * (c.failed ? 3 : 1)) / LEAN_TIME));
  const turn = quat.fromRotVec(v3.scale(quat.toRotVec(quat.fromTo(c.Y, to)), share));
  c.X = quat.rotate(turn, c.X);
  c.Y = quat.rotate(turn, c.Y);
  c.Z = quat.rotate(turn, c.Z);
  c.flutter += (lerp(2, 0.3, down) - c.flutter) * (1 - Math.exp(-h));

  if (stands < 0.1 * top) c.lain += h;

  // The lines: a knot and an end that fall, on lines that do not stretch.
  const susp = c.style.suspensionFraction * c.lineLength;
  const riser = c.lineLength - susp;
  const knot = c.knot;
  const end = c.end;
  c.end = w.load?.tied ? w.load.pos : fallLine(end, c.endVel, w, s, fall, h);
  c.knot = fallLine(knot, c.knotVel, w, s, fall, h);
  const gap = v3.dist(c.knot, c.end) - riser;
  if (gap > 0) {
    const pull = v3.scale(v3.normalize(v3.sub(c.end, c.knot)), gap);
    c.knot = v3.addScaled(c.knot, pull, w.load?.tied ? 1 : 0.5);
    if (!w.load?.tied) c.end = v3.addScaled(c.end, pull, -0.5);
  }
  c.knot = above(within(c.knot, above(c.pos, s), susp), s);
  c.knotVel = v3.scale(v3.sub(c.knot, knot), 1 / h);
  c.endVel = v3.scale(v3.sub(c.end, end), 1 / h);
}
