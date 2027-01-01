/**
 * Builds the projected map geometry for one (snapshot, camera, viewport): sampled polylines of every
 * trajectory and reference orbit, markers, nodes, bodies, vessels and surface targets, all positioned in
 * float64 and projected by one Projector. Both the GPU draw list and hit-testing read this structure, so
 * the pointer is always tested against exactly what is drawn.
 *
 * The builder runs every frame the camera or the snapshot changes. It keeps its scratch storage (vertex
 * arrays, sampler, curve objects) between frames, and caches what depends on the snapshot alone (orbits of
 * other vessels, node locations, label text) for as long as its inputs are unchanged.
 *
 * BURNS OF THE AUTOPILOT come as `OrderedBurn` (src/core/contracts/sim.ts: the middle of the push, which way and how much, done or not,
 * whose), given to the plan of the session by `Planning.setOrders`. They need nothing here: the path they bend, the burn on it and a
 * mark with a name (`Marker.by`) arrive in the patches, as those of the pilot's own nodes do.
 */
import type { CameraState } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { BurnArc, ManeuverNode, Marker, MarkerKind, Patch, SimSnapshot, SurfaceTarget, VesselSnapshot } from '@/core/contracts/sim';
import { activeVesselOf, isShip, shipTitle, targetNameOf, targetVesselOf } from '@/core/access/snapshotAccess';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { conicFromState, conicMaxTrueAnomaly, conicPosition, conicRadiusCrossing, conicTrueAnomaly, timeSincePeriapsis, type ConicElements } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { isFullRevolution } from './anomalyTime';
import { bodyOrbitLineDrawn, labelledBodies, mapFocusBodyId, orbitLineView, unlabelledBodyDrawn, viewSystem } from './bodyOrbits';
import { ViewConic } from './conicCurve';
import {
  AFTER_NODE_DIM,
  BODY_ICON_MAX_RADIUS_PX,
  BURN_LINE_WIDTH_PX,
  CHORD_TOLERANCE_PX,
  CLIP_DEPTH_REL,
  COINCIDENT_PX,
  COLORS,
  DASH_ALIGN_PX,
  DASH_PERIOD_PX,
  DEBRIS_CHORD_TOLERANCE_PX,
  FAINT_CHORD_TOLERANCE_PX,
  FAINT_LINE_WIDTH_PX,
  GHOST_APART_PX,
  HOVER_ORBIT_WIDTH_PX,
  LIMB_DAY_FACTOR,
  LIMB_WIDTH_PX,
  LINE_WIDTH_PX,
  MAX_POINTS_PER_CURVE,
  OCCLUSION_FADE_PX,
  ORBIT_MIN_SPAN_PX,
  SMALL_OBJECT_PX,
  SURFACE_SLACK_MARGIN,
  TARGET_MIN_BODY_PX,
  UNSURE_DIM,
  VISIBLE_LIMB_OPTICAL_DEPTH,
  ZONE_LINE_WIDTH_PX,
  type Rgba,
} from './constants';
import { locateNode, type NodeLocation, type PatchKey, type PatchList } from './nodes';
import { occlusionWeight, orderOccluders, visibleAtmosphereHeight, type Occluder, type OccluderCandidate } from './occlusion';
import { homeOf, legsOf, placeOfMark, Places, positionAt, type Leg, type Way } from './onePath';
import { Projector, type Viewport } from './projection';
import { FAINT_MAX_TURN, Sampler, type SampledCurve } from './sampler';

const TWO_PI = 2 * Math.PI;
/** Dash alignment (alignDashes) only between lines within 15 degrees of parallel on screen, running the same way. */
const ALIGN_MIN_COS = Math.cos((15 * Math.PI) / 180);

/**
 * Breakpoints of a sampled line, kept from build to build under the line's id. While the conic keeps its
 * shape (a coasting vessel, a body orbit, an SOI circle) only the view changes between frames, so the next
 * build evaluates the curve at the same parameters and verifies the exact chord error of every piece
 * (`Sampler.resample`) instead of refining from scratch: one evaluation and one error per vertex, no
 * trigonometry, no heap. A piece over the tolerance, a changed shape or a range the breakpoints do not
 * cover falls back to a fresh sampling, so the drawn line is within the tolerance on every frame.
 */
interface BreakpointCache {
  kind: ViewConic['kind'];
  e: number;
  /** Tolerance (device px) the line is drawn to. */
  tolerance: number;
  /** The range was one whole revolution of an ellipse: the breakpoints serve any start parameter. */
  closed: boolean;
  n: number;
  u: Float64Array;
  c: Float64Array;
  s: Float64Array;
  /** Vertices of the fresh sampling's initial partition and its greatest piece error. */
  initial: number;
  maxError: number;
  /** Set when the view has zoomed out since the fresh sampling: the next build samples afresh. */
  stale: boolean;
  /** Build counter of the last use (unused entries are dropped). */
  used: number;
}
/**
 * A fresh sampling that will be re-used refines to this fraction of the tolerance, so a slowly turning or
 * zooming view does not push a piece over the tolerance in the next frames (about 12 % more vertices).
 */
const REUSE_HEADROOM = 0.8;
/** Breakpoints are dropped when the greatest error has fallen to this fraction of the fresh sampling's. */
const REUSE_OVER_REFINED = 0.5;
/** Largest change of eccentricity, as a fraction of |1 - e^2|, for which the breakpoints still apply. */
const REUSE_SHAPE_TOLERANCE = 1e-3;
/** Breakpoints closer than this to an end of the range (rad) are left out. */
const REUSE_PARAM_EPS = 1e-9;
/** Unused entries are swept every this many builds. */
const REUSE_SWEEP_BUILDS = 256;

export type LineKind = 'current' | 'planned' | 'vesselOrbit' | 'debrisOrbit' | 'bodyOrbit' | 'soi' | 'recoveryZone' | 'ghostBody' | 'limb' | 'burn' | 'kept';

export interface LineRecord {
  kind: LineKind;
  id: string;
  /** Vertex range in MapScene.verts. */
  start: number;
  count: number;
  color: Rgba;
  /** Device pixels. */
  width: number;
  dashed: boolean;
  /**
   * The sampled curve (for parameter -> anomaly on hit-testing); null for a line through points, whose parameter
   * is the time where it is a trajectory's. Curve objects are reused by the next build: read it only while this
   * scene is the current one.
   */
  curve: ViewConic | null;
  /** Set for trajectories of the active vessel. */
  patchKey?: PatchKey;
  patch?: Patch;
  /**
   * Trailing vertices that only close the seam of a whole ellipse (VertexArrays.appendLine): the ring itself
   * ends at `start + count - 1 - seam`, on its first vertex.
   */
  seam: number;
  /** Vertices on screen and in front of the eye (for tests and the lab statistics). */
  visibleVertices: number;
  /** Larger side of the screen bounding box of the vertices in front of the eye, device px. */
  span: number;
  capped: boolean;
  /** Curve evaluations the sampler spent on this line this frame. */
  evaluations: number;
  /**
   * Radial depth (m) below a body surface that still counts as on it in the occlusion test: non-zero for
   * lines lying on a body (recovery zones), whose chords dip below the sphere between vertices. The line is
   * tested against the sphere shrunk by this much, so the allowance does not grow toward the limb.
   */
  occlusionSlack: number;
  /** Drawn with the dark casing (every line except the body silhouettes, which lie on a bright limb). */
  casing: boolean;
}

/** A line sampled from a conic (every line except a radial patch). */
export type PatchCurveLine = LineRecord & { curve: ViewConic };

export type MarkerShape =
  | 'apoapsis'
  | 'periapsis'
  | 'inclination'
  | 'soiEnter'
  | 'soiExit'
  | 'impact'
  | 'entry'
  | 'closest'
  | 'node'
  | 'surfacePoint'
  | 'pin'
  | 'pad'
  | 'zone';

export interface PointItem {
  id: string;
  /** Screen position (device px) and whether it is drawable at all (in front of the eye). */
  x: number;
  y: number;
  front: boolean;
  /** Occlusion weight 0 (visible) .. 1 (hidden behind a body). */
  hidden: number;
  /** View-space position (float64). */
  view: Vec3;
}

export interface MarkerItem extends PointItem {
  /** A trajectory marker, or the ground point of an impact / entry. */
  kind: MarkerKind | 'impactSurface' | 'entrySurface';
  marker: Marker;
  /** When the craft comes there: to a place of its orbit it comes again with every round. */
  ut: number;
  patchKey: PatchKey;
  shape: MarkerShape;
  color: Rgba;
  /** Short label (first line bright, rest dim) and the hover details. */
  label: string[];
  details: string[];
  priority: number;
  /** On a leg that says nothing by itself: a small mark without its label. */
  hushed?: boolean;
  /** Its numbers are no nearer than a flown burn comes to its plan. */
  about?: boolean;
  /** For a ground point (impactSurface / entrySurface): the trajectory marker it belongs to. */
  parent?: MarkerItem;
}

export interface NodeItem extends PointItem {
  loc: NodeLocation;
  /** Screen-space lines of the node frame: unit axis -> projected direction and foreshortening (0..1). */
  axes: { prograde: AxisScreen; normal: AxisScreen; radial: AxisScreen };
  /** ROOT position of the node (float64). */
  root: Vec3;
}

export interface AxisScreen {
  dx: number;
  dy: number;
  /** sin of the angle between the axis and the view ray: 1 = in the screen plane, 0 = along the ray. */
  extent: number;
}

export interface BodyItem extends PointItem {
  bodyId: string;
  name: string;
  /** Projected radius in device px. */
  radiusPx: number;
  small: boolean;
  ghost: boolean;
  label: string;
  /** Unit direction to the sun in view space (x right, y up, z toward the eye); 0, 0, 0 for the star itself. */
  sunX: number;
  sunY: number;
  sunZ: number;
  /** Display colour of the lit disc (the body's mean albedo colour, brightened), for its icon. */
  tint: Rgba;
  /** The body emits its own light (a star): its icon is not shaded. */
  star: boolean;
  /** Projected radius of its sphere of influence, device px (Infinity: none, or the eye is inside it). */
  soiPx: number;
  /**
   * Named in this view (bodyOrbits.ts `labelledBodies`: the focus system, the target and the path, a body whose
   * orbit the view is wide enough to hold). An unlabelled body is a dot: no name, no count, never a cluster's head.
   */
  labelled: boolean;
  /** Set on a ghost: the visit it stands for. */
  visit?: GhostBody;
}

export interface VesselItem extends PointItem {
  vesselId: string;
  bodyId: string;
  /** What the pilot calls it: another pilot's callsign, its own name, "You" with it beside other ships. */
  name: string;
  active: boolean;
  target: boolean;
  debris: boolean;
  /** Screen direction of the velocity relative to the vessel's body (unit; 0, 0 when it points at the eye). */
  dirX: number;
  dirY: number;
}

export interface TargetItem extends PointItem {
  target: SurfaceTarget;
  shape: MarkerShape;
  color: Rgba;
}

/** A body the path visits, drawn where it will be when the craft is nearest to it. */
export interface GhostBody {
  /** `<body>@<list>/<index of the leg>`. */
  id: string;
  bodyId: string;
  /** ROOT position. */
  pos: Vec3;
  /** When the craft is nearest, and the lowest height of the pass over the surface of reference (null: the leg states none). */
  ut: number;
  height: number | null;
  /** The highest height of the orbit it stays in there (null: it does not stay, or the leg states none). */
  top: number | null;
  /** A burn still to be made leads there: the heights are no nearer than a flown burn comes to its plan. */
  about: boolean;
  /** What becomes of the craft there, when it does not pass (`orbit`: it stays, and `ut` is when its orbit begins). */
  ends: 'impact' | 'atmosphere' | 'orbit' | null;
}

/** Struct-of-arrays vertex storage of all polylines (float64). */
export class VertexArrays {
  capacity = 0;
  n = 0;
  vx = new Float64Array(0);
  vy = new Float64Array(0);
  vz = new Float64Array(0);
  sx = new Float64Array(0);
  sy = new Float64Array(0);
  u = new Float64Array(0);
  /** UT at the vertex (NaN when not meaningful). */
  t = new Float64Array(0);
  /** Cumulative screen length along the polyline over its drawn segments, device px; for a dashed patch the arc length in metres from the node (SceneBuilder.dashAlongPath). */
  len = new Float64Array(0);
  /** Dashed patches: the dash octave of the segment from this vertex (log2 of the world dash period, metres). */
  oct = new Float64Array(0);
  /** Per-vertex alpha multiplier (dimming after the first node). */
  alpha = new Float64Array(0);
  /** Fade with time ahead, 0 (now) .. 1 (far future): lowers alpha toward FADE_FLOOR and tints toward white. */
  fade = new Float64Array(0);
  /** 1 when the vertex lies in front of the eye (CLIP_DEPTH_REL); sx / sy are NaN otherwise. */
  front = new Uint8Array(0);
  /** 1 when the segment from this vertex to the next one is drawn (both ends in front, not the line's end). */
  seg = new Uint8Array(0);
  /**
   * 1 when the segment to the next vertex is not drawn but is the neighbour of a drawn one (the seam of a closed
   * ring): the GPU joins the drawn segments there instead of capping them.
   */
  join = new Uint8Array(0);
  /**
   * 1 when the segment to the next vertex lies on a higher-priority line and is not drawn (SceneBuilder.
   * suppressCoincident). It stays a segment for hit-testing and node sliding (`seg` is unchanged).
   */
  cover = new Uint8Array(0);
  /**
   * Part of the segment to the next vertex that lies on a higher-priority line and is not drawn, as screen
   * parameters [cut0, cut1] along it (cut1 <= cut0: none; below 0 / above 1: hidden up to that end, its cap
   * included). A segment hidden over its whole length has `cover` set instead.
   */
  cut0 = new Float64Array(0);
  cut1 = new Float64Array(0);
  /**
   * Dashed lines: the depth (m) the dash octave is chosen from (shaders.ts dashOctave): the vertex's own depth,
   * or beside an earlier dashed patch whose phase it takes (SceneBuilder.alignDashes) that patch's depth there,
   * so both choose the same octave in every cell.
   */
  dz = new Float64Array(0);
  /** Cumulative screen length along the line over its drawn segments, device px (as `len` before dashing). */
  slen = new Float64Array(0);

