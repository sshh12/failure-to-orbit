/**
 * Planning state of one pilot's vessel, local to the view (7.1 "View"): the selected
 * target, the maneuver nodes, the predicted patches, the bookkeeping of the burn in hand, the stage figures
 * and the navball's mode. Nothing here is simulation state of the island: the island learns of a plan only
 * through the hold direction the pilot's controls carry.
 */
import type { NavballMode, NodeEdit, SasMode } from '@/core/contracts/controls';
import { SAS_MODES, SAS_TARGET_MODES } from '@/core/contracts/controls';
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { TargetRef } from '@/core/contracts/net';
import type { ManeuverNode, NodeBurnInfo, OrderedBurn, Patch, SimEvent, StageInfo } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '../bodies/bodySystem';
import type { BodyFrames } from '../island/frames';
import { throttleTarget } from '../modules/engine';
import { planBurn, type BurnStage } from '../nav/burn';
import { flightPath, type FlownNode } from '../nav/flightPath';
import { defaultNavballMode, NAVBALL_SWITCH_HYSTERESIS, navballModeAfter } from '../nav/navball';
import { chainClosestApproaches, chainOf, ownChain, targetApproachMarkers, type ChainApproach, type ChainEval } from '../orbit/chainApproach';
import { nodeDeltaVInertial, nodeFrame, type NodeFrame } from '../orbit/maneuver';
import { planeMarkers, predictPatchesWithOrbits, stateOnPatches, THREE_PERIOD_ENCOUNTER_SEARCH, type PatchWithOrbit } from '../orbit/patches';
import { NODE_WARP_LEAD, type WarpEvent } from '../orbit/warp';
import { stagingInfo, type Vessel } from '../vessel';
import { targetRefOf, type TargetCraft } from './target';

/** Patch refresh interval while the vessel is integrated, steps (10 Hz), and the bucket of the stage figures. */
export const PATCH_REFRESH_STEPS = 12;
/**
 * The direction of a burn is fixed this long before the engine is lit for it, or as soon as it is lit for it this near to its node, s: on the hold,
 * or by hand with the nose so near to where the burn goes (cosine). What an engine does otherwise so long before is no part of the burn.
 */
export const NODE_LOCK_LEAD = 60;
export const NODE_THROTTLE_WINDOW = 300;
const BY_HAND = 0.95;
/** Less than this left of a push is nothing, m/s. */
export const NODE_COMPLETE_DV = 0.1;
/** The most a node takes in one of its directions, m/s: a slip of the keys, and not a plan. */
export const NODE_MOST_DV = 1e7;
/** A burn that is late, or cut short, can still be made good for as long as it would have taken, and at least so long, s; then its node is over. */
export const NODE_GRACE = 60;
/** So much less left than ever before is work on a burn, m/s, and so much nearer to its direction, rad: a node is not over while it goes on. */
const NODE_WORK_DV = 0.05;
const NODE_WORK_TURN = 1 * DEG;
/** More than this left at the end of a burn that ends without the pilot is made good, m/s: the nose is turned to it first, so near, rad, and stands, rad/s. */
const REST_DV = 1;
const ON_REST = 3 * DEG;
const STANDS = 1 * DEG;
/** A craft that turns to a rest slows its turning by so much from one look to the next that counts. */
const CALMER = 0.9;
/** Under power a craft swings round about so fast, rad/s, and the hold has it steady so long after, s: for a rest that burns out sooner the nose is turned first. */
const SWING = 15 * DEG;
const STEADY = 3;
/** A craft that takes longer to turn about without its engine is not kept waiting for that, s. */
const TURNS_WITHIN = 120;
/** An engine that pushes so nearly where it is to push has the nose on it (cosine). */
const AIMED = 0.9;
const NOSE: Vec3 = { x: 0, y: 1, z: 0 };
/** A burn whose light was missed is reckoned anew so often, s. */
const LATE_REFRESH = 1;
/** A lever that has stood for so long and is moved is a pilot who takes the burn in hand, s: until then it is on its way to where it is wanted. */
export const LEVER_STANDS = 1;
/** A lever on its way down that comes up by so much is opened. */
const LEVER_OPENED = 0.05;
/** The closest approaches to a vessel target that are shown, and what the search for them is asked: its samples per period of the faster conic, and the most samples it may take. */
export const APPROACHES_SHOWN = 3;
export const APPROACH_SAMPLES_PER_PERIOD = 64;
export const APPROACH_MAX_SAMPLES = 200_000;

export interface BurnState {
  nodeId: string;
  dv0: Vec3;
  dvRemaining: Vec3;
  /** The directions the node's three figures were read in when the burn was fixed. */
  frame: NodeFrame;
  /** When the engine is lit, or is to be, and how long the whole burn takes, s. `due`: when it was to be lit, whatever the pilot does. */
  lit: number;
  due: number;
  seconds: number;
  /** Something has pushed: how hard and which way at last, m/s² in inertial axes. */
  begun: boolean;
  push: Vec3;
  /** The least that was ever left of it, m/s, and when. */
  worked: { left: number; ut: number };
  /** The lever was closed at its end. */
  shut: boolean;
  /** The nose has been on what is left: an engine that then only adds to it has run past the end. */
  aimed: boolean;
  /** The engine is out until the craft has turned to what is left: how far that was at the nearest, rad, and how fast it turned at the least, rad/s. Null: it does not wait. `rest`: what was left when it last did, m/s. */
  turns: { off: number; spin: number } | null;
  rest: number;
  /** The plan as it stood when the burn began: what it is flown for. */
  kept: Patch[] | null;
}

/** The planned vessel as the planner reads it at one instant. */
export interface PlanSubject {
  /** False when the vessel is gone (nothing to plan for). */
  present: boolean;
  vessel: Vessel;
  bodyId: string;
  /** On its conic (mode 'rails'). */
  onRails: boolean;
  /** Position of the vessel's VES origin and state of its centre of mass, BCI of `bodyId` (never the vessel's own `r`, `v`: they may be offsets). */
  r: Vec3;
  com: { r: Vec3; v: Vec3 };
  ut: number;
  /** Step count of the session (the refresh cadence of the stage figures). */
  stepCount: number;
  env(): VesselEnvironment;
  /**
   * The away body whose ground the vessel has (its island holds the body and the vessel is within reach of the
   * ground: `Island.hasGround`); null = of none. The ground ahead on the vessel's path is looked for on that
   * body's stable surface; on any other away body, on the top of its elevation range.
   */
  ground: string | null;
}

