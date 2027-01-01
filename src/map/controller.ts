/**
 * The map view's CPU half: scene caching, hit-testing, maneuver-node editing, target/focus requests,
 * describe() and the per-frame draw list. No WebGPU and no DOM here, so all of it runs in vitest; the
 * GPU renderer (gpu/) and the DOM node panel (panel.ts) are thin layers on top (mapView.ts).
 *
 * Every edit goes through PlayerCommands (addNode / setNode / removeNode / setTarget). The map never
 * predicts a trajectory: the edited plan comes back as patches in the next snapshot.
 *
 * The draw list keeps the overview readable: icons closer than CLUSTER_PX collapse into one with a count badge
 * (a body always wins, so a marker never hides the planet it orbits), every label sits on a backing plate and
 * is placed off the drawn lines where it can be (lineGrid.ts) with a leader when it had to move further out,
 * the node panel and the tooltip are placed off the trajectory, the gizmo and each other, and the selected
 * node's gizmo is always drawn at full strength.
 */
import type { PlayerCommands, PointerState } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TargetRef } from '@/core/contracts/net';
import type { CameraState } from '@/core/contracts/render';
import type { ManeuverNode, Patch, SimSnapshot } from '@/core/contracts/sim';
import type { MapElementInfo, MapUpdateResult, MapView } from '@/core/contracts/ui';
import { apsisDatum } from '@/core/defs/heights';
import { quat } from '@/core/math/quat';
import { activeVesselOf, bodyTarget, isShip, shipTitle, targetVesselOf } from '@/core/access/snapshotAccess';
import { utAtTrueAnomaly } from './anomalyTime';
import {
  ARM_ALPHA,
  ARM_WIDTH_PX,
  BODY_CLUSTER_MAX_RADIUS_PX,
  BODY_ICON_MAX_RADIUS_PX,
  BODY_ICON_MIN_RADIUS_PX,
  BODY_LABEL_MAX_RADIUS_PX,
  BODY_NAME_TRACKING_PX,
  CLICK_SLOP_PX,
  CLUSTER_PX,
  COARSE_FACTOR,
  COLORS,
  DOUBLE_CLICK_MS,
  DV_PER_PX,
  FINE_FACTOR,
  FONT_PX,
  GRID_CELL_PX,
  HANDLE_DISTANCE_PX,
  HANDLE_RADIUS_PX,
  HANDLE_TRAVEL_PX,
  FINGER_LINE_REACH_PX,
  FINGER_REACH_PX,
  FINGER_SLOP_PX,
  HIT_TOLERANCE_PX,
  LABEL_GAP_PX,
  LABEL_LINE_PX,
  LEADER_GAP_PX,
  LEADER_WIDTH_PX,
  MARKER_MIN_PATCH_PX,
  MARKER_RADIUS_PX,
  NARROW_SPACE_EM,
  NODE_RADIUS_PX,
  NODE_SMALL_RADIUS_PX,
  OCCLUSION_FADE_PX,
  PANEL_GAP_PX,
  PANEL_HEIGHT_PX,
  PANEL_WIDTH_PX,
  PLATE_PAD_X_PX,
  PLATE_PAD_Y_PX,
  RAMP_DOUBLING_S,
  RAMP_MAX_RATE,
  RAMP_START_RATE,
  SURFACE_TWIN_MIN_PX,
  TARGET_LABEL_BODY_PX,
  TARGET_MIN_BODY_PX,
  TOOLTIP_LINE_CLEARANCE_PX,
  TOOLTIP_LINE_COST,
  TOOLTIP_OFFSET_PX,
  WHEEL_DV,
  type Rgba,
} from './constants';
import { ICON, measureText, type DrawList, type IconId, type IconInstance, type TextMetricsLike, type TextRun } from './drawList';
import { formatAbout, formatDistance, formatDv, formatSpan, formatTimeTo, shortSiteName } from './format';
import { layoutGizmo } from './gizmo';
import { declutter, FAR_RING_PX, markerLabels, type BlockedRect, type ClearDisc, type LabelBox } from './labels';
import { LineGrid } from './lineGrid';
import { occlusionWeight } from './occlusion';
import { uiScale } from './projection';
import { closestParam2D } from './sampler';
import { nextPass, SceneBuilder, type GhostBody, type LineRecord, type MapScene, type MarkerItem, type MarkerShape, type NodeItem, type VesselItem } from './scene';

export type DvComponent = keyof ManeuverNode['dv'];
export type HandleName = 'prograde' | 'retrograde' | 'normal' | 'antinormal' | 'radialOut' | 'radialIn';

export const HANDLES: readonly { name: HandleName; comp: DvComponent; sign: 1 | -1; icon: IconId; color: Rgba }[] = [
  { name: 'prograde', comp: 'prograde', sign: 1, icon: ICON.prograde, color: COLORS.prograde },
  { name: 'retrograde', comp: 'prograde', sign: -1, icon: ICON.retrograde, color: COLORS.prograde },
  { name: 'normal', comp: 'normal', sign: 1, icon: ICON.normal, color: COLORS.normal },
  { name: 'antinormal', comp: 'normal', sign: -1, icon: ICON.antinormal, color: COLORS.normal },
  { name: 'radialOut', comp: 'radial', sign: 1, icon: ICON.radialOut, color: COLORS.radial },
  { name: 'radialIn', comp: 'radial', sign: -1, icon: ICON.radialIn, color: COLORS.radial },
];

export interface HandleLayout {
  name: HandleName;
  comp: DvComponent;
  sign: 1 | -1;
  /** Unit screen direction from the node (device px space) and the rest position. */
  dx: number;
  dy: number;
  x: number;
  y: number;
}

/** Modifier factor of a drag or wheel step: Shift = fine (x0.1), Ctrl = coarse (x10). */
export const modifierFactor = (p: Pick<PointerState, 'shift' | 'ctrl'>): number => (p.shift ? FINE_FACTOR : p.ctrl ? COARSE_FACTOR : 1);

/** Delta-v change for a pointer movement of (dx, dy) CSS px along a handle's unit screen direction. */
export const dragDelta = (dx: number, dy: number, dirX: number, dirY: number, sign: 1 | -1, factor: number): number =>
  sign * (dx * dirX + dy * dirY) * DV_PER_PX * factor;

type Hit =
  | { type: 'handle'; d: number; handle: HandleLayout; node: NodeItem }
  | { type: 'node'; d: number; node: NodeItem }
  | { type: 'line'; d: number; line: LineRecord; u: number }
  | { type: 'vessel'; d: number; id: string }
  | { type: 'body'; d: number; id: string }
  | { type: 'marker'; d: number; id: string };

/**
 * What the pointer hovers, kept across frames by id (the draw list of the next frame is built on a new scene:
 * line records and curve objects are not carried over).
 */
type Hover =
  | { type: 'handle'; nodeId: string; handle: HandleName }
  | { type: 'node'; nodeId: string }
  | { type: 'line'; lineId: string; u: number }
  | { type: 'vessel'; id: string }
  | { type: 'body'; id: string }
  | { type: 'marker'; id: string };

type DragState =
  | {
      type: 'handle';
      nodeId: string;
      comp: DvComponent;
      sign: 1 | -1;
      dirX: number;
      dirY: number;
      value: number;
      /** What it was before the pull. */
      from: number;
      travel: number;
      rampSince: number | null;
      lastMs: number;
      handle: HandleName;
    }
  /** `good`: when the node was last on the path; `end`: it is not slid so far, for the path ends before, or the next node is there. */
  | { type: 'node'; nodeId: string; lastUt: number; from: number; good: number; end: number };

type Pending =
  | { type: 'node'; nodeId: string; x: number; y: number; moved: number }
  /** A press on a trajectory: when the craft passes the place under the pointer, resolved at the press. */
  | { type: 'line'; ut: number; x: number; y: number; moved: number }
  | { type: 'body' | 'vessel'; id: string; x: number; y: number; moved: number }
  /** A finger on a mark: the first tap tells what it is, a tap on the one that is told plans a burn there (`ut`). */
  | { type: 'mark'; ut: number | null; x: number; y: number; moved: number }
  | { type: 'empty'; x: number; y: number; moved: number };

export interface PanelState {
  nodeId: string;
  index: number;
  count: number;
  dv: ManeuverNode['dv'];
  total: number;
  ut: number;
  timeTo: number;
  /** Period of the conic the node sits on (null when open): enables the +/- orbit buttons. */
  period: number | null;
  canMinusOrbit: boolean;
  canPlusOrbit: boolean;
  /** The path ends before the node, or its burn is over already: it is drawn nowhere, and is not flown. */
  astray: boolean;
  /** Whether the engine is cut at the end of this burn without the pilot; null for a burn that is not the next one. */
  cuts: boolean | null;
  /** The ship is held on her burn: without that nothing cuts the engine. */
  held: boolean;
  /** Seconds until the engine is lit (below 0: it burns, or ought to) and how long it then has to burn; null where no engine is known to do it. */
  starts: number | null;
  lasts: number | null;
  /** The heights of the orbit that the burn leads to, m; null where its path does not go round. */
  after: { low: number; high: number; about: boolean } | null;
  /** Top-left corner (CSS px), placed off the trajectory, the gizmo and the body, inside the viewport. */
  x: number;
  y: number;
  /** Interface scale (CSS px per interface px, projection.ts uiScale): the panel's sizes are multiplied by it. */
  scale: number;
}

/**
 * Typed fields of the node panel: the three components, the total (rescales the vector, keeping its
 * direction), the node time as UT and as time from now.
 */
export type PanelField = 'prograde' | 'normal' | 'radial' | 'total' | 'ut' | 'timeTo';

/** A screen rectangle in CSS px (x, y = top-left corner). */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MapControllerOptions {
  /** Milliseconds clock (default: performance.now when available). */
  now?: () => number;
  /** Text metrics in device px (default: an approximation of the HUD face at 13 px). */
  textMetrics?: (pxScale: number) => TextMetricsLike;
}

export interface MapStats {
  lines: { id: string; kind: string; vertices: number; visibleVertices: number; capped: boolean; evaluations: number }[];
  markers: number;
  nodes: number;
  targets: number;
  icons: number;
  glyphs: number;
  /** Lines of the last build drawn from kept breakpoints / sampled afresh (scene.ts, BreakpointCache). */
  reuse: { resampled: number; fresh: number };
}

/**
 * Advances of the 13 px semibold HUD face (Bahnschrift) without an atlas (vitest); the atlas reports the real
 * ones in the browser. Digits are tabular.
 */
export const defaultTextMetrics = (pxScale: number): TextMetricsLike => ({
  lineHeight: LABEL_LINE_PX * pxScale,
  advance: (c) => pxScale * (c === 32 ? 3.2 : c === 0x202f ? NARROW_SPACE_EM * FONT_PX : c >= 48 && c <= 57 ? 7.2 : c >= 65 && c <= 90 ? 7.6 : c >= 97 && c <= 122 ? 6.6 : 5),
});

/** A cluster of icons: the members' summaries (representative first) and how many debris folded in. */
interface ClusterGroup {
  summaries: string[];
  debris: number;
  /** Marks of the path folded in that are told beside the icon all the same (counted in no badge). */
  marks: number;
  /** Draw list the group belongs to (group objects are reused). */
  stamp: number;
}

/** What a point entry stands for (hover type): body, vessel, marker, node. */
type PointKind = 'b' | 'v' | 'm' | 'n';

/** Label style: a marker / vessel / node label on an opaque plate, or a body name (tracked capitals, no plate). */
type LabelStyle = 'plate' | 'body';

/** One icon-with-label candidate of the draw list (bodies, vessels, markers, unselected nodes). */
interface PointEntry {
  /** Hover identity: kind and the body / vessel / marker / node id. */
  kind: PointKind;
  id: string;
  /** Body the point belongs to, and the screen tangent of its line there (0, 0 = none): its label goes beside the line, away from the body. */
  bodyId: string;
  tx: number;
  ty: number;
  x: number;
  y: number;
  /** Icon radius, device px (0 = no icon: a body large enough to be seen). */
  r: number;
  shape: IconId;
  color: Rgba;
  alpha: number;
  rot: number;
  /** Icon shape parameter (IconInstance.aux). */
  aux: number;
  priority: number;
  label: string[];
  labelColor: Rgba;
  labelStyle: LabelStyle;
  clear: number;
  /** Takes part in clustering. */
  cluster: boolean;
  /**
   * Cluster reach of its own beyond CLUSTER_PX (device px, centre distance; 0 = none): an encounter ghost whose
   * sphere of influence is small on screen takes in everything inside it (the encounter reads as one marker).
   */
  reach: number;
  /** Preference as a cluster's representative: a body, then the active vessel, then the label priority. */
  rank: number;
  /** A debris dot: folds into clusters silently (counted in the tooltip, not in the badge), drawn under the plates. */
  debris: boolean;
  /** A mark that says nothing by itself: listed, and not counted in the badge. */
  hushed: boolean;
  /** One line for a cluster tooltip. */
  summary: string;
  /** Its cluster (the members' summaries for the tooltip), or null. */
  group: ClusterGroup | null;
  /** Members of its cluster besides itself (representative), or -1 when it is folded into another. */
  others: number;
}

interface LabelEntry {
  box: LabelBox;
  lines: string[];
  /** Short form (drawn when the box was placed short), or null. */
  shortLines: string[] | null;
  color: Rgba;
  style: LabelStyle;
}

/** A node that lies ahead of the craft on the map may still be whole turns away: how many come first. */
function lapsTo(at: NodeItem['loc'], now: number): string {
  const { period } = at.patch.conic;
  const laps = period ? Math.floor((at.node.ut - Math.max(now, at.patch.tStart)) / period) : 0;
  return laps > 0 ? `, after ${laps} lap${laps > 1 ? 's' : ''}` : '';
}

/** A label's first line in the colour of its marker, lightened toward white so it stays legible (cached per colour). */
const LABEL_TINTS = new Map<Rgba, Rgba>();
function labelTint(c: Rgba): Rgba {
  let t = LABEL_TINTS.get(c);
  if (!t) {
    const m = 0.5;
    t = [c[0] + (1 - c[0]) * m, c[1] + (1 - c[1]) * m, c[2] + (1 - c[2]) * m, 1];
    LABEL_TINTS.set(c, t);
  }
  return t;
}

const NO_LINES: string[] = [];
/** Cluster representative rank of the active vessel (a body ranks 1000, markers by their label priority). */
const ACTIVE_RANK = 500;
/** An encounter ghost whose sphere of influence is drawn smaller than this (interface px) folds the encounter in. */
const ENCOUNTER_SOI_PX = 64;
/** Count badges "+1" .. "+31" (no per-frame strings). */
const BADGES = Array.from({ length: 32 }, (_, i) => `+${i}`);

