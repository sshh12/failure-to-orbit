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
 *  - A craft AT REST on its body (`VesselPose.atRest`) is posed once, until a part of it looks different (parts/types.ts
 *    `POSED_STATE`), and keeps its pieces on the card (core/mesh/stands.ts): a frame sends its place. What is drawn of it, at which
 *    level, is listed anew when it looks different or when the eye has come so far that a piece may change its level
 *    (`Kept`). It is a body-fixed shadow caster like a structure. One that moves is a MOVING caster: it is drawn only into
 *    cascades that are captured every frame.
 *  - WHAT STANDS ABOUT AND IS NO VESSEL (`SimSnapshot.standing`) goes the same way, and hundreds may: a thing that is out of
 *    the picture or smaller than a dot costs its pose and a test, only the parts of it whose joints have moved are posed
 *    again, and parts are asked for when the first thing with them can be seen.
 *  - A craft some forty pixels across is ONE model (farModel.ts), made of its own parts in a worker, one for all
 *    the craft of a design. What its joints have moved, its lit lamps and its hot walls are still drawn for themselves, and
 *    a craft that glows with heat keeps its parts.
 *  - Meshes that are equal are ONE model whatever parts they are of (`PartModel.same`): the legs, doors and ends of all the
 *    houses of a town go in one draw each.
 *  - A room that is shut is not drawn for an eye outside it (rooms.ts).
 *  - Whoever is on foot or in a seat is drawn here too (people.ts), into the same batches: what carries them, how its joints stand and
 *    whether one can look into their room is known here.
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
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { observeFrame, rebaseHeldAt } from '@/core/access/frameAccess';
import { presentableVehicles } from '@/core/access/presentable';
import { cabinsInTurn, craftIdOf, partKeyOf } from '@/core/access/snapshotAccess';
import { inZone, present } from '@/core/form/zones';
import { FrameEpochTracker, rebasePoint, rebaseVelocity } from '@/core/math/frame';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import type { InstanceLook, MeshBatch, ModelHandle } from '@/render/core';
import { coreOf, type TemporalFeature } from '@/render/core/coreApi';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { COARSE, FINE, SEEN, type Layer, type Stand as OnCard, type StandBatch } from '@/render/core/mesh/stands';
import { CASCADE_RADII, LONGEST_TURN } from '@/render/core/shadows/cascadeMath';
import type { FarItem, Tint } from './farModel';
import { composeItem, newItemPose, newItemState, rowsMul, stoodBefore, type ItemState, type PosePair } from './instancePose';
import { CASTS_FROM, DEFAULT_LOD_PIXELS, LodSelector, newLodState, type LodState } from './lod';
import { registerCoarseTextures } from './materials';
import { hollowPart, type BuiltModels } from './modelBuild';
import { sharedModelSource, writeSome, type ModelSource } from './modelSource';
import { engineMounts } from './mounts';
import { nozzleEquilibrium, stepNozzleTemp } from './nozzleHeat';
import { PartHistory } from './partHistory';
import { canBeDrawn } from './parts';
import { createPeople, type People, type Ride } from './people';
import { channelsAlike, NEUTRAL_ANIM, posedAlike, type PartAnim, type PartModel, type PartVisual, type PoseInput, type PoseOpts, type PoseSink } from './parts/types';
import { ajar, modelsInRooms } from './rooms';
import { placeTunnels, tunnelLookOf, tunnelModel } from './tunnels';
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
  /** There is room for so many people in a picture (default 40): oneself always, then the nearest of those in the view, then those who only cast a shadow into it. */
  people?: number;
  /**
   * The height of the ground over the reference radius of a body in a unit direction of its own axes, m, as the terrain has it; null while
   * that is not known. For feet on uneven ground: without it they stand as on a floor.
   */
  groundHeight?: (bodyId: string, dir: Vec3) => number | null;
}

export interface VesselVisualStats {
  vessels: number;
  /** Vessels of the last frame that were not posed: neither they nor their shadow can be in the picture. */
  culled: number;
  /** Things that stand about, and those of them that are drawn. */
  standing: number;
  standingDrawn: number;
  /** People who are drawn, or their shadow. */
  people: number;
  /** Vessels and things drawn as one far model, and those at rest placed from the items posed before. */
  far: number;
  resting: number;
  /** Craft at rest and things of which something else is drawn than in the picture before. */
  listed: number;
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
   * `behind`: nobody waits for it, until a craft with the part is in the scene.
   */
  askTextures(vehicleId?: string, behind?: boolean): Promise<void>;
  /**
   * Presentation state of one part (labs and tests set it to show a history without waiting): the part
   * `instanceId` of the craft `craftId` (`CraftSnapshot.id`, `PartSnapshot.craftId`; in a snapshot without
   * craft blocks the vessel's id). A piece that left the craft shares the state of the part it was: its craft
   * is resolved through its line of descent, from the frames the feature drew or from the last snapshot it was
   * given. State asked for a part that no vessel of the snapshot holds (a craft no snapshot has shown yet
   * included) is dropped again in the next frame.
   */
  anim(craftId: string, instanceId: string): PartAnim;
  /**
   * How far the middle of one's own head was drawn in the last picture from where `viewer.eyeRoot` had the eyes: ahead, to the left and up
   * for the body, m. Null: one's own body was not in it.
   */
  head(): Vec3 | null;
}

/** One model of a part: what the camera sees of it, and what casts its shadow. */
interface DrawnModel {
  /** Every LOD as a single-LOD model (index = LOD). */
  lods: ModelHandle[];
  /** Switch sizes (projected diameter, px); one more than there are switches: nothing is drawn below the last. */
  pixels: readonly number[];
  /** What is drawn into the fine and into the coarse shadow cascades: LOD 1 and the last LOD. */
  fine: ModelHandle;
  coarse: ModelHandle;
  /** It stands in a room with doors. */
  inRoom: boolean;
}

/** The models of one part visual. */
interface PartModels {
  visual: PartVisual;
  models: Record<string, DrawnModel>;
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
  done: PartModels['models'];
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

/** More people than this take more of a picture's script than there is for them: some 0.01 ms each. */
const MOST_PEOPLE = 40;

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
/** What has moved on a craft is drawn beside its far model when it is this large, px: the legs of a house on uneven ground are not. */
const BESIDE_PIXELS = 3;
/** Things that stand about whose items are made in one frame, but for the ones the eye is at: a town comes in over some frames. */
const POSED_A_FRAME = 8;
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
  /** The part poses something that shines or glows by itself, or that a joint has moved: drawn beside the far model. */
  beside: boolean;
  /** Where the joints of it stand on a thing of the world, where that has them otherwise than its list of parts. */
  joints: readonly number[] | null;
}