export class Planning {
  nodes: ManeuverNode[] = [];
  private nodeSerial = 0;
  burn: BurnState | null = null;
  /** The burns that a goal still flies for the pilot, and the plan as it stood when the first of them began. */
  private orders: readonly OrderedBurn[] = [];
  private ordered: { id: string; kept: Patch[] } | null = null;
  /** The nodes whose burn ends without the pilot. */
  private readonly cutting = new Set<string>();
  /** At the last look: the engine had been lit and its lever was still open, and it was out. */
  private open = false;
  private quiet = true;
  /** The pilot's lever: where it stands and since when; `shut`: it was closed for the pilot, and counts as closed until it is opened again. */
  private lever = { at: 0, since: 0, shut: false, least: 0 };
  targetBodyId: string | null = null;
  /** The selected target when it is a vessel or a port of one (a body target is `targetBodyId`). */
  targetCraft: TargetCraft | null = null;
  /** The next closest approaches of the own trajectory (the plan's, when there is one) to a vessel target; refreshed with the patches. */
  approaches: ChainApproach[] = [];
  /** How the planner finds a target vessel's state (centre of mass, BCI of its body) and revision; set by whoever holds the vessels. */
  resolveTarget: (vesselId: string) => { bodyId: string; r: Vec3; v: Vec3; revision: number } | null = () => null;
  private targetRevision = -1;
  navballMode: NavballMode = 'surface';
  prevNavAltitude = 0;

  patchItems: { current: PatchWithOrbit[]; planned: PatchWithOrbit[] } = { current: [], planned: [] };
  patches: { current: Patch[]; planned: Patch[]; kept?: Patch[] } = { current: [], planned: [] };
  /** The nodes as the path flies them, in time order. */
  private flown: FlownNode[] = [];
  patchesDirty = true;
  patchRefreshes = 0;
  private predictedAt = -Infinity;
  /** The SOI change predicted when the vessel last went on rails (for the "predicted vs actual" record). */
  soiPrediction: { from: string; to: string; ut: number } | null = null;

  private stageInfo: StageInfo[] = [];
  stageInfoDirty = true;
  private stageInfoStep = -1;
  private stageAcceleration: number[] = [];
  /** The engines aboard as a burn goes through them, first the one in use; refreshed with the stage figures. */
  private burnStages: BurnStage[] = [];
  /** The parts with the engines of the one in use. */
  private burning: readonly number[] = [];

  /** Called whenever a prediction ran (the host's warp limits look at the patches). */
  onPatches: () => void = () => undefined;

  constructor(private readonly frames: BodyFrames) {}

  // ------------------------------------------------------------------------------------ navball mode

  resetNavball(altitude: number, switchAltitude: number): void {
    this.navballMode = defaultNavballMode(altitude, switchAltitude);
    this.prevNavAltitude = altitude;
  }

  /**
   * Deep in the air: the ball shows the path through it and nothing else. The holds follow the ball, and a nose held along
   * the orbit there stands across the airflow and breaks the ship.
   */
  private inAir = false;

  /** The automatic switch between the surface and the orbit mode by altitude, with hysteresis (the target mode is the pilot's choice and stays, out of the air). */
  followAltitude(altitude: number, switchAltitude: number, air: boolean): void {
    this.inAir = air && altitude <= switchAltitude * (1 - NAVBALL_SWITCH_HYSTERESIS);
    if (this.inAir) this.navballMode = 'surface';
    else if (this.navballMode !== 'target') this.navballMode = navballModeAfter(this.navballMode, this.prevNavAltitude, altitude, switchAltitude);
    this.prevNavAltitude = altitude;
  }

  /** The pilot's choice. Returns why not, or null when it was made. */
  chooseNavball(mode: NavballMode): string | null {
    if (this.inAir && mode !== 'surface') return 'This deep in the air the navball shows the airflow';
    this.navballMode = mode;
    return null;
  }

  // ------------------------------------------------------------------------------------------ target

  /** The selected target as the contract names it. */
  get targetRef(): TargetRef | null {
    if (this.targetCraft) return targetRefOf(this.targetCraft);
    return this.targetBodyId === null ? null : { kind: 'body', id: this.targetBodyId };
  }

  /** Select a target (null = none). A navball in target mode without a vessel or port to refer to falls back to the mode of the altitude `altitude`. */
  setTarget(ref: TargetRef | null, altitude: number, switchAltitude: number): void {
    this.targetBodyId = ref !== null && ref.kind === 'body' ? ref.id : null;
    this.targetCraft = ref === null || ref.kind === 'body' ? null : ref.kind === 'vessel' ? { vesselId: ref.id, portId: null } : { vesselId: ref.vesselId, portId: ref.portId };
    this.approaches = [];
    this.targetRevision = -1;
    if (this.targetCraft === null && this.navballMode === 'target') this.resetNavball(altitude, switchAltitude);
    this.patchesDirty = true;
  }

  /** The approaches are stale when the target vessel changed its orbit otherwise than by coasting, and when the first of them has passed (`ut`: now). */
  noteTargetRevision(ut: number): void {
    const t = this.targetCraft ? this.resolveTarget(this.targetCraft.vesselId) : null;
    if (t && (t.revision !== this.targetRevision || (this.approaches[0] !== undefined && this.approaches[0].ut < ut))) this.patchesDirty = true;
  }