  reserve(extra: number): void {
    const need = this.n + extra;
    if (need <= this.capacity) return;
    const cap = Math.max(need, Math.ceil(this.capacity * 1.5), 4096);
    const grow = (a: Float64Array): Float64Array<ArrayBuffer> => {
      const b = new Float64Array(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    const grow8 = (a: Uint8Array): Uint8Array<ArrayBuffer> => {
      const b = new Uint8Array(cap);
      b.set(a.subarray(0, this.n));
      return b;
    };
    this.vx = grow(this.vx);
    this.vy = grow(this.vy);
    this.vz = grow(this.vz);
    this.sx = grow(this.sx);
    this.sy = grow(this.sy);
    this.u = grow(this.u);
    this.t = grow(this.t);
    this.len = grow(this.len);
    this.oct = grow(this.oct);
    this.alpha = grow(this.alpha);
    this.fade = grow(this.fade);
    this.front = grow8(this.front);
    this.seg = grow8(this.seg);
    this.join = grow8(this.join);
    this.cover = grow8(this.cover);
    this.cut0 = grow(this.cut0);
    this.cut1 = grow(this.cut1);
    this.dz = grow(this.dz);
    this.slen = grow(this.slen);
    this.capacity = cap;
  }

  /**
   * Append a line of `count` view-space vertices in one pass, cutting it where it passes behind the eye: a
   * vertex is in front when its depth exceeds CLIP_DEPTH_REL of its distance (and twice the near plane); where
   * consecutive vertices lie on different sides, a vertex is inserted at that depth on the chord between them,
   * in float64. Also fills the drawn-segment flags, the cumulative screen length along drawn segments (the dash
   * phase, from the line's first vertex: the node end of a planned patch), and `out` with the line's vertex
   * range, its visible vertex count and the larger side of its screen bounding box.
   *
   * A `closed` line (a whole ellipse, its last vertex on its first) is written with its second and third
   * vertices once more at the end; the first and the last segment then only serve as join neighbours, so every
   * drawn segment, the ones at the seam included, has a neighbour on both sides (no end caps there).
   */
  appendLine(proj: Projector, count: number, xs: ArrayLike<number>, ys: ArrayLike<number>, zs: ArrayLike<number>, us: ArrayLike<number>, out: LineSpan, closed = false): void {
    const wrap = closed && count >= 4;
    const total = wrap ? count + 2 : count;
    const turn = wrap ? us[count - 1]! - us[0]! : 0;
    this.reserve(2 * total);
    const vx = this.vx;
    const vy = this.vy;
    const vz = this.vz;
    const sx = this.sx;
    const sy = this.sy;
    const uu = this.u;
    const front = this.front;
    const seg = this.seg;
    const len = this.len;
    const near2 = 2 * proj.near;
    const focal = proj.focal;
    const cx = proj.cx;
    const cy = proj.cy;
    const W = proj.width;
    const H = proj.height;
    const start = this.n;
    let j = start;
    let L = 0;
    let visible = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    let prevFront = false;
    let ringEnd = start;
    for (let i = 0; i < total; i++) {
      // after the ring's last vertex: its 2nd and 3rd vertex again, one turn on in the parameter
      const src = i < count ? i : i - count + 1;
      const x = xs[src]!;
      const y = ys[src]!;
      const z = zs[src]!;
      const u = us[src]! + (i < count ? 0 : turn);
      const depth = -z;
      // |x| + |y| + |z| bounds the distance from above: most vertices pass without a square root
      const f = depth > near2 && (depth > CLIP_DEPTH_REL * (Math.abs(x) + Math.abs(y) + depth) || depth > CLIP_DEPTH_REL * Math.sqrt(x * x + y * y + z * z));
      if (i > 0 && f !== prevFront) {
        // the cut vertex: on the chord, at the clip depth (float64), in front
        const k = j - 1;
        const px = vx[k]!;
        const py = vy[k]!;
        const pz = vz[k]!;
        const rp = Math.sqrt(px * px + py * py + pz * pz);
        const cut = Math.max(near2, CLIP_DEPTH_REL * Math.max(Math.sqrt(x * x + y * y + z * z), rp));
        const s = Math.min(1, Math.max(0, (-pz - cut) / (-pz - depth)));
        const qx = px + (x - px) * s;
        const qy = py + (y - py) * s;
        const qz = pz + (z - pz) * s;
        vx[j] = qx;
        vy[j] = qy;
        vz[j] = qz;
        uu[j] = uu[k]! + (u - uu[k]!) * s;
        const m = focal / -qz;
        sx[j] = cx + qx * m;
        sy[j] = cy - qy * m;
        front[j] = 1;
        j++;
      }
      vx[j] = x;
      vy[j] = y;
      vz[j] = z;
      uu[j] = u;
      front[j] = f ? 1 : 0;
      if (f) {
        const m = focal / -z;
        sx[j] = cx + x * m;
        sy[j] = cy - y * m;
      } else {
        sx[j] = NaN;
        sy[j] = NaN;
      }
      j++;
      prevFront = f;
      if (i === count - 1) ringEnd = j - 1;
    }
    // links, dash length, statistics (one pass over what was written)
    const tt = this.t;
    const alpha = this.alpha;
    const fade = this.fade;
    const join = this.join;
    const cover = this.cover;
    const cut0 = this.cut0;
    const cut1 = this.cut1;
    const slen = this.slen;
    const dzs = this.dz;
    for (let q = start; q < j; q++) {
      tt[q] = NaN;
      alpha[q] = 1;
      fade[q] = 0;
      seg[q] = 0;
      join[q] = 0;
      cover[q] = 0;
      cut0[q] = 0;
      cut1[q] = 0;
      dzs[q] = -vz[q]!;
      if (front[q] !== 1) {
        len[q] = L;
        slen[q] = L;
        continue;
      }
      const px = sx[q]!;
      const py = sy[q]!;
      if (q > start && front[q - 1] === 1) {
        seg[q - 1] = 1;
        const dx = px - sx[q - 1]!;
        const dy = py - sy[q - 1]!;
        L += Math.sqrt(dx * dx + dy * dy);
      }
      len[q] = L;
      slen[q] = L;
      if (px >= 0 && py >= 0 && px <= W && py <= H) visible++;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
    if (wrap) {
      // the first and the last segment repeat the seam's pieces: join neighbours only
      if (seg[start] === 1) {
        seg[start] = 0;
        join[start] = 1;
      }
      if (seg[j - 2] === 1) {
        seg[j - 2] = 0;
        join[j - 2] = 1;
      }
    }
    this.n = j;
    out.start = start;
    out.count = j - start;
    out.visible = visible;
    out.seam = j - 1 - ringEnd;
    out.span = x1 >= x0 ? Math.max(x1 - x0, y1 - y0) : 0;
  }
}

/** Vertex range and screen statistics of a line appended by VertexArrays.appendLine. */
export interface LineSpan {
  start: number;
  count: number;
  /** Vertices after the ring's last one (seam of a closed line). */
  seam: number;
  visible: number;
  span: number;
}

export interface SceneOptions {
  /** Draw the orbits of all debris (default off: debris are dots, their orbit shows on hover). */
  debrisOrbits: boolean;
  /** A vessel whose orbit is drawn whatever it is (the hovered one), or null. */
  highlightVesselId: string | null;
  /** The pilot's crews and crewmates: the orbits of their ships are drawn as those of the pilot's own. */
  company?: ReadonlySet<string>;
}

export interface MapScene {
  snapshot: SimSnapshot;
  camera: CameraState;
  proj: Projector;
  options: SceneOptions;
  verts: VertexArrays;
  lines: LineRecord[];
  markers: MarkerItem[];
  nodes: NodeItem[];
  bodies: BodyItem[];
  vessels: VesselItem[];
  targets: TargetItem[];
  occluders: Occluder[];
  /** The body as which the view sees the path (onePath.ts). */
  homeId: string;
  /** The bodies the path visits, where they will be then. */
  /** When the first planned burn is lit (Infinity: none is planned). From there on the present orbit is not flown. */
  firstNodeUt: number;
  ghosts: GhostBody[];
}

interface BodyInfo {
  id: string;
  name: string;
  radius: number;
  /** Radius of the visible limb (the top of the atmosphere glow), m. */
  vis: number;
  pos: Vec3;
  q: SimSnapshot['bodies'][number]['qFixedToRoot'];
  soi: number | null;
  orbit: ConicElements | null;
  parent: string | null;
  attractor: boolean;
  star: boolean;
  sunDir: Vec3;
  tint: Rgba;
}

const MARKER_STYLE: Record<MarkerKind, { shape: MarkerShape; color: Rgba; priority: number }> = {
  apoapsis: { shape: 'apoapsis', color: COLORS.apsis, priority: 6 },
  periapsis: { shape: 'periapsis', color: COLORS.apsis, priority: 6 },
  ascendingNode: { shape: 'inclination', color: COLORS.inclination, priority: 3 },
  descendingNode: { shape: 'inclination', color: COLORS.inclination, priority: 3 },
  soiEnter: { shape: 'soiEnter', color: COLORS.soiMarker, priority: 5 },
  soiExit: { shape: 'soiExit', color: COLORS.soiMarker, priority: 5 },
  impact: { shape: 'impact', color: COLORS.impact, priority: 8 },
  atmosphereEntry: { shape: 'entry', color: COLORS.entry, priority: 8 },
  closestApproach: { shape: 'closest', color: COLORS.closest, priority: 4 },
  // The closest approach to a targeted vessel: the same mark, ahead of a body's (it is the one a rendezvous is flown to).
  targetApproach: { shape: 'closest', color: COLORS.closest, priority: 5 },
  maneuverNode: { shape: 'node', color: COLORS.node, priority: 9 },
};

/** Planes nearer to each other than this (rad) read as one. */
const LEAST_INCLINATION = 0.05 * (Math.PI / 180);
/** A closest approach further off than this share of the way to the target is none. */
const FAR_SHARE = 0.5;

const NO_TEXT: string[] = [];

export interface LabelSource {
  markerLabel(item: Omit<MarkerItem, 'label' | 'details'>, scene: { snapshot: SimSnapshot; defs: DefLibrary }): { label: string[]; details: string[] };
}

/** Orbit of another vessel, kept while its state is unchanged. */
interface VesselOrbitCache {
  rx: number;
  ry: number;
  rz: number;
  vx: number;
  vy: number;
  vz: number;
  ut: number;
  conic: ConicElements;
  nuNow: number;
}

/** The legs of the path as one body sees them, of one prediction. */
interface SeenPath {
  current: Patch[];
  planned: Patch[];
  places: Places;
  legs: { current: Leg[]; planned: Leg[]; kept: Leg[] };
}

/** The true anomalies between which a patch is drawn: once round at most, and short of an open conic's asymptotes. */
function drawnSpan(p: Patch): [number, number] {
  if (isFullRevolution(p)) return [p.nuStart, p.nuStart + TWO_PI];
  const lim = p.conic.period === null ? conicMaxTrueAnomaly(p.conic) - 1e-7 : Infinity;
  return [Math.max(-lim, Math.min(lim, p.nuStart)), Math.max(-lim, Math.min(lim, p.nuEnd))];
}

/** Node location, kept while the node and the predicted patches are the same objects. */
interface NodeCache {
  node: ManeuverNode;
  current: Patch[];
  planned: Patch[];
  loc: NodeLocation | null;
}

/** When the craft, which was at a place of its orbit at `ut`, is there again from `now` on and before `until`; `ut` when it does not come again. */
export function nextPass(p: Patch, ut: number, now: number, until: number): number {
  const T = p.conic.period;
  if (!T || ut >= now) return ut;
  const next = ut + Math.ceil((now - ut) / T) * T;
  return next < until && (p.endReason === 'closed' || next <= p.tEnd) ? next : ut;
}

const nextTime = (m: Marker, p: Patch, now: number, until: number): number => (['periapsis', 'apoapsis', 'ascendingNode', 'descendingNode'].includes(m.kind) ? nextPass(p, m.ut, now, until) : m.ut);

/** Where the body of a leg stands for what is planned on it at `ut`, relative to the home's centre: where it will be then, unless the leg is an orbit seen from beside or below. */
const centreOf = (leg: Leg, p: Patch, places: Places, ut: number): Vec3 => (leg.way || places.isBelowHome(p.bodyId) ? places.of(p.bodyId, ut) : leg.at);

export class SceneBuilder {
  private readonly sampler = new Sampler();
  private readonly verts = new VertexArrays();
  private readonly span: LineSpan = { start: 0, count: 0, seam: 0, visible: 0, span: 0 };
  private readonly tmpV: Vec3 = { x: 0, y: 0, z: 0 };
  /** Curve objects, reused by index every build. */
  private readonly curves: ViewConic[] = [];
  private curvesUsed = 0;
  /** Label text per marker object, reused while its inputs are unchanged (camera-only frames). */
  private readonly labelCache = new WeakMap<Marker, Map<string, { ut: number; target: string | null; landingId: string | null; miss: number; text: { label: string[]; details: string[] } }>>();
  private readonly vesselOrbits = new Map<string, VesselOrbitCache>();
  private readonly nodeLocations = new Map<string, NodeCache>();
  /** Breakpoints per line id, and scratch for the list handed to the sampler. */
  private readonly breakpoints = new Map<string, BreakpointCache>();
  private bu = new Float64Array(64);
  private bc = new Float64Array(64);
  private bs = new Float64Array(64);
  private builds = 0;
  /** Per body: visible-limb radius and icon colour (from the definitions; computed once). */
  private readonly bodyStyles = new Map<string, { radius: number; vis: number; tint: Rgba }>();
  /** Occupancy bitmap of the coincidence test (suppressCoincident), reused; the cells marked in the last build. */
  private occ = new Int32Array(0);
  private marked = new Int32Array(4096);
  private nMarked = 0;
  /** Dash alignment grid (alignDashes): vertex index + 1 of the dashed segment through each cell; the cells set. */
  private own = new Int32Array(0);
  private owned = new Int32Array(4096);
  private nOwned = 0;
  /** Per-vertex dash offset of the line being aligned and whether it was measured there. */
  private delta = new Float64Array(256);
  private zr = new Float64Array(256);
  private known = new Uint8Array(256);
  private readonly cutT = new Float64Array(2);
  /** Hidden intervals of one run of a line in screen length (cleanCover): [a, b] pairs, and the run's lengths. */
  private spans = new Float64Array(64);
  private runLen = new Float64Array(256);
  private readonly clipT = new Float64Array(2);
  private readonly dash = new Float64Array(5);
  /** Arc length from the node at each vertex parameter of a dashed line, by line id (dashAlongPath). */
  private readonly arcCache = new Map<string, { conic: ConicElements | null; u0: number; n: number; u: Float64Array; arc: Float64Array; u2: Float64Array; arc2: Float64Array }>();
  /** The path as the home of the last view sees it. */
  private seen: SeenPath | null = null;
  /** View-space points of a line that is no conic. */
  private wx = new Float64Array(256);
  private wy = new Float64Array(256);
  private wz = new Float64Array(256);
  /** Lines of the last build that re-used breakpoints / were sampled afresh (lab statistics and tests). */
  reuse = { resampled: 0, fresh: 0 };

  constructor(
    private readonly defs: DefLibrary,
    private readonly labels: LabelSource,
  ) {}

  build(snapshot: SimSnapshot, camera: CameraState, viewport: Viewport, options: SceneOptions): MapScene {
    const proj = new Projector(camera, viewport);
    const verts = this.verts;
    verts.n = 0;
    this.curvesUsed = 0;
    this.builds++;
    this.reuse.resampled = 0;
    this.reuse.fresh = 0;
    if (this.builds % REUSE_SWEEP_BUILDS === 0) {
      for (const [id, entry] of this.breakpoints) if (entry.used < this.builds - 1) this.breakpoints.delete(id);
    }
    const scene: MapScene = {
      snapshot,
      camera,
      proj,
      options,
      verts,
      lines: [],
      markers: [],
      nodes: [],
      bodies: [],
      vessels: [],
      targets: [],
      occluders: [],
      homeId: homeOf(snapshot, this.defs, camera),
      firstNodeUt: Infinity,
      ghosts: [],
    };
    const bodies = this.bodyInfo(snapshot);
    const path = this.pathSeen(snapshot, scene.homeId);
    const homePos = bodies.get(scene.homeId)?.pos ?? ORIGIN;
    let firstNodeUt = Infinity;
    for (const n of snapshot.nodes) if (n.ut < firstNodeUt) firstNodeUt = n.ut;
    for (const p of snapshot.patches.planned) if (p.burn && p.burn.tStart < firstNodeUt) firstNodeUt = p.burn.tStart;
    scene.firstNodeUt = firstNodeUt;
    const focusBodyId = mapFocusBodyId(snapshot, camera);
    const craftBodyId = snapshot.vessels.find((v) => v.id === snapshot.activeVesselId)?.bodyId ?? null;
    const targetRef = snapshot.readouts.target?.ref;
    /** A crossing of two planes that are one, and a "closest" to a body that is no nearer than from anywhere else, tell nothing. */
    const idle = (m: Marker, p: Patch, places: Places): boolean => {
      if (m.kind === 'ascendingNode' || m.kind === 'descendingNode') return m.value !== undefined && Math.abs(m.value) < LEAST_INCLINATION;
      if (m.kind !== 'closestApproach' || targetRef?.kind !== 'body' || m.value === undefined) return false;
      return m.value > FAR_SHARE * v3.dist(places.of(targetRef.id, m.ut), places.of(p.bodyId, m.ut));
    };
    /** A leg that a planned burn leaves unflown. */
    const unflown = (p: Patch): boolean => p.afterNodeId === undefined && p !== snapshot.patches.current[0] && p.tStart > firstNodeUt;
    /** Such legs, and those behind a flyby, are faint and say nothing, but where the pilot looks. */
    const quiet = (p: Patch, leg: Leg): boolean => unflown(p) || (leg.behind && !(p.bodyId === focusBodyId && p.bodyId !== craftBodyId) && !(targetRef?.kind === 'body' && targetRef.id === p.bodyId));
    const coasting = snapshot.appliedControls.throttle === 0;
    this.addGhosts(scene, path, homePos, bodies, quiet);

    // Occluders: every body at its current position (its visible limb includes the atmosphere glow), plus
    // ghosts (outlines of the solid sphere). The line shader takes the first ones of the
    // list (gpu/shaders.ts MAX_OCCLUDERS), so the list is in the order of what can hide a line of this view:
    // the view's system, the ghosts, the rest by apparent size (occlusion.ts orderOccluders).
    const system = viewSystem(snapshot, this.defs);
    const candidates: OccluderCandidate[] = [];
    for (const b of bodies.values()) {
      if (!(b.radius > 0)) continue;
      const c = proj.toView(b.pos);
      candidates.push({ occluder: { x: c.x, y: c.y, z: c.z, radius: b.radius, vis: b.vis }, tier: system.has(b.id) ? 0 : 2, id: b.id });
    }
    for (const g of scene.ghosts) {
      const b = bodies.get(g.bodyId);
      if (!b || !(b.radius > 0)) continue;
      const c = proj.toView(g.pos);
      candidates.push({ occluder: { x: c.x, y: c.y, z: c.z, radius: b.radius, vis: b.radius }, tier: 1, id: g.id });
    }
    scene.occluders = orderOccluders(candidates);

    // ------------------------------------------------------------------------- reference geometry
    // The orbit of an attractor about its parent, where the view shows that system (bodyOrbits.ts: a moon's
    // inside its planet's system, a planet's from outside a planet's sphere of influence or about the star).
    const orbitView = orbitLineView(snapshot, this.defs, camera);
    // The bodies this view names (bodyOrbits.ts `labelledBodies`) and the body in focus, whose sites and zones are drawn.
    const labelled = labelledBodies(snapshot, this.defs, camera, orbitView);
    for (const b of bodies.values()) {
      if (!b.orbit || !b.parent || !b.attractor) continue;
      if (!bodyOrbitLineDrawn(this.defs, b.id, orbitView)) continue;
      const parent = bodies.get(b.parent);
      if (!parent) continue;
      this.addConicLine(scene, `orbit:${b.id}`, 'bodyOrbit', b.orbit, parent.pos, 0, TWO_PI, COLORS.bodyOrbit, FAINT_LINE_WIDTH_PX, false);
    }
    for (const b of bodies.values()) {
      // (The sphere of a body that lies in the picture by its direction alone is not drawn: a ring about a dot. Nor is
      // that of a body the path meets elsewhere, which goes on while the craft is inside: the craft enters and leaves
      // it at other places than where the ghost stands.)
      if (!(b.soi && b.soi > 0) || !labelled.has(b.id) || scene.ghosts.some((g) => g.bodyId === b.id)) continue;
      this.addSoiLine(scene, b);
    }
    for (const b of bodies.values()) if (b.attractor && b.radius > 0) this.addLimbLine(scene, b);
    for (const g of scene.ghosts) {
      const b = bodies.get(g.bodyId);
      if (!b || !(b.radius > 0)) continue;
      this.addSphereOutline(scene, `ghost:${g.id}`, 'ghostBody', proj.toView(g.pos), b.radius, COLORS.ghost, FAINT_LINE_WIDTH_PX);
    }
    // The orbits of the pilot's own ships and of their company's. A stranger's ship is a mark; its orbit shows when it is asked for.
    const own = activeVesselOf(snapshot);
    const aimedId = targetVesselOf(snapshot.readouts);
    const mineIds = new Set<string | null>(options.company);
    if (own?.helm.accountId) mineIds.add(own.helm.accountId);
    for (const c of own?.crafts ?? []) if (c.ownerId !== null) mineIds.add(c.ownerId);
    const ours = (v: VesselSnapshot): boolean => mineIds.has(v.helm.accountId) || v.crafts.some((c) => mineIds.has(c.ownerId));
    for (const v of snapshot.vessels) {
      // (A presentation-only vessel, the menu's turntable, is not in the universe: the map shows neither it nor an orbit of it.)
      if (v.presentation === true) continue;
      // (The craft the viewer sits in is drawn from the snapshot's patches. A vessel that is only followed has none
      // there: its own orbit is drawn here, a piece of debris included, which is otherwise drawn only when asked for.)
      if (v.id === snapshot.activeVesselId) continue;
      const asked = v.id === options.highlightVesselId || v.id === snapshot.followedVesselId || v.id === aimedId;
      if (!asked && !(v.controllable ? ours(v) : options.debrisOrbits)) continue;
      this.addVesselOrbit(scene, v, bodies, snapshot.ut);
    }
    for (const t of snapshot.surfaceTargets) {
      // A recovery zone belongs to its body: drawn when that body is in focus.
      if (t.kind !== 'recovery' || !(t.radius > 0) || t.bodyId !== focusBodyId) continue;
      const b = bodies.get(t.bodyId);
      if (b) this.addZoneLine(scene, t, b);
    }

    // ------------------------------------------------------------------------------ trajectories
    const cur0 = snapshot.patches.current[0];
    const span = cur0 ? Math.min(Math.max(cur0.tEnd - cur0.tStart, 600), 30 * 86400) : 86400;
    const tau = 1.5 * span;
    const drawPatches = (list: PatchList, patches: Patch[]): void => {
      let chainIndex = 0;
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i]!;
        if (list === 'planned' && p.afterNodeId === undefined) continue; // upstream of a node: already drawn as current
        const palette = list === 'current' ? COLORS.current : COLORS.planned;
        const color = palette[chainIndex % palette.length]!;
        chainIndex++;
        const leg = path.legs[list][i]!;
        const first = scene.lines.length;
        // (A leg without length is a place only: that of a node, or the end of the path in the air or on the ground.)
        if (p.tEnd === p.tStart) chainIndex--;
        else if (leg.way) this.addWayLine(scene, list, i, p, leg.way, homePos, color, list === 'planned', snapshot.ut, tau, list === 'current' ? firstNodeUt : Infinity);
        else this.addPatchLine(scene, list, i, p, v3.add(homePos, leg.at), color, list === 'planned', snapshot.ut, tau, list === 'current' ? firstNodeUt : Infinity);
        if (quiet(p, leg)) for (const l of scene.lines.slice(first)) this.fadeLine(l);
        if (list === 'planned' && p.burn) this.addBurnLine(scene, i, p.burn, path.places, homePos);
      }
    };
    drawPatches('current', snapshot.patches.current);
    drawPatches('planned', snapshot.patches.planned);
    this.addKept(scene, path, homePos);
    this.suppressCoincident(scene, firstNodeUt);

    // ---------------------------------------------------------------------------------- markers
    // Label text reads the time, the target's name (closest approach) and the landing-target prediction (miss).
    const target = targetNameOf(snapshot);
    const landing = snapshot.readouts.landingTarget;
    const landingId = landing?.targetId ?? null;
    const miss = landing?.predicted ? landing.predicted.missDistance : -1;
    const labelOf = (item: MarkerItem): void => {
      let per = this.labelCache.get(item.marker);
      if (!per) this.labelCache.set(item.marker, (per = new Map()));
      let hit = per.get(item.kind);
      if (!hit || hit.ut !== snapshot.ut || hit.target !== target || hit.landingId !== landingId || hit.miss !== miss) {
        hit = { ut: snapshot.ut, target, landingId, miss, text: this.labels.markerLabel(item, { snapshot, defs: this.defs }) };
        per.set(item.kind, hit);
      }
      item.label = hit.text.label;
      item.details = hit.text.details;
    };
    for (let li = 0; li < 2; li++) {
      const list: PatchList = li === 0 ? 'current' : 'planned';
      const patches = li === 0 ? snapshot.patches.current : snapshot.patches.planned;
      for (let index = 0; index < patches.length; index++) {
        const p = patches[index]!;
        if (list === 'planned' && p.afterNodeId === undefined) continue;
        const leg = path.legs[list][index]!;
        // On a coast the way behind a flyby is what will be: its marks are there, and tell their numbers to whoever points at them.
        const hushed = quiet(p, leg);
        if (hushed && (list === 'planned' || !coasting || unflown(p))) continue;
        const markers = p.markers;
        // Apsides take the colour of their own patch line: the current orbit's and a planned orbit's Ap differ
        // at a glance.
        let lineColor: Rgba | null = null;
        for (const l of scene.lines) if (l.patchKey && l.patchKey.list === list && l.patchKey.index === index) lineColor = l.color;
        for (let mi = 0; mi < markers.length; mi++) {
          const m = markers[mi]!;
          if ((m.kind === 'maneuverNode' && m.by === undefined) || idle(m, p, path.places)) continue;
          // n-th marker of this kind on the patch (ids stay stable when other kinds come and go)
          let n = 1;
          for (let j = 0; j < mi; j++) if (markers[j]!.kind === m.kind) n++;
          const id = `${list}/${index}/${m.kind}${n > 1 ? `#${n}` : ''}`;
          const style = MARKER_STYLE[m.kind];
          const patchKey: PatchKey = { list, index };
          const apsis = m.kind === 'apoapsis' || m.kind === 'periapsis';
          const item = this.markerItem(scene, id, v3.add(homePos, placeOfMark(m, p, leg, path.places)), m.kind, m, patchKey, style.shape, apsis && lineColor ? lineColor : style.color, style.priority);
          // (Round a body that moves in this view it comes to another place.)
          if (!leg.way) item.ut = nextTime(m, p, snapshot.ut, list === 'current' ? firstNodeUt : Infinity);
          item.hushed = hushed;
          item.about = leg.about;
          labelOf(item);
          scene.markers.push(item);
          // Impact and entry points also sit on the ground, on the body as it is now (body-fixed lat/lon), where the leg is
          // drawn about that body.
          if (!hushed && p.bodyId === scene.homeId && (m.kind === 'impact' || m.kind === 'atmosphereEntry') && m.latitude !== undefined && m.longitude !== undefined) {
            const b = bodies.get(m.bodyId);
            if (b) {
              const dirFixed = latLonToDir(m.latitude, m.longitude);
              const rootS = v3.addScaled(b.pos, quat.rotate(b.q, dirFixed), b.radius);
              const kind = m.kind === 'impact' ? ('impactSurface' as const) : ('entrySurface' as const);
              const sItem = this.markerItem(scene, `${id}/surface`, rootS, kind, m, patchKey, 'surfacePoint', style.color, 2);
              sItem.parent = item;
              sItem.about = leg.about;
              labelOf(sItem);
              scene.markers.push(sItem);
            }
          }
        }
      }
    }

    // ------------------------------------------------------------------------------------ nodes
    for (const node of snapshot.nodes) {
      const loc = this.locate(snapshot, node);
      if (!loc) continue;
      const leg = path.legs[loc.key.list][loc.key.index];
      if (!leg) continue;
      const root = v3.add(v3.add(homePos, centreOf(leg, loc.patch, path.places, Math.max(node.ut, loc.patch.tStart))), loc.rBody);
      const view = proj.toView(root);
      const item: NodeItem = {
        id: node.id,
        x: 0,
        y: 0,
        front: false,
        hidden: 1,
        view,
        loc,
        root,
        axes: {
          prograde: this.axisScreen(scene, view, loc.prograde),
          normal: this.axisScreen(scene, view, loc.normal),
          radial: this.axisScreen(scene, view, loc.radial),
        },
      };
      this.place(scene, item);
      scene.nodes.push(item);
    }

    // ------------------------------------------------------------------------- bodies, vessels
    const pxScale = viewport.pxScale;
    for (const b of bodies.values()) {
      if (!(b.radius > 0)) continue;
      const named = labelled.has(b.id);
      if (!named && !unlabelledBodyDrawn(this.defs, b.id, snapshot.starId, labelled)) continue;
      const item = this.bodyItem(scene, b.id, b, b.pos, false, pxScale, b.name);
      item.labelled = named;
      scene.bodies.push(item);
    }
    for (const g of scene.ghosts) {
      const b = bodies.get(g.bodyId);
      if (!b) continue;
      const item = this.bodyItem(scene, g.id, b, g.pos, true, pxScale, b.name);
      item.visit = g;
      scene.bodies.push(item);
    }
    const mine = activeVesselOf(snapshot);
    const targetId = targetVesselOf(snapshot.readouts);
    const company = mine !== null && snapshot.vessels.some((v) => v.id !== mine.id && v.controllable && isShip(v));
    for (const v of snapshot.vessels) {
      if (v.presentation === true) continue;
      const view = proj.toView(v.rRoot);
      // Debris are dots: only vessels drawn as arrowheads need their heading on screen.
      const speed = v.controllable ? v3.len(v.v) : 0;
      const heading = speed > 0 ? this.axisScreen(scene, view, v3.scale(v.v, 1 / speed)) : NO_HEADING;
      const item: VesselItem = { id: v.id, x: 0, y: 0, front: false, hidden: 1, view, vesselId: v.id, bodyId: v.bodyId, name: company && v === mine ? `You · ${v.name}` : shipTitle(v, mine?.helm.accountId ?? null), active: v.id === snapshot.followedVesselId, target: v.id === targetId, debris: !v.controllable, dirX: heading.extent > 0 ? heading.dx : 0, dirY: heading.extent > 0 ? heading.dy : 0 };
      this.place(scene, item);
      scene.vessels.push(item);
    }

    // --------------------------------------------------------------------------- surface targets
    for (const t of snapshot.surfaceTargets) {
      const b = bodies.get(t.bodyId);
      if (!b) continue;
      // Launch sites and recovery zones belong to their body and are drawn when it is in focus; the landing target
      // is the pilot's own, drawn wherever the map looks.
      if (t.kind !== 'landing' && t.bodyId !== focusBodyId) continue;
      const rootT = v3.addScaled(b.pos, quat.rotate(b.q, latLonToDir(t.latitude, t.longitude)), b.radius);
      const shape: MarkerShape = t.kind === 'landing' ? 'pin' : t.kind === 'site' ? 'pad' : 'zone';
      const color = t.kind === 'landing' ? COLORS.landing : t.kind === 'site' ? COLORS.site : COLORS.recovery;
      const item: TargetItem = { id: t.id, x: 0, y: 0, front: false, hidden: 1, view: proj.toView(rootT), target: t, shape, color };
      this.place(scene, item);
      scene.targets.push(item);
    }
    return scene;
  }

  // -------------------------------------------------------------------------------------- helpers

  /** The legs of both lists as the body `homeId` sees them, kept while the prediction is the same. */
  private pathSeen(s: SimSnapshot, homeId: string): SeenPath {
    const { current, planned, kept } = s.patches;
    let c = this.seen;
    if (!c || c.current !== current || c.planned !== planned || c.places.homeId !== homeId) {
      const places = new Places(s, this.defs, homeId);
      const legs = { current: legsOf(current, places), planned: legsOf(planned, places), kept: legsOf(kept ?? [], places) };
      this.seen = c = { current, planned, places, legs };
    }
    const place = (id: string): Vec3 => s.bodies.find((b) => b.id === id)?.rRoot ?? ORIGIN;
    for (const [i, leg] of c.legs.current.entries()) if (!leg.way && current[i]!.tStart <= s.ut) leg.at = v3.sub(place(current[i]!.bodyId), place(homeId));
    return c;
  }

  /** Where the craft is at `ut` on the conic of a drawn leg, past the leg's end too; null without such a leg. */
  placeOn(scene: MapScene, key: PatchKey, ut: number): Vec3 | null {
    const p = scene.snapshot.patches[key.list][key.index];
    const c = this.seen;
    const leg = c?.legs[key.list][key.index];
    const home = scene.snapshot.bodies.find((b) => b.id === scene.homeId)?.rRoot;
    const r = p && positionAt(p, ut);
    if (!c || !leg || !home || !r) return null;
    return v3.add(home, v3.add(centreOf(leg, p, c.places, ut), r));
  }

  /** The numbers of a leg that hang on a flight through another sphere before it: nobody can promise them to the last digit. */
  isAbout(key: PatchKey): boolean {
    return this.seen?.legs[key.list][key.index]?.about ?? false;
  }

  /** The bodies the path is still to visit, where they will be then; one that is where the body is now, or where another ghost of it is, says nothing new. */
  private addGhosts(scene: MapScene, path: SeenPath, homePos: Vec3, bodies: Map<string, BodyInfo>, quiet: (p: Patch, leg: Leg) => boolean): void {
    const { proj, snapshot } = scene;
    const drawn = new Map<string, Vec3[]>();
    for (const list of ['planned', 'current'] as const) {
      path.legs[list].forEach((leg, i) => {
        const p = snapshot.patches[list][i]!;
        const round = isFullRevolution(p) && p.endReason !== 'soiExit' && p.endReason !== 'soiEnter';
        const b = bodies.get(p.bodyId);
        if (!b || !leg.visit || leg.visit.ut <= snapshot.ut || (round && p.tStart <= snapshot.ut) || quiet(p, leg) || (list === 'planned' && p.afterNodeId === undefined)) return;
        const pos = v3.add(homePos, leg.visit.at);
        let at = drawn.get(b.id);
        if (!at) drawn.set(b.id, (at = [b.pos]));
        const near = GHOST_APART_PX * proj.pxScale;
        const here = proj.projectRoot(pos);
        const heightOf = (kind: 'periapsis' | 'apoapsis'): number | null => {
          const m = p.markers.find((x) => x.kind === kind && x.bodyId === p.bodyId);
          return m?.altitudeAsl ?? m?.altitude ?? null;
        };
        const ends = p.endReason === 'impact' || p.endReason === 'atmosphere' ? p.endReason : round ? 'orbit' : null;
        if (at.some((o) => v3.dist(o, pos) < b.radius || (({ x, y }) => Math.hypot(x - here.x, y - here.y) < near)(proj.projectRoot(o)))) return;
        at.push(pos);
        scene.ghosts.push({ id: `${b.id}@${list}/${i}`, bodyId: b.id, pos, ut: leg.visit.ut, height: heightOf('periapsis'), top: ends === 'orbit' ? heightOf('apoapsis') : null, about: leg.about || (round && p.afterNodeId !== undefined), ends });
      });
    }
  }

  private bodyInfo(s: SimSnapshot): Map<string, BodyInfo> {
    const out = new Map<string, BodyInfo>();
    for (const b of s.bodies) {
      const def = this.defs.bodies[b.id];
      const radius = def?.radius ?? 0;
      let style = this.bodyStyles.get(b.id);
      if (!style || style.radius !== radius) {
        style = { radius, vis: radius + visibleAtmosphereHeight(radius, def?.render.atmosphere, VISIBLE_LIMB_OPTICAL_DEPTH), tint: bodyTint(def?.render.meanColor) };
        this.bodyStyles.set(b.id, style);
      }
      out.set(b.id, {
        id: b.id,
        name: def?.name ?? b.id,
        radius,
        vis: style.vis,
        pos: b.rRoot,
        q: b.qFixedToRoot,
        soi: b.soiRadius,
        orbit: b.orbit,
        parent: def?.parent ?? null,
        attractor: def?.gravityRole === 'attractor',
        star: def?.emission != null,
        sunDir: b.sunDir,
        tint: style.tint,
      });
    }
    return out;
  }

  /** Node location from the snapshot, recomputed only when the node or the predicted patches change. */
  private locate(s: SimSnapshot, node: ManeuverNode): NodeLocation | null {
    const c = this.nodeLocations.get(node.id);
    if (c && c.node === node && c.current === s.patches.current && c.planned === s.patches.planned) return c.loc;
    const loc = locateNode(s, node);
    this.nodeLocations.set(node.id, { node, current: s.patches.current, planned: s.patches.planned, loc });
    if (this.nodeLocations.size > 4 * s.nodes.length + 16) {
      for (const id of this.nodeLocations.keys()) if (!s.nodes.some((n) => n.id === id)) this.nodeLocations.delete(id);
    }
    return loc;
  }

  /** Project an item's view-space position and evaluate its occlusion. */
  private place(scene: MapScene, item: PointItem): void {
    const proj = scene.proj;
    const v = item.view;
    const depth = -v.z;
    if (depth > proj.near) {
      const k = proj.focal / depth;
      item.x = proj.cx + v.x * k;
      item.y = proj.cy - v.y * k;
      item.front = true;
      item.hidden = occlusionWeight(v, scene.occluders, proj.focal, OCCLUSION_FADE_PX * proj.pxScale);
    } else {
      item.x = NaN;
      item.y = NaN;
      item.front = false;
      item.hidden = 1;
    }
  }

  private markerItem(scene: MapScene, id: string, root: Vec3, kind: MarkerItem['kind'], marker: Marker, patchKey: PatchKey, shape: MarkerShape, color: Rgba, priority: number): MarkerItem {
    const item: MarkerItem = { id, ut: marker.ut, x: 0, y: 0, front: false, hidden: 1, view: scene.proj.toView(root), kind, marker, patchKey, shape, color, label: NO_TEXT, details: NO_TEXT, priority };
    this.place(scene, item);
    return item;
  }

  private axisScreen(scene: MapScene, p: Vec3, axisRoot: Vec3): AxisScreen {
    const a = scene.proj.rotate(axisRoot, this.tmpV);
    const dist = Math.hypot(p.x, p.y, p.z);
    // Component of the axis perpendicular to the view ray, and its screen direction (derivative of the projection).
    const along = (a.x * p.x + a.y * p.y + a.z * p.z) / dist;
    const extent = Math.sqrt(Math.max(0, 1 - along * along));
    const depth = -p.z;
    // d(screen)/d(t) for p + t a: x' = (a.x depth + p.x a.z) / depth^2 ... (y flipped)
    const dxs = (a.x * depth + p.x * a.z) / (depth * depth);
    const dys = -(a.y * depth + p.y * a.z) / (depth * depth);
    const l = Math.hypot(dxs, dys);
    return l > 0 ? { dx: dxs / l, dy: dys / l, extent } : { dx: 1, dy: 0, extent: 0 };
  }

  private bodyItem(scene: MapScene, id: string, b: BodyInfo, pos: Vec3, ghost: boolean, pxScale: number, label: string): BodyItem {
    const proj = scene.proj;
    const radius = b.radius;
    const view = proj.toView(pos);
    const L = Math.hypot(view.x, view.y, view.z);
    const ang = L > radius ? Math.asin(radius / L) : Math.PI / 2;
    const radiusPx = Math.tan(Math.min(ang, 1.5)) * proj.focal;
    const sun = b.star ? null : proj.rotate(b.sunDir);
    const item: BodyItem = {
      id,
      x: NaN,
      y: NaN,
      front: false,
      hidden: 1,
      view,
      bodyId: b.id,
      name: b.name,
      radiusPx,
      small: 2 * radiusPx < SMALL_OBJECT_PX * pxScale,
      ghost,
      label,
      sunX: sun ? sun.x : 0,
      sunY: sun ? sun.y : 0,
      sunZ: sun ? sun.z : 0,
      tint: b.tint,
      star: b.star,
      soiPx: b.soi && b.soi > 0 && L > b.soi ? Math.tan(Math.min(Math.asin(b.soi / L), 1.5)) * proj.focal : Infinity,
      labelled: true,
    };
    const depth = -view.z;
    if (depth > proj.near) {
      const k = proj.focal / depth;
      item.x = proj.cx + view.x * k;
      item.y = proj.cy - view.y * k;
      item.front = true;
      // A body is hidden by another body in front of it (never by itself).
      let w = 0;
      for (const o of scene.occluders) {
        if (Math.abs(o.x - view.x) + Math.abs(o.y - view.y) + Math.abs(o.z - view.z) <= 1e-3 * radius) continue;
        w = Math.max(w, occlusionWeight(view, ONE_OCCLUDER(o), proj.focal, OCCLUSION_FADE_PX * pxScale));
      }
      item.hidden = w;
    }
    return item;
  }

  private nextCurve(): ViewConic {
    let c = this.curves[this.curvesUsed];
    if (!c) this.curves.push((c = new ViewConic()));
    this.curvesUsed++;
    return c;
  }

  /** Sample a conic arc between true anomalies (unwrapped) around a ROOT focus and append a line. */
  private addConicLine(
    scene: MapScene,
    id: string,
    kind: LineKind,
    conic: ConicElements,
    focusRoot: Vec3,
    nu0: number,
    nu1: number,
    color: Rgba,
    widthPx: number,
    dashed: boolean,
  ): PatchCurveLine | null {
    const curve = this.nextCurve().setFromElements(conic, focusRoot, scene.proj);
    return this.addCurve(scene, id, kind, curve, curve.nuToU(nu0), curve.nuToU(nu1), color, widthPx, dashed);
  }

  private addCurve(scene: MapScene, id: string, kind: LineKind, curve: ViewConic, u0: number, u1: number, color: Rgba, widthPx: number, dashed: boolean): PatchCurveLine | null {
    const proj = scene.proj;
    const tolerance = kind === 'debrisOrbit' ? DEBRIS_CHORD_TOLERANCE_PX : kind === 'vesselOrbit' ? FAINT_CHORD_TOLERANCE_PX : CHORD_TOLERANCE_PX;
    const s = this.sampleLine(id, curve, u0, u1, proj, tolerance);
    if (s.count < 2) return null;
    const out = this.span;
    // (bulk debris rings at 20 % alpha are left open: a cap there does not show)
    const closed = kind !== 'debrisOrbit' && curve.kind === 'E' && Math.abs(u1 - u0 - TWO_PI) <= REUSE_PARAM_EPS;
    this.verts.appendLine(proj, s.count, s.vx, s.vy, s.vz, s.u, out, closed);
    const rec: PatchCurveLine = { kind, id, start: out.start, count: out.count, seam: out.seam, color, width: widthPx * proj.pxScale, dashed, curve, visibleVertices: out.visible, span: out.span, capped: s.capped, evaluations: s.evaluations, occlusionSlack: 0, casing: true };
    scene.lines.push(rec);
    return rec;
  }

  /**
   * Sample line `id` over [u0, u1]: from the breakpoints kept for it when they still apply and every piece
   * verifies (BreakpointCache), else afresh. The result is within the line's tolerance either way.
   */
  private sampleLine(id: string, curve: ViewConic, u0: number, u1: number, proj: Projector, tolerance: number): SampledCurve {
    const sampler = this.sampler;
    const faint = tolerance > CHORD_TOLERANCE_PX;
    let entry = this.breakpoints.get(id);
    if (entry && !entry.stale && entry.tolerance === tolerance && entry.kind === curve.kind && sameShape(entry.e, curve)) {
      const n = this.fitBreakpoints(entry, curve, u0, u1);
      const r = n >= 2 ? sampler.resample(curve, this.bu, this.bc, this.bs, n, proj, tolerance) : null;
      if (r) {
        entry.used = this.builds;
        // Refined for a closer view than this one: good for this frame, sampled afresh in the next.
        if (n > entry.initial + 1 && r.maxError < REUSE_OVER_REFINED * entry.maxError) entry.stale = true;
        this.reuse.resampled++;
        return r;
      }
    }
    const s = faint ? sampler.sample(curve, u0, u1, proj, tolerance * REUSE_HEADROOM, MAX_POINTS_PER_CURVE, FAINT_MAX_TURN) : sampler.sample(curve, u0, u1, proj, tolerance * REUSE_HEADROOM);
    if (s.count >= 2) this.reuse.fresh++;
    if (s.count < 2 || s.capped) {
      if (entry) this.breakpoints.delete(id);
      return s;
    }
    const n = s.count;
    if (!entry || entry.u.length < n) {
      const size = Math.max(32, 2 * n);
      entry = { kind: curve.kind, e: curve.e, tolerance, closed: false, n: 0, u: new Float64Array(size), c: new Float64Array(size), s: new Float64Array(size), initial: 0, maxError: 0, stale: false, used: 0 };
      this.breakpoints.set(id, entry);
    }
    entry.kind = curve.kind;
    entry.e = curve.e;
    entry.tolerance = tolerance;
    entry.closed = curve.kind === 'E' && Math.abs(u1 - u0 - TWO_PI) <= REUSE_PARAM_EPS;
    entry.n = n;
    entry.u.set(s.u.subarray(0, n));
    entry.c.set(s.c.subarray(0, n));
    entry.s.set(s.s.subarray(0, n));
    entry.initial = s.initial;
    entry.maxError = s.maxError;
    entry.stale = false;
    entry.used = this.builds;
    return s;
  }

  /**
   * Breakpoints of `entry` for the range [u0, u1], into bu / bc / bs: the two ends plus every kept
   * breakpoint strictly between them. A whole revolution of an ellipse may start anywhere (the kept points
   * are taken modulo one turn); any other range must lie inside the kept one. Returns the count, 0 when the
   * kept breakpoints do not cover the range.
   */
  private fitBreakpoints(entry: BreakpointCache, curve: ViewConic, u0: number, u1: number): number {
    const n = entry.n;
    const cu = entry.u;
    const cc = entry.c;
    const cs = entry.s;
    if (this.bu.length < n + 2) {
      const size = 2 * (n + 2);
      this.bu = new Float64Array(size);
      this.bc = new Float64Array(size);
      this.bs = new Float64Array(size);
    }
    const bu = this.bu;
    const bc = this.bc;
    const bs = this.bs;
    const hyperbola = curve.kind === 'H';
    bu[0] = u0;
    bc[0] = hyperbola ? Math.cosh(u0) : Math.cos(u0);
    bs[0] = hyperbola ? Math.sinh(u0) : Math.sin(u0);
    let m = 1;
    if (entry.closed) {
      if (Math.abs(u1 - u0 - TWO_PI) > REUSE_PARAM_EPS) return 0;
      // Offsets of the kept points from the first one: ascending in [0, 2 pi) for j = 0 .. n - 2.
      const first = cu[0]!;
      const turn = u0 - first;
      const d = turn - TWO_PI * Math.floor(turn / TWO_PI);
      const base = u0 - d;
      let j0 = 0;
      while (j0 < n - 1 && cu[j0]! - first <= d + REUSE_PARAM_EPS) j0++;
      for (let j = j0; j < n - 1; j++) {
        bu[m] = base + (cu[j]! - first);
        bc[m] = cc[j]!;
        bs[m] = cs[j]!;
        m++;
      }
      const next = base + TWO_PI;
      for (let j = 0; j < j0; j++) {
        const o = cu[j]! - first;
        if (o >= d - REUSE_PARAM_EPS) break;
        bu[m] = next + o;
        bc[m] = cc[j]!;
        bs[m] = cs[j]!;
        m++;
      }
      bu[m] = u1;
      bc[m] = bc[0]!;
      bs[m] = bs[0]!;
      return m + 1;
    }
    if (cu[0]! > u0 + REUSE_PARAM_EPS || cu[n - 1]! < u1 - REUSE_PARAM_EPS) return 0;
    for (let j = 0; j < n; j++) {
      const u = cu[j]!;
      if (u <= u0 + REUSE_PARAM_EPS) continue;
      if (u >= u1 - REUSE_PARAM_EPS) break;
      bu[m] = u;
      bc[m] = cc[j]!;
      bs[m] = cs[j]!;
      m++;
    }
    bu[m] = u1;
    bc[m] = hyperbola ? Math.cosh(u1) : Math.cos(u1);
    bs[m] = hyperbola ? Math.sinh(u1) : Math.sin(u1);
    return m + 1;
  }

  /** A leg that is no conic to the home of the view (onePath.ts): its points, by time. */
  private addWayLine(scene: MapScene, list: PatchList, index: number, p: Patch, way: Way, homePos: Vec3, color: Rgba, dashed: boolean, now: number, tau: number, dimAfterUt: number): void {
    const rec = this.addPoints(scene, `${list}/${index}`, list, way, homePos, color, LINE_WIDTH_PX, dashed);
    rec.patchKey = { list, index };
    rec.patch = p;
    if (dashed) this.dashAlongPath(scene, rec);
    const verts = this.verts;
    for (let j = rec.start; j < rec.start + rec.count; j++) {
      const t = verts.u[j]!;
      verts.t[j] = t;
      verts.fade[j] = 1 - Math.exp(-Math.max(0, t - now) / tau);
      verts.alpha[j] = t > dimAfterUt ? AFTER_NODE_DIM : 1;
    }
  }

  /** The stretch under power: a stroke of its own from the light of the engine to the end of its thrust. */
  private addBurnLine(scene: MapScene, index: number, burn: BurnArc, places: Places, homePos: Vec3): void {
    const n = burn.points.length;
    const way: Way = { n, t: new Float64Array(n), x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n) };
    burn.points.forEach((q, i) => {
      const r = v3.add(places.of(burn.bodyId, q.ut), q.r);
      way.t[i] = q.ut;
      way.x[i] = r.x;
      way.y[i] = r.y;
      way.z[i] = r.z;
    });
    this.addPoints(scene, `burn/${index}`, 'burn', way, homePos, COLORS.node, BURN_LINE_WIDTH_PX, false);
  }

