/**
 * createVesselVisualFeature: draws every vessel of the snapshot (the active vehicle, spent stages, fairing
 * petals, launch clamps, debris) from its PartSnapshot poses and module states through the render core's
 * mesh system.
 *
 *  - One model set per part definition, generated once from data/defs/visuals/parts (generator registry), or from the
 *    part's look in data/defs/things (parts/kit.ts). What there is nothing to draw from is left out of the craft and
 *    named in the page's log, once; everything else of the craft is drawn.
 *  - Articulation comes from each part visual's `pose`: engine gimbal, leg deployment and stroke, fairing
 *    petals (`PartSnapshot.panel`), clamp arms, antennas, lamps, hot nozzle sections, window panes.
 *  - History the snapshot does not carry (nozzle temperature after a burn, soot from firing, frost that
 *    sheds after lift-off, arm retraction) is kept per part and survives staging. A part is known by the part
 *    key of its LINEAGE: the launched craft its craft descends from (`CraftSnapshot.parent`, followed while
 *    the parent is known) and its instance id, which a separation does not change. Two craft of one vehicle,
 *    docked or not, are two lineages: their parts never share state. No id is taken apart.
 *    The state is kept for the parts that are drawn (partHistory.ts): what no vessel of the snapshot and no
 *    vessel still fading out holds is forgotten when the set of drawn parts changes.
 *  - The engines a part carries (their soot stains it) come from the part list (mounts.ts), never from a
 *    vehicle definition.
 *  - A craft whose body and shadow are both out of the picture is not posed (`viewCull.ts`); its lamps and
 *    the state of its parts are kept.
 *  - A craft AT REST on its body (`VesselPose.atRest`) is posed once and placed from that until a part of it
 *    looks different (parts/types.ts `POSED_STATE`), and is a body-fixed shadow caster like a structure. One that
 *    moves is a MOVING caster: it is drawn only into cascades that are captured every frame.
 *  - WHAT STANDS ABOUT AND IS NO VESSEL (`SimSnapshot.standing`) goes the same way, and hundreds may: a thing that is out of
 *    the picture or smaller than a dot costs its pose and a test, all that look alike are posed once between them, and
 *    parts are asked for when the first thing with them can be seen.
 *  - A craft some forty pixels across is ONE model (farModel.ts), made of its own parts in a worker, one for all
 *    the craft of a design in the same pose. Its lit lamps and hot walls are still drawn for themselves, and a
 *    craft that glows with heat keeps its parts.
 *  - Every LOD of a model is a single-LOD model of its own and the feature picks which to draw (lod.ts):
 *    by projected size with hysteresis, and a switch is a quarter-second cross-fade in time, so no part is
 *    left half-dithered because of where the camera happens to stand.
 *  - Shadows are cast by coarser copies of the models: a shadow map cannot show what LOD 0 adds (fasteners,
 *    millimetre steps), so the cascades with fine texels draw every part's LOD 1 and the coarse ones its
 *    LOD 2, whatever LOD the camera sees. That keeps the shadow passes to a fraction of the stack's triangles.
 *  - A vessel that the simulation removes as expired is dither-faded over a second instead of popping. A
 *    vessel that docked is not: the vessel that absorbed it draws its parts from that snapshot on.
 */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { FrameContext, ModelData, RenderContext, RenderFeature, ShadowCascadeView } from '@/core/contracts/render';