  /**
   * The vessel changed frame (another sphere of influence, a new reference orbit) at `altitude` above the new
   * body: the prediction is void and the navball starts from that body's default mode. Returns the instant
   * the plan had predicted for this change, when it had predicted it.
   */
  frameChanged(fromBodyId: string, toBodyId: string, altitude: number, switchAltitude: number): number | null {
    const predicted = this.soiPrediction && this.soiPrediction.from === fromBodyId && this.soiPrediction.to === toBodyId ? this.soiPrediction.ut : null;
    this.soiPrediction = null;
    this.patchesDirty = true;
    this.resetNavball(Math.max(altitude, 0), switchAltitude);
    this.prevNavAltitude = altitude;
    return predicted;
  }

  /** An event of a vessel in view: a change of the part set or of what burns makes the stage figures stale. */
  noteEvent(ev: SimEvent): void {
    switch (ev.type) {
      case 'stageFired':
      case 'engineIgnition':
      case 'engineShutdown':
      case 'decoupled':
      case 'fairingJettisoned':
      case 'partDestroyed':
        this.stageInfoDirty = true;
        break;
      default:
        break;
    }
  }

  // ----------------------------------------------------------------------------------------- patches

  /** How far an open patch about the root is predicted: to the rules' lost distance, where the frames were told it. */
  private lost(): { lostDistance?: number } {
    return this.frames.lostDistance !== undefined ? { lostDistance: this.frames.lostDistance } : {};
  }

  /** Recompute the predicted patches when they are stale. True when a prediction ran. */
  ensurePatches(s: PlanSubject): boolean {
    if (!this.patchesDirty) return false;
    this.patchesDirty = false;
    this.predictedAt = s.ut;
    // (A state that is not finite has no trajectory: nothing is predicted from it.)
    if (!s.present || s.vessel.hold !== null || !v3.isFinite(s.com.r) || !v3.isFinite(s.com.v)) {
      this.patchItems = { current: [], planned: [] };
      this.patches = { current: [], planned: [] };
      this.flown = [];
      return false;
    }
    const b = this.burn;
    const runs = running(s.vessel);
    const stages = this.stagesNow(s);
    const { up, lever } = this.thrustNow(s);
    const inHand = b !== null && (b.shut || b.turns !== null);
    const hand = b && { nodeId: b.nodeId, left: b.dvRemaining, begun: b.begun, up: runs || inHand ? up : null, ...(lever !== null && { lever }) };
    // (What is still to come of a burn that another hand flies nobody here knows: until it is said to be done the plan stands as it stood.)
    const lit = this.ordered ? undefined : this.orders.find((o) => s.ut >= (this.flown.find((f) => f.nodeId === o.id)?.lit ?? o.ut));
    if (lit) this.ordered = { id: lit.id, kept: this.patches.planned };
    const ahead = [...this.nodes, ...this.orders.filter((o) => o.id !== this.ordered?.id)];
    const p = flightPath(this.frames.system, { bodyId: s.bodyId, r: s.com.r, v: s.com.v }, s.ut, ahead, stages, hand, { targetBodyId: this.targetBodyId, terrainHeight: s.ground === null ? this.frames.coarseHeight : this.frames.surfaceFor(s.ground), encounterRevolutions: THREE_PERIOD_ENCOUNTER_SEARCH, ...this.lost() });
    this.patchItems = p;
    this.flown = p.nodes;
    const f = b && p.nodes.find((x) => x.nodeId === b.nodeId);
    // (A push before the time of a burn that is still to come has made it smaller, and nothing more: what is planned before it comes first.)
    if (b?.begun && f && !runs && !inHand && up === 0 && f.lit > s.ut) this.putOff(b, s.ut);
    else if (b && f && !(b.begun && b.kept)) {
      // (A light that was missed stays where it was.)
      if (!b.begun && b.lit > s.ut) b.lit = f.lit;
      b.seconds = f.cut - (b.begun ? b.lit : f.lit);
    }
    this.patches = { current: p.current.map((x) => x.patch), planned: p.planned.map((x) => x.patch) };
    if (this.burn?.begun) this.patches.kept = this.burn.kept ??= this.patches.planned;
    else if (this.ordered) this.patches.kept = this.ordered.kept;
    this.patchRefreshes++;
    this.approachTarget(s, p);
    // Any integrated interval (burn, staging impulse, RCS translation) makes the old prediction void.
    if (!s.onRails) this.soiPrediction = null;
    else {
      const first = this.patches.current[0];
      if (first && (first.endReason === 'soiEnter' || first.endReason === 'soiExit') && first.nextBodyId) {
        if (!this.soiPrediction || this.soiPrediction.from !== first.bodyId || this.soiPrediction.to !== first.nextBodyId) {
          this.soiPrediction = { from: first.bodyId, to: first.nextBodyId, ut: first.tEnd };
        }
      } else this.soiPrediction = null;
    }
    this.onPatches();
    return true;
  }

  /**
   * The closest approaches to a vessel target: the own chain (the plan's when there is one) against the
   * target's forecast from its state now, with their pair markers on the patches they fall on.
   */
  private approachTarget(s: PlanSubject, p: { current: PatchWithOrbit[]; planned: PatchWithOrbit[] }): void {
    this.approaches = [];
    const craft = this.targetCraft;
    const t = craft ? this.resolveTarget(craft.vesselId) : null;
    if (!craft || !t) return;
    this.targetRevision = t.revision;
    if (!v3.isFinite(t.r) || !v3.isFinite(t.v)) return;
    const plane = v3.cross(t.r, t.v);
    if (v3.len(plane) > 0) {
      const normal = v3.normalize(plane);
      for (const { patch, orbit } of [...p.current, ...p.planned]) if (patch.bodyId === t.bodyId) patch.markers.push(...planeMarkers(orbit, patch.tStart, patch.tEnd, normal));
    }
    const system = this.frames.system;
    // Both chains are searched over THREE revolutions: the target's forecast is predicted as far, and
    // a chain that ends on a closed conic with no event in three revolutions is followed round it that long.
    const forecast = predictPatchesWithOrbits(system, { bodyId: t.bodyId, r: t.r, v: t.v }, s.ut, [], { terrainHeight: this.frames.coarseHeight, encounterRevolutions: THREE_PERIOD_ENCOUNTER_SEARCH, ...this.lost() });
    this.approaches = distinctApproaches(system, threeRevolutions(ownChain(p.current, p.planned)), threeRevolutions(forecast.current));
    const shown = this.patches.planned.length > 0 ? this.patches.planned : this.patches.current;
    for (const m of targetApproachMarkers(this.approaches, craft.vesselId)) {
      const on = (x: Patch): boolean => x.bodyId === m.bodyId && m.ut >= x.tStart && m.ut <= x.tEnd;
      // (An approach on a later revolution is marked on the closed patch that is drawn once.)
      const last = shown[shown.length - 1];
      const patch = shown.find(on) ?? this.patches.current.find(on) ?? (last && last.endReason === 'closed' && last.bodyId === m.bodyId && m.ut > last.tEnd ? last : undefined);
      if (patch) patch.markers.push(m);
    }
  }