/** A posed item of a craft at rest: where it is in the vessel and what it looks like. */
interface RestItem {
  entry: PartEntry;
  model: string;
  drawn: DrawnModel;
  state: ItemState;
  /** Model -> vessel, 3x4 row by row, and the largest scale in it. */
  rows: Float64Array;
  scale: number;
  opts: PoseOpts;
  /** The picture in which it last moved in its craft, and how far any point of it came then, m. */
  movedAt: number;
  step: number;
}

/** What a craft was posed from: while its parts are like this, what was made of the pose shows it. */
interface PosedFrom {
  glass: boolean;
  parts: { modules: PoseInput['modules']; channels: readonly number[]; pos: Vec3; rot: Quat; anim: PartAnim; tint: Tint | null }[];
}

/** The items of a craft at rest, those of its `i`th part from `first[i]` on; `version` counts the times some were posed again. */
interface Rest {
  items: RestItem[];
  first: number[];
  from: PosedFrom;
  version: number;
}

/** What a craft at rest keeps on the card (core/mesh/stands.ts), and what it was listed from: it is shown as it is for as long as that holds. */
interface Kept {
  stand: OnCard;
  from: readonly unknown[];
  tint: Tint | null;
  /** Where the eye was in the craft's axes, and how large the lens showed things (`distanceAt(1, 1)`). */
  eye: Vec3;
  lens: number;
  /** How far the eye may go before something of it changes its level, m, and by which share the lens may change. */
  slack: number;
  share: number;
  /** Something of it fades, moves, glows or is still to be made: it is listed anew in the next picture. */
  again: boolean;
  /** The pictures it was listed in and last shown in. */
  listedAt: number;
  shownAt: number;
  /** Something of it is drawn; and what that adds to the numbers of a picture. */
  drawn: boolean;
  adds: { instances: number; fading: number; far: number; resting: number };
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
  /** A joint has moved since the sphere was last known to hold every piece. */
  stirred: boolean;
  /** One livery for the whole vessel; null when it has none, or when its craft do not share one (then each part's own). */
  tint: Tint | null;
  mixedTint: boolean;
  /** Something of what its vehicle's file has is gone, and may have left a hole. */
  broken: boolean;
  /** It was in the view, itself and not only its shadow, in this picture. */
  seenAt: number;
  /** The last picture in which something of it went into a batch, and whether one could look into its rooms then. */
  drawnAt: number;
  roomsShown: boolean;
  rest: Rest | null;
  kept: Kept | null;
  /** `model` is drawn; `next` shows the craft as it was at `from` and takes its place when it is written. */
  far: { model: FarModel | null; next: FarModel | null; from: PosedFrom | null; lod: LodState; checkAt: number };
}

/** One of the things that stand about: its plan, and the list of parts that was made from. */
interface Stand {
  parts: readonly PartSnapshot[];
  plan: VesselPlan;
}

/** What the feature was given and does not draw (`VesselVisualFeature.status`). */
export interface VesselVisualStatus {
  /** The vehicle of the craft that holds them (`CraftSnapshot.vehicleId`), once, with the parts it is drawn without. */
  missing: { vehicleId: string; parts: string[] }[];
}

/** The tunnels that run out of a thing, as they were made of its parts. */
interface TunnelDraw {
  solid: ModelHandle | null;
  fading: ModelHandle | null;
  fade: number;
}

interface Tunnels {
  from: StandingSnapshot['tunnels'];
  parts: readonly PartSnapshot[];
  each: ReturnType<typeof placeTunnels>;
  /** The level of each, and what is drawn of them, as the card has it. */
  lods: LodState[];
  stand: OnCard | null;
  listed: readonly TunnelDraw[];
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

/** How far any point of an item of this reach comes when its rows change from `a` to `b`, at most, m. */
const cameBy = (a: Float64Array, b: Float64Array, reach: number): number =>
  Math.hypot(a[3]! - b[3]!, a[7]! - b[7]!, a[11]! - b[11]!) + reach * Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!, a[4]! - b[4]!, a[5]! - b[5]!, a[6]! - b[6]!, a[8]! - b[8]!, a[9]! - b[9]!, a[10]! - b[10]!);

const NO_OPTS: PoseOpts = {};
const NOWHERE: Vec3 = { x: Infinity, y: 0, z: 0 };

/** A point in the axes that turn with a body: the ground under it runs through ROOT from one snapshot to the next. */
function onBody(s: SimSnapshot, bodyId: string | null, p: Vec3): Vec3 | null {
  const b = s.bodies.find((x) => x.id === bodyId);
  return b ? quat.rotateInv(b.qFixedToRoot, v3.sub(p, b.rRoot)) : null;
}
/** The vessel in its own axes: an item composed with it is where it is in the vessel. */
const AT_VESSEL: PosePair = { originRelCam: v3.zero(), q: { x: 0, y: 0, z: 0, w: 1 }, prevOriginRelCam: v3.zero(), prevQ: { x: 0, y: 0, z: 0, w: 1 } };

const NO_TUNNEL: TunnelDraw = { solid: null, fading: null, fade: 0 };