/** The drawn line of patch `index` of a list (null when it is not drawn). */
/** Whether the craft still flies along a list's path at `ut`: the present orbit is left where the first planned burn is lit. */
/** The moment of the burn planned behind `node`: one does not pass the other by being moved along the path. */
const nextBurn = (s: SimSnapshot, node: ManeuverNode): number => s.nodes.reduce((least, n) => (n.ut > node.ut ? Math.min(least, n.ut) : least), Infinity);

const isFlown = (scene: MapScene, list: 'current' | 'planned', ut: number): boolean => list !== 'current' || ut < scene.firstNodeUt;

function patchLine(scene: MapScene, list: 'current' | 'planned', index: number): LineRecord | null {
  for (const l of scene.lines) if (l.patchKey && l.patchKey.list === list && l.patchKey.index === index) return l;
  return null;
}

/** When the craft passes the place at parameter `u` of its drawn way (`nearUt`: on the lap nearest to that time); null on a line that is no way of it. */
function utOnLine(line: LineRecord, u: number, nearUt?: number): number | null {
  if (!line.patch) return null;
  return line.curve ? utAtTrueAnomaly(line.patch, line.curve.uToNu(u), nearUt) : u;
}

/** When the craft comes next to the place at `u` of a drawn line of its path; null when it has been there for the last time. */
function nextOnLine(scene: MapScene, line: LineRecord, u: number): number | null {
  const now = scene.snapshot.ut;
  const ut = utOnLine(line, u);
  if (ut === null || !line.patch || !line.patchKey) return ut;
  const { list } = line.patchKey;
  // (Round a body that moves in this view it comes to another place.)
  const next = line.curve ? nextPass(line.patch, ut, now, list === 'current' ? scene.firstNodeUt : Infinity) : ut;
  return next > now && isFlown(scene, list, next) ? next : null;
}

/** The time between `from` and `to` at which `off` is least; of places equally near, the one nearest to `last`. */
function nearestTime(off: (ut: number) => number, from: number, to: number, last: number): number | null {
  if (!(to > from)) return null;
  const n = 192;
  const h = (to - from) / n;
  let best = from;
  let least = Infinity;
  for (let i = 0; i <= n; i++) {
    const ut = from + i * h;
    const d = off(ut) + (0.5 * Math.abs(ut - last)) / (to - from);
    if (d < least) [least, best] = [d, ut];
  }
  if (least === Infinity) return null;
  let [a, b] = [Math.max(from, best - h), Math.min(to, best + h)];
  for (let i = 0; i < 40; i++) {
    const [x, y] = [a + (b - a) * 0.382, a + (b - a) * 0.618];
    if (off(x) <= off(y)) b = y;
    else a = x;
  }
  return (a + b) / 2;
}

const sameRef = (a: TargetRef | null, b: TargetRef | null): boolean => a === b || (a !== null && b !== null && a.kind !== 'port' && a.kind === b.kind && a.id === b.id);
/** Aimed at already: a ship also while one of its docking ports is. */
const aimsAt = (ref: TargetRef | null, readouts: SimSnapshot['readouts']): boolean => (ref?.kind === 'vessel' ? targetVesselOf(readouts) === ref.id : sameRef(ref, readouts.target?.ref ?? null));

const rectsOverlap = (a: BlockedRect, b: BlockedRect): number => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

export class MapController implements MapView {
  private active = false;
  private debrisOrbits = false;
  private company: ReadonlySet<string> = new Set();
  private readonly builder: SceneBuilder;
  private scene: MapScene | null = null;
  private sceneCssSize: [number, number] = [0, 0];
  /** Device px per CSS px of the last scene (used when update() builds one without a device size). */
  private cssScale = 1;
  private selected: string | null = null;
  private selectedMissing = 0;
  /** What the panel last asked for, and the picture it was asked in. */
  private edited: { snapshot: SimSnapshot; nodeId: string; dv: ManeuverNode['dv']; ut: number } | null = null;
  /** The lap the selected node was on when it was last on the path: its period, and between which times it can be moved by one. */
  private lap: { nodeId: string; period: number | null; from: number; to: number } | null = null;
  /** The node of the last click on a line. */
  private justAdded: string | null = null;
  /** The node that the last press but one added: the second click of a double click takes it away again. */
  private slip: string | null = null;
  /** The mark that a finger has tapped: it goes on telling what it is, for a finger that is lifted points at nothing. */
  private told: string | null = null;
  private drag: DragState | null = null;
  private pending: Pending | null = null;
  private hover: Hover | null = null;
  private hoverPos: { x: number; y: number } | null = null;
  /** A click on a body or a ship waiting out the double-click interval before it sets the target. */
  private pendingTarget: { ref: TargetRef | null; due: number } | null = null;
  private commands: PlayerCommands | null = null;
  private panelFocused = false;
  private panelHovered = false;
  /** CSS px size of the node panel (reported by the DOM panel once it is shown). */
  private panelSize: [number, number] = [PANEL_WIDTH_PX, PANEL_HEIGHT_PX];
  /** Pointed at by finger: the panel then has its own place on the screen (CSS px). */
  private finger = false;
  private panelDock: { x: number; y: number } | null = null;
  /** Panel placement of the last draw list (CSS px) and the candidate side it took (kept during drags). */
  private panelAt: { x: number; y: number } | null = null;
  private panelSide = -1;
  /** Screen areas other UI covers (CSS px): labels, the panel and the tooltip keep clear of them. */
  private obstacles: BlockedRect[] = [];
  private readonly side = { x: 0, y: 0 };
  private readonly tangent = { x: 0, y: 0 };
  /** Measured label widths (device px) by text, for the pixel scale `widthScale`. */
  private readonly widths = new Map<string, number>();
  private widthScale = 0;
  /** One-line label arrays of bodies and vessels, by text (kept: no per-frame arrays). */
  private readonly oneLine = new Map<string, string[]>();
  /** Label text of each node, kept while the node object and the time are unchanged. */
  private readonly nodeLabels = new Map<string, { node: ManeuverNode; ut: number; idx: number; apsis: string | undefined; text: string[] }>();
  private readonly grid = new LineGrid();
  /** Objects and arrays of the draw list, reused from list to list (no per-frame garbage). */
  private readonly pool = {
    icons: [] as IconInstance[],
    nIcons: 0,
    texts: [] as TextRun[],
    nTexts: 0,
    discs: [] as ClearDisc[],
    nDiscs: 0,
    entries: [] as LabelEntry[],
    nBoxes: 0,
    points: [] as PointEntry[],
    nPoints: 0,
    pts: [] as PointEntry[],
    parent: new Int32Array(64),
    size: new Int32Array(64),
    rep: new Int32Array(64),
    px: new Float64Array(64),
    py: new Float64Array(64),
    pr: new Float64Array(64),
    pb: new Float64Array(64),
    ps: new Float64Array(64),
    pi: new Int32Array(64),
    groups: [] as ClusterGroup[],
    stamp: 0,
    /** debris dots, icons, gizmo, top layer, plates, and layer 0 in drawing order (dots, plates, icons, gizmo) */
    dots: [] as IconInstance[],
    icons0: [] as IconInstance[],
    gizmo: [] as IconInstance[],
    top: [] as IconInstance[],
    plates: [] as IconInstance[],
    all: [] as IconInstance[],
    texts0: [] as TextRun[],
    topTexts: [] as TextRun[],
    labels: [] as LabelEntry[],
    boxes: [] as LabelBox[],
    clearIcons: [] as ClearDisc[],
  };
  /** Label lines of the active vessel with an apsis folded in, and of the bodies the path visits, by text (kept: no per-frame arrays). */
  private readonly vesselLines = new Map<string, string[]>();
  /** Upper-case body names, by name. */
  private readonly bodyNames = new Map<string, string[]>();
  /** Place of each label (by key) in the last draw list: labels keep it while it stays free (labels.ts declutter). */
  private readonly labelMemory = new Map<string, number>();
  /** Short forms of long names (surface targets), by name. */
  private readonly shortNames = new Map<string, string[] | null>();
  /** Hover tooltip of the last draw list (CSS px), for tests. */
  private tooltip: ScreenRect | null = null;
  private consumed = false;
  private took = false;
  private lastDraw: DrawList | null = null;
  private readonly now: () => number;
  private readonly metrics: (pxScale: number) => TextMetricsLike;
  private readonly sortedNodes: ManeuverNode[] = [];

