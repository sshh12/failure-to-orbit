/**
 * createVesselVisualFeature: draws every vessel of the snapshot (the active vehicle, spent stages, fairing
 * petals, launch clamps, debris) from its PartSnapshot poses and module states through the render core's
 * mesh system.
 *
 *  - One model set per part definition, generated once from data/defs/visuals/parts (generator registry).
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
 *  - Every vessel instance is a MOVING shadow caster: it is drawn only into cascades that are re-rendered
 *    every frame. `stats.staggeredSubmissions` counts the staggered cascades into which
 *    a shadow draw of this feature put any triangle (measured on the mesh batches), and stays 0.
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
import type { FrameContext, RenderContext, RenderFeature, ShadowCascadeView } from '@/core/contracts/render';
import type { ModuleState, PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { observeFrame, rebaseHeldAt } from '@/core/access/frameAccess';
import { isPresentableVessel, partHasVisual, presentableVehicles } from '@/core/access/presentable';
import { craftIdOf, craftOf, partKeyOf } from '@/core/access/snapshotAccess';
import { FrameEpochTracker, rebasePoint, rebaseVelocity } from '@/core/math/frame';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { coreOf, type MeshBatch, type MeshInstance, type ModelHandle, type TemporalFeature } from '@/render/core';
import { composeItem, newItemPose } from './instancePose';
import { DEFAULT_LOD_PIXELS, LodSelector, newLodState, type LodState } from './lod';
import { registerCoarseTextures } from './materials';
import { hollowPart, type BuiltModels } from './modelBuild';
import { sharedModelSource, type ModelSource } from './modelSource';
import { engineMounts } from './mounts';
import { nozzleEquilibrium, stepNozzleTemp } from './nozzleHeat';
import { PartHistory } from './partHistory';
import type { PartAnim, PartVisual, PoseInput, PoseOpts } from './parts/types';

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
  /** Seconds a removed (expired) vessel takes to fade out (default 1.2). */
  fadeSeconds?: number;
  /** Most local lights this feature registers per frame (default 4 of the core's 16). */
  maxLights?: number;
  /**
   * Where the parts' geometry is built (modelSource.ts). Default: the page's worker, shared with the site
   * feature (`sharedModelSource`); a unit test or a headless count passes `directModelSource(defs)`.
   */
  models?: ModelSource;
}

export interface VesselVisualStats {
  vessels: number;
  instances: number;
  /** Triangles submitted to the G-buffer / to shadow cascades in the last frame. */
  triangles: number;
  shadowTriangles: number;
  /** drawShadow calls for staggered cascades and for every-frame cascades since the feature started. */
  staggeredCascades: number;
  everyFrameCascades: number;
  /** Staggered cascades into which a shadow draw of this feature put triangles (measured): must stay 0. */
  staggeredSubmissions: number;
  ghosts: number;
  lights: number;
  /**
   * Items drawn with partial (dithered) coverage in the last frame: LOD cross-fades in progress and vessels
   * fading out. 0 whenever the camera and the vessels have been still for a moment.
   */
  fading: number;
  /** CPU time of the last instance update, ms. */
  updateMs: number;
  /** Vessels of the last frame that were not drawn because they are not presentable (`status()` says which vehicles). */
  notShown: number;
  /**
   * Vessels of the last frame that were not drawn YET: the geometry of one of their parts is still on its way
   * (a craft is drawn whole or not at all), and the parts that are on their way now. The feature is not idle
   * while there are any.
   */
  waiting: number;
  building: number;
}

export interface VesselVisualFeature extends RenderFeature, TemporalFeature {
  readonly stats: VesselVisualStats;
  /**
   * What the feature does not draw, and why: one entry per vehicle whose vessels are not presentable. This is
   * the feature's only report of it: nothing is logged and no error is raised, at start-up or per frame.
   */
  status(): VesselVisualStatus;
  /** Where the ghosts of the last frame were drawn (vessels that left the snapshot and fade out), camera-relative, m. For tests. */
  ghostPlacements(): { vesselId: string; originRelCam: Vec3 }[];
  /** The generated visual of a part definition (undefined until its geometry is in: a vessel with it was in the scene, or `askTextures`). */
  partVisual(defId: string): PartVisual | undefined;
  /**
   * Ask AHEAD for every part of a presentable vehicle (`vehicleId`), or of every presentable vehicle (no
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
  /** Switch sizes of each model (projected diameter, px). */
  lodPixels: Record<string, readonly number[]>;
  /** The models drawn into the fine and into the coarse shadow cascades: LOD 1 and the last LOD. */
  fineCasters: Record<string, ModelHandle>;
  coarseCasters: Record<string, ModelHandle>;
  /** The textures of the part's materials have been asked for (a vessel with this part is in the scene): when each is seen. */
  texturesSeen: Promise<unknown> | null;
}