  /** The predicted impact point of the current trajectory (before any atmosphere entry), for the terrain disc there. */
  impactMarker(): { bodyId: string; latitude: number; longitude: number } | null {
    for (const p of this.patches.current) {
      for (const m of p.markers) {
        if (m.kind === 'impact' && m.latitude !== undefined && m.longitude !== undefined) return { bodyId: p.bodyId, latitude: m.latitude, longitude: m.longitude };
      }
      if (p.endReason === 'atmosphere') return null;
    }
    return null;
  }

  // ------------------------------------------------------------------------------------ stage figures

  stageInfos(s: PlanSubject): StageInfo[] {
    const bucket = s.stepCount - (s.stepCount % PATCH_REFRESH_STEPS);
    if (this.stageInfoDirty || this.stageInfoStep !== bucket) {
      const engines: BurnStage[] = [];
      this.burning = [];
      this.stageInfo = s.present
        ? stagingInfo(s.vessel, s.env(), undefined, (_, b) => {
            if (!(b.dvVac > 0) || !(b.burnTime > 0)) return;
            const left = b.mass0 - b.mass1;
            const exhaust = b.dvVac / Math.log(b.mass0 / b.mass1);
            if (engines.length === 0) this.burning = b.engines.slice();
            engines.push({ kg: b.mass0, thrust: (exhaust * left) / b.burnTime, exhaust, left, ...lagOf(s.vessel, b.engines) });
          })
        : [];
      this.burnStages = engines;
      this.stageInfoDirty = false;
      this.stageInfoStep = bucket;
      // Full-throttle acceleration of every stage: what its thrust-to-weight ratio is at any gravity.
      const g = s.present ? this.frames.gravityAt(s.bodyId, s.r) : 1;
      this.stageAcceleration = this.stageInfo.map((x) => x.twr * g);
    }
    // The cache is refreshed by physics steps and by changes of the vehicle, neither of which happens on a
    // coast: delta-v, burn time and propellant do not change there, the local gravity does. The ratio is
    // restated at the gravity of now on every read.
    if (s.present) {
      const g = this.frames.gravityAt(s.bodyId, s.r);
      for (let i = 0; i < this.stageInfo.length; i++) this.stageInfo[i]!.twr = this.stageAcceleration[i]! / g;
    }
    return this.stageInfo;
  }

  // ------------------------------------------------------------------------------------------- nodes

  /** The nodes in the order they are flown: a burn that has begun first, whatever is planned before it. */
  sortedNodes(): ManeuverNode[] {
    const begun = this.burn?.begun ? this.burn.nodeId : null;
    return this.nodes.slice().sort((x, y) => Number(y.id === begun) - Number(x.id === begun) || x.ut - y.ut || (x.id < y.id ? -1 : 1));
  }

  /** The engines aboard with the craft as heavy as it is now. */
  private stagesNow(s: PlanSubject): BurnStage[] {
    if (!s.present) return [];
    this.stageInfos(s);
    const [first, ...rest] = this.burnStages;
    if (!first) return [];
    // (The figures are of the last refresh: what has been burnt since is gone from the stage in use.)
    const burnt = Math.min(first.left, Math.max(0, first.kg - s.vessel.mp.mass));
    return [{ ...first, kg: first.kg - burnt, left: first.left - burnt }, ...rest];
  }

  /** The engines in use: the share of their thrust they give, and the one the lever asks for. */
  private throttleNow(v: Vessel): { up: number; to: number } {
    let [thrust, up, to] = [0, 0, 0];
    for (const i of this.burning) {
      v.parts[i]?.def.modules.forEach((m, k) => {
        const state = v.parts[i]!.modules[k];
        if (m.type !== 'engine' || m.fixedBurn || state?.type !== 'engine') return;
        thrust += m.thrustVac;
        up += m.thrustVac * state.throttleActual;
        to += m.thrustVac * throttleTarget(m, v.throttle);
      });
    }
    return thrust > 0 ? { up: up / thrust, to: to / thrust } : { up: 0, to: 0 };
  }

  /** The share of its thrust the engine in use gives of that which the lever asks for, where the pilot holds it below full (`lever`), else of the whole. */
  private thrustNow(s: PlanSubject): { up: number; lever: number | null } {
    const { up, to } = this.throttleNow(s.vessel);
    const held = running(s.vessel) && to > 0 && to < 1 && s.ut - this.lever.since > LEVER_STANDS;
    return held ? { up: up / to, lever: to } : { up, lever: null };
  }

  /** The state a node's directions are read in: at its moment, or now, when that has passed. */
  private at(node: ManeuverNode, ut: number): { r: Vec3; v: Vec3 } | null {
    return stateOnPatches(this.patchItems.current, Math.max(node.ut, ut));
  }

  nodeDv(node: ManeuverNode, ut = node.ut): Vec3 | null {
    const pre = this.at(node, ut);
    return pre && nodeDeltaVInertial(node.dv, pre.r, pre.v);
  }

  /** The burn in hand is a plan again, for what is left of it. */
  private putOff(b: BurnState, ut: number): void {
    const node = this.nodes.find((n) => n.id === b.nodeId);
    const pre = node && this.at(node, ut);
    if (!pre) return;
    node.dv = along(nodeFrame(pre.r, pre.v), b.dvRemaining);
    this.burn = null;
  }