  /** The plan a burn is flown for, as it stood when the burn began: under the path that the ship now heads for. */
  private addKept(scene: MapScene, path: SeenPath, homePos: Vec3): void {
    path.legs.kept.forEach((leg, i) => {
      const p = scene.snapshot.patches.kept![i]!;
      if (leg.behind || p.afterNodeId === undefined) return;
      const id = `kept/${i}`;
      if (leg.way) this.addPoints(scene, id, 'kept', leg.way, homePos, COLORS.kept, FAINT_LINE_WIDTH_PX, false);
      else if (p.conic.p > 0) this.addConicLine(scene, id, 'kept', p.conic, v3.add(homePos, leg.at), ...drawnSpan(p), COLORS.kept, FAINT_LINE_WIDTH_PX, false);
    });
  }

  /** Append a line through points relative to `homePos`; its parameter is the time. */
  private addPoints(scene: MapScene, id: string, kind: LineKind, way: Way, homePos: Vec3, color: Rgba, widthPx: number, dashed: boolean): LineRecord {
    const proj = scene.proj;
    if (this.wx.length < way.n) [this.wx, this.wy, this.wz] = [new Float64Array(2 * way.n), new Float64Array(2 * way.n), new Float64Array(2 * way.n)];
    const from: Vec3 = { x: 0, y: 0, z: 0 };
    const v: Vec3 = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < way.n; i++) {
      from.x = homePos.x + way.x[i]!;
      from.y = homePos.y + way.y[i]!;
      from.z = homePos.z + way.z[i]!;
      proj.toView(from, v);
      this.wx[i] = v.x;
      this.wy[i] = v.y;
      this.wz[i] = v.z;
    }
    const out = this.span;
    this.verts.appendLine(proj, way.n, this.wx, this.wy, this.wz, way.t, out);
    const rec: LineRecord = { kind, id, start: out.start, count: out.count, seam: out.seam, color, width: widthPx * proj.pxScale, dashed, curve: null, visibleVertices: out.visible, span: out.span, capped: false, evaluations: 0, occlusionSlack: 0, casing: true };
    scene.lines.push(rec);
    return rec;
  }

  /** What is drawn of a leg nobody can count on. */
  private fadeLine(l: LineRecord): void {
    l.width *= FAINT_LINE_WIDTH_PX / LINE_WIDTH_PX;
    for (let j = l.start; j < l.start + l.count; j++) this.verts.alpha[j] = Math.min(this.verts.alpha[j]!, UNSURE_DIM);
  }

  private addPatchLine(scene: MapScene, list: PatchList, index: number, p: Patch, origin: Vec3, color: Rgba, dashed: boolean, now: number, tau: number, dimAfterUt: number): void {
    const c = p.conic;
    if (!(c.p > 0)) {
      this.addRadialPatchLine(scene, list, index, p, origin, color, dashed);
      return;
    }
    const [nu0, nu1] = drawnSpan(p);
    if (!(nu1 > nu0)) return;
    const rec = this.addConicLine(scene, `${list}/${index}`, list, c, origin, nu0, nu1, color, LINE_WIDTH_PX, dashed);
    if (!rec) return;
    rec.patchKey = { list, index };
    rec.patch = p;
    if (dashed) this.dashAlongPath(scene, rec);
    // Time at every vertex (first lap for multi-revolution patches) and the fade with time ahead. With the
    // eccentric/hyperbolic anomaly as the parameter this is Kepler's equation itself: dt = dM / n.
    const verts = this.verts;
    const curve = rec.curve;
    const aAbs = Math.abs(c.a);
    const meanMotion = Number.isFinite(aAbs) ? Math.sqrt(c.mu / (aAbs * aAbs * aAbs)) : NaN;
    const m0 = curve.meanAnomaly(verts.u[rec.start]!);
    const kepler = Number.isFinite(m0) && Number.isFinite(meanMotion);
    const tspStart = kepler ? 0 : timeSincePeriapsis(c, wrapPi(p.nuStart));
    for (let i = 0; i < rec.count; i++) {
      const j = rec.start + i;
      const t = kepler ? p.tStart + (curve.meanAnomaly(verts.u[j]!) - m0) / meanMotion : p.tStart + (timeSincePeriapsis(c, curve.uToNu(verts.u[j]!)) - tspStart);
      verts.t[j] = t;
      const ahead = t > now ? t - now : 0;
      verts.fade[j] = 1 - Math.exp(-ahead / tau);
      verts.alpha[j] = t > dimAfterUt ? AFTER_NODE_DIM : 1;
    }
  }

  /**
   * A radial trajectory (h = 0) comes as a degenerate conic with p = 0 and P = minus the radial direction
   * (sim-orbits convention): it is drawn as the straight segment along -P between the lowest and highest
   * radius known on it (the vessel for the first current patch, and the patch's markers). Anomaly-based
   * editing does not apply, so the line is not interactive.
   */
  private addRadialPatchLine(scene: MapScene, list: PatchList, index: number, p: Patch, origin: Vec3, color: Rgba, dashed: boolean): void {
    const dir = v3.neg(p.conic.P);
    const radii: number[] = [];
    for (const m of p.markers) if (m.bodyId === p.bodyId) radii.push(v3.len(m.r));
    const active = scene.snapshot.vessels.find((v) => v.id === scene.snapshot.activeVesselId);
    if (list === 'current' && index === 0 && active && active.bodyId === p.bodyId) radii.push(v3.len(active.r));
    const finite = radii.filter((r) => Number.isFinite(r));
    if (finite.length < 2) return;
    const r0 = Math.min(...finite);
    const r1 = Math.max(...finite);
    if (!(r1 - r0 > 1)) return;
    const proj = scene.proj;
    const a = proj.toView(v3.addScaled(origin, dir, r0));
    const b = proj.toView(v3.addScaled(origin, dir, r1));
    const out = this.span;
    this.verts.appendLine(proj, 2, [a.x, b.x], [a.y, b.y], [a.z, b.z], [r0, r1], out);
    const rec: LineRecord = { kind: list, id: `${list}/${index}`, start: out.start, count: out.count, seam: out.seam, color, width: LINE_WIDTH_PX * proj.pxScale, dashed, curve: null, visibleVertices: out.visible, span: out.span, capped: false, evaluations: 0, occlusionSlack: 0, casing: true };
    scene.lines.push(rec);
    if (dashed) this.dashAlongPath(scene, rec);
  }

  /**
   * Lay the dash pattern of a planned patch out along the path itself. Every vertex carries its arc length from
   * the patch start (the node) in metres, integrated exactly from the conic (Simpson over the sampling
   * parameter, so it does not depend on where the sampler put the vertices), and every segment the octave of
   * its world dash period: floor(log2(DASH_PERIOD_PX x metres per pixel at the vertex's depth)). The GPU picks
   * the octave per period-long cell of the path (shaders.ts dashOctave), so every pixel is dash or gap, the dashes
   * never slide along the path when the camera turns, zooms or follows the vessel, and stay between half and all
   * of DASH_PERIOD_PX on screen on a near stretch and a far one alike.
   */
  private dashAlongPath(scene: MapScene, rec: LineRecord): void {
    const proj = scene.proj;
    const v = this.verts;
    const k = (DASH_PERIOD_PX * proj.pxScale) / proj.focal;
    const curve = rec.curve;
    let arc = 0;
    const end = rec.start + rec.count;
    // Arc lengths of the last build at the same parameters (kept breakpoints give the same vertices frame after
    // frame): taken over while the patch's conic and start are unchanged, integrated afresh otherwise.
    const conic = rec.patch?.conic ?? null;
    let cache = this.arcCache.get(rec.id);
    const valid = curve !== null && conic !== null && cache !== undefined && cache.conic === conic && cache.u0 === v.u[rec.start];
    if (!cache) {
      if (this.arcCache.size > 64) this.arcCache.clear();
      this.arcCache.set(rec.id, (cache = { conic, u0: 0, n: 0, u: new Float64Array(64), arc: new Float64Array(64), u2: new Float64Array(64), arc2: new Float64Array(64) }));
    }
    if (cache.u2.length < rec.count) {
      cache.u2 = new Float64Array(2 * rec.count);
      cache.arc2 = new Float64Array(2 * rec.count);
    }
    const nu = cache.u2;
    const narc = cache.arc2;
    let p = 0;
    // the speed |dr/du| at the previous vertex (NaN: not evaluated yet)
    let f0 = NaN;
    for (let j = rec.start; j < end; j++) {
      const u = v.u[j]!;
      if (j > rec.start) {
        let hit = false;
        if (valid) {
          while (p < cache.n && cache.u[p]! < u - 1e-12) p++;
          if (p < cache.n && Math.abs(cache.u[p]! - u) <= 1e-12) {
            arc = cache.arc[p]!;
            hit = true;
            f0 = NaN;
          }
        }
        if (!hit) {
          if (curve) {
            const u0 = v.u[j - 1]!;
            if (Number.isNaN(f0)) f0 = conicSpeed(curve, u0, this.dash);
            arc += arcLength(curve, u0, u, f0, this.dash);
            f0 = this.dash[4]!;
          } else arc += Math.hypot(v.vx[j]! - v.vx[j - 1]!, v.vy[j]! - v.vy[j - 1]!, v.vz[j]! - v.vz[j - 1]!);
        }
      }
      v.len[j] = arc;
      v.oct[j] = Math.floor(Math.log2(Math.max(1e-3, k * -v.vz[j]!)));
      nu[j - rec.start] = u;
      narc[j - rec.start] = arc;
    }
    // this build's table becomes the cache (the two buffers swap)
    cache.u2 = cache.u;
    cache.arc2 = cache.arc;
    cache.u = nu;
    cache.arc = narc;
    cache.n = rec.count;
    cache.conic = conic;
    cache.u0 = v.u[rec.start]!;
  }

  /**
   * Patches lying on one another are drawn once: a fine occupancy bitmap (COINCIDENT_PX / 2 cells over the
   * screen box of the trajectories) holds what has been drawn, in priority order: the current trajectory up to
   * the first node (the path the vessel is on), then the planned patches in time order, then the current
   * trajectory after the first node (the path it leaves). The stretch of a later line that runs within about
   * COINCIDENT_PX of drawn cells is not drawn (per sub-span: a segment that is covered only in part is cut where
   * it leaves the corridor, VertexArrays.cut0 / cut1), so coincident laps read as one stroke, a node with little
   * delta-v shows one orbit, and two legs converging into one point merge instead of interleaving their dashes.
   * A hidden stretch can still be clicked and a node still slides along it. A dashed patch running beside an
   * earlier dashed one takes its dash phase (alignDashes). Segments are clipped to the box before they are
   * walked (a chord far off screen costs nothing), and only the marked cells are cleared for the next build.
   */
  private suppressCoincident(scene: MapScene, firstNodeUt: number): void {
    const lines = scene.lines;
    const occ0 = this.occ;
    // clear what the previous build marked
    for (let q = 0; q < this.nMarked; q++) occ0[this.marked[q]!] = 0;
    this.nMarked = 0;
    const own0 = this.own;
    for (let q = 0; q < this.nOwned; q++) own0[this.owned[q]!] = 0;
    this.nOwned = 0;
    let planned = 0;
    for (const l of lines) if (l.kind === 'planned') planned++;
    if (planned === 0) return;
    const v = this.verts;
    const W = scene.proj.width;
    const H = scene.proj.height;
    // cells of the corridor half-width: the drawn segment nearest to a point within it marks a cell of the
    // point's 3 x 3 neighbourhood
    const thr = COINCIDENT_PX * scene.proj.pxScale;
    const thr2 = thr * thr;
    const cs = thr;
    const inv = 1 / cs;
    // screen box of the trajectories' drawn vertices, clipped to the screen
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const l of lines) {
      if (l.kind !== 'current' && l.kind !== 'planned') continue;
      for (let i = l.start; i < l.start + l.count; i++) {
        if (v.front[i] !== 1) continue;
        const x = v.sx[i]!;
        const y = v.sy[i]!;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    x0 = Math.max(0, x0) - 2 * cs;
    y0 = Math.max(0, y0) - 2 * cs;
    x1 = Math.min(W, x1) + 2 * cs;
    y1 = Math.min(H, y1) + 2 * cs;
    if (!(x1 > x0 && y1 > y0)) return;
    const cols = Math.ceil((x1 - x0) * inv);
    const rows = Math.ceil((y1 - y0) * inv);
    const n = cols * rows;
    if (n > 4e6) return;
    if (this.occ.length < n) this.occ = new Int32Array(Math.ceil(n * 1.25));
    const occ = this.occ;
    const clip = this.clipT;
    // the part of segment i inside the box [x0, x1] x [y0, y1] (Liang-Barsky), as parameters clip[0..1]
    const clipSeg = (ax: number, ay: number, dx: number, dy: number): boolean => clipToBox(ax, ay, dx, dy, x0, y0, x1, y1, clip);
    // the cells along drawn segment i hold i + 1 (a step per cell: a cell crossed only at a corner may be skipped,
    // its neighbours along the segment hold the same segment, which only blurs the corridor's edge there)
    // `partner`: the segment also goes into the dash alignment grid (its cells are larger: a step per corridor
    // cell skips none of them)
    const mark = (i: number, partner: boolean): void => {
      const ax = v.sx[i]!;
      const ay = v.sy[i]!;
      const dx = v.sx[i + 1]! - ax;
      const dy = v.sy[i + 1]! - ay;
      if (!clipSeg(ax, ay, dx, dy)) return;
      const t0 = clip[0]!;
      const t1 = clip[1]!;
      const steps = Math.max(1, Math.ceil((Math.sqrt(dx * dx + dy * dy) * (t1 - t0)) / cs));
      let gx = (ax + dx * t0 - x0) * inv;
      let gy = (ay + dy * t0 - y0) * inv;
      const sx = (dx * (t1 - t0) * inv) / steps;
      const sy = (dy * (t1 - t0) * inv) / steps;
      const toOwn = cs * ainv;
      for (let s = 0; s <= steps; s++, gx += sx, gy += sy) {
        const ci = gx | 0;
        const cj = gy | 0;
        if (ci < 0 || cj < 0 || ci >= cols || cj >= rows) continue;
        const c = cj * cols + ci;
        if (occ[c] === 0) {
          if (this.nMarked >= this.marked.length) {
            const grown = new Int32Array(this.marked.length * 2);
            grown.set(this.marked);
            this.marked = grown;
          }
          this.marked[this.nMarked++] = c;
        }
        occ[c] = i + 1;
        if (partner) {
          const oi = (gx * toOwn) | 0;
          const oj = (gy * toOwn) | 0;
          if (oi >= acols || oj >= arows) continue;
          const o = oj * acols + oi;
          if (own[o] === 0) {
            if (this.nOwned >= this.owned.length) {
              const grown = new Int32Array(this.owned.length * 2);
              grown.set(this.owned);
              this.owned = grown;
            }
            this.owned[this.nOwned++] = o;
          }
          own[o] = i + 1;
        }
      }
    };
    // a drawn segment within the corridor half-width of screen point (px, py), at grid position (gx, gy):
    // the exact distance to the segments the 3 x 3 neighbourhood holds
    const near = (gx: number, gy: number, px: number, py: number): boolean => {
      const ci = gx | 0;
      const cj = gy | 0;
      for (let dj = -1; dj <= 1; dj++) {
        const j = cj + dj;
        if (j < 0 || j >= rows) continue;
        const row = j * cols;
        for (let di = -1; di <= 1; di++) {
          const i = ci + di;
          if (i < 0 || i >= cols) continue;
          const o = occ[row + i]!;
          if (o === 0) continue;
          const a = o - 1;
          const ax = v.sx[a]!;
          const ay = v.sy[a]!;
          const dx = v.sx[a + 1]! - ax;
          const dy = v.sy[a + 1]! - ay;
          const d2 = dx * dx + dy * dy;
          const t = d2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / d2)) : 0;
          const ex = ax + dx * t - px;
          const ey = ay + dy * t - py;
          if (ex * ex + ey * ey <= thr2) return true;
        }
      }
      return false;
    };
    // The covered part of segment i: its on-screen part is walked a sample per cell; the stretch from the first
    // to the last sample next to drawn cells is hidden (0: none, 1: the whole segment, 2: [cut[0], cut[1]], with
    // -1 / 2 for "up to that end").
    const cut = this.cutT;
    // the segment being walked (clipped to the box): start and extent, and whether its point at f is near a line
    let wx = 0;
    let wy = 0;
    let wdx = 0;
    let wdy = 0;
    // (the last point tested and its result: a segment's first sample is the previous segment's last one)
    let lastX = NaN;
    let lastY = NaN;
    let lastNear = false;
    const at = (f: number): boolean => {
      const px = wx + wdx * f;
      const py = wy + wdy * f;
      if (Math.abs(px - lastX) < 1e-6 && Math.abs(py - lastY) < 1e-6) return lastNear;
      lastX = px;
      lastY = py;
      lastNear = near((px - x0) * inv, (py - y0) * inv, px, py);
      return lastNear;
    };
    const coveredSpan = (i: number): number => {
      const ax = v.sx[i]!;
      const ay = v.sy[i]!;
      const dx = v.sx[i + 1]! - ax;
      const dy = v.sy[i + 1]! - ay;
      if (!clipSeg(ax, ay, dx, dy)) return 0;
      const t0 = clip[0]!;
      const t1 = clip[1]!;
      // A sample per three corridor widths (under half a dash period: a hidden stretch shorter than a period with
      // line on both sides is shown again by cleanCover, so nothing a finer walk would find survives); the first
      // and the last sample next to drawn line are searched from the two ends inward (a segment lying on another
      // line costs two lookups, one far from any line a single pass), then each boundary is refined by bisection
      // to about a pixel. A line crossing at a steep angle may slip between samples: it is not hidden anyway.
      wx = ax + dx * t0;
      wy = ay + dy * t0;
      wdx = dx * (t1 - t0);
      wdy = dy * (t1 - t0);
      const len = Math.sqrt(wdx * wdx + wdy * wdy);
      const steps = Math.min(512, Math.max(1, Math.ceil(len / (3 * cs))));
      let first = -1;
      for (let q = 0; q <= steps; q++) {
        if (at(q / steps)) {
          first = q;
          break;
        }
      }
      if (first < 0) return 0;
      let last = first;
      for (let q = steps; q > first; q--) {
        if (at(q / steps)) {
          last = q;
          break;
        }
      }
      if (first === 0 && last === steps) return 1;
      const iters = Math.max(0, Math.ceil(Math.log2(len / steps / scene.proj.pxScale)));
      let f0 = -1;
      if (first > 0) {
        let lo = (first - 1) / steps;
        let hi = first / steps;
        for (let k = 0; k < iters; k++) {
          const mid = (lo + hi) / 2;
          if (at(mid)) hi = mid;
          else lo = mid;
        }
        f0 = (lo + hi) / 2;
      }
      let f1 = 2;
      if (last < steps) {
        let lo = last / steps;
        let hi = (last + 1) / steps;
        for (let k = 0; k < iters; k++) {
          const mid = (lo + hi) / 2;
          if (at(mid)) lo = mid;
          else hi = mid;
        }
        f1 = (lo + hi) / 2;
      }
      cut[0] = f0 < 0 ? -1 : t0 + (t1 - t0) * f0;
      cut[1] = f1 > 1 ? 2 : t0 + (t1 - t0) * f1;
      return 2;
    };
    // Dash alignment grid: the drawn segments of the dashed lines placed so far, by vertex index + 1, in cells of
    // DASH_ALIGN_PX / 2 (the 3 x 3 neighbourhood of a point reaches DASH_ALIGN_PX).
    const ac = (DASH_ALIGN_PX / 2) * scene.proj.pxScale;
    const ainv = 1 / ac;
    const acols = Math.ceil((x1 - x0) * ainv) + 1;
    const arows = Math.ceil((y1 - y0) * ainv) + 1;
    if (this.own.length < acols * arows) this.own = new Int32Array(Math.ceil(acols * arows * 1.25));
    const own = this.own;
    const periodPx = DASH_PERIOD_PX * scene.proj.pxScale;
    // 1. the current trajectory up to the first node: drawn as it is, and the reference for everything else
    for (const l of lines) {
      if (l.kind !== 'current') continue;
      for (let i = l.start; i < l.start + l.count - 1; i++) if (v.seg[i] === 1 && !(v.t[i + 1]! > firstNodeUt)) mark(i, false);
    }
    // 2. planned patches in time order, 3. the current trajectory after the first node
    let plannedSeen = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (const l of lines) {
        if (l.kind !== (pass === 0 ? 'planned' : 'current')) continue;
        if (pass === 0) plannedSeen++;
        const end = l.start + l.count - 1;
        lastX = NaN; // the grid has changed since the last line was walked
        let any = false;
        for (let i = l.start; i < end; i++) {
          if (v.seg[i] !== 1) continue;
          if (pass === 1 && !(v.t[i + 1]! > firstNodeUt)) continue;
          const c = coveredSpan(i);
          if (c === 1) v.cover[i] = 1;
          else if (c === 2) {
            v.cut0[i] = cut[0]!;
            v.cut1[i] = cut[1]!;
          }
          if (c !== 0) any = true;
        }
        if (any) this.cleanCover(l, periodPx);
        if (pass === 0) {
          // (the first dashed patch has nothing to align to; the last one is nobody's partner)
          if (l.dashed && plannedSeen > 1) this.alignDashes(scene, l, own, acols, arows, x0, y0, ainv);
          const partner = l.dashed && plannedSeen < planned;
          for (let i = l.start; i < end; i++) {
            if (v.seg[i] !== 1 || v.cover[i] === 1) continue;
            mark(i, partner);
          }
        }
      }
    }
  }

  /**
   * A dashed patch that runs beside an earlier-drawn dashed patch (within DASH_ALIGN_PX on screen, within 15
   * degrees of parallel and the same way) takes that patch's dash phase there: its dash coordinate becomes the
   * earlier patch's coordinate at the nearest point on screen. Two legs a few pixels apart then show their dashes
   * side by side instead of interleaved. Legs that are near only in projection (one far behind the other) are
   * matched on screen too, so while the view turns their offset follows the parallax and the dashes of the later
   * one creep beside the earlier one's; dashes of a patch alone stay fixed to the path. The offset is measured at
   * every vertex beside such a patch and interpolated along the arc between those stretches (held beyond the
   * first and last), so the pattern stays continuous.
   */
  private alignDashes(scene: MapScene, l: LineRecord, own: Int32Array, cols: number, rows: number, x0: number, y0: number, inv: number): void {
    const v = this.verts;
    const n = l.count;
    if (this.delta.length < n) {
      this.delta = new Float64Array(2 * n);
      this.zr = new Float64Array(2 * n);
      this.known = new Uint8Array(2 * n);
    }
    const delta = this.delta;
    const zr = this.zr;
    const known = this.known;
    const reach = DASH_ALIGN_PX * scene.proj.pxScale;
    const reach2 = reach * reach;
    const lo = l.start;
    const hi = l.start + n;
    let nKnown = 0;
    let lastGx = -1e9;
    let lastGy = -1e9;
    let lastFound = false;
    for (let j = lo; j < hi; j++) {
      known[j - lo] = 0;
      // a vertex between drawn segments that are not hidden whole (a hidden stretch lies on another line: its
      // offset is interpolated like any other gap's)
      const drawnBefore = j > lo && v.seg[j - 1] === 1 && v.cover[j - 1] === 0;
      const drawnAfter = j < hi - 1 && v.seg[j] === 1 && v.cover[j] === 0;
      if (v.front[j] !== 1 || !(drawnBefore || drawnAfter)) continue;
      const px = v.sx[j]!;
      const py = v.sy[j]!;
      // outside the grid (off the box of the trajectories on screen): nothing to align to
      const gx = (px - x0) * inv;
      const gy = (py - y0) * inv;
      if (!(gx > -1 && gy > -1 && gx < cols + 1 && gy < rows + 1)) continue;
      // where the last probe found no partner, the next one waits half a grid cell along the line (short
      // segments put many vertices in one cell); beside a partner every vertex is measured
      if (!lastFound && Math.abs(gx - lastGx) < 0.5 && Math.abs(gy - lastGy) < 0.5) continue;
      lastGx = gx;
      lastGy = gy;
      lastFound = false;
      const gi = gx | 0;
      const gj = gy | 0;
      // this line's screen direction at the vertex
      const ja = j > lo && v.front[j - 1] === 1 ? j - 1 : j;
      const jb = j < hi - 1 && v.front[j + 1] === 1 ? j + 1 : j;
      if (ja === jb) continue;
      let tx = v.sx[jb]! - v.sx[ja]!;
      let ty = v.sy[jb]! - v.sy[ja]!;
      const tl = Math.sqrt(tx * tx + ty * ty);
      if (!(tl > 0)) continue;
      tx /= tl;
      ty /= tl;
      let best = reach2;
      let bestSeg = -1;
      let bestS = 0;
      for (let dj = -1; dj <= 1; dj++) {
        const cj = gj + dj;
        if (cj < 0 || cj >= rows) continue;
        for (let di = -1; di <= 1; di++) {
          const ci = gi + di;
          if (ci < 0 || ci >= cols) continue;
          const a = own[cj * cols + ci]! - 1;
          if (a < 0 || a === bestSeg) continue;
          const ax = v.sx[a]!;
          const ay = v.sy[a]!;
          const dx = v.sx[a + 1]! - ax;
          const dy = v.sy[a + 1]! - ay;
          const d2 = dx * dx + dy * dy;
          if (!(d2 > 0)) continue;
          // parallel and in the same direction (a crossing or an opposite leg keeps its own phase)
          if ((dx * tx + dy * ty) / Math.sqrt(d2) < ALIGN_MIN_COS) continue;
          const s = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / d2));
          const ex = ax + dx * s - px;
          const ey = ay + dy * s - py;
          const e2 = ex * ex + ey * ey;
          if (e2 < best) {
            best = e2;
            bestSeg = a;
            bestS = s;
          }
        }
      }
      if (bestSeg < 0) continue;
      // the earlier patch's dash coordinate at that point: linear in the segment's 3-D parameter, which the
      // screen parameter maps to through the depths of its ends (as the GPU interpolates it)
      const a = bestSeg;
      const wa = -v.vz[a]!;
      const wb = -v.vz[a + 1]!;
      const t = (bestS * wa) / Math.max((1 - bestS) * wb + bestS * wa, 1e-300);
      delta[j - lo] = v.len[a]! + (v.len[a + 1]! - v.len[a]!) * t - v.len[j]!;
      zr[j - lo] = (v.dz[a]! + (v.dz[a + 1]! - v.dz[a]!) * t) / -v.vz[j]!;
      known[j - lo] = 1;
      nKnown++;
      lastFound = true;
    }
    if (nKnown === 0) return;
    this.spreadOffsets(scene, lo, n);
  }

  /**
   * The second half of alignDashes (its rarely taken branches kept out of the measuring loop, so that loop stays
   * optimized): spread the offsets measured at the vertices [lo, lo + n) of a line over all of them.
   */
  private spreadOffsets(scene: MapScene, lo: number, n: number): void {
    const v = this.verts;
    const delta = this.delta;
    const zr = this.zr;
    const known = this.known;
    // An offset matters only modulo the coarsest dash cell in use where it was measured (a whole number of cells
    // moves no dash): each measured offset is brought within half that modulus of the one before (the shift
    // carries on to the later ones), then interpolated along the arc in between, held beyond the first and the
    // last. Where that would still stretch or squeeze the dashes by more than half, the offset steps once,
    // midway, so the dash coordinate always runs forward.
    let oct = -Infinity;
    for (let q = 0; q < n; q++) if (known[q] === 1 && v.oct[lo + q]! > oct) oct = v.oct[lo + q]!;
    const M = Math.pow(2, oct + 2);
    let prev = -1;
    let shift = 0;
    for (let q = 0; q < n; q++) {
      if (known[q] !== 1) continue;
      delta[q] = delta[q]! + shift;
      if (prev < 0) {
        for (let r = 0; r < q; r++) {
          delta[r] = delta[q]!;
          zr[r] = zr[q]!;
        }
      } else {
        const m = Math.round((delta[q]! - delta[prev]!) / M);
        if (m !== 0) {
          delta[q] = delta[q]! - m * M;
          shift -= m * M;
        }
        if (q > prev + 1) {
          const a0 = v.len[lo + prev]!;
          const span = v.len[lo + q]! - a0;
          const diff = delta[q]! - delta[prev]!;
          const smooth = span > 0 && Math.abs(diff) <= 0.5 * span;
          for (let r = prev + 1; r < q; r++) {
            const f = span > 0 ? (v.len[lo + r]! - a0) / span : 0;
            delta[r] = smooth ? delta[prev]! + diff * f : f < 0.5 ? delta[prev]! : delta[q]!;
            zr[r] = zr[prev]! + (zr[q]! - zr[prev]!) * f;
          }
        }
      }
      prev = q;
    }
    for (let r = prev + 1; r < n; r++) {
      delta[r] = delta[prev]!;
      zr[r] = zr[prev]!;
    }
    // The octave the upload reads is only the headroom of the dash coordinate's modulus (two octaves above it):
    // within 10 % of the own depth it may stay the own one, further off it is taken from the borrowed depth.
    const k = (DASH_PERIOD_PX * scene.proj.pxScale) / scene.proj.focal;
    for (let q = 0; q < n; q++) {
      const j = lo + q;
      const r = zr[q]!;
      v.len[j] = v.len[j]! + delta[q]!;
      v.dz[j] = -v.vz[j]! * r;
      if (r > 1.1 || r < 0.9) v.oct[j] = Math.floor(Math.log2(Math.max(1e-3, k * v.dz[j]!)));
    }
  }

  /** Orbit of another vessel from its state (cached while the state and time are unchanged). */
  private vesselOrbit(v: VesselSnapshot, mu: number, ut: number): VesselOrbitCache {
    const c = this.vesselOrbits.get(v.id);
    if (c && c.ut === ut && c.rx === v.r.x && c.ry === v.r.y && c.rz === v.r.z && c.vx === v.v.x && c.vy === v.v.y && c.vz === v.v.z && c.conic.mu === mu) return c;
    const conic = conicFromState(mu, v.r, v.v, ut);
    const entry: VesselOrbitCache = { rx: v.r.x, ry: v.r.y, rz: v.r.z, vx: v.v.x, vy: v.v.y, vz: v.v.z, ut, conic, nuNow: conicTrueAnomaly(conic, v.r) };
    this.vesselOrbits.set(v.id, entry);
    return entry;
  }

  private addVesselOrbit(scene: MapScene, v: VesselSnapshot, bodies: Map<string, BodyInfo>, ut: number): void {
    if (v.translationMode === 'landed' || v.situation === 'landed' || v.situation === 'splashed' || v.situation === 'prelaunch') return;
    const b = bodies.get(v.bodyId);
    const mu = this.defs.bodies[v.bodyId]?.mu;
    if (!b || !mu) return;
    const hx = v.r.y * v.v.z - v.r.z * v.v.y;
    const hy = v.r.z * v.v.x - v.r.x * v.v.z;
    const hz = v.r.x * v.v.y - v.r.y * v.v.x;
    if (!(hx * hx + hy * hy + hz * hz > 0)) return;
    const { conic: c, nuNow } = this.vesselOrbit(v, mu, ut);
    let nu0 = nuNow;
    let nu1: number;
    const rp = c.p / (1 + c.e);
    if (rp < b.radius && v3.len(v.r) > b.radius) {
      // Suborbital: from now down to the surface (inbound crossing of the datum sphere).
      const cross = conicRadiusCrossing(c, b.radius);
      if (cross === null) return;
      const inbound = -cross;
      let d = inbound - nuNow;
      d -= TWO_PI * Math.floor(d / TWO_PI);
      nu1 = nuNow + d;
    } else if (c.period !== null) {
      nu0 = nuNow;
      nu1 = nuNow + TWO_PI;
    } else {
      const limit = b.soi ?? 2e9;
      const cross = conicRadiusCrossing(c, limit);
      const lim = conicMaxTrueAnomaly(c) - 1e-7;
      nu1 = cross === null ? lim : Math.min(cross, lim);
      if (!(nu1 > nu0)) return;
    }
    // Debris drawn in bulk (setDebrisOrbits) are faint and coarser; the hovered vessel's or debris' orbit is
    // drawn in the hover colour, one step wider, so it reads as the one the tooltip describes.
    const hovered = v.id === scene.options.highlightVesselId;
    const aimed = v.id === targetVesselOf(scene.snapshot.readouts);
    const bulk = !v.controllable && !hovered && !aimed;
    const rec = this.addConicLine(scene, `vessel:${v.id}`, bulk ? 'debrisOrbit' : 'vesselOrbit', c, b.pos, nu0, nu1, hovered ? COLORS.hoverOrbit : aimed ? COLORS.targetOrbit : bulk ? COLORS.debrisOrbit : COLORS.vesselOrbit, hovered ? HOVER_ORBIT_WIDTH_PX : FAINT_LINE_WIDTH_PX, false);
    // Another vessel's or a debris' orbit a few pixels across says nothing at this zoom and buries the body it
    // circles (twenty debris orbits around an 11 px planet icon read as a scribble); the hovered one stays.
    if (rec && !hovered && !aimed && rec.span < ORBIT_MIN_SPAN_PX * scene.proj.pxScale) {
      scene.lines.pop();
      this.verts.n = rec.start;
    }
  }

  /**
   * Hidden stretches of a line (suppressCoincident) without flicker along it: where two lines drift apart
   * slowly the corridor test flips on and off. Per run of drawn segments, the hidden parts are intervals of
   * screen length along the line: a visible gap shorter than two dash periods between hidden intervals is
   * hidden too, then a hidden interval shorter than one period with visible line on both sides is shown. The
   * result is written back per segment (whole: `cover`; in part: cut0 / cut1).
   */
  private cleanCover(l: LineRecord, periodPx: number): void {
    const v = this.verts;
    const end = l.start + l.count - 1;
    let i = l.start;
    while (i < end) {
      if (v.seg[i] !== 1) {
        i++;
        continue;
      }
      const runStart = i;
      while (i < end && v.seg[i] === 1) i++;
      this.cleanRun(runStart, i, periodPx);
    }
  }

  /** cleanCover for the drawn segments [a, b) of one line. */
  private cleanRun(a: number, b: number, periodPx: number): void {
    const v = this.verts;
    const m = b - a;
    if (this.runLen.length < m + 1) this.runLen = new Float64Array(2 * (m + 1));
    if (this.spans.length < 2 * m + 2) this.spans = new Float64Array(4 * m + 4);
    const S = this.runLen;
    const iv = this.spans;
    // cumulative screen length and the hidden intervals (merged where they touch)
    S[0] = 0;
    let n = 0;
    for (let q = 0; q < m; q++) {
      const i = a + q;
      const len = v.slen[i + 1]! - v.slen[i]!;
      S[q + 1] = S[q]! + len;
      let h0 = 0;
      let h1 = 0;
      if (v.cover[i] === 1) h1 = len;
      else if (v.cut1[i]! > v.cut0[i]!) {
        h0 = Math.max(0, v.cut0[i]!) * len;
        h1 = Math.min(1, v.cut1[i]!) * len;
      } else continue;
      const x0 = S[q]! + h0;
      const x1 = S[q]! + h1;
      if (n > 0 && x0 <= iv[2 * n - 1]! + 1e-6) iv[2 * n - 1] = Math.max(iv[2 * n - 1]!, x1);
      else {
        iv[2 * n] = x0;
        iv[2 * n + 1] = x1;
        n++;
      }
    }
    if (n === 0) return;
    const total = S[m]!;
    // short visible gaps between hidden intervals are hidden
    let k = 0;
    for (let q = 1; q < n; q++) {
      if (iv[2 * q]! - iv[2 * k + 1]! < 2 * periodPx) iv[2 * k + 1] = iv[2 * q + 1]!;
      else {
        k++;
        iv[2 * k] = iv[2 * q]!;
        iv[2 * k + 1] = iv[2 * q + 1]!;
      }
    }
    n = k + 1;
    // short hidden intervals with visible line on both sides are shown
    k = 0;
    for (let q = 0; q < n; q++) {
      const x0 = iv[2 * q]!;
      const x1 = iv[2 * q + 1]!;
      if (x1 - x0 < periodPx && x0 > 1e-6 && x1 < total - 1e-6) continue;
      iv[2 * k] = x0;
      iv[2 * k + 1] = x1;
      k++;
    }
    n = k;
    // write back per segment
    let p = 0;
    for (let q = 0; q < m; q++) {
      const i = a + q;
      const s0 = S[q]!;
      const s1 = S[q + 1]!;
      v.cover[i] = 0;
      v.cut0[i] = 0;
      v.cut1[i] = 0;
      while (p < n && iv[2 * p + 1]! <= s0 + 1e-9) p++;
      let h0 = Infinity;
      let h1 = -Infinity;
      for (let r = p; r < n && iv[2 * r]! < s1 - 1e-9; r++) {
        h0 = Math.min(h0, Math.max(s0, iv[2 * r]!));
        h1 = Math.max(h1, Math.min(s1, iv[2 * r + 1]!));
      }
      const len = s1 - s0;
      if (!(len > 0)) {
        // a zero-length segment (its end cap is all that shows): hidden inside a hidden interval
        for (let r = 0; r < n; r++) if (iv[2 * r]! <= s0 && s0 <= iv[2 * r + 1]!) v.cover[i] = 1;
        continue;
      }
      if (!(h1 > h0)) continue;
      const startHidden = h0 <= s0 + 1e-6;
      const endHidden = h1 >= s1 - 1e-6;
      if (startHidden && endHidden) v.cover[i] = 1;
      else {
        v.cut0[i] = startHidden ? -1 : (h0 - s0) / len;
        v.cut1[i] = endHidden ? 2 : (h1 - s0) / len;
      }
    }
  }

  /**
   * Silhouette ring of a body whose disc the renderer draws (projected radius from BODY_ICON_MAX_RADIUS_PX;
   * below that the map draws the body as an icon): the outline of the solid sphere seen from the eye, strong on
   * the night side, faint on the lit side (alpha per vertex from the sun direction at that point of the limb).
   * Its chords dip below the sphere between vertices, so it is tested against the sphere shrunk by that depth
   * (as the zone rings are): the body never hides its own outline.
   */
  private addLimbLine(scene: MapScene, b: BodyInfo): void {
    const proj = scene.proj;
    const c = proj.toView(b.pos);
    const L = Math.hypot(c.x, c.y, c.z);
    if (!(L > b.radius * 1.0001) || -c.z <= 0) return;
    const radiusPx = Math.tan(Math.min(Math.asin(b.radius / L), 1.5)) * proj.focal;
    if (radiusPx < BODY_ICON_MAX_RADIUS_PX * proj.pxScale) return;
    const rec = this.addSphereOutline(scene, `limb:${b.id}`, 'limb', c, b.radius, COLORS.limb, LIMB_WIDTH_PX);
    if (!rec) return;
    rec.casing = false;
    const v = this.verts;
    const s = proj.rotate(b.sunDir, this.tmpV);
    const sx = s.x;
    const sy = s.y;
    const sz = s.z;
    let depth = 0;
    for (let i = rec.start; i < rec.start + rec.count; i++) {
      const nx = (v.vx[i]! - c.x) / b.radius;
      const ny = (v.vy[i]! - c.y) / b.radius;
      const nz = (v.vz[i]! - c.z) / b.radius;
      // lit side of the limb (cos of the angle to the sun), smoothly to the faint day value
      const lit = Math.min(1, Math.max(0, (nx * sx + ny * sy + nz * sz + 0.05) / 0.3));
      v.alpha[i] = 1 - (1 - LIMB_DAY_FACTOR) * lit * lit * (3 - 2 * lit);
      if (i < rec.start + rec.count - 1 && v.seg[i] === 1) {
        const mx = (v.vx[i]! + v.vx[i + 1]!) / 2 - c.x;
        const my = (v.vy[i]! + v.vy[i + 1]!) / 2 - c.y;
        const mz = (v.vz[i]! + v.vz[i + 1]!) / 2 - c.z;
        depth = Math.max(depth, b.radius - Math.sqrt(mx * mx + my * my + mz * mz));
      }
    }
    rec.occlusionSlack = depth + SURFACE_SLACK_MARGIN * b.radius;
  }

  /**
   * SOI sphere: its silhouette, seen from outside. From inside there is no silhouette and nothing is drawn (a
   * great circle through the body would read as a second orbit beside the body's own).
   */
  private addSoiLine(scene: MapScene, b: BodyInfo): void {
    const c = scene.proj.toView(b.pos);
    const L = Math.hypot(c.x, c.y, c.z);
    if (L > b.soi! * 1.0001) this.addSphereOutline(scene, `soi:${b.id}`, 'soi', c, b.soi!, COLORS.soi, FAINT_LINE_WIDTH_PX);
  }

  /** Silhouette circle of a sphere seen from the eye (nothing when the eye is inside it). */
  private addSphereOutline(scene: MapScene, id: string, kind: LineKind, c: Vec3, R: number, color: Rgba, widthPx: number): PatchCurveLine | null {
    const L = Math.hypot(c.x, c.y, c.z);
    if (!(L > R)) return null;
    const k = 1 - (R * R) / (L * L);
    const centre = v3.scale(c, k);
    const radius = R * Math.sqrt(k);
    const n = v3.scale(c, 1 / L);
    const u = v3.anyOrthogonal(n);
    const w = v3.cross(n, u);
    const curve = this.nextCurve().setCircle(centre, u, w, radius);
    return this.addCurve(scene, id, kind, curve, 0, TWO_PI, color, widthPx, false);
  }

  /** A recovery zone: the small circle of the zone radius lying on the body sphere (body-fixed, rotates with it). */
  private addZoneLine(scene: MapScene, t: SurfaceTarget, b: BodyInfo): void {
    // Zones appear with the other surface targets, once the body is large enough on screen.
    const c = scene.proj.toView(b.pos);
    const L = Math.hypot(c.x, c.y, c.z);
    if (L > b.radius && Math.tan(Math.asin(b.radius / L)) * scene.proj.focal < TARGET_MIN_BODY_PX * scene.proj.pxScale) return;
    const rho = Math.min(t.radius / b.radius, Math.PI / 2);
    const nFixed = latLonToDir(t.latitude, t.longitude);
    let east = v3.cross({ x: 0, y: 0, z: 1 }, nFixed);
    east = v3.len(east) < 1e-9 ? { x: 0, y: 1, z: 0 } : v3.normalize(east);
    const north = v3.cross(nFixed, east);
    const n = quat.rotate(b.q, nFixed);
    const e = quat.rotate(b.q, east);
    const no = quat.rotate(b.q, north);
    const centreRoot = v3.add(b.pos, v3.scale(n, b.radius * Math.cos(rho)));
    const proj = scene.proj;
    const curve = this.nextCurve().setCircle(proj.toView(centreRoot, this.tmpV), proj.rotate(e), proj.rotate(no), b.radius * Math.sin(rho));
    const rec = this.addCurve(scene, `zone:${t.id}`, 'recoveryZone', curve, 0, TWO_PI, COLORS.recovery, ZONE_LINE_WIDTH_PX, false);
    if (!rec) return;
    // The chords cut below the sphere between vertices: the line is tested against the sphere shrunk by the
    // deepest chord midpoint (a radial allowance, the same at the limb as at the centre of the disc).
    const v = this.verts;
    let depth = 0;
    for (let i = rec.start; i < rec.start + rec.count - 1; i++) {
      if (v.seg[i] !== 1) continue;
      const mx = (v.vx[i]! + v.vx[i + 1]!) / 2 - c.x;
      const my = (v.vy[i]! + v.vy[i + 1]!) / 2 - c.y;
      const mz = (v.vz[i]! + v.vz[i + 1]!) / 2 - c.z;
      depth = Math.max(depth, b.radius - Math.sqrt(mx * mx + my * my + mz * mz));
    }
    rec.occlusionSlack = depth + SURFACE_SLACK_MARGIN * b.radius;
  }
}