  constructor(
    private readonly defs: DefLibrary,
    opts: MapControllerOptions = {},
  ) {
    this.builder = new SceneBuilder(defs, markerLabels);
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : 0));
    this.metrics = opts.textMetrics ?? defaultTextMetrics;
  }

  // ---------------------------------------------------------------------------------- MapView

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.drag = null;
      this.pending = null;
      this.pendingTarget = null;
      this.hover = null;
      this.told = null;
      this.consumed = false;
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Draw every debris orbit (default off: debris are dots and the hovered one shows its orbit). */
  setDebrisOrbits(on: boolean): void {
    if (this.debrisOrbits !== on) {
      this.debrisOrbits = on;
      this.scene = null;
    }
  }

  /** The map is pointed at by finger, not with a mouse. */
  setFinger(on: boolean): void {
    this.finger = on;
  }

  /** Account and crew ids whose ships keep their orbits in the picture, as the pilot's own do. */
  setCompany(ids: ReadonlySet<string>): void {
    if (ids.size !== this.company.size || [...ids].some((id) => !this.company.has(id))) {
      this.company = ids;
      this.scene = null;
    }
  }

  get debrisOrbitsShown(): boolean {
    return this.debrisOrbits;
  }

  /** Screen areas covered by other UI (CSS px), e.g. the HUD panels: map labels, the panel and tooltips avoid them. */
  setObstacles(rects: readonly ScreenRect[]): void {
    this.obstacles = rects.map((r) => ({ x0: r.x, y0: r.y, x1: r.x + r.width, y1: r.y + r.height }));
  }

  get selectedNodeId(): string | null {
    return this.selected;
  }

  selectNode(id: string | null): void {
    this.selected = id;
    this.selectedMissing = 0;
  }

  update(snapshot: SimSnapshot, camera: CameraState, commands: PlayerCommands, pointer: PointerState, displaySize: [number, number]): MapUpdateResult {
    this.commands = commands;
    this.took = false;
    if (!this.active) return { consumed: false };
    this.sceneCssSize = [displaySize[0], displaySize[1]];
    const scene = this.sceneFor(snapshot, camera, displaySize);
    const k = scene.proj.cssScale;
    const px = pointer.x * k;
    const py = pointer.y * k;
    const tMs = this.now();
    // A node selected from outside (or just added) appears one snapshot later: deselect only when it stays gone.
    if (this.selected && !snapshot.nodes.some((n) => n.id === this.selected)) {
      if (++this.selectedMissing > 2) this.selected = null;
    } else this.selectedMissing = 0;
    if (this.told && !scene.markers.some((m) => m.id === this.told)) this.told = null;
    const added = this.justAdded;
    let focus: MapUpdateResult['focus'];
    let consumedNow = false;
    const primaryDown = (pointer.buttons & 1) !== 0;

    // ---- two fingers that spread or close are the camera's, whatever the first of them came down on
    if (this.finger && pointer.wheel !== 0) this.letGo();

    // ---- an active drag owns the pointer until release, wherever it goes
    if (this.drag) {
      consumedNow = true;
      this.applyDrag(scene, pointer, px, py, tMs);
      if (pointer.released || !primaryDown) {
        this.drag = null;
        this.took = true;
      }
    } else if (this.pending) {
      consumedNow = this.pending.type === 'node';
      this.advancePending(scene, pointer, px, py, tMs);
      consumedNow = consumedNow || this.drag !== null;
    } else if (pointer.pressed && !pointer.overUi && !this.panelHovered) {
      const hit = this.hitTest(scene, px, py, true, true, this.finger);
      this.startPress(scene, hit, pointer, px, py, tMs);
      consumedNow = hit !== null && (hit.type === 'handle' || hit.type === 'node');
      // Press and release within one frame (a fast click).
      if (this.pending && pointer.released) this.advancePending(scene, pointer, px, py, tMs);
      else if (this.drag && pointer.released) this.drag = null;
    }

    // ---- wheel over a handle nudges by 0.1 m/s (times the modifiers); two fingers that turn it zoom
    if (!this.drag && !this.finger && pointer.wheel !== 0 && !pointer.overUi) {
      const hit = this.hitTest(scene, px, py, true);
      if (hit?.type === 'handle') {
        const node = snapshot.nodes.find((n) => n.id === hit.node.loc.node.id);
        if (node) {
          const value = node.dv[hit.handle.comp] + hit.handle.sign * Math.sign(pointer.wheel) * WHEEL_DV * modifierFactor(pointer);
          commands.setNode(node.id, { dv: { [hit.handle.comp]: value } });
        }
        consumedNow = true;
      }
    }

    // ---- double click on a body or vessel: one focus request on that frame. Its first click never acts
    // as a target click (that one is still waiting out the double-click interval).
    // Two quick taps on a mark have planned a burn there, and ask for nothing else.
    if (pointer.doubleClick && !pointer.overUi && !(this.justAdded && this.justAdded !== added)) {
      this.pendingTarget = null;
      let hit = this.hitTest(scene, px, py, false, true);
      // (The first of the two clicks met a line over the body: the node it set there is not what was meant.)
      const slip = hit?.type === 'node' && hit.node.id === this.slip ? this.bodyAt(scene, px, py) : null;
      if (slip && commands.removeNode(this.slip!).ok) {
        this.selected = null;
        this.pending = null;
        hit = slip;
      }
      if (hit?.type === 'body') focus = { bodyId: hit.id };
      else if (hit?.type === 'vessel') focus = { vesselId: hit.id };
    }
    // ---- a single click on a body or a ship: the target changes once no second click followed
    const t = this.pendingTarget;
    if (t && tMs >= t.due && !pointer.released && !pointer.doubleClick && this.pending?.type !== 'body' && this.pending?.type !== 'vessel') {
      this.pendingTarget = null;
      // A click on the body being orbited clears whatever is targeted; on another body it targets that body.
      if (!aimsAt(t.ref, snapshot.readouts)) commands.setTarget(t.ref);
    }

    // ---- hover (for consumption, tooltips and the add-maneuver preview)
    this.hoverPos = pointer.overUi ? null : { x: px, y: py };
    const hover = pointer.overUi || this.drag ? null : this.hitTest(scene, px, py, true, true, true);
    this.hover = hover ? toHover(hover) : null;
    // (The wheel over a node is the map's: there is nothing to turn on it.)
    const hoverInteractive = hover !== null && ((hover.type === 'handle' && !(this.finger && pointer.wheel !== 0)) || (hover.type === 'node' && pointer.wheel === 0));
    this.consumed = consumedNow || this.drag !== null || hoverInteractive || this.panelFocused || this.panelHovered || this.pending?.type === 'node';
    return { consumed: this.consumed, ...(this.took ? { took: true } : {}), ...(focus ? { focus } : {}) };
  }

  describe(): MapElementInfo[] {
    const scene = this.scene;
    if (!scene) return [];
    const k = scene.proj.cssScale;
    const out: MapElementInfo[] = [];
    const vis = (x: number, y: number, front: boolean, hidden: number): boolean => front && hidden < 0.5 && scene.proj.onScreen(x, y);
    const push = (kind: MapElementInfo['kind'], id: string, x: number, y: number, visible: boolean): void => {
      out.push({ kind, id, x: Number.isFinite(x) ? x / k : NaN, y: Number.isFinite(y) ? y / k : NaN, visible });
    };
    for (const m of scene.markers) push('marker', m.id, m.x, m.y, vis(m.x, m.y, m.front, m.hidden));
    for (const n of scene.nodes) {
      push('node', n.id, n.x, n.y, vis(n.x, n.y, n.front, n.hidden));
      if (n.id === this.selected) for (const h of this.handleLayout(n, scene)) push('nodeHandle', `${n.id}/${h.name}`, h.x, h.y, vis(h.x, h.y, n.front, 0));
    }
    for (const b of scene.bodies) push('body', b.id, b.x, b.y, vis(b.x, b.y, b.front, b.hidden));
    for (const v of scene.vessels) push('vessel', v.id, v.x, v.y, vis(v.x, v.y, v.front, v.hidden));
    for (const t of scene.targets) push('surfaceTarget', t.id, t.x, t.y, vis(t.x, t.y, t.front, t.hidden) && this.bodyRadiusUi(scene, t.target.bodyId) >= TARGET_MIN_BODY_PX);
    return out;
  }

  // ------------------------------------------------------------------------------ panel actions

  setPanelFocus(focused: boolean): void {
    this.panelFocused = focused;
  }

  setPanelHover(hovered: boolean): void {
    this.panelHovered = hovered;
  }

  /** The DOM panel reports its size (CSS px) once shown; placement and label de-cluttering use it. */
  setPanelSize(width: number, height: number, dock: { x: number; y: number } | null = null): void {
    if (width > 0 && height > 0) this.panelSize = [width, height];
    this.panelDock = dock;
  }

  /** State of the node editor panel for the selected node (null: no panel). */
  panelState(): PanelState | null {
    const scene = this.scene;
    if (!this.active || !scene || !this.selected) return null;
    const s = scene.snapshot;
    const node = s.nodes.find((n) => n.id === this.selected);
    if (!node) return null;
    const item = scene.nodes.find((n) => n.id === this.selected);
    const at = this.panelAt ?? this.dockedPanel(scene);
    const { dv, ut } = this.nodeNow(s, node);
    if (item) {
      const { patch } = item.loc;
      const ends = patch.endReason !== 'closed' && patch.endReason !== 'maneuver' && patch.endReason !== 'horizon';
      this.lap = { nodeId: node.id, period: patch.conic.period, from: Math.max(s.ut, patch.tStart), to: Math.min(ends ? patch.tEnd : (patch.wouldEnd ?? Infinity), nextBurn(s, node)) };
    }
    const sorted = this.nodesByTime(s);
    // (Of a node that has come off the path the lap it was on last is known: the way back. Of one that was put across another it is not, before the next picture.)
    const lap = this.lap?.nodeId === node.id && !sorted.some((n) => n !== node && n.ut < node.ut !== n.ut < ut) ? this.lap : null;
    const period = lap?.period ?? null;
    const next = s.readouts.nodeBurn?.nodeId === node.id ? s.readouts.nodeBurn : null;
    const behind = s.patches.planned.find((p) => p.afterNodeId === node.id);
    const lit = behind?.burn;
    return {
      nodeId: node.id,
      index: sorted.findIndex((n) => n.id === node.id),
      count: sorted.length,
      dv: { ...dv },
      total: Math.hypot(dv.prograde, dv.normal, dv.radial),
      ut,
      timeTo: ut - s.ut,
      period,
      canMinusOrbit: lap !== null && period !== null && ut - period > lap.from,
      canPlusOrbit: lap !== null && period !== null && ut + period < lap.to,
      astray: !item && this.edited?.snapshot !== s,
      cuts: next ? next.cuts === true : null,
      held: s.readouts.sasEnabled && s.readouts.sasMode === 'maneuver',
      starts: next ? (next.turns ? null : next.timeToBurnStart) : lit ? lit.tStart - s.ut : null,
      lasts: next ? next.burnTime : lit ? lit.tEnd - lit.tStart : null,
      after: behind ? this.orbitOf(scene, behind) : null,
      x: at.x,
      y: at.y,
      scale: scene.proj.pxScale / scene.proj.cssScale,
    };
  }

  /** The heights of the orbit that the leg `p` is on; null where it goes elsewhere before it has been all the way round. */
  private orbitOf(scene: MapScene, p: Patch): PanelState['after'] {
    const has = (kind: 'periapsis' | 'apoapsis'): boolean => p.markers.some((m) => m.kind === kind);
    const body = scene.snapshot.bodies.find((b) => b.id === p.bodyId);
    const def = this.defs.bodies[p.bodyId];
    // (The next burn cuts the leg short: its orbit is the one it is planned on.)
    if (!body || !def || p.conic.period === null || !((has('periapsis') && has('apoapsis')) || (p.endReason === 'maneuver' && p.wouldEnd === undefined))) return null;
    const level = def.radius + apsisDatum(def, p.conic, quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 }));
    const { p: size, e } = p.conic;
    return { low: size / (1 + e) - level, high: size / (1 - e) - level, about: this.builder.isAbout({ list: 'planned', index: scene.snapshot.patches.planned.indexOf(p) }) };
  }

  /** A node with what was last asked for it: the snapshot shows that only from the next frame on. */
  private nodeNow(s: SimSnapshot, node: ManeuverNode): Pick<ManeuverNode, 'dv' | 'ut'> {
    return this.edited && this.edited.snapshot === s && this.edited.nodeId === node.id ? this.edited : node;
  }

  /** Changes a node by the panel. */
  private edit(s: SimSnapshot, node: ManeuverNode, change: { dv?: Partial<ManeuverNode['dv']>; ut?: number }): boolean {
    if (!this.commands?.setNode(node.id, change).ok) return false;
    const now = this.nodeNow(s, node);
    this.edited = { snapshot: s, nodeId: node.id, dv: { ...now.dv, ...change.dv }, ut: change.ut ?? now.ut };
    return true;
  }

  /**
   * Apply a value typed for the node `nodeId` in the numeric panel. Returns false when the value is not acceptable (not finite,
   * a time not in the future, a negative total) or the command was refused.
   */
  panelSetValue(nodeId: string, field: PanelField, value: number): boolean {
    const s = this.scene?.snapshot;
    const node = s?.nodes.find((n) => n.id === nodeId);
    if (!s || !node || !this.commands || !Number.isFinite(value)) return false;
    switch (field) {
      case 'ut':
        return value > s.ut && this.edit(s, node, { ut: value });
      case 'timeTo':
        return value > 0 && this.edit(s, node, { ut: s.ut + value });
      case 'total': {
        if (value < 0) return false;
        // Rescale the vector, keeping its direction; a zero burn becomes a prograde one.
        const { prograde, normal, radial } = this.nodeNow(s, node).dv;
        const share = value / Math.hypot(prograde, normal, radial);
        const dv = Math.hypot(prograde, normal, radial) > 1e-9 ? { prograde: prograde * share, normal: normal * share, radial: radial * share } : { prograde: value, normal: 0, radial: 0 };
        return this.edit(s, node, { dv });
      }
      default:
        return this.edit(s, node, { dv: { [field]: value } });
    }
  }

  /** Nudge one component of the selected node by `sign` x 1 m/s x `factor` (the panel's axis-glyph buttons). */
  panelNudge(comp: DvComponent, sign: 1 | -1, factor: number): boolean {
    const st = this.panelState();
    const s = this.scene?.snapshot;
    const node = st && s?.nodes.find((n) => n.id === st.nodeId);
    return s !== undefined && !!node && this.edit(s, node, { dv: { [comp]: st.dv[comp] + sign * factor } });
  }

  panelAction(action: 'plusOrbit' | 'minusOrbit' | 'delete' | 'next' | 'previous' | 'cuts'): boolean {
    const st = this.panelState();
    if (!st || !this.commands) return false;
    if (action === 'delete') {
      const ok = this.commands.removeNode(st.nodeId).ok;
      if (ok) this.selected = null;
      return ok;
    }
    if (action === 'cuts') return st.cuts !== null && this.commands.setNode(st.nodeId, { cuts: !st.cuts }).ok;
    if (action === 'next' || action === 'previous') {
      const sorted = this.nodesByTime(this.scene!.snapshot);
      const i = st.index + (action === 'next' ? 1 : -1);
      const n = sorted[(i + sorted.length) % sorted.length];
      if (n) this.selected = n.id;
      return n !== undefined;
    }
    const s = this.scene!.snapshot;
    const node = s.nodes.find((n) => n.id === st.nodeId);
    if (!node || st.period === null || !(action === 'plusOrbit' ? st.canPlusOrbit : st.canMinusOrbit)) return false;
    return this.edit(s, node, { ut: st.ut + (action === 'plusOrbit' ? st.period : -st.period) });
  }

  // ---------------------------------------------------------------------------------- scenes

  /** The vessel whose orbit is drawn because the pointer is on it (debris orbits are otherwise hidden). */
  private highlightVessel(): string | null {
    return this.hover?.type === 'vessel' ? this.hover.id : null;
  }

  /**
   * The scene for a snapshot/camera pair: the cached one when it is what was drawn (same objects or same
   * camera pose and time), else a fresh build. `cssSize` is the display size in CSS px.
   */
  sceneFor(snapshot: SimSnapshot, camera: CameraState, cssSize: [number, number], deviceSize?: [number, number]): MapScene {
    const k = deviceSize ? deviceSize[0] / Math.max(1, cssSize[0]) : this.cssScale;
    const w = Math.round(cssSize[0] * k);
    const h = Math.round(cssSize[1] * k);
    const ui = uiScale(cssSize[0], cssSize[1]);
    const s = this.scene;
    const highlight = this.highlightVessel();
    if (
      s &&
      s.proj.width === w &&
      s.proj.height === h &&
      s.proj.pxScale === k * ui &&
      s.options.debrisOrbits === this.debrisOrbits &&
      s.options.highlightVesselId === highlight &&
      (s.snapshot === snapshot || sameTime(s.snapshot, snapshot)) &&
      (s.camera === camera || sameCamera(s.camera, camera))
    ) {
      return s;
    }
    this.cssScale = k;
    this.scene = this.builder.build(snapshot, camera, { width: w, height: h, pxScale: k * ui, cssScale: k }, { debrisOrbits: this.debrisOrbits, highlightVesselId: highlight, company: this.company });
    return this.scene;
  }

  /** Build (or reuse) the scene of the frame being rendered and its draw list. */
  frame(snapshot: SimSnapshot, camera: CameraState, deviceSize: [number, number]): DrawList | null {
    if (!this.active) return null;
    const css: [number, number] = this.sceneCssSize[0] > 0 ? this.sceneCssSize : deviceSize;
    const scene = this.sceneFor(snapshot, camera, css, deviceSize);
    this.lastDraw = this.buildDrawList(scene);
    return this.lastDraw;
  }

  get currentScene(): MapScene | null {
    return this.scene;
  }

  /** The hover tooltip's rectangle in the last draw list (CSS px), or null when none is shown (tests). */
  get tooltipRect(): ScreenRect | null {
    return this.tooltip;
  }

  stats(): MapStats {
    const s = this.scene;
    const d = this.lastDraw;
    return {
      lines: s ? s.lines.map((l) => ({ id: l.id, kind: l.kind, vertices: l.count, visibleVertices: l.visibleVertices, capped: l.capped, evaluations: l.evaluations })) : [],
      markers: s?.markers.length ?? 0,
      nodes: s?.nodes.length ?? 0,
      targets: s?.targets.length ?? 0,
      icons: d ? d.icons[0].length + d.icons[1].length : 0,
      glyphs: d ? d.texts[0].reduce((n, t) => n + t.text.length, 0) + d.texts[1].reduce((n, t) => n + t.text.length, 0) : 0,
      reuse: { ...this.builder.reuse },
    };
  }

  // ---------------------------------------------------------------------------- interaction

  /** Handle positions of a node's gizmo (device px): the axis layout of gizmo.ts, the dragged handle moved out. */
  handleLayout(n: NodeItem, scene: MapScene): HandleLayout[] {
    const k = scene.proj.pxScale;
    const drag = this.drag?.type === 'handle' && this.drag.nodeId === n.id ? this.drag : null;
    const axes = layoutGizmo([n.axes.prograde, n.axes.normal, n.axes.radial]);
    return HANDLES.map((h) => {
      const axis = h.comp === 'prograde' ? axes[0] : h.comp === 'normal' ? axes[1] : axes[2];
      const dx = axis.dx * h.sign;
      const dy = axis.dy * h.sign;
      let dist = HANDLE_DISTANCE_PX * axis.reach;
      if (drag && drag.handle === h.name) dist += Math.max(-dist + NODE_RADIUS_PX + 4, Math.min(HANDLE_TRAVEL_PX, drag.travel));
      return { name: h.name, comp: h.comp, sign: h.sign, dx, dy, x: n.x + dx * dist * k, y: n.y + dy * dist * k };
    });
  }

  /**
   * Nearest interactive element within reach (HIT_TOLERANCE_PX, a finger's FINGER_REACH_PX) of (px, py) device px, measured to the drawn edge
   * of each element (icon radius, half line width); on a tie the point element wins over the line it sits
   * on, so a node on its orbit is grabbed rather than a new node added. Bodies are a fallback (a large disc
   * must not swallow clicks on the orbits drawn over it). `withMarkers` adds passive markers (tooltips).
   */
  hitTest(scene: MapScene, px: number, py: number, withLines: boolean, withBodies = true, withMarkers = false): Hit | null {
    const k = scene.proj.pxScale;
    const tol = this.reach(scene);
    const lineTol = this.finger ? FINGER_LINE_REACH_PX * scene.proj.cssScale : tol;
    let best: Hit | null = null;
    const consider = (h: Hit): void => {
      if (h.d <= tol && (!best || h.d < best.d)) best = h;
    };
    const edge = (x: number, y: number, r: number): number => Math.max(0, Math.hypot(x - px, y - py) - r * k);
    const sel = this.selected ? scene.nodes.find((n) => n.id === this.selected) : undefined;
    if (sel && sel.front) for (const h of this.handleLayout(sel, scene)) consider({ type: 'handle', d: edge(h.x, h.y, HANDLE_RADIUS_PX), handle: h, node: sel });
    // (Of two burns at one place of the orbit the selected one is meant.)
    for (const n of sel ? [sel, ...scene.nodes] : scene.nodes) if (n.front && (n.hidden < 0.5 || n.id === this.selected)) consider({ type: 'node', d: edge(n.x, n.y, n.id === this.selected ? NODE_RADIUS_PX : NODE_SMALL_RADIUS_PX + 1), node: n });
    for (const v of scene.vessels) if (v.front && v.hidden < 0.5) consider({ type: 'vessel', d: edge(v.x, v.y, v.active ? 9.5 : v.debris ? 3 : 7), id: v.vesselId });
    if (withMarkers) {
      for (const m of scene.markers) {
        if (m.front && m.hidden < 0.5 && m.details.length > 0) consider({ type: 'marker', d: edge(m.x, m.y, MARKER_RADIUS_PX), id: m.id });
      }
    }
    if (withLines) {
      for (const line of scene.lines) {
        if (!line.patchKey) continue;
        const h = this.lineHit(scene, line, px, py, lineTol + line.width / 2);
        // (Under a finger every point within its reach goes first.)
        if (!h || h.type !== 'line' || (this.finger && best && (best as Hit).type !== 'line')) continue;
        if (nextOnLine(scene, line, h.u) !== null) consider({ ...h, d: Math.max(0, h.d - line.width / 2) });
      }
      // Another ship's orbit stands for the ship, behind the pilot's own path: a node goes where the two run together.
      if (!best) {
        for (const line of scene.lines) {
          if (line.kind !== 'vesselOrbit') continue;
          const h = this.lineHit(scene, line, px, py, lineTol + line.width / 2);
          if (h) consider({ type: 'vessel', d: Math.max(0, h.d - line.width / 2), id: line.id.slice('vessel:'.length) });
        }
      }
    }
    if (!withBodies) return best;
    // A body that is a small icon in this view is meant itself, not the line that ends in it.
    if (best) {
      const icon = (best as Hit).type === 'line' || (best as Hit).type === 'marker' ? this.bodyAt(scene, px, py, BODY_ICON_MAX_RADIUS_PX * k) : null;
      return icon && ((best as Hit).type === 'line' || icon.d < (best as Hit).d) ? icon : best;
    }
    return this.bodyAt(scene, px, py);
  }

  /** How near to a thing the pointer means it, device px. */
  private reach(scene: MapScene): number {
    return this.finger ? FINGER_REACH_PX * scene.proj.cssScale : HIT_TOLERANCE_PX * scene.proj.pxScale;
  }

  /** The body under the pointer: a small icon by distance, a disc by containment; `largest`: none that is drawn larger. */
  private bodyAt(scene: MapScene, px: number, py: number, largest = Infinity): Hit | null {
    const tol = this.reach(scene);
    let body: Hit | null = null;
    for (const b of scene.bodies) {
      if (!b.front || b.hidden >= 0.5 || b.radiusPx > largest) continue;
      const d = Math.hypot(b.x - px, b.y - py);
      const reach = Math.max(b.radiusPx, tol);
      if (d <= reach && (!body || d - b.radiusPx < body.d)) body = { type: 'body', d: Math.max(0, d - b.radiusPx), id: b.bodyId };
    }
    return body;
  }

  private lineHit(scene: MapScene, line: LineRecord, px: number, py: number, tol: number): Hit | null {
    const v = scene.verts;
    let bestD = Infinity;
    let bestU = 0;
    let bestI = -1;
    let bestT = 0;
    for (let i = line.start; i < line.start + line.count - 1; i++) {
      if (v.seg[i] !== 1) continue;
      const ax = v.sx[i]!;
      const ay = v.sy[i]!;
      const bx = v.sx[i + 1]!;
      const by = v.sy[i + 1]!;
      // cheap reject
      if (Math.min(ax, bx) - tol > px || Math.max(ax, bx) + tol < px || Math.min(ay, by) - tol > py || Math.max(ay, by) + tol < py) continue;
      const t = closestParam2D(px, py, ax, ay, bx, by);
      const d = Math.hypot(px - (ax + (bx - ax) * t), py - (ay + (by - ay) * t));
      if (d < bestD) {
        bestD = d;
        bestI = i;
        bestT = t;
        bestU = v.u[i]! + (v.u[i + 1]! - v.u[i]!) * t;
      }
    }
    if (bestI < 0 || bestD > tol) return null;
    // Occluded parts of a trajectory cannot be clicked.
    const p = {
      x: v.vx[bestI]! + (v.vx[bestI + 1]! - v.vx[bestI]!) * bestT,
      y: v.vy[bestI]! + (v.vy[bestI + 1]! - v.vy[bestI]!) * bestT,
      z: v.vz[bestI]! + (v.vz[bestI + 1]! - v.vz[bestI]!) * bestT,
    };
    if (occlusionWeight(p, scene.occluders, scene.proj.focal, OCCLUSION_FADE_PX * scene.proj.pxScale) >= 0.5) return null;
    return { type: 'line', d: bestD, line, u: bestU };
  }

  /** Closest point on a line to the pointer (no tolerance), for sliding a node along its orbit. */
  private nearestOnLine(scene: MapScene, line: LineRecord, px: number, py: number): number | null {
    const v = scene.verts;
    let bestD = Infinity;
    let bestU: number | null = null;
    for (let i = line.start; i < line.start + line.count - 1; i++) {
      if (v.seg[i] !== 1) continue;
      const ax = v.sx[i]!;
      const ay = v.sy[i]!;
      const bx = v.sx[i + 1]!;
      const by = v.sy[i + 1]!;
      const t = closestParam2D(px, py, ax, ay, bx, by);
      const d = Math.hypot(px - (ax + (bx - ax) * t), py - (ay + (by - ay) * t));
      if (d < bestD) {
        bestD = d;
        bestU = v.u[i]! + (v.u[i + 1]! - v.u[i]!) * t;
      }
    }
    return bestU;
  }

  private startPress(scene: MapScene, hit: Hit | null, pointer: PointerState, px: number, py: number, tMs: number): void {
    const s = scene.snapshot;
    this.slip = this.justAdded;
    this.justAdded = null;
    const told = this.told;
    this.told = hit?.type === 'marker' ? hit.id : null;
    if (!hit) {
      this.pending = { type: 'empty', x: px, y: py, moved: 0 };
      return;
    }
    switch (hit.type) {
      case 'handle': {
        const node = s.nodes.find((n) => n.id === hit.node.loc.node.id);
        if (!node) return;
        this.drag = {
          type: 'handle',
          nodeId: node.id,
          comp: hit.handle.comp,
          sign: hit.handle.sign,
          dirX: hit.handle.dx,
          dirY: hit.handle.dy,
          value: node.dv[hit.handle.comp],
          from: node.dv[hit.handle.comp],
          travel: 0,
          rampSince: null,
          lastMs: tMs,
          handle: hit.handle.name,
        };
        // (The way the pointer came in this frame, it came before the press: a click changes nothing.)
        return;
      }
      case 'node':
        this.selected = hit.node.id;
        this.pending = { type: 'node', nodeId: hit.node.id, x: px, y: py, moved: 0 };
        return;
      case 'line': {
        const ut = nextOnLine(scene, hit.line, hit.u);
        this.pending = ut === null ? { type: 'empty', x: px, y: py, moved: 0 } : { type: 'line', ut, x: px, y: py, moved: 0 };
        return;
      }
      case 'vessel':
      case 'body':
        this.pending = { type: hit.type, id: hit.id, x: px, y: py, moved: 0 };
        return;
      case 'marker':
        this.pending = { type: 'mark', ut: null, x: px, y: py, moved: 0 };
        if (told === hit.id) {
          const m = scene.markers.find((x) => x.id === hit.id);
          if (m && isFlown(scene, m.patchKey.list, m.ut)) this.pending.ut = m.ut;
        }
        return;
    }
  }

  private advancePending(scene: MapScene, pointer: PointerState, px: number, py: number, tMs: number): void {
    const p = this.pending!;
    p.moved = Math.max(p.moved, Math.hypot(px - p.x, py - p.y));
    const slop = (this.finger ? FINGER_SLOP_PX : CLICK_SLOP_PX) * scene.proj.cssScale;
    if (p.type === 'node' && p.moved > slop && (pointer.buttons & 1) !== 0) {
      const node = scene.snapshot.nodes.find((n) => n.id === p.nodeId);
      this.pending = null;
      if (node) {
        this.drag = { type: 'node', nodeId: node.id, lastUt: node.ut, from: node.ut, good: node.ut, end: nextBurn(scene.snapshot, node) };
        this.applyDrag(scene, pointer, px, py, tMs);
      }
      return;
    }
    if (!pointer.released && (pointer.buttons & 1) !== 0) return;
    this.pending = null;
    // (That was a camera drag; or the pointer was taken away without being let go: a second finger came down, or the system took the first.)
    if (p.moved > slop || !pointer.released || !this.commands) return;
    this.took = p.type !== 'body' && p.type !== 'empty';
    const s = scene.snapshot;
    switch (p.type) {
      case 'mark':
      case 'line': {
        if (p.ut !== null && p.ut > s.ut) {
          const id = this.commands.addNode(p.ut);
          if (id) {
            this.commands.setNode(id, { cuts: true });
            this.selectNode(id);
            this.told = null;
          }
          this.justAdded = id || null;
        }
        return;
      }
      case 'body': {
        // Clicking the body being orbited clears the target, any other body becomes it. Deferred by the
        // double-click interval: a double click focuses the body and must leave the target alone.
        const active = s.vessels.find((v) => v.id === s.activeVesselId);
        this.targetSoon(active && active.bodyId === p.id ? null : bodyTarget(p.id), tMs);
        return;
      }
      case 'vessel': {
        // A click on another ship aims at it; the pilot's own and debris are only looked at.
        const v = s.vessels.find((x) => x.id === p.id);
        if (v && v.id !== s.activeVesselId && s.activeVesselId !== null && isShip(v)) this.targetSoon({ kind: 'vessel', id: v.id }, tMs);
        else this.selected = null;
        return;
      }
      case 'empty':
        this.selected = null;
        return;
      case 'node':
        return;
    }
  }

  private targetSoon(ref: TargetRef | null, tMs: number): void {
    const was = this.pendingTarget;
    if (!was || !sameRef(was.ref, ref)) this.pendingTarget = { ref, due: tMs + DOUBLE_CLICK_MS };
  }

  /** The press was none: what it pulled at goes back to where it was. */
  private letGo(): void {
    const d = this.drag;
    if (this.pending?.type === 'mark') this.told = null;
    if (d?.type === 'handle' && d.value !== d.from) this.commands?.setNode(d.nodeId, { dv: { [d.comp]: d.from } });
    if (d?.type === 'node' && d.lastUt !== d.from) this.commands?.setNode(d.nodeId, { ut: d.from });
    this.drag = null;
    this.pending = null;
  }

  private applyDrag(scene: MapScene, pointer: PointerState, px: number, py: number, tMs: number): void {
    const d = this.drag;
    if (!d || !this.commands) return;
    if (d.type === 'handle') {
      const factor = modifierFactor(pointer);
      // Pointer motion in interface px (the gizmo's own scale), so the dragged handle stays under the pointer.
      const toUi = scene.proj.cssScale / scene.proj.pxScale;
      const dx = pointer.dx * toUi;
      const dy = pointer.dy * toUi;
      const along = dx * d.dirX + dy * d.dirY;
      let value = d.value + dragDelta(dx, dy, d.dirX, d.dirY, d.sign, factor);
      d.travel += along;
      const dt = Math.max(0, (tMs - d.lastMs) / 1000);
      d.lastMs = tMs;
      if (Math.abs(d.travel) > HANDLE_TRAVEL_PX) {
        if (d.rampSince === null) d.rampSince = tMs;
        else {
          const held = (tMs - d.rampSince) / 1000;
          const rate = Math.min(RAMP_MAX_RATE, RAMP_START_RATE * Math.pow(2, held / RAMP_DOUBLING_S));
          value += d.sign * Math.sign(d.travel) * rate * dt * factor;
        }
      } else d.rampSince = null;
      if (value !== d.value) {
        d.value = value;
        this.commands.setNode(d.nodeId, { dv: { [d.comp]: value } });
      }
      return;
    }
    const item = scene.nodes.find((n) => n.id === d.nodeId);
    if (!item) {
      // The path ends before that moment, in the air or on the ground: back to where the node was on it.
      d.end = Math.min(d.end, d.lastUt);
      if (d.lastUt !== d.good) this.commands.setNode(d.nodeId, { ut: (d.lastUt = d.good) });
      return;
    }
    d.good = item.loc.node.ut;
    // (No new moment is asked for as the pointer is let go: nobody would look whether the path goes so far.)
    const ut = pointer.released ? null : this.slideTo(scene, item, px, py, d.lastUt);
    if (ut === null || !Number.isFinite(ut) || ut >= d.end) return;
    if (Math.abs(ut - d.lastUt) > 1e-6) {
      d.lastUt = ut;
      this.commands.setNode(d.nodeId, { ut });
    }
  }

  /** When the craft is nearest to the pointer on the way a node may be slid along: that of the coast it lies on, past the node too. */
  private slideTo(scene: MapScene, item: NodeItem, px: number, py: number, lastUt: number): number | null {
    const minUt = scene.snapshot.ut + 1;
    const { patch, key } = item.loc;
    const { period } = patch.conic;
    let best: number | null = null;
    // The line of a coast between two burns ends where the second is lit: beyond it the conic is followed. And of an orbit round a body
    // that moves in this view only the first lap is drawn.
    if (key.list === 'planned' || (period !== null && patch.tEnd - patch.tStart > period && patchLine(scene, key.list, key.index)?.curve === null)) {
      const at = (ut: number): number => {
        const q = this.builder.placeOn(scene, key, ut);
        const p = q && scene.proj.projectRoot(q);
        return p && p.front ? Math.hypot(p.x - px, p.y - py) : Infinity;
      };
      // (A leg without length is the place of a node whose engine is lit before the craft comes into that sphere.)
      const start = patch.tEnd > patch.tStart ? patch.tStart : (scene.snapshot.patches[key.list][key.index - 1]?.tEnd ?? minUt);
      const half = period !== null ? period / 2 : null;
      // (Over the edge of a sphere, but not further along a conic that ends there.)
      const edge = (patch.wouldEnd ?? Infinity) + 60;
      const reach = half !== null ? Math.max(lastUt, start) + half : edge < Infinity ? edge : lastUt + 0.5 * (lastUt - start) + 60;
      best = nearestTime(at, Math.max(minUt, start, half !== null ? lastUt - half : 0), Math.min(edge, reach), lastUt);
    } else {
      // (Over the edge of a sphere the craft goes on along the next line.)
      const patches = scene.snapshot.patches[key.list];
      let least = Infinity;
      for (const i of [key.index, key.index - 1, key.index + 1]) {
        const before = patches[Math.min(i, key.index)];
        const line = patches[i] && (i === key.index || before?.endReason === 'soiEnter' || before?.endReason === 'soiExit') ? patchLine(scene, key.list, i) : null;
        const u = line && this.nearestOnLine(scene, line, px, py);
        const p = line && u !== null ? this.pointAt(scene, line, u) : null;
        const off = p ? Math.hypot(p.x - px, p.y - py) : Infinity;
        if (off >= least - 1) continue;
        least = off;
        best = utOnLine(line!, u!, lastUt);
      }
    }
    // (With the pointer behind the ship the burn waits right before her: where she comes again a lap later is another burn.)
    return best === null ? null : Math.max(best, minUt);
  }

  // ------------------------------------------------------------------------------- draw list

  private nodesByTime(s: SimSnapshot): ManeuverNode[] {
    const out = this.sortedNodes;
    out.length = 0;
    for (const n of s.nodes) out.push(n);
    return out.sort((a, b) => a.ut - b.ut);
  }

  /**
   * Preferred label side of a point on a line: the normal of the line's screen tangent (tx, ty) at it, turned
   * away from body `bodyId`; with no tangent, the direction away from the body. Null when neither is known.
   */
  private labelSide(scene: MapScene, bodyId: string, x: number, y: number, tx: number, ty: number): { x: number; y: number } | null {
    const away = this.outward(scene, bodyId, x, y);
    const tl = Math.sqrt(tx * tx + ty * ty);
    if (!(tl > 0)) return away;
    let nx = -ty / tl;
    let ny = tx / tl;
    if (away && nx * away.x + ny * away.y < 0) {
      nx = -nx;
      ny = -ny;
    }
    this.side.x = nx;
    this.side.y = ny;
    return this.side;
  }

  /** Screen tangent (unnormalised) of patch line `list/index` at time `ut` (its drawn segment there), or 0, 0. */
  private tangentAt(scene: MapScene, list: 'current' | 'planned', index: number, ut: number): void {
    this.tangent.x = 0;
    this.tangent.y = 0;
    const line = patchLine(scene, list, index);
    if (!line || !(line.count > 1)) return;
    const v = scene.verts;
    let lo = line.start;
    let hi = line.start + line.count - 1;
    if (!(v.t[lo]! <= ut && ut <= v.t[hi]!)) return;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (v.t[mid]! <= ut) lo = mid;
      else hi = mid;
    }
    if (v.seg[lo] !== 1) return;
    this.tangent.x = v.sx[hi]! - v.sx[lo]!;
    this.tangent.y = v.sy[hi]! - v.sy[lo]!;
  }

  /** Unit screen direction from the nearest drawn place of body `bodyId` (itself or a ghost) to (x, y), or null. */
  private outward(scene: MapScene, bodyId: string, x: number, y: number): { x: number; y: number } | null {
    let best = Infinity;
    let bx = 0;
    let by = 0;
    for (const b of scene.bodies) {
      if (b.bodyId !== bodyId || !b.front) continue;
      const d = (b.x - x) ** 2 + (b.y - y) ** 2;
      if (d < best) {
        best = d;
        bx = b.x;
        by = b.y;
      }
    }
    if (!(best >= 1) || best === Infinity) return null;
    const l = Math.sqrt(best);
    this.side.x = (x - bx) / l;
    this.side.y = (y - by) / l;
    return this.side;
  }

  private bodyRadiusUi(scene: MapScene, bodyId: string): number {
    for (const b of scene.bodies) if (!b.ghost && b.bodyId === bodyId) return b.radiusPx / scene.proj.pxScale;
    return 0;
  }

  private cssSize(scene: MapScene): [number, number] {
    const k = scene.proj.cssScale;
    return this.sceneCssSize[0] > 0 ? this.sceneCssSize : [scene.proj.width / k, scene.proj.height / k];
  }

  /** The panel's place when its node is off screen: the top-right corner. */
  private dockedPanel(scene: MapScene): { x: number; y: number } {
    if (this.panelDock) return this.panelDock;
    const [w, h] = this.cssSize(scene);
    const [pw, ph] = this.panelSize;
    const x = Math.max(8, w - pw - 16);
    // At the right edge, under whatever of the HUD stands there; where that leaves no room, at the top.
    let y = 24;
    for (let i = 0; i < this.obstacles.length; i++) {
      const o = this.obstacles.find((b) => b.x0 < x + pw && b.x1 > x && b.y0 < y + ph && b.y1 > y);
      if (!o) return { x, y };
      y = o.y1 + 8;
      if (y + ph > h - 8) break;
    }
    return { x, y: 24 };
  }

  /**
   * Where the node panel goes (CSS px): the best of eight places around the node, just outside the gizmo and
   * clamped into the viewport, or the right edge when each of them stands on something. A place is penalised for every drawn line it covers (the trajectory downstream of
   * the node is what changes while the player drags), for covering a handle or the gizmo, other UI or a
   * body's centre, and for lying toward the body; changing sides costs a little, and during a drag the side is
   * kept so the panel does not jump.
   */
  private placePanel(scene: MapScene, sel: NodeItem | undefined, handles: readonly HandleLayout[], obstacles: readonly BlockedRect[]): { x: number; y: number } {
    if (!sel || this.panelDock) {
      this.panelSide = -1;
      return this.dockedPanel(scene);
    }
    const k = scene.proj.cssScale;
    const u = scene.proj.pxScale / k;
    const [W, H] = this.cssSize(scene);
    const [pw, ph] = this.panelSize;
    const nx = sel.x / k;
    const ny = sel.y / k;
    const G = PANEL_GAP_PX * u;
    const D = G * 0.72;
    const raw: [number, number][] = [
      [nx + G, ny - ph / 2],
      [nx - G - pw, ny - ph / 2],
      [nx + D, ny + D],
      [nx + D, ny - D - ph],
      [nx - D - pw, ny + D],
      [nx - D - pw, ny - D - ph],
      [nx - pw / 2, ny + G],
      [nx - pw / 2, ny - G - ph],
    ];
    const aside = this.dockedPanel(scene);
    raw.push([aside.x, aside.y]);
    const body = scene.bodies.find((b) => !b.ghost && b.bodyId === sel.loc.patch.bodyId);
    const bx = body && body.front ? body.x / k : NaN;
    const by = body && body.front ? body.y / k : NaN;
    const toBody = Math.hypot(bx - nx, by - ny);
    let best = Infinity;
    let pick = 0;
    let at: [number, number] = [8, 8];
    const dragging = this.drag !== null && this.panelSide >= 0;
    for (let c = 0; c < raw.length; c++) {
      if (dragging && c !== this.panelSide) continue;
      const x = Math.max(8, Math.min(W - pw - 8, raw[c]![0]));
      const y = Math.max(8, Math.min(H - ph - 8, raw[c]![1]));
      const r: BlockedRect = { x0: x * k, y0: y * k, x1: (x + pw) * k, y1: (y + ph) * k };
      // covered line weight per 14 px cell (the weights below were set for that cell size)
      let score = this.grid.cost(r.x0, r.y0, r.x1, r.y1) * (GRID_CELL_PX / 14) ** 2;
      // the gizmo (a disc around the node) and every handle must stay uncovered
      const cx = Math.max(x, Math.min(nx, x + pw));
      const cy = Math.max(y, Math.min(ny, y + ph));
      const inGizmo = G - 4 * u - Math.hypot(cx - nx, cy - ny);
      if (inGizmo > 0) score += 1e4 + 100 * inGizmo;
      for (const h of handles) {
        const hx = h.x / k;
        const hy = h.y / k;
        const hr = (HANDLE_RADIUS_PX + 4) * u;
        if (hx > x - hr && hx < x + pw + hr && hy > y - hr && hy < y + ph + hr) score += 1e4;
      }
      // (The pilot flies with what stands there: a corner of it costs more than the whole way to the edge.)
      let covered = 0;
      for (const o of obstacles) covered += rectsOverlap(r, o) / (pw * ph * k * k);
      if (covered > 0) score += 1000 + 5000 * covered;
      if (c === raw.length - 1) score += 200;
      // (A body under the panel cannot be seen, nor taken hold of: where the burn leads is one of them.)
      for (const b of scene.bodies) if (b.front && b.hidden < 0.5 && b.x > r.x0 && b.x < r.x1 && b.y > r.y0 && b.y < r.y1) score += 300;
      if (toBody > 1) {
        const ux = x + pw / 2 - nx;
        const uy = y + ph / 2 - ny;
        score += (40 * (ux * (bx - nx) + uy * (by - ny))) / (Math.hypot(ux, uy) * toBody + 1e-9);
      }
      if (c !== this.panelSide) score += 25;
      if (score < best) {
        best = score;
        pick = c;
        at = [x, y];
      }
    }
    this.panelSide = pick;
    return { x: at[0], y: at[1] };
  }

  /** Pooled icon of the draw list being built (valid until the next draw list). */
  private icon(list: IconInstance[], x: number, y: number, hx: number, hy: number, rot: number, shape: IconId, color: Rgba, alpha: number, aux = 0): void {
    const p = this.pool;
    let o = p.icons[p.nIcons];
    if (!o) p.icons.push((o = { x, y, hx, hy, rot, shape, color, alpha, aux }));
    p.nIcons++;
    o.x = x;
    o.y = y;
    o.hx = hx;
    o.hy = hy;
    o.rot = rot;
    o.shape = shape;
    o.color = color;
    o.alpha = alpha;
    o.aux = aux;
    list.push(o);
  }

  private text(list: TextRun[], x: number, y: number, text: string, color: Rgba, alpha: number, tracking = 0): void {
    const p = this.pool;
    let o = p.texts[p.nTexts];
    if (!o) p.texts.push((o = { x, y, text, color, alpha, tracking }));
    p.nTexts++;
    o.x = x;
    o.y = y;
    o.text = text;
    o.color = color;
    o.alpha = alpha;
    o.tracking = tracking;
    list.push(o);
  }

  /** A disc labels keep clear of (pooled); `pair`: an icon a nearby label could be mistaken to belong to. */
  private clear(x: number, y: number, r: number, pair = false): void {
    const p = this.pool;
    let o = p.discs[p.nDiscs];
    if (!o) p.discs.push((o = { x, y, r, pair }));
    p.nDiscs++;
    o.x = x;
    o.y = y;
    o.r = r;
    o.pair = pair;
    p.clearIcons.push(o);
  }

  /**
   * The draw list of a scene. Its arrays and the icon and text objects in them are pooled: a draw list is valid
   * until the next one is built (the renderer uploads it in the same prepare()).
   *
   * Visibility is binary: an icon or label is drawn at full strength while its anchor is in front and not
   * behind a body (hidden < 0.5), otherwise not at all (a selected node keeps its gizmo, an unselected one a
   * dashed ring). Only the lines fade over the 1.5 px limb ramp.
   */
  private buildDrawList(scene: MapScene): DrawList {
    const proj = scene.proj;
    const k = proj.pxScale;
    const tm = this.metrics(k);
    const s = scene.snapshot;
    const pool = this.pool;
    pool.nIcons = 0;
    pool.nTexts = 0;
    pool.nDiscs = 0;
    pool.nBoxes = 0;
    const { dots, icons0: icons, gizmo, top, plates, all, texts0: texts, topTexts } = pool;
    for (const l of [dots, icons, gizmo, top, plates, all]) l.length = 0;
    texts.length = 0;
    topTexts.length = 0;
    const labels = pool.labels;
    labels.length = 0;
    const boxes = pool.boxes;
    boxes.length = 0;
    const clearIcons = pool.clearIcons;
    clearIcons.length = 0;
    const onScreen = (x: number, y: number, front: boolean): boolean => front && proj.onScreen(x, y, 24 * k);
    const padX = PLATE_PAD_X_PX * k;
    const padY = PLATE_PAD_Y_PX * k;
    const bodyTracking = BODY_NAME_TRACKING_PX * k;
    // label widths by text (the strings come from caches, so the same ones recur frame after frame)
    if (this.widthScale !== k || this.widths.size > 1024) {
      this.widths.clear();
      this.widthScale = k;
    }
    const widthOf = (text: string): number => {
      let w = this.widths.get(text);
      if (w === undefined) this.widths.set(text, (w = measureText(tm, text)));
      return w;
    };
    const addLabel = (key: string, ax: number, ay: number, clear: number, lines: string[], priority: number, color: Rgba, style: LabelStyle, nx = 0, ny = 0, shortLines: string[] | null = null): void => {
      if (lines.length === 0) return;
      const tracking = style === 'body' ? bodyTracking : 0;
      let width = 0;
      for (const l of lines) width = Math.max(width, widthOf(l) + tracking * Math.max(0, l.length - 1));
      let alt = 0;
      if (shortLines) for (const l of shortLines) alt = Math.max(alt, widthOf(l) + tracking * Math.max(0, l.length - 1));
      let e = pool.entries[pool.nBoxes];
      if (!e) pool.entries.push((e = { box: { ax, ay, clear, width: 0, height: 0, priority, x: 0, y: 0, placed: false, far: false, nx: 0, ny: 0, key, altWidth: 0, short: false }, lines, shortLines, color, style }));
      pool.nBoxes++;
      const box = e.box;
      box.ax = ax;
      box.ay = ay;
      box.clear = clear;
      box.width = width + 2 * padX;
      box.height = lines.length * tm.lineHeight + 2 * padY;
      box.priority = priority;
      box.placed = false;
      box.far = false;
      box.nx = nx;
      box.ny = ny;
      box.key = key;
      box.altWidth = shortLines ? alt + 2 * padX : 0;
      box.short = false;
      // Among the handles of the selected burn there is no room: what is marked there is told outside of them.
      box.out = selShown && Math.hypot(ax - selX, ay - selY) < HANDLE_DISTANCE_PX * k ? HANDLE_DISTANCE_PX * k : undefined;
      e.lines = lines;
      e.shortLines = shortLines;
      e.color = color;
      e.style = style;
      boxes.push(box);
      labels.push(e);
    };

    // ---- other UI (HUD panels) the map keeps clear of
    const css = proj.cssScale;
    const rects: BlockedRect[] = this.obstacles.map((o) => ({ x0: o.x0 * css, y0: o.y0 * css, x1: o.x1 * css, y1: o.y1 * css }));
    // An anchor under other UI (a body or marker behind the navball or a HUD panel) is covered there: no icon,
    // and no label set beside the panel with a leader pointing into it.
    const nUi = rects.length;
    const underUi = (x: number, y: number): boolean => {
      for (let i = 0; i < nUi; i++) {
        const r = rects[i]!;
        if (x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1) return true;
      }
      return false;
    };
    // ---- where the lines are: labels, the tooltip and the node panel keep off the trajectories
    this.grid.build(scene, GRID_CELL_PX * k);

    // ---- the selected node: gizmo layout, then the node panel placed off it and off the trajectory
    const selNode = this.selected ? s.nodes.find((n) => n.id === this.selected) : undefined;
    const sel = selNode ? scene.nodes.find((n) => n.id === selNode.id) : undefined;
    const selShown = sel !== undefined && onScreen(sel.x, sel.y, sel.front);
    const handles = selShown ? this.handleLayout(sel, scene) : [];
    let panel: BlockedRect | null = null;
    this.panelAt = null;
    if (selNode) {
      const at = this.placePanel(scene, selShown ? sel : undefined, handles, rects);
      this.panelAt = at;
      panel = { x0: at.x * css, y0: at.y * css, x1: (at.x + this.panelSize[0]) * css, y1: (at.y + this.panelSize[1]) * css };
      rects.push(panel);
    }
    const underPanel = (x: number, y: number): boolean => panel !== null && x > panel.x0 && x < panel.x1 && y > panel.y0 && y < panel.y1;
    // Icons the selected node's disc would overlap are left out (their tooltip is unreachable there anyway).
    const selX = selShown ? sel.x : NaN;
    const selY = selShown ? sel.y : NaN;
    const selR = (NODE_RADIUS_PX * 1.1 + 1.5) * k;
    const underSelected = (x: number, y: number, r: number): boolean => selShown && (x - selX) ** 2 + (y - selY) ** 2 < (selR + r) ** 2;

    // ---- point entries: bodies, vessels, markers, unselected nodes (pooled objects, no per-frame strings)
    const pts = pool.pts;
    pts.length = 0;
    pool.nPoints = 0;
    const point = (kind: PointKind, id: string, bodyId: string, x: number, y: number, r: number, shape: IconId, color: Rgba, alpha: number, rank: number, summary: string): PointEntry => {
      let e = pool.points[pool.nPoints];
      if (!e) pool.points.push((e = { kind, id, bodyId, tx: 0, ty: 0, x, y, r, shape, color, alpha, rot: 0, aux: 0, priority: 0, label: NO_LINES, labelColor: COLORS.text, labelStyle: 'plate', clear: 0, cluster: true, reach: 0, rank, debris: false, hushed: false, summary, others: 0, group: null }));
      e.kind = kind;
      e.id = id;
      e.bodyId = bodyId;
      e.tx = 0;
      e.ty = 0;
      e.x = x;
      e.y = y;
      e.r = r;
      e.shape = shape;
      e.color = color;
      e.alpha = alpha;
      e.rot = 0;
      e.aux = 0;
      e.priority = 0;
      e.label = NO_LINES;
      e.labelColor = COLORS.text;
      e.labelStyle = 'plate';
      e.clear = r;
      e.cluster = true;
      e.reach = 0;
      e.rank = rank;
      e.debris = false;
      e.hushed = false;
      e.summary = summary;
      e.others = 0;
      e.group = null;
      return e;
    };
    const commit = (e: PointEntry): void => {
      if (underPanel(e.x, e.y)) return;
      // The player's own craft is never dropped for other UI: its chevron shows at the panel's edge and its label
      // is set clear of the panel. Everything else under a HUD panel is covered there.
      if (!(e.kind === 'v' && e.rank === ACTIVE_RANK) && underUi(e.x, e.y)) return;
      if (e.rank < 1000 && underSelected(e.x, e.y, e.r)) {
        // A marker the selected node's disc would cover moves just clear of it along its own line (it stays in
        // view next to the node, on its trajectory); one without a line there is left out.
        const tl = Math.hypot(e.tx, e.ty);
        if (e.kind !== 'm' || !(tl > 0)) return;
        const ux = e.tx / tl;
        const uy = e.ty / tl;
        const dx = e.x - selX;
        const dy = e.y - selY;
        const along = dx * ux + dy * uy;
        const sgn = along >= 0 ? 1 : -1;
        const R = selR + e.r + k;
        const b = sgn * along;
        const t = -b + Math.sqrt(Math.max(0, b * b - (dx * dx + dy * dy - R * R)));
        e.x += sgn * ux * t;
        e.y += sgn * uy * t;
      }
      pool.nPoints++;
      pts.push(e);
    };
    const oneLine = (text: string): string[] => {
      let l = this.oneLine.get(text);
      if (!l) {
        if (this.oneLine.size > 512) this.oneLine.clear();
        this.oneLine.set(text, (l = [text]));
      }
      return l;
    };
    for (const b of scene.bodies) {
      if (!onScreen(b.x, b.y, b.front) || b.hidden >= 0.5) continue;
      // A body too small to recognise is a shaded disc icon above every line (its own colour, lit from its sun).
      const iconBody = !b.ghost && b.radiusPx < BODY_ICON_MAX_RADIUS_PX * k;
      const named = b.radiusPx < BODY_LABEL_MAX_RADIUS_PX * k;
      if (!iconBody && !named && !b.ghost) continue;
      if (!b.ghost && !b.labelled) {
        // A body this view does not name (bodyOrbits.ts `labelledBodies`: it lies in the picture by its direction
        // alone): its dot, no name, no count; it gathers nothing into a cluster and keeps no label away.
        if (!iconBody) continue;
        const dot = point('b', b.bodyId, b.bodyId, b.x, b.y, Math.max(BODY_ICON_MIN_RADIUS_PX * k, b.radiusPx + 0.75 * k), ICON.bodyDisc, b.tint, 1, 0, b.label);
        dot.rot = Math.atan2(-b.sunY, b.sunX);
        dot.aux = b.star ? 2 : b.sunZ;
        dot.clear = 0;
        dot.cluster = false;
        commit(dot);
        continue;
      }
      const r = iconBody ? Math.max(BODY_ICON_MIN_RADIUS_PX * k, b.radiusPx + 0.75 * k) : b.small ? 6 * k : 0;
      const e = point('b', b.bodyId, b.bodyId, b.x, b.y, r, iconBody ? ICON.bodyDisc : ICON.bodyRing, iconBody ? b.tint : COLORS.ghost, 1, 1000, b.label);
      if (iconBody) {
        // the icon frame's +x points at the sun on screen; aux is the sun's depth component (2 = a star: unshaded)
        e.rot = Math.atan2(-b.sunY, b.sunX);
        e.aux = b.star ? 2 : b.sunZ;
      }
      e.priority = b.ghost ? 9.2 : 9.5;
      if (b.visit) {
        e.label = this.visitLines(b.label, b.visit, s.ut);
        e.labelColor = COLORS.body;
        e.summary = e.label.join('  ');
      } else {
        let name = this.bodyNames.get(b.label);
        if (!name) this.bodyNames.set(b.label, (name = [b.label.toUpperCase()]));
        e.label = name;
        e.labelStyle = 'body';
      }
      e.clear = Math.max(r, b.radiusPx + 2 * k);
      // A body takes part while it is an icon: what sits on it then folds into it instead of hiding it.
      e.cluster = b.radiusPx < BODY_CLUSTER_MAX_RADIUS_PX * k && r > 0;
      // An encounter ghost whose sphere of influence is small on screen is the whole encounter: the markers and
      // nodes inside that circle fold into it ("Moon (encounter) +5", the members in its tooltip).
      if (b.ghost && e.cluster && b.soiPx < ENCOUNTER_SOI_PX * k) e.reach = b.soiPx + 2 * k;
      commit(e);
    }
    // A body off screen (or behind the eye) whose sphere of influence is drawn on screen: a chevron at the frame's
    // edge toward it, with its name, so the arc entering the frame says what it is and where the body lies.
    for (const b of scene.bodies) {
      if (b.ghost || (b.front && proj.onScreen(b.x, b.y, 0))) continue;
      const soi = scene.lines.find((l) => l.kind === 'soi' && l.id.length === 4 + b.bodyId.length && l.id.endsWith(b.bodyId));
      if (!soi || soi.visibleVertices === 0) continue;
      // direction on screen from the frame's centre toward the body (through the eye when it is behind it)
      const vz = b.view.z;
      let dx = b.view.x * (vz < 0 ? 1 : -1);
      let dy = -b.view.y * (vz < 0 ? 1 : -1);
      const dl = Math.hypot(dx, dy);
      if (!(dl > 0)) continue;
      dx /= dl;
      dy /= dl;
      const inset = 16 * k;
      const hw = proj.width / 2 - inset;
      const hh = proj.height / 2 - inset;
      const t = Math.min(Math.abs(dx) > 1e-9 ? hw / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? hh / Math.abs(dy) : Infinity);
      const ex = proj.width / 2 + dx * t;
      const ey = proj.height / 2 + dy * t;
      if (underUi(ex, ey) || underPanel(ex, ey)) continue;
      this.icon(icons, ex, ey, 6.5 * k, 6.5 * k, Math.atan2(dy, dx), ICON.vessel, COLORS.body, 0.9);
      this.clear(ex, ey, 6.5 * k, true);
      let name = this.bodyNames.get(b.label);
      if (!name) this.bodyNames.set(b.label, (name = [b.label.toUpperCase()]));
      addLabel(`edge:${b.bodyId}`, ex, ey, 6.5 * k, name, 9.4, COLORS.body, 'body', -dx, -dy);
    }
    let activeEntry: PointEntry | null = null;
    let activeVessel: VesselItem | null = null;
    const hoveredId = this.hover?.type === 'vessel' ? this.hover.id : null;
    for (const v of scene.vessels) {
      // (Behind a body that is a mere dot the player's own craft is still where that dot is.)
      if (!onScreen(v.x, v.y, v.front) || (v.hidden >= 0.5 && !(v.active && scene.bodies.some((b) => !b.ghost && b.bodyId === v.bodyId && b.radiusPx < BODY_ICON_MAX_RADIUS_PX * k)))) continue;
      if (v.debris) {
        // Debris are dots under the label plates (their orbit is drawn on hover); labels may pass over them.
        const e = point('v', v.vesselId, v.bodyId, v.x, v.y, 3 * k, ICON.debris, COLORS.debris, 1, 0, v.name);
        e.clear = 0;
        e.debris = true;
        commit(e);
        continue;
      }
      const r = (v.active ? 9.5 : 7) * k;
      const e = point('v', v.vesselId, v.bodyId, v.x, v.y, r, ICON.vessel, v.active ? COLORS.vessel : v.target ? COLORS.targetVessel : COLORS.otherVessel, v.active || v.target ? 1 : 0.9, v.active ? ACTIVE_RANK : v.target ? 2 : 1, v.name);
      e.rot = v.dirX === 0 && v.dirY === 0 ? -Math.PI / 2 : Math.atan2(v.dirY, v.dirX);
      e.tx = v.dirX;
      e.ty = v.dirY;
      e.priority = v.active ? 8.5 : v.target ? 8 : 1;
      e.label = oneLine(v.name);
      if (v.target) e.labelColor = labelTint(COLORS.targetVessel);
      if (v.active) {
        e.labelColor = labelTint(COLORS.vessel);
        activeEntry = e;
        activeVessel = v;
      }
      commit(e);
    }
    let vesselApsis: string[] | null = null;
    // A burn at the lowest or highest point of the orbit it makes: that height is told with the node, whose icon covers its mark.
    const nodeApsis = new Map<string, string>();
    for (const m of scene.markers) {
      if (!onScreen(m.x, m.y, m.front) || m.hidden >= 0.5) continue;
      // Apsis and node-line markers of a patch a few pixels across say nothing and bury its body.
      if (m.kind === 'apoapsis' || m.kind === 'periapsis' || m.kind === 'ascendingNode' || m.kind === 'descendingNode') {
        const line = patchLine(scene, m.patchKey.list, m.patchKey.index);
        if (line && line.span < MARKER_MIN_PATCH_PX * k) continue;
      }
      const twin = m.kind === 'impactSurface' || m.kind === 'entrySurface';
      if (twin) {
        // a ground point next to its trajectory marker adds nothing
        const parent = m.parent;
        if (parent && parent.front && parent.hidden < 0.5 && (parent.x - m.x) ** 2 + (parent.y - m.y) ** 2 < (SURFACE_TWIN_MIN_PX * k) ** 2) continue;
      }
      // The apsis the active vessel sits at is not folded into its icon: it is printed as the vessel label's
      // second line (in a near-circular orbit the vessel is often at its periapsis).
      if (activeEntry && activeVessel && (m.kind === 'periapsis' || m.kind === 'apoapsis') && m.patchKey.list === 'current' && m.marker.bodyId === activeVessel.bodyId && m.label.length > 0 && (m.x - activeEntry.x) ** 2 + (m.y - activeEntry.y) ** 2 < (CLUSTER_PX * k) ** 2) {
        if (!vesselApsis) {
          const second = `${m.label[0]}  ${m.label[1] ?? ''}`.trim();
          const key = `${activeVessel.name}\n${second}`;
          vesselApsis = this.vesselLines.get(key) ?? null;
          if (!vesselApsis) {
            if (this.vesselLines.size > 64) this.vesselLines.clear();
            this.vesselLines.set(key, (vesselApsis = [activeVessel.name, second]));
          }
        }
        continue;
      }
      const maker = m.patchKey.list === 'planned' && (m.kind === 'periapsis' || m.kind === 'apoapsis') && m.label.length > 0 ? s.patches.planned[m.patchKey.index]?.afterNodeId : undefined;
      if (maker !== undefined && maker !== this.selected && !nodeApsis.has(maker)) {
        const at = scene.nodes.find((x) => x.id === maker);
        if (at && at.front && (m.x - at.x) ** 2 + (m.y - at.y) ** 2 < (CLUSTER_PX * k) ** 2) {
          nodeApsis.set(maker, m.label[0]!);
          continue;
        }
      }
      const r = (twin ? 5 : m.hushed ? 0.7 * MARKER_RADIUS_PX : MARKER_RADIUS_PX) * k;
      const e = point('m', m.id, m.marker.bodyId, m.x, m.y, r, shapeIcon(m.shape), m.color, m.hushed ? 0.5 : 1, m.priority, m.label[0] ?? m.details[0] ?? m.kind);
      e.priority = m.priority;
      if (!twin) {
        this.tangentAt(scene, m.patchKey.list, m.patchKey.index, m.marker.ut);
        e.tx = this.tangent.x;
        e.ty = this.tangent.y;
      }
      if (m.hushed) e.hushed = true;
      else e.label = m.label;
      e.labelColor = labelTint(m.color);
      commit(e);
    }
    if (activeEntry && vesselApsis) activeEntry.label = vesselApsis;
    const sortedNodes = this.nodesByTime(s);
    const nodeLabel = (n: NodeItem): string[] => {
      const node = n.loc.node;
      const idx = sortedNodes.findIndex((x) => x.id === n.id);
      const c = this.nodeLabels.get(node.id);
      const apsis = nodeApsis.get(node.id);
      if (c && c.node === node && c.ut === s.ut && c.idx === idx && c.apsis === apsis) return c.text;
      const text = [`Node ${idx + 1}  Δv ${formatDv(Math.hypot(node.dv.prograde, node.dv.normal, node.dv.radial))}`, `${formatTimeTo(node.ut - s.ut)}${lapsTo(n.loc, s.ut)}`];
      if (apsis !== undefined) text.push(`then ${apsis}`);
      this.nodeLabels.set(node.id, { node, ut: s.ut, idx, apsis, text });
      if (this.nodeLabels.size > 2 * s.nodes.length + 8) this.nodeLabels.clear();
      return text;
    };
    for (const n of scene.nodes) {
      if (n.id === this.selected || !onScreen(n.x, n.y, n.front)) continue;
      const behind = n.hidden >= 0.5;
      const label = nodeLabel(n);
      const e = point('n', n.id, n.loc.patch.bodyId, n.x, n.y, NODE_SMALL_RADIUS_PX * k, behind ? ICON.nodeHidden : ICON.node, COLORS.node, behind ? 0.6 : 1, 9, label[0]!);
      e.priority = 9;
      this.tangentAt(scene, n.loc.key.list, n.loc.key.index, n.loc.node.ut);
      e.tx = this.tangent.x;
      e.ty = this.tangent.y;
      e.label = label;
      e.labelColor = labelTint(COLORS.node);
      commit(e);
    }

    // ---- clusters: icons closer than CLUSTER_PX collapse into one (a body wins, else the highest priority)
    const n = pts.length;
    if (pool.parent.length < n) {
      pool.parent = new Int32Array(2 * n);
      pool.size = new Int32Array(2 * n);
      pool.rep = new Int32Array(2 * n);
    }
    const parent = pool.parent;
    const size = pool.size;
    const rep = pool.rep;
    for (let i = 0; i < n; i++) {
      parent[i] = i;
      size[i] = 0;
      rep[i] = i;
    }
    const find = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
      return i;
    };
    const reach = CLUSTER_PX * k;
    // positions of the clustering entries, packed (the pair loop runs on typed arrays)
    if (pool.px.length < n) {
      pool.px = new Float64Array(2 * n);
      pool.py = new Float64Array(2 * n);
      pool.pi = new Int32Array(2 * n);
    }
    const qx = pool.px;
    const qy = pool.py;
    const qi = pool.pi;
    if (pool.pr.length < qx.length) {
      pool.pr = new Float64Array(qx.length);
      pool.pb = new Float64Array(qx.length);
      pool.ps = new Float64Array(qx.length);
    }
    // Two icons collapse when their centres are closer than CLUSTER_PX (from the edge of a body icon), or their
    // glyphs would touch (radii plus a pixel), or one is an encounter ghost reaching over the other.
    const qr = pool.pr;
    const qb = pool.pb;
    const qs = pool.ps;
    const touch = k;
    let m = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      if (!p.cluster) continue;
      qx[m] = p.x;
      qy[m] = p.y;
      qi[m] = i;
      qr[m] = p.r;
      qb[m] = p.shape === ICON.bodyDisc ? p.r : 0;
      qs[m] = p.reach;
      m++;
    }
    for (let a = 0; a < m; a++) {
      const ax = qx[a]!;
      const ay = qy[a]!;
      const ra = qr[a]!;
      const ba = qb[a]!;
      const sa = qs[a]!;
      for (let b = a + 1; b < m; b++) {
        const dx = ax - qx[b]!;
        const dy = ay - qy[b]!;
        let lim = reach + ba + qb[b]!;
        const glyphs = ra + qr[b]! + touch;
        if (glyphs > lim) lim = glyphs;
        if (sa > lim) lim = sa;
        const sb = qs[b]!;
        if (sb > lim) lim = sb;
        if (dx * dx + dy * dy < lim * lim) {
          const r0 = find(qi[a]!);
          const r1 = find(qi[b]!);
          if (r0 !== r1) parent[r1] = r0;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      if (!pts[i]!.cluster) continue;
      const r = find(i);
      size[r]!++;
      if (pts[i]!.rank > pts[rep[r]!]!.rank) rep[r] = i;
    }
    // An arrival folded into a cluster (an impact, an atmosphere entry, the lowest point of a pass at another body than the
    // craft's) keeps its label, set beside the cluster's icon, and so do the player's own craft and the target, which the player looks for. (A body
    // drawn where it will be tells the arrival itself.)
    const targetId = scene.vessels.find((v) => v.target)?.vesselId ?? null;
    const craftBodyId = s.vessels.find((v) => v.id === s.activeVesselId)?.bodyId ?? null;
    const keepsLabel = (p: PointEntry, r: PointEntry): boolean =>
      p.kind === 'm' ? p.shape === ICON.impact || p.shape === ICON.entry || (p.shape === ICON.periapsis && p.bodyId !== craftBodyId && r.kind === 'b' && r.shape !== ICON.bodyRing) : p.kind === 'v' && (p.id === targetId || p.id === s.activeVesselId);
    // group objects by root index, reused from list to list (a stamp marks this list's)
    const groups = pool.groups;
    while (groups.length < n) groups.push({ summaries: [], debris: 0, marks: 0, stamp: -1 });
    const stamp = ++pool.stamp;
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      if (!p.cluster) continue;
      const r = find(i);
      if (size[r]! < 2) continue;
      const repI = rep[r]!;
      const g = groups[r]!;
      if (g.stamp !== stamp) {
        g.stamp = stamp;
        g.summaries.length = 0;
        g.summaries.push(pts[repI]!.summary);
        g.debris = 0;
        g.marks = 0;
      }
      if (i !== repI) {
        p.others = -1;
        if (p.debris) g.debris++;
        else g.summaries.push(p.summary);
        if ((p.kind === 'm' && (p.hushed || pts[repI]!.shape === ICON.bodyRing)) || keepsLabel(p, pts[repI]!)) g.marks++;
      }
      p.group = g;
    }
    for (let i = 0; i < n; i++) {
      const g = groups[i]!;
      if (g.stamp === stamp && parent[i] === i) pts[rep[i]!]!.others = size[i]! - 1 - g.debris - g.marks;
    }

    // ---- icons and labels of what is left; a count badge on the upper-right corner of each cluster's icon.
    // What is folded and keeps no label is listed by the cluster's tooltip.
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      if (p.others < 0) {
        const r = pts[rep[find(i)]!]!;
        if (keepsLabel(p, r) && p.label.length > 0) {
          const side = this.labelSide(scene, p.bodyId, p.x, p.y, p.tx, p.ty);
          addLabel(p.id, r.x, r.y, r.clear, p.label, p.priority - 0.5, p.labelColor, p.labelStyle, side ? side.x : 0, side ? side.y : 0);
        }
        continue;
      }
      if (p.r > 0) {
        this.icon(p.debris ? dots : icons, p.x, p.y, p.r, p.r, p.rot, p.shape, p.color, p.alpha, p.aux);
        if (p.debris && p.kind === 'v' && p.id === hoveredId) this.icon(icons, p.x, p.y, 7 * k, 7 * k, 0, ICON.hoverRing, COLORS.hover, 1);
        if (!p.debris) this.clear(p.x, p.y, p.r * 0.95, true);
      }
      if (p.others > 0) {
        const text = BADGES[p.others] ?? `+${p.others}`;
        const w = widthOf(text) + 6 * k;
        const h = tm.lineHeight - 2 * k;
        // On a corner of the icon it counts for (its inner corner 2 px inside the icon's bounding box): the
        // upper-right one unless that covers another icon or other UI, then the corner clearest of them, so the
        // badge is always nearer its own icon than any other.
        const corner = Math.max(p.r, 3 * k);
        let bx = 0;
        let by = 0;
        let bestScore = Infinity;
        for (let c = 0; c < 4; c++) {
          const sx = c === 0 || c === 2 ? 1 : -1;
          const sy = c < 2 ? -1 : 1;
          const x0 = sx > 0 ? p.x + corner - 2 * k : p.x - corner + 2 * k - w;
          const y0 = sy < 0 ? p.y - corner - h + 2 * k : p.y + corner - 2 * k;
          let score = c;
          for (let q = 0; q < n; q++) {
            const o = pts[q]!;
            if (o === p || o.others < 0 || o.debris || !(o.r > 0)) continue;
            const ex = Math.max(x0 - o.x, 0, o.x - (x0 + w));
            const ey = Math.max(y0 - o.y, 0, o.y - (y0 + h));
            if (ex * ex + ey * ey < (o.r + k) ** 2) score += 100;
          }
          for (const o of rects) if (x0 < o.x1 && o.x0 < x0 + w && y0 < o.y1 && o.y0 < y0 + h) score += 100;
          // the selected node's gizmo is drawn later on top: keep off its handles and its disc
          for (const hd of handles) {
            const ex = Math.max(x0 - hd.x, 0, hd.x - (x0 + w));
            const ey = Math.max(y0 - hd.y, 0, hd.y - (y0 + h));
            if (ex * ex + ey * ey < (HANDLE_RADIUS_PX * k + k) ** 2) score += 100;
            // and its arm (points along it, inside the badge grown by a pixel)
            for (let f = 0.15; f < 1; f += 0.1) {
              const ax = selX + (hd.x - selX) * f;
              const ay = selY + (hd.y - selY) * f;
              if (ax > x0 - k && ax < x0 + w + k && ay > y0 - k && ay < y0 + h + k) {
                score += 100;
                break;
              }
            }
          }
          if (selShown) {
            const ex = Math.max(x0 - selX, 0, selX - (x0 + w));
            const ey = Math.max(y0 - selY, 0, selY - (y0 + h));
            if (ex * ex + ey * ey < (selR + k) ** 2) score += 100;
          }
          if (x0 < 0 || y0 < 0 || x0 + w > proj.width || y0 + h > proj.height) score += 50;
          if (score < bestScore) {
            bestScore = score;
            bx = x0;
            by = y0;
          }
          if (bestScore === 0) break; // the upper-right corner is free: no other can be better
        }
        this.icon(icons, bx + w / 2, by + h / 2, w / 2, h / 2, 0, ICON.roundRect, COLORS.tooltipBg, 1);
        this.text(texts, bx + 3 * k, by - 1 * k, text, COLORS.node, 1);
        rects.push({ x0: bx, y0: by, x1: bx + w, y1: by + h });
      }
      const side = p.kind === 'b' ? null : this.labelSide(scene, p.bodyId, p.x, p.y, p.tx, p.ty);
      addLabel(p.id, p.x, p.y, p.clear, p.label, p.priority, p.labelColor, p.labelStyle, side ? side.x : 0, side ? side.y : 0);
    }

    // ---- surface targets, once their body is big enough on screen to place them meaningfully
    for (const t of scene.targets) {
      if (!onScreen(t.x, t.y, t.front) || t.hidden >= 0.5 || underPanel(t.x, t.y) || underUi(t.x, t.y)) continue;
      const rPx = this.bodyRadiusUi(scene, t.target.bodyId);
      if (rPx < TARGET_MIN_BODY_PX) continue;
      const shape = t.shape === 'pin' ? ICON.pin : t.shape === 'pad' ? ICON.pad : ICON.zone;
      const r = (t.shape === 'pin' ? 9 : t.shape === 'pad' ? 6.5 : 3.5) * k;
      // A mark on the ground is drawn on the visible disc or not at all: its whole glyph inside the limb (a zone
      // centre half over black space read as floating beside the planet). The pin's head may stand above it.
      if (t.shape !== 'pin') {
        const body = scene.bodies.find((b) => !b.ghost && b.bodyId === t.target.bodyId);
        if (body && body.front && Math.hypot(t.x - body.x, t.y - body.y) + r > body.radiusPx) continue;
      }
      const y = t.shape === 'pin' ? t.y - 9 * k : t.y;
      this.icon(icons, t.x, y, r, r, 0, shape, t.color, 1);
      this.clear(t.x, y, r * 0.9, true);
      if (rPx >= TARGET_LABEL_BODY_PX || t.target.kind === 'landing') {
        let short = this.shortNames.get(t.target.name);
        if (short === undefined) {
          const s1 = shortSiteName(t.target.name);
          this.shortNames.set(t.target.name, (short = s1 !== t.target.name ? [s1] : null));
        }
        addLabel(t.id, t.x, y, r, oneLine(t.target.name), t.target.kind === 'landing' ? 7 : 1, labelTint(t.color), 'plate', 0, 0, short);
      }
    }

    // ---- the selected node: an interface control, always on top at full strength. That it lies behind a
    // body shows on the node icon alone (a dashed ring).
    if (sel && selShown && selNode) {
      for (const h of handles) {
        const def = HANDLES.find((x) => x.name === h.name)!;
        const len = Math.hypot(h.x - sel.x, h.y - sel.y);
        if (len > (NODE_RADIUS_PX + HANDLE_RADIUS_PX) * k) {
          const r0 = NODE_RADIUS_PX * k;
          const r1 = len - HANDLE_RADIUS_PX * k;
          this.icon(gizmo, sel.x + h.dx * (r0 + r1) * 0.5, sel.y + h.dy * (r0 + r1) * 0.5, (r1 - r0) / 2, (ARM_WIDTH_PX / 2) * k, Math.atan2(h.dy, h.dx), ICON.bar, def.color, ARM_ALPHA);
          // labels keep off the arm too (a chain of small discs along it)
          for (let d = r0 + 6 * k; d < r1; d += 8 * k) this.clear(sel.x + h.dx * d, sel.y + h.dy * d, 3 * k);
        }
      }
      for (const h of handles) {
        const def = HANDLES.find((x) => x.name === h.name)!;
        const hot = (this.hover?.type === 'handle' && this.hover.handle === h.name) || (this.drag?.type === 'handle' && this.drag.handle === h.name);
        this.icon(gizmo, h.x, h.y, HANDLE_RADIUS_PX * (hot ? 1.15 : 1) * k, HANDLE_RADIUS_PX * (hot ? 1.15 : 1) * k, 0, def.icon, def.color, 1);
        this.clear(h.x, h.y, HANDLE_RADIUS_PX * k);
      }
      // (no label: the node panel beside the gizmo names the node and shows its delta-v and time; a label among
      // the arms would only cover the orbit next to the node being edited)
      const r = NODE_RADIUS_PX * 1.1 * k;
      this.icon(gizmo, sel.x, sel.y, r, r, 0, sel.hidden >= 0.5 ? ICON.nodeHidden : ICON.node, COLORS.node, 1);
      this.clear(sel.x, sel.y, r, true);
    }

    // ---- add-maneuver preview where the pointer hovers a trajectory
    const hv = this.hover;
    if (hv?.type === 'line' && this.hoverPos && !this.drag && this.commands) {
      const line = scene.lines.find((l) => l.id === hv.lineId);
      const p = line ? this.pointAt(scene, line, hv.u) : null;
      const ut = line ? nextOnLine(scene, line, hv.u) : null;
      if (line && p && line.patch && ut !== null) {
        const r = NODE_RADIUS_PX * k;
        this.icon(gizmo, p.x, p.y, r, r, 0, ICON.addGhost, COLORS.hover, 0.9);
        this.clear(p.x, p.y, r);
        this.tangentAt(scene, line.patchKey!.list, line.patchKey!.index, ut);
        const side = this.labelSide(scene, line.patch.bodyId, p.x, p.y, this.tangent.x, this.tangent.y);
        addLabel('add-maneuver', p.x, p.y, r, ['Add maneuver', formatTimeTo(ut - s.ut)], 10, COLORS.text, 'plate', side ? side.x : 0, side ? side.y : 0);
      }
    }

    // ---- hover tooltip: in the quadrant around the pointer that covers neither the panel, nor a handle, nor
    // other UI, and keeps its edges off the drawn trajectories; labels then keep clear of it (none is cut through)
    this.tooltip = null;
    const told = this.told && !this.drag ? scene.markers.find((m) => m.id === this.told && m.front) : undefined;
    const tip = told ? [...told.details, ...(told.ut > s.ut && isFlown(scene, told.patchKey.list, told.ut) ? ['Tap again to plan a burn here'] : [])] : this.tooltipLines(scene);
    const tipAt = told ?? this.hoverPos;
    if (tip && tipAt) {
      let tw = 0;
      for (const t of tip) tw = Math.max(tw, measureText(tm, t));
      const width = tw + 16 * k;
      const height = tip.length * tm.lineHeight + 10 * k;
      const off = TOOLTIP_OFFSET_PX * k;
      const hx = tipAt.x;
      const hy = tipAt.y;
      const clearance = TOOLTIP_LINE_CLEARANCE_PX * k;
      let best = Infinity;
      let tx = 0;
      let ty = 0;
      // The four quadrants beside the pointer, then further out (past a gizmo the pointer is inside of).
      for (const reach of [off, off + 40 * k, off + 80 * k]) {
        for (const [cx, cy] of [
          [hx + reach, hy + off],
          [hx - reach - width, hy + off],
          [hx + reach, hy - off - height],
          [hx - reach - width, hy - off - height],
          [hx + off, hy + reach],
          [hx - off - width, hy - reach - height],
        ] as const) {
          const x = Math.round(Math.max(0, Math.min(proj.width - width, cx)));
          const y = Math.round(Math.max(0, Math.min(proj.height - height, cy)));
          const r: BlockedRect = { x0: x, y0: y, x1: x + width, y1: y + height };
          // clamping that moved the box over the pointer counts against it
          let cover = hx > x - 4 * k && hx < x + width + 4 * k && hy > y - 4 * k && hy < y + height + 4 * k ? 1e6 : 0;
          for (const o of rects) cover += rectsOverlap(r, o);
          for (const h of handles) cover += rectsOverlap(r, { x0: h.x - 12 * k, y0: h.y - 12 * k, x1: h.x + 12 * k, y1: h.y + 12 * k });
          // trajectories under the box or within a few pixels of its edges (a border on a line hides the line)
          cover += TOOLTIP_LINE_COST * k * k * this.grid.cost(x - clearance, y - clearance, x + width + clearance, y + height + clearance);
          if (cover < best) {
            best = cover;
            tx = x;
            ty = y;
          }
        }
        if (best === 0) break;
      }
      this.tooltip = { x: tx / css, y: ty / css, width: width / css, height: height / css };
      this.icon(top, tx + width / 2, ty + height / 2, width / 2, height / 2, 0, ICON.roundRect, COLORS.tooltipBg, 1);
      tip.forEach((line, i) => this.text(topTexts, tx + 8 * k, ty + 5 * k + i * tm.lineHeight, line, i === 0 ? COLORS.text : COLORS.textDim, 1));
      rects.push({ x0: tx, y0: ty, x1: tx + width, y1: ty + height });
    }

    // ---- de-clutter: labels keep clear of icons, of each other and of every blocked rectangle, and off the lines
    if (this.labelMemory.size > 512) this.labelMemory.clear();
    declutter(boxes, clearIcons, proj, LABEL_GAP_PX * k, rects, FAR_RING_PX * k, this.grid, this.labelMemory, k);
    const leaderGap = LEADER_GAP_PX * k;
    for (const l of labels) {
      const b = l.box;
      if (!b.placed) continue;
      const body = l.style === 'body';
      // A body name has no visible plate (tracked capitals on the black of space) but a black knockout behind it:
      // a line the placement could not avoid stops at the word instead of striking it through.
      this.icon(plates, b.x + b.width / 2, b.y + b.height / 2, b.width / 2, b.height / 2, 0, ICON.plate, body ? COLORS.knockout : COLORS.plate, 1);
      // A label set away from its icon is tied to it: a leader from the icon's edge to the nearest point of the
      // plate, when the plate is far from the icon or sits diagonally off a small one (only a corner near it:
      // two such labels side by side read crosswise without one).
      const nx = Math.max(b.x, Math.min(b.ax, b.x + b.width));
      const ny = Math.max(b.y, Math.min(b.ay, b.y + b.height));
      const dx = nx - b.ax;
      const dy = ny - b.ay;
      const d = Math.hypot(dx, dy);
      const r0 = b.clear + 1.5 * k;
      const diagonal = nx !== b.ax && ny !== b.ay && b.clear < 20 * k;
      if ((d - b.clear > leaderGap || diagonal) && d > r0 + 2 * k) {
        const ux = dx / d;
        const uy = dy / d;
        this.icon(plates, b.ax + ux * (r0 + d) * 0.5, b.ay + uy * (r0 + d) * 0.5, (d - r0) / 2, (LEADER_WIDTH_PX / 2) * k, Math.atan2(uy, ux), ICON.bar, COLORS.leader, 1);
      }
      const tracking = body ? bodyTracking : 0;
      const shown = b.short && l.shortLines ? l.shortLines : l.lines;
      for (let i = 0; i < shown.length; i++) {
        this.text(texts, b.x + padX, b.y + padY + i * tm.lineHeight, shown[i]!, i === 0 ? l.color : COLORS.textDim, 1, tracking);
      }
    }
    for (const o of dots) all.push(o);
    for (const o of plates) all.push(o);
    for (const o of icons) all.push(o);
    for (const o of gizmo) all.push(o);
    return { scene, icons: [all, top], texts: [texts, topTexts] };
  }

  /** The name of a body the path visits, what happens there and when. */
  private visitLines(name: string, v: GhostBody, ut: number): string[] {
    const key = `${v.id}\n${Math.ceil(v.ut - ut)}\n${v.height ?? ''}\n${v.top ?? ''}\n${v.about}\n${v.ends}`;
    let lines = this.vesselLines.get(key);
    if (!lines) {
      if (this.vesselLines.size > 64) this.vesselLines.clear();
      const what = v.ends === 'impact' ? 'Impact' : v.ends === 'atmosphere' ? 'Into the air' : v.ends === 'orbit' ? (v.height !== null && v.top !== null ? `In orbit, ${formatSpan(v.height, v.top, v.about)} high` : 'In orbit') : v.height !== null ? `Pass at ${v.about ? formatAbout(v.height) : formatDistance(v.height, 'apsis')}` : '';
      // (The body itself, where it is now, bears the same name.)
      const there = `${name} at ${formatTimeTo(v.ut - ut)}`;
      this.vesselLines.set(key, (lines = what ? [there, what] : [there]));
    }
    return lines;
  }

  private pointAt(scene: MapScene, line: LineRecord, u: number): { x: number; y: number } | null {
    const v = scene.verts;
    for (let i = line.start; i < line.start + line.count - 1; i++) {
      const u0 = v.u[i]!;
      const u1 = v.u[i + 1]!;
      if (u >= u0 && u <= u1) {
        const t = u1 > u0 ? (u - u0) / (u1 - u0) : 0;
        const x = v.sx[i]! + (v.sx[i + 1]! - v.sx[i]!) * t;
        const y = v.sy[i]! + (v.sy[i + 1]! - v.sy[i]!) * t;
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      }
    }
    return null;
  }

  /**
   * Tooltip of what the pointer is on. None for the selected node and its handles (the panel shows those
   * values); a list of the members when the element is part of an icon cluster.
   */
  private tooltipLines(scene: MapScene): string[] | null {
    const h = this.hover;
    if (!h) return null;
    const s = scene.snapshot;
    if ((h.type === 'node' || h.type === 'handle') && h.nodeId === this.selected) return null;
    const kind: PointKind | null = h.type === 'marker' ? 'm' : h.type === 'node' ? 'n' : h.type === 'vessel' ? 'v' : h.type === 'body' ? 'b' : null;
    const id = h.type === 'node' || h.type === 'handle' ? h.nodeId : h.type === 'line' ? '' : h.id;
    let cluster: ClusterGroup | null = null;
    if (kind) for (const p of this.pool.pts) if (p.kind === kind && p.id === id) cluster = p.group;
    if (cluster) {
      const lines = [`${cluster.summaries.length + cluster.debris} objects here`, ...cluster.summaries];
      if (cluster.debris > 0) lines.push(`${cluster.debris} debris`);
      return lines;
    }
    if (h.type === 'marker') return scene.markers.find((m) => m.id === h.id)?.details ?? null;
    if (h.type === 'node' || h.type === 'handle') {
      const node = s.nodes.find((n) => n.id === h.nodeId);
      if (!node) return null;
      return [
        'Maneuver node',
        `Prograde ${formatDv(node.dv.prograde)}`,
        `Normal ${formatDv(node.dv.normal)}`,
        `Radial ${formatDv(node.dv.radial)}`,
        `Total ${formatDv(Math.hypot(node.dv.prograde, node.dv.normal, node.dv.radial))}`,
        formatTimeTo(node.ut - s.ut),
        'Click to edit',
      ];
    }
    if (h.type === 'vessel') {
      const v = s.vessels.find((x) => x.id === h.id);
      if (!v) return null;
      const body = this.defs.bodies[v.bodyId];
      // The active vessel's altitude is the altimeter's (`Readouts.altitudeAsl`: above the surface of reference
      // under it, as every altitude the map and the HUD show). The snapshot states no such altitude of another
      // vessel: its height above the body's reference radius stands in, which is the same on a sphere and off by
      // the bulge on an oblate body.
      const alt = v.id === s.activeVesselId ? s.readouts.altitudeAsl : body ? Math.hypot(v.r.x, v.r.y, v.r.z) - body.radius : NaN;
      const title = shipTitle(v, activeVesselOf(s)?.helm.accountId ?? null);
      const aims = s.activeVesselId !== null && v.id !== s.activeVesselId && isShip(v);
      return [title, ...(title === v.helm.callsign ? [`Flies ${v.name}`] : []), `${v.controllable ? 'Vessel' : 'Debris'} around ${body?.name ?? v.bodyId}`, `Altitude ${formatDistance(alt, 'altitude')}`, ...(aims ? [v.id === targetVesselOf(s.readouts) ? 'Your target' : 'Click to target'] : [])];
    }
    return null;
  }
}