  /** How long before the node its burn begins, s; 0 without an engine. */
  burnLeadFor(s: PlanSubject, node: ManeuverNode): number {
    if (this.burn?.nodeId === node.id) return node.ut - this.burn.lit;
    const known = this.patchesDirty ? undefined : this.flown.find((x) => x.nodeId === node.id);
    if (known) return node.ut - known.lit;
    return planBurn(this.stagesNow(s), sizeOf(node))?.middle ?? 0;
  }

  /** The remaining delta-v of the first node (the burn's own once it is locked), or null. */
  remainingDv(): Vec3 | null {
    const node = this.sortedNodes()[0];
    if (!node) return null;
    return this.burn && this.burn.nodeId === node.id ? this.burn.dvRemaining : this.nodeDv(node, this.predictedAt);
  }

  /** The direction the 'maneuver' SAS mode holds (unit, inertial axes), or null. */
  maneuverHold(): Vec3 | null {
    // (What is left while the thrust fades points anywhere.)
    const dv = this.burn?.shut ? this.burn.dv0 : this.remainingDv();
    return dv && v3.len(dv) > 1e-9 ? v3.normalize(dv) : null;
  }

  /**
   * Node burn bookkeeping after an advance: fix the direction of the push when its burn comes near, and end the node when the push is
   * made (also under power: what is left points the other way from there, and a hold that followed it would turn the ship round with its
   * engines running), or when its time is over. Returns the node that ended, if one did: `completed` says how.
   */
  updateBurn(s: PlanSubject): { id: string; completed: boolean } | null {
    const [node, next] = this.sortedNodes();
    if (!node) {
      this.burn = null;
      return null;
    }
    if (this.burn && this.burn.nodeId !== node.id) this.burn = null;
    const runs = running(s.vessel);
    const opened = runs && !this.open;
    this.open = s.vessel.throttle > 0 && (runs || this.open);
    // (For a whole step: what the craft can turn with is then that without the engine.)
    const still = this.throttleNow(s.vessel).up === 0;
    const out = still && this.quiet;
    this.quiet = still;
    if (this.burn?.shut && out) {
      if (!this.lever.shut || !this.holdsBurn(s) || !goesOn(this.burn) || !turnsAlone(s.vessel)) return { id: node.id, completed: true };
      waitForNose(this.burn);
    }
    if (!this.burn && sizeOf(node) >= NODE_COMPLETE_DV) {
      const lead = this.burnLeadFor(s, node);
      const near = s.ut >= node.ut - lead - NODE_LOCK_LEAD;
      if (near || (runs && Math.abs(node.ut - s.ut) < NODE_THROTTLE_WINDOW && this.litFor(s, node, opened))) {
        this.ensurePatches(s);
        const pre = this.at(node, s.ut);
        if (pre) {
          const dv = nodeDeltaVInertial(node.dv, pre.r, pre.v);
          const whole = planBurn(this.stagesNow(s), v3.len(dv));
          this.burn = { nodeId: node.id, dv0: v3.clone(dv), dvRemaining: dv, frame: nodeFrame(pre.r, pre.v), lit: Math.max(s.ut, node.ut - lead), due: node.ut - lead, seconds: whole?.cut ?? 0, begun: false, push: v3.zero(), worked: { left: v3.len(dv), ut: -Infinity }, shut: false, aimed: false, turns: null, rest: Infinity, kept: null };
        }
      }
    }
    const b = this.burn;
    if (b && runs && split(b).ahead > AIMED * v3.len(b.dvRemaining)) b.aimed = true;
    if (b && b.turns !== null) {
      const off = v3.angle(quat.rotate(s.vessel.q, NOSE), b.dvRemaining);
      const spin = v3.len(s.vessel.w);
      if (off < b.turns.off - NODE_WORK_TURN || spin < CALMER * b.turns.spin) {
        b.turns = { off: Math.min(off, b.turns.off), spin: Math.min(spin, b.turns.spin) };
        b.worked.ut = s.ut;
      }
      const led = out && !turnsAlone(s.vessel);
      if (!this.holdsBurn(s)) {
        if (runs) b.turns = null;
      } else if (led || (off < ON_REST && spin < STANDS)) {
        // (A craft that only its engine turns swings round under power.)
        if (led) b.aimed = false;
        b.turns = null;
        b.dv0 = v3.clone(b.dvRemaining);
        this.lever.shut = false;
      }
    }
    if (b?.begun && isMade(b) && !this.cutsBurn(s)) return { id: node.id, completed: true };
    if (b && v3.len(b.dvRemaining) < b.worked.left - NODE_WORK_DV) b.worked = { left: v3.len(b.dvRemaining), ut: s.ut };
    // (What its engine still gives while it fades belongs to the burn, however near the next one is.)
    if (runs || b?.shut) return null;
    // (The craft falls on along its way while its light is late: where the burn leads from there is another place every moment.)
    if (b && s.ut > b.lit && s.ut - this.predictedAt >= LATE_REFRESH) this.patchesDirty = true;
    const end = b ? Math.max(node.ut, b.lit + b.seconds, b.worked.ut) : node.ut;
    let wait = Math.max(NODE_GRACE, b?.seconds ?? 0);
    // (The hold and the figures go to the next burn when that one comes near.)
    if (next) wait = Math.min(wait, Math.max(0, next.ut - this.burnLeadFor(s, next) - NODE_LOCK_LEAD - end));
    return s.ut > end + wait ? { id: node.id, completed: false } : null;
  }

  /** Whether the engine that runs so long before the time of a burn was lit for it. */
  private litFor(s: PlanSubject, node: ManeuverNode, opened: boolean): boolean {
    const { q, sas } = s.vessel;
    if (sas.enabled && sas.mode === 'maneuver') return true;
    const dv = opened ? this.nodeDv(node, s.ut) : null;
    return dv !== null && v3.dot(quat.rotate(q, NOSE), dv) > BY_HAND * v3.len(dv);
  }