/** A part whose geometry is on its way. */
interface BuildingPart {
  visual: PartVisual | null;
  built: BuiltModels | null;
  /** Its textures are to be asked for when it is in. */
  textures: boolean;
  /** It is in, or could not be built. */
  over: Promise<void>;
  end(): void;
}

/**
 * Shadow cascades with texels up to this size (m) are drawn from the parts' LOD 1 (the 12 m and 60 m
 * cascades, 1 to 6 cm texels), coarser ones from LOD 2 (0.3 m texels and up).
 */
const FINE_CASTER_TEXEL = 0.1;

interface PartEntry {
  /** The part of the snapshot this entry draws: its craft and its instance id within that craft. */
  craftId: string;
  instanceId: string;
  def: PartDef;
  models: PartModels;
  visual: PartVisual;
  anim: PartAnim;
  /** LOD state of each item the pose emits, in emit order. */
  lodStates: LodState[];
  /** Anim states of the engines mounted on this part (their soot stains it). */
  engineAnims: PartAnim[];
  panel: number | null;
  input: PoseInput;
  seen: boolean;
}

interface VesselPlan {
  key: string;
  entries: PartEntry[];
  /** False for a vessel that is not presentable (a part of it has no visual definition): it is not drawn. */
  shown: boolean;
}

/** What the feature was given and does not draw (`VesselVisualFeature.status`). */
export interface VesselVisualStatus {
  /**
   * The vehicles of vessels in the snapshots that are not presentable (src/core/access/presentable.ts): the
   * vehicle id of the craft that holds a part without a visual (`CraftSnapshot.vehicleId`), ONCE, with those
   * part definitions. Such a vessel is not drawn at all. Empty while everything given is shown.
   */
  notPresentable: { vehicleId: string; parts: string[] }[];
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

export function createVesselVisualFeature(options: VesselVisualOptions = {}): VesselVisualFeature {
  const exteriorGlass = options.exteriorGlass ?? true;
  const fadeSeconds = options.fadeSeconds ?? 1.2;
  const maxLights = options.maxLights ?? 4;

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
  /** Parts whose geometry could not be built (reported once): a vessel with one is not drawn. */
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
  /** Vehicles of vessels that were given and are not drawn, with the parts that have no visual (status()). */
  const notPresentable = new Map<string, Set<string>>();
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
    instances: 0,
    triangles: 0,
    shadowTriangles: 0,
    staggeredCascades: 0,
    everyFrameCascades: 0,
    staggeredSubmissions: 0,
    ghosts: 0,
    lights: 0,
    fading: 0,
    updateMs: 0,
    notShown: 0,
    waiting: 0,
    building: 0,
  };