import type { CraftSnapshot, ModuleState, PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { observeFrame, rebaseHeldAt } from '@/core/access/frameAccess';
import { presentableVehicles } from '@/core/access/presentable';
import { craftIdOf, partKeyOf } from '@/core/access/snapshotAccess';
import { inZone, present } from '@/core/form/zones';
import { FrameEpochTracker, rebasePoint, rebaseVelocity } from '@/core/math/frame';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import type { InstanceLook, MeshBatch, ModelHandle } from '@/render/core';
import { coreOf, type TemporalFeature } from '@/render/core/coreApi';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { CASCADE_RADII } from '@/render/core/shadows/cascadeMath';
import type { FarItem, Tint } from './farModel';
import { composeItem, newItemPose, newItemState, rowsMul, stoodBefore, type ItemState, type PosePair } from './instancePose';
import { DEFAULT_LOD_PIXELS, LodSelector, newLodState, type LodState } from './lod';
import { registerCoarseTextures } from './materials';
import { hollowPart, type BuiltModels } from './modelBuild';
import { sharedModelSource, type ModelSource } from './modelSource';
import { engineMounts } from './mounts';
import { nozzleEquilibrium, stepNozzleTemp } from './nozzleHeat';
import { PartHistory } from './partHistory';
import { canBeDrawn } from './parts';
import { channelsAlike, NEUTRAL_ANIM, posedAlike, type PartAnim, type PartModel, type PartVisual, type PoseInput, type PoseOpts, type PoseSink } from './parts/types';
import { ViewCull } from './viewCull';

export interface VesselVisualOptions {
  /**
   * Draw the opaque outer panes of capsule windows while the camera is outside that vessel (default true).
   * Set false when a cockpit feature shows its interior through its own transparent glazing from outside.
   */
  exteriorGlass?: boolean;
  /**
   * TEST ONLY (`&norebase=ghosts`): do NOT read the ghosts'
   * held positions in the new frame when the origin of ROOT positions is replaced. Default false.
   */
  debugNoGhostRebase?: boolean;
  /** The livery of a craft: linear rgb over its paint, and how much of it (absent or null: the materials' own colours). */
  livery?: (craft: CraftSnapshot) => Tint | null;
  /** Seconds a removed (expired) vessel takes to fade out (default 1.2). */
  fadeSeconds?: number;
  /**
   * Where the parts' geometry is built (modelSource.ts). Default: the page's worker, shared with the site
   * feature (`sharedModelSource`); a unit test or a headless count passes `directModelSource(defs)`.
   */
  models?: ModelSource;
}

export interface VesselVisualStats {
  vessels: number;
  /** Vessels of the last frame that were not posed: neither they nor their shadow can be in the picture. */
  culled: number;
  /** Things that stand about, and those of them that are drawn. */
  standing: number;
  standingDrawn: number;
  /** Vessels and things drawn as one far model, and those at rest placed from the items posed before. */
  far: number;
  resting: number;
  instances: number;
  /** Triangles submitted to the G-buffer / to shadow cascades in the last frame. */
  triangles: number;
  shadowTriangles: number;
  ghosts: number;
  lights: number;
  /**
   * Items drawn with partial (dithered) coverage in the last frame: LOD cross-fades in progress and vessels
   * fading out. 0 whenever the camera and the vessels have been still for a moment.
   */
  fading: number;
  /** CPU time of the last instance update, ms. */
  updateMs: number;
  /** Vessels of the last frame of which nothing can be drawn (`status()` says which parts are missing). */
  notShown: number;
  /**
   * Vessels of the last frame that were not drawn YET: the geometry of one of their parts is still on its way
   * (a craft appears with all of it that can be drawn), and the parts that are on their way for vessels now. The feature
   * is not idle while there are any. (Not what stands about: a launch waits for these numbers.)
   */
  waiting: number;
  building: number;
}

export interface VesselVisualFeature extends RenderFeature, TemporalFeature {
  readonly stats: VesselVisualStats;
  /** The parts the feature was given and does not draw, by vehicle. Each is also named in the page's log, once. */
  status(): VesselVisualStatus;
  /** Where the ghosts of the last frame were drawn (vessels that left the snapshot and fade out), camera-relative, m. For tests. */
  ghostPlacements(): { vesselId: string; originRelCam: Vec3 }[];
  /** The generated visual of a part definition (undefined until its geometry is in: a vessel with it was in the scene, or `askTextures`). */
  partVisual(defId: string): PartVisual | undefined;
  /**
   * Ask AHEAD for every part of a vehicle (`vehicleId`), or of every vehicle the menu offers (no
   * argument) - ITS GEOMETRY AND ITS TEXTURES: for a host that knows a craft is about to be shown, or that
   * lets them arrive behind its menu. Without it a part is asked for when the first vessel with the part is in
   * the scene (nothing is generated at the feature's start: the menu's orbit shows no craft). The geometry is
   * built in a worker and written a part a frame; a vessel is drawn when every part of it is in, and the
   * feature is not idle until what was asked for is in (`isIdle`). Resolves when all of it can be seen: the geometry in
   * and every map on screen, as its reduced copy where it has one (or reported as not to be had).
   */
  askTextures(vehicleId?: string): Promise<void>;
  /**
   * Presentation state of one part (labs and tests set it to show a history without waiting): the part
   * `instanceId` of the craft `craftId` (`CraftSnapshot.id`, `PartSnapshot.craftId`; in a snapshot without
   * craft blocks the vessel's id). A piece that left the craft shares the state of the part it was: its craft
   * is resolved through its line of descent, from the frames the feature drew or from the last snapshot it was
   * given. State asked for a part that no vessel of the snapshot holds (a craft no snapshot has shown yet
   * included) is dropped again in the next frame.
   */
  anim(craftId: string, instanceId: string): PartAnim;
}

/** The models of one part visual: what the camera sees, and the two shadow casters of each model. */
interface PartModels {
  visual: PartVisual;
  /** Every LOD of each model as a single-LOD model (index = LOD). */
  lods: Record<string, ModelHandle[]>;
  /** Switch sizes of each model (projected diameter, px); one more than there are switches: nothing is drawn below the last. */
  lodPixels: Record<string, readonly number[]>;
  /** The models drawn into the fine and into the coarse shadow cascades: LOD 1 and the last LOD. */
  fineCasters: Record<string, ModelHandle>;
  coarseCasters: Record<string, ModelHandle>;
  /** The textures of the part's materials have been asked for (a vessel with this part is in the scene): when each is seen. */
  texturesSeen: Promise<unknown> | null;
  /** They were asked for what stands about, and nobody waits for them. */
  behind: boolean;
}

/** A part whose geometry is on its way. */
interface BuildingPart {
  visual: PartVisual | null;
  built: BuiltModels | null;
  /** The models whose buffers are written. */
  done: Omit<PartModels, 'visual' | 'texturesSeen' | 'behind'>;
  /** Its textures are to be asked for when it is in. */
  textures: boolean;
  /** Only what stands about has asked for it. */
  behind: boolean;
  /** It is in, or could not be built. */
  over: Promise<void>;
  end(): void;
}

/**
 * Shadow cascades with texels up to this size (m) are drawn from the parts' LOD 1 (the 12 m and 60 m
 * cascades, 1 to 6 cm texels), coarser ones from LOD 2 (0.3 m texels and up).
 */
const FINE_CASTER_TEXEL = 0.1;
/** Nothing further than this from the line of sunlight through the eye casts into those cascades, m (the corner of the largest, and its drift). */
const FINE_CASTER_REACH = CASCADE_RADII[1]! * 1.6;

/** One step of writing models into buffers ends after this, ms: a jet is some two hundred meshes. */
const WRITE_MS = 2;

/** A craft whose parts were not asked for yet is not begun while it is smaller than this, px. */
const BEGIN_PIXELS = 2;
/**
 * What stands about comes in behind the first picture of a flight, which waits for the craft that is flown and not for a ship on
 * the horizon: parts are asked for it when every craft is in and the picture has then been whole for this many frames, or after this
 * long, s (a picture over which the ground streams by is never whole; a dive to a pad is over by then).
 */
const WHOLE_FRAMES = 20;
const WAIT_AT_MOST = 20;
/** Projected diameter under which a craft is its far model, px. */
const FAR_PIXELS: readonly number[] = [36];
/** The far model is made ready from this much above the switch, so that it is there when it is due. */
const FAR_AHEAD = 1.5;
/** Frames between two looks at whether a craft drawn far still is what its far model shows. */
const FAR_CHECK_FRAMES = 32;
/** Craft posed in one frame to find the far model that shows them: the others are looked at in the frames after. */
const FAR_POSES_A_FRAME = 4;
/** Far models kept: beyond this the one unused for longest goes. */
const FAR_MODELS = 64;
/** Whoever steers has the eye within this of the station's, m: some do so in the open behind a pane. */
const SEATED = 0.4;
/** Whoever leans into a window is still in the room behind it, m. */
const LEAN = 0.15;
/** A part hotter than this glows for itself, K (the mesh shader adds the glow from 500 K up). */
const GLOW_TEMPERATURE = 500;

/** A craft out of the picture by less than this is still posed, m: a lamp near it may throw its shadow into the picture. */
const FOREIGN_SPOT_REACH = 100;
/** How far under a craft's level its shadow can still land, m, and the sine of the sun's elevation (3 degrees) under which its length is unbounded. */
const SHADOW_DROP = 500;
const LOW_SUN_SIN = 0.052;
/** A craft's bounds hold its parts as they were posed first; what unfolds later stays within this factor. */
const BOUNDS_SLACK = 1.3;

interface PartEntry {
  /** The part of the snapshot this entry draws: its craft and its instance id within that craft. */
  craftId: string;
  instanceId: string;
  def: PartDef;
  models: PartModels;
  visual: PartVisual;
  anim: PartAnim;
  /** What is kept of each item the pose emits, in emit order. */
  lodStates: ItemState[];
  /** Anim states of the engines mounted on this part (their soot stains it). */
  engineAnims: PartAnim[];
  panel: number | null;
  input: PoseInput;
  seen: boolean;
  /** The part of this frame's snapshot (null: the vessel no longer states it). */
  part: PartSnapshot | null;
  tint: Tint | null;
  /** The part poses something that shines or glows by itself: drawn beside the far model. */
  shines: boolean;
}

/** A posed item of a craft at rest: where it is in the vessel and what it looks like. */
interface RestItem {
  entry: PartEntry;
  model: string;
  state: ItemState;
  /** Model -> vessel, 3x4 row by row, and the largest scale in it. */
  rows: Float64Array;
  scale: number;
  opts: PoseOpts;
}

/** What a craft was posed from: while its parts are like this, what was made of the pose shows it. */
interface PosedFrom {
  glass: boolean;
  parts: { modules: PoseInput['modules']; channels: readonly number[]; pos: Vec3; rot: Quat; anim: PartAnim; tint: Tint | null }[];
}

/** The items of a craft at rest. */
interface Rest {
  items: RestItem[];
  from: PosedFrom;
}

/** A far model, one for all the craft that are the same thing in the same pose. */
interface FarModel {
  handle: ModelHandle | null;
  built: ModelData | null;
  usedAt: number;
  /** Only what stands about has asked for it. */
  behind: boolean;
}

/** What of a vessel its parts are drawn from. */
type DrawnVessel = Pick<VesselSnapshot, 'vehicleId' | 'situation'> & { crafts: readonly CraftSnapshot[]; parts: readonly PartSnapshot[] };

interface VesselPlan {
  key: string;
  entries: PartEntry[];
  /** False for a vessel nothing of which can be drawn. */
  shown: boolean;
  /** A sphere round the craft: its centre from its first part, vessel axes (a centre of mass that moves moves neither). */
  centre: Vec3;
  radius: number;
  /** One livery for the whole vessel; null when it has none, or when its craft do not share one (then each part's own). */
  tint: Tint | null;
  mixedTint: boolean;
  culled: boolean;
  rest: Rest | null;
  /** `model` is drawn; `next` shows the craft as it was at `from` and takes its place when it is written. */
  far: { model: FarModel | null; next: FarModel | null; from: PosedFrom | null; lod: LodState; checkAt: number };
}

/** What is kept of one thing that stands about: the levels of detail it is drawn at. How it is posed is its kind's plan. */
interface StandingLevels {
  far: LodState;
  /** The items of `of`, each with a level of its own. */
  items: RestItem[];
  of: Rest | null;
}

/** What the feature was given and does not draw (`VesselVisualFeature.status`). */
export interface VesselVisualStatus {
  /** The vehicle of the craft that holds them (`CraftSnapshot.vehicleId`), once, with the parts it is drawn without. */
  missing: { vehicleId: string; parts: string[] }[];
}

interface Ghost {
  vessel: VesselSnapshot;
  plan: VesselPlan;
  ut0: number;
  t0: number;
}

/**
 * The petal of a fairing that a part of fairing debris is (the simulation gives each petal a vessel of its
 * own): the sector the snapshot states, `PartSnapshot.panel`. null for a whole part.
 */
export function fairingPanelOf(part: PartSnapshot): number | null {
  return part.panel?.index ?? null;
}

/**
 * The vessels of the previous snapshot that this one no longer holds and that are shown fading out where they
 * were. Not a vessel that was destroyed (impact, burn-up: it vanishes in its own fireball), and not a vessel
 * that docked: the vessel that absorbed it (`docked.absorbedVesselId`) holds every one of its parts from this
 * snapshot on, so a fading copy would be the absorbed vessel drawn twice in the same place.
 */
export function departedVessels(prev: SimSnapshot, snapshot: SimSnapshot): VesselSnapshot[] {
  const now = new Set(snapshot.vessels.map((v) => v.id));
  // A hard dock may leave BOTH vessels of the pair out of the new snapshot (the merged vessel is a new one, or the
  // base vessel's id goes with the absorbed one's): every vessel whose parts the merged vessel of a docking (the
  // vessel its event names) holds is drawn there from now on, whatever else the event names
  // (B15).
  const merged = new Set<string>();
  for (const ev of snapshot.events) if (ev.type === 'docked') merged.add(ev.vesselId);
  let held: Set<string> | null = null;
  const heldNow = (v: VesselSnapshot): boolean => {
    if (merged.size === 0 || v.parts.length === 0) return false;
    if (!held) {
      held = new Set();
      for (const w of snapshot.vessels) if (merged.has(w.id)) for (const p of w.parts) held.add(partKeyOf(w, p));
    }
    return v.parts.some((p) => held!.has(partKeyOf(v, p)));
  };
  // A craft STANDING ON THE GROUND that leaves the snapshot while a vessel new to it stands where it stood is
  // REPLACED, not expired (the menu's display craft changed on its pad: each craft its own vessel id): its successor
  // is drawn there from this frame on, and a fading copy would be two craft in one place for a second (fleet-pads
  // builder 4: the Albatross dithered round the Egret on the turntable). Vessels in flight keep their fade.
  const before = new Set(prev.vessels.map((v) => v.id));
  const newcomers = snapshot.vessels.filter((w) => !before.has(w.id));
  const replaced = (v: VesselSnapshot): boolean =>
    (v.situation === 'prelaunch' || v.situation === 'landed') && newcomers.some((w) => w.bodyId === v.bodyId && v3.dist(w.r, v.r) <= Math.max(v.boundingRadius, w.boundingRadius));
  const out: VesselSnapshot[] = [];
  for (const v of prev.vessels) {
    if (now.has(v.id)) continue;
    const destroyed = snapshot.events.some((ev) => ev.type === 'vesselRemoved' && ev.vesselId === v.id && (ev.reason === 'impact' || ev.reason === 'burnedUp'));
    const absorbed = snapshot.events.some((ev) => ev.type === 'docked' && ev.absorbedVesselId === v.id);
    if (!destroyed && !absorbed && !heldNow(v) && !replaced(v)) out.push(v);
  }
  return out;
}

/** A state eased towards its target at a constant rate: there after `seconds`; `dt` the time since the frame before. */
function ease(cur: number, target: number, seconds: number, dt: number): number {
  if (dt <= 0 || cur === target) return cur;
  const step = dt / seconds;
  return target > cur ? Math.min(target, cur + step) : Math.max(target, cur - step);
}

/** Whether a part is where it was in its vessel, to within what shows (a millimetre; as much at the end of a ten-metre part). */
const samePlace = (p: Vec3, q: Vec3, a: Quat, b: Quat): boolean =>
  Math.abs(p.x - q.x) < 1e-3 && Math.abs(p.y - q.y) < 1e-3 && Math.abs(p.z - q.z) < 1e-3 && Math.abs(a.x - b.x) < 5e-5 && Math.abs(a.y - b.y) < 5e-5 && Math.abs(a.z - b.z) < 5e-5 && Math.abs(a.w - b.w) < 5e-5;

/** Whether two presentation states pose and look the same (a wall that cools by less than a kelvin does). */
const sameAnim = (a: PartAnim, b: PartAnim): boolean =>
  Math.abs(a.nozzleTemp - b.nozzleTemp) < 1 && Math.abs(a.soot - b.soot) < 0.002 && Math.abs(a.frost - b.frost) < 0.002 && a.clamp === b.clamp && a.antenna === b.antenna && a.lamp === b.lamp;

const sameTint = (a: Tint | null, b: Tint | null): boolean => a === b || (a !== null && b !== null && a.every((c, i) => c === b[i]));

const largest = (s: PoseOpts['scale']): number => (s ? Math.max(Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2])) : 1);