  /** dvRemaining -= a_thrust dt, with the thrust acceleration of the step in inertial axes. */
  burnStep(a: Vec3, dt: number): void {
    const burn = this.burn;
    if (!burn) return;
    burn.push = a;
    const b = burn.dvRemaining;
    b.x -= a.x * dt;
    b.y -= a.y * dt;
    b.z -= a.z * dt;
    // (The thrusters that hold the attitude push a little too: that begins no burn.)
    if (burn.begun || v3.dist(b, burn.dv0) < NODE_COMPLETE_DV / 2) return;
    burn.begun = true;
    burn.kept = this.patches.planned;
    this.patchesDirty = true;
  }

  /**
   * In how many steps from now the lever is to be closed for the burn to end as planned (0: at once); null when that is not `within` so
   * many, and when it is the pilot's to do. An engine goes on pushing while its thrust fades: it is closed by so much earlier.
   */
  cutIn(s: PlanSubject, within: number): number | null {
    const b = this.burn;
    if (!b?.begun || !this.cutsBurn(s)) return null;
    if (v3.len(b.dvRemaining) < NODE_COMPLETE_DV || b.turns !== null || isPast(b)) return 0;
    const [stage, ...rest] = this.stagesNow(s);
    const { up, to } = this.throttleNow(s.vessel);
    if (!stage || !(to > 0)) return null;
    const { ahead, across } = split(b);
    // (Far from the end, and in a burn that was lit too early, the nose is still on its way, and what is left lies across it.)
    if (v3.len(b.dvRemaining) > ((to * stage.thrust) / stage.kg) * (stage.fade + within * PHYSICS_DT + 1) || across > Math.max(1, 0.1 * v3.len(b.dv0))) return null;
    const burn = planBurn([{ ...stage, thrust: to * stage.thrust }, ...rest], ahead, up / to);
    const cut = burn ? burn.cut / PHYSICS_DT : Infinity;
    return cut < within ? cut : null;
  }

  /** Whether the burn in hand ends without the pilot, and so has to be followed: from before its light, for nobody may look a moment later. */
  get endsItself(): boolean {
    return this.burn !== null && this.cutting.has(this.burn.nodeId);
  }

  /** Whether the engine that runs is to be stopped for the pilot at the end of the burn in hand. */
  private cutsBurn(s: PlanSubject): boolean {
    return running(s.vessel) && this.holdsBurn(s);
  }

  /** Whether the burn in hand is flown on the hold, and ends without the pilot. */
  private holdsBurn(s: PlanSubject): boolean {
    const { sas } = s.vessel;
    return this.endsItself && sas.enabled && sas.mode === 'maneuver';
  }

  /** The craft flew on unseen, or otherwise than was shown, and weighed `kg` before: what its engine has burnt since went into the burn in hand, and what it has again did not. */
  flewUnseen(s: PlanSubject, kg: number): void {
    const b = this.burn;
    const push = b ? v3.len(b.push) : 0;
    const exhaust = this.stagesNow(s)[0]?.exhaust ?? 0;
    if (!b?.begun || !(push > 0) || !(kg > 0)) return;
    b.dvRemaining = v3.addScaled(b.dvRemaining, b.push, (-exhaust * Math.log(kg / s.vessel.mp.mass)) / push);
  }

  /** The lever was closed for the pilot: the burn in hand is at its end, or the craft has to turn to what is left of it. */
  shutLever(): void {
    if (this.lever.shut) return;
    this.lever.shut = true;
    this.lever.least = this.lever.at;
    if (!this.burn) return;
    if (this.burn.turns !== null) waitForNose(this.burn);
    else this.burn.shut = true;
  }

  /**
   * The pilot's lever stands at `at`: where it counts as standing. Moved in a burn after it had come to rest, it ends the burn by hand.
   * Closed for the pilot, it stays closed on its way down, and only a lever that is opened again lights the engine.
   */
  leverAt(at: number, ut: number): number {
    const l = this.lever;
    if (at !== l.at) {
      const b = this.burn;
      const least = Math.min(at, l.shut ? l.least : at);
      const opened = l.shut && at > least + LEVER_OPENED;
      // (Before the time of the burn the lever is moved for another push.)
      const byHand = l.shut ? opened : at > 0 && l.at > 0 && ut - l.since > LEVER_STANDS && b !== null && ut >= b.due;
      if (b?.begun && byHand) {
        this.cutting.delete(b.nodeId);
        b.shut = false;
      }
      this.lever = { at, since: ut, shut: l.shut && at > 0 && !opened, least };
      // (Opened again it lights the engine wherever the nose is.)
      if (b && b.turns !== null && at > 0 && !this.lever.shut) [b.turns, b.aimed] = [null, false];
    }
    return this.lever.shut ? 0 : at;
  }

  /** The lever was closed for the pilot, and nothing waits to open it again. */
  leverClosed(s: PlanSubject): boolean {
    const waits = this.burn !== null && (this.burn.shut || this.burn.turns !== null) && this.holdsBurn(s);
    return this.lever.shut && !waits;
  }

  /** Remove a node. True when it was there. */
  dropNode(id: string): boolean {
    const i = this.nodes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    this.nodes.splice(i, 1);
    this.cutting.delete(id);
    if (this.burn && this.burn.nodeId === id) this.burn = null;
    this.patchesDirty = true;
    return true;
  }

  nodeBurnReadout(s: PlanSubject): NodeBurnInfo | null {
    const node = this.sortedNodes()[0];
    if (!node) return null;
    const dv = this.remainingDv();
    if (!dv) return null;
    const left = v3.len(dv);
    const stages = this.stagesNow(s);
    const b = this.burn;
    const { up, lever } = this.thrustNow(s);
    const [first, ...others] = stages;
    const engines = first && lever !== null ? [{ ...first, thrust: lever * first.thrust }, ...others] : stages;
    const rest = planBurn(engines, left, b !== null && (b.shut || running(s.vessel)) ? up : null);
    return {
      nodeId: node.id,
      dvRemaining: v3.clone(dv),
      dvRemainingMag: left,
      burnTime: rest && (b?.shut ? 0 : rest.cut),
      timeToBurnStart: rest && (b ? b.lit : node.ut - rest.middle) - s.ut,
      timeToNode: node.ut - s.ut,
      insufficientDeltaV: rest ? rest.short > 0 : left > 0,
      ...(this.cutting.has(node.id) ? { cuts: true } : {}),
      ...(b && b.turns !== null ? { turns: true } : {}),
    };
  }