  /**
   * The models of a part that has a visual definition, or null while its geometry is on its way (asked for
   * here, once) or could not be built. Only parts of presentable vehicles and vessels come here. NOTHING IS
   * GENERATED ON THE SPOT: the arrays are the worker's (modelBuild.ts), the part's functions come from the
   * generator run without its geometry, a step of a later frame (`stepBuilding`).
   */
  const visualOf = (defId: string): PartModels | null => {
    const hit = visuals.get(defId);
    if (hit) return hit;
    if (building.has(defId) || unbuilt.has(defId)) return null;
    if (!defs.parts[defId]) throw new Error(`vehicle: unknown part definition "${defId}"`);
    let over: () => void = () => undefined;
    const part: BuildingPart = { visual: null, built: null, textures: false, over: new Promise((resolve) => (over = resolve)), end: () => over() };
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
   * worker's arrays arrive, the models' buffers - with which the part is in.
   */
  const stepBuilding = (frameIndex: number): void => {
    for (const [defId, part] of building) {
      if (part.visual) continue;
      if (!source.step(frameIndex, () => {
        try {
          part.visual = hollowPart(defs, defId);
        } catch (e) {
          failed(defId, e);
        }
      })) return;
    }
    for (const [defId, part] of building) {
      const built = part.built;
      const hollow = part.visual;
      if (!built || !hollow) continue;
      if (!source.step(frameIndex, () => {
        const lods: Record<string, ModelHandle[]> = {};
        const lodPixels: Record<string, readonly number[]> = {};
        const fineCasters: Record<string, ModelHandle> = {};
        const coarseCasters: Record<string, ModelHandle> = {};
        const meshes = coreOf(ctx).meshes;
        for (const [name, model] of Object.entries(built)) {
          const list = model.lods.map((mesh, i) => meshes.createModel({ name: `${model.name}.lod${i}`, lods: [mesh], materials: model.materials }));
          lods[name] = list;
          lodPixels[name] = model.lodPixels ?? DEFAULT_LOD_PIXELS;
          fineCasters[name] = list[Math.min(1, list.length - 1)]!;
          coarseCasters[name] = list[list.length - 1]!;
        }
        // (The part's visual whole again: the functions of the hollow run with the models of the worker's.)
        hollow.models = built;
        const entry: PartModels = { visual: hollow, lods, lodPixels, fineCasters, coarseCasters, texturesSeen: null };
        visuals.set(defId, entry);
        building.delete(defId);
        if (part.textures) void askTextures(entry);
        part.end();
      })) return;
    }
  };

  /**
   * A vessel with this part is in the scene: the textures of EVERY model of the part are asked for, also of the
   * models that only a later pose draws (a charred shield, a crushed pad, a lamp), so that none of them starts
   * to arrive in the middle of a flight. The models themselves are generated at the feature's start; their
   * textures are not (the menu shows no craft and asks for none).
   */
  const askTextures = (models: PartModels): Promise<unknown> => (models.texturesSeen ??= Promise.all(Object.values(models.lods).flatMap((list) => list.map((h) => h.requestTextures()))));

  /** Changes when the part list of a vessel changes: its length and the part keys of its first and last part. */
  const planKey = (vessel: VesselSnapshot): string => {
    const parts = vessel.parts;
    if (parts.length === 0) return '0';
    const first = parts[0]!;
    const last = parts[parts.length - 1]!;
    return `${parts.length}|${craftIdOf(vessel, first)}/${first.instanceId}|${craftIdOf(vessel, last)}/${last.instanceId}`;
  };

  /** The plan of a vessel, or null while the geometry of one of its parts is on its way (asked for here: a craft is drawn whole or not at all). */
  const buildPlan = (snapshot: SimSnapshot, vessel: VesselSnapshot): VesselPlan | null => {
    const parts = vessel.parts;
    pruneDue = true;
    // A vessel one of whose parts has no visual definition is not presentable: it is not drawn at all (not
    // the half of it that has models). Its vehicle is noted once for status(): the vehicle of the craft the
    // part belongs to (of a vessel of several craft, the one that cannot be shown).
    if (!isPresentableVessel(defs, vessel)) {
      for (const part of parts) {
        if (partHasVisual(defs, part.def)) continue;
        const vehicleId = craftOf(vessel, craftIdOf(vessel, part))?.vehicleId ?? vessel.vehicleId;
        let noted = notPresentable.get(vehicleId);
        if (!noted) notPresentable.set(vehicleId, (noted = new Set()));
        noted.add(part.def);
      }
      return { key: planKey(vessel), entries: [], shown: false };
    }
    // Every part must be in. One that is not is asked for (all of the vessel's at once), with its textures:
    // the craft is in the scene. A part that could not be built leaves the vessel undrawn, as one without a
    // visual does.
    let whole = true;
    for (const part of parts) {
      if (visualOf(part.def)) continue;
      whole = false;
      const onItsWay = building.get(part.def);
      if (onItsWay) onItsWay.textures = true;
    }
    if (!whole) return parts.some((p) => unbuilt.has(p.def)) ? { key: planKey(vessel), entries: [], shown: false } : null;
    const mounts = engineMounts(defs, parts, (part) => craftIdOf(vessel, part));
    const entries: PartEntry[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const v = visuals.get(part.def)!;
      void askTextures(v);
      const def = defs.parts[part.def]!;
      const anim = history.of(snapshot, vessel, part);
      const engineAnims = (mounts.get(i) ?? []).map((e) => history.of(snapshot, vessel, parts[e]!));
      const panel = fairingPanelOf(part);
      entries.push({ craftId: craftIdOf(vessel, part), instanceId: part.instanceId, def, models: v, visual: v.visual, anim, lodStates: [], engineAnims, panel, input: { def, modules: part.modules, panel, anim }, seen: false });
    }
    return { key: planKey(vessel), entries, shown: true };
  };

  /** Advance the presentation state of one part from its module states. */
  const updateAnim = (e: PartEntry, part: PartSnapshot, vessel: VesselSnapshot, dt: number): void => {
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

  /** The one instance handed to the batches, written anew for every item (its place: `itemPose`). */
  const itemPose = newItemPose();
  const itemInstance: MeshInstance = { originRelCam: itemPose.originRelCam, q: itemPose.q, prevOriginRelCam: itemPose.prevOriginRelCam, prevQ: itemPose.prevQ, bodyFixed: false };
  const lightBudget = { n: 0 };
  const lodSelector = new LodSelector();

  const drawVessel = (frame: FrameContext, vessel: VesselSnapshot, plan: VesselPlan, parent: { originRelCam: Vec3; q: Quat; prevOriginRelCam: Vec3; prevQ: Quat }, fade: number, dt: number, live: boolean): void => {
    const showGlass = exteriorGlass && frame.camera.insideVesselId !== vessel.id;
    const parts = vessel.parts;
    let pi = 0;
    for (const e of plan.entries) {
      // Entries skip parts without a visual; find this entry's snapshot part (an instance id repeats between
      // two craft of one vehicle, so the craft is part of the match).
      while (pi < parts.length && (parts[pi]!.instanceId !== e.instanceId || craftIdOf(vessel, parts[pi]!) !== e.craftId)) pi++;
      const part = parts[pi];
      if (!part) break;
      pi++;
      e.input.modules = part.modules;
      if (live) updateAnim(e, part, vessel, dt);
      const a = e.anim;
      const localPos = part.localPos;
      const localRot = part.localRot;
      let item = 0;
      e.visual.pose(e.input, (model, pos, rot, opts?: PoseOpts) => {
        const state = (e.lodStates[item++] ??= newLodState());
        if (model === 'glass' && !showGlass) return;
        const itemFade = opts?.fade === undefined ? fade : fade * opts.fade;
        if (itemFade <= 0.01) return;
        const lods = e.models.lods[model];
        if (!lods) throw new Error(`vehicle: part "${e.def.id}" posed an unknown model "${model}"`);
        // Where the item is: written into the one instance this feature keeps (instancePose.ts: the same
        // arithmetic as before, and no object an item; a batch copies what it is handed).
        composeItem(itemPose, parent, localPos, localRot, pos, rot);
        const inst = itemInstance;
        inst.temperature = opts?.cold ? 0 : Math.max(part.tempSkin, opts?.temperature ?? 0);
        inst.soot = opts?.soot ?? a.soot;
        inst.frost = opts?.frost ?? Math.max(0, a.frost);
        inst.fade = itemFade;
        inst.emissiveScale = opts?.emissive;
        inst.scale = opts?.scale;
        // The camera's copy casts nothing; the same instance is added to the two caster batches.
        inst.castShadow = false;
        const h0 = lods[0]!;
        const scale = opts?.scale ? Math.max(Math.abs(opts.scale[0]), Math.abs(opts.scale[1]), Math.abs(opts.scale[2])) : 1;
        const draw = lodSelector.pick(state, lodSelector.sizePx(inst.originRelCam, inst.q, h0.boundsCenter, h0.boundsRadius, scale), e.models.lodPixels[model]!, lods.length);
        batch.add(lods[draw.solid]!, inst);
        if (itemFade < 1 || draw.fading >= 0) stats.fading++;
        if (draw.fading >= 0 && draw.fade > 0.01) {
          inst.fade = itemFade * draw.fade;
          batch.add(lods[draw.fading]!, inst);
          inst.fade = itemFade;
        }
        if (opts?.castShadow !== false) {
          inst.castShadow = true;
          fineBatch.add(e.models.fineCasters[model]!, inst);
          coarseBatch.add(e.models.coarseCasters[model]!, inst);
        }
        stats.instances++;
      });
      if (live && e.visual.lights && lightBudget.n < maxLights) {
        for (const l of e.visual.lights(e.input)) {
          if (lightBudget.n >= maxLights) break;
          const pVes = v3.add(localPos, quat.rotate(localRot, v3.fromTuple(l.pos)));
          const posRelCam = v3.add(parent.originRelCam, quat.rotate(parent.q, pVes));
          const radius = l.radius ?? 0;
          if (l.dir) {
            const dirRelCam = v3.normalize(quat.rotate(parent.q, quat.rotate(localRot, v3.fromTuple(l.dir))));
            frame.lights.push({ kind: 'spot', posRelCam, dirRelCam, cone: l.cone ?? [0, Math.PI / 4], intensity: l.intensity, range: l.range, radius, ...(l.castShadow ? { castShadow: true } : {}) });
          } else frame.lights.push({ kind: 'point', posRelCam, intensity: l.intensity, range: l.range, radius });
          lightBudget.n++;
        }
      }
    }
  };

  const collectGhosts = (frame: FrameContext, snapshot: SimSnapshot): void => {
    const prev = frame.prevSnapshot;
    if (prev === snapshot || prev.vessels.length === 0) return;
    for (const v of departedVessels(prev, snapshot)) {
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
    status: () => ({ notPresentable: [...notPresentable].map(([vehicleId, parts]) => ({ vehicleId, parts: [...parts] })) }),
    partVisual: (defId) => visuals.get(defId)?.visual,
    async askTextures(vehicleId) {
      const seen: Promise<unknown>[] = [];
      for (const vehicle of presentableVehicles(defs)) {
        if (vehicleId !== undefined && vehicle.id !== vehicleId) continue;
        for (const p of vehicle.parts) {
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
      // NOTHING IS GENERATED HERE (the start built every part of every presentable vehicle on the main thread:
      // 25 parts in 0.49 s for a menu that shows no craft). A part is asked for when the first vessel that has
      // it is in the scene, or ahead by `askTextures`: every part of that craft at once, so staging builds no
      // geometry in a frame either. A vehicle with a part that has no visual definition is left alone as
      // before (src/core/access/presentable.ts).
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
      lodSelector.begin(frame);
      batch.begin(frame);
      fineBatch.begin(frame);
      coarseBatch.begin(frame);
      stats.instances = 0;
      stats.fading = 0;
      stats.vessels = 0;
      stats.notShown = 0;
      stats.waiting = 0;
      stepBuilding(frame.frameIndex);
      stats.building = building.size;
      stats.shadowTriangles = 0;
      lightBudget.n = 0;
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
          const built = buildPlan(snapshot, vessel);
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
        drawVessel(frame, vessel, plan, pose, 1, dt, true);
        stats.vessels++;
      }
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
          drawVessel(frame, g.vessel, g.plan, parent, 1 - (frame.realTime - g.t0) / fadeSeconds, 0, false);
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
      stats.lights = lightBudget.n;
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
      // Every instance is a moving caster, which the mesh batch keeps out of staggered cascades. The draw is
      // issued for every cascade and what it put there is measured, so the counter below is evidence.
      const casters = cascade.texelSize <= FINE_CASTER_TEXEL ? fineBatch : coarseBatch;
      const before = casters.stats.shadowTriangles;
      casters.drawShadow(pass, cascade);
      const drawn = casters.stats.shadowTriangles - before;
      if (cascade.everyFrame) stats.everyFrameCascades++;
      else {
        stats.staggeredCascades++;
        if (drawn > 0) stats.staggeredSubmissions++;
      }
      stats.shadowTriangles += drawn;
    },

    // (Busy while a part that was asked for is on its way: a picture is not taken of a scene whose craft is not in.)
    isIdle: () => building.size === 0 && coreOf(ctx).meshes.isIdle(),

    /**
     * Frame-exact capture: every LOD is chosen afresh from where the camera stands, without
     * the hysteresis of where it stood before and without a cross-fade in progress.
     */
    resetTemporal() {
      for (const plan of plans.values()) for (const e of plan.entries) e.lodStates.length = 0;
      for (const g of ghosts) for (const e of g.plan.entries) e.lodStates.length = 0;
    },

    dispose() {
      batch.destroy();
      fineBatch.destroy();
      coarseBatch.destroy();
      for (const v of visuals.values()) for (const list of Object.values(v.lods)) for (const h of list) h.destroy();
      visuals.clear();
      plans.clear();
      history.clear();
      latest = null;
    },
  };
  return feature;
}