/** A LOD of a model by itself, with the materials it is made of and no other. */
function lodOf(model: PartModel, i: number): ModelData {
  const mesh = model.lods[i]!;
  const used = [...new Set(mesh.groups.map((g) => g.material))];
  return { name: `${model.name}.lod${i}`, lods: [{ ...mesh, groups: mesh.groups.map((g) => ({ ...g, material: used.indexOf(g.material) })) }], materials: used.map((m) => model.materials[m]!) };
}

const NO_OPTS: PoseOpts = {};
const NOWHERE: Vec3 = { x: Infinity, y: 0, z: 0 };

/** A point in the axes that turn with a body: the ground under it runs through ROOT from one snapshot to the next. */
function onBody(s: SimSnapshot, bodyId: string | null, p: Vec3): Vec3 | null {
  const b = s.bodies.find((x) => x.id === bodyId);
  return b ? quat.rotateInv(b.qFixedToRoot, v3.sub(p, b.rRoot)) : null;
}
/** The vessel in its own axes: an item composed with it is where it is in the vessel. */
const AT_VESSEL: PosePair = { originRelCam: v3.zero(), q: { x: 0, y: 0, z: 0, w: 1 }, prevOriginRelCam: v3.zero(), prevQ: { x: 0, y: 0, z: 0, w: 1 } };