  /** The earliest lead time of a node ahead (what a landed vessel's warp looks out for). */
  nodeEvent(s: PlanSubject): WarpEvent | null {
    let best: WarpEvent | null = null;
    for (const node of this.nodes) {
      if (node.ut <= s.ut) continue;
      const t = Math.max(s.ut, node.ut - this.burnLeadFor(s, node) - NODE_WARP_LEAD);
      if (!best || t < best.ut) best = { ut: t, kind: 'node', nodeId: node.id };
    }
    return best;
  }

  /** The SAS modes on offer: 'maneuver' while there is a node, the target modes while a vessel or a port is targeted ('portAlign': a port). */
  sasModesAvailable(): SasMode[] {
    const out: SasMode[] = this.nodes.length > 0 ? SAS_MODES.slice() : SAS_MODES.filter((m) => m !== 'maneuver');
    if (this.targetCraft) for (const m of SAS_TARGET_MODES) if (m !== 'portAlign' || this.targetCraft.portId !== null) out.push(m);
    return out;
  }

  /** The burns that are flown for the pilot, as whoever flies them states them: the whole list, each time it changes. */
  setOrders(burns: readonly OrderedBurn[]): void {
    this.orders = burns.filter((o) => !o.done);
    if (this.ordered && !this.orders.some((o) => o.id === this.ordered!.id)) this.ordered = null;
    this.patchesDirty = true;
  }

  // ----------------------------------------------------------------------------- planning commands

  addNode(ut: number, now: number): string {
    const id = `node-${++this.nodeSerial}`;
    this.nodes.push({ id, ut: Number.isFinite(ut) ? ut : now, dv: { prograde: 0, normal: 0, radial: 0 } });
    this.patchesDirty = true;
    return id;
  }

  /** Edit a node. Returns why not, or null when it was done. */
  setNode(id: string, edit: NodeEdit): string | null {
    const node = this.nodes.find((n) => n.id === id);
    if (!node) return 'No such node';
    if (edit.ut !== undefined && !Number.isFinite(edit.ut)) return 'Invalid node time';
    const dv = { ...node.dv };
    for (const k of ['prograde', 'normal', 'radial'] as const) {
      const x = edit.dv?.[k];
      if (x === undefined) continue;
      if (!Number.isFinite(x)) return 'Invalid delta-v';
      dv[k] = Math.max(-NODE_MOST_DV, Math.min(NODE_MOST_DV, x));
    }
    if (edit.cuts === true) this.cutting.add(id);
    else if (edit.cuts === false) this.cutting.delete(id);
    if (edit.dv === undefined && edit.ut === undefined) return null;
    // A burn in hand goes on: what has been pushed is pushed, and the edit is a change of the rest.
    const b = this.burn?.nodeId === id ? this.burn : null;
    if (b) {
      const change = inFrame(b.frame, { prograde: dv.prograde - node.dv.prograde, normal: dv.normal - node.dv.normal, radial: dv.radial - node.dv.radial });
      b.dvRemaining = v3.add(b.dvRemaining, change);
      b.dv0 = v3.clone(b.dvRemaining);
      b.worked = { left: v3.len(b.dvRemaining), ut: b.worked.ut };
      b.kept = null;
      b.rest = Infinity;
      b.turns = null;
      const [stage] = this.burnStages;
      const brief = stage !== undefined && v3.len(b.dvRemaining) < (STEADY + v3.angle(b.push, b.dvRemaining) / SWING) * (stage.thrust / stage.kg);
      if (b.shut || (b.begun && brief && this.cutting.has(id) && split(b).across > REST_DV)) waitForNose(b);
    }
    node.dv = dv;
    if (edit.ut !== undefined && edit.ut !== node.ut) {
      node.ut = edit.ut;
      // Put off to another moment, it is a burn of its own for what is left.
      if (b?.begun) node.dv = along(b.frame, b.dvRemaining);
      if (b) this.burn = null;
    }
    this.patchesDirty = true;
    return null;
  }

  /** Forget the plan (the pilot moved to another vessel). */
  clear(): void {
    this.nodes = [];
    this.orders = [];
    this.ordered = null;
    this.cutting.clear();
    this.burn = null;
    this.patchesDirty = true;
    this.stageInfoDirty = true;
  }

  /** The node list and the burn as the session's state hash takes them. */
  hashState(): unknown[] {
    return [this.sortedNodes().map((n) => [n.id, n.ut, n.dv.prograde, n.dv.normal, n.dv.radial]), this.burn ? [this.burn.nodeId, this.burn.dvRemaining.x, this.burn.dvRemaining.y, this.burn.dvRemaining.z] : null];
  }
}