function toHover(h: Hit): Hover {
  switch (h.type) {
    case 'handle':
      return { type: 'handle', nodeId: h.node.id, handle: h.handle.name };
    case 'node':
      return { type: 'node', nodeId: h.node.id };
    case 'line':
      return { type: 'line', lineId: h.line.id, u: h.u };
    case 'vessel':
      return { type: 'vessel', id: h.id };
    case 'body':
      return { type: 'body', id: h.id };
    case 'marker':
      return { type: 'marker', id: h.id };
  }
}

function shapeIcon(s: MarkerShape): IconId {
  switch (s) {
    case 'apoapsis':
      return ICON.apoapsis;
    case 'periapsis':
      return ICON.periapsis;
    case 'inclination':
      return ICON.inclination;
    case 'soiEnter':
      return ICON.soiEnter;
    case 'soiExit':
      return ICON.soiExit;
    case 'impact':
      return ICON.impact;
    case 'entry':
      return ICON.entry;
    case 'closest':
      return ICON.closest;
    case 'node':
      return ICON.node;
    case 'surfacePoint':
      return ICON.surfacePoint;
    case 'pin':
      return ICON.pin;
    case 'pad':
      return ICON.pad;
    case 'zone':
      return ICON.zone;
  }
}

/** Two target references name the same thing (a reference is compared by its fields, never taken apart). */
function sameTarget(a: TargetRef | null, b: TargetRef | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'port') return b.kind === 'port' && a.vesselId === b.vesselId && a.portId === b.portId;
  return b.kind === a.kind && a.id === b.id;
}