const ORIGIN: Vec3 = { x: 0, y: 0, z: 0 };
const NO_HEADING: AxisScreen = { dx: 0, dy: 0, extent: 0 };

/** Do breakpoints made for eccentricity `e` still apply to `curve` (same parameter kind assumed)? */
function sameShape(e: number, curve: ViewConic): boolean {
  if (curve.kind === 'nu') return e === curve.e;
  return Math.abs(curve.e - e) <= REUSE_SHAPE_TOLERANCE * Math.abs(1 - curve.e * curve.e);
}

/**
 * Arc length (m) of a placed conic between sampling parameters u0 and u1, given the speed f0 = |dr/du| at u0:
 * composite Simpson over panels of at most ARC_PANEL in the parameter (exact for a circle; for e = 0.97 the
 * relative error of a 0.05 rad panel is below 1e-6). The speed at u1 is left in scratch[4] for the next piece.
 * `scratch` holds five floats.
 */
const ARC_PANEL = 0.05;
function arcLength(curve: ViewConic, u0: number, u1: number, f0: number, scratch: Float64Array): number {
  const span = u1 - u0;
  const f1 = conicSpeed(curve, u1, scratch);
  scratch[4] = f1;
  if (!(Math.abs(span) > 0)) return 0;
  const n = Math.min(4096, Math.max(1, Math.ceil(Math.abs(span) / ARC_PANEL)));
  const h = span / n;
  let sum = f0 + f1;
  for (let i = 1; i < n; i++) sum += 2 * conicSpeed(curve, u0 + i * h, scratch);
  for (let i = 0; i < n; i++) sum += 4 * conicSpeed(curve, u0 + (i + 0.5) * h, scratch);
  return Math.abs((h / 6) * sum);
}