export function createVesselVisualFeature(options: VesselVisualOptions = {}): VesselVisualFeature {
  const exteriorGlass = options.exteriorGlass ?? true;
  const fadeSeconds = options.fadeSeconds ?? 1.2;

  let ctx: RenderContext;
  let defs: DefLibrary;
  let batch: MeshBatch;
  /** Shadow casters for the fine and for the coarse every-frame cascades (never drawn into the G-buffer). */
  let fineBatch: MeshBatch;
  let coarseBatch: MeshBatch;
  const visuals = new Map<string, PartModels>();
  /** Where the parts' geometry is built (VesselVisualOptions.models; the page's shared worker from `init` on). */
  let source: ModelSource;
  /**
   * The parts that were asked for and are not in yet, in the order asked. Each takes two steps of the page's
   * main thread (ModelSource.step: one a frame for the dear ones): the generator run WITHOUT ITS GEOMETRY for
   * the part's functions (`visual`), and, once the worker's arrays are in (`built`), its models' buffers.
   */
  const building = new Map<string, BuildingPart>();
  /** Parts whose geometry could not be built (reported once): a craft is drawn without them. */
  const unbuilt = new Set<string>();
  /** The state of the parts that are drawn, each filed under its lineage key. */
  const history = new PartHistory();
  /**
   * Set when the parts that are drawn may have changed (a plan was built or dropped) and when state was asked
   * for by ids: the history is pruned at the end of that frame, and in no other.
   */
  let pruneDue = false;
  /** The snapshot of the last frame, null before the first: `anim` resolves a craft it has not drawn against it. */
  let latest: SimSnapshot | null = null;
  const plans = new Map<string, VesselPlan>();
  /** The plans of the things that stand about, by vehicle: all of one vehicle look the same. */
  const kinds = new Map<string, VesselPlan>();
  let levels = new Map<string, StandingLevels>();
  /** For how many frames the picture of the flight of `craft` has been whole, and since when what stands about waits for that. */
  const first = { craft: null as string | null, whole: 0, since: 0, over: false };
  /** A thing that stands in the picture is not drawn yet, or not yet as its far model. */
  let behind = false;
  /** The far models, by what they show; those whose arrays are on their way or not written yet (`farDue`). */
  const farModels = new Map<string, FarModel>();
  const farDue = new Set<FarModel>();
  /** Craft that may still be posed this frame to find their far model, and whether one with none was left for the next. */
  let farPoses = 0;
  let farPutOff = false;
  const viewCull = new ViewCull();
  /** What craft are drawn without: parts by vehicle (status()). */
  const missing = new Map<string, Set<string>>();
  let ghosts: Ghost[] = [];
  /** Where each ghost of the last frame was drawn (ghostPlacements). */
  const ghostPlaces: { vesselId: string; originRelCam: Vec3 }[] = [];
  /** The epoch of the ROOT frame the ghosts' positions and velocities are held in. */
  const frameEpochs = new FrameEpochTracker();
  let lastUt = Number.NaN;
  /**
   * The universe's seconds since the frame before, whole (the other states take at most an hour of them a frame):
   * a nozzle's heat follows its law over every second that passed, at x1, under physics warp or on rails alike.
   */
  let elapsed = 0;
  const stats: VesselVisualStats = {
    vessels: 0,
    culled: 0,
    standing: 0,
    standingDrawn: 0,
    far: 0,
    resting: 0,
    instances: 0,
    triangles: 0,
    shadowTriangles: 0,
    ghosts: 0,
    lights: 0,
    fading: 0,
    updateMs: 0,
    notShown: 0,
    waiting: 0,
    building: 0,
  };

  /**
   * The models of a part that can be drawn, or null while its geometry is on its way (asked for here, once) or
   * could not be built. NOTHING IS GENERATED ON THE SPOT: the arrays are the worker's (modelBuild.ts), the
   * part's functions come from the generator run without its geometry, a step of a later frame (`stepBuilding`).
   */
  const visualOf = (defId: string, forStanding = false): PartModels | null => {
    const hit = visuals.get(defId);
    if (hit) return hit;
    const known = building.get(defId);
    if (known && !forStanding) known.behind = false;
    if (known || unbuilt.has(defId)) return null;
    let over: () => void = () => undefined;
    const part: BuildingPart = { visual: null, built: null, done: { lods: {}, lodPixels: {}, fineCasters: {}, coarseCasters: {} }, textures: false, behind: forStanding, over: new Promise((resolve) => (over = resolve)), end: () => over() };
    building.set(defId, part);
    source.build({ kind: 'part', defId }).then(
      (models) => {
        part.built = models;
      },
      (e: unknown) => failed(defId, e),
    );
    return null;
  };

  const failed = (defId: string, e: unknown): void => {
    const part = building.get(defId);
    if (!part) return;
    building.delete(defId);
    unbuilt.add(defId);
    part.end();
    coreOf(ctx).reportError(`vehicle: part "${defId}": ${e instanceof Error ? e.message : String(e)}`);
  };

  /**
   * Once a frame: the next steps of the parts on their way, in the frame's share of the page's main thread
   * (ModelSource.step). First every part's functions (they wait for nobody), then, part by part as the
   * worker's arrays arrive, the models' buffers, some a step - with the last of which the part is in.
   */
  const stepBuilding = (frameIndex: number): void => {
    const inOrder = [...building].sort(([, a], [, b]) => +a.behind - +b.behind);
    for (const [defId, part] of inOrder) {
      if (part.visual) continue;
      if (!source.step(frameIndex, () => {
        try {
          part.visual = hollowPart(defs, defId);
        } catch (e) {
          failed(defId, e);
        }
      })) return;
    }
    for (const [defId, part] of inOrder) {
      const built = part.built;
      const hollow = part.visual;
      if (!built || !hollow) continue;
      const { done } = part;
      const left = Object.entries(built).filter(([name]) => !done.lods[name]);
      const write = (): void => {
        const from = performance.now();
        do {
          const [name, model] = left.shift()!;
          const list = model.lods.map((_, i) => coreOf(ctx).meshes.createModel(lodOf(model, i)));
          const [fine, coarse] = model.casters ?? [Math.min(1, list.length - 1), list.length - 1];
          done.lods[name] = list;
          done.lodPixels[name] = [...(model.lodPixels ?? DEFAULT_LOD_PIXELS).slice(0, list.length - 1), model.leastPixels ?? 0];
          done.fineCasters[name] = list[fine]!;
          done.coarseCasters[name] = list[coarse]!;
        } while (left.length > 0 && performance.now() - from < WRITE_MS);
      };
      while (left.length > 0) if (!source.step(frameIndex, write)) return;
      // (The part's visual whole again: the functions of the hollow run with the models of the worker's.)
      hollow.models = built;
      const entry: PartModels = { visual: hollow, ...done, texturesSeen: null, behind: false };
      visuals.set(defId, entry);
      building.delete(defId);
      if (part.textures) void askTextures(entry, part.behind);
      part.end();
    }
  };

  /** A craft is drawn without this part: said once a vehicle and part. */
  const without = (vessel: DrawnVessel, part: PartSnapshot): void => {
    const vehicleId = vessel.crafts.find((c) => c.id === part.craftId)?.vehicleId ?? vessel.vehicleId;
    let noted = missing.get(vehicleId);
    if (!noted) missing.set(vehicleId, (noted = new Set()));
    if (noted.has(part.def)) return;
    noted.add(part.def);
    console.warn(`vehicle: "${vehicleId}" is drawn without its part "${part.def}": ${unbuilt.has(part.def) ? 'it could not be built' : defs.parts[part.def] ? 'it has neither a visual nor a form' : 'there is no such part'}`);
  };

  /**
   * A vessel with this part is in the scene: the textures of EVERY model of the part are asked for, also of the
   * models that only a later pose draws (a charred shield, a crushed pad, a lamp), so that none of them starts
   * to arrive in the middle of a flight. The models themselves are generated at the feature's start; their
   * textures are not (the menu shows no craft and asks for none).
   */
  const askTextures = (models: PartModels, forStanding = false): Promise<unknown> => {
    // (What nobody waits for is asked for again when a craft has the part.)
    if (!models.texturesSeen || (models.behind && !forStanding)) {
      models.behind = forStanding;
      models.texturesSeen = Promise.all(Object.values(models.lods).flatMap((list) => list.map((h) => h.requestTextures(forStanding))));
    }
    return models.texturesSeen;
  };

  /** Changes when the part list of a vessel changes: its length and the part keys of its first and last part. */
  const planKey = (vessel: VesselSnapshot): string => {
    const parts = vessel.parts;
    if (parts.length === 0) return '0';
    const first = parts[0]!;
    const last = parts[parts.length - 1]!;
    return `${parts.length}|${craftIdOf(vessel, first)}/${first.instanceId}|${craftIdOf(vessel, last)}/${last.instanceId}`;
  };

  const newPlan = (key: string, entries: PartEntry[], shown: boolean): VesselPlan => ({ key, entries, shown, centre: v3.zero(), radius: -1, tint: null, mixedTint: false, culled: false, rest: null, far: { model: null, next: null, from: null, lod: newLodState(), checkAt: 0 } });

  /** The plan of a vessel, or null while the geometry of one of its parts is on its way (asked for here: a craft appears at once, not part by part). `animOf`: the state of its i-th part. */
  const buildPlan = (key: string, vessel: DrawnVessel, animOf: (i: number) => PartAnim, forStanding = false): VesselPlan | null => {
    const parts = vessel.parts;
    // Every part must be in that can be drawn. One that is not is asked for (all of the vessel's at once), with its
    // textures: the craft is in the scene.
    for (const part of parts) if (canBeDrawn(defs.parts[part.def])) void visualOf(part.def, forStanding);
    let whole = true;
    for (const part of parts) {
      const onItsWay = building.get(part.def);
      if (!onItsWay) continue;
      onItsWay.textures = true;
      whole = false;
    }
    if (!whole) return null;
    const mounts = engineMounts(defs, parts, (part) => part.craftId);
    const entries: PartEntry[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const v = visuals.get(part.def);
      if (!v) {
        without(vessel, part);
        continue;
      }
      void askTextures(v, forStanding);
      const def = defs.parts[part.def]!;
      const anim = animOf(i);
      const engineAnims = (mounts.get(i) ?? []).map(animOf);
      const panel = fairingPanelOf(part);
      entries.push({ craftId: part.craftId, instanceId: part.instanceId, def, models: v, visual: v.visual, anim, lodStates: [], engineAnims, panel, input: { def, modules: part.modules, panel, anim }, seen: false, part: null, tint: null, shines: false });
    }
    return newPlan(key, entries, entries.length > 0);
  };

  /** Advance the presentation state of one part from its module states. */
  const updateAnim = (e: PartEntry, part: PartSnapshot, vessel: DrawnVessel, dt: number): void => {
    const a = e.anim;
    const first = !e.seen && a.frost < 0;
    let firing = false;
    let throttle = 0;
    let hasEngine = false;
    let clampReleased: boolean | null = null;
    let antenna: boolean | null = null;
    let lamp: boolean | null = null;
    let char = 0;
    const modules: readonly ModuleState[] = part.modules;
    for (let i = 0; i < modules.length; i++) {
      const m = modules[i]!;
      switch (m.type) {
        case 'engine':
          hasEngine = true;
          if (m.thrust > 0 || m.throttleActual > 0.02) {
            firing = true;
            throttle = Math.max(throttle, m.throttleActual);
          }
          break;
        case 'launchClamp':
          clampReleased = m.released;
          break;
        case 'antenna':
          antenna = m.deployed;
          break;
        case 'light':
          lamp = m.on;
          break;
        case 'heatShield':
          char = Math.max(char, Math.min(1, (1 - m.ablatorFraction) / 0.3));
          break;
        default:
          break;
      }
    }
    const prelaunch = vessel.situation === 'prelaunch';
    const wall = hasEngine ? e.visual.nozzle : undefined;
    if (first) {
      // First sight: take the state as it is (no animation from a made-up past): a nozzle firing stands at its
      // wall's temperature for the throttle, one that is not stands cold.
      a.frost = prelaunch ? 1 : 0;
      a.clamp = clampReleased ? 1 : 0;
      a.antenna = antenna ? 1 : 0;
      a.lamp = lamp ? 1 : 0;
      if (wall) a.nozzleTemp = firing ? nozzleEquilibrium(wall, throttle) : wall.coldTemp;
    }
    e.seen = true;
    if (hasEngine) {
      // The wall's heat by its law over every second since the frame before (nozzleHeat.ts).
      if (wall) a.nozzleTemp = stepNozzleTemp(wall, a.nozzleTemp, firing, throttle, elapsed);
      if (firing && e.visual.sootSeconds) a.soot = Math.min(1, a.soot + (dt * (0.4 + 0.6 * throttle)) / e.visual.sootSeconds);
    }
    for (const ea of e.engineAnims) if (ea.soot > a.soot) a.soot = ea.soot;
    // Aerodynamic heating scorches the skin for good.
    const heat = part.maxTemp > 0 ? (part.tempSkin / part.maxTemp - 0.5) / 0.4 : 0;
    const scorch = Math.max(char, Math.min(1, Math.max(0, heat)));
    if (scorch > a.soot) a.soot = scorch;
    // Frost sheds within about half a minute of leaving the pad (vibration, airflow, warming skin).
    a.frost = prelaunch ? ease(a.frost, 1, 30, dt) : a.frost * Math.exp(-dt / 9);
    if (clampReleased !== null) a.clamp = ease(a.clamp, clampReleased ? 1 : 0, 1.4, dt);
    if (antenna !== null) a.antenna = ease(a.antenna, antenna ? 1 : 0, 5, dt);
    if (lamp !== null) a.lamp = ease(a.lamp, lamp ? 1 : 0, 0.2, dt);
  };

  /** Where the item at hand is (written anew for every item), and the rows of it that the batches take. */
  const itemPose = newItemPose();
  const rows = new Float64Array(12);
  const prevRows = new Float64Array(12);
  const ownRows = new Float64Array(12);
  const vesselRows = new Float64Array(12);
  const prevVesselRows = new Float64Array(12);
  const look: InstanceLook & { fade: number } = { bodyFixed: false, fade: 1 };
  const lodSelector = new LodSelector();
  let frameIndex = 0;
  /** The eye is in a room of the craft at hand: the windows of all of it are looked out of, and none is drawn. */
  let eyeIn = false;

  /** This frame's parts of a vessel, in the plan's order, with their states advanced; their liveries. */
  const advance = (vessel: DrawnVessel, plan: VesselPlan, dt: number, live: boolean): void => {
    const parts = vessel.parts;
    let pi = 0;
    for (const e of plan.entries) {
      // Entries skip parts without a visual; find this entry's snapshot part (an instance id repeats between
      // two craft of one vehicle, so the craft is part of the match).
      while (pi < parts.length && (parts[pi]!.instanceId !== e.instanceId || parts[pi]!.craftId !== e.craftId)) pi++;
      const part = parts[pi] ?? null;
      e.part = part;
      if (!part) continue;
      pi++;
      e.input.modules = part.modules;
      e.input.channels = part.channels ?? null;
      if (live) updateAnim(e, part, vessel, dt);
      if (options.livery) {
        const craft = vessel.crafts.find((c) => c.id === e.craftId);
        e.tint = craft ? options.livery(craft) : null;
      }
    }
    plan.mixedTint = plan.entries.some((e) => !sameTint(e.tint, plan.entries[0]!.tint));
    plan.tint = plan.mixedTint ? null : (plan.entries[0]?.tint ?? null);
  };

  /** Every item the craft poses now. */
  const poseItems = (plan: VesselPlan, sink: (e: PartEntry, part: PartSnapshot, item: number, ...posed: Parameters<PoseSink>) => void): void => {
    for (const e of plan.entries) {
      const part = e.part;
      if (!part) continue;
      let item = 0;
      e.visual.pose(e.input, (model, pos, rot, opts) => sink(e, part, item++, model, pos, rot, opts));
    }
  };

  /** `rows`, `prevRows` := an item that stands at `own` in the vessel at hand, now and in the picture before. */
  const placeItem = (own: Float64Array, state: ItemState, model: string): void => {
    rowsMul(rows, vesselRows, own);
    rowsMul(prevRows, prevVesselRows, stoodBefore(state, frameIndex, model, own));
  };

  /** `out` := the item in its vessel. */
  const placeInVessel = (part: PartSnapshot, pos: Parameters<PoseSink>[1], rot: Parameters<PoseSink>[2], opts: PoseOpts, out = rows): void => {
    composeItem(itemPose, AT_VESSEL, part.localPos, part.localRot, pos, rot);
    const s = opts.scale;
    instanceRows(out, itemPose.originRelCam, itemPose.q, s ? s[0] : 1, s ? s[1] : 1, s ? s[2] : 1);
  };

  /** The sphere round the craft as it is posed now. */
  const measure = (plan: VesselPlan): void => {
    const spheres: { c: Vec3; r: number }[] = [];
    poseItems(plan, (e, part, _item, model, pos, rot, opts = NO_OPTS) => {
      placeInVessel(part, pos, rot, opts);
      const h = e.models.lods[model]![0]!;
      const [x, y, z] = h.boundsCenter;
      spheres.push({ c: { x: rows[0]! * x + rows[1]! * y + rows[2]! * z + rows[3]!, y: rows[4]! * x + rows[5]! * y + rows[6]! * z + rows[7]!, z: rows[8]! * x + rows[9]! * y + rows[10]! * z + rows[11]! }, r: h.boundsRadius * largest(opts.scale) });
    });
    const lo: Vec3 = { x: Infinity, y: Infinity, z: Infinity };
    const hi: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const { c, r } of spheres) {
      for (const a of ['x', 'y', 'z'] as const) {
        lo[a] = Math.min(lo[a], c[a] - r);
        hi[a] = Math.max(hi[a], c[a] + r);
      }
    }
    if (spheres.length === 0) {
      plan.radius = 0;
      return;
    }
    const centre = v3.scale(v3.add(lo, hi), 0.5);
    plan.radius = Math.max(...spheres.map(({ c, r }) => v3.dist(c, centre) + r));
    plan.centre = v3.sub(centre, anchorOf(plan));
  };

  /** The place of the plan's first part in the vessel: what the craft's bounds and its far model are stated from. */
  const anchorOf = (plan: VesselPlan): Vec3 => plan.entries[0]?.part?.localPos ?? v3.zero();

  /** Can a craft within `radius` of a point, its shadow, or a shadow a lamp throws of it be in the picture? */
  const inPicture = (frame: FrameContext, bodyId: string, centre: Vec3, radius: number): boolean => {
    const reach = radius * BOUNDS_SLACK + FOREIGN_SPOT_REACH;
    const body = frame.bodyPose(bodyId);
    const fromBody = v3.sub(centre, body.centerRelCam);
    const r = Math.max(v3.len(fromBody), 1);
    const height = Math.max(0, r - defs.bodies[bodyId]!.radius);
    const light = frame.shadowDirRoot ?? body.sunDir;
    const sinEl = v3.dot(fromBody, light) / r;
    return viewCull.visible(centre, reach, v3.neg(light), sinEl > LOW_SUN_SIN ? (height + reach + SHADOW_DROP) / sinEl : Infinity);
  };

  /** Add the item whose place `rows` and `prevRows` hold (camera-relative) to the batches: the LOD the camera sees, and its casters. */
  const addItem = (e: PartEntry, part: PartSnapshot, model: string, state: LodState, scale: number, opts: PoseOpts, fade: number, casts: boolean, fineCasts: boolean): void => {
    const lods = e.models.lods[model];
    if (!lods) throw new Error(`vehicle: part "${e.def.id}" posed an unknown model "${model}"`);
    const itemFade = opts.fade === undefined ? fade : fade * opts.fade;
    if (itemFade <= 0.01) return;
    look.temperature = opts.cold ? 0 : Math.max(part.tempSkin, opts.temperature ?? 0);
    look.soot = opts.soot ?? e.anim.soot;
    look.frost = opts.frost ?? Math.max(0, e.anim.frost);
    look.fade = itemFade;
    look.emissiveScale = opts.emissive;
    look.tint = e.tint;
    // The camera's copy casts nothing; the same instance is added to the caster batches.
    look.castShadow = false;
    const [x, y, z] = lods[0]!.boundsCenter;
    const size = lodSelector.sizePxAt(rows[0]! * x + rows[1]! * y + rows[2]! * z + rows[3]!, rows[4]! * x + rows[5]! * y + rows[6]! * z + rows[7]!, rows[8]! * x + rows[9]! * y + rows[10]! * z + rows[11]!, lods[0]!.boundsRadius * scale);
    const sizes = e.models.lodPixels[model]!;
    const draw = lodSelector.pick(state, size, sizes, sizes.length + 1);
    const solid = lods[draw.solid];
    // (Too small to be seen, and nothing is left of the fade it went with.)
    if (!solid && draw.fading < 0) return;
    if (solid) batch.addRows(solid, rows, prevRows, scale, look);
    if (itemFade < 1 || draw.fading >= 0) stats.fading++;
    if (draw.fading >= 0 && draw.fade > 0.01) {
      look.fade = itemFade * draw.fade;
      batch.addRows(lods[draw.fading]!, rows, prevRows, scale, look);
      look.fade = itemFade;
    }
    if (casts && opts.castShadow !== false) {
      look.castShadow = true;
      if (fineCasts) fineBatch.addRows(e.models.fineCasters[model]!, rows, prevRows, scale, look);
      coarseBatch.addRows(e.models.coarseCasters[model]!, rows, prevRows, scale, look);
    }
    stats.instances++;
  };

  /** What shines or glows by itself: the far model does not. */
  const shining = (opts: PoseOpts): boolean => (opts.emissive ?? 0) > 0 || (opts.temperature ?? 0) > GLOW_TEMPERATURE;

  /** The craft from its parts, posed now (`only` the items that shine: what is drawn beside a far model). */
  const drawPosed = (plan: VesselPlan, glass: boolean, fade: number, casts: boolean, fineCasts: boolean, onlyShining: boolean): void => {
    for (const e of plan.entries) {
      const part = e.part;
      if (!part || (onlyShining && !e.shines)) continue;
      let item = 0;
      e.visual.pose(e.input, (model, pos, rot, opts = NO_OPTS) => {
        const state = (e.lodStates[item++] ??= newItemState());
        if ((model === 'glass' && !glass) || (opts.pane && eyeIn) || (onlyShining && !shining(opts))) return;
        placeInVessel(part, pos, rot, opts, ownRows);
        placeItem(ownRows, state, model);
        addItem(e, part, model, state, largest(opts.scale), opts, fade, casts, fineCasts);
      });
    }
  };

  /** What the craft is posed from now. */
  const posedFrom = (plan: VesselPlan, glass: boolean): PosedFrom => ({
    glass,
    parts: plan.entries.map((e) => ({ modules: e.input.modules, channels: Array.from(e.input.channels?.values ?? []), pos: e.part?.localPos ?? v3.zero(), rot: e.part?.localRot ?? AT_VESSEL.q, anim: { ...e.anim }, tint: e.tint })),
  });

  /** Whether the craft still looks as it did when it was posed from `from`. */
  const looksLike = (plan: VesselPlan, from: PosedFrom, glass: boolean): boolean => {
    if (from.glass !== glass) return false;
    for (let i = 0; i < plan.entries.length; i++) {
      const e = plan.entries[i]!;
      const f = from.parts[i]!;
      const p = e.part;
      if (!p || !sameAnim(f.anim, e.anim) || !samePlace(f.pos, p.localPos, f.rot, p.localRot) || !sameTint(f.tint, e.tint) || !posedAlike(f.modules, p.modules) || !channelsAlike(f.channels, p.channels)) return false;
    }
    return true;
  };

  /** The items of a craft at rest: those of the frame before while nothing of it changed. */
  const restOf = (plan: VesselPlan, glass: boolean): Rest => {
    if (plan.rest && looksLike(plan, plan.rest.from, glass)) return plan.rest;
    const items: RestItem[] = [];
    poseItems(plan, (entry, part, item, model, pos, rot, opts = NO_OPTS) => {
      const state = (entry.lodStates[item] ??= newItemState());
      if (model === 'glass' && !glass) return;
      placeInVessel(part, pos, rot, opts);
      items.push({ entry, model, state, rows: rows.slice(), scale: largest(opts.scale), opts: { ...opts } });
    });
    return (plan.rest = { items, from: posedFrom(plan, glass) });
  };

  const drawResting = (items: readonly RestItem[], casts: boolean, fineCasts: boolean, fade: number): void => {
    for (const it of items) {
      const part = it.entry.part;
      if (!part || (it.opts.pane && eyeIn)) continue;
      placeItem(it.rows, it.state, it.model);
      addItem(it.entry, part, it.model, it.state, it.scale, it.opts, fade, casts, fineCasts);
    }
  };

  /** The arrays of a mesh that a far model is made from, one object a mesh (a craft poses many a mesh several times). */
  const farMeshes = new WeakMap<object, FarItem['mesh']>();
  /** The far model that shows the craft as it is posed now: asked for when no craft was like this before. */
  const farOf = (plan: VesselPlan, glass: boolean, frameIndex: number, forStanding: boolean): FarModel | null => {
    const items: FarItem[] = [];
    const anchor = anchorOf(plan);
    let key = '';
    for (const e of plan.entries) e.shines = false;
    poseItems(plan, (e, part, _item, model, pos, rot, opts = NO_OPTS) => {
      if (opts.emissive !== undefined || opts.temperature !== undefined) e.shines = true;
      const { lods, leastPixels } = e.visual.models[model]!;
      if ((model === 'glass' && !glass) || (opts.fade ?? 1) < 0.5 || leastPixels !== undefined) return;
      placeInVessel(part, pos, rot, opts);
      rows[3]! -= anchor.x;
      rows[7]! -= anchor.y;
      rows[11]! -= anchor.z;
      const soot = Math.round(4 * Math.min(1, opts.soot ?? e.anim.soot)) / 4;
      const frost = Math.round(4 * Math.max(0, Math.min(1, opts.frost ?? e.anim.frost))) / 4;
      const tint = plan.mixedTint ? e.tint : null;
      // A quarter of a metre and an eighth of a turn's sine are under a pixel at this size.
      key += `${e.def.id}/${e.panel ?? ''}/${model}/${soot}/${frost}/${tint ?? ''}`;
      for (let i = 0; i < 12; i++) key += `,${Math.round(rows[i]! * (i % 4 === 3 ? 4 : 8))}`;
      const built = lods[lods.length - 1]!;
      let mesh = farMeshes.get(built);
      if (!mesh) {
        const { positions, normals, masks, indices, groups, materialIds } = built;
        farMeshes.set(built, (mesh = { positions, normals, ...(masks ? { masks } : {}), indices, groups, materialIds }));
      }
      items.push({ mesh, rows: rows.slice(), soot, frost, tint });
    });
    const hit = farModels.get(key);
    if (hit) {
      hit.behind &&= forStanding;
      return hit;
    }
    if (items.length === 0) return null;
    const far: FarModel = { handle: null, built: null, usedAt: frameIndex, behind: forStanding };
    farModels.set(key, far);
    farDue.add(far);
    source.buildFar(items).then(
      (model) => {
        far.built = model;
        if (!model) farDue.delete(far);
      },
      (e: unknown) => {
        farDue.delete(far);
        coreOf(ctx).reportError(`vehicle: a craft's far model: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
    return far;
  };

  /** Write the far models that are in, in the frame's share of steps, and let the ones no craft uses go. */
  const stepFar = (frameIndex: number): void => {
    for (const far of farDue) {
      const built = far.built;
      if (!built) continue;
      if (!source.step(frameIndex, () => {
        far.handle = coreOf(ctx).meshes.createModel(built);
        // (Its maps are those of its parts, which were asked for with them.)
        void far.handle.requestTextures(true);
        far.built = null;
        farDue.delete(far);
      })) return;
    }
    if (farModels.size <= FAR_MODELS) return;
    const used = new Set([...plans.values(), ...kinds.values(), ...ghosts.map((g) => g.plan)].flatMap((p) => [p.far.model, p.far.next]));
    const idle = [...farModels].filter(([, f]) => f.handle && !used.has(f)).sort(([, a], [, b]) => a.usedAt - b.usedAt);
    for (const [key, far] of idle.slice(0, farModels.size - FAR_MODELS)) {
      far.handle!.destroy();
      farModels.delete(key);
    }
  };

  const drawFar = (far: FarModel, plan: VesselPlan, parent: PosePair, glass: boolean, fade: number, casts: boolean, fineCasts: boolean): void => {
    const handle = far.handle!;
    far.usedAt = frameIndex;
    const anchor = anchorOf(plan);
    composeItem(itemPose, parent, anchor, AT_VESSEL.q, null, null);
    instanceRows(rows, itemPose.originRelCam, itemPose.q, 1, 1, 1);
    instanceRows(prevRows, itemPose.prevOriginRelCam, itemPose.prevQ, 1, 1, 1);
    look.temperature = 0;
    // (The far model holds the soot and the frost of its parts in its vertices.)
    look.soot = 1;
    look.frost = 1;
    look.fade = fade;
    look.emissiveScale = undefined;
    look.tint = plan.tint;
    look.castShadow = false;
    batch.addRows(handle, rows, prevRows, 1, look);
    if (fade < 1) stats.fading++;
    if (casts) {
      look.castShadow = true;
      if (fineCasts) fineBatch.addRows(handle, rows, prevRows, 1, look);
      coarseBatch.addRows(handle, rows, prevRows, 1, look);
    }
    stats.instances++;
    stats.far++;
    drawPosed(plan, glass, fade, false, false, true);
  };

  /** Whether the eye is in a room of the part or in one of its seats. What has panes and no room is one itself: a jeep, whose driver sits in the open. */
  const eyeWithin = ({ part, def: { form }, input, visual }: PartEntry, parent: PosePair): boolean => {
    if (!part || !form) return false;
    const eye = quat.rotateInv(part.localRot, v3.sub(quat.rotateInv(parent.q, v3.neg(parent.originRelCam)), part.localPos));
    if (form.stations.some((s) => s.profile !== null && v3.dist(v3.fromTuple(s.eye), eye) < SEATED)) return true;
    if (form.zones.length > 0) return form.zones.some((z) => present(form, z.when, input.channels ?? null) && inZone(z, eye, LEAN));
    if (!Object.values(visual.models).some((m) => m.piece?.pane)) return false;
    const { min, max } = form.envelope;
    return [eye.x, eye.y, eye.z].every((c, a) => c > min[a]! && c < max[a]!);
  };

  /** The items of a kind at rest, for one thing of it. */
  const itemsFor = (own: StandingLevels, rest: Rest): readonly RestItem[] => {
    if (own.of !== rest) {
      own.of = rest;
      own.items = rest.items.map((it) => ({ ...it, state: newItemState() }));
    }
    return own.items;
  };

  /** One craft into the batches: its far model, its parts, or for a moment one dithered over the other. `own`: it is a thing that stands about, and shares its plan. */
  const drawVessel = (frame: FrameContext, id: string, plan: VesselPlan, parent: PosePair, centre: Vec3, fade: number, atRest: boolean, moved: number | undefined, own: StandingLevels | null = null): void => {
    const inside = frame.camera.insideVesselId === id;
    const glass = exteriorGlass && !inside;
    look.bodyFixed = atRest;
    look.moved = moved;
    instanceRows(vesselRows, parent.originRelCam, parent.q, 1, 1, 1);
    instanceRows(prevVesselRows, parent.prevOriginRelCam, parent.prevQ, 1, 1, 1);
    const light = frame.shadowDirRoot ?? frame.sun.dirRoot;
    const fineCasts = v3.len(v3.addScaled(centre, light, -v3.dot(centre, light))) - plan.radius * BOUNDS_SLACK < FINE_CASTER_REACH;
    const near = v3.len(centre) < plan.radius * BOUNDS_SLACK;
    eyeIn = near && plan.entries.some((e) => eyeWithin(e, parent));
    // ---- far or not
    const far = plan.far;
    const size = lodSelector.sizePxAt(centre.x, centre.y, centre.z, plan.radius);
    if (!inside && size < FAR_PIXELS[0]! * FAR_AHEAD) {
      if (frame.frameIndex >= far.checkAt) {
        const same = far.from !== null && looksLike(plan, far.from, glass);
        if (!same && farPoses > 0) {
          farPoses--;
          far.next = farOf(plan, glass, frame.frameIndex, own !== null);
          far.from = posedFrom(plan, glass);
          far.checkAt = frame.frameIndex + FAR_CHECK_FRAMES;
        } else if (same) far.checkAt = frame.frameIndex + FAR_CHECK_FRAMES;
      }
      if (far.next?.handle || !far.model) far.model = far.next;
      if (!far.from && own) behind = true;
      else if (!far.from) farPutOff = true;
    }
    const glows = plan.entries.some((e) => (e.part?.tempSkin ?? 0) > GLOW_TEMPERATURE);
    const level = lodSelector.pick(own?.far ?? far.lod, size, FAR_PIXELS, far.model?.handle && !glows && !inside ? 2 : 1);
    const { solid, fading } = level;
    const over = fade * level.fade;
    const at = (lod: number, coverage: number, casts: boolean): void => {
      if (lod === 1) drawFar(far.model!, plan, parent, glass, coverage, casts, fineCasts);
      else if (atRest || own) {
        const rest = restOf(plan, glass);
        drawResting(own ? itemsFor(own, rest) : rest.items, casts, fineCasts, coverage);
        stats.resting++;
      } else {
        plan.rest = null;
        drawPosed(plan, glass, coverage, casts, fineCasts, false);
      }
    };
    at(solid, fade, true);
    if (fading >= 0 && over > 0.01) at(fading, over, false);
  };

  /** The lamps of a craft: also of one that is out of the picture, whose light may be in it. */
  const lightVessel = (frame: FrameContext, plan: VesselPlan, parent: PosePair): void => {
    for (const e of plan.entries) {
      const part = e.part;
      if (!part || !e.visual.lights) continue;
      for (const l of e.visual.lights(e.input)) {
        const pVes = v3.add(part.localPos, quat.rotate(part.localRot, v3.fromTuple(l.pos)));
        const posRelCam = v3.add(parent.originRelCam, quat.rotate(parent.q, pVes));
        const radius = l.radius ?? 0;
        stats.lights++;
        if (l.dir) {
          const dirRelCam = v3.normalize(quat.rotate(parent.q, quat.rotate(part.localRot, v3.fromTuple(l.dir))));
          frame.lights.push({ kind: 'spot', posRelCam, dirRelCam, cone: l.cone ?? [0, Math.PI / 4], intensity: l.intensity, range: l.range, radius, ...(l.castShadow ? { castShadow: true } : {}) });
        } else frame.lights.push({ kind: 'point', posRelCam, intensity: l.intensity, range: l.range, radius });
      }
    }
  };

  /** The middle of a craft, camera-relative. */
  const centreOf = (plan: VesselPlan, parent: PosePair): Vec3 => {
    if (plan.radius < 0) measure(plan);
    return v3.add(parent.originRelCam, quat.rotate(parent.q, v3.add(anchorOf(plan), plan.centre)));
  };

  /** What stands about: the parts of a kind when the first thing of it can be seen, and of the others where they are and at what level. */
  const drawStanding = (frame: FrameContext, { standing: things = [], followedVesselId }: SimSnapshot): void => {
    const before = levels;
    levels = new Map();
    behind = false;
    if (things.length === 0 || followedVesselId !== first.craft || stats.waiting > 0 || stats.building > 0) Object.assign(first, { craft: followedVesselId, whole: 0, since: frame.realTime, over: false });
    else if (!first.over) {
      first.whole = coreOf(ctx).isIdle() ? first.whole + 1 : 0;
      first.over = first.whole >= WHOLE_FRAMES || frame.realTime - first.since > WAIT_AT_MOST;
    }
    for (const t of things) {
      const pose = frame.vesselPose(t.craft);
      if (!pose) continue;
      stats.standing++;
      const at = pose.originRelCam;
      if (lodSelector.sizePxAt(at.x, at.y, at.z, t.radius) < BEGIN_PIXELS || (t.body !== null && !inPicture(frame, t.body, at, t.radius))) continue;
      let plan = kinds.get(t.vehicleId);
      if (!plan) {
        // (What is in already waits for nothing: a craft that goes home stands there in the next picture.)
        if (!first.over && t.parts.some((p) => canBeDrawn(defs.parts[p.def]) && !visuals.has(p.def) && !unbuilt.has(p.def))) {
          behind = true;
          continue;
        }
        const vessel: DrawnVessel = { vehicleId: t.vehicleId, situation: 'landed', crafts: [], parts: t.parts };
        const anims = t.parts.map((): PartAnim => ({ ...NEUTRAL_ANIM, frost: -1 }));
        const built = buildPlan(t.vehicleId, vessel, (i) => anims[i]!, true);
        if (!built) {
          behind = true;
          continue;
        }
        kinds.set(t.vehicleId, (plan = built));
        advance(vessel, plan, 0, true);
      }
      if (!plan.shown) {
        stats.notShown++;
        continue;
      }
      const own = before.get(t.craft) ?? { far: newLodState(), items: [], of: null };
      levels.set(t.craft, own);
      stats.standingDrawn++;
      lightVessel(frame, plan, pose);
      drawVessel(frame, t.craft, plan, pose, centreOf(plan, pose), 1, pose.atRest === true, pose.moved, own);
    }
  };

  const forgetLods = (plan: VesselPlan): void => {
    for (const e of plan.entries) e.lodStates.length = 0;
    plan.rest = null;
    plan.far.lod = newLodState();
    plan.far.checkAt = 0;
  };

  const collectGhosts = (frame: FrameContext, snapshot: SimSnapshot): void => {
    const prev = frame.prevSnapshot;
    if (prev === snapshot || prev.vessels.length === 0) return;
    const stands = new Map(snapshot.standing?.map((t) => [t.craft, onBody(snapshot, t.body, t.poseRoot.p)]));
    for (const v of departedVessels(prev, snapshot)) {
      // (It went home, and stands there in its place.)
      const stood = onBody(prev, v.bodyId, v.rRoot);
      if (stood && v.crafts.some((c) => v3.dist(stands.get(c.id) ?? NOWHERE, stood) <= v.boundingRadius)) continue;
      if (ghosts.some((g) => g.vessel.id === v.id)) continue;
      const plan = plans.get(v.id);
      if (plan?.shown) ghosts.push({ vessel: v, plan, ut0: prev.ut, t0: frame.realTime });
    }
  };

  const feature: VesselVisualFeature = {
    id: 'vehicle',
    order: 0,
    stats,
    ghostPlacements: () => ghostPlaces.map((g) => ({ vesselId: g.vesselId, originRelCam: { ...g.originRelCam } })),
    status: () => ({ missing: [...missing].map(([vehicleId, parts]) => ({ vehicleId, parts: [...parts] })) }),
    partVisual: (defId) => visuals.get(defId)?.visual,
    async askTextures(vehicleId) {
      const seen: Promise<unknown>[] = [];
      const named = vehicleId === undefined ? undefined : defs.vehicles[vehicleId];
      for (const vehicle of vehicleId === undefined ? presentableVehicles(defs) : named ? [named] : []) {
        for (const p of vehicle.parts) {
          if (!canBeDrawn(defs.parts[p.def])) continue;
          const models = visualOf(p.def);
          if (models) seen.push(askTextures(models));
          else {
            // (On its way: its textures are asked for when it is in.)
            const onItsWay = building.get(p.def);
            if (!onItsWay) continue;
            onItsWay.textures = true;
            seen.push(onItsWay.over.then(() => visuals.get(p.def)?.texturesSeen));
          }
        }
      }
      await Promise.all(seen);
    },
    anim: (craftId, instanceId) => {
      pruneDue = true;
      return history.byId(latest, craftId, instanceId);
    },

    init(c) {
      ctx = c;
      defs = c.defs;
      batch = coreOf(c).meshes.createBatch('vehicle');
      fineBatch = coreOf(c).meshes.createBatch('vehicle-casters-fine');
      coarseBatch = coreOf(c).meshes.createBatch('vehicle-casters-coarse');
      registerCoarseTextures(coreOf(c).meshes);
      coreOf(c).completeWhen(() => building.size === 0 && farDue.size === 0 && !behind && coreOf(c).meshes.loads().behind === 0);
      // NOTHING IS GENERATED HERE (the start built every part of every presentable vehicle on the main thread:
      // 25 parts in 0.49 s for a menu that shows no craft). A part is asked for when the first vessel that has
      // it is in the scene, or ahead by `askTextures`: every part of that craft at once, so staging builds no
      // geometry in a frame either.
      source = options.models ?? sharedModelSource(defs);
    },

    prepare(frame) {
      const t0 = performance.now();
      ctx.perf.cpuBegin('vehicle.instances');
      const snapshot = frame.snapshot;
      latest = snapshot;
      elapsed = Number.isFinite(lastUt) ? Math.max(0, snapshot.ut - lastUt) : 0;
      const dt = Math.min(3600, elapsed);
      lastUt = snapshot.ut;
      frameIndex = frame.frameIndex;
      lodSelector.begin(frame);
      viewCull.begin(frame);
      batch.begin(frame);
      fineBatch.begin(frame);
      coarseBatch.begin(frame);
      stats.instances = 0;
      stats.fading = 0;
      stats.vessels = 0;
      stats.culled = 0;
      stats.standing = 0;
      stats.standingDrawn = 0;
      stats.far = 0;
      stats.resting = 0;
      stats.lights = 0;
      stats.notShown = 0;
      stats.waiting = 0;
      stepBuilding(frame.frameIndex);
      stepFar(frame.frameIndex);
      farPoses = FAR_POSES_A_FRAME;
      farPutOff = false;
      stats.building = [...building.values()].filter((p) => !p.behind).length;
      stats.shadowTriangles = 0;
      // A ghost holds the ROOT position and velocity its vessel had when it left the snapshot. When the origin
      // is replaced they are read in the new frame, as of the time they were taken (the ghost coasts on where it
      // was going); a frame that cannot be reached from theirs leaves no ghost. (The ghosts of this frame come
      // from the previous snapshot, which the core hands over in the new frame already.)
      const frameChange = observeFrame(frameEpochs, snapshot.frame);
      if (frameChange.kind === 'drop') ghosts = [];
      else if (frameChange.kind === 'rebase' && !options.debugNoGhostRebase) {
        for (const g of ghosts) {
          const held = rebaseHeldAt(frameChange.rebase, snapshot.ut - g.ut0);
          g.vessel = { ...g.vessel, rRoot: rebasePoint(g.vessel.rRoot, held), vRoot: rebaseVelocity(g.vessel.vRoot, held) };
        }
      }
      collectGhosts(frame, snapshot);
      const alive = new Set<string>();
      for (const vessel of snapshot.vessels) {
        const pose = frame.vesselPose(vessel.id);
        if (!pose) continue;
        alive.add(vessel.id);
        let plan = plans.get(vessel.id);
        if (!plan || plan.key !== planKey(vessel)) {
          if (!plan && lodSelector.sizePxAt(pose.originRelCam.x, pose.originRelCam.y, pose.originRelCam.z, vessel.boundingRadius) < BEGIN_PIXELS) {
            stats.culled++;
            continue;
          }
          pruneDue = true;
          const built = buildPlan(planKey(vessel), vessel, (i) => history.of(snapshot, vessel, vessel.parts[i]!));
          // (The geometry of one of its parts is on its way: nothing of the craft is drawn until all of it is in.)
          if (!built) {
            stats.waiting++;
            continue;
          }
          plan = built;
          plans.set(vessel.id, plan);
        }
        if (!plan.shown) {
          stats.notShown++;
          continue;
        }
        stats.vessels++;
        advance(vessel, plan, dt, true);
        lightVessel(frame, plan, pose);
        const centre = centreOf(plan, pose);
        if (!inPicture(frame, vessel.bodyId, centre, plan.radius)) {
          stats.culled++;
          if (!plan.culled) {
            // Seen again, it stands as a craft seen for the first time: every LOD picked afresh, none fading.
            plan.culled = true;
            forgetLods(plan);
          }
          continue;
        }
        plan.culled = false;
        drawVessel(frame, vessel.id, plan, pose, centre, 1, pose.atRest === true, undefined);
      }
      drawStanding(frame, snapshot);
      // Expired vessels coast on their last velocity while they dither out.
      if (ghosts.length > 0) {
        const eye = frame.camera.positionRoot;
        const prevEye = frame.prevCamera.positionRoot;
        ghosts = ghosts.filter((g) => frame.realTime - g.t0 < fadeSeconds && !alive.has(g.vessel.id));
        ghostPlaces.length = 0;
        for (const g of ghosts) {
          const age = snapshot.ut - g.ut0;
          const pos = v3.addScaled(g.vessel.rRoot, g.vessel.vRoot, age);
          const prevPos = v3.addScaled(g.vessel.rRoot, g.vessel.vRoot, age - dt);
          const parent = { originRelCam: v3.sub(pos, eye), q: g.vessel.q, prevOriginRelCam: v3.sub(prevPos, prevEye), prevQ: g.vessel.q };
          advance(g.vessel, g.plan, 0, false);
          drawVessel(frame, g.vessel.id, g.plan, parent, centreOf(g.plan, parent), 1 - (frame.realTime - g.t0) / fadeSeconds, false, undefined);
          ghostPlaces.push({ vesselId: g.vessel.id, originRelCam: parent.originRelCam });
        }
      } else ghostPlaces.length = 0;
      for (const id of plans.keys()) {
        if (alive.has(id) || ghosts.some((g) => g.vessel.id === id)) continue;
        plans.delete(id);
        pruneDue = true;
      }
      // Everything of this frame is drawn: what the history still holds of parts that are in no vessel of the
      // snapshot and in no ghost is read by nothing, and goes.
      if (pruneDue) {
        pruneDue = false;
        history.prune(snapshot, ghosts.map((g) => g.vessel));
      }
      batch.finish();
      fineBatch.finish();
      coarseBatch.finish();
      stats.ghosts = ghosts.length;
      ctx.perf.cpuEnd('vehicle.instances');
      stats.updateMs = performance.now() - t0;
      ctx.perf.counter('vehicle.instances', stats.instances);
    },

    drawGBuffer(_frame, pass) {
      batch.drawGBuffer(pass);
      stats.triangles = batch.stats.triangles;
      ctx.perf.counter('vehicle.triangles', stats.triangles);
    },

    drawShadow(_frame, pass, cascade: ShadowCascadeView) {
      const casters = cascade.texelSize <= FINE_CASTER_TEXEL ? fineBatch : coarseBatch;
      const before = casters.stats.shadowTriangles;
      casters.drawShadow(pass, cascade);
      stats.shadowTriangles += casters.stats.shadowTriangles - before;    },

    // (Busy while a part that was asked for is on its way: a picture is not taken of a scene whose craft is not in.)
    isIdle: () => [...building.values(), ...farDue].every((x) => x.behind) && !farPutOff && coreOf(ctx).meshes.isIdle(),

    /**
     * Frame-exact capture: every LOD is chosen afresh from where the camera stands, without
     * the hysteresis of where it stood before and without a cross-fade in progress.
     */
    resetTemporal() {
      for (const plan of plans.values()) forgetLods(plan);
      for (const g of ghosts) forgetLods(g.plan);
      levels.clear();
    },

    dispose() {
      batch.destroy();
      fineBatch.destroy();
      coarseBatch.destroy();
      for (const v of visuals.values()) for (const list of Object.values(v.lods)) for (const h of list) h.destroy();
      visuals.clear();
      for (const f of farModels.values()) f.handle?.destroy();
      farModels.clear();
      farDue.clear();
      plans.clear();
      kinds.clear();
      levels.clear();
      history.clear();
      latest = null;
    },
  };
  return feature;
}