const sizeOf = (n: ManeuverNode): number => Math.hypot(n.dv.prograde, n.dv.normal, n.dv.radial);
/** The push is made, or what is left points back. One whose lever was closed for the pilot is over when the engine is out. */
const isMade = (b: BurnState): boolean => !b.shut && (v3.len(b.dvRemaining) < NODE_COMPLETE_DV || (b.turns === null && v3.dot(b.dvRemaining, b.dv0) < 0));
/** What is left of a burn, m/s: along the way it is pushed last, and across it. */
const split = (b: BurnState): { ahead: number; across: number } => {
  const ahead = v3.dot(b.dvRemaining, b.push) / (v3.len(b.push) || 1);
  return { ahead, across: Math.sqrt(Math.max(0, v3.lenSq(b.dvRemaining) - ahead * ahead)) };
};
/** The engine only adds to what is left: it is at the end, or the plan was changed under way and the craft has to turn round. */
const isPast = (b: BurnState): boolean => b.aimed && split(b).ahead < 0;
/** Too much is left to call it the end. (An engine that does not get nearer by half each time is let be.) */
const goesOn = (b: BurnState): boolean => v3.len(b.dvRemaining) > REST_DV && v3.len(b.dvRemaining) < b.rest / 2;
const waitForNose = (b: BurnState): void => void Object.assign(b, { shut: false, turns: { off: Math.PI, spin: Infinity }, rest: v3.len(b.dvRemaining) });
const running = (v: Vessel): boolean => v.throttle > 0 && v.thrust > 0;
/** Whether the craft brings its nose about in a useful time with the engine out (as its last step found it, with the engine out): from rest to rest. */
const turnsAlone = (v: Vessel): boolean => 2 * Math.sqrt(Math.PI / Math.min(v.authority[0] / v.mp.i[0], v.authority[2] / v.mp.i[2])) < TURNS_WITHIN;
const along = (f: NodeFrame, dv: Vec3): ManeuverNode['dv'] => ({ prograde: v3.dot(dv, f.prograde), normal: v3.dot(dv, f.normal), radial: v3.dot(dv, f.radial) });
const inFrame = (f: NodeFrame, dv: ManeuverNode['dv']): Vec3 => v3.addScaled(v3.addScaled(v3.scale(f.prograde, dv.prograde), f.normal, dv.normal), f.radial, dv.radial);

/** How the thrust of the engines on these parts comes and goes, s: the mean by their thrust. */
function lagOf(v: Vessel, parts: readonly number[]): { rise: number; fade: number } {
  let [thrust, rise, fade] = [0, 0, 0];
  for (const i of parts) {
    for (const m of v.parts[i]!.def.modules) {
      if (m.type !== 'engine' || m.fixedBurn) continue;
      thrust += m.thrustVac;
      rise += m.thrustVac * m.spoolUp;
      fade += m.thrustVac * m.spoolDown;
    }
  }
  return thrust > 0 ? { rise: rise / thrust, fade: fade / thrust } : { rise: 0, fade: 0 };
}

/**
 * A chain for the closest-approach search over three revolutions: when it ends on a closed conic that has no
 * event (it was predicted with the three-revolution encounter search), that patch runs for three periods.
 */
function threeRevolutions(chain: readonly (Patch | PatchWithOrbit)[]): (Patch | PatchWithOrbit)[] {
  const out = chain.slice();
  const last = out[out.length - 1];
  if (!last || !('orbit' in last) || last.patch.endReason !== 'closed' || last.orbit.period === null) return out;
  out[out.length - 1] = { patch: { ...last.patch, tEnd: last.patch.tStart + THREE_PERIOD_ENCOUNTER_SEARCH * last.orbit.period }, orbit: last.orbit };
  return out;
}

/** The step at which the search samples the separation at `t`: on the piece of the common span that both conics of that instant cover. */
function searchStep(a: ChainEval, b: ChainEval, t0: number, t1: number, t: number): number {
  const ia = a.indexAt(t);
  const ib = b.indexAt(t);
  if (ia < 0 || ib < 0) return 0;
  const pa = a.items[ia]!;
  const pb = b.items[ib]!;
  const span = Math.min(t1, pa.patch.tEnd, pb.patch.tEnd) - Math.max(t0, pa.patch.tStart, pb.patch.tStart);
  if (!(span > 0)) return 0;
  const shortest = Math.min(pa.orbit.period ?? Infinity, pb.orbit.period ?? Infinity);
  return span / Math.max(2, Number.isFinite(shortest) ? Math.ceil((APPROACH_SAMPLES_PER_PERIOD * span) / shortest) : APPROACH_SAMPLES_PER_PERIOD);
}

/**
 * The next closest approaches of two chains, EACH ONCE, in time order. The search (src/sim/orbit/chainApproach.ts)
 * samples the separation and refines every sampled minimum; one that it finds from two neighbouring brackets
 * (the sample minimum and the turn of the range rate) it knows for one only when the two refinements agree to
 * its tolerance of milliseconds, and a FLAT minimum has no instant that sharp: at tens of thousands of km the
 * separation changes by less than a rounding over a second, the two land a second apart, the approach is listed
 * twice and the next one is cut off the list. Here: two entries closer in time than ONE SAMPLING STEP of the
 * search are one minimum (minima the sampling tells apart lie at least a step apart), the nearer of the two
 * is kept, and twice the number shown is asked for so that a duplicate never costs an approach.
 * The horizon is bounded so that the search takes at most `APPROACH_MAX_SAMPLES` whatever the two periods
 * are (it never binds on three revolutions about one body); a chain without a finite span is not searched.
 */
function distinctApproaches(system: BodySystem, own: readonly (Patch | PatchWithOrbit)[], target: readonly (Patch | PatchWithOrbit)[]): ChainApproach[] {
  const a = chainOf(own);
  const b = chainOf(target);
  const t0 = Math.max(a.tStart, b.tStart);
  const end = Math.min(a.tEnd, b.tEnd);
  if (!Number.isFinite(t0) || !Number.isFinite(end) || !(end > t0)) return [];
  let shortest = Infinity;
  for (const it of a.items) if (it.orbit.period !== null) shortest = Math.min(shortest, it.orbit.period);
  for (const it of b.items) if (it.orbit.period !== null) shortest = Math.min(shortest, it.orbit.period);
  if (!(shortest > 0)) return [];
  const horizon = Math.min(end - t0, (APPROACH_MAX_SAMPLES / APPROACH_SAMPLES_PER_PERIOD) * shortest);
  const found = chainClosestApproaches(system, own, target, { count: 2 * APPROACHES_SHOWN, samplesPerPeriod: APPROACH_SAMPLES_PER_PERIOD, maxSamples: APPROACH_MAX_SAMPLES, horizon });
  const out: ChainApproach[] = [];
  for (const c of found) {
    const last = out[out.length - 1];
    if (last && c.ut - last.ut < searchStep(a, b, t0, t0 + horizon, c.ut)) {
      if (c.distance < last.distance) out[out.length - 1] = c;
      continue;
    }
    out.push(c);
  }
  return out.slice(0, APPROACHES_SHOWN);
}