/** Clip the segment (a, a + d) to a box: true and the parameter range in out[0..1] when part of it is inside. */
function clipToBox(ax: number, ay: number, dx: number, dy: number, x0: number, y0: number, x1: number, y1: number, out: Float64Array): boolean {
  out[0] = 0;
  out[1] = 1;
  // both ends inside (most segments): nothing to clip
  const bx = ax + dx;
  const by = ay + dy;
  if (ax >= x0 && ax <= x1 && ay >= y0 && ay <= y1 && bx >= x0 && bx <= x1 && by >= y0 && by <= y1) return true;
  return clipEdge(-dx, ax - x0, out) && clipEdge(dx, x1 - ax, out) && clipEdge(-dy, ay - y0, out) && clipEdge(dy, y1 - ay, out) && out[1]! > out[0]!;
}

/** One Liang-Barsky boundary: narrows the range out[0..1]; false when nothing is left. */
function clipEdge(p: number, q: number, out: Float64Array): boolean {
  if (p === 0) return q >= 0;
  const r = q / p;
  if (p < 0) {
    if (r > out[1]!) return false;
    if (r > out[0]!) out[0] = r;
  } else {
    if (r < out[0]!) return false;
    if (r < out[1]!) out[1] = r;
  }
  return true;
}

/** |dr/du| of a placed conic at parameter u (m per unit parameter). */
function conicSpeed(curve: ViewConic, u: number, scratch: Float64Array): number {
  curve.perifocalWithDerivative(u, scratch);
  return Math.sqrt(scratch[2]! * scratch[2]! + scratch[3]! * scratch[3]!);
}

/**
 * Display colour of a body's icon: its mean albedo colour (linear) scaled so the brightest channel is 0.8, then
 * encoded to sRGB: the Earth a light blue, the Moon a warm light grey.
 */
function bodyTint(mean: readonly number[] | undefined): Rgba {
  const m = mean && mean.length >= 3 ? mean : [0.5, 0.5, 0.5];
  const peak = Math.max(m[0]!, m[1]!, m[2]!, 1e-6);
  const enc = (c: number): number => {
    const x = Math.max(0, Math.min(1, (0.8 * c) / peak));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  };
  return [enc(m[0]!), enc(m[1]!), enc(m[2]!), 1];
}

/** A one-element occluder list (reused: occlusionWeight only reads it). */
const ONE_OCCLUDER = (() => {
  const list: Occluder[] = [{ x: 0, y: 0, z: 0, radius: 0, vis: 0 }];
  return (o: Occluder): Occluder[] => {
    list[0] = o;
    return list;
  };
})();

const wrapPi = (a: number): number => {
  const r = a - TWO_PI * Math.floor((a + Math.PI) / TWO_PI);
  return r === -Math.PI ? Math.PI : r;
};