export function createVesselVisualFeature(options: VesselVisualOptions = {}): VesselVisualFeature {
  const exteriorGlass = options.exteriorGlass ?? true;
  const fadeSeconds = options.fadeSeconds ?? 1.2;

  let ctx: RenderContext;
  let defs: DefLibrary;
  let batch: MeshBatch;
  /** Shadow casters for the fine and for the coarse every-frame cascades (never drawn into the G-buffer). */
  let fineBatch: MeshBatch;
  let coarseBatch: MeshBatch;
  /** What rests, and what stands about. */
  let onCard: StandBatch;
  /** Null until there is something to draw with. */
  let people: People | null = null;
  /** The part whose cabin the cockpit draws in this picture. */
  let cabin: PartSnapshot | null = null;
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
  /** The things that stand about and have been in the picture, by craft. */
  let stands = new Map<string, Stand>();
  /** The tunnels of the towns by their shape, and those of each thing, by the list it gives them in. */
  const tunnelModels = new Map<string, { levels: ModelHandle[]; pixels: number[]; usedAt: number }>();
  let tunnels = new Map<string, Tunnels>();
  /** Things whose items may still be made in this frame. */
  let posesLeft = 0;
  /** The meshes that are one model for all the parts that have them. */
  const shared = new Map<string, ModelHandle>();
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
    people: 0,
    far: 0,
    resting: 0,
    listed: 0,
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
    const part: BuildingPart = { visual: null, built: null, done: {}, textures: false, behind: forStanding, over: new Promise((resolve) => (over = resolve)), end: () => over() };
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

  /** One LOD of a model on the card. */
  const handleOf = (model: PartModel, i: number): ModelHandle => {
    const same = model.same?.[i];
    const handle = (same && shared.get(same)) || coreOf(ctx).meshes.createModel(lodOf(model, i));
    if (same) shared.set(same, handle);
    return handle;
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
      const left = Object.entries(built).filter(([name]) => !done[name]);
      const inRooms = modelsInRooms(defs.parts[defId]!.form, built);
      const write = (): void =>
        writeSome(left, ([name, model]) => {
          const list = model.lods.map((_, i) => handleOf(model, i));
          const [fine, coarse] = model.casters ?? [Math.min(1, list.length - 1), list.length - 1];
          const pixels = [...(model.lodPixels ?? DEFAULT_LOD_PIXELS).slice(0, list.length - 1), model.leastPixels ?? 0];
          done[name] = { lods: list, pixels, fine: list[fine]!, coarse: list[coarse]!, inRoom: inRooms.has(name) };
        });
      while (left.length > 0) if (!source.step(frameIndex, write)) return;
      // (The part's visual whole again: the functions of the hollow run with the models of the worker's.)
      hollow.models = built;
      const entry: PartModels = { visual: hollow, models: done, texturesSeen: null, behind: false };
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
      models.texturesSeen = Promise.all(Object.values(models.models).flatMap(({ lods }) => lods.map((h) => h.requestTextures(forStanding))));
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

  /** Whether a craft has lost a part its vehicle's file gives it. A design that is in no file may have a hole too. */
  const isBroken = ({ vehicleId, crafts, parts }: DrawnVessel): boolean =>
    (crafts.length > 0 ? crafts : [{ id: null, vehicleId }]).some(({ id, vehicleId: of }) => {
      const has = new Set(parts.filter((p) => id === null || p.craftId === id).map((p) => p.instanceId));
      return !defs.vehicles[of]?.parts.every((p) => has.has(p.id));
    });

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
      entries.push({ craftId: part.craftId, instanceId: part.instanceId, def, models: v, visual: v.visual, anim, lodStates: [], engineAnims, panel, input: { def, modules: part.modules, panel, anim }, seen: false, part: null, tint: null, beside: false, joints: null });
    }
    return { key, entries, shown: entries.length > 0, centre: v3.zero(), radius: -1, stirred: false, tint: null, mixedTint: false, broken: isBroken(vessel), seenAt: -Infinity, drawnAt: -Infinity, roomsShown: false, rest: null, kept: null, far: { model: null, next: null, from: null, lod: newLodState(), checkAt: 0 } };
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
  /** (The camera's copy casts nothing: the caster batches have their own.) */
  const look: InstanceLook & { fade: number } = { bodyFixed: false, fade: 1, castShadow: false };
  const shade: InstanceLook = { bodyFixed: false, moved: undefined, casterOnly: true };
  const lodSelector = new LodSelector();
  let frameIndex = 0;
  /** The eye is in a room of the craft at hand: the windows of all of it are looked out of, and none is drawn. */
  let eyeIn = false;
  /** It can be in the view itself, and not only its shadow; and somebody can look into its rooms. */
  let inView = true;
  let roomsShown = true;
  /** The size a sphere of a metre's radius has where it is, px. */
  let pixelsPerMetre = 0;
  /** Its items may only be made while the frame has poses left: it stands about, and not where the eye is. */
  let canWait = false;
  /**
   * It rests and is being listed: what is drawn goes onto its stand and not into the batches of this frame. `piece` is the number of the
   * item at hand, `at` and `before` where that stands in the craft, now and in the picture before, and `moved` how far it has just come there.
   */
  let listing: Kept | null = null;
  const item: { piece: number; at: Float64Array; before: Float64Array; moved: number } = { piece: 0, at: new Float64Array(12), before: new Float64Array(12), moved: 0 };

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

  /** What a part draws under a name its pose has given. */
  const drawnOf = (e: PartEntry, model: string): DrawnModel => {
    const drawn = e.models.models[model];
    if (!drawn) throw new Error(`vehicle: part "${e.def.id}" posed an unknown model "${model}"`);
    return drawn;
  };

  type ItemSink = (e: PartEntry, part: PartSnapshot, item: number, ...posed: Parameters<PoseSink>) => void;
  /** Every item a part, or the whole craft, poses now. */
  const posePart = (e: PartEntry, sink: ItemSink): void => {
    const { part } = e;
    if (!part) return;
    let item = 0;
    e.visual.pose(e.input, (model, pos, rot, opts) => sink(e, part, item++, model, pos, rot, opts));
  };
  const poseItems = (plan: VesselPlan, sink: ItemSink): void => {
    for (const e of plan.entries) posePart(e, sink);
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
      const h = drawnOf(e, model).lods[0]!;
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

  /** The sphere reaches as far as a piece that a joint has moved out of it, `placed` in the vessel: a mast that runs up. */
  const widen = (plan: VesselPlan, { boundsCenter: [x, y, z], boundsRadius }: ModelHandle, placed: Float64Array, scale: number): void => {
    const { centre } = plan;
    const at = plan.entries[0]?.part?.localPos ?? AT_VESSEL.originRelCam;
    const dx = placed[0]! * x + placed[1]! * y + placed[2]! * z + placed[3]! - at.x - centre.x;
    const dy = placed[4]! * x + placed[5]! * y + placed[6]! * z + placed[7]! - at.y - centre.y;
    const dz = placed[8]! * x + placed[9]! * y + placed[10]! * z + placed[11]! - at.z - centre.z;
    plan.radius = Math.max(plan.radius, Math.hypot(dx, dy, dz) + boundsRadius * scale);
  };

  /** The sphere reaches as far as every piece, wherever its joints have it now. */
  const widenToAll = (plan: VesselPlan): void => {
    poseItems(plan, (e, part, _item, model, pos, rot, opts = NO_OPTS) => {
      placeInVessel(part, pos, rot, opts);
      widen(plan, drawnOf(e, model).lods[0]!, rows, largest(opts.scale));
    });
    plan.stirred = false;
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

  /** What the lamps of the craft at hand get of what they ask for; undefined: nobody said. */
  let power: number | undefined;

  /** Add the item at hand as the camera sees it, or as what casts its shadow. */
  const add = (layer: Layer, handle: ModelHandle, scale: number): void => {
    if (listing) listing.stand.draw(layer, handle, item.piece, scale, layer === SEEN ? look.fade : 1, item.moved);
    else if (layer === SEEN) batch.addRows(handle, rows, prevRows, scale, look);
    else {
      shade.bodyFixed = look.bodyFixed;
      shade.moved = look.moved;
      (layer === FINE ? fineBatch : coarseBatch).addRows(handle, rows, rows, scale, shade);
    }
  };
  /** What is listed is no longer so when the eye, `at` metres off, has gone `by` metres or the lens does as much. */
  const holdsFor = (by: number, at: number): void => {
    if (!listing || by === Infinity) return;
    listing.slack = Math.min(listing.slack, by);
    listing.share = Math.min(listing.share, by / (at + by));
  };

  /**
   * Add the item whose place `rows` and `prevRows` hold (camera-relative) to the batches: the LOD the camera sees, and its casters.
   */
  const addItem = (e: PartEntry, part: PartSnapshot, { lods, pixels, fine, coarse, inRoom }: DrawnModel, state: LodState, scale: number, opts: PoseOpts, fade: number, casts: boolean, fineCasts: boolean): void => {
    if (inRoom && !roomsShown) return;
    const itemFade = opts.fade === undefined ? fade : fade * opts.fade;
    if (itemFade <= 0.01) return;
    const { boundsCenter, boundsRadius } = lods[0]!;
    const [x, y, z] = boundsCenter;
    const size = lodSelector.sizePxAt(rows[0]! * x + rows[1]! * y + rows[2]! * z + rows[3]!, rows[4]! * x + rows[5]! * y + rows[6]! * z + rows[7]!, rows[8]! * x + rows[9]! * y + rows[10]! * z + rows[11]!, boundsRadius * scale);
    if (inView) {
      const draw = lodSelector.pick(state, size, pixels, pixels.length + 1);
      holdsFor(lodSelector.margin(state, size, boundsRadius * scale, pixels, pixels.length + 1), lodSelector.distanceAt(size, boundsRadius * scale));
      const solid = lods[draw.solid];
      // (Too small to be seen, and nothing is left of the fade it went with.)
      if (!solid && draw.fading < 0) return;
      look.temperature = opts.cold ? 0 : Math.max(part.tempSkin, opts.temperature ?? 0);
      look.soot = opts.soot ?? e.anim.soot;
      look.frost = opts.frost ?? Math.max(0, e.anim.frost);
      look.fade = itemFade;
      look.emissiveScale = opts.emissive ?? power;
      look.tint = e.tint;
      if (listing) {
        listing.stand.put(item.piece, item.at, item.before, look);
        if (draw.fading >= 0) listing.again = true;
      }
      if (solid) add(SEEN, solid, scale);
      if (itemFade < 1 || draw.fading >= 0) stats.fading++;
      if (draw.fading >= 0 && draw.fade > 0.01) {
        look.fade = itemFade * draw.fade;
        add(SEEN, lods[draw.fading]!, scale);
      }
    } else {
      const least = pixels[pixels.length - 1]!;
      const at = lodSelector.distanceAt(size, boundsRadius * scale);
      holdsFor(Math.abs(at - lodSelector.distanceAt(least, boundsRadius * scale)), at);
      if (size < least) return;
      listing?.stand.put(item.piece, item.at, item.at, null);
    }
    if (casts && opts.castShadow !== false && itemFade >= CASTS_FROM) {
      if (fineCasts) add(FINE, fine, scale);
      // (The hull round a room casts its shadow at that scale.)
      if (!inRoom) add(COARSE, coarse, scale);
    }
    stats.instances++;
  };

  /** What shines or glows by itself: the far model does not. */
  const shining = (opts: PoseOpts): boolean => (opts.emissive ?? 0) > 0 || (opts.temperature ?? 0) > GLOW_TEMPERATURE;
  /**
   * Whether an item is drawn beside a far model: what shines, and what a joint has moved. Craft of one design have such pieces where
   * each has put them, and one far model between them.
   */
  const isBeside = (e: PartEntry, model: string, opts: PoseOpts): boolean => {
    if (shining(opts) || opts.moved !== true) return shining(opts);
    const radius = drawnOf(e, model).lods[0]!.boundsRadius * largest(opts.scale);
    const at = lodSelector.distanceAt(pixelsPerMetre, 1);
    holdsFor(Math.abs(at - lodSelector.distanceAt(BESIDE_PIXELS, radius)), at);
    return radius * pixelsPerMetre >= BESIDE_PIXELS;
  };

  /** The craft from its parts, posed now; `beside`: what is drawn beside a far model. */
  const drawPosed = (plan: VesselPlan, glass: boolean, fade: number, casts: boolean, fineCasts: boolean, beside: boolean): void => {
    for (const entry of plan.entries) {
      if (beside && !entry.beside) continue;
      posePart(entry, (e, part, item, model, pos, rot, opts = NO_OPTS) => {
        const state = (e.lodStates[item] ??= newItemState());
        if ((model === 'glass' && !glass) || (opts.pane && eyeIn) || (beside && !isBeside(e, model, opts))) return;
        const drawn = drawnOf(e, model);
        placeInVessel(part, pos, rot, opts, ownRows);
        widen(plan, drawn.lods[0]!, ownRows, largest(opts.scale));
        placeItem(ownRows, state, model);
        addItem(e, part, drawn, state, largest(opts.scale), opts, fade, casts && (!beside || opts.moved === true), fineCasts);
      });
    }
  };

  /** What a part, and a craft, is posed from now. */
  const partFrom = ({ input, part, anim, tint }: PartEntry): PosedFrom['parts'][number] => ({
    modules: input.modules, channels: Array.from(input.channels?.values ?? []), pos: part?.localPos ?? v3.zero(), rot: part?.localRot ?? AT_VESSEL.q, anim: { ...anim }, tint,
  });
  const posedFrom = (plan: VesselPlan, glass: boolean): PosedFrom => ({ glass, parts: plan.entries.map(partFrom) });

  /** Whether a part, and a craft, still looks as it did when it was posed from `from`. */
  const partLooksLike = ({ part: p, input, anim, tint }: PartEntry, from: PosedFrom['parts'][number]): boolean =>
    p !== null && sameAnim(from.anim, anim) && samePlace(from.pos, p.localPos, from.rot, p.localRot) && sameTint(from.tint, tint) && posedAlike(from.modules, input.modules) && channelsAlike(from.channels, input.channels);
  const looksLike = (plan: VesselPlan, from: PosedFrom, glass: boolean): boolean => from.glass === glass && plan.entries.every((e, i) => partLooksLike(e, from.parts[i]!));

  /** Poses the `i`th part again into the items it has; false: it has others now. */
  const poseAgain = (plan: VesselPlan, rest: Rest, entry: PartEntry, i: number): boolean => {
    let k = rest.first[i]!;
    const end = rest.first[i + 1]!;
    let same = entry.part !== null;
    posePart(entry, (e, part, _item, model, pos, rot, opts = NO_OPTS) => {
      if (!same || (model === 'glass' && !rest.from.glass)) return;
      const it = rest.items[k++];
      if (!it || k > end || it.model !== model) {
        same = false;
        return;
      }
      placeInVessel(part, pos, rot, opts, ownRows);
      const mesh = it.drawn.lods[0]!;
      const came = cameBy(it.rows, ownRows, Math.hypot(...mesh.boundsCenter) + mesh.boundsRadius);
      if (came > 0) {
        widen(plan, mesh, ownRows, largest(opts.scale));
        // (No frame takes as long as the next: see RestTracker.)
        it.step = frameIndex - it.movedAt < LONGEST_TURN ? Math.max(came, it.step * 0.9) : came;
        it.movedAt = frameIndex;
        it.rows.set(ownRows);
      }
      it.scale = largest(opts.scale);
      it.opts = { ...opts };
    });
    if (!same || k !== end) return false;
    rest.version++;
    rest.from.parts[i] = partFrom(entry);
    return true;
  };

  /** The items of a craft at rest: those of the frame before, but for the parts of it that have changed. */
  const restOf = (plan: VesselPlan, glass: boolean): Rest => {
    const { rest } = plan;
    if (rest && rest.from.glass === glass && plan.entries.every((e, i) => partLooksLike(e, rest.from.parts[i]!) || poseAgain(plan, rest, e, i))) return rest;
    const items: RestItem[] = [];
    const starts = plan.entries.map((entry) => {
      const start = items.length;
      posePart(entry, (e, part, item, model, pos, rot, opts = NO_OPTS) => {
        const state = (e.lodStates[item] ??= newItemState());
        if (model === 'glass' && !glass) return;
        const drawn = drawnOf(e, model);
        placeInVessel(part, pos, rot, opts);
        widen(plan, drawn.lods[0]!, rows, largest(opts.scale));
        items.push({ entry: e, model, drawn, state, rows: rows.slice(), scale: largest(opts.scale), opts: { ...opts }, movedAt: -Infinity, step: 0 });
      });
      return start;
    });
    return (plan.rest = { items, first: [...starts, items.length], from: posedFrom(plan, glass), version: 0 });
  };

  /** Lists the craft from the items it has. False: they are still to be made, in a later frame. */
  const drawResting = (plan: VesselPlan, glass: boolean, casts: boolean, fineCasts: boolean, fade: number, beside: boolean): boolean => {
    if (!plan.rest && canWait) {
      if (posesLeft <= 0) {
        behind = listing!.again = true;
        return false;
      }
      posesLeft--;
    }
    const { items } = restOf(plan, glass);
    const kept = listing!;
    plan.stirred = false;
    for (const [i, it] of items.entries()) {
      const { entry, model, opts } = it;
      const { part } = entry;
      if (!part || (opts.pane && (eyeIn || !inView))) continue;
      if (beside && !isBeside(entry, model, opts)) continue;
      item.piece = i + 1;
      item.at = it.rows;
      // What moves in a craft that rests is no part of the ground: a shadow map that is taken in turn would keep it where it was.
      const stirs = frameIndex - it.movedAt < LONGEST_TURN;
      item.moved = stirs ? it.step : 0;
      kept.again ||= stirs;
      if (inView) {
        // (It was drawn in every picture since it was listed.)
        if (it.state.frame === kept.listedAt && kept.shownAt === frameIndex - 1) it.state.frame = frameIndex - 1;
        item.before = stoodBefore(it.state, frameIndex, model, it.rows);
        // (What is told to have come a step is told in the next picture that it stands.)
        kept.again ||= it.state.moved;
      }
      rowsMul(rows, vesselRows, it.rows);
      addItem(entry, part, it.drawn, it.state, it.scale, opts, fade, casts && (!beside || opts.moved === true), fineCasts);
    }
    return true;
  };

  /** The arrays of a mesh that a far model is made from, one object a mesh (a craft poses many a mesh several times). */
  const farMeshes = new WeakMap<object, FarItem['mesh']>();
  /** The far model that shows the craft as it is posed now: asked for when no craft was like this before. */
  const farOf = (plan: VesselPlan, glass: boolean, frameIndex: number, forStanding: boolean): FarModel | null => {
    const items: FarItem[] = [];
    const anchor = anchorOf(plan);
    let key = '';
    for (const e of plan.entries) e.beside = false;
    poseItems(plan, (e, part, _item, model, pos, rot, opts = NO_OPTS) => {
      if (opts.moved || opts.emissive !== undefined || opts.temperature !== undefined) e.beside = true;
      const { lods, leastPixels } = e.visual.models[model]!;
      if (opts.moved || (model === 'glass' && !glass) || (opts.fade ?? 1) < 0.5 || leastPixels !== undefined) return;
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
    const used = new Set([...plans.values(), ...[...stands.values(), ...ghosts].map((x) => x.plan)].flatMap((p) => [p.far.model, p.far.next]));
    const idle = [...farModels].filter(([, f]) => f.handle && !used.has(f)).sort(([, a], [, b]) => a.usedAt - b.usedAt);
    for (const [key, far] of idle.slice(0, farModels.size - FAR_MODELS)) {
      far.handle!.destroy();
      farModels.delete(key);
    }
  };

  const farRows = new Float64Array(12);
  const drawFar = (far: FarModel, plan: VesselPlan, parent: PosePair, glass: boolean, fade: number, casts: boolean, fineCasts: boolean, rests: boolean): void => {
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
    if (listing) {
      item.piece = 0;
      item.moved = 0;
      instanceRows((item.at = farRows), anchor, AT_VESSEL.q, 1, 1, 1);
      listing.stand.put(0, farRows, farRows, look);
    }
    if (inView) add(SEEN, handle, 1);
    if (fade < 1) stats.fading++;
    if (casts && fade >= CASTS_FROM) {
      if (fineCasts) add(FINE, handle, 1);
      add(COARSE, handle, 1);
    }
    stats.instances++;
    stats.far++;
    if (!plan.entries.some((e) => e.beside)) return;
    if (rests) drawResting(plan, glass, casts, fineCasts, fade, true);
    else drawPosed(plan, glass, fade, casts, fineCasts, true);
  };

  /** The eye in the axes of a part. */
  const eyeAt = (part: PartSnapshot, parent: PosePair): Vec3 => quat.rotateInv(part.localRot, v3.sub(quat.rotateInv(parent.q, v3.neg(parent.originRelCam)), part.localPos));
  const inRoomOf = (form: FormDef, channels: PartChannels | null, eye: Vec3): boolean => form.zones.some((z) => present(form, z.when, channels) && inZone(z, eye, LEAN));

  /** Whether the eye is in a room of the part or in one of its seats. What has panes and no room is one itself: a jeep, whose driver sits in the open. */
  const eyeWithin = ({ part, def: { form }, input, visual }: PartEntry, parent: PosePair): boolean => {
    if (!part || !form) return false;
    const eye = eyeAt(part, parent);
    if (form.stations.some((s) => s.profile !== null && v3.dist(v3.fromTuple(s.eye), eye) < SEATED)) return true;
    if (form.zones.length > 0) return inRoomOf(form, input.channels ?? null, eye);
    if (!Object.values(visual.models).some((m) => m.piece?.pane)) return false;
    const { min, max } = form.envelope;
    return [eye.x, eye.y, eye.z].every((c, a) => c > min[a]! && c < max[a]!);
  };

  /** One craft into the batches: its far model, its parts, or for a moment one dithered over the other. `standing`: it is a thing that stands about. */
  const drawVessel = (frame: FrameContext, id: string, plan: VesselPlan, parent: PosePair, centre: Vec3, fade: number, atRest: boolean, moved: number | undefined, standing = false): void => {
    const inside = frame.camera.insideVesselId === id;
    const glass = exteriorGlass && !inside;
    const isNear = (): boolean => v3.len(centre) < plan.radius * BOUNDS_SLACK;
    const isSeen = (): boolean => isNear() || viewCull.visible(centre, plan.radius * BOUNDS_SLACK, v3.zero(), 0);
    const wasSeen = plan.seenAt >= frameIndex - 1;
    inView = isSeen();
    if (!inView && plan.stirred) {
      // (A mast that ran up behind the player's back, or while only the far model was drawn.)
      widenToAll(plan);
      inView = isSeen();
    }
    const near = isNear();
    if (inView) {
      // Seen again, it stands as a craft seen for the first time: every LOD picked afresh, none fading.
      if (!wasSeen) freshLods(plan);
      plan.seenAt = frameIndex;
    }
    look.bodyFixed = atRest;
    look.moved = moved;
    instanceRows(vesselRows, parent.originRelCam, parent.q, 1, 1, 1);
    instanceRows(prevVesselRows, parent.prevOriginRelCam, parent.prevQ, 1, 1, 1);
    const light = frame.shadowDirRoot ?? frame.sun.dirRoot;
    const fineCasts = v3.len(v3.addScaled(centre, light, -v3.dot(centre, light))) - plan.radius * BOUNDS_SLACK < FINE_CASTER_REACH;
    eyeIn = near && plan.entries.some((e) => eyeWithin(e, parent));
    plan.roomsShown = roomsShown = inside || eyeIn || plan.broken || plan.entries.some(({ def: { form }, input }) => form && ajar(form, input.channels ?? null));
    // ---- far or not
    const far = plan.far;
    const size = lodSelector.sizePxAt(centre.x, centre.y, centre.z, plan.radius);
    pixelsPerMetre = size / plan.radius;
    if (!inside && size < FAR_PIXELS[0]! * FAR_AHEAD) {
      if (frame.frameIndex >= far.checkAt) {
        const same = far.from !== null && looksLike(plan, far.from, glass);
        if (!same && farPoses > 0) {
          farPoses--;
          far.next = farOf(plan, glass, frame.frameIndex, standing);
          far.from = posedFrom(plan, glass);
          far.checkAt = frame.frameIndex + FAR_CHECK_FRAMES;
        } else if (same) far.checkAt = frame.frameIndex + FAR_CHECK_FRAMES;
      }
      if (far.next?.handle || !far.model) far.model = far.next;
      if (!far.from && standing) behind = true;
      else if (!far.from) farPutOff = true;
    }
    const glows = plan.entries.some((e) => (e.part?.tempSkin ?? 0) > GLOW_TEMPERATURE);
    const level = lodSelector.pick(far.lod, size, FAR_PIXELS, far.model?.handle && !glows && !inside ? 2 : 1);
    const { solid, fading } = level;
    const over = fade * level.fade;
    const rests = atRest || standing;
    canWait = standing && !near;
    const at = (lod: number, coverage: number, casts: boolean): void => {
      plan.drawnAt = frameIndex;
      if (lod === 1) drawFar(far.model!, plan, parent, glass, coverage, casts, fineCasts, rests);
      else if (rests) {
        if (drawResting(plan, glass, casts, fineCasts, coverage, false)) stats.resting++;
        else if (far.model?.handle) drawFar(far.model, plan, parent, glass, coverage, casts, fineCasts, rests);
        else plan.drawnAt = -Infinity;
      } else drawPosed(plan, glass, coverage, casts, fineCasts, false);
    };
    const all = (): void => {
      at(solid, fade, true);
      if (inView && fading >= 0 && over > 0.01) at(fading, over, false);
    };
    if (!rests) {
      plan.rest = plan.kept = null;
      all();
      return;
    }
    // ---- at rest: what the card has of it is shown, and listed first where that is no longer so
    if (!plan.kept || plan.kept.stand.gone) plan.kept = { stand: onCard.stand(), from: [], tint: null, eye: v3.zero(), lens: 1, slack: 0, share: 0, again: true, listedAt: -Infinity, shownAt: -Infinity, drawn: false, adds: { instances: 0, fading: 0, far: 0, resting: 0 } };
    const kept = plan.kept;
    const parts = solid !== 1 || fading === 0 || plan.entries.some((e) => e.beside);
    const rest = parts && plan.rest ? restOf(plan, glass) : null;
    const from = [parts, solid, fading, fade, glows, inView, roomsShown, eyeIn, glass, fineCasts, power, solid === 1 || fading === 1 ? far.model : null, rest, rest?.version];
    const eye = quat.rotateInv(parent.q, v3.neg(parent.originRelCam));
    const lens = lodSelector.distanceAt(1, 1);
    const holds = v3.dist(eye, kept.eye) / kept.slack + Math.abs(lens / kept.lens - 1) / kept.share < 1;
    if (kept.again || glows || fading >= 0 || !sameTint(kept.tint, plan.tint) || from.some((x, i) => x !== kept.from[i]) || !holds) {
      const before = { ...stats };
      Object.assign(kept, { from, tint: plan.tint, eye, lens, slack: Infinity, share: Infinity, again: false });
      kept.stand.clear();
      listing = kept;
      all();
      listing = null;
      // (Its items may have been made by this.)
      kept.from = [...from.slice(0, -2), plan.rest && parts ? plan.rest : null, parts ? plan.rest?.version : undefined];
      kept.listedAt = frameIndex;
      kept.drawn = plan.drawnAt === frameIndex;
      for (const k of ['instances', 'fading', 'far', 'resting'] as const) kept.adds[k] = stats[k] - before[k];
      stats.listed++;
    } else {
      plan.drawnAt = kept.drawn ? frameIndex : -Infinity;
      if (far.model && kept.adds.far > 0) far.model.usedAt = frameIndex;
      for (const k of ['instances', 'fading', 'far', 'resting'] as const) stats[k] += kept.adds[k];
    }
    kept.shownAt = frameIndex;
    kept.stand.show(vesselRows, prevVesselRows, atRest ? 0 : (moved ?? Infinity));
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

  /** The tunnels between the houses of the towns: each shape is made once, when it is first to be seen. */
  const drawTunnels = (frame: FrameContext, things: readonly StandingSnapshot[]): void => {
    const before = tunnels;
    tunnels = new Map();
    for (const t of things) {
      const pose = t.tunnels && frame.vesselPose(t.craft);
      if (!pose) continue;
      let own = before.get(t.craft);
      if (!own || own.from !== t.tunnels || own.parts !== t.parts) {
        const made = tunnelLookOf(t.parts.map((p) => defs.parts[p.def]));
        own = { from: t.tunnels, parts: t.parts, each: made ? placeTunnels(t.tunnels!, made) : [], lods: [], stand: own?.stand ?? null, listed: [] };
      }
      tunnels.set(t.craft, own);
      const { each, lods } = own;
      const shown = each.map(({ key, tunnel, p, q }, i): TunnelDraw => {
        let model = tunnelModels.get(key);
        if (model) model.usedAt = frame.frameIndex;
        const at = v3.add(pose.originRelCam, quat.rotate(pose.q, p));
        const across = v3.dist(tunnel.rings[0]![0]!, tunnel.rings[1]![2]!);
        if (lodSelector.sizePxAt(at.x, at.y, at.z, across / 2) < BEGIN_PIXELS) return NO_TUNNEL;
        // (It comes with the house it runs out of; the one somebody stands in waits for nothing.)
        if (!stands.has(t.craft) && v3.len(at) >= across) return NO_TUNNEL;
        if (!model) {
          const made = source.step(frame.frameIndex, () => {
            const { data, lodPixels } = tunnelModel(tunnel);
            const levels = data.lods.map((lod, l) => coreOf(ctx).meshes.createModel({ ...data, name: `${data.name}.lod${l}`, lods: [lod] }));
            tunnelModels.set(key, (model = { levels, pixels: lodPixels, usedAt: frame.frameIndex }));
            for (const level of levels) void level.requestTextures(true);
          });
          if (!made) behind = true;
        }
        if (!model) return NO_TUNNEL;
        const { levels, pixels } = model;
        const { boundsCenter, boundsRadius } = levels[0]!;
        const turned = quat.mul(pose.q, q);
        const draw = lodSelector.pick((lods[i] ??= newLodState()), lodSelector.sizePx(at, turned, boundsCenter, boundsRadius), pixels, levels.length);
        // (Out of the picture it keeps no level: turned to, it stands at its own, as a craft does, and fades from none.)
        if (!viewCull.visible(v3.add(at, quat.rotate(turned, v3.fromTuple(boundsCenter))), boundsRadius, v3.zero(), 0)) lods[i] = newLodState();
        return { solid: levels[draw.solid]!, fading: draw.fading >= 0 && draw.fade > 0.01 ? levels[draw.fading]! : null, fade: draw.fade };
      });
      if (shown.every((d) => !d.solid)) continue;
      instanceRows(vesselRows, pose.originRelCam, pose.q, 1, 1, 1);
      instanceRows(prevVesselRows, pose.prevOriginRelCam, pose.prevQ, 1, 1, 1);
      if (!own.stand || own.stand.gone) Object.assign(own, { stand: onCard.stand(), listed: [] });
      const { stand, listed } = own;
      if (shown.length !== listed.length || shown.some((d, i) => d.solid !== listed[i]!.solid || d.fading !== listed[i]!.fading || d.fade !== listed[i]!.fade)) {
        own.listed = shown;
        stand!.clear();
        for (const [i, { solid, fading, fade }] of shown.entries()) {
          if (!solid) continue;
          instanceRows(ownRows, each[i]!.p, each[i]!.q, 1, 1, 1);
          stand!.put(i, ownRows, ownRows, {});
          for (const layer of [SEEN, FINE, COARSE] as const) stand!.draw(layer, solid, i, 1, 1, 0);
          if (fading) stand!.draw(SEEN, fading, i, 1, fade, 0);
        }
      }
      stand!.show(vesselRows, prevVesselRows, pose.atRest === true ? 0 : (pose.moved ?? Infinity));
    }
    for (const [key, { levels, usedAt }] of tunnelModels) {
      if (usedAt === frame.frameIndex) continue;
      for (const level of levels) level.destroy();
      tunnelModels.delete(key);
    }
  };

  /** Every level of a craft is picked afresh, and none of its parts has come from anywhere. */
  const freshLods = (plan: VesselPlan): void => {
    for (const e of plan.entries) for (const state of e.lodStates) Object.assign(state, newLodState(), { frame: -2 });
    plan.far.lod = newLodState();
    plan.far.checkAt = 0;
    if (plan.kept) plan.kept.again = true;
  };

  /** A thing that is built otherwise than it was goes on at the levels its parts have, and as its far model until there is the new one. */
  const goOn = (plan: VesselPlan, was: VesselPlan): void => {
    for (const e of plan.entries) e.lodStates = was.entries.find((x) => x.instanceId === e.instanceId && x.def === e.def)?.lodStates ?? [];
    plan.far = { ...was.far, from: null, checkAt: 0 };
    plan.seenAt = was.seenAt;
  };

  /** The middle of a craft, camera-relative. */
  const centreOf = (plan: VesselPlan, parent: PosePair): Vec3 => {
    if (plan.radius < 0) measure(plan);
    return v3.add(parent.originRelCam, quat.rotate(parent.q, v3.add(anchorOf(plan), plan.centre)));
  };

  /** What stands about: the plan of a thing when it can be seen, made again when it is built otherwise, and its joints where it has them. */
  const drawStanding = (frame: FrameContext, { standing: things = [], followedVesselId }: SimSnapshot): void => {
    const before = stands;
    stands = new Map();
    behind = false;
    posesLeft = POSED_A_FRAME;
    if (things.length === 0 || followedVesselId !== first.craft || stats.waiting > 0 || stats.building > 0) Object.assign(first, { craft: followedVesselId, whole: 0, since: frame.realTime, over: false });
    else if (!first.over) {
      first.whole = coreOf(ctx).isIdle() ? first.whole + 1 : 0;
      first.over = first.whole >= WHOLE_FRAMES || frame.realTime - first.since > WAIT_AT_MOST;
    }
    for (const t of things) {
      const had = before.get(t.craft);
      if (had) stands.set(t.craft, had);
      const pose = frame.vesselPose(t.craft);
      if (!pose) continue;
      stats.standing++;
      const at = pose.originRelCam;
      if (lodSelector.sizePxAt(at.x, at.y, at.z, t.radius) < BEGIN_PIXELS || (t.body !== null && !inPicture(frame, t.body, at, t.radius))) continue;
      let plan = had?.plan;
      if (had?.parts !== t.parts) {
        // (The house somebody is in waits for nothing; nor does one whose parts are all in: a craft that goes home stands there in the next picture.)
        const here = v3.len(at) < t.radius && t.parts.some((p) => {
          const form = defs.parts[p.def]?.form;
          return form && inRoomOf(form, p.channels ?? null, eyeAt(p, pose));
        });
        const vessel: DrawnVessel = { vehicleId: t.vehicleId, situation: 'landed', crafts: [], parts: t.parts };
        const waits = !first.over && !here && t.parts.some((p) => canBeDrawn(defs.parts[p.def]) && !visuals.has(p.def) && !unbuilt.has(p.def));
        const anims = t.parts.map((): PartAnim => ({ ...NEUTRAL_ANIM, frost: -1 }));
        const built = waits ? null : buildPlan(t.craft, vessel, (i) => anims[i]!, !here);
        if (built) {
          advance(vessel, built, 0, true);
          if (plan) goOn(built, plan);
          // (What was in the picture before, as this or as a craft that went home, is in the next.)
          if (plan || frame.prevSnapshot.vessels.some((v) => v.crafts.some((c) => c.id === t.craft))) posesLeft++;
          stands.set(t.craft, { parts: t.parts, plan: (plan = built) });
        } else if (here) stats.waiting++;
        else behind = true;
      }
      if (!plan) continue;
      if (!plan.shown) {
        stats.notShown++;
        continue;
      }
      for (const e of plan.entries) {
        const has = e.part?.channels ?? null;
        const joints = t.channels[e.instanceId] ?? null;
        if (joints === e.joints || !has) continue;
        e.joints = joints;
        e.input.channels = joints ? { names: has.names, values: Float64Array.from(joints) } : has;
        plan.stirred = true;
      }
      stats.standingDrawn++;
      power = t.power;
      lightVessel(frame, plan, pose);
      drawVessel(frame, t.craft, plan, pose, centreOf(plan, pose), 1, pose.atRest === true, pose.moved, true);
      power = undefined;
    }
  };

  /** What carries whoever is on a craft; null: nothing of it is in this picture. */
  const rideOf = (craft: string): Ride | null => {
    const vessel = latest!.vessels.find((v) => v.crafts.some((c) => c.id === craft));
    const plan = vessel ? plans.get(vessel.id) : stands.get(craft)?.plan;
    if (plan?.drawnAt !== frameIndex) return null;
    const { entries, roomsShown } = plan;
    if (!vessel) return { pose: latest!.standing!.find((t) => t.craft === craft)!.poseRoot, parts: entries, roomsShown, cabin: null };
    return { pose: { p: vessel.rRoot, q: vessel.q }, parts: entries.filter((e) => e.craftId === craft), roomsShown, cabin: cabin?.craftId === craft ? cabin.instanceId : null };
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
    async askTextures(vehicleId, behind = false) {
      const seen: Promise<unknown>[] = [];
      const named = vehicleId === undefined ? undefined : defs.vehicles[vehicleId];
      for (const vehicle of vehicleId === undefined ? presentableVehicles(defs) : named ? [named] : []) {
        for (const p of vehicle.parts) {
          if (!canBeDrawn(defs.parts[p.def])) continue;
          const models = visualOf(p.def, behind);
          if (models) seen.push(askTextures(models, behind));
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
    head: () => people?.head() ?? null,

    init(c) {
      ctx = c;
      defs = c.defs;
      batch = coreOf(c).meshes.createBatch('vehicle');
      fineBatch = coreOf(c).meshes.createBatch('vehicle-casters-fine');
      coarseBatch = coreOf(c).meshes.createBatch('vehicle-casters-coarse');
      onCard = coreOf(c).meshes.createStands('standing');
      registerCoarseTextures(coreOf(c).meshes);
      coreOf(c).completeWhen(() => building.size === 0 && farDue.size === 0 && !behind && people!.complete() && coreOf(c).meshes.loads().behind === 0);
      // NOTHING IS GENERATED HERE (the start built every part of every presentable vehicle on the main thread:
      // 25 parts in 0.49 s for a menu that shows no craft). A part is asked for when the first vessel that has
      // it is in the scene, or ahead by `askTextures`: every part of that craft at once, so staging builds no
      // geometry in a frame either.
      source = options.models ?? sharedModelSource(defs);
      const { groundHeight } = options;
      const ground = groundHeight && ((bodyId: string, dir: Vec3): number | null => {
        const height = groundHeight(bodyId, dir);
        return height === null ? null : defs.bodies[bodyId]!.radius + height;
      });
      people = createPeople({
        defs, batches: { seen: batch, fine: fineBatch, coarse: coarseBatch }, castReach: FINE_CASTER_REACH, lods: lodSelector, cull: viewCull, source, handleOf, rideOf,
        ground, most: options.people ?? MOST_PEOPLE, report: (message) => coreOf(c).reportError(message),
      });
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
      onCard.begin(frame);
      stats.instances = 0;
      stats.fading = 0;
      stats.vessels = 0;
      stats.culled = 0;
      stats.standing = 0;
      stats.standingDrawn = 0;
      stats.far = 0;
      stats.resting = 0;
      stats.listed = 0;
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
          continue;
        }
        drawVessel(frame, vessel.id, plan, pose, centre, 1, pose.atRest === true, undefined);
      }
      drawStanding(frame, snapshot);
      drawTunnels(frame, snapshot.standing ?? []);
      cabin = snapshot.people?.length ? (cabinsInTurn(snapshot, frame.camera.insideVesselId)[0]?.cabin.part ?? null) : null;
      people!.draw(frame, stats.waiting > 0 || stats.building > 0);
      const { stats: drawn } = people!;
      stats.people = drawn.people;
      stats.instances += drawn.instances;
      stats.fading += drawn.fading;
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
      onCard.finish();
      stats.ghosts = ghosts.length;
      ctx.perf.cpuEnd('vehicle.instances');
      stats.updateMs = performance.now() - t0;
      ctx.perf.counter('vehicle.instances', stats.instances);
    },

    drawGBuffer(_frame, pass) {
      batch.drawGBuffer(pass);
      onCard.drawGBuffer(pass);
      stats.triangles = batch.stats.triangles + onCard.stats.triangles;
      ctx.perf.counter('vehicle.triangles', stats.triangles);
    },

    drawShadow(_frame, pass, cascade: ShadowCascadeView) {
      const fine = cascade.texelSize <= FINE_CASTER_TEXEL;
      const casters = fine ? fineBatch : coarseBatch;
      const before = casters.stats.shadowTriangles + onCard.stats.shadowTriangles;
      casters.drawShadow(pass, cascade);
      onCard.drawShadow(pass, cascade, fine ? FINE : COARSE);
      stats.shadowTriangles += casters.stats.shadowTriangles + onCard.stats.shadowTriangles - before;
    },

    // (Busy while a part that was asked for is on its way: a picture is not taken of a scene whose craft is not in.)
    isIdle: () => [...building.values(), ...farDue].every((x) => x.behind) && !farPutOff && coreOf(ctx).meshes.isIdle(),

    /**
     * Frame-exact capture: every LOD is chosen afresh from where the camera stands, without
     * the hysteresis of where it stood before and without a cross-fade in progress.
     */
    resetTemporal() {
      for (const plan of [...plans.values(), ...[...stands.values(), ...ghosts].map((x) => x.plan)]) freshLods(plan);
      tunnels = new Map();
      people?.forget();
    },

    dispose() {
      batch.destroy();
      fineBatch.destroy();
      coarseBatch.destroy();
      onCard.destroy();
      for (const h of new Set([...visuals.values()].flatMap((v) => Object.values(v.models).flatMap((m) => m.lods)).concat([...shared.values()]))) h.destroy();
      visuals.clear();
      people?.forget();
      shared.clear();
      for (const f of farModels.values()) f.handle?.destroy();
      farModels.clear();
      farDue.clear();
      plans.clear();
      stands.clear();
      for (const { levels } of tunnelModels.values()) for (const level of levels) level.destroy();
      tunnelModels.clear();
      history.clear();
      latest = null;
    },
  };
  return feature;
}