function sameTime(a: SimSnapshot, b: SimSnapshot): boolean {
  const [x, y] = [a.readouts, b.readouts];
  return a.ut === b.ut && x.nodeBurn?.cuts === y.nodeBurn?.cuts && x.sasEnabled === y.sasEnabled && x.sasMode === y.sasMode && a.revision === b.revision && a.nodes.length === b.nodes.length && a.nodes.every((n, i) => {
    const m = b.nodes[i]!;
    return n.id === m.id && n.ut === m.ut && n.dv.prograde === m.dv.prograde && n.dv.normal === m.dv.normal && n.dv.radial === m.dv.radial;
  }) && a.patches.current.length === b.patches.current.length && a.patches.planned.length === b.patches.planned.length && sameTarget(a.readouts.target?.ref ?? null, b.readouts.target?.ref ?? null);
}

/**
 * Two cameras give the same picture of a scene: pose, field of view and lens shift (`CameraState.lensShift`;
 * absent = [0, 0]). The shift moves the centre of the projection (`Projector.cx` / `cy`), so a view whose only
 * change is its shift is another view: the menu's panel slides the picture aside with nothing else moving.
 */
export function sameCamera(a: CameraState, b: CameraState): boolean {
  return (
    a.positionRoot.x === b.positionRoot.x &&
    a.positionRoot.y === b.positionRoot.y &&
    a.positionRoot.z === b.positionRoot.z &&
    a.qViewToRoot.x === b.qViewToRoot.x &&
    a.qViewToRoot.y === b.qViewToRoot.y &&
    a.qViewToRoot.z === b.qViewToRoot.z &&
    a.qViewToRoot.w === b.qViewToRoot.w &&
    a.fovY === b.fovY &&
    (a.lensShift?.[0] ?? 0) === (b.lensShift?.[0] ?? 0) &&
    (a.lensShift?.[1] ?? 0) === (b.lensShift?.[1] ?? 0)
  );
}
