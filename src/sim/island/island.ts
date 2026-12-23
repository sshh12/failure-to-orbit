/**
 * The island (./api.ts): N vessels on one clock's tick grid in one
 * frame, stepped by one loop. The per-vessel state machine, the exact rails advance, the hand-overs, the
 * step loop and the terrain triggers are v1's `World` algorithms, moved here unchanged in numerics: an
 * island of one with no reference orbit produces exactly the numbers of v1's `stepVessel` on the tick grid.
 *
 * Nothing here reads a clock, a socket or storage. Time moves only through `step` and `advanceTo`.
 */
import { NEUTRAL_CONTROLS, type ControlInputs } from '@/core/contracts/controls';
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { IslandOpChecksum } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { quat, type Quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { belowFloor, floorAltitude } from '../bodies/shape';
import { CONTROL_TICKS, SUN_SAMPLE_TICKS, TICKS_PER_SECOND, ceilTick, utOfTick } from '../clock';
import { nextGridTick } from './schedule';
import { nextRadiusCrossing } from '../orbit/events';
import { canTurnCoasting, rcsTranslationActive } from '../control/allocation';
import { collidersOf, queryCounters } from '../vessel/collide/colliders';
import { vesselDistance } from '../vessel/collide/vessels';
import { planCollision, type CollisionPlan } from '../contact/damage';
import type { PairMemory } from '../contact/memory';
import { BLOW_LEVER, makePairPass, motionBound, type PairPass } from '../contact/pass';
import { contactTuning, debrisOutcomeTolerance, type ContactTuning, type DebrisOutcomeTolerance } from '../contact/tuning';
import { destroyParts, EXPLOSION_ENERGY_PER_KG, EXPLOSION_MAX_DELTA_V, loseCrewToBlow, presentedArea } from '../dynamics/failure';
import { fallAsleep, SLEEP_SPEED, SLEEP_TIME, substepForces, substepIntegrate, type StepOptions, type SubstepRun } from '../dynamics/integrator';
import { eventPartId, findPartByKey, findPartOfLineage, partKeyOf } from '../vessel/ids';
import { vesselLeaves } from '../vessel/leaves';
import { computeMassProps } from '../vessel/massProps';
import { armPort } from '../vessel/modules/dockingPortState';
import { applyImpulse, crewAliveOf, separateVessel } from '../vessel/split';
import { cloneVessel, defaultControlPart } from '../vessel/assemble';
import { dockFace } from '../vessel/dock';
import { weldDebris } from '../vessel/weld';
import { originOf as partOriginOf, parseSoloId, rootedOf, setRooted, soloIdFor } from '../vessel/ident';
import { craftIdOfPiece, singleCraftVesselId } from '../vessel/ids';
import { dirFromLatLon, enuBasis } from '../frames/bodyFrames';
import { flightDirections } from '../nav/navball';
import { propagate, type Orbit } from '../orbit/kepler';
import {
  abort as abortVessel,
  fireNextStage,
  holdOnGround,
  isControllable,
  integrationCause as vesselIntegrationCause,
  needsIntegration as vesselNeedsIntegration,
  vesselClearance,
  rideBody,
  setFineControl,
  toggleLights,
  setRcsEnabled,
  setSasEnabled,
  setSasHoldDirection,
  setSasMode,
  settleStored,
  stepVessel,
  structureOf,
  toggleLegs,
  type StepResult,
  type Vessel,
} from '../vessel';
import type { CraftRuntime, PartRuntime, StepContext, StructuralRecord } from '../vessel/types';
import {
  REFERENCE_SETTLE_DISTANCE,
  REFERENCE_SETTLE_SPEED,
  type AddOptions,
  type AdvanceReport,
  type AppliedOp,
  type CaptureConstraint,
  type ClearingPair,
  type CommandOutcome,
  type Departure,
  type HeldStepCounters,
  type InputCounters,
  type InputReceipt,
  type Island,
  type IslandCommand,
  type IslandCounters,
  type IslandDeps,
  type IntegrationCause,
  type IslandEvent,
  type IslandInit,
  type IslandInput,
  type IslandMember,
  type IslandOp,
  type IslandShape,
  type IslandState,
  type MemberMode,
  type MemberTier,
  type NascentOrigin,
  type NascentPair,
  type PairHook,
  type PairRef,
  type PairWorkCounters,
  type Reach,
  type ReferenceOrbit,
  type ReservationState,
  type StepMode,
  type ThresholdOutcome,
} from './api';
import { COMMAND_AUTHORITY, INPUT_REPLICATION, ISLAND_CALL_ACCOUNT, POSE_CORRECTION_MAX_ANGLE, POSE_CORRECTION_MAX_DISTANCE, POSE_CORRECTION_MAX_RATE, POSE_CORRECTION_MAX_SPEED } from './api';
import { ArmedTier, type ArmedModel } from './armed';
import { GROUND_GATE_MARGIN, groundGate, IslandEnv, regimeAltitude, stableHeight } from './environment';
import { BodyFrames, comStateOf, setFromCom } from './frames';
import { encodeIsland, encodeMember, encodeStateOutcome, encodeVesselBlob, islandHash, memberVessel } from './codec';
import { isDebris } from './far';
import { afterUndocked, dockingHead, dockingMemberGone, dockingRenamed, dockingStructureChanged, dockingTail, softSpecOf, strainOf, undockPort } from './docking';
import { applyIslandOp, checksumOfVessel, decodeBlob, executeIslandOp, IslandOpError, opFromRecord, sameOperation } from './ops';
import { computeRailsEvent, crossSoi, orbitOf, railsEventOf, railsStateAt, resolveTerrainEvent, shifted, type RailsEvent } from './rails';
import { IslandStateError, restoreIslandState, SavedState, saveIslandState } from './state';
import { IMPACT_DISC_RADIUS, IMPACT_REFRESH_DISTANCE, TerrainPolicy, VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE, type TerrainRefusal } from './terrainPolicy';

/** Inertial body rate above which a vessel keeps turning through a rails advance instead of being frozen, rad/s. */
export const ROTATION_WARP_LIMIT = 0.5 * DEG;
/** A sleeper this near a held member that goes was carried by it, m, unless it stands under it. */
const SUPPORT_GAP = 0.03;
/** Two members of which neither carries the other: the vertical share of what is between them is less than this. */
const SUPPORT_LEAN = 0.1;
/** SAS pointing error below which the attitude tracks the hold direction across a rails advance, rad. */
export const SAS_TRACK_ERROR = 2 * DEG;
/** In real time a piloted coast is stepped until the nose is this close to the direction the SAS holds (rad), at this rate at most (rad/s: the direction itself turns with the orbit). */
const SETTLED_ERROR = 0.3 * DEG;
const SETTLED_DIRECTION_RATE = 0.2 * DEG;
/** The same for a stability hold: the turn has stopped, rad/s. */
const SETTLED_RATE = 0.05 * DEG;
/** After a member's own sphere-of-influence crossing was put off (the island crosses with its anchor), its conic is examined again this much later, s. */
export const SOI_RECHECK_TIME = 600;
/** Collision vertices warmed per control tick around the predicted touchdown point of a piloted member. */
export const PREWARM_BUDGET = 48;
/** Radar altitude below which the touchdown area is warmed, m. */
export const PREWARM_RADAR_ALTITUDE = 1500;
/** Vertical speed over the ground above which a member is climbing and no touchdown area is warmed for it, m/s. */
export const PREWARM_CLIMB_SPEED = 0.5;
/** `linkedTo`: above this many members the pairs are found in a grid (below it every pair is tried: cheaper than the grid). */
export const LINK_GRID_FROM = 48;
/** `linkedTo`: members whose reach is within this factor of the smallest are in the grid; one beyond it is tried against every member. */
export const LINK_REACH_SPREAD = 8;

/** The pilot's seat: what the island latches for one account. */
export interface Seat {
  accountId: string;
  vesselId: string;
  /** The craft of that vessel she sits in (`Island.seatOf`); null = none stated. */
  craftId: string | null;
  /**
   * HER CONTROL POINT (the lead's decision of 2026-12-08 on review 2's findings 2 and 3): the part
   * of her craft she flies it from - a command part or a docking port, by its part key - set by her `controlPoint` command
   * whether or not she is at the helm; null = her craft's own command part (`defaultControlPart`). At the helm it is the
   * helm's control part (the CTL frame, the docking instrument's own port, the 'portAlign' hold).
   */
  controlPart: string | null;
  controls: ControlInputs;
  sasHold: Vec3 | null;
  reference: 'surface' | 'orbit';
  // (No tick of an outage: the directory keeps the outage and runs its timers on up-time.)
}

/** A member with everything the island keeps about it (the read view is `IslandMember`). */
export interface Rec {
  vessel: Vessel;
  slot: number;
  mode: MemberMode;
  tier: MemberTier;
  orbit: Orbit | null;
  railsEvent: RailsEvent | null;
  pilot: string | null;
  attended: boolean;
  bornTick: number;
  revision: number;
  controllable: boolean;
  thresholdWatch: boolean;
  terrainRegime: boolean;
  previous: { r: Vec3; v: Vec3; q: Quat } | null;
  trackHold: boolean;
  /** Seconds without any force while integrated. */
  coastTime: number;
  /** Integrate until the vessel's own state says it must be (a vessel that left rails at an atmosphere entry or before the ground). */
  forceIntegrate: boolean;
  /** Inside the armed margin of another member: both are integrated. */
  nearOther: boolean;
  env: IslandEnv;
  /** The environment of the member's read-outs (`environmentOf`); made when first asked for. */
  viewEnv: IslandEnv | null;
  prevR: Vec3;
  prevV: Vec3;
  prevQ: Quat;
  /** The body rate before the member's last step (the strength of its docked links reads the change; not state). */
  prevW: Vec3;
  admittedFromHead: number | null;
  reservation: ReservationState;
  /** The host keeps the member from every weld (the `protect` input). State. */
  protected: boolean;
  removed: boolean;
  /** Armed: the tick the vessel's own r, v and age were last brought to (they are evaluated from the conic when read); -1 = not current. */
  stateTick: number;
  /** Armed: the sun sample of the vessel is current up to this tick. */
  sunTick: number;
  /** Armed: place in the tier's list; -1 = not Armed. */
  armedAt: number;
  /** Armed: the instant its conic comes down to the terrain gate (it leaves the tier there); null = never. */
  gateUt: number | null;
  /** Armed: its conic comes within reach of the ground of the island's body (the island holds the body for it). Not state: the conic says it. */
  groundPath: boolean;
  /** What the Armed tier's schedule knows of this member (./armed.ts); events that carry another serial are void. Not state. */
  model: ArmedModel | null;
  serial: number;
  evSerial: number;
}

/** What a member's step starts from (taken before it, compared after it). */
interface PreStep {
  env: IslandEnv;
  must: boolean;
  parts: number;
  crewAlive: boolean;
  id: string;
  hold: Vessel['hold'];
  surface: Vessel['surface'];
  /** The part the helm is flown from, by its key, of a docked assembly somebody is seated in (an undock in the step: `reseat`); null otherwise. */
  controlKey: string | null;
}

/**
 * Where a seat of the craft `craftId` sits after ONE division (`IslandImpl.reseat`, at every division): of the parts of
 * THE CRAFT OR A PIECE CRAFT THAT LEFT IT IN THE DIVISION (one whose `parent` is `craftId`: a piece's craft id need not
 * begin with its parent's, contact-docking-14 S5), THE FIRST CREWED COMMAND PART, else the first command part, in the
 * order of `pieces` and of their parts - with the piece that holds it and the craft it is of now. Null: no command part
 * of the craft is left in them.
 */
function seatPart(pieces: readonly Rec[], craftId: string): { rec: Rec; craftId: string } | null {
  let any: { rec: Rec; craftId: string } | null = null;
  for (const p of pieces) {
    const v = p.vessel;
    for (const part of v.parts) {
      if (part.command === null) continue;
      const c = v.crafts[part.craft]!;
      if (c.craftId !== craftId && c.parent !== craftId) continue;
      if (part.command.crew.length > 0) return { rec: p, craftId: c.craftId };
      any ??= { rec: p, craftId: c.craftId };
    }
  }
  return any;
}

/**
 * A seat's craft LIVES in `v`: a command part of the craft `craftId` is aboard - the part she sits in
 * (the helm follows life; a seat whose craft has none is not at the helm and is passed no helm).
 */
function craftCommandsIn(v: Vessel, craftId: string): boolean {
  for (const p of v.parts) if (p.command !== null && v.crafts[p.craft]!.craftId === craftId) return true;
  return false;
}

/** The order of `ThresholdOutcome` (an operation lists them in it). */
const OUTCOME_ORDER: readonly ThresholdOutcome[] = ['partDestroyed', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash', 'splashed', 'asleep', 'awake'];

/**
 * THE THRESHOLDS TOLD AT THEIR TICK (`IslandImpl.toldAtTick`): each a decision of the server about a member's own state that a
 * predicting island does not make - the sleep and the wake and THE FAMILY (request
 * contact-docking-23 C): a splashdown confirmed, a crew lost, a canopy failed; and a leg's collapse (`legCollapsed`: a
 * `jointBroken` of a leg). The step that decides one writes the member's `outcome` at its end, stamped with its tick. The other
 * kinds stay with the control tick: what they change of a member comes with their own operations at their tick (a part
 * destroyed, a joint broken: `destroy`, `split`), or nothing of its state (`touchdown`, `splash`: events).
 */
const TOLD_AT_TICK: ReadonlySet<ThresholdOutcome> = new Set<ThresholdOutcome>(['splashed', 'crewLost', 'chuteFailed', 'asleep', 'awake']);

/** Whether a step's `jointBroken` events name a leg that collapsed (a part with legs, still the vessel's: failure.ts `collapseLegs`) - not a joint that divided the vessel. */
function legCollapsed(events: readonly SimEvent[], v: Vessel): boolean {
  for (const e of events) {
    if (e.type !== 'jointBroken') continue;
    for (const p of v.parts) if (eventPartId(v, p) === e.partId && p.modules.some((m) => m.type === 'legs')) return true;
  }
  return false;
}

const cloneControls = (c: ControlInputs): ControlInputs => ({ pitch: c.pitch, yaw: c.yaw, roll: c.roll, translate: { x: c.translate.x, y: c.translate.y, z: c.translate.z }, throttle: c.throttle });

function hasArmedEngine(v: Vessel): boolean {
  for (const p of v.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const ms = p.modules[m]!;
      const md = p.def.modules[m]!;
      if (ms.type === 'engine' && md.type === 'engine' && !md.fixedBurn && ms.active && !ms.flameout) return true;
    }
  }
  return false;
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const NONE_ENDED: readonly string[] = Object.freeze([]);
const sameNumbers = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const sameStrings = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
/** The canonical order of inputs: tick, account id, sequence. */
export const inputOrder = (a: IslandInput, b: IslandInput): number => a.tick - b.tick || byId(a.accountId, b.accountId) || a.seq - b.seq;
/** A `jump` to `toTick` is taken where the island (or its stamp) stands at `tick`: a whole tick after it - never into the past or nowhere. */
export const jumpAccepted = (toTick: number, tick: number): boolean => Number.isInteger(toTick) && toTick > tick;
const pairKey = (a: string, b: string): string => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/** A craft's solo id set to `id` (held only where it is not the old rule's: src/sim/vessel/ident.ts). */
function setSolo(c: CraftRuntime, id: string): void {
  if (id === singleCraftVesselId(c)) delete c.solo;
  else c.solo = id;
}

/** The root part of the one craft of `v` (the part that bears its craft's root name), when it is aboard and the craft is a piece whose solo id is its root's (origin, count). */
function soloRoot(v: Vessel): PartRuntime | null {
  if (v.crafts.length !== 1) return null;
  const c = v.crafts[0]!;
  const root = v.parts.find((p) => p.craft === 0 && p.instanceId === c.root);
  if (c.parent === null || root === undefined) return null;
  const o = partOriginOf(v, root);
  return v.id === soloIdFor(o.craft, o.name, rootedOf(v, root)) ? root : null;
}

/**
 * THE GUARD'S NAME (`IslandImpl.issue`, contact-docking-14 S8) for a vessel of a division whose id another bears, the first
 * `free` accepts within `bound` tries (enough: fewer vessels bear ids than that): a vessel of one craft whose solo id is its
 * root part's (origin, count) - the root's count raised to the next generation, the craft's solo id following, and where the
 * division made the craft (`made`) its craft id too (S4 of the new solo id); any other vessel of one craft `<id>~<n>`, its craft's solo id following; an assembly's
 * piece `<id>~<n>`. True when the vessel is of one craft (the guard is counted).
 */
function guardName(v: Vessel, free: (id: string) => boolean, bound: number, made: boolean): boolean {
  const root = soloRoot(v);
  if (root !== null) {
    const o = partOriginOf(v, root);
    for (let g = rootedOf(v, root) + 1, n = 0; n < bound; g++, n++) {
      const id = soloIdFor(o.craft, o.name, g);
      if (!free(id)) continue;
      const c = v.crafts[0]!;
      if (made) c.craftId = craftIdOfPiece(c.parent!, c.root, id);
      setRooted(c, root, g);
      setSolo(c, id);
      v.id = id;
      return true;
    }
  } else {
    const base = v.id;
    for (let n = 2; n < bound + 2; n++) {
      const id = `${base}~${n}`;
      if (!free(id)) continue;
      v.id = id;
      if (v.crafts.length === 1) setSolo(v.crafts[0]!, id);
      return v.crafts.length === 1;
    }
  }
  throw new Error(`island: no free id for "${v.id}" within ${bound} tries`);
}

/**
 * The vessels a division made take the ids the server's island gave them (a shadow following its server: `followOps`).
 * The ids are the vessel package's; a stated id that is not is THE GUARD'S (`guardName`): of a vessel of one craft its root
 * part's origin at a higher count, or `<id>~<n>`; of an assembly's piece `<id>~<n>`. False, nothing changed, when the two
 * lists are not of one division.
 */
function takeIssuedIds(created: readonly Vessel[], stated: readonly string[]): boolean {
  if (created.length !== stated.length) return false;
  const take: (() => void)[] = [];
  for (let i = 0; i < created.length; i++) {
    const v = created[i]!;
    const id = stated[i]!;
    if (id === v.id) continue;
    const root = soloRoot(v);
    const s = parseSoloId(id);
    if (root !== null && s !== null) {
      const o = partOriginOf(v, root);
      if (s.craft !== o.craft || s.name !== o.name || s.count <= rootedOf(v, root)) return false;
      take.push(() => {
        const c = v.crafts[0]!;
        c.craftId = craftIdOfPiece(c.parent!, c.root, id);
        setRooted(c, root, s.count);
        setSolo(c, id);
        v.id = id;
      });
    } else if (root === null && id.startsWith(`${v.id}~`) && /^[1-9][0-9]*$/.test(id.slice(v.id.length + 1))) {
      take.push(() => {
        v.id = id;
        if (v.crafts.length === 1) setSolo(v.crafts[0]!, id);
      });
    } else return false;
  }
  for (const t of take) t();
  return true;
}
export const orderedPair = (a: string, b: string): PairRef => (a < b ? { a, b } : { a: b, b: a });

/**
 * How a vessel a member brought into being was born (`NascentOrigin`), from the events of what made it: of an undock
 * when an `undocked` event names it among the vessels it created (the ids as the island issued them: `issue` writes
 * them into the events), of a separation of the craft's hardware or a break otherwise. Exact: an undock is the one
 * thing that tells `undocked`, and it names every vessel it made.
 */
function originOf(vessel: Vessel, events: readonly SimEvent[]): NascentOrigin {
  for (const e of events) if (e.type === 'undocked' && e.newVesselIds.includes(vessel.id)) return 'undock';
  return 'separation';
}

/** Why a seat's controls and commands are refused on a vessel nobody aboard can command. */
const NO_AUTHORITY = 'No command authority';

/**
 * What a replica holds of a member in contact (`IslandImpl.contactOutcomes`): the member as its last outcome
 * stated it, stepped alone since. `rec` is a record of its own, never a member; the rest is what the shadow
 * was made under (a change of any of them voids it).
 */
interface Shadow {
  rec: Rec;
  parts: number;
  id: string;
  reference: ReferenceOrbit | null;
  bodyId: string;
  ok: boolean;
  /** The tick the twin is a state of (one made inside a step from a state of the step's end is not stepped in that step). */
  tick: number;
  /** The member took the sub-stepped path with another while it was followed: a replica holds it within the tolerances, not to the bit (`inContact`). */
  touch: boolean;
  /** The separations the twin made by itself in its last step: a replica's own copies, which the server's report of them does not make again (`followOps`). */
  own: readonly StructuralRecord[] | null;
  /** The member whose twin this one was cut from by a reported operation: what is not known of the one is not known of the other (`replicaLost`). */
  from: Rec | null;
  /** The member's controls and helm seat as the step under way began with them (a member that leaves inside the step loses its seat; a replica stepped it with them). */
  controls: ControlInputs | null;
  seat: Seat | null;
  /** The tick until which the member is followed whatever else holds (the rules' `outcomeFollowTime` after a threshold outcome or a break it was cut by). */
  until: number;
  /** The control tick at which a piece of debris that was in a contact was first found out of it (it is followed on for the rules' `outcomeFollowTime`: `contactOutcomes`); undefined while it touches. */
  apart?: number;
  /** A piece of debris within the debris tolerances (`contactDue`): how far it stood from the twin at the last control tick's look, m, and the tick that distance last changed. */
  off?: number;
  still?: number;
  /**
   * The twin took an operation or a blast since the member's last outcome (or was cut by one): a replica has what
   * the twin has only when that operation has reached it, so a POSE of the member meanwhile is no correction
   * (`outcomePending`: true until the outcome is reported, as for a member the island does not follow).
   */
  moved?: boolean;
}

/** What a group's collisions leave to do once its vessels' steps are closed (`IslandImpl.collide`). */
interface Collided {
  /** Parts to destroy on vessels that the collisions brought into being (by index in the piece), in the order they were decided. */
  later: Map<Vessel, number[]>;
  /** The members of the destructive collisions. */
  whole: Rec[];
}

/**
 * A step's collector for what is made when the step is over (a collision's damage): the same lists of events,
 * new vessels and records, at the instant the step ends (the pieces' craft join at that tick, the events are
 * of it), as a replica that applies the operations at their stamp has them.
 */
function atStepEnd(ctx: StepContext, ut: number): StepContext {
  const out: StepContext = { ut, env: ctx.env, instant: false, events: ctx.events, spawned: ctx.spawned };
  if (ctx.records) out.records = ctx.records;
  return out;
}

/** The owners of a vessel's craft as one key (sorted, each once; nobody = the empty key). */
function ownersOf(v: Vessel): string {
  const ids = new Set<string>();
  for (const c of v.crafts) if (c.ownerId !== null) ids.add(c.ownerId);
  return [...ids].sort().join('\n');
}

/** A piece of a vessel that was held when a joint broke: asleep pieces wake, a piece without a closed clamp is no longer held by the clamps. */
function releaseHold(v: Vessel, held: Vessel['hold']): void {
  if (held === 'asleep') {
    v.hold = null;
    v.anchor = null;
  } else if (held === 'clamps') {
    const clamped = v.parts.some((p) => p.modules.some((m) => m.type === 'launchClamp' && !m.released));
    v.hold = clamped ? 'clamps' : null;
    if (!clamped) v.surface = 'none';
    v.anchor = null;
    // (Off the clamps an antenna is out on its own: `settleStored`.)
    settleStored(v);
  }
}

/** A twin that does not take an operation as the server's member did (`followOps`): its joint, part or issued ids are not the twin's. */
class TwinRefusal extends Error {
  constructor(what: 'joint' | 'part' | 'ids') {
    super(`the twin does not take the operation: ${what}`);
    this.name = 'TwinRefusal';
  }
}

function emptyReport(): AdvanceReport {
  return { events: [], ops: [], commands: [], departures: [], arrivals: [], replan: [], incompleteTerrain: false, held: false, frameChange: null };
}

export class IslandImpl implements Island {
  readonly id: string;
  tick: number;
  bodyId: string;
  reference: ReferenceOrbit | null = null;
  mode: StepMode;
  rate: number;
  mergeTick: number | null = null;
  /** THE JUMP IN FORCE (`Island.jumpTo`; the `jump` input): let go when the island stands at or past it. */
  jumpTo: number | null = null;
  readonly counters: IslandCounters & HeldStepCounters & PairWorkCounters & { readonly inputs: InputCounters } = { steps: 0, railsAdvances: 0, freeSteps: 0, heldSteps: 0, probeSubsteps: 0, pairSubsteps: 0, contactPairs: 0, armedTests: 0, armedSweeps: 0, debrisDuePosition: 0, debrisDueVelocity: 0, debrisDueStill: 0, debrisDueApart: 0, pairSweeps: 0, pairAdvances: 0, pieceTests: 0, pieceMeasures: 0, contactPoints: 0, inputs: { rebound: 0, refusedAtStamp: 0 } };

  readonly frames: BodyFrames;
  readonly policy: TerrainPolicy;
  readonly recs: Rec[] = [];
  /** The members that are not Armed, in slot order: what a step and a rails advance go through. */
  readonly active: Rec[] = [];
  private readonly byVesselId = new Map<string, Rec>();
  /** The Armed members and the schedule of their wake-ups (./armed.ts). */
  readonly armedTier: ArmedTier = new ArmedTier(this);
  /** Ticks between two tests of the armed margin (`claim.armedTestInterval`). */
  readonly armedTestTicks: number;
  readonly seats = new Map<string, Seat>();
  /** Inputs stamped for ticks the island has not reached, in arrival order. */
  queue: IslandInput[] = [];
  nascentPairs: NascentPair[] = [];
  clearingPairs: ClearingPair[] = [];
  captures: CaptureConstraint[] = [];
  /** A rails advance is under way since the last step: attitudes were frozen or set to track once. */
  railsWarp = false;

  /** The pair pass (src/sim/contact): the island's hook unless a test replaces it. What it keeps between ticks is the island's state (`contactMemory`). */
  private readonly pass: PairPass;
  /** The numbers of contact, of its outcomes and of fragment merging as the rules state them (src/sim/contact/tuning.ts). */
  private readonly tuning: Readonly<ContactTuning>;
  /** `tuning.outcomeFollowTime` in ticks. */
  private readonly followTicks: number;
  /** The tolerances of a debris member in a contact that persists (`contactDue`; src/sim/contact/tuning.ts). */
  private readonly debrisTolerance: Readonly<DebrisOutcomeTolerance>;
  private hook: PairHook;
  private report: AdvanceReport = emptyReport();
  private refOrbit: Orbit | null = null;
  private refCacheUt = NaN;
  private refCache: { r: Vec3; v: Vec3 } = { r: v3.zero(), v: v3.zero() };
  private readonly impactHints = new Map<string, { bodyId: string; latitude: number; longitude: number }>();

  constructor(
    readonly deps: IslandDeps,
    init: IslandInit,
    frames?: BodyFrames,
  ) {
    if (!Number.isInteger(init.tick)) throw new Error(`island ${init.id}: tick ${init.tick} is not a whole tick`);
    if (!deps.defs.bodies[init.bodyId]) throw new Error(`island ${init.id}: unknown body "${init.bodyId}"`);
    this.id = init.id;
    this.tick = init.tick;
    this.bodyId = init.bodyId;
    this.mode = init.mode ?? 'authoritative';
    this.pass = makePairPass(deps.rules);
    this.hook = this.pass;
    this.tuning = contactTuning(deps.rules);
    this.followTicks = Math.round(this.tuning.outcomeFollowTime * TICKS_PER_SECOND);
    this.debrisTolerance = debrisOutcomeTolerance(deps.rules);
    this.rate = init.rate ?? 1;
    this.frames = frames ?? new BodyFrames(deps.system, deps.terrain, deps.ground, deps.rules.expiry.lostDistance);
    this.policy = deps.policy ?? new TerrainPolicy(deps.terrain);
    // (An island that takes the place of one of the same name over the same policy takes over what that one's body slot holds.)
    this.groundBody = this.policy.bodyOf(this.bodySlot);
    this.armedTestTicks = Math.round(deps.rules.claim.armedTestInterval * TICKS_PER_SECOND);
    if (!(this.armedTestTicks > 0) || this.armedTestTicks % CONTROL_TICKS !== 0) throw new Error(`island ${init.id}: claim.armedTestInterval is ${deps.rules.claim.armedTestInterval} s, not a whole number of control ticks`);
  }

  // ---------------------------------------------------------------------------------------- read side

  get ut(): number {
    return utOfTick(this.tick);
  }

  get members(): readonly IslandMember[] {
    // Whoever enumerates the members reads their vessels: the Armed ones are brought to the tick.
    for (const rec of this.armedTier.armed) this.fresh(rec);
    return this.recs;
  }

  get anchorId(): string | null {
    const a = this.anchor();
    return a ? a.vessel.id : null;
  }

  member(vesselId: string): IslandMember | null {
    const rec = this.rec(vesselId);
    if (rec && rec.armedAt >= 0) this.fresh(rec);
    return rec;
  }

  rec(vesselId: string): Rec | null {
    return this.byVesselId.get(vesselId) ?? null;
  }

  // ------------------------------------------------------------------------------------ the Armed tier

  /**
   * Bring an Armed member's vessel to the island's tick. An Armed member is not stepped and not placed: its
   * state at a tick is a function of the tick and what the codec writes of it. Position and velocity are
   * those of its conic at the tick; attitude, body rate, temperatures and resources stand; the age is the
   * tick's; the sun sample is that of the last tick before this one that is a whole multiple of ten sample
   * intervals, at the member's place on its conic then (the rate of every vessel that is not stepped).
   * Whoever reads the vessel asks first (`member`, `members`, `stateOf`, `encode`); the cost is here, never in a step.
   */
  fresh(rec: Rec): void {
    if (rec.stateTick === this.tick || rec.armedAt < 0) return;
    const ut = this.ut;
    const v = rec.vessel;
    this.placeCom(rec, railsStateAt(rec.orbit!, ut), ut);
    v.age = (this.tick - rec.bornTick) / TICKS_PER_SECOND;
    const every = SUN_SAMPLE_TICKS * 10;
    const sampled = Math.floor((this.tick - 1) / every) * every;
    if (sampled > rec.sunTick) {
      const at = utOfTick(sampled);
      v.sun = this.frames.sunSample(this.bodyId, v3.sub(railsStateAt(rec.orbit!, at).r, quat.rotate(v.q, v.mp.com)), at);
      this.sunToEnv(rec);
      rec.sunTick = sampled;
    }
    rec.stateTick = this.tick;
  }

  /** A member on rails that nobody attends enters the Armed tier at the island's tick. */
  private arm(rec: Rec): void {
    rec.mode = 'armed';
    rec.tier = 'armed';
    rec.previous = null;
    rec.terrainRegime = false;
    rec.thresholdWatch = false;
    rec.stateTick = this.tick;
    rec.sunTick = this.tick - 1;
    const i = this.active.indexOf(rec);
    if (i >= 0) this.active.splice(i, 1);
    this.armedTier.add(rec);
  }

  /** An Armed member leaves the tier at the island's tick: it is on rails in the Full tier, with its state at the tick. */
  wake(rec: Rec): void {
    if (rec.armedAt < 0) return;
    this.fresh(rec);
    this.armedTier.remove(rec);
    rec.mode = 'rails';
    rec.tier = 'full';
    this.activate(rec);
  }

  private activate(rec: Rec): void {
    const a = this.active;
    let i = a.length;
    while (i > 0 && byId(a[i - 1]!.vessel.id, rec.vessel.id) > 0) i--;
    a.splice(i, 0, rec);
  }

  /** The lists that follow the members' modes, made again from the members (after a decode, or an operation that set a member's mode as data). */
  relist(): void {
    this.active.length = 0;
    this.byVesselId.clear();
    this.armedTier.reset();
    for (const rec of this.recs) {
      this.byVesselId.set(rec.vessel.id, rec);
      rec.model = null;
      if (rec.mode === 'armed' && rec.orbit !== null) {
        rec.tier = 'armed';
        rec.stateTick = this.tick;
        rec.sunTick = this.tick - 1;
        this.armedTier.add(rec);
      } else {
        if (rec.mode === 'armed') rec.mode = 'integrated';
        rec.tier = 'full';
        this.active.push(rec);
      }
    }
  }

  /**
   * The radius under which a member on this conic may be in the terrain regime (rules `terrain`): the highest
   * ground plus the radar altitude of a disc request, and the request altitude too unless the conic is faster
   * over the ground than the request speed everywhere below it. Null on a body without terrain.
   */
  private terrainGate(orbit: Orbit): number | null {
    const base = this.frames.base(this.bodyId);
    if (!base.hasTerrain) return null;
    const t = this.deps.rules.terrain;
    const radius = base.info.radius;
    const low = groundGate(base, t.requestRadarAltitude);
    const shell = radius + t.requestAltitude;
    const slowest = Math.min(shell, orbit.period !== null ? orbit.conic.a * (1 + orbit.conic.e) : Infinity);
    const fast = Math.sqrt(Math.max(0, orbit.mu * (2 / slowest - orbit.alpha))) - v3.len(base.info.spin) * shell > t.requestSpeed;
    return radius + (fast ? low : Math.max(t.requestAltitude, low));
  }

  /** True when the member's conic is above the terrain gate now (inside it a member is not Armed: the terrain work of the control tick is its). */
  private aboveGate(rec: Rec): boolean {
    const gate = this.terrainGate(rec.orbit!);
    return gate === null || v3.len(railsStateAt(rec.orbit!, this.ut).r) >= gate;
  }

  /** The instant an Armed member's conic next comes down to the terrain gate; null = it does not. */
  gateCrossing(rec: Rec): number | null {
    const gate = this.terrainGate(rec.orbit!);
    if (gate === null) return null;
    if (v3.len(railsStateAt(rec.orbit!, this.ut).r) < gate) return this.ut;
    return nextRadiusCrossing(rec.orbit!, gate, -1, this.ut);
  }

  /**
   * The events of an Armed member's conic up to `utNew`. A new look at the conic (the end of a revolution or
   * of the prediction horizon, its own sphere-of-influence crossing put off) is taken in place and the member
   * stays Armed: true. The air, the ground, the terrain gate, and the island's hand-over when the member is
   * the anchor take it out of the tier: it is on rails from the island's tick and the step or the advance
   * under way handles the event as for any member on rails; false. `ahead`: only say so (a rails advance
   * looking ahead of the island).
   */
  armedEvent(rec: Rec, utNew: number, ahead: boolean): boolean {
    for (let guard = 0; guard < 64; guard++) {
      const ev = rec.railsEvent;
      const gate = rec.gateUt;
      let leaves = gate !== null && gate <= utNew && (!ev || gate <= ev.ut);
      if (!leaves) {
        if (!ev || ev.ut > utNew) break;
        if (ev.kind === 'terrain') {
          // The conic's events wait for the ground of the body: with it they are found in place, and the member stays Armed.
          if (!this.groundActive) break;
          rec.railsEvent = resolveTerrainEvent(this.frames, this.bodyId, rec.orbit!, ev, true);
          this.report.replan.push(rec.vessel.id);
          continue;
        }
        if (ev.kind === 'soiEnter' || ev.kind === 'soiExit') {
          if (rec !== this.anchor()) {
            rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
            continue;
          }
          leaves = true;
        } else if (ev.kind === 'atmosphere' || ev.kind === 'impact') leaves = true;
      }
      if (leaves) {
        if (!ahead) this.wake(rec);
        return false;
      }
      rec.railsEvent = computeRailsEvent(this.frames, this.bodyId, rec.orbit!, ev!.ut + 1e-3, true);
      if (rec.railsEvent && rec.railsEvent.ut <= ev!.ut) rec.railsEvent = null;
      this.report.replan.push(rec.vessel.id);
    }
    this.armedTier.conicChanged(rec);
    return true;
  }

  /** The armed-margin condition of two free members on their states at the island's tick. */
  nearNow(p: Rec, q: Rec): boolean {
    this.fresh(p);
    this.fresh(q);
    const claim = this.deps.rules.claim;
    const dx = q.vessel.r.x - p.vessel.r.x;
    const dy = q.vessel.r.y - p.vessel.r.y;
    const dz = q.vessel.r.z - p.vessel.r.z;
    const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const gap = range - structureOf(p.vessel).boundingRadius - structureOf(q.vessel).boundingRadius;
    let margin = claim.armedMarginBase;
    if (gap >= margin && range > 0) {
      // Closing speed along the line between the two (positive = approaching).
      const closing = -((q.vessel.v.x - p.vessel.v.x) * dx + (q.vessel.v.y - p.vessel.v.y) * dy + (q.vessel.v.z - p.vessel.v.z) * dz) / range;
      if (closing > 0) margin += claim.armedClosingTime * closing;
    }
    return gap < margin;
  }

  tierOf(vesselId: string): MemberTier | null {
    return this.rec(vesselId)?.tier ?? null;
  }

  seatOf(accountId: string): Seat | null {
    return this.seats.get(accountId) ?? null;
  }

  /** `Island.idGuard`: the solo ids the guard of `issue` named anew (not state). */
  idGuard = 0;

  /**
   * A DIVISION OF A MEMBER HAS BEEN MADE by the vessel package (a staging or a break in its step, a destroyed part, a cut,
   * an undock): ITS IDS ARE FINAL - the vessel package named every piece by its root part's origin and count
   * (src/sim/vessel/ident.ts) - AND THE ISLAND ISSUES NOTHING. WHAT IS LEFT HERE IS A GUARD THAT NEVER THROWS (contact-
   * docking-14, S8), before anything of the division is reported or held against an operation: a vessel of the division
   * (the member's own when the division derived it anew - a piece of an assembly that is one craft now - and every vessel
   * it brought into being) whose id another member, or another vessel of the division, bears, is named anew (`guardName`):
   * a vessel of one craft by its root part's count raised to the first generation nobody bears (COUNTED, `idGuard`: the
   * construction excludes it), an assembly's
   * piece `<id>~<n>` as always (an assembly id rests on a tick). A function of the island's members: every holder names
   * alike. What the division wrote of a vessel named anew is put right (the events that name it, the structural records an
   * operation is made of), and a member whose id changed is filed under the new one (`renamed`).
   */
  private issue(rec: Rec, idBefore: string, created: readonly Vessel[], events: readonly SimEvent[], records: readonly StructuralRecord[] | undefined): void {
    const v = rec.vessel;
    /** Whether another than `self` bears `id`: a member (the divided one under its old id too, but for itself), the divided member, a vessel of the division. */
    const taken = (id: string, self: Vessel): boolean => {
      if (self !== v && id === v.id) return true;
      for (const c of created) if (c !== self && c.id === id) return true;
      const m = this.byVesselId.get(id);
      return m !== undefined && !(m === rec && self === v);
    };
    const bound = this.recs.length + created.length + 2;
    if (v.id !== idBefore) {
      if (taken(v.id, v) && guardName(v, (id) => !taken(id, v), bound, false)) this.idGuard++;
      if (v.id !== idBefore) this.renamed(rec, idBefore);
    }
    let changed: Map<string, string> | null = null;
    for (const piece of created) {
      if (!taken(piece.id, piece)) continue;
      const was = piece.id;
      if (guardName(piece, (id) => !taken(id, piece), bound, true)) this.idGuard++;
      (changed ??= new Map()).set(was, piece.id);
    }
    if (changed === null) return;
    const put = (ids: string[]): void => {
      for (let k = 0; k < ids.length; k++) ids[k] = changed!.get(ids[k]!) ?? ids[k]!;
    };
    for (const e of events) if (e.type === 'decoupled' || e.type === 'fairingJettisoned' || e.type === 'undocked') put(e.newVesselIds);
    if (records) for (const r of records) put(r.newVesselIds);
  }

  /** The anchor: the lowest vessel id among the attended members, else the lowest id. */
  private anchor(): Rec | null {
    // (An attended member is never Armed.)
    for (const r of this.active) if (r.attended) return r;
    return this.recs[0] ?? null;
  }

  // ------------------------------------------------------------------------------------------ frame

  /** The reference point in BCI of the island's body at `ut` (only while there is a reference orbit). */
  private refAt(ut: number): { r: Vec3; v: Vec3 } {
    if (ut !== this.refCacheUt) {
      this.refCache = railsStateAt(this.refOrbit!, ut);
      this.refCacheUt = ut;
    }
    return this.refCache;
  }

  /** True when an island about `bodyId` integrates offsets from a reference orbit: the sphere of influence of the root star. */
  private usesReference(bodyId: string): boolean {
    return this.deps.system.rootId === bodyId && this.deps.system.starId === bodyId;
  }

  /** BCI position of a member's origin about the island's body at `ut` (its own `r` without a reference orbit: no copy, no arithmetic). */
  private posOf(rec: Rec, ut: number): Vec3 {
    if (rec.armedAt >= 0) this.fresh(rec);
    return this.reference === null ? rec.vessel.r : v3.add(this.refAt(ut).r, rec.vessel.r);
  }

  private velOf(rec: Rec, ut: number): Vec3 {
    if (rec.armedAt >= 0) this.fresh(rec);
    return this.reference === null ? rec.vessel.v : v3.add(this.refAt(ut).v, rec.vessel.v);
  }

  stateOf(vesselId: string): { r: Vec3; v: Vec3 } | null {
    const rec = this.rec(vesselId);
    return rec ? { r: this.posOf(rec, this.ut), v: this.velOf(rec, this.ut) } : null;
  }

  /** Centre-of-mass state of a member in BCI at `ut`. */
  comBci(rec: Rec, ut: number): { r: Vec3; v: Vec3 } {
    if (rec.armedAt >= 0) this.fresh(rec);
    const s = comStateOf(rec.vessel);
    if (this.reference === null) return s;
    const o = this.refAt(ut);
    return { r: v3.add(o.r, s.r), v: v3.add(o.v, s.v) };
  }

  /** Set a member's state from the BCI state of its centre of mass at `ut`. */
  private placeCom(rec: Rec, s: { r: Vec3; v: Vec3 }, ut: number): void {
    if (this.reference === null) setFromCom(rec.vessel, s.r, s.v);
    else {
      const o = this.refAt(ut);
      setFromCom(rec.vessel, v3.sub(s.r, o.r), v3.sub(s.v, o.v));
    }
  }

  /**
   * Run `fn` with the member's vessel expressed in BCI (the vessel package's read-only helpers take `r`, `v`
   * as BCI). Without a reference orbit the vessel is in BCI already and nothing is touched.
   */
  private inBci<T>(rec: Rec, ut: number, fn: () => T): T {
    if (this.reference === null) return fn();
    const v = rec.vessel;
    const o = this.refAt(ut);
    const r0 = v.r;
    const v0 = v.v;
    v.r = v3.add(o.r, r0);
    v.v = v3.add(o.v, v0);
    try {
      return fn();
    } finally {
      v.r = r0;
      v.v = v0;
    }
  }

  private envAt(rec: Rec, ut: number): IslandEnv {
    const env = this.frames.aim(rec.env, this.bodyId, this.posOf(rec, ut), ut);
    env.origin = this.reference === null ? undefined : this.refAt(ut);
    if (!env.ground) env.ground = this.memberHasGround(rec, ut);
    return env;
  }

  // ------------------------------------------------------------------------------------ the ground

  /**
   * THE GROUND OF AN AWAY BODY (invariant 12; src/core/contracts/terrain.ts: an
   * unloaded body has no heights, only bounds). A home body (`BodyEnvBase.home`) is served for the life of the
   * terrain authority and its surface always answers. Of any other body the island has the ground only while it
   * HOLDS the body under its own slot, and it holds it while a member is WITHIN REACH OF THE GROUND:
   *  - held on the body, or under the body's GROUND GATE (the top of its range + the regime's altitude + 100 m),
   *  - or on a path whose periapsis is under that gate (its conic; the osculating one while it is integrated),
   *    unless it is on its way out of an open one,
   *  - or its conic's events wait for the ground (`RailsEvent` 'terrain').
   * All of it is a function of the members' states: no height is asked to decide it. A member that is not
   * within reach is answered from the TOP of the range whatever is loaded (`IslandEnv.ground`); one that is, is
   * answered from the surface, which is there because THE ISLAND DOES NOT MOVE while a body it needs is not in
   * (`groundGate`: a step or a rails advance asked of it then does nothing and says `held`). The body is asked
   * for where the need shows (a conic made, a member added, the gate) and awaited through `terrainPending`; it
   * is let go, at a control tick, when no member is within reach of a gate one regime altitude higher (a
   * grazing orbit keeps it: its periapsis is under the gate all the way round), and when the island leaves the
   * body or ends.
   */
  private get bodySlot(): string {
    return `body:${this.id}`;
  }
  /** The body asked for under the island's slot; null = none. Not state: it follows `needsGround`. */
  private groundBody: string | null = null;
  /**
   * The members that are within reach of the ground have it: at the last look (`groundGate`) one of them was,
   * and the island's hold of its body was in. Kept between two looks, so that everything a step asks is
   * answered by the rule of its start (a hold that outlives the need, the hysteresis, answers nobody).
   */
  private groundActive = false;

  /** The altitude of the ground gate of the island's body, m above its reference radius. */
  private gateAltitude(): number {
    return groundGate(this.frames.base(this.bodyId), this.deps.rules.terrain.requestRadarAltitude);
  }

  /** The island's body is away and has ground: what the ground rule is about. */
  private awayGround(): boolean {
    return this.frames.awayGround(this.bodyId);
  }

  /** The member is within reach of the ground of the island's (away) body, under a gate `gate` metres above its reference radius. */
  private memberNeedsGround(rec: Rec, ut: number, gate: number): boolean {
    if (rec.vessel.hold !== null || (rec.railsEvent !== null && rec.railsEvent.kind === 'terrain')) return true;
    return this.frames.withinReach(this.bodyId, this.posOf(rec, ut), this.velOf(rec, ut), rec.orbit, gate);
  }

  /** The conic of an Armed member comes within reach of the ground (the tier counts them: `ArmedTier.needing`). */
  pathNeedsGround(rec: Rec): boolean {
    if (!this.awayGround()) return false;
    return (rec.railsEvent !== null && rec.railsEvent.kind === 'terrain') || this.frames.pathBelow(this.bodyId, rec.orbit!, this.gateAltitude());
  }

  /** Some member is within reach of the ground of the island's (away) body; `margin`: of a gate that much higher. */
  private needsGround(margin: number): boolean {
    if (this.armedTier.needing > 0) return true;
    const gate = this.gateAltitude() + margin;
    const ut = this.ut;
    for (const rec of this.active) if (this.memberNeedsGround(rec, ut, gate)) return true;
    return false;
  }

  /** The member has the ground of the island's body at `ut` (`IslandEnv.ground`): the body is home, or the member is within reach of it and the island has the ground for those that are. */
  private memberHasGround(rec: Rec, ut: number): boolean {
    if (!this.awayGround()) return this.frames.base(this.bodyId).home;
    return this.groundActive && this.memberNeedsGround(rec, ut, this.gateAltitude());
  }

  hasGround(vesselId: string): boolean {
    const rec = this.rec(vesselId);
    return rec !== null && this.memberHasGround(rec, this.ut);
  }

  /** Ask for the island's body under its slot (nothing when it is asked for already). */
  private askGround(): void {
    if (this.groundBody === this.bodyId) return;
    this.groundBody = this.bodyId;
    this.policy.hold(this.bodySlot, this.bodyId);
  }

  private dropGround(): void {
    this.groundActive = false;
    if (this.groundBody === null) return;
    this.groundBody = null;
    this.policy.drop(this.bodySlot);
  }

  /** The request of a slot is in; one that was refused or failed is asked again. */
  private slotIn(slot: string): boolean {
    this.policy.retry(slot);
    return this.policy.stateOf(slot) === 'in';
  }

  /**
   * The ground rule at the island's tick: what is needed is asked for, what is not is let go, and the answer is
   * whether the island MAY MOVE: false while a body it needs, or the disc under a member in the terrain regime
   * that was refused or could not be read, is not in (it is asked again here). It changes no state.
   */
  private groundGate(): boolean {
    const base = this.frames.base(this.bodyId);
    this.groundActive = false;
    if (!base.hasTerrain || base.noSurface) {
      this.dropGround();
      return true;
    }
    let free = true;
    if (base.home) {
      // A home body is there for the authority's life. An authority that serves one lazily all the same is asked
      // for it, and it is kept for as long as the island is about it.
      if (this.groundBody !== null && this.groundBody !== this.bodyId) this.dropGround();
      if (this.groundBody === this.bodyId || !this.deps.terrain.bodyLoaded(this.bodyId)) {
        this.askGround();
        free = this.slotIn(this.bodySlot);
      }
    } else if (this.recs.length > 0 && this.needsGround(0)) {
      this.askGround();
      free = this.slotIn(this.bodySlot);
      this.groundActive = free;
    } else if (this.groundBody !== null && (this.groundBody !== this.bodyId || this.recs.length === 0 || (this.tick % CONTROL_TICKS === 0 && !this.needsGround(this.deps.rules.terrain.requestRadarAltitude)))) {
      this.dropGround();
    }
    // About an away body: a member that is not in the terrain regime is looked at at every look (`regimeLook`).
    if (free && !base.home) this.regimeLook();
    // (Nothing was ever refused or failed: no slot to look at.)
    if (this.policy.refused + this.policy.failures === 0) return free;
    for (const rec of this.active) {
      const slot = `vessel:${rec.vessel.id}`;
      const state = this.policy.stateOf(slot);
      if (rec.terrainRegime && (state === 'refused' || state === 'failed') && !this.slotIn(slot)) free = false;
    }
    return free;
  }

  terrainHeld(): boolean {
    return !this.groundGate();
  }

  terrainRefusal(): TerrainRefusal | null {
    if (this.policy.refused === 0) return null;
    for (const { slot, refusal, blocking } of this.policy.refusals()) {
      if (blocking && (slot === this.bodySlot || (slot.startsWith('vessel:') && this.byVesselId.has(slot.slice(7))))) return refusal;
    }
    return null;
  }

  dispose(): void {
    for (const rec of this.recs) {
      this.policy.drop(`vessel:${rec.vessel.id}`);
      this.policy.drop(`impact:${rec.vessel.id}`);
    }
    this.impactHints.clear();
    this.dropGround();
  }

  /**
   * The event of a member's conic that was just made (`crossing`: by entering the body's sphere at `t`): where
   * its search asks heights of an away body it is the 'terrain' event, and the body is asked for.
   */
  private conicEvent(orbit: Orbit, t: number, crossing: boolean): RailsEvent | null {
    const ev = railsEventOf(this.frames, this.bodyId, orbit, t, crossing, true);
    if (ev !== null && ev.kind === 'terrain') this.askGround();
    return ev;
  }

  /**
   * A member that left its conic for the ground ahead is climbing again without having come near the ground. On
   * an away body the ground ahead of a conic is looked for on the stable surface RAISED by what the real ground
   * can stand above it (`BodyFrames.memberSurface`), so that no real ground is passed on a conic: a pass that
   * clears the real ground is taken off its conic all the same. It is released here, at its climb (while it is
   * stepped, the proximity rule of the vessel sees the ground as it is); its next conic is searched again.
   */
  private climbingAway(rec: Rec, ut: number): boolean {
    return this.frames.awayGround(this.bodyId) && v3.dot(this.posOf(rec, ut), this.velOf(rec, ut)) > 0;
  }

  /** The events of the members on rails that waited for the ground of the body are found (the island has it: the gate was passed). True when any was. */
  private resolveWaiting(): boolean {
    if (!this.groundActive) return false;
    let any = false;
    for (const rec of this.active) {
      const ev = rec.railsEvent;
      if (ev === null || ev.kind !== 'terrain' || rec.orbit === null) continue;
      rec.railsEvent = resolveTerrainEvent(this.frames, this.bodyId, rec.orbit, ev, true);
      this.report.replan.push(rec.vessel.id);
      any = true;
    }
    return any;
  }

  environmentOf(vesselId: string): VesselEnvironment | null {
    const rec = this.rec(vesselId);
    if (!rec) return null;
    // A read-out's environment: an object of its own (the step's is aimed again by every step), under the same rule
    // of the surface as the step's (`IslandEnv.handOver`).
    const env = (rec.viewEnv ??= new IslandEnv(this.deps.terrain, this.deps.rules.terrain.requestRadarAltitude));
    const ut = this.ut;
    this.frames.aim(env, this.bodyId, this.posOf(rec, ut), ut);
    env.origin = this.reference === null ? undefined : this.refAt(ut);
    if (!env.ground) env.ground = this.memberHasGround(rec, ut);
    env.sunDir = rec.vessel.sun.dir;
    env.sunVisibility = rec.vessel.sun.visibility;
    return env;
  }

  private refreshSun(rec: Rec, ut: number): void {
    rec.vessel.sun = this.frames.sunSample(this.bodyId, this.posOf(rec, ut), ut);
    this.sunToEnv(rec);
  }

  private sunToEnv(rec: Rec): void {
    rec.env.sunDir = rec.vessel.sun.dir;
    rec.env.sunVisibility = rec.vessel.sun.visibility;
  }

  /**
   * Start a reference orbit at the anchor's centre of mass, or move the one there is. Its epoch is the island's
   * tick, and every state of the island is a state of that tick when it is made. It is reported as a `rebase`
   * operation stamped with that tick, but for the FIRST frame of a member set ('first': `frameUp`), which every
   * holder of the island's bytes makes by itself, from the same states, at its first advance.
   */
  private rebase(ut: number, why: 'first' | 'frame' | 'offset' | 'burn' | 'anchor'): void {
    const a = this.anchor();
    if (!a) return;
    this.anchorLeft = false;
    this.fresh(a);
    const com = comStateOf(a.vessel);
    let state: { r: Vec3; v: Vec3 };
    let delta: { r: Vec3; v: Vec3 };
    if (this.reference === null) {
      // From BCI: the new origin is the anchor's centre of mass; every member's offset is its BCI state less that.
      state = { r: v3.clone(com.r), v: v3.clone(com.v) };
      delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
    } else {
      // From one reference to the next: the anchor's own offset is the shift, exactly (no state about the body is subtracted).
      const o = this.refAt(ut);
      state = { r: v3.add(o.r, com.r), v: v3.add(o.v, com.v) };
      delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
    }
    for (const rec of this.active) {
      const v = rec.vessel;
      v.r = v3.add(v.r, delta.r);
      v.v = v3.add(v.v, delta.v);
      rec.previous = null;
    }
    // (An Armed member's own state is evaluated from its conic in the new frame when it is read.)
    this.armedTier.staleStates();
    this.reference = { r0: state.r, v0: state.v, tick: this.tick };
    this.refOrbit = orbitOf(this.frames, this.bodyId, state, utOfTick(this.tick));
    this.refCacheUt = NaN;
    if (why === 'first') return;
    if (why !== 'frame') this.report.frameChange = { fromBodyId: this.bodyId, toBodyId: this.bodyId, ut };
    this.pushOp({ tick: this.tick, vesselId: a.vessel.id, body: { op: 'rebase', anchor: a.slot, bodyId: this.bodyId, r: v3.clone(state.r), v: v3.clone(state.v), tick: this.tick }, checksum: checksumOfVessel(a.vessel) });
  }
  /** The anchor left the island inside the step under way: the reference orbit is moved to the new anchor when the step is over, on the states of its end. */
  private anchorLeft = false;
  /** The members are being stepped: their states are of two ticks. */
  private midStep = false;

  /**
   * The reference orbit follows the anchor, looked at on the control-tick cadence: it is
   * replaced when the anchor's centre of mass has moved `claim.referenceOffsetMax` from the reference point (a
   * long burn), and when the anchor has finished a burn. "Finished" is read off the state, not off a
   * history: the anchor coasts (on its conic, or integrated with no thrust and no thruster force) and is off
   * the reference orbit by more than the settle limits. A replay and a replica therefore rebase at the same
   * ticks, and an island restored from its codec does too.
   */
  private checkReference(): void {
    if (this.reference === null) return;
    const a = this.anchor();
    if (!a || a.vessel.hold !== null) return;
    this.fresh(a);
    const com = comStateOf(a.vessel);
    const offset = v3.len(com.r);
    if (offset > this.deps.rules.claim.referenceOffsetMax) {
      this.rebase(this.ut, 'offset');
      return;
    }
    const coasting = a.mode !== 'integrated' || v3.len(a.vessel.properAccel) === 0;
    if (coasting && (offset > REFERENCE_SETTLE_DISTANCE || v3.len(com.v) > REFERENCE_SETTLE_SPEED)) this.rebase(this.ut, 'burn');
  }

  /**
   * In the sphere of influence of the root star the island integrates offsets from a reference orbit. It is
   * made here, at the first step or rails advance after the island has its members: at the ANCHOR's centre
   * of mass, in slot order, whichever member was added first. The reference orbit and every offset are
   * therefore a function of the member set (a merge is independent of arrival order). Until then the members'
   * states are body-centred and the island has no reference: that IS its state, and what `encode` writes (a
   * read never makes the frame: an island restored from those bytes makes it at its own first advance, from
   * the same states, to the same bits). It is no operation: nobody is told.
   */
  private frameUp(): void {
    if (this.reference !== null || this.recs.length === 0 || !this.usesReference(this.bodyId)) return;
    for (const rec of this.recs) if (rec.vessel.hold !== null) return;
    this.rebase(this.ut, 'first');
  }

  /** Give the reference orbit up: every member's state becomes its BCI state. */
  private dropReference(ut: number): void {
    if (this.reference === null) return;
    const o = this.refAt(ut);
    for (const rec of this.active) {
      rec.vessel.r = v3.add(o.r, rec.vessel.r);
      rec.vessel.v = v3.add(o.v, rec.vessel.v);
      rec.previous = null;
    }
    this.armedTier.staleStates();
    this.reference = null;
    this.refOrbit = null;
    this.refCacheUt = NaN;
  }

  /** Install a reference orbit as data (a replica's `rebase` operation, the decoder). */
  setReference(ref: ReferenceOrbit | null): void {
    this.armedTier.staleStates();
    this.reference = ref;
    this.refOrbit = ref ? orbitOf(this.frames, this.bodyId, { r: ref.r0, v: ref.v0 }, utOfTick(ref.tick)) : null;
    this.refCacheUt = NaN;
  }

  // ------------------------------------------------------------------------------------- membership

  private newRec(vessel: Vessel, o: AddOptions): Rec {
    if (!(vessel.mp.mass > 0)) structureOf(vessel);
    return {
      vessel,
      slot: 0,
      mode: vessel.hold !== null ? 'landed' : 'integrated',
      tier: 'full',
      orbit: null,
      railsEvent: null,
      pilot: o.pilot ?? null,
      attended: o.attended ?? false,
      bornTick: o.bornTick ?? this.tick,
      revision: o.revision ?? 0,
      controllable: isControllable(vessel),
      thresholdWatch: false,
      terrainRegime: false,
      previous: null,
      trackHold: false,
      coastTime: 0,
      forceIntegrate: false,
      nearOther: false,
      env: new IslandEnv(this.deps.terrain, this.deps.rules.terrain.requestRadarAltitude),
      viewEnv: null,
      prevR: v3.clone(vessel.r),
      prevV: v3.clone(vessel.v),
      prevQ: quat.clone(vessel.q),
      prevW: v3.clone(vessel.w),
      admittedFromHead: o.admittedFromHead ?? null,
      reservation: 'none',
      protected: false,
      removed: false,
      stateTick: -1,
      sunTick: -1,
      armedAt: -1,
      gateUt: null,
      groundPath: false,
      model: null,
      serial: 0,
      evSerial: 0,
    };
  }

  private insert(rec: Rec): void {
    let i = 0;
    let end = this.recs.length;
    while (i < end) {
      const mid = (i + end) >> 1;
      if (byId(this.recs[mid]!.vessel.id, rec.vessel.id) < 0) i = mid + 1;
      else end = mid;
    }
    if (i < this.recs.length && this.recs[i]!.vessel.id === rec.vessel.id) throw new Error(`island ${this.id}: vessel "${rec.vessel.id}" is already a member`);
    this.recs.splice(i, 0, rec);
    for (let k = i; k < this.recs.length; k++) this.recs[k]!.slot = k;
    this.byVesselId.set(rec.vessel.id, rec);
    this.activate(rec);
  }

  add(vessel: Vessel, options: AddOptions = {}): IslandMember {
    const rec = this.newRec(vessel, options);
    this.insert(rec);
    this.sunToEnv(rec);
    // The age of a member is the island's time since it came into being (the vessel package only counts the steps it is given).
    vessel.age = (this.tick - rec.bornTick) / TICKS_PER_SECOND;
    if (this.reference !== null) {
      // The vessel is given in BCI: its state becomes the offset from the reference point.
      const o = this.refAt(this.ut);
      vessel.r = v3.sub(vessel.r, o.r);
      vessel.v = v3.sub(vessel.v, o.v);
    }
    // (Without a reference orbit yet the state stays BCI: `frameUp` makes the orbit for the whole member set.)
    if (options.conic && vessel.hold === null) {
      rec.orbit = options.conic.orbit;
      rec.railsEvent = options.conic.event;
      rec.mode = 'rails';
      // About an away body the ground ahead of a MEMBER's conic is looked for higher than the event it comes with was
      // (`BodyFrames.memberSurface`; outside an island a piece meets the stable surface itself): its event is found again.
      if (this.awayGround()) rec.railsEvent = this.conicEvent(rec.orbit, this.ut, false);
    } else if (options.entering && vessel.hold === null) rec.forceIntegrate = true;
    if (rec.pilot !== null && !this.seats.has(rec.pilot)) this.seats.set(rec.pilot, this.newSeat(rec.pilot, rec));
    return rec;
  }

  /** A thin sender of the `settle` input (`Island.settle`): applied at once where the island stands, as the call was. */
  settle(vesselId: string): void {
    this.applyNow({ kind: 'settle', vesselId, tick: this.tick, accountId: ISLAND_CALL_ACCOUNT, seq: 0 });
  }

  /** The `settle` input applied (`applyNow`): the member's mode decided now. */
  private settleMember(rec: Rec): void {
    this.wake(rec);
    if (rec.vessel.hold !== null) {
      rec.mode = 'landed';
      return;
    }
    rec.mode = 'integrated';
    rec.orbit = null;
    rec.railsEvent = null;
    if (!this.memberMustIntegrate(rec, this.envAt(rec, this.ut), this.ut)) this.toRails(rec, this.ut);
  }

  /** Put a decoded member back exactly as it was encoded: its state is already in the island's frame, and nothing is derived. */
  restoreMember(vessel: Vessel, o: AddOptions): Rec {
    const rec = this.newRec(vessel, o);
    this.insert(rec);
    this.sunToEnv(rec);
    return rec;
  }

  /** A new seat in a member's vessel: in the craft named, else in the craft the vessel's helm is of. */
  private newSeat(accountId: string, rec: Rec, craftId: string | null = null): Seat {
    return { accountId, vesselId: rec.vessel.id, craftId: craftId ?? this.helmCraftId(rec), controlPart: null, controls: cloneControls(NEUTRAL_CONTROLS), sasHold: null, reference: 'surface' };
  }

  /** The id of the craft a member's helm is of; null for a vessel without one. */
  helmCraftId(rec: Rec): string | null {
    return rec.vessel.crafts[rec.vessel.helm.craft]?.craftId ?? null;
  }

  /** The part a seat's control point names in a member's vessel, a part of her craft (`craft`, its index); her craft's command part when she states none or it is not of her craft there. */
  private controlIndex(rec: Rec, seat: Seat, craft: number): number {
    const v = rec.vessel;
    if (seat.controlPart !== null) {
      const i = findPartByKey(v, seat.controlPart);
      if (i >= 0 && v.parts[i]!.craft === craft) return i;
    }
    return defaultControlPart(v, craft);
  }

  /** A seat's control point named again in the member she is in after a division: the part of her craft's lineage with its instance id, if it is of the craft she sits in now; else null (her command part). */
  private controlPointIn(rec: Rec, seat: Seat): string | null {
    const key = seat.controlPart!;
    const slash = key.indexOf('/');
    const v = rec.vessel;
    const i = findPartOfLineage(v, key.slice(0, slash), key.slice(slash + 1));
    if (i < 0 || v.crafts[v.parts[i]!.craft]!.craftId !== seat.craftId) return null;
    return partKeyOf(v, i);
  }

  remove(vesselId: string, _reason: 'left' | 'removed' = 'left'): Vessel | null {
    const rec = this.rec(vesselId);
    if (!rec) return null;
    this.fresh(rec);
    const wasAnchor = this.reference !== null && this.anchor() === rec;
    this.detach(rec);
    if (this.reference !== null) {
      const o = this.refAt(this.ut);
      rec.vessel.r = v3.add(o.r, rec.vessel.r);
      rec.vessel.v = v3.add(o.v, rec.vessel.v);
      if (this.recs.length === 0) this.setReference(null);
      else if (wasAnchor) this.rebase(this.ut, 'anchor');
    }
    return rec.vessel;
  }

  /** Take a record out of the lists (the vessel object and its state are left as they are). */
  private detach(rec: Rec): void {
    const i = this.recs.indexOf(rec);
    if (i < 0) return;
    if (rec.vessel.hold !== null) {
      this.supportGone(rec);
      if (!this.midStep) this.wakeLeaning();
    }
    rec.removed = true;
    this.recs.splice(i, 1);
    for (let k = i; k < this.recs.length; k++) this.recs[k]!.slot = k;
    const id = rec.vessel.id;
    this.byVesselId.delete(id);
    if (rec.armedAt >= 0) this.armedTier.remove(rec);
    else {
      const k = this.active.indexOf(rec);
      if (k >= 0) this.active.splice(k, 1);
    }
    rec.model = null;
    rec.serial++;
    // What the member's slots held is given back to the terrain authority (`TerrainPolicy.drop`), and the body with the last member.
    this.policy.drop(`vessel:${id}`);
    this.policy.drop(`impact:${id}`);
    this.impactHints.delete(id);
    if (this.recs.length === 0) this.dropGround();
    for (const [account, seat] of this.seats) if (seat.vesselId === id) this.seats.delete(account);
    this.nascentPairs = this.nascentPairs.filter((p) => p.a !== id && p.b !== id);
    this.clearingPairs = this.clearingPairs.filter((p) => p.a !== id && p.b !== id);
    if (this.captures.length > 0) dockingMemberGone(this, id);
    // (A member that leaves inside a step is followed to the step's end where the island follows the break-ups: a
    // replica stepped its copy to the new tick and destroyed it there, and that copy's blast pushed the others: `followOps`.)
    if (!(this.midStep && this.following())) this.shadows.delete(rec);
  }

  // -------------------------------------------------------------------------------- rails machinery

  private toRails(rec: Rec, ut: number): void {
    rec.orbit = orbitOf(this.frames, this.bodyId, this.comBci(rec, ut), ut);
    rec.mode = 'rails';
    rec.coastTime = 0;
    rec.forceIntegrate = false;
    rec.railsEvent = this.conicEvent(rec.orbit, ut, false);
    rec.revision++;
    this.report.replan.push(rec.vessel.id);
  }

  private leaveRails(rec: Rec): void {
    rec.mode = 'integrated';
    rec.orbit = null;
    rec.railsEvent = null;
    rec.coastTime = 0;
  }

  private anyIntegrated(): boolean {
    for (const r of this.active) if (r.mode === 'integrated') return true;
    return false;
  }

  /**
   * The sphere-of-influence hand-over of the whole island at one instant with one body state:
   * the anchor's event instant `ev.ut`. Members on a conic are propagated to that instant, shifted and
   * given their orbit about the new body from there; a member that is integrated or held is at the tick
   * `tickUt` and is shifted with the same body state.
   */
  private handOver(ev: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null }, tickUt: number): void {
    const from = this.bodyId;
    const x = crossSoi(this.frames, from, ev);
    const hadReference = this.reference !== null;
    // The Armed members are read once more about the body they leave (their sun samples are of it), and every bound of the schedule is void.
    for (const rec of this.armedTier.armed) this.fresh(rec);
    this.armedTier.stale();
    if (hadReference) this.dropReference(tickUt);
    // The island leaves the body: what it held of it is let go (the new body is asked for where a member's conic shows the need, and at the gate).
    this.dropGround();
    this.bodyId = x.to;
    for (const rec of this.recs) {
      if (rec.orbit !== null) {
        const t = shifted(propagate(rec.orbit, ev.ut), x);
        rec.orbit = orbitOf(this.frames, x.to, t, ev.ut);
      } else {
        const t = shifted({ r: rec.vessel.r, v: rec.vessel.v }, x);
        rec.vessel.r = t.r;
        rec.vessel.v = t.v;
        if (rec.vessel.hold !== null) rec.vessel.anchor = null;
      }
      rec.previous = null;
      this.report.events.push({ type: 'soiChange', ut: ev.ut, vesselId: rec.vessel.id, fromBodyId: from, toBodyId: x.to });
      rec.revision++;
      if (rec.orbit !== null) {
        rec.railsEvent = this.conicEvent(rec.orbit, ev.ut, true);
        if (this.awayGround() && this.frames.pathBelow(x.to, rec.orbit, this.gateAltitude())) this.askGround();
      }
      if (rec.armedAt >= 0) {
        rec.stateTick = -1;
        rec.model!.orbit = rec.orbit!;
        this.armedTier.conicChanged(rec);
      }
    }
    this.report.frameChange = { fromBodyId: from, toBodyId: x.to, ut: ev.ut };
    if (this.usesReference(x.to) && this.recs.every((r) => r.vessel.hold === null)) {
      // Into the star's sphere of influence: members on a conic are placed at the tick first (BCI), then every state becomes an offset.
      for (const rec of this.active) if (rec.orbit !== null) setFromCom(rec.vessel, railsStateAt(rec.orbit, tickUt).r, railsStateAt(rec.orbit, tickUt).v);
      const saved = this.tick;
      this.tick = Math.round(tickUt * TICKS_PER_SECOND);
      this.rebase(tickUt, 'frame');
      this.tick = saved;
    }
  }

  /**
   * Move a member on its conic to `utNew`, processing its events in (now, utNew] exactly at their times.
   * A sphere-of-influence change is the island's when the member is its anchor, and nobody else's. An
   * atmosphere entry or the ground ahead takes the member off rails at the grid tick `utNew`, by an exact
   * Kepler evaluation there (the caller clamps a rails advance to the tick the event lies in).
   */
  private advanceOnRails(rec: Rec, utNew: number): void {
    for (let guard = 0; guard < 64; guard++) {
      const ev = rec.railsEvent;
      if (!ev || ev.ut > utNew || rec.orbit === null) break;
      if (ev.kind === 'terrain') {
        // The events of the conic wait for the ground of the body. With it (the island does not move without a body it
        // needs: only the advance that made the conic comes by here before) they are found now, from the instant they wait at.
        if (!this.groundActive) break;
        rec.railsEvent = resolveTerrainEvent(this.frames, this.bodyId, rec.orbit, ev, true);
        this.report.replan.push(rec.vessel.id);
        continue;
      }
      if (ev.kind === 'soiEnter' || ev.kind === 'soiExit') {
        if (rec !== this.anchor()) {
          // The island crosses as a unit at its anchor's instant: until then the member stays on its conic. Its
          // conic is looked at again a little later (the hand-over gives it a new one before that, when there is
          // one): what comes after the crossing on it, the air or the ground, is not lost.
          rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
          continue;
        }
        if (this.anyIntegrated()) {
          // A companion is being integrated: the island hands over at the tick, when every state is one instant's.
          this.pendingHandOver = { ut: ev.ut, kind: ev.kind, nextBodyId: ev.nextBodyId };
          rec.railsEvent = { ut: Math.max(ev.ut, utNew) + SOI_RECHECK_TIME, kind: 'recheck', nextBodyId: null };
          continue;
        }
        this.handOver({ ut: ev.ut, kind: ev.kind, nextBodyId: ev.nextBodyId }, utNew);
        // The members that were already placed at the new instant on their old conics are placed again on the new ones.
        for (const other of this.active) if (other !== rec && other.orbit !== null) this.placeCom(other, railsStateAt(other.orbit, utNew), utNew);
        continue;
      }
      if (ev.kind === 'atmosphere' || ev.kind === 'impact') {
        const at = railsStateAt(rec.orbit, utNew);
        this.placeCom(rec, at, utNew);
        rec.mode = 'integrated';
        rec.orbit = null;
        rec.railsEvent = null;
        if (ev.kind === 'atmosphere') rec.coastTime = 0;
        rec.forceIntegrate = true;
        return;
      }
      // 'recheck': end of a closed revolution or of the prediction horizon.
      rec.railsEvent = computeRailsEvent(this.frames, this.bodyId, rec.orbit, ev.ut + 1e-3, true);
      if (rec.railsEvent && rec.railsEvent.ut <= ev.ut) rec.railsEvent = null;
      this.report.replan.push(rec.vessel.id);
    }
    if (rec.orbit !== null) this.placeCom(rec, railsStateAt(rec.orbit, utNew), utNew);
  }
  private pendingHandOver: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null } | null = null;

  /** The hand-over of an island whose anchor is integrated: looked for at control ticks, at the tick's instant (v1's rule for an integrated vessel). */
  private checkSoiIntegrated(): void {
    const a = this.anchor();
    if (!a || a.mode !== 'integrated') return;
    const ut = this.ut;
    const body = this.frames.info(this.bodyId);
    const r = this.posOf(a, ut);
    const vel = this.velOf(a, ut);
    if (body.soiRadius !== null && body.parentId !== null && v3.len(r) > body.soiRadius && v3.dot(r, vel) > 0) {
      this.handOverAtTick({ ut, kind: 'soiExit', nextBodyId: body.parentId });
      return;
    }
    for (const cid of body.childIds) {
      const child = this.frames.info(cid);
      if (child.soiRadius === null) continue;
      const cs = this.deps.system.stateRelParent(cid, ut);
      const d = v3.sub(r, cs.r);
      if (v3.len(d) < child.soiRadius && v3.dot(d, v3.sub(vel, cs.v)) < 0) {
        this.handOverAtTick({ ut, kind: 'soiEnter', nextBodyId: cid });
        return;
      }
    }
  }

  /** A hand-over at the island's tick: members on a conic are first placed there, so that every state is the tick's. */
  private handOverAtTick(ev: { ut: number; kind: 'soiEnter' | 'soiExit'; nextBodyId: string | null }): void {
    this.handOver(ev, ev.ut);
    for (const rec of this.active) if (rec.orbit !== null) this.placeCom(rec, railsStateAt(rec.orbit, ev.ut), ev.ut);
  }

  // ------------------------------------------------------------------------------- integration rule

  private controlsOf(rec: Rec): ControlInputs {
    const seat = rec.pilot !== null ? this.seats.get(rec.pilot) : undefined;
    return seat && seat.vesselId === rec.vessel.id ? seat.controls : NEUTRAL_CONTROLS;
  }

  /** Some account has a seat in the member's vessel. */
  private seated(rec: Rec): boolean {
    for (const seat of this.seats.values()) if (seat.vesselId === rec.vessel.id) return true;
    return false;
  }

  private seatFor(rec: Rec): Seat | null {
    const seat = rec.pilot !== null ? this.seats.get(rec.pilot) : undefined;
    return seat && seat.vesselId === rec.vessel.id ? seat : null;
  }

  private memberMustIntegrate(rec: Rec, env: IslandEnv, ut: number): boolean {
    const v = rec.vessel;
    if (rec.forceIntegrate || rec.nearOther) return true;
    if (this.inBci(rec, ut, () => vesselNeedsIntegration(v, env))) return true;
    const seat = this.seatFor(rec);
    if (seat && v.hold !== 'clamps' && v.hold !== 'ground') {
      const c = seat.controls;
      if (c.throttle > 0 && hasArmedEngine(v)) return true;
      if (rcsTranslationActive(v, c.translate)) return true;
    }
    return false;
  }

  integrationCause(vesselId: string): IntegrationCause | null {
    const rec = this.rec(vesselId);
    // (An Armed member is on its conic. The rules are those of `memberMustIntegrate`, each with its name.)
    if (!rec || rec.armedAt >= 0) return null;
    const v = rec.vessel;
    const ut = this.ut;
    const env = this.envAt(rec, ut);
    const own = this.inBci(rec, ut, () => vesselIntegrationCause(v, env));
    if (own !== null) return own;
    if (rec.nearOther) return 'margin';
    if (rec.forceIntegrate) return 'entry';
    const seat = this.seatFor(rec);
    if (seat && v.hold !== 'clamps' && v.hold !== 'ground') {
      if (seat.controls.throttle > 0 && hasArmedEngine(v)) return 'engine';
      if (rcsTranslationActive(v, seat.controls.translate)) return 'thrusters';
    }
    return null;
  }

  mustIntegrate(): boolean {
    // An input that is due and not applied yet may start a burn: the next step applies it and then knows. ONE THAT WILL
    // BE REFUSED FORCES NO STEP: a rails advance applies it (refuses it, told as ever).
    if (this.dueInputMayStep()) return true;
    for (const rec of this.active) if (this.memberMustIntegrate(rec, this.envAt(rec, this.ut), this.ut) || this.turning(rec)) return true;
    return false;
  }

  /**
   * The pilot or the SAS is turning a coasting member. A rails advance freezes the attitude, so in real time such a
   * member is stepped; it stays on its conic meanwhile and nothing of its orbit is integrated (`stepMember`), which is
   * why `integrationCause` names none. Only an island that is told its clock's rate can tell real time from a warp
   * (`canonicalCut`); a session that steps every tick of real time anyway does not need the rule.
   */
  private turning(rec: Rec): boolean {
    if (!this.canonicalCut || this.rate > this.deps.rules.time.physicsWarpMax) return false;
    const seat = this.seatFor(rec);
    const v = rec.vessel;
    if (!seat || v.hold !== null || !v.crewAlive || !canTurnCoasting(v)) return false;
    const c = seat.controls;
    if (c.pitch !== 0 || c.yaw !== 0 || c.roll !== 0) return true;
    if (!v.sas.enabled) return false;
    const rate = v3.len(v.w);
    const dir = this.sasHoldDirection(rec, seat, this.ut);
    if (dir === null) return rate > SETTLED_RATE;
    const error = v3.angle(quat.rotate(v.q, { x: 0, y: 1, z: 0 }), dir);
    // (Once the coast has frozen the attitude to the direction it follows it by itself.)
    return this.railsWarp && rec.trackHold ? error > SAS_TRACK_ERROR : error > SETTLED_ERROR || rate > SETTLED_DIRECTION_RATE;
  }

  nextEvent(): IslandEvent | null {
    let best: IslandEvent | null = null;
    // A queued input is applied at its tick: the island cannot coast past it.
    const q = this.nextInputTick();
    if (q !== null) best = { ut: utOfTick(q), tick: q, kind: 'input', vesselId: '' };
    for (const rec of this.active) {
      const ev = rec.railsEvent;
      if (!ev) continue;
      if (ev.kind === 'terrain') {
        // Its events are not known yet (they wait for the ground of the body): the island cannot coast past the next tick without looking.
        const tick = this.tick + 1;
        if (!best || tick < best.tick) best = { ut: utOfTick(tick), tick, kind: 'wake', vesselId: rec.vessel.id };
        continue;
      }
      if (ev.kind !== 'atmosphere' && ev.kind !== 'impact') continue;
      if (!best || ev.ut < best.ut) best = { ut: ev.ut, tick: ceilTick(ev.ut), kind: ev.kind, vesselId: rec.vessel.id };
    }
    // An Armed member that leaves the tier for the air, the ground or the terrain gate.
    const armed = this.armedTier.nextHard();
    if (armed && (!best || armed.tick < best.tick)) best = armed;
    return best;
  }

  // ------------------------------------------------------------------------------------------- SAS

  /** Unit direction (island axes) that the member's SAS mode holds, or null for stability / nothing to hold. */
  private sasHoldDirection(rec: Rec, seat: Seat, ut: number): Vec3 | null {
    const v = rec.vessel;
    const mode = v.sas.mode;
    if (mode === 'stability') return null;
    if (mode === 'maneuver' || mode === 'target' || mode === 'antiTarget' || mode === 'portAlign') return seat.sasHold;
    // (Along and against the drift to a target: only the pilot's view knows which, and sends the direction.)
    if ((mode === 'prograde' || mode === 'retrograde') && seat.sasHold !== null) return seat.sasHold;
    const base = this.frames.base(this.bodyId);
    const qf = this.frames.orientAt(this.bodyId, ut);
    const r = this.posOf(rec, ut);
    const vel0 = this.velOf(rec, ut);
    const enu = enuBasis(qf, r);
    const vel = seat.reference === 'surface' ? v3.sub(vel0, v3.cross(base.info.spin, r)) : vel0;
    const d = flightDirections(r, vel, enu);
    switch (mode) {
      case 'prograde':
        return d.prograde;
      case 'retrograde':
        return v3.neg(d.prograde);
      case 'normal':
        return d.normal;
      case 'antinormal':
        return v3.neg(d.normal);
      case 'radialOut':
        return d.radialOut;
      case 'radialIn':
        return v3.neg(d.radialOut);
      default:
        return null;
    }
  }

  private updateSasHold(rec: Rec, seat: Seat): void {
    const v = rec.vessel;
    if (!v.sas.enabled || v.sas.mode === 'stability') {
      if (v.sas.holdDir !== null) setSasHoldDirection(v, null);
      return;
    }
    setSasHoldDirection(v, this.sasHoldDirection(rec, seat, this.ut));
  }

  // ------------------------------------------------------------------------------------------ steps

  step(): AdvanceReport {
    const merge = this.mergeBound();
    if (merge !== null && this.tick >= merge) throw new Error(`island ${this.id}: step past the pending merge tick ${merge}`);
    this.policy.throwIfBroken();
    const report = this.begin();
    this.frameUp();
    this.applyQueued();
    // The island does not move without the ground it needs (`groundGate`): the step is not made, and says so.
    if (!this.groundGate()) {
      report.held = true;
      return this.end();
    }
    // (The pair work of the step is counted from here to its end: `PairWorkCounters`.)
    this.markWork();
    const ut0 = this.ut;
    const dt = PHYSICS_DT;
    const utNew = utOfTick(this.tick + 1);
    // Docking, on the states of this tick: cooldowns that are over, ports that have come to each other's faces (./docking.ts).
    // The server's alone: a replica is sent the capture, the miss and the release as operations stamped with this tick.
    if (this.mode === 'authoritative' && this.hook === this.pass) dockingHead(this);
    // An Armed member whose conic has an event in this step is on rails from here, and is stepped as such.
    if (this.armedTier.count > 0) this.armedTier.wakeDue(this.tick, utNew);
    if (this.tick % CONTROL_TICKS === 0) this.terrainWork();
    // The hold direction is the helm's: the seat of the member's pilot, members in slot order (never the order seats were made in).
    for (const rec of this.active) {
      const seat = this.seatFor(rec);
      if (seat) this.updateSasHold(rec, seat);
    }
    // What a replica steps each followed member under, as this step begins (`followOps`), and where the step's operations begin.
    const follow = this.following();
    const opMark = this.report.ops.length;
    if (follow) {
      for (const [rec, s] of this.shadows) {
        s.controls = this.controlsOf(rec);
        s.seat = this.seatFor(rec);
      }
    }
    const groups = this.pairGroups();
    if (groups !== null) this.counters.contactPairs += groups.pairs.length;
    // Members in id order; vessels a step brings into being are stepped once in the same tick, after them.
    const turn = this.active.slice();
    const born: Rec[] = [];
    let incomplete = false;
    this.midStep = true;
    for (const rec of turn) {
      if (rec.removed) continue;
      const group = groups?.get(rec);
      if (group) {
        if (group[0] === rec && this.stepGroup(group, groups!.pairs, ut0, utNew, dt, born)) incomplete = true;
      } else if (this.stepMember(rec, ut0, utNew, dt, born)) incomplete = true;
    }
    for (let k = 0; k < born.length; k++) {
      const rec = born[k]!;
      if (!rec.removed && this.stepMember(rec, ut0, utNew, dt, born)) incomplete = true;
    }
    // The explosions of the step reach the other members now that each of them is at the new tick.
    for (let k = 0; k < this.blasts.length; k++) this.blast(this.blasts[k]!.source, this.blasts[k]!.events, this.blasts[k]!.pieces, true);
    this.blasts.length = 0;
    this.late.clear();
    if (this.shadows.size > 0) this.stepShadows(ut0, dt);
    this.midStep = false;
    this.wakeLeaning();
    this.pass.settle(this.tick);
    if (this.pendingHandOver) {
      const ev = this.pendingHandOver;
      this.pendingHandOver = null;
      // Every state is at the new tick now; members on a conic are evaluated there by the hand-over itself.
      const saved = this.tick;
      this.tick = saved + 1;
      this.handOverAtTick({ ut: utNew, kind: ev.kind, nextBodyId: ev.nextBodyId });
      this.tick = saved;
    }
    report.incompleteTerrain = incomplete;
    this.tick += 1;
    this.passedJump();
    // THE SCHEDULE'S RECORD (`AdvanceReport.stepped`): this tick was integrated.
    if (this.recordOps) report.stepped = { first: this.tick - 1, count: 1 };
    this.stampAges();
    this.counters.steps++;
    this.railsWarp = false;
    // The anchor left inside the step: the reference orbit goes to the new anchor now, when every state is this tick's.
    if (this.anchorLeft && this.reference !== null && this.recs.length > 0) this.rebase(this.ut, 'anchor');
    this.anchorLeft = false;
    // Docking, on the states of the new tick: the items' timers, the hard dock, the strength of docked links (./docking.ts).
    if (this.captures.length > 0) dockingTail(this, (a, b) => this.hook === this.pass && this.pass.softClamped(a, b));
    for (const rec of this.active.slice()) if (!rec.removed && rec.vessel.links.length > 0) strainOf(this, rec);
    if (this.tick % CONTROL_TICKS === 0) this.upkeep();
    // The twins take the step's operations as a replica takes them at this tick: after its own step, in the report's order.
    if (follow) this.followOps(opMark);
    let touched: Set<Rec> | null = null;
    if (this.contactGroups.length > 0 || this.shadows.size > 0) {
      // CONTACT IS THE AUTHORITATIVE ISLAND'S ALONE (`pairGroups`): a replica steps every member as if no other were
      // there. THE LAW OF WHAT IT IS TOLD (`contactOutcomes`): a member that took the sub-stepped path with another
      // is sent whole when its state differs, beyond the reconciliation tolerances, from what a replica that has
      // stepped it alone since its last outcome holds. Judged at EVERY tick (an outcome is due from the tick the
      // contact changed the member's state: `outcomePending`), written at the control tick.
      touched = new Set<Rec>();
      for (const g of this.contactGroups) for (const r of g) touched.add(r);
      // And every vessel that left one of them since (a stage it shed, a piece that broke off): the replica made it,
      // or was told to make it, from a parent it had elsewhere.
      for (let grew = true; grew; ) {
        grew = false;
        for (const b of this.bornSince) {
          if (touched.has(b.child) || !touched.has(b.parent)) continue;
          touched.add(b.child);
          grew = true;
        }
      }
      this.contactOutcomes(touched, this.tick % CONTROL_TICKS === 0);
      if (this.tick % CONTROL_TICKS === 0) this.contactGroups.length = 0;
    }
    if (this.tick % CONTROL_TICKS === 0) this.bornSince.length = 0;
    if (this.outcomes.size > 0 && this.tick % CONTROL_TICKS === 0) {
      // When the whole step is done, its upkeep included: each member that had a threshold outcome, as it is now, in
      // slot order. (Every operation of a step carries the tick the step ended at: the tick of the state it leaves.)
      for (const rec of this.recs) {
        const outcomes = this.outcomes.get(rec);
        if (outcomes) this.writeOutcome(rec, outcomes, touched, follow);
      }
      this.outcomes.clear();
    } else if (this.toldAtTick.size > 0) {
      // A SLEEP AND A WAKE ARE TOLD AT THEIR TICK (the lead's ruling 5 of netcode-client-17: what
      // the server decides for a craft at a tick, the replica has at that tick), AND SO IS THE FAMILY (request
      // contact-docking-23 C: a splashdown confirmed, a crew lost, a canopy failed, a leg collapsed): a member whose step decided
      // one is written now, whole, with every kind it had since the last control tick - not at the next control tick, where a
      // replica would step for up to three ticks a member the server had changed.
      for (const rec of this.recs) {
        const outcomes = this.toldAtTick.has(rec) ? this.outcomes.get(rec) : undefined;
        if (!outcomes) continue;
        this.writeOutcome(rec, outcomes, touched, follow);
        this.outcomes.delete(rec);
      }
    }
    this.toldAtTick.clear();
    // UNDER THE THRESHOLD WATCH a member is followed before anything breaks (`following`): what a replica holds of it
    // is the member as it stands (nothing is due of it), stepped alone from here; the step that breaks it then has a
    // twin to cut, and its pieces are told in the state form.
    if (follow && this.tick % CONTROL_TICKS === 0) {
      for (const rec of this.active) {
        if (rec.thresholdWatch && rec.mode === 'integrated' && rec.vessel.hold === null && !this.shadows.has(rec) && !this.outcomes.has(rec)) this.shadowFrom(rec, encodeMember(this, rec));
      }
    }
    this.countWork();
    return this.end();
  }

  /**
   * ONE MEMBER'S `outcome` OPERATION, stamped with the island's tick (the step that made it is over, its upkeep included): the
   * state-only form where it is exact, else the member whole; and what the island goes on following of it. Written for every
   * member with a threshold outcome at a control tick, and at once for one whose step decided what is told at its tick
   * (`toldAtTick`: a sleep, a wake and the family).
   */
  private writeOutcome(rec: Rec, outcomes: ThresholdOutcome[], touched: Set<Rec> | null, follow: boolean): void {
    // (A member in the Armed tier is not stepped: what is written of it is its state at this tick, `fresh`.)
    this.fresh(rec);
    const inTouch = touched !== null && touched.has(rec);
    // (Followed on: a member still in contact; and, where the island follows the break-ups, one under the threshold watch.)
    const s = this.shadows.get(rec);
    const until = follow && outcomes.length > 0 ? this.tick + this.followTicks : (s?.until ?? 0);
    const keep = rec.vessel.hold === null && (inTouch || (follow && ((rec.thresholdWatch && rec.mode === 'integrated') || until > this.tick)));
    // THE STATE-ONLY FORM where it is exact (`compactOutcomes`, `StateOp`): a shadow that is what a replica holds,
    // and the shadow with the stated leaves IS the member in the vessel codec's bytes. A threshold kind is told
    // so only where the island follows what a replica made of the operations that came with it (`followOps`).
    const state = this.compactOutcomes && (outcomes.length === 0 || follow) && s !== undefined && s.ok && rec.vessel.hold === null && this.shadowKept(rec, s) ? encodeStateOutcome(this, rec, s.rec.vessel) : null;
    if (state !== null) {
      this.pushOp({ tick: this.tick, vesselId: rec.vessel.id, body: { op: 'outcome', slot: rec.slot, outcomes, member: state }, checksum: checksumOfVessel(rec.vessel) });
      // (The shadow has taken the same leaves: it is the member, and goes on as what the replica holds.)
      if (!keep) this.shadows.delete(rec);
      else {
        s!.touch = inTouch;
        s!.until = until;
        s!.moved = false;
      }
      return;
    }
    const member = encodeMember(this, rec);
    this.pushOp({ tick: this.tick, vesselId: rec.vessel.id, body: { op: 'outcome', slot: rec.slot, outcomes, member }, checksum: checksumOfVessel(rec.vessel) });
    // What the replica holds of this member from here: the blob. One still in contact is followed from it.
    if (keep) {
      const next = this.shadowFrom(rec, member);
      next.touch = inTouch;
      next.until = until;
    } else this.shadows.delete(rec);
  }

  /** Where the pair work of the step under way began: the pass's own counts and the colliders' queries (`PairWorkCounters`). */
  private readonly workAt = { sweeps: 0, advances: 0, contacts: 0, pieces: 0, parted: 0 };
  private markWork(): void {
    const p = this.pass.counters;
    const w = this.workAt;
    w.sweeps = p.sweeps;
    w.advances = p.advances;
    w.contacts = p.contacts;
    w.pieces = queryCounters.piecePairs;
    w.parted = queryCounters.parted;
  }
  /**
   * THE PAIR WORK SINCE `markWork`, into `PairWorkCounters`: what the pass swept, advanced and
   * solved (its own counters), and the pairs of pieces the distance queries took within reach - every query made between the
   * two calls is this island's (a step is one synchronous call; the colliders count every query they answer). A count, never
   * a time: the same on every machine and in every replay of the same ticks.
   */
  private countWork(): void {
    const p = this.pass.counters;
    const w = this.workAt;
    const c = this.counters;
    c.pairSweeps += p.sweeps - w.sweeps;
    c.pairAdvances += p.advances - w.advances;
    c.contactPoints += p.contacts - w.contacts;
    const pieces = queryCounters.piecePairs - w.pieces;
    c.pieceTests += pieces;
    c.pieceMeasures += pieces - (queryCounters.parted - w.parted);
  }

  /**
   * THE LAW OF A CONTACT'S OUTCOMES (the lead's condition of 2026-12-03: a pair at rest costs nothing on the wire).
   * A replica solves no contact: between two outcomes it steps a member in contact alone, from the state the last
   * outcome gave it, under the controls the member has. The island keeps that very state for every such member
   * (a SHADOW: the vessel decoded from the outcome's blob, stepped alone in the predict mode at every tick), and
   * a member that took the sub-stepped path with another since the last control tick is due an outcome (from the
   * tick this is found, `outcomePending`; the operation is written at the control tick)
   *  - when it has no shadow (its first tick in contact; its structure, its frame or its control state changed;
   *    an operation was applied to it; the island was restored: shadows are not state), or
   *  - when its position, velocity or attitude differs from the shadow's by more than the reconciliation
   *    tolerances (the rules' `outcomePositionTolerance`, `...Velocity...`, `...Angle...`: what the client compares with);
   *    A PIECE OF DEBRIS THAT GRINDS, by more than the debris tolerances (`contactDue` has that rule).
   * Two craft that lie against each other in free fall move as one, each almost as it would alone: they are told
   * when the tide between them has moved a replica's copy by the tolerance, seconds apart, where each control
   * tick told both before. A member that has LEFT contact while its shadow is not its state to the bit is told
   * once more, exactly, and is followed no longer. (A member held on the body is never told for contact: the pass
   * does not move it.)
   */
  private contactOutcomes(touched: Set<Rec>, controlTick: boolean): void {
    const follow = this.following();
    for (const r of touched) {
      // (A member held on the body is told nothing for contact; where the island follows the break-ups its twin is kept
      // while it is touched, for what a contact may break of it.)
      if (r.removed || (r.vessel.hold !== null && !follow)) this.shadows.delete(r);
      const s = this.shadows.get(r);
      if (s) {
        s.touch = true;
        s.apart = undefined;
      }
      if (r.removed || r.vessel.hold !== null || this.outcomes.has(r)) continue;
      if (!s || !s.ok || this.contactDue(r, s, controlTick)) this.outcomes.set(r, []);
    }
    if (!controlTick) return;
    for (const [r, s] of this.shadows) {
      if (touched.has(r)) continue;
      // (A FOLLOWED MEMBER MAY BE IN THE ARMED TIER by now - a piece born of a break whose neighbours are all gone is on
      // its conic half a second later and Armed at the next control tick, inside its follow time: it is held against
      // its twin as it is AT THIS TICK, `fresh`, not as it stood when it was last looked at.)
      if (!r.removed) this.fresh(r);
      // A PIECE OF DEBRIS THAT LEFT A CONTACT IS FOLLOWED ON for the rules' `outcomeFollowTime` (pieces of a wreck that
      // grinds part and meet again within ticks; put right at every parting, each was told thirty times a second all
      // the same): judged by the debris tolerances as in the contact (`contactDue`), and put right, exactly and once,
      // when it has stayed apart that long - or goes on under the tolerances when it touches again before.
      if (s.touch && s.ok && !r.removed && r.vessel.hold === null && !this.outcomes.has(r) && this.debris(r)) {
        s.apart ??= this.tick;
        if (this.tick - s.apart < this.followTicks) {
          if (this.contactDue(r, s, true)) this.outcomes.set(r, []);
          else continue;
        }
      }
      // It left the sub-stepped path (or the island): what the replica holds of it is put right once, and let go.
      if (!r.removed && r.vessel.hold === null && !this.outcomes.has(r) && (!s.ok || !this.shadowExact(r, s))) {
        this.outcomes.set(r, []);
        if (s.apart !== undefined) this.counters.debrisDueApart++;
      }
      // (Kept under the threshold watch where the island follows the break-ups: the twin of a member that may break next.)
      if (!this.outcomes.has(r) && !(follow && !r.removed && r.vessel.hold === null && ((r.thresholdWatch && r.mode === 'integrated') || s.until > this.tick))) this.shadows.delete(r);
      else s.touch = false;
    }
  }

  /** The shadow is still of the member as it stands: the same parts, id and frame. */
  private shadowKept(rec: Rec, s: Shadow): boolean {
    return rec.vessel.parts.length === s.parts && rec.vessel.id === s.id && this.reference === s.reference && this.bodyId === s.bodyId;
  }

  /** The shadow is the member's pose to the bit (a member that left contact is put right once unless it is: `contactOutcomes`; within the tolerances while in contact: `contactDue`). */
  private shadowExact(rec: Rec, s: Shadow): boolean {
    const a = rec.vessel;
    const b = s.rec.vessel;
    if (a.parts.length !== s.parts || a.id !== s.id || this.reference !== s.reference || this.bodyId !== s.bodyId) return false;
    return v3.dist(a.r, b.r) === 0 && v3.dist(a.v, b.v) === 0 && a.q.x === b.q.x && a.q.y === b.q.y && a.q.z === b.q.z && a.q.w === b.q.w && v3.dist(a.w, b.w) === 0;
  }

  /**
   * A MEMBER IN CONTACT THAT IS FOLLOWED IS DUE AN OUTCOME (`contactOutcomes`): it has left the reconciliation
   * tolerances against what a replica holds of it - EXCEPT A PIECE OF DEBRIS (the lead's order of 2026-12-03: THE
   * GRINDING PAIR). A wreck that grinds told every member of such a pair at every control tick (measured: the
   * tenth that grinds hardest leaves the 0.2 mm inside one control tick, and is 12 cm off after a whole second
   * without a word, against a client's bound for a piece of 5 m). So, for a member that is DEBRIS (`debris`:
   * a piece nobody flies, sits in, attends, reserves or protects - a piloted or targeted craft keeps the rule
   * above) and that was told before (it has a twin: the contact persists), an outcome is due
   *  - when it has left THE DEBRIS TOLERANCES (the rules' `debrisOutcomePositionTolerance` and `...Velocity...`,
   *    `debrisOutcomeTolerance`): its origin stands further from the twin's, or its rim by the two attitudes (the
   *    angle between them times the bounding radius), than the one; its velocity, or its rim's by the two body
   *    rates, differs by more than the other; or
   *  - when it has left the reconciliation tolerances and WHAT STANDS BETWEEN THE TWO HAS STOPPED CHANGING: from
   *    one control tick to the next by no more than the reconciliation tolerance of position, for the rules'
   *    `outcomeFollowTime` on end. It grinds no longer (nor is it pushed out of another piece: the pass corrects
   *    a penetration in position, at a speed, without a velocity), and it is put right once: a wreck that has
   *    come to rest is within the reconciliation tolerances again, as it always was.
   * NOTHING OF THE FLIGHT CHANGES: this says WHEN an outcome is due, and an outcome changes no member of the
   * authoritative island. A replica's copy of a grinding piece is within the debris tolerances of the server's
   * at every tick (it is judged at every tick), where it was within the reconciliation tolerances.
   */
  private contactDue(rec: Rec, s: Shadow, controlTick: boolean): boolean {
    const a = rec.vessel;
    const b = s.rec.vessel;
    if (a.parts.length !== s.parts || a.id !== s.id || this.reference !== s.reference || this.bodyId !== s.bodyId) return true;
    const dr = v3.dist(a.r, b.r);
    const dv = v3.dist(a.v, b.v);
    const turned = 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));
    const t = this.tuning;
    if (dr <= t.outcomePositionTolerance && dv <= t.outcomeVelocityTolerance && turned <= t.outcomeAngleTolerance) return false;
    if (!this.debris(rec)) return true;
    const d = this.debrisTolerance;
    const reach = structureOf(a).boundingRadius;
    const rim = v3.dist(a.w, b.w) * reach;
    const off = Math.max(dr, turned * reach);
    // (Which tolerance it left is counted, `IslandCounters`: what the stream's outcomes of debris are made of.)
    if (off > d.position) {
      this.counters.debrisDuePosition++;
      return true;
    }
    if (dv > d.velocity || rim > d.velocity) {
      this.counters.debrisDueVelocity++;
      return true;
    }
    // Within the debris tolerances: not due while what stands between the two still changes. Looked at once a control tick.
    if (!controlTick) return false;
    if (s.off === undefined || Math.abs(off - s.off) > t.outcomePositionTolerance) s.still = this.tick;
    s.off = off;
    if (this.tick - (s.still ?? this.tick) < this.followTicks) return false;
    this.counters.debrisDueStill++;
    return true;
  }

  /** Begin (again) to follow what a replica holds of a member: the member an outcome's blob states. */
  private shadowFrom(rec: Rec, member: Uint8Array): Shadow {
    return this.shadowOf(rec, memberVessel(this, member), rec.bornTick, null);
  }

  /** Follow `vessel` as what a replica holds of the member `rec` (a state of the island's tick; `from`: the member it was cut from). */
  private shadowOf(rec: Rec, vessel: Vessel, bornTick: number, from: Rec | null): Shadow {
    const twin = this.newRec(vessel, { bornTick });
    twin.env.sunDir = vessel.sun.dir;
    twin.env.sunVisibility = vessel.sun.visibility;
    const s: Shadow = { rec: twin, parts: vessel.parts.length, id: vessel.id, reference: this.reference, bodyId: this.bodyId, ok: true, tick: this.tick, touch: false, own: null, from, controls: this.controlsOf(rec), seat: this.seatFor(rec), until: from !== null ? this.tick + this.followTicks : 0 };
    this.shadows.set(rec, s);
    return s;
  }

  /**
   * THE ISLAND FOLLOWS WHAT A REPLICA MAKES OF A BREAK-UP (`compactOutcomes`, an authoritative island that records
   * its operations and runs the pass). Then a shadow is not only stepped as a replica steps its member: it takes
   * every operation of the step a replica applies to that member (`followOps`), so that a piece born of a break
   * has a shadow too and is told in the state form like any other member.
   */
  private following(): boolean {
    return this.compactOutcomes && this.recordOps && this.mode === 'authoritative' && this.hook === this.pass;
  }

  /** One step of every shadow, as a replica steps the member it stands for: alone, in the predict mode, under the member's controls. */
  private stepShadows(ut0: number, dt: number): void {
    const follow = this.following();
    for (const [rec, s] of Array.from(this.shadows)) {
      if (!s.ok) continue;
      // (A twin made inside this step from a state of its end, `blast`: it is at the new tick already.)
      if (s.tick !== this.tick) continue;
      const v = rec.vessel;
      const twin = s.rec.vessel;
      s.own = null;
      // The frame, the rest on the body: where one of them changed, the replica is told the member whole. And the
      // structure, unless the shadow follows the operations that change it (judged then when they are applied).
      if (this.reference !== s.reference || this.bodyId !== s.bodyId || (!follow && (rec.removed || v.hold !== null || v.parts.length !== s.parts || v.id !== s.id))) {
        s.ok = false;
        continue;
      }
      const env = this.envAt(s.rec, ut0);
      if (this.tick % SUN_SAMPLE_TICKS === 0) this.refreshSun(s.rec, ut0);
      // (The hold direction is the helm's, made at the head of a step from the member's own state: the replica's from its own.)
      const seat = follow ? s.seat : this.seatFor(rec);
      if (seat) this.updateSasHold(s.rec, seat);
      const res = stepVessel(twin, env, follow && s.controls !== null ? s.controls : this.controlsOf(rec), dt, { mode: 'predict', records: true });
      twin.age = (this.tick + 1 - s.rec.bornTick) / TICKS_PER_SECOND;
      s.tick = this.tick + 1;
      if (twin.id !== s.id || twin.destroyed || (!follow && (twin.hold !== null || res.spawned.length > 0))) s.ok = false;
      else if (res.spawned.length > 0) {
        // A SEPARATION THE REPLICA MAKES BY ITSELF (a stage sequence on its timer): the server's step made the same one,
        // and each piece is followed as the replica has it: made inside the parent's step and stepped once in this tick.
        s.own = res.records ?? null;
        s.parts = twin.parts.length;
        for (const piece of res.spawned) {
          const child = this.byVesselId.get(piece.id);
          if (!child || child.removed || this.shadows.has(child)) continue;
          const t = this.shadowOf(child, piece, this.tick, rec);
          const pieceEnv = this.envAt(t.rec, ut0);
          if (this.tick % SUN_SAMPLE_TICKS === 0) this.refreshSun(t.rec, ut0);
          const r2 = stepVessel(piece, pieceEnv, this.controlsOf(child), dt, { mode: 'predict', records: true });
          piece.age = 1 / TICKS_PER_SECOND;
          t.tick = this.tick + 1;
          if (r2.spawned.length > 0 || piece.id !== t.id || piece.destroyed || piece.hold !== null) t.ok = false;
        }
      } else if (!follow && twin.parts.length !== s.parts) s.ok = false;
    }
  }

  /** The impulse a replica's blast gives a vessel it holds (the rule of `blast`, on the replica's copy), or null when it does not reach it. */
  private blastOn(v: Vessel, ev: Extract<SimEvent, { type: 'explosion' }>): Vec3 | null {
    const impulse = (ev.energy / EXPLOSION_ENERGY_PER_KG) * this.deps.rules.contact.explosionImpulsePerKg;
    if (!(v.mp.mass > 0)) computeMassProps(v);
    if (!(v.mp.mass > 0)) return null;
    const area = presentedArea(v);
    const com = v3.add(v.r, quat.rotate(v.q, v.mp.com));
    const d = v3.sub(com, ev.posRoot);
    const l = v3.len(d);
    const dist = Math.max(l, Math.sqrt(area / Math.PI));
    const push = Math.min((impulse * area) / (4 * Math.PI * dist * dist), EXPLOSION_MAX_DELTA_V * v.mp.mass);
    if (push < this.tuning.explosionReachMinDeltaV * v.mp.mass) return null;
    const dir = l > 1e-6 ? v3.scale(d, 1 / l) : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
    return v3.scale(dir, push);
  }

  /**
   * THE SHADOWS TAKE THE STEP'S OPERATIONS AS A REPLICA DOES (`following`; the lead's order of 2026-12-03: the first
   * burst of a break-up). A replica steps its members alone to the new tick and then applies the operations
   * stamped with it in the order of the report: a `split` it did not make
   * itself cuts its copy of the member, a `destroy` destroys the parts of its copy and its blast pushes the other
   * members it holds. The same is done here on the twins, with the vessel code's own functions from the twin's
   * own state, exactly as `applyIslandOp` does it on a replica: the pieces a twin is cut into are what the replica
   * holds of the server's pieces of the same ids, and each is followed from its birth. So a piece born of a break
   * whose state the server's contact, its ground or a blast then changed is told by the leaves in which it differs
   * (`encodeStateOutcome`, with its proof), not whole.
   *
   * WHAT STAYS UNKNOWN, AND IS TOLD WHOLE: a piece cut from a member that was not followed when it broke (no
   * threshold watch and no contact before the step that broke it: the replica cut its piece from a state held at
   * its limits which the island has no copy of); a member that an explosion of such a member pushed; a piece
   * whose twin does not come out with the stated ids or parts; every member of an operation that is neither a
   * `split` nor a `destroy` (a capture, a release, a hard dock: the vessel's ports and structure change).
   */
  private followOps(from: number): void {
    const ops = this.report.ops;
    const byId = new Map<string, Shadow>();
    for (const s of this.shadows.values()) if (s.ok) byId.set(s.rec.vessel.id, s);
    const born: { s: Shadow; id: string }[] = [];
    const cut = (piece: Vessel, parent: Shadow, source: Rec | null): void => {
      // (As `adopt` on a replica: born at the tick it stands at, with the sun sample of the vessel it left. Its structure
      // is made here, a cache that changes no byte: the state ordered like it, `Vessel.carried`, is the piece's from its first
      // step, as on a replica.)
      structureOf(piece);
      const twin = this.newRec(piece, { bornTick: this.tick });
      twin.env.sunDir = piece.sun.dir;
      twin.env.sunVisibility = piece.sun.visibility;
      const t: Shadow = { rec: twin, parts: piece.parts.length, id: piece.id, reference: parent.reference, bodyId: parent.bodyId, ok: true, tick: this.tick, touch: false, own: null, from: source, controls: null, seat: null, until: this.tick + this.followTicks };
      t.moved = true;
      byId.set(piece.id, t);
      born.push({ s: t, id: piece.id });
    };
    for (let k = from; k < ops.length && byId.size > 0; k++) {
      const op = ops[k]!;
      const b = op.body;
      if (op.tick !== this.tick || b.op === 'outcome') continue;
      const s = byId.get(op.vesselId);
      const source = this.opSource.get(op) ?? null;
      if (b.op !== 'split' && b.op !== 'destroy') {
        if (s) s.ok = false;
        continue;
      }
      if (!s || !s.ok) {
        // An explosion of a member the island does not follow: how a replica's copy of it pushed the others is not known.
        if (b.op === 'destroy' && source !== null) for (const other of this.pushedBy.get(source) ?? []) this.voidShadow(other);
        continue;
      }
      const twin = s.rec.vessel;
      try {
        if (b.op === 'split') {
          // The replica's own copy (a separation on its timer, made by its own step: `applyReported` does not make it again).
          if (s.own !== null && s.own.some((r) => r.op === 'split' && r.vesselId === op.vesselId && sameNumbers(r.cut, b.cutJoints) && sameStrings(r.newVesselIds, b.newVesselIds))) continue;
          for (const i of b.cutJoints) if (!(i >= 0 && i < twin.parts.length) || twin.parts[i]!.parent < 0) throw new TwinRefusal('joint');
          const ctx: StepContext = { ut: this.ut, env: this.envAt(s.rec, this.ut), instant: false, events: [], spawned: [] };
          const created = separateVessel(twin, b.cutJoints, [], ctx);
          // (The pieces' ids are the vessel package's, as on the server; where the server's guard named one anew, as it did.)
          if (!takeIssuedIds(created, b.newVesselIds)) throw new TwinRefusal('ids');
          for (const piece of created) cut(piece, s, source);
          structureOf(twin);
        } else {
          for (const i of b.parts) if (!(i >= 0 && i < twin.parts.length)) throw new TwinRefusal('part');
          const ctx: StepContext = { ut: this.ut, env: this.envAt(s.rec, this.ut), instant: false, events: [], spawned: [] };
          destroyParts(twin, b.parts, b.cause, ctx);
          // (The ids of the pieces as the server issued them, where the step's record of the operation states them.)
          const stated = this.opBorn.get(op);
          if (stated !== undefined && !takeIssuedIds(ctx.spawned, stated)) throw new TwinRefusal('ids');
          for (const piece of ctx.spawned) cut(piece, s, source);
          // The replica's blast, from the state its copy was destroyed in: on every other vessel it holds.
          for (const ev of ctx.events) {
            if (ev.type !== 'explosion') continue;
            for (const t of byId.values()) {
              const v = t.rec.vessel;
              if (t === s || !t.ok || v.hold !== null || v.destroyed || v.parts.length === 0 || ctx.spawned.includes(v)) continue;
              const j = this.blastOn(v, ev);
              if (j === null) continue;
              applyImpulse(v, j.x, j.y, j.z);
              t.moved = true;
            }
            // A member the replica holds to the bit (not followed, nothing due) that ITS blast reaches where the server's did
            // not: it is followed from here, and told.
            for (const other of this.recs.slice()) {
              const v = other.vessel;
              if (other === source || other.removed || this.shadows.has(other) || this.outcomes.has(other) || byId.has(v.id) || v.hold !== null || v.destroyed || v.parts.length === 0) continue;
              this.fresh(other);
              if (this.blastOn(v, ev) === null) continue;
              const t = this.shadowFrom(other, encodeMember(this, other));
              const j = this.blastOn(t.rec.vessel, ev)!;
              applyImpulse(t.rec.vessel, j.x, j.y, j.z);
              t.moved = true;
              byId.set(v.id, t);
              this.outcomes.set(other, []);
            }
          }
          if (twin.destroyed || twin.parts.length === 0) {
            s.ok = false;
            byId.delete(op.vesselId);
          } else structureOf(twin);
        }
        s.parts = twin.parts.length;
        s.moved = true;
      } catch (e) {
        // The twin does not take the operation as the server's member did (its joint, its part or the ids the server issued
        // are not the twin's: `TwinRefusal`): what a replica made of it is not known, nor of what it pushed. ANY OTHER
        // EXCEPTION is a fault of the vessel code and is not taken for that (review 1's note: it showed nowhere).
        if (!(e instanceof TwinRefusal)) throw e;
        s.ok = false;
        if (source !== null) for (const other of this.pushedBy.get(source) ?? []) this.voidShadow(other);
      }
    }
    // Each piece a twin was cut into is what a replica holds of the member of that id, when the island has one of the same parts.
    for (const { s, id } of born) {
      const rec = this.byVesselId.get(id);
      if (s.ok && s.rec.vessel.id === id && rec && !rec.removed && !this.shadows.has(rec) && rec.vessel.parts.length === s.rec.vessel.parts.length) {
        s.parts = s.rec.vessel.parts.length;
        this.shadows.set(rec, s);
      }
    }
    // A member that left inside the step was followed to here for what its end did to the others.
    for (const [rec, s] of this.shadows) {
      if (rec.removed) this.shadows.delete(rec);
      else if (s.ok && (s.rec.vessel.parts.length !== rec.vessel.parts.length || s.rec.vessel.id !== rec.vessel.id)) s.ok = false;
    }
    this.opSource.clear();
    this.opBorn.clear();
    this.pushedBy.clear();
  }
  /** The member each `destroy` of the step under way was made on, and the members each member's explosions pushed (`following`; empty between steps). */
  private readonly opSource = new Map<AppliedOp, Rec>();
  private readonly pushedBy = new Map<Rec, Rec[]>();
  /** The ids the island issued to the pieces of each `destroy` of the step under way (its body does not state them; `following`; empty between steps). */
  private readonly opBorn = new Map<AppliedOp, readonly string[]>();

  /** What a replica holds of a member is no longer known, nor of any member whose twin was cut from its twin: each is told whole next. */
  private voidShadow(rec: Rec): void {
    const s = this.shadows.get(rec);
    if (s) s.ok = false;
    const lost = new Set<Rec>([rec]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [r, t] of this.shadows) {
        if (!t.ok || t.from === null || !lost.has(t.from)) continue;
        t.ok = false;
        lost.add(r);
        grew = true;
      }
    }
  }

  /** Every shadow is void (an operation, a command or a seat changed a member otherwise than its own step does): the members in contact are told whole at the next control tick. */
  private voidShadows(): void {
    for (const s of this.shadows.values()) s.ok = false;
  }

  private begin(): AdvanceReport {
    this.report = this.carried;
    this.carried = emptyReport();
    return this.report;
  }

  private end(): AdvanceReport {
    const r = this.report;
    this.report = emptyReport();
    return r;
  }

  private stampAges(): void {
    for (const rec of this.active) rec.vessel.age = (this.tick - rec.bornTick) / TICKS_PER_SECOND;
  }

  /** What is done for a member before its vessel is stepped: the pose for interpolation, the environment, the sun sample, leaving rails. */
  private preStep(rec: Rec, ut0: number): PreStep {
    const v = rec.vessel;
    v3.copyTo(rec.prevR, v.r);
    v3.copyTo(rec.prevV, v.v);
    rec.prevQ.x = v.q.x;
    rec.prevQ.y = v.q.y;
    rec.prevQ.z = v.q.z;
    rec.prevQ.w = v.q.w;
    v3.copyTo(rec.prevW, v.w);
    rec.previous = { r: rec.prevR, v: rec.prevV, q: rec.prevQ };
    const env = this.envAt(rec, ut0);
    if (this.tick % SUN_SAMPLE_TICKS === 0) this.refreshSun(rec, ut0);
    const must = v.hold !== null ? false : this.memberMustIntegrate(rec, env, ut0);
    if (rec.mode === 'rails' && must) {
      this.leaveRails(rec);
      this.report.replan.push(v.id);
    }
    const controlKey = v.links.length > 0 && this.seats.size > 0 && v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
    return { env, must, parts: v.parts.length, crewAlive: v.crewAlive, id: v.id, hold: v.hold, surface: v.surface, controlKey };
  }

  /** A member's vessel id changed (a separation of an assembly renames its pieces): the order, the seat and the pair lists follow. */
  private renamed(rec: Rec, oldId: string): void {
    const id = rec.vessel.id;
    this.recs.sort((a, b) => byId(a.vessel.id, b.vessel.id));
    for (let k = 0; k < this.recs.length; k++) this.recs[k]!.slot = k;
    this.active.sort((a, b) => byId(a.vessel.id, b.vessel.id));
    this.byVesselId.delete(oldId);
    this.byVesselId.set(id, rec);
    for (const seat of this.seats.values()) if (seat.vesselId === oldId) seat.vesselId = id;
    const rename = <T extends PairRef>(p: T): T => ({ ...p, ...orderedPair(p.a === oldId ? id : p.a, p.b === oldId ? id : p.b) });
    this.nascentPairs = this.nascentPairs.map(rename);
    this.clearingPairs = this.clearingPairs.map(rename);
    dockingRenamed(this, oldId, id);
    this.policy.drop(`vessel:${oldId}`);
    this.policy.drop(`impact:${oldId}`);
    // (The hint was about the vessel under its old id, and its disc is given back: the host hints again under the new one.)
    this.impactHints.delete(oldId);
  }

  private stepOptions(extra?: Partial<StepOptions>): StepOptions | undefined {
    // (A predicting island always journals its own splits: it knows the server's copy of one by them.)
    const records = this.recordOps || this.mode === 'predict';
    if (this.mode === 'authoritative' && !extra && !records) return undefined;
    return { mode: this.mode, records, ...extra };
  }
  /** Journal the operations of the steps (`Island.recordOps`). */
  recordOps = false;
  /** THE CANONICAL CUT (`Island.canonicalCut`; the host's setting, not state). */
  canonicalCut = false;
  /** Write the state-only form of a contact's outcome where it is exact (`Island.compactOutcomes`; not state). */
  compactOutcomes = false;
  /** Members that had a threshold outcome in the step under way (authoritative, `recordOps`): their `outcome` operations are written when all have stepped. */
  private readonly outcomes = new Map<Rec, ThresholdOutcome[]>();
  /**
   * Members whose step under way decided a threshold the island TELLS AT ITS TICK (authoritative, `recordOps`; `TOLD_AT_TICK`
   * and a leg's collapse): their `outcome` operations are written at the step's end, whatever its tick (not state; empty between
   * steps).
   */
  private readonly toldAtTick = new Set<Rec>();
  /** Vessels the collisions of the step under way made when their vessels' steps were over: not stepped in this tick. Empty between steps. */
  private readonly late = new Set<Vessel>();
  /** A predicting island's nascent pairs as they stood before its own upkeep of the latest control tick (not state): see `settleNascent`. */
  private nascentBefore: { tick: number; pairs: NascentPair[]; born: NascentPair[] } | null = null;
  /** The groups that took the sub-stepped path together since the last control tick (authoritative, `recordOps`; not state). */
  private readonly contactGroups: Rec[][] = [];
  /** What a replica holds of each member in contact since its last outcome (authoritative, `recordOps`; not state: `contactOutcomes`). */
  private readonly shadows = new Map<Rec, Shadow>();
  /** The vessels that came into being since the last control tick, each with the member it left (authoritative, `recordOps`; not state). */
  private readonly bornSince: { child: Rec; parent: Rec }[] = [];
  /** The explosions of the step under way, in the order they happened: made on the other members when all have been stepped. */
  private readonly blasts: { source: Rec; events: SimEvent[]; pieces: Vessel[] }[] = [];

  private queueBlast(source: Rec, events: readonly SimEvent[], pieces: readonly Vessel[]): void {
    if (this.mode !== 'authoritative') return;
    const explosions = events.filter((e) => e.type === 'explosion');
    if (explosions.length > 0) this.blasts.push({ source, events: explosions, pieces: pieces.slice() });
  }

  /** One physics step of a member. Returns true when a terrain query ran on data that was not final. */
  private stepMember(rec: Rec, ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
    const pre = this.preStep(rec, ut0);
    const res = stepVessel(rec.vessel, pre.env, this.controlsOf(rec), dt, this.stepOptions());
    return this.postStep(rec, pre, res, ut0, utNew, dt, born);
  }

  /** What follows a member's step: events, new vessels, a destroyed vessel, the state machine, the terrain accounting. */
  private postStep(rec: Rec, pre: PreStep, res: StepResult, ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
    const v = rec.vessel;
    // The ids of what the step brought into being (and the member's own, when a separation of an assembly derived it anew) are the island's to issue.
    if (v.id !== pre.id || res.spawned.length > 0) this.issue(rec, pre.id, res.spawned, res.events, res.records);
    const env = pre.env;
    const must = pre.must;
    if (pre.hold !== null && v.hold === null) this.supportGone(rec);
    if (res.path === 'free') this.counters.freeSteps++;
    // (A member held on the body - asleep, in its clamps - visited and not integrated: `HeldStepCounters`.)
    else if (res.path === 'held') this.counters.heldSteps++;
    else if (res.path === 'substep') {
      if (res.probeNear) this.counters.probeSubsteps++;
      else this.counters.pairSubsteps++;
    }
    for (const ev of res.events) this.report.events.push(ev);
    if (res.records) this.reportRecords(rec, res.records);
    // (After the step's own operations: a joint a blast breaks on another member is an operation that follows the destroy that caused it.)
    if (res.events.length > 0) this.queueBlast(rec, res.events, res.spawned);
    const outcomes = this.recordOps && this.mode === 'authoritative' ? thresholdOutcomes(res.events, pre, v) : null;
    let divided: Rec[] | null = null;
    for (const s of res.spawned) {
      const child = this.adopt(s, rec, originOf(s, res.events));
      // A piece a collision made came into being when the step was over (`collide`): it IS at the new tick, and is
      // not stepped in this one. Every other new vessel left its parent inside the parent's step, and takes its own.
      if (this.late.has(s)) child.bornTick = this.tick + 1;
      else born.push(child);
      // What a threshold outcome brought into being is sent whole too: the replica's pieces come from a state held at its limits.
      if (outcomes && outcomes.length > 0 && !this.outcomes.has(child)) this.outcomes.set(child, []);
      (divided ??= []).push(child);
    }
    // EVERY DIVISION THE VESSEL'S OWN STEP MADE (a stage action on its craft's timer, an undock of one, a joint that
    // broke, a collision's cut, a destroyed part): A SEAT GOES WITH ITS CRAFT (`reseat`; the lead's rule of 2026-12-08).
    if (divided !== null && this.seats.size > 0) this.reseat(rec, divided, pre.controlKey);
    if (outcomes && outcomes.length > 0) {
      // Folded into the one operation of the control tick: every kind once, in the order of `ThresholdOutcome`.
      const had = this.outcomes.get(rec);
      this.outcomes.set(rec, had ? OUTCOME_ORDER.filter((o) => had.includes(o) || outcomes.includes(o)) : outcomes);
      // (A sleep, a wake and the family - a splashdown confirmed, a crew lost, a canopy failed, a leg collapsed - are written
      // at the end of this very step: `toldAtTick`.)
      if (outcomes.some((o) => TOLD_AT_TICK.has(o)) || (outcomes.includes('jointBroken') && legCollapsed(res.events, v))) this.toldAtTick.add(rec);
    }
    // Command authority goes with the command parts and with their crew.
    if (v.parts.length !== pre.parts || v.crewAlive !== pre.crewAlive) rec.controllable = isControllable(v);
    // The helm follows life (`helmFollowsLife`): a part the step destroyed may be her craft's last command part.
    if (v.parts.length !== pre.parts && !v.destroyed && v.parts.length > 0) this.helmFollowsLife(rec);
    if (this.captures.length > 0 && v.parts.length !== pre.parts && !v.destroyed && v.parts.length > 0) dockingStructureChanged(this, v.id);
    // (A stage action that undocked on its timer: the two ports cool down against each other.)
    if (res.spawned.length > 0) for (const ev of res.events) if (ev.type === 'undocked') afterUndocked(this, ev.partId, ev.otherPartId);
    if (v.destroyed || v.parts.length === 0) {
      const burned = res.events.some((x) => x.type === 'partDestroyed' && x.cause === 'overheat');
      this.depart(rec, burned ? 'burnedUp' : 'impact', utNew);
      return false;
    }
    if (rec.mode === 'rails') {
      this.advanceOnRails(rec, utNew);
    } else if (v.hold !== null) {
      rec.mode = 'landed';
      rec.coastTime = 0;
      rec.forceIntegrate = false;
    } else {
      if (rec.mode === 'landed') {
        rec.mode = 'integrated';
        this.report.replan.push(v.id);
      }
      if (must) {
        rec.coastTime = 0;
        if (rec.forceIntegrate && (this.inBci(rec, utNew, () => vesselNeedsIntegration(v, env)) || this.climbingAway(rec, utNew))) rec.forceIntegrate = false;
      } else {
        rec.coastTime += dt;
        if (rec.coastTime >= this.deps.rules.time.coastTimeToRails) this.toRails(rec, utNew);
      }
    }
    // Terrain data accounting: contact probes ran, or the vessel is in the terrain regime.
    if (v.hold === null && this.frames.base(this.bodyId).hasTerrain) {
      const st = structureOf(v);
      if (rec.terrainRegime || v.groundClearance < 10 + 2 * st.boundingRadius) {
        const dirFixed = quat.rotateInv(env.qFixedToInertial, v3.normalize(this.posOf(rec, utNew)));
        if (!this.policy.isFinalAt(this.bodyId, dirFixed)) return true;
      }
    }
    return false;
  }

  /**
   * A vessel a member brought into being: it flies on with the sample of the vessel it left, and the two are a
   * NASCENT PAIR until they are clear, born as `origin` says (`NascentOrigin`). Two pieces the same member brought into
   * being in one tick are a nascent pair too: born of an undock when both were, of a separation otherwise.
   */
  private adopt(vessel: Vessel, parent: Rec, origin: NascentOrigin = 'separation'): Rec {
    const rec = this.newRec(vessel, { bornTick: this.tick });
    this.insert(rec);
    if (this.recordOps && this.mode === 'authoritative' && this.hook === this.pass) this.bornSince.push({ child: rec, parent });
    this.sunToEnv(rec);
    this.report.arrivals.push({ vesselId: vessel.id, fromVesselId: parent.vessel.id });
    for (const other of this.report.arrivals) {
      if (other.fromVesselId !== parent.vessel.id || other.vesselId === vessel.id) continue;
      const withParent = orderedPair(parent.vessel.id, other.vesselId);
      const theirs = this.nascentPairs.find((p) => p.a === withParent.a && p.b === withParent.b)?.origin ?? 'separation';
      this.nascentPairs.push({ ...orderedPair(other.vesselId, vessel.id), origin: origin === 'undock' && theirs === 'undock' ? 'undock' : 'separation' });
    }
    this.nascentPairs.push({ ...orderedPair(parent.vessel.id, vessel.id), origin });
    return rec;
  }

  private depart(rec: Rec, reason: Departure['reason'], ut: number): void {
    if (rec.removed) return;
    const pos = this.posOf(rec, this.ut);
    const dirFixed = quat.rotateInv(this.frames.orientAt(this.bodyId, ut), v3.normalize(pos));
    const wasAnchor = this.reference !== null && this.anchor() === rec;
    const d: Departure = {
      vesselId: rec.vessel.id,
      name: rec.vessel.name,
      ut,
      reason,
      bodyId: this.bodyId,
      latitude: Math.atan2(dirFixed.z, Math.hypot(dirFixed.x, dirFixed.y)),
      longitude: Math.atan2(dirFixed.y, dirFixed.x),
      vessel: rec.vessel,
      revision: rec.revision,
    };
    if (this.reference !== null) {
      rec.vessel.r = v3.clone(pos);
      rec.vessel.v = v3.clone(this.velOf(rec, this.ut));
    }
    this.detach(rec);
    this.report.departures.push(d);
    if (reason === 'burnedUp' || reason === 'impact') this.report.events.push({ type: 'vesselRemoved', ut, vesselId: d.vesselId, reason });
    // Destroyed outright (below the floor of a body without a surface, a range-safety destruct): the vessel is lost.
    else if (reason === 'destroyed') this.report.events.push({ type: 'vesselRemoved', ut, vesselId: d.vesselId, reason: 'lost' });
    if (this.reference !== null) {
      if (this.recs.length === 0) this.setReference(null);
      // (Inside a step the members' states are of two ticks: the reference orbit is moved when the step is over.)
      else if (wasAnchor && this.midStep) this.anchorLeft = true;
      else if (wasAnchor) this.rebase(this.ut, 'anchor');
    }
  }

  /** The structural changes of a member's step as operations: each by the id the vessel had before it, stamped with the tick the step ends at. */
  private reportRecords(rec: Rec, records: readonly StructuralRecord[]): void {
    const follow = this.following();
    for (const r of records) {
      const applied: AppliedOp = { tick: this.tick + 1, vesselId: r.vesselId, body: opFromRecord(r, rec.slot), checksum: rec.vessel.destroyed || rec.vessel.parts.length === 0 ? null : checksumOfVessel(rec.vessel) };
      this.pushOp(applied);
      if (follow) {
        this.opSource.set(applied, rec);
        if (r.op === 'destroy') this.opBorn.set(applied, r.newVesselIds);
      }
    }
  }

  /** An operation this island executed goes into the report under way; one it made itself (not a reported one it applied) is remembered while its stamp is the latest. */
  private pushOp(op: AppliedOp): void {
    this.report.ops.push(op);
    if (this.applyingReported) return;
    if (this.own.length > 0 && this.own[0]!.tick !== op.tick) this.own.length = 0;
    this.own.push(op);
  }
  /** The operations this island made itself at the latest stamp (`applyReported` knows the server's copy of one by them). Not state. */
  private readonly own: AppliedOp[] = [];
  private applyingReported = false;

  // ------------------------------------------------------------------------------------ the pair pass

  /** What the pair pass remembers of the contacts between two steps: state of the island (src/sim/contact/memory.ts). */
  contactMemory(): PairMemory[] {
    return this.pass.memory();
  }
  rememberContacts(memory: readonly PairMemory[]): void {
    this.pass.remember(memory);
  }

  setPairHook(hook: PairHook): void {
    this.hook = hook;
  }

  outcomePending(vesselId: string): boolean {
    const rec = this.byVesselId.get(vesselId);
    if (!rec) return false;
    // The island's own record: due since the step that found it, until the control tick's step has reported the
    // operation (`contactOutcomes` judges the members in contact at every tick). Not "in contact": a member held on
    // the body, one asleep and told so, and two craft at rest against each other within the tolerances are not due.
    const due = this.outcomes.get(rec);
    if (due === undefined) return false;
    // DUE, AND A POSE WOULD NOT DO MEANWHILE. A member that lies awake on its support under its weight is due in
    // every control interval (a replica that steps it alone lets it fall), but it is millimetres and a third of a
    // metre per second from what the replica holds: a pose of it is a correction the replica takes, and keeps it
    // on its support between two outcomes (and where a sender thins the outcomes). So: pending when the outcome
    // is a threshold's (the replica holds the member at its limits), when the island does not know what a replica
    // holds of it (no shadow: a first touch, a blast, a structural change), or when the member is beyond half the
    // bounds of a pose correction from the shadow.
    if (due.length > 0) return true;
    const s = this.shadows.get(rec);
    if (!s || !s.ok || s.moved === true) return true;
    this.fresh(rec);
    const a = rec.vessel;
    const b = s.rec.vessel;
    if (a.parts.length !== s.parts || a.id !== s.id || this.reference !== s.reference || this.bodyId !== s.bodyId) return true;
    const turned = 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));
    return v3.dist(a.r, b.r) > 0.5 * POSE_CORRECTION_MAX_DISTANCE || v3.dist(a.v, b.v) > 0.5 * POSE_CORRECTION_MAX_SPEED || turned > 0.5 * POSE_CORRECTION_MAX_ANGLE || v3.dist(a.w, b.w) > 0.5 * POSE_CORRECTION_MAX_RATE;
  }

  replicaLost(vesselId: string): void {
    const rec = this.byVesselId.get(vesselId);
    // (And of every member whose twin was cut from this one's while both are followed: `voidShadow`.)
    if (rec) this.voidShadow(rec);
  }

  outcomeLost(vesselId: string): void {
    const rec = this.byVesselId.get(vesselId);
    if (!rec) return;
    this.voidShadow(rec);
    // A MEMBER THE ISLAND NO LONGER FOLLOWS (its last outcome put it right and its twin was let go: a piece that left
    // its contact) HAS NO TWIN TO VOID - and the island would take it, at its next touch, for a member a replica
    // holds to the bit, and tell it in a state form against a state the replica never had. And A MEMBER HELD ON THE
    // BODY (asleep, on its clamps) is told nothing for a contact, with a twin or without: a replica that lost the
    // word that put it to sleep would keep stepping it. Either is DUE A WHOLE OUTCOME AT ONCE (written at the next
    // control tick; until then no twin is made of it: every place that makes one from a member's own state looks
    // for an outcome that is due).
    if ((!this.shadows.has(rec) || rec.vessel.hold !== null) && !this.outcomes.has(rec) && !rec.removed && this.recordOps && this.mode === 'authoritative') this.outcomes.set(rec, []);
  }

  inContact(vesselId: string): boolean {
    const rec = this.byVesselId.get(vesselId);
    if (!rec) return false;
    // (A member followed under the threshold watch alone is the replica's to the bit: `Shadow.touch`.)
    if (this.shadows.get(rec)?.touch === true) return true;
    for (const g of this.contactGroups) if (g.includes(rec)) return true;
    return false;
  }

  contactTolerance(vesselId: string): { position: number; velocity: number; angle: number } | null {
    const rec = this.byVesselId.get(vesselId);
    if (!rec || !this.inContact(vesselId)) return null;
    const t = this.tuning;
    if (!this.debris(rec)) return { position: t.outcomePositionTolerance, velocity: t.outcomeVelocityTolerance, angle: t.outcomeAngleTolerance };
    const d = this.debrisTolerance;
    return { position: d.position, velocity: d.velocity, angle: d.position / structureOf(rec.vessel).boundingRadius };
  }

  /**
   * A PROOF'S SWITCH, not a setting (as `setPairPreTest` of the colliders): false = a nascent pair born of an undock is
   * skipped whole by the pair pass, as every nascent pair was until the review of 791e4a8d (finding 3). A test flies a
   * flight both ways and holds the two against each other. Not state.
   */
  nascentByParts = true;

  private exempt(a: string, b: string): boolean {
    for (const p of this.nascentPairs) if (p.a === a && p.b === b) return true;
    for (const p of this.clearingPairs) if (p.a === a && p.b === b) return true;
    return false;
  }

  /**
   * The pairs the hook puts in the contact regime at this tick, and the groups they connect. A pair switches
   * as a pair: both vessels take the sub-stepped path in the same tick and leave it in the same tick.
   */
  private pairGroups(): (Map<Rec, Rec[]> & { pairs: [Rec, Rec][] }) | null {
    if (this.active.length < 2) return null;
    // CONTACT IS THE AUTHORITATIVE ISLAND'S ALONE: a predicting island does not ask the pass.
    // It would solve contacts between states the server is still to correct (a piece of a break-up it made a step
    // late stands tens of metres from the server's at orbital speed), and what such a contact pushed, a member the
    // server never saw touched, would stay wrong: the server has nothing to send for it. Every member the server's
    // pass took through the sub-stepped path is sent whole at the control tick instead (`step`).
    if (this.mode === 'predict' && this.hook === this.pass) return null;
    const pairs: [Rec, Rec][] = [];
    // The pairs born overlapping, with how each was born, and the pairs that clear (one map and one set a call: the lists
    // were scanned for every pair of members).
    const key = (a: string, b: string): string => `${a}\n${b}`;
    const nascent = this.nascentPairs.length > 0 ? new Map(this.nascentPairs.map((p) => [key(p.a, p.b), p.origin])) : null;
    const clearing = this.clearingPairs.length > 0 ? new Set(this.clearingPairs.map((p) => key(p.a, p.b))) : null;
    // A NASCENT PAIR, BY HOW IT WAS BORN (the lead's decision of 2026-12-07 on the review of 791e4a8d, finding 3: skipped
    // whole, a craft that undocked with its engine burning flew through the vessel it left):
    //  - BORN OF A SEPARATION of one craft's own hardware or of a break (a decoupler, a fairing's jettison, a stage's drop,
    //    a joint that failed): SKIPPED WHOLE until the two are clear, as it always was. Separation hardware (hinges,
    //    rails, springs, an interstage's guide) is not modelled as shapes: the pieces' shapes interpenetrate at the birth
    //    by design (the panels' feet on the stage's face, a bell in its interstage), and the hardware's effect is the
    //    staging's impulses. (A stack under thrust drives its face into the feet of the fairing it jettisons exactly as a
    //    ferry under thrust is driven into the station she left: no rule of motion tells the two apart, the birth does.)
    //  - BORN OF AN UNDOCK (a port's release, whoever owns the two sides): LOOKED AT BY THE PASS, BY PAIRS OF PARTS
    //    (`PairPass.regime`). Docked ports mate face to face and nothing is nested, so a part of one driven into the
    //    other is one craft driven through another.
    // Another hook has no such rule: every nascent pair is skipped for it, as it was.
    const depth = this.deps.rules.contact.nascentClearance;
    const byParts = this.hook === this.pass && this.nascentByParts;
    let idle: [Rec, Rec][] | null = null;
    for (let i = 0; i < this.active.length; i++) {
      const a = this.active[i]!;
      if (a.tier !== 'full') continue;
      for (let j = i + 1; j < this.active.length; j++) {
        const b = this.active[j]!;
        if (b.tier !== 'full') continue;
        const k = nascent !== null || clearing !== null ? key(a.vessel.id, b.vessel.id) : '';
        if (clearing !== null && clearing.has(k)) continue;
        const origin = nascent !== null ? nascent.get(k) : undefined;
        if (origin === 'separation' || (origin === 'undock' && !byParts)) continue;
        const born = origin === 'undock';
        // A pair in soft capture takes the sub-stepped path whatever its colliders say: the pass holds the constraint there.
        const soft = this.captures.length > 0 && this.hook === this.pass ? softSpecOf(this, a, b) : null;
        if (soft !== null) {
          this.pass.soft(a.vessel.id, b.vessel.id, this.tick, soft);
          if (born) this.pass.nascent(a.vessel.id, b.vessel.id, this.tick, depth);
          pairs.push([a, b]);
        } else if (born) {
          if (this.pass.regime(a, b, this.tick, depth) === 'contact') pairs.push([a, b]);
          else (idle ??= []).push([a, b]);
        } else if (this.hook.regime(a, b, this.tick) === 'contact') pairs.push([a, b]);
      }
    }
    if (pairs.length === 0) return null;
    // A CONTACT WAKES A SLEEPER, BEFORE THE PAIR IS SOLVED (`wakeByContact`; request contact-docking-23 B).
    if (this.hook === this.pass) for (const [a, b] of pairs) this.wakeByContact(a, b);
    // A NASCENT PAIR IN WHICH NOTHING CLOSES IS STILL LOOKED AT IN EVERY SUB-STEP WHEN ONE OF THE TWO TAKES A BLOW ON THE
    // SUB-STEPPED PATH FROM ANOTHER VESSEL: what the blow does to the piece inside the tick is seen in the sub-step it
    // happens in, and the piece is held at the depth, not found beyond it at the next tick. A BLOW is a pair whose
    // points can close fast enough that the piece it strikes may move the depth within the tick (`BLOW_LEVER`: at
    // most (1 + restitution) times the closing speed, four times that at a slender piece's far end) and whose
    // nascent partner is within that reach; a slower touch moves no point of it by the depth in a tick, and the
    // nascent pair is the pass's at the next tick by its own state (a staging's pieces that brush each other as they
    // part do not draw the craft onto the sub-stepped path: the stagings take the step they took). In id order.
    // A NASCENT PAIR A BLOW REACHES IN WHICH NOTHING STANDS DEEPER THAN THE DEPTH IS NO LONGER NASCENT: it is an ordinary
    // pair from this tick, as it would be had the two been clear once (`clearNascent`). What its exemption was for - two
    // pieces that part where they were joined - is over, and a load the blow drives through one into the other could
    // press a nascent pair past the band and have it dropped as born there (`bornIn`, src/sim/contact/pass.ts); an
    // ordinary pair sinks under it and comes out again. A pair born deeper in each other (a bell in its interstage)
    // stays nascent and is looked at in every sub-step of the tick.
    if (idle !== null) {
      const blow = new Map<Rec, number>();
      for (const [a, b] of pairs) {
        const c = motionBound(a.vessel, b.vessel);
        if (!(c <= (blow.get(a) ?? 0))) blow.set(a, c);
        if (!(c <= (blow.get(b) ?? 0))) blow.set(b, c);
      }
      const lever = BLOW_LEVER * (1 + this.deps.rules.contact.restitution) * PHYSICS_DT;
      let grew = false;
      for (const [a, b] of idle) {
        const reach = lever * Math.max(blow.get(a) ?? 0, blow.get(b) ?? 0);
        if (reach < depth) continue;
        const apart = v3.dist(a.vessel.r, b.vessel.r) - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius;
        if (apart > reach + motionBound(a.vessel, b.vessel) * PHYSICS_DT) continue;
        if (vesselClearance(a.vessel, b.vessel) >= -depth) {
          this.nascentPairs = this.nascentPairs.filter((p) => !(p.a === a.vessel.id && p.b === b.vessel.id));
          if (this.pass.regime(a, b, this.tick) !== 'contact') continue;
        } else this.pass.nascent(a.vessel.id, b.vessel.id, this.tick, depth);
        pairs.push([a, b]);
        grew = true;
      }
      if (grew) pairs.sort((p, q) => this.active.indexOf(p[0]) - this.active.indexOf(q[0]) || this.active.indexOf(p[1]) - this.active.indexOf(q[1]));
    }
    // Connected components over the pairs, each in id order.
    const root = new Map<Rec, Rec>();
    const find = (r: Rec): Rec => {
      let x = r;
      while (root.get(x) !== undefined && root.get(x) !== x) x = root.get(x)!;
      return x;
    };
    for (const [a, b] of pairs) {
      if (!root.has(a)) root.set(a, a);
      if (!root.has(b)) root.set(b, b);
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) root.set(byId(ra.vessel.id, rb.vessel.id) < 0 ? rb : ra, byId(ra.vessel.id, rb.vessel.id) < 0 ? ra : rb);
    }
    const groups = new Map<Rec, Rec[]>() as Map<Rec, Rec[]> & { pairs: [Rec, Rec][] };
    const byRoot = new Map<Rec, Rec[]>();
    for (const rec of this.active) {
      if (!root.has(rec)) continue;
      const r = find(rec);
      let g = byRoot.get(r);
      if (!g) byRoot.set(r, (g = []));
      g.push(rec);
      groups.set(rec, g);
    }
    groups.pairs = pairs;
    return groups;
  }

  /**
   * A CONTACT WAKES A SLEEPER (request contact-docking-23 B, the lead's rule; until it nothing in the island woke a held craft
   * by a contact, and a held craft took nothing from one - a second lander coming down on a sleeping lander's legs broke
   * ITSELF while the sleeper stayed whole and asleep, a craft hitting scenery). A member ASLEEP (`hold` 'asleep') in the
   * contact regime with an AWAKE one (`hold` null) WAKES AT THIS TICK, BEFORE THE PAIR IS SOLVED - so both take the response
   * and the crash law judges both by the whole speed each meets - when the contact WOULD ACT ON IT ABOVE THE REST RULE's OWN
   * THRESHOLD: the speed the contact can give the sleeper, (1 + the rules' restitution) times the fastest closing of the two
   * within the tick (`PairPass.closing`: of every pair of their pieces that can touch in the tick, its two points along its
   * own normal) times the awake member's share of the two masses, above `SLEEP_SPEED` (the ground speed the rest rule lets a
   * craft at rest have). WHAT RESTS ON A SLEEPER below it (a settled piece, a neighbour leaning on it, one drifting into it
   * slowly, a light piece against a heavy craft) does not wake it; a pair the pass takes by its pieces (a nascent pair) or
   * in soft capture is not looked at; a member held otherwise (in its clamps) is not woken. A threshold the server decides (a
   * predicting island solves no contact): the wake is told AT ITS TICK, as the sleep is (`toldAtTick`: the member whole at
   * the step's end), and the step that follows the decision integrates it with the pair.
   */
  private wakeByContact(a: Rec, b: Rec): void {
    const asleepA = a.vessel.hold === 'asleep';
    if (asleepA === (b.vessel.hold === 'asleep')) return;
    const sleeper = asleepA ? a : b;
    const other = asleepA ? b : a;
    if (other.vessel.hold !== null) return;
    const ms = sleeper.vessel.mp.mass;
    const mo = other.vessel.mp.mass;
    if (!(ms > 0) || !(mo > 0)) return;
    const closing = this.pass.closing(a, b);
    if (!((1 + this.deps.rules.contact.restitution) * closing * (mo / (ms + mo)) > SLEEP_SPEED)) return;
    this.supportGone(sleeper);
    this.wakeNow(sleeper);
  }

  /** Wake a member asleep; told at the end of the step (`toldAtTick`). */
  private wakeNow(rec: Rec): void {
    const v = rec.vessel;
    v.hold = null;
    v.anchor = null;
    v.restTimer = 0;
    if (this.recordOps && this.mode === 'authoritative') {
      const had = this.outcomes.get(rec);
      this.outcomes.set(rec, had ? OUTCOME_ORDER.filter((o) => had.includes(o) || o === 'awake') : ['awake']);
      this.toldAtTick.add(rec);
    }
  }

  /** Sleepers whose support has gone, to be woken at the end of the step under way. Empty between steps. */
  private readonly leaning = new Set<Rec>();

  /**
   * WHAT RESTS ON A SUPPORT WAKES WITH IT: a held member that wakes, leaves or loses parts no longer carries the sleepers on
   * it, or beside it leaning on it, and those on them. (A sleeper is fixed to the body: left asleep it would hang in the air,
   * or hold down what has woken under it.) Decided as the members touch now; they wake when every member has finished the
   * step, so the next one finds them in contact. The server's alone, as every wake by a contact.
   */
  private supportGone(rec: Rec): void {
    if (this.mode !== 'authoritative' || this.hook !== this.pass || rec.vessel.parts.length === 0) return;
    const v = rec.vessel;
    for (const other of this.active) {
      const o = other.vessel;
      if (other === rec || o.hold !== 'asleep' || this.leaning.has(other)) continue;
      const limit = SUPPORT_GAP;
      if (v3.dist(v.r, o.r) > collidersOf(v).radius + collidersOf(o).radius + limit) continue;
      const near = vesselDistance(v, o, limit);
      if (near === null || v3.dot(near.normal, v3.normalize(o.r)) < -SUPPORT_LEAN) continue;
      this.leaning.add(other);
      this.supportGone(other);
    }
  }

  private wakeLeaning(): void {
    if (this.leaning.size === 0) return;
    for (const rec of this.active) if (this.leaning.has(rec) && !rec.removed && rec.vessel.hold === 'asleep') this.wakeNow(rec);
    this.leaning.clear();
  }

  /**
   * WHO OF A GROUP FALLS ASLEEP: each member that has been at rest for the sleep time, if what it rests on is held or falls
   * asleep with it. So a pile comes to rest from the ground up, or all at once, and nothing sleeps on what still moves.
   */
  private restGroup(group: Rec[], pres: readonly PreStep[], dt: number): void {
    const tired = new Set<Rec>();
    for (const rec of group) {
      const v = rec.vessel;
      if (v.hold === null && v.restTimer >= SLEEP_TIME && !v.destroyed && v.parts.length > 0) tired.add(rec);
    }
    if (tired.size === 0) return;
    const loads = this.pass.solved(this.tick).filter((p) => p.load > 0);
    for (let fewer = true; fewer; ) {
      fewer = false;
      for (const p of loads) {
        const a = this.byVesselId.get(p.a);
        const b = this.byVesselId.get(p.b);
        if (!a || !b || a.vessel.hold !== null || b.vessel.hold !== null || tired.has(a) === tired.has(b)) continue;
        // The share of the load that is weight, from a up to b.
        const press = { x: p.press[0], y: p.press[1], z: p.press[2] };
        const lift = v3.dot(press, v3.normalize(a.vessel.r)) / Math.max(v3.len(press), Number.MIN_VALUE);
        if (lift > -SUPPORT_LEAN && tired.has(b)) fewer = tired.delete(b) || fewer;
        if (lift < SUPPORT_LEAN && tired.has(a)) fewer = tired.delete(a) || fewer;
      }
    }
    for (let k = 0; k < group.length; k++) if (tired.has(group[k]!)) fallAsleep(group[k]!.vessel, pres[k]!.env, dt);
  }

  /**
   * One step of a group in the contact regime: every vessel takes the sub-stepped path, and the sub-steps of
   * all of them advance together, with the pair pass between the force evaluation and the integration.
   */
  private stepGroup(group: Rec[], pairs: [Rec, Rec][], ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
    if (this.recordOps && this.mode === 'authoritative' && this.hook === this.pass) this.contactGroups.push(group);
    const pres = group.map((rec) => {
      // A member of a pair in the contact regime is integrated, whatever else holds.
      if (rec.vessel.hold === null) rec.forceIntegrate = true;
      return this.preStep(rec, ut0);
    });
    const runs: (SubstepRun | null)[] = group.map(() => null);
    const results: StepResult[] = [];
    // The part list each vessel has while the pass looks at it: an impact names its parts by their index in it (`collide`).
    const lists: Vessel['parts'][] = group.map((rec) => rec.vessel.parts);
    // WHAT A REPLICA HOLDS OF A MEMBER THAT ENTERS A CONTACT is the member as it stands now, before this step, stepped
    // alone from here (`compactOutcomes`): with it the first touch can be told in the state-only form.
    // (A member HELD ON THE BODY too: a replica holds it as it stands, and when the contact breaks it the replica's copy
    // is what its `destroy` is applied to, and where its explosion pushes the others from: `followOps`.)
    if (this.following()) {
      for (const rec of group) if (!this.shadows.has(rec) && !this.outcomes.has(rec)) this.shadowFrom(rec, encodeMember(this, rec));
    }
    // A group in free fall takes the second-order sub-step (`StepOptions.pairFree`): no vessel of it is held on the
    // body, and none is within reach of the ground by its own probes (the lowest probe's clearance at its last step:
    // a pile of wreckage on a pad is the ground's regime as much as a piece on a landed craft).
    const pairFree = group.every((rec) => rec.vessel.hold === null && !(rec.vessel.groundClearance < 10 + 2 * structureOf(rec.vessel).boundingRadius));
    const indexed: [number, number][] = [];
    for (const [a, b] of pairs) if (group.includes(a)) indexed.push([group.indexOf(a), group.indexOf(b)]);
    const lockstep = (): void => {
      let count = 0;
      for (const run of runs) if (run) count = run.count;
      for (let i = 0; i < count; i++) {
        for (const run of runs) if (run) substepForces(run, i);
        this.hook.solve({ members: group, runs, pairs: indexed }, this.tick, i);
        for (const run of runs) if (run) substepIntegrate(run, i);
      }
    };
    // Each vessel's step is entered in turn and stays open while the others enter theirs; the sub-steps of
    // all run inside the innermost, and every step then finishes with its own vessel.
    const enter = (k: number): void => {
      if (k === group.length) {
        lockstep();
        return;
      }
      const rec = group[k]!;
      let entered = false;
      results[k] = stepVessel(
        rec.vessel,
        pres[k]!.env,
        this.controlsOf(rec),
        dt,
        this.stepOptions({
          pairContact: true,
          pairFree,
          groupRest: true,
          lockstep: (run) => {
            entered = true;
            runs[k] = run;
            lists[k] = rec.vessel.parts.slice();
            enter(k + 1);
          },
        }),
      );
      // A vessel that did not come to its sub-steps (held on the body, or gone): the others go on without it.
      if (!entered) enter(k + 1);
    };
    // (A vessel that does not come to its sub-steps is looked at as it stands before its step.)
    for (let k = 0; k < group.length; k++) lists[k] = group[k]!.vessel.parts.slice();
    enter(0);
    if (this.mode === 'authoritative') this.restGroup(group, pres, dt);
    // What the tick's impacts destroy and break, decided when every vessel of the group has finished its step and
    // made on the vessels before their steps are closed: the parts, the pieces and the operations are the step's.
    const collided = this.hook === this.pass && this.mode === 'authoritative' ? this.collide(group, pairs, results, lists, utNew) : null;
    let incomplete = false;
    for (let k = 0; k < group.length; k++) if (this.postStep(group[k]!, pres[k]!, results[k]!, ut0, utNew, dt, born)) incomplete = true;
    if (collided !== null) this.afterCollisions(collided);
    return incomplete;
  }

  /**
   * The damage of the tick's collisions (src/sim/contact/damage.ts): for every pair of the
   * group with impacts, in the island's pair order, what the rules destroy and break is made on the two vessels
   * through their own steps' collectors, so that the events, the new vessels and the operations (`destroy` with
   * the cause 'collision', `split` for broken joints) leave with the step like every other structural change.
   * Both parties get one `collision` event with the same numbers; a pair that goes on striking and breaks nothing gets one
   * an interval (`PairPass.tells`). Returns what is left to do once the pieces
   * are members: parts of cut-off pieces to destroy, fragments beyond the rules' count, the vessels whose state
   * a replica is sent whole.
   *
   * EVERY PLAN OF THE TICK IS MADE ON THE TICK'S STATE, THEN EACH VESSEL IS CHANGED ONCE (the review of 791e4a8d,
   * findings 1 and 2). An impact names its two parts by their index in the part list the pass looked at
   * (`lists`); a plan names parts by index too. Until this rule each pair's plan was applied before the next
   * pair's was made: a vessel in two pairs in one tick had its second plan made and applied on a list the first
   * had rebuilt - the tolerance, the mass and the destruction were those of whatever part stood at the index
   * then (a port nothing touched fell for the core beside it). So:
   *  1. every pair's plan is made first, in the island's pair order, on the vessels as the tick left them (an
   *     impact on a part the vessel's own step has shed or destroyed since the pass looked destroys nothing:
   *     it is no longer this vessel's part);
   *  2. what the plans of ALL its pairs destroy and cut of one vessel is one list (a joint is cut when any of
   *     its pairs' accelerations breaks it and neither of its two parts is destroyed), applied ONCE, when the
   *     first pair that names the vessel is reached in the pair order (its new vessels count among that pair's
   *     fragments);
   *  3. a part is named, from the plan to its end, by WHAT DOES NOT MOVE (`applyPlan`): what a `collision` event
   *     says was destroyed IS destroyed, in whichever piece the same tick's cuts left it.
   */
  private collide(group: Rec[], pairs: [Rec, Rec][], results: StepResult[], lists: readonly Vessel['parts'][], ut: number): Collided | null {
    const cap = this.deps.rules.contact.maxFragmentsPerCollision;
    interface Planned {
      a: Rec;
      b: Rec;
      idA: string;
      idB: string;
      plan: CollisionPlan;
      relSpeed: number;
      /** The fastest meeting of the tick's impacts. */
      meet: number;
      destroyed: string[];
      twoOwners: boolean;
    }
    const planned: Planned[] = [];
    const share = new Map<Rec, { k: number; destroy: Set<number>; cut: Set<number>; crew: Set<number>; done: boolean }>();
    // The parts of an impact, by their index in the vessel as it stands now (-1: no longer a part of it).
    const now = (k: number, v: Vessel, i: number): number => {
      const was = lists[k]!;
      return was[i] === v.parts[i] ? i : was[i] === undefined ? -1 : v.parts.indexOf(was[i]!);
    };
    for (const [a, b] of pairs) {
      const ia = group.indexOf(a);
      const ib = group.indexOf(b);
      if (ia < 0 || ib < 0) continue;
      const va = a.vessel;
      const vb = b.vessel;
      const hits = this.pass.take(va.id, vb.id);
      if (hits === null || hits.impacts.length === 0) continue;
      if (va.destroyed || vb.destroyed || va.parts.length === 0 || vb.parts.length === 0) continue;
      for (const im of hits.impacts) {
        im.partA = now(ia, va, im.partA);
        im.partB = now(ib, vb, im.partB);
      }
      const plan = planCollision(this.deps.rules, va, vb, hits);
      planned.push({ a, b, idA: va.id, idB: vb.id, plan, relSpeed: hits.relSpeed, meet: Math.max(...hits.impacts.map((i) => i.speed)), destroyed: plan.destroyA.map((i) => partKeyOf(va, i)).concat(plan.destroyB.map((i) => partKeyOf(vb, i))), twoOwners: ownersOf(va) !== ownersOf(vb) });
      for (const [rec, k, destroy, cut, crew] of [[a, ia, plan.destroyA, plan.cutA, plan.crewA], [b, ib, plan.destroyB, plan.cutB, plan.crewB]] as const) {
        let s = share.get(rec);
        if (!s) share.set(rec, (s = { k, destroy: new Set(), cut: new Set(), crew: new Set(), done: false }));
        for (const i of destroy) s.destroy.add(i);
        for (const i of cut) s.cut.add(i);
        for (const i of crew) s.crew.add(i);
      }
    }
    if (planned.length === 0) return null;
    const out: Collided = { later: new Map(), whole: [] };
    for (const p of planned) {
      const made: Vessel[] = [];
      for (const rec of [p.a, p.b]) {
        const s = share.get(rec)!;
        if (s.done) continue;
        s.done = true;
        const v = rec.vessel;
        const destroy = [...s.destroy].sort((x, y) => x - y);
        const cut = [...s.cut].filter((i) => !s.destroy.has(i) && !s.destroy.has(v.parts[i]!.parent)).sort((x, y) => x - y);
        const crew = [...s.crew].filter((i) => !s.destroy.has(i)).sort((x, y) => x - y);
        this.applyPlan(v, atStepEnd(results[s.k] as StepContext, ut), destroy, cut, crew, out.later, made);
      }
      for (const v of made) this.late.add(v);
      if (made.length > cap) {
        // At most `maxFragmentsPerCollision` new vessels: the heaviest stay (ties by id), the rest become effects.
        for (const v of made) if (v.parts.length > 0 && !(v.mp.mass > 0)) computeMassProps(v);
        const order = made.slice().sort((x, y) => y.mp.mass - x.mp.mass || byId(x.id, y.id));
        for (const v of order.slice(cap)) out.later.set(v, v.parts.map((_, i) => i));
      }
      const told = this.pass.tells(p.idA, p.idB, this.tick, p.meet);
      if (told || p.plan.regime !== 'contact') {
        this.report.events.push({ type: 'collision', ut, vesselId: p.idA, otherVesselId: p.idB, relSpeed: p.relSpeed, partsDestroyed: p.destroyed });
        this.report.events.push({ type: 'collision', ut, vesselId: p.idB, otherVesselId: p.idA, relSpeed: p.relSpeed, partsDestroyed: p.destroyed.slice() });
      }
      if (p.plan.regime !== 'contact') {
        out.whole.push(p.a, p.b);
        // Destructive between two owners: the host commits it at once.
        if (p.twoOwners) this.report.flushNow = true;
      }
    }
    return out;
  }

  /**
   * Break the joints and destroy the parts the tick's collision plans name on one vessel, inside its step. Parts
   * that left with a cut-off piece are destroyed when the piece is a member (`later`). A PART IS NAMED BY WHAT
   * DOES NOT MOVE: its instance id and the craft it was of before the cut (`findPartOfLineage`) - the piece that
   * takes it away is a new craft, and its part KEY there is another (by the key the part was looked for and
   * not found, and flew on whole in the piece while both players were told it was destroyed).
   */
  private applyPlan(v: Vessel, ctx: StepContext, destroy: readonly number[], cut: readonly number[], crew: readonly number[], later: Map<Vessel, number[]>, made: Vessel[]): void {
    if (crew.length > 0) {
      // The crews the blow takes (the plan's `crewA` / `crewB`: the crew's rule 3), on the vessel as the plan saw it.
      for (const i of crew) for (const m of v.parts[i]!.modules) if (m.type === 'command' && m.crew > 0) m.crewAlive = false;
      v.crewAlive = crewAliveOf(v.parts);
      ctx.events.push({ type: 'crewLost', ut: ctx.ut, vesselId: v.id, cause: 'Collision' });
    }
    if (destroy.length === 0 && cut.length === 0) return;
    const own = this.byVesselId.get(v.id);
    if (own !== undefined && v.hold !== null) this.supportGone(own);
    const before = ctx.spawned.length;
    const names = destroy.map((i) => ({ craftId: v.crafts[v.parts[i]!.craft]!.craftId, instanceId: v.parts[i]!.instanceId }));
    const on = (x: Vessel): number[] => names.map((n) => findPartOfLineage(x, n.craftId, n.instanceId)).filter((i) => i >= 0).sort((p, q) => p - q);
    let pieces: Vessel[] = [];
    if (cut.length > 0) {
      const held = v.hold;
      for (const i of cut) ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: v.id, partId: eventPartId(v, v.parts[i]!) });
      pieces = separateVessel(v, cut, [], ctx);
      for (const x of [v, ...pieces]) releaseHold(x, held);
    }
    if (names.length > 0) {
      // (The pieces first: destroying parts of the vessel may make more of them, which hold none of the named parts.)
      for (const piece of pieces) {
        const there = on(piece);
        if (there.length > 0) later.set(piece, there);
      }
      const own = on(v);
      if (own.length > 0) destroyParts(v, own, 'collision', ctx);
    }
    for (let k = before; k < ctx.spawned.length; k++) made.push(ctx.spawned[k]!);
  }

  private afterCollisions(c: Collided): void {
    for (const [vessel, parts] of c.later) {
      const rec = this.byVesselId.get(vessel.id);
      if (rec && !rec.removed && rec.vessel === vessel) this.destroyMember(rec, parts);
    }
    // Both vessels of a destructive collision are sent whole at the control tick: a replica that held them at their limits has their states from there.
    if (this.recordOps) for (const rec of c.whole) if (!rec.removed && !this.outcomes.has(rec)) this.outcomes.set(rec, []);
  }

  /** Destroy parts of a member inside the step under way (cause 'collision'): events, pieces, the operation stamped with the step's end. */
  private destroyMember(rec: Rec, parts: readonly number[]): void {
    const v = rec.vessel;
    const ctx: StepContext = { ut: utOfTick(this.tick + 1), env: this.envAt(rec, this.ut), instant: false, events: [], spawned: [] };
    if (this.recordOps) ctx.records = [];
    const idBefore = v.id;
    if (v.hold !== null) this.supportGone(rec);
    destroyParts(v, parts, 'collision', ctx);
    this.issue(rec, idBefore, ctx.spawned, ctx.events, ctx.records);
    for (const e of ctx.events) this.report.events.push(e);
    if (ctx.records) this.reportRecords(rec, ctx.records);
    const pieces: Rec[] = [];
    for (const s of ctx.spawned) {
      // (Made when the step was over: at the new tick, not stepped in this one.)
      const child = this.adopt(s, rec);
      child.bornTick = this.tick + 1;
      if (this.recordOps && !this.outcomes.has(child)) this.outcomes.set(child, []);
      pieces.push(child);
    }
    // A seat goes with its craft (`reseat`), before a vessel that is gone departs.
    if (pieces.length > 0 && this.seats.size > 0) this.reseat(rec, pieces, null);
    this.queueBlast(rec, ctx.events, ctx.spawned);
    if (v.destroyed || v.parts.length === 0) this.depart(rec, 'impact', utOfTick(this.tick + 1));
    else {
      this.afterStructureChange(rec);
      if (this.recordOps && !this.outcomes.has(rec)) this.outcomes.set(rec, ['partDestroyed']);
    }
  }

  /**
   * Break joints of a member outside its own step (a blast from another vessel): the pieces become members,
   * the operation is the island's (`split`), stamped with the end of the step under way, or with the tick
   * when no step is.
   */
  private breakJoints(rec: Rec, cut: readonly number[], inStep: boolean): void {
    const v = rec.vessel;
    const ctx: StepContext = { ut: inStep ? utOfTick(this.tick + 1) : this.ut, env: this.envAt(rec, this.ut), instant: false, events: [], spawned: [] };
    if (this.recordOps) ctx.records = [];
    const held = v.hold;
    for (const i of cut) ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: v.id, partId: eventPartId(v, v.parts[i]!) });
    const idBefore = v.id;
    if (held !== null) this.supportGone(rec);
    const pieces = separateVessel(v, cut, [], ctx);
    this.issue(rec, idBefore, pieces, ctx.events, ctx.records);
    for (const x of [v, ...pieces]) releaseHold(x, held);
    for (const e of ctx.events) this.report.events.push(e);
    if (ctx.records) {
      for (const r of ctx.records) {
        const applied: AppliedOp = { tick: inStep ? this.tick + 1 : this.tick, vesselId: r.vesselId, body: opFromRecord(r, rec.slot), checksum: checksumOfVessel(v) };
        this.pushOp(applied);
        if (inStep && this.following()) this.opSource.set(applied, rec);
      }
    }
    const whole = inStep && this.recordOps;
    const adopted: Rec[] = [];
    for (const s of ctx.spawned) {
      const child = this.adopt(s, rec);
      // (The blasts of a step are made when every member has been stepped: the pieces are of the new tick.)
      if (inStep) child.bornTick = this.tick + 1;
      if (whole && !this.outcomes.has(child)) this.outcomes.set(child, []);
      adopted.push(child);
    }
    // A seat goes with its craft (`reseat`).
    if (adopted.length > 0 && this.seats.size > 0) this.reseat(rec, adopted, null);
    this.afterStructureChange(rec);
    if (!inStep) this.wakeLeaning();
    if (whole) this.outcomes.set(rec, OUTCOME_ORDER.filter((o) => o === 'jointBroken' || (this.outcomes.get(rec) ?? []).includes(o)));
  }

  /**
   * An explosion reaches the other vessels of the island:
   * each `explosion` event among `events` (made by `source`'s parts; the pieces of `source` were pushed
   * where the parts were destroyed) gives every other free member the share of its impulse that the member's
   * presented area cuts out of the sphere at its distance, capped like a piece's, when that changes its
   * velocity by at least the reach threshold. Members in slot order; a member on a conic leaves it. The
   * velocity change, taken over the nominal impact time, is an acceleration: every joint of the member that is
   * weaker breaks (the rule of a collision's joints). The blasts of a step are made when every member has been
   * stepped (`queueBlast`): on states of the new tick, in the order their explosions happened.
   *
   * WHO MAKES IT. The authoritative island: for the explosions of a step when the step is over; for those of an
   * applied `destroy` (a destruct) at once. A REPLICA: when it applies a `destroy` it was sent, from the state it
   * applies it to. That is the state the server's blast acted on (a step's operations are stamped with the
   * tick the step ended at, and the server's blast is made on the states of that tick), so the push is the
   * same and the replica has it at the stamp, not three ticks later. Where it is not the same (two explosions
   * in one step: the server's first blast meets the pieces of the second break-up, the replica's the vessel
   * still whole; a member the replica held elsewhere) the members a step's blast moved are sent whole at the
   * control tick like every member with a threshold outcome. Whether a JOINT breaks is the authoritative
   * island's to say: its `split` follows the `destroy` in the report, and a replica takes it from there.
   */
  private blast(source: Rec, events: readonly SimEvent[], pieces: readonly Vessel[], inStep: boolean): void {
    if (inStep && this.mode !== 'authoritative') return;
    for (const ev of events) {
      if (ev.type !== 'explosion') continue;
      const impulse = (ev.energy / EXPLOSION_ENERGY_PER_KG) * this.deps.rules.contact.explosionImpulsePerKg;
      for (const other of this.recs.slice()) {
        const v = other.vessel;
        if (other === source || other.removed || v.hold !== null || v.destroyed || v.parts.length === 0 || pieces.includes(v)) continue;
        this.fresh(other);
        if (!(v.mp.mass > 0)) computeMassProps(v);
        if (!(v.mp.mass > 0)) continue;
        const area = presentedArea(v);
        const com = v3.add(v.r, quat.rotate(v.q, v.mp.com));
        const d = v3.sub(com, ev.posRoot);
        const l = v3.len(d);
        const dist = Math.max(l, Math.sqrt(area / Math.PI));
        const push = Math.min((impulse * area) / (4 * Math.PI * dist * dist), EXPLOSION_MAX_DELTA_V * v.mp.mass);
        if (push < this.tuning.explosionReachMinDeltaV * v.mp.mass) continue;
        const dir = l > 1e-6 ? v3.scale(d, 1 / l) : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
        if (inStep && this.following()) {
          // WHAT A REPLICA HOLDS OF A MEMBER A BLAST REACHES is the member as it stands here, at the end of its step and
          // before the push (nothing was due of it): its twin takes the replica's own blast when the step's operations
          // are followed (`followOps`), where the source is followed too.
          let list = this.pushedBy.get(source);
          if (!list) this.pushedBy.set(source, (list = []));
          list.push(other);
          if (!this.shadows.has(other) && !this.outcomes.has(other) && this.shadows.get(source)?.ok === true) {
            const s = this.shadowFrom(other, encodeMember(this, other));
            s.tick = this.tick + 1;
            s.moved = true;
            s.rec.vessel.age = (this.tick + 1 - other.bornTick) / TICKS_PER_SECOND;
          }
        }
        this.wake(other);
        if (other.mode === 'rails') this.leaveRails(other);
        other.coastTime = 0;
        applyImpulse(v, dir.x * push, dir.y * push, dir.z * push);
        // The push is a blow to its crew (the crew's rule 3, src/sim/dynamics/failure.ts): made wherever the push is, as the
        // push is - a pure function of the state it acts on.
        loseCrewToBlow(v, push / v.mp.mass, 'Impact', ev.ut, this.report.events);
        this.report.replan.push(v.id);
        if (inStep && this.recordOps && !this.outcomes.has(other)) this.outcomes.set(other, []);
        if (this.mode !== 'authoritative') continue;
        const g = push / v.mp.mass / this.tuning.impactTime / G0;
        const cut: number[] = [];
        for (let i = 0; i < v.parts.length; i++) if (v.parts[i]!.parent >= 0 && g > v.parts[i]!.def.joint.maxAccelG) cut.push(i);
        if (cut.length > 0) this.breakJoints(other, cut, inStep);
      }
    }
  }

  setNascent(pair: PairRef, on: boolean, origin: NascentOrigin = 'separation'): void {
    const p = orderedPair(pair.a, pair.b);
    this.nascentPairs = this.nascentPairs.filter((x) => !(x.a === p.a && x.b === p.b));
    if (on) this.nascentPairs.push({ ...p, origin });
    this.nascentPairs.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
  }

  /** A thin sender of the `clearing` input (`Island.setClearing`): applied at once where the island stands, as the call was. */
  setClearing(pair: ClearingPair | PairRef, on: boolean): void {
    this.applyNow({ kind: 'clearing', a: pair.a, b: pair.b, on, sinceTick: 'sinceTick' in pair ? pair.sinceTick : this.tick, tick: this.tick, accountId: ISLAND_CALL_ACCOUNT, seq: 0 });
  }

  /** The `clearing` input applied (`applyNow`): the pair made or taken away. */
  private clearPair(a: string, b: string, on: boolean, sinceTick: number): void {
    const p = orderedPair(a, b);
    this.clearingPairs = this.clearingPairs.filter((x) => !(x.a === p.a && x.b === p.b));
    if (on) this.clearingPairs.push({ ...p, sinceTick });
    this.clearingPairs.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
  }

  setCapture(constraint: CaptureConstraint | PairRef, on: boolean): void {
    const p = orderedPair(constraint.a, constraint.b);
    this.captures = this.captures.filter((x) => !(x.a === p.a && x.b === p.b));
    if (on && 'state' in constraint) {
      const swap = p.a !== constraint.a;
      this.captures.push({ a: p.a, b: p.b, aPort: swap ? constraint.bPort : constraint.aPort, bPort: swap ? constraint.aPort : constraint.bPort, state: constraint.state.slice(), clampTicks: constraint.clampTicks, ageTicks: constraint.ageTicks, dwellTicks: constraint.dwellTicks });
    }
    this.captures.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
  }

  // ------------------------------------------------------------------------------- periodic upkeep

  /**
   * A body without a surface: a member below the body's floor is destroyed, cause
   * 'overstress'. A threshold outcome: the authoritative mode produces it, the predict mode never does.
   */
  private checkFloor(): void {
    const def = this.frames.base(this.bodyId).def;
    if (this.mode !== 'authoritative' || floorAltitude(def) === null) return;
    const q = this.frames.orientAt(this.bodyId, this.ut);
    for (const rec of this.active.slice()) {
      if (rec.removed || !belowFloor(def, quat.rotateInv(q, this.posOf(rec, this.ut)))) continue;
      this.applyOp({ op: 'destroy', slot: rec.slot, parts: rec.vessel.parts.map((_, i) => i), cause: 'overstress' });
    }
  }

  /** Control-tick cadence, after the step: the floor of a body without a surface, the hand-over of an integrated anchor, the armed margins. */
  private upkeep(): void {
    this.checkFloor();
    this.checkSoiIntegrated();
    this.checkReference();
    // The two budgets of a wreck (the server's alone: a replica is sent each weld): the step's pairs in contact first
    // (what TOUCHES is welded, `weldTouching`), then the members (what is near, `mergeFragments`).
    if (this.mode === 'authoritative') {
      if (this.hook === this.pass) this.weldTouching();
      if (this.recs.length > this.deps.rules.docking.islandVesselBudget) this.mergeFragments();
    }
    this.refreshMargins();
    // A predicting island judges its pairs on states the server may still correct at this tick: it keeps what it had
    // (`settleNascent`), and what the server's operations of the tick bring, an empty list's included.
    this.nascentBefore = this.mode === 'predict' ? { tick: this.tick, pairs: this.nascentPairs.slice(), born: [] } : null;
    this.clearNascent();
    this.watchThresholds();
  }

  // -------------------------------------------------------------------------------- fragment merging

  weldable(vesselId: string): boolean {
    const rec = this.byVesselId.get(vesselId);
    return rec !== undefined && this.mergeable(rec);
  }

  /**
   * The member may be welded into another, or take another (`Island.weldable` has the rule; a protected member does
   * neither): DEBRIS (`debris`) that is no admitted copy, or a copy THE DIRECTORY HAS COMMITTED (reservation 'committed',
   * request contact-docking-5: a copy that is 'none' is a passive vessel's, whose parts are the directory's row).
   */
  private mergeable(rec: Rec): boolean {
    return this.debris(rec) && (rec.admittedFromHead === null || rec.reservation === 'committed');
  }

  /**
   * A PIECE OF DEBRIS as the outcomes judge one (the debris tolerances: `contactDue`, `contactTolerance`, the follow of a
   * piece that left a contact) and as the weld rule starts from: a piece nobody flies, sits in, attends, reserves or
   * protects. An unreserved copy ('none') and a committed one ('committed') are debris here alike.
   */
  /** A PIECE OF DEBRIS by what it is (one craft that left another, nothing of it commands; free and whole), whoever attends or protects it: what the protection cap counts. */
  private pieceOfDebris(rec: Rec): boolean {
    const v = rec.vessel;
    return v.hold === null && !v.destroyed && v.parts.length > 0 && v.crafts.length === 1 && v.crafts[0]!.parent !== null && isDebris(v);
  }

  private debris(rec: Rec): boolean {
    if (rec.removed || rec.attended || rec.pilot !== null || (rec.reservation !== 'none' && rec.reservation !== 'committed') || rec.protected) return false;
    const v = rec.vessel;
    if (v.hold !== null || v.destroyed || v.parts.length === 0 || v.crafts.length !== 1 || v.crafts[0]!.parent === null || !isDebris(v)) return false;
    for (const seat of this.seats.values()) if (seat.vesselId === v.id) return false;
    return true;
  }

  /**
   * FRAGMENT MERGING UNDER THE VESSEL BUDGET (`Island.weldable` has the rule; called at a control tick, above the
   * budget, on the states of that tick). Deterministic: the candidates in id order, the lightest first, the
   * nearest partner, ties by id. Each weld is made as a replica makes it, by the two operations it is sent: the
   * absorbed member is REMOVED and the other is REPLACED by the welded vessel in the vessel codec's bytes (so
   * the server holds what a replica that decodes those bytes holds, to the bit).
   */
  private mergeFragments(): void {
    let over = this.recs.length - this.deps.rules.docking.islandVesselBudget;
    const cand: Rec[] = [];
    for (const rec of this.active) if (this.mergeable(rec)) cand.push(rec);
    if (over <= 0 || cand.length < 2) return;
    const gone = new Set<Rec>();
    // Passes over the pieces that are left, lightest first, until the island is at its budget or a pass welds nothing
    // (a piece that took another in one pass is, as it is then, a piece of the next).
    for (let welded = true; welded && over > 0; ) {
      welded = false;
      const order = cand.filter((r) => !gone.has(r)).sort((a, b) => a.vessel.mp.mass - b.vessel.mp.mass || byId(a.vessel.id, b.vessel.id));
      for (const small of order) {
        if (over <= 0) break;
        if (gone.has(small) || small.vessel.mp.mass > this.tuning.fragmentMergeMass) continue;
        const reach = collidersOf(small.vessel).radius;
        let partner: Rec | null = null;
        let least = Infinity;
        for (const other of cand) {
          if (other === small || gone.has(other)) continue;
          const gap = v3.dist(small.vessel.r, other.vessel.r) - reach - collidersOf(other.vessel).radius;
          if (gap < least) {
            partner = other;
            least = gap;
          }
        }
        if (partner === null || least > this.tuning.fragmentMergeDistance) continue;
        // The heavier stays (equal mass: the lower id), as at a dock.
        const stays = partner.vessel.mp.mass > small.vessel.mp.mass || (partner.vessel.mp.mass === small.vessel.mp.mass && byId(partner.vessel.id, small.vessel.id) < 0) ? partner : small;
        const ends = stays === partner ? small : partner;
        this.weld(stays, ends, 'budget');
        gone.add(ends);
        over--;
        welded = true;
      }
    }
  }

  /**
   * THE COST BACKSTOP OF CONTACT (the lead's order of 2026-12-03; `Island.weldable` has the rule beside the vessel
   * budget's). What a wreck costs is its PAIRS IN CONTACT, not its members: 200 pieces 30 m apart are a step of a
   * millisecond, the same 200 in one pile forty. So, at a control tick, on the states of that tick: when the pass
   * solved more pairs of members in the step that ended here than the rules' `contactPairBudget`, pieces of debris
   * that TOUCH (the pass made a contact between the two in that step: at rest on each other, struck, sliding or
   * parting) are welded, one pair at a time, THE PAIR THAT IS SLOWEST AT ITS CONTACT FIRST (the speed of the two
   * pieces against each other at their deepest contact, as the tick's states have it: what a weld takes away; of
   * equal speeds the pair with the lighter piece, then the nearer pair, then by id), the lighter of the two into
   * the heavier (equal mass: the lower id stays), until the step's pairs, counted again with every weld (a weld
   * folds the absorbed piece's pairs into the staying one's), are no more than the budget or no pair that touches
   * may be welded. The vessel budget's limits of mass and distance do not apply: the two touch.
   *
   * MEMORYLESS: it reads the pass's record of the one step (`PairPass.solved`: made by the step from the state
   * before it, so an island decoded at any tick has the same) and the states of the tick. What may be welded is
   * `mergeable`, as under the vessel budget: never a piloted, attended or reserved member, a craft that was
   * launched as one, a member the host protects, a vessel held on the body, an admitted copy the directory has not
   * committed. The same weld (`weld`).
   */
  private weldTouching(): void {
    const budget = this.tuning.contactPairBudget;
    const solved = this.pass.solved(this.tick - 1);
    if (solved.length <= budget) return;
    // The step's pairs between members that are members still, the contact points as points of the frame (a weld
    // moves no part: a point stays the staying vessel's material point).
    interface Touch {
      a: Rec;
      b: Rec;
      /** The pass made a contact between the two; then the points of the deepest one. */
      touch: boolean;
      pa: Vec3;
      pb: Vec3;
    }
    let pairs: Touch[] = [];
    for (const p of solved) {
      const a = this.byVesselId.get(p.a);
      const b = this.byVesselId.get(p.b);
      if (!a || !b || a.removed || b.removed || a === b) continue;
      const pa = v3.add(a.vessel.r, quat.rotate(a.vessel.q, { x: p.pointA[0], y: p.pointA[1], z: p.pointA[2] }));
      const pb = v3.add(b.vessel.r, quat.rotate(b.vessel.q, { x: p.pointB[0], y: p.pointB[1], z: p.pointB[2] }));
      pairs.push({ a, b, touch: p.gap < Infinity, pa, pb });
    }
    /** The velocity of the material point of a vessel that stands at the frame's point `p`. */
    const velocityAt = (v: Vessel, p: Vec3): Vec3 => v3.add(v.v, quat.rotate(v.q, v3.cross(v.w, quat.rotateInv(v.q, v3.sub(p, v.r)))));
    while (pairs.length > budget) {
      let best: Touch | null = null;
      let bestSpeed = Infinity;
      let bestMass = Infinity;
      let bestGap = Infinity;
      for (const p of pairs) {
        if (!p.touch || !this.mergeable(p.a) || !this.mergeable(p.b)) continue;
        const va = p.a.vessel;
        const vb = p.b.vessel;
        const speed = v3.dist(velocityAt(vb, p.pb), velocityAt(va, p.pa));
        const mass = Math.min(va.mp.mass, vb.mp.mass);
        const gap = v3.dist(va.r, vb.r) - collidersOf(va).radius - collidersOf(vb).radius;
        // (The pairs are in the order the pass solved them, the island's pair order by id: of equals the first stays.)
        if (speed < bestSpeed || (speed === bestSpeed && (mass < bestMass || (mass === bestMass && gap < bestGap)))) {
          best = p;
          bestSpeed = speed;
          bestMass = mass;
          bestGap = gap;
        }
      }
      if (best === null) return;
      const { a, b } = best;
      const stays = a.vessel.mp.mass > b.vessel.mp.mass || (a.vessel.mp.mass === b.vessel.mp.mass && byId(a.vessel.id, b.vessel.id) < 0) ? a : b;
      const ends = stays === a ? b : a;
      this.weld(stays, ends, 'contact');
      // The pairs of the piece that ended are the staying one's: each pair of members once (of two that fold into
      // one, the one that touches; of two that touch, the first).
      const next: Touch[] = [];
      for (const p of pairs) {
        if (p.a === ends) p.a = stays;
        if (p.b === ends) p.b = stays;
        if (p.a === p.b) continue;
        const at = next.findIndex((x) => (x.a === p.a && x.b === p.b) || (x.a === p.b && x.b === p.a));
        if (at < 0) next.push(p);
        else if (p.touch && !next[at]!.touch) next[at] = p;
      }
      pairs = next;
    }
  }

  /** Weld the member `ends` into the member `stays`: the report's entry and event, and the two operations, executed here as on a replica. */
  private weld(stays: Rec, ends: Rec, rule: 'contact' | 'budget'): void {
    // On copies: the vessel that ends leaves the island as it was (its departure carries it), the one that stays
    // becomes what the blob decodes to.
    const welded = cloneVessel(stays.vessel);
    const absorbed = cloneVessel(ends.vessel);
    const mass = absorbed.mp.mass;
    const parts = absorbed.parts.length;
    const record = weldDebris(welded, absorbed);
    const bytes = encodeVesselBlob(this, welded);
    const endsId = ends.vessel.id;
    (this.report.merged ??= []).push({ vesselId: endsId, intoVesselId: stays.vessel.id, craftId: record.craftId, parent: record.parent, mass, parts, rule, renamed: record.renamed });
    this.report.events.push({ type: 'vesselRemoved', ut: this.ut, vesselId: endsId, reason: 'limit' });
    // (What a replica holds of either is no longer what the island follows: the welded vessel is told whole.)
    this.voidShadow(stays);
    this.voidShadow(ends);
    // (Reason 'removed': the object was not lost. Its `vesselRemoved` event is the one above, the server's.)
    executeIslandOp(this, { op: 'remove', slot: ends.slot, reason: 'removed' }, undefined);
    executeIslandOp(this, { op: 'replace', slot: stays.slot, vessel: { encoding: 'raw', rawLength: bytes.length, bytes } }, undefined);
  }

  /**
   * A replica's nascent pairs when the server's operations of a control tick arrive. The replica's own upkeep
   * of that tick judged the pairs on its own states (pieces a threshold made a step late, a member a blast
   * moved): a pair it let go there is put back, and the pairs are judged again on the states each operation
   * leaves. When the last operation of the tick has been applied the states are the server's, and so is the list.
   * A PAIR BORN OF AN OPERATION OF THE TICK (a division the server made by a contact the replica does not solve) is
   * kept with them from the operation that bore it to the tick's last: between two operations the states are of
   * neither side - one piece told by its outcome, its partner not yet - and a pair let go there is put back when the
   * partner is told (builder 23; breakupOutcomes seeds 5 and 6: a spent stage's engine born touching its interstage
   * was let go between the outcome of the one and that of the other, 0.29 m apart, where the server held both).
   */
  private settleNascent(): void {
    const had = this.nascentBefore;
    if (!this.applyingReported || had === null || had.tick !== this.tick) return;
    const key = (p: NascentPair): string => `${p.a}\n${p.b}`;
    // What came since the upkeep, in the order it came: kept by this record, not by a list a judgement has thinned.
    const known = new Set([...had.pairs, ...had.born].map(key));
    for (const p of this.nascentPairs) {
      if (known.has(key(p))) continue;
      had.born.push(p);
      known.add(key(p));
    }
    // In the order the list had: what it held before the upkeep, then what came since (of members that are still here).
    const here = (p: NascentPair): boolean => this.byVesselId.has(p.a) && this.byVesselId.has(p.b);
    this.nascentPairs = [...had.pairs.filter(here), ...had.born.filter(here)];
  }

  /**
   * The armed margin: free members closer to each other than `armedMarginBase +
   * armedClosingTime x closing speed`, between their bounding spheres, are integrated (Full tier). A
   * quiescent member that nobody attends, outside the margin of every other member and above the terrain
   * gate, is ARMED: not stepped, not placed, not looked at until an event of its conic or a test of its
   * margin that cannot be excluded (./armed.ts). The test itself is the swept test: a pair with an Armed
   * member is judged on the states of the test ticks (`claim.armedTestInterval`: the margin's closing term
   * covers the travel between two tests twenty times over); every other pair at every control tick.
   */
  refreshMargins(): void {
    const free: Rec[] = [];
    for (const rec of this.active) {
      rec.nearOther = false;
      if (rec.vessel.hold === null) free.push(rec);
    }
    // The pairs with an Armed member: a member inside a margin leaves the tier here, flagged like its neighbour.
    if (this.tick % this.armedTestTicks === 0) this.armedTier.proximity(this.tick);
    for (let i = 0; i < free.length; i++) {
      for (let j = i + 1; j < free.length; j++) {
        if (this.nearNow(free[i]!, free[j]!)) {
          free[i]!.nearOther = true;
          free[j]!.nearOther = true;
        }
      }
    }
    for (const rec of this.active.slice()) {
      if (rec.mode === 'rails' && !rec.attended && rec.pilot === null && !rec.nearOther && rec.orbit !== null && this.aboveGate(rec)) this.arm(rec);
    }
  }

  /** Pairs born overlapping stop ignoring each other once their bounding spheres are clear by the rules' clearance. */
  private clearNascent(): void {
    if (this.nascentPairs.length === 0) return;
    const clearance = this.deps.rules.contact.nascentClearance;
    this.nascentPairs = this.nascentPairs.filter((p) => {
      const a = this.rec(p.a);
      const b = this.rec(p.b);
      if (!a || !b) return false;
      this.fresh(a);
      this.fresh(b);
      // Clear bounding spheres settle it; inside them the colliders are asked. THE SPHERES ARE THE COLLIDERS' (the
      // radius about the VES origin of what can touch: `collidersOf`), not the structure's bounding radius: that one
      // does not hold a lander's legs when they are down (their collider is the cylinder about hinges and feet at
      // the current deployment), and a lander that left its adapter with the legs down was let go of while the
      // leg cylinder still stood in the adapter: the pass then moved the two apart at its correction speed, in a
      // flight the old host flew untouched (tests/unit/session/viewReference.test.ts, qa-leo after its second
      // staging: red from the pair pass's first commit until this).
      if (v3.dist(a.vessel.r, b.vessel.r) - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius >= clearance) return false;
      return vesselClearance(a.vessel, b.vessel) < clearance;
    });
  }

  private watchThresholds(): void {
    for (const rec of this.active) rec.thresholdWatch = rec.mode === 'integrated' && underThresholdWatch(rec.vessel);
    // A COLLISION AHEAD is a threshold too: two members whose bounding spheres meet within the
    // watch time (`time.watchGroundTime`, as a probe within that time of the ground), closing along their line of
    // centres faster than a contact can rest (`contact.restitutionMinSpeed`: a docking approach is slower and is not
    // watched). Both are flagged: what the contact destroys is the server's to say, of either.
    const within = this.deps.rules.time.watchGroundTime;
    const least = this.deps.rules.contact.restitutionMinSpeed;
    for (let i = 0; i < this.active.length; i++) {
      const a = this.active[i]!;
      for (let j = i + 1; j < this.active.length; j++) {
        const b = this.active[j]!;
        if ((a.thresholdWatch && b.thresholdWatch) || (a.vessel.hold !== null && b.vessel.hold !== null)) continue;
        const px = b.vessel.r.x - a.vessel.r.x;
        const py = b.vessel.r.y - a.vessel.r.y;
        const pz = b.vessel.r.z - a.vessel.r.z;
        const d = Math.sqrt(px * px + py * py + pz * pz);
        if (!(d > 0)) continue;
        const closing = -(px * (b.vessel.v.x - a.vessel.v.x) + py * (b.vessel.v.y - a.vessel.v.y) + pz * (b.vessel.v.z - a.vessel.v.z)) / d;
        if (!(closing > least)) continue;
        // (The radii last: most pairs are not closing.)
        if (d - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius > closing * within || this.exempt(a.vessel.id, b.vessel.id)) continue;
        a.thresholdWatch = true;
        b.thresholdWatch = true;
      }
    }
  }

  thresholdWatch(): boolean {
    for (const rec of this.active) if (rec.thresholdWatch) return true;
    return false;
  }

  // ------------------------------------------------------------------------------------- terrain

  hintImpact(vesselId: string, point: { bodyId: string; latitude: number; longitude: number } | null): void {
    // A body without terrain (the star, a giant) has no disc to load.
    if (point === null || !this.frames.base(point.bodyId).hasTerrain) {
      // The marker is gone: the disc that held an away body for it is given back (a home body's stays, as it did).
      const had = this.impactHints.get(vesselId);
      if (had && !this.frames.base(had.bodyId).home) this.policy.drop(`impact:${vesselId}`);
      this.impactHints.delete(vesselId);
      return;
    }
    // (A hint about a vessel that is no member is not kept: nothing would ever give its disc back.)
    if (!this.byVesselId.has(vesselId)) return;
    this.impactHints.set(vesselId, point);
    // (A hint: the simulation does not wait for it when the authority refuses it.)
    this.policy.track(`impact:${vesselId}`, point.bodyId, this.frames.info(point.bodyId).radius, dirFromLatLon(point.latitude, point.longitude), IMPACT_DISC_RADIUS, IMPACT_REFRESH_DISTANCE, false);
  }

  terrainPending(): Promise<void> | null {
    // What the members need now is asked for first (a member added, restored or moved since the last advance): a host that awaits this before every advance never makes one that is held.
    this.groundGate();
    return this.policy.pending();
  }

  terrainFinalUnder(vesselId: string): boolean {
    const rec = this.rec(vesselId);
    if (!rec || !this.frames.base(this.bodyId).hasTerrain) return true;
    return this.policy.isFinalAt(this.bodyId, quat.rotateInv(this.frames.orientAt(this.bodyId, this.ut), v3.normalize(this.posOf(rec, this.ut))));
  }

  /** Work done at tick boundaries on the control-tick cadence: the terrain regime of every member, the discs under them, collision warming. */
  terrainWork(): void {
    for (const rec of this.active) this.regimeOf(rec);
  }

  /**
   * THE REGIMES AT A LOOK, about an AWAY body, once the island has the ground its members need (`groundGate`:
   * before every step and rails advance, and when a host asks `terrainPending`). A member that is NOT in the
   * terrain regime is looked at at EVERY look: one that is created, put in, born or come down inside the regime
   * is in it AT ONCE, with the disc under it asked for, and not only from the next control tick (up to three
   * steps on data nobody asked for: on a lazy body that is the resident pyramid alone). A member that IS in the
   * regime stays in it until the work of a control tick finds it out of it (`terrainWork`); here its disc is
   * asked for again when the policy does not hold it (an island that was decoded has asked for nothing yet). A
   * host that awaits `terrainPending` before its next advance has the disc under every such member.
   * THE RULE READS THE MEMBER'S STATE AND NOTHING THE ISLAND REMEMBERS. It used to look only at the members
   * that "came since the last look", a memory `encode` does not write: an island decoded between a vessel's
   * coming and that look left it out of the regime until the next control tick, where the island that was
   * never encoded had it in. (About a home body the regimes are looked at where they
   * always were, on the control-tick cadence: nothing moves there.)
   */
  private regimeLook(): void {
    const base = this.frames.base(this.bodyId);
    if (!base.hasTerrain) return;
    for (const rec of this.active) {
      if (!rec.terrainRegime) this.regimeOf(rec);
      else if (this.policy.stateOf(`vessel:${rec.vessel.id}`) === null && this.memberHasGround(rec, this.ut)) {
        const r = this.posOf(rec, this.ut);
        this.policy.track(`vessel:${rec.vessel.id}`, this.bodyId, base.info.radius, quat.rotateInv(this.frames.orientAt(this.bodyId, this.ut), v3.normalize(r)), VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE);
      }
    }
  }

  /** The terrain regime of one member at the island's tick, the disc under it, and the warming of where a piloted one comes down. */
  private regimeOf(rec: Rec): void {
    const base = this.frames.base(this.bodyId);
    const terrain = this.deps.rules.terrain;
    const ut = this.ut;
    if (!base.hasTerrain) {
      rec.terrainRegime = false;
      return;
    }
    const v = rec.vessel;
    const r = this.posOf(rec, ut);
    const rl = v3.len(r);
    const alt = rl - base.info.radius;
    let regime = false;
    let radar = Infinity;
    let climbing = false;
    let dirFixed: Vec3 | null = null;
    // On an away body only a member that has its ground is ever in the regime: one that is not within reach of the
    // ground meets none (it is answered from the top of the range), and asks no surface.
    const grounded = base.home || this.memberHasGround(rec, ut);
    // The radar altitude at which the regime begins: the rules', or more where the real ground stands higher above
    // the stable surface this is measured on, at its band (`regimeAltitude`). Under which altitude the member is
    // looked at AT ALL is the body's own (the greatest anywhere on it: no place asks for more); whether it is in
    // the regime is decided below with the altitude under its own sub-point.
    const band = Math.max(0.3, 0.02 * Math.max(alt, 0));
    const regimeFrom = grounded ? regimeAltitude(base, terrain.requestRadarAltitude, band) : terrain.requestRadarAltitude;
    if (grounded && alt < Math.max(terrain.requestAltitude, base.top + regimeFrom + GROUND_GATE_MARGIN)) {
      dirFixed = quat.rotateInv(this.frames.orientAt(this.bodyId, ut), v3.scale(r, 1 / rl));
      if (v.hold !== null) {
        regime = true;
        radar = 0;
      } else {
        const vel = this.velOf(rec, ut);
        const sp = base.info.spin;
        const gx = vel.x - (sp.y * r.z - sp.z * r.y);
        const gy = vel.y - (sp.z * r.x - sp.x * r.z);
        const gz = vel.z - (sp.x * r.y - sp.y * r.x);
        const ground = Math.hypot(gx, gy, gz);
        climbing = (gx * r.x + gy * r.y + gz * r.z) / rl > PREWARM_CLIMB_SPEED;
        // The regime is a function of the member's state: the altitude is taken above the stable surface (it does not
        // depend on the terrain cache), and it is the altitude at which the read-outs go over to the step's surface.
        let surface = stableHeight(this.deps.terrain, this.bodyId, dirFixed, band);
        if (base.def.ocean) surface = Math.max(surface, base.seaLevel);
        radar = alt - surface;
        // THE TRIGGER BY PLACE: the bound of the ground above the stable surface at the member's own sub-point (the
        // authority's `stableSurfaceBoundAt`, continuous in the direction), on every body, the home bodies included.
        regime = radar < regimeAltitude(base, terrain.requestRadarAltitude, band, dirFixed) || (alt < terrain.requestAltitude && ground < terrain.requestSpeed);
      }
    }
    rec.terrainRegime = regime;
    // Every member in the regime has its disc, commanded or not: what its step meets there is complete data.
    if (regime && dirFixed) {
      this.policy.track(`vessel:${v.id}`, this.bodyId, base.info.radius, dirFixed, VESSEL_DISC_RADIUS, VESSEL_REFRESH_DISTANCE);
    } else if (!base.home) {
      // Out of the regime on an away body: the disc is given back (it holds the body; a home body's stays until the vessel is gone, as it did).
      this.policy.drop(`vessel:${v.id}`);
    }
    // (A member that climbs is not coming down: nothing is warmed under a launch. The warming is a cache of heights
    // the step makes itself where it meets the ground cold: what a contact answers does not depend on it.)
    if (this.seatFor(rec) && regime && dirFixed && v.hold === null && !climbing && radar < PREWARM_RADAR_ALTITUDE) {
      this.deps.terrain.prewarmCollision(this.bodyId, this.touchdownPoint(rec, dirFixed, radar), Math.min(40, 12 + 0.02 * radar), PREWARM_BUDGET);
    }
  }

  /** Body-fixed direction of where a member is heading for the ground (short ballistic look-ahead). */
  private touchdownPoint(rec: Rec, dirFixed: Vec3, radar: number): Vec3 {
    const base = this.frames.base(this.bodyId);
    const r = this.posOf(rec, this.ut);
    const sp = base.info.spin;
    const g = v3.sub(this.velOf(rec, this.ut), v3.cross(sp, r));
    const up = v3.normalize(r);
    const vz = v3.dot(g, up);
    const horiz = v3.reject(g, up);
    const t = vz < -0.5 ? Math.min(20, radar / -vz) : 0;
    if (t <= 0 || v3.len(horiz) < 0.05) return dirFixed;
    const ahead = quat.rotateInv(this.frames.orientAt(this.bodyId, this.ut), v3.scale(horiz, t / base.info.radius));
    return v3.normalize(v3.add(dirFixed, ahead));
  }

  // ----------------------------------------------------------------------------------- rails advance

  /**
   * The tick this island must not pass before it is merged with another; null = none. A REPLICA THAT HAS COME TO IT GOES ON:
   * it runs ahead of its server, so it always comes to the merge before the word of it, flies on as if alone, and takes the
   * other island's vessels in where the server says they came.
   */
  private mergeBound(): number | null {
    return this.mergeTick !== null && this.mode === 'predict' && this.tick >= this.mergeTick ? null : this.mergeTick;
  }

  advanceTo(tick: number): AdvanceReport {
    this.policy.throwIfBroken();
    this.begin();
    this.frameUp();
    // The inputs of this tick first: one of them may forbid the coast.
    this.applyQueued();
    // The island does not move without the ground it needs (`groundGate`).
    if (!this.groundGate()) {
      this.report.held = true;
      return this.end();
    }
    // The events that waited for the ground are found before the landing is chosen.
    this.resolveWaiting();
    let landing = tick;
    const merge = this.mergeBound();
    if (merge !== null) landing = Math.min(landing, merge);
    const next = this.nextEvent();
    if (next) landing = Math.min(landing, next.tick);
    if (this.canonicalCut) {
      // THE CANONICAL CUT (`Island.canonicalCut`): never past the next tick of the grid of the island's rate (`nextGridTick`:
      // a multiple of the control interval times the rate - the rate in force now, the inputs of this tick applied) - OR, A
      // CLOCK'S JUMP IN FORCE (`jumpTo`, the inputs of this tick applied), past the tick it names: in place of the grid's,
      // and nothing else (every bound below stays: the events, the merge tick, the queue, the Armed tier); and an
      // authoritative island does not land at a target short of it and of every event it knows - it stands where it
      // stands (a replica lands where its log says: `followSchedule`).
      const grid = this.nextCutTick();
      if (landing >= grid) landing = grid;
      else if (this.mode === 'authoritative' && landing === tick && (next === null || next.tick > tick) && (merge === null || merge > tick)) return this.end();
    }
    if (!(landing > this.tick) || this.mustIntegrate()) return this.end();
    this.terrainWork();
    if (!this.railsWarp) this.enterRailsWarp();
    const before = this.ut;
    // Every free member is on its conic before any of them moves (a hand-over on the way takes them all).
    for (const rec of this.active) if (rec.vessel.hold === null && rec.orbit === null) this.toRails(rec, before);
    // A conic that was just made about an away body within reach of its ground: its events are found now (the
    // island has the ground: the gate was passed on the same states), and they bound the advance.
    if (this.resolveWaiting()) {
      const due = this.nextEvent();
      if (due) landing = Math.min(landing, due.tick);
      if (!(landing > this.tick)) return this.end();
    }
    // The advance ends at the tick of the island's hand-over when it has Armed members (their bounds are of this
    // body), and when the hand-over is into the sphere of an away body with ground: what the conics meet about
    // it is not known before the island has that body's ground (their events wait: 'terrain').
    const crossing = this.anchor()?.railsEvent ?? null;
    if (crossing !== null && (crossing.kind === 'soiEnter' || crossing.kind === 'soiExit') && (this.armedTier.count > 0 || (crossing.nextBodyId !== null && this.frames.awayGround(crossing.nextBodyId)))) {
      landing = Math.min(landing, Math.max(this.tick + 1, ceilTick(crossing.ut)));
    }
    if (this.armedTier.count > 0) {
      // The Armed members are not moved: their schedule is run ahead on the conics. The advance ends at the first tick a member leaves the tier.
      landing = this.armedTier.lookAhead(landing);
      if (!(landing > this.tick)) {
        // A member is inside a margin at this very tick: the margins are taken now, and the island must integrate.
        this.refreshMargins();
        return this.end();
      }
      this.armedTier.wakeDue(landing - 1, utOfTick(landing));
    }
    const target = utOfTick(landing);
    const dtAdvance = (landing - this.tick) * PHYSICS_DT;
    const sampledAbout = new Map<Rec, string>();
    for (const rec of this.active.slice()) {
      if (rec.removed) continue;
      const v = rec.vessel;
      if (v.hold !== null) {
        rideBody(v, this.envAt(rec, target), 0);
        this.refreshSun(rec, target);
        sampledAbout.set(rec, this.bodyId);
        continue;
      }
      const seat = this.seatFor(rec);
      const holdBefore = rec.trackHold && seat ? this.sasHoldDirection(rec, seat, before) : null;
      // Attitude: frozen, tracking the SAS hold direction, or (still turning) carried on at its body rate.
      if (!rec.trackHold && v3.len(v.w) > 0) {
        v.q = quat.normalize(quat.mul(v.q, quat.fromRotVec(v3.scale(v.w, dtAdvance))));
      }
      this.advanceOnRails(rec, target);
      this.refreshSun(rec, target);
      sampledAbout.set(rec, this.bodyId);
      if (holdBefore && seat) {
        const holdAfter = this.sasHoldDirection(rec, seat, target);
        if (holdAfter) {
          const com = comStateOf(v);
          v.q = quat.normalize(quat.mul(quat.fromTo(holdBefore, holdAfter), v.q));
          setFromCom(v, com.r, com.v);
        }
      }
      rec.previous = null;
    }
    if (this.pendingHandOver) {
      // The anchor's crossing was put off for a companion that left its conic at this landing (`advanceOnRails`:
      // "the island hands over at the tick, when every state is one instant's"). That tick is this landing: every
      // state is of it now. Kept for the next step it would be the memory of a call, which `encode` does not
      // write: an island decoded at the landing would never hand over.
      const ev = this.pendingHandOver;
      this.pendingHandOver = null;
      const saved = this.tick;
      this.tick = landing;
      this.handOverAtTick({ ut: target, kind: ev.kind, nextBodyId: ev.nextBodyId });
      this.tick = saved;
    }
    // A member that was sampled before the island handed over (the anchor crossed later in the loop) is sampled again in the frame of the landing.
    for (const rec of this.active) if (sampledAbout.get(rec) !== this.bodyId) this.refreshSun(rec, target);
    this.tick = landing;
    this.passedJump();
    this.stampAges();
    this.counters.railsAdvances++;
    // (The upkeep's pair rules - a nascent pair's clearance, the welds - are pair work too: `PairWorkCounters`.)
    this.markWork();
    this.upkeep();
    this.countWork();
    return this.end();
  }

  nextCutTick(): number {
    // (A `jump` due where the island stands is applied first by the advance that begins now, in the canonical order: the
    // last one it will accept is in force from here - a replica that queued its server's jump stands at the stamp with it.)
    let jump = this.jumpTo;
    const due = this.queue.filter((i) => i.kind === 'jump' && i.tick <= this.tick).sort(inputOrder);
    for (const i of due) if (i.kind === 'jump' && jumpAccepted(i.toTick, this.tick)) jump = i.toTick;
    return jump !== null && jump > this.tick ? jump : nextGridTick(this.tick, this.rate);
  }

  /** The jump in force is let go where the island stands at or past the tick it named (`Island.jumpTo`: never at or behind the island's tick). */
  private passedJump(): void {
    if (this.jumpTo !== null && this.tick >= this.jumpTo) this.jumpTo = null;
  }

  private enterRailsWarp(): void {
    this.railsWarp = true;
    for (const rec of this.active) {
      const v = rec.vessel;
      rec.trackHold = false;
      if (v.hold !== null) continue;
      const com = comStateOf(v);
      const seat = this.seatFor(rec);
      if (seat) {
        const dir = this.sasHoldDirection(rec, seat, this.ut);
        if (dir && v.sas.enabled && v3.angle(quat.rotate(v.q, { x: 0, y: 1, z: 0 }), dir) < SAS_TRACK_ERROR) rec.trackHold = true;
      }
      // Slow residual rates are stopped (frozen attitude); a vessel that is really turning keeps its rate.
      if (rec.trackHold || v3.len(v.w) < ROTATION_WARP_LIMIT) {
        v.w.x = v.w.y = v.w.z = 0;
        setFromCom(v, com.r, com.v);
      }
    }
  }

  // ------------------------------------------------------------------------------------------ inputs

  /**
   * An input stamped for a later tick is queued and applied AT that tick (a rails advance lands there), the
   * queued inputs of one tick in the canonical order (tick, account, sequence) whichever arrived first. One
   * stamped for the island's tick or earlier is applied NOW (its receipt is the answer to this call): together
   * with whatever is still queued for this tick, in the canonical order; and when nothing is queued for it,
   * at once. Two inputs that both arrive when the island already stands at their tick are therefore applied in
   * the order of arrival: the order of two calls, which a journal holds like every other call.
   */
  applyInput(input: IslandInput): InputReceipt {
    if (!Number.isFinite(input.tick)) return { appliedTick: this.tick, accepted: false, reason: 'Invalid tick' };
    // AN INPUT A REPLICA DOES NOT APPLY (`INPUT_REPLICATION`, 'authoritative') is refused at once, whatever its tick: not queued.
    const replicaRefusal = this.replicaRefuses(input);
    if (replicaRefusal !== null) return { appliedTick: this.tick, accepted: false, reason: replicaRefusal };
    // A JUMP INTO THE PAST OR NOWHERE (its `toTick` not a whole number, or not after its own tick) is refused when it is
    // given, at once and not queued: what can be refused then is (a refused jump forces no landing).
    if (input.kind === 'jump' && !jumpAccepted(input.toTick, input.tick)) return { appliedTick: this.tick, accepted: false, reason: 'Invalid jump' };
    if (input.tick > this.tick) {
      this.queue.push(input);
      return { appliedTick: input.tick, accepted: true };
    }
    if (!this.queue.some((i) => i.tick <= this.tick)) return this.applyNow(input);
    this.queue.push(input);
    return this.applyDue(this.carried, input) ?? { appliedTick: this.tick, accepted: false, reason: 'Not applied' };
  }

  /** `Island.queued`: the queue, read only, in the order the island will apply it (the canonical order; a stable sort, as `applyDue`'s). */
  queued(): readonly IslandInput[] {
    return this.queue.slice().sort(inputOrder);
  }

  /** The inputs stamped for the island's tick (or before it), in the canonical order, into the report of the advance that begins. */
  private applyQueued(): void {
    this.applyDue(this.report, null);
  }

  /** Apply every queued input that is due, in the canonical order; their outcomes go into `into`. Returns the receipt of `wanted`. */
  private applyDue(into: AdvanceReport, wanted: IslandInput | null): InputReceipt | null {
    if (!this.queue.some((i) => i.tick <= this.tick)) return null;
    const due = this.queue.filter((i) => i.tick <= this.tick);
    this.queue = this.queue.filter((i) => i.tick > this.tick);
    due.sort(inputOrder);
    const outer = this.report;
    let mine: InputReceipt | null = null;
    for (const input of due) {
      const receipt = this.applyNow(input);
      if (input === wanted) {
        mine = receipt;
        continue;
      }
      // A QUEUED INPUT REFUSED AT ITS STAMP LEAVES NO WORD (its author's replica refuses it at the same tick by the same code):
      // it is counted (`InputCounters.refusedAtStamp`, not state) - but a replica's refusal of a kind only the server applies.
      if (!receipt.accepted && this.replicaRefuses(input) === null) this.counters.inputs.refusedAtStamp++;
      if (receipt.outcome) into.commands.push(receipt.outcome);
      if (receipt.report) mergeReports(into, receipt.report);
    }
    this.report = outer;
    return mine;
  }

  /**
   * A DUE INPUT MAY MAKE THE ISLAND STEP (`mustIntegrate`), unless it will be refused when it is applied
   * (the lead's decision: a refused input forces no step; a replica is never told of it). Decided here,
   * before the island decides to integrate, from what an advance on rails does not change - the seats, the helms, the
   * membership, a member's command authority: the levers and the navball's reference of an account that is not at the
   * helm of the vessel the input names (`applyNow`'s 'Not at the helm', and for the levers its command authority) will
   * be refused. That is judged of each due input alone only when every due input is one of those two kinds (they change
   * no seat, helm or member); when another kind is due (a seat, a helm, a command, an addition ...), the step stays as it
   * was. NOTHING IS REFUSED AT THE QUEUE that is not refused there already (an invalid tick): an input queued for a later
   * tick may be made acceptable by a seat or a helm queued before it.
   */
  private dueInputMayStep(): boolean {
    let due = false;
    for (const i of this.queue) {
      if (i.tick > this.tick) continue;
      // (The table's column: a kind that steps when due whatever becomes of it; one that never steps - a jump - is no reason.)
      const steps = INPUT_REPLICATION[i.kind].steps;
      if (steps === 'never') continue;
      due = true;
      if (steps === 'always') return true;
    }
    if (!due) return false;
    for (const i of this.queue) if (i.tick <= this.tick && INPUT_REPLICATION[i.kind].steps === 'accepted' && !this.refusedAtTheHelm(i)) return true;
    return false;
  }

  /**
   * An input of a kind that steps only when it will be applied (`INPUT_REPLICATION`'s 'accepted': the levers and the
   * navball's reference) will CHANGE NOTHING THE STEP READS when applied now - the conditions of `applyNow`, read without
   * applying: refused (a reference off the helm, a vessel she is not aboard, the levers at a helm without authority), or
   * the levers of a seat that is not at the helm, which are RECORDED for her seat and steer nothing
   * (what a refused lever meant for the schedule holds for a recorded one - it forces no step, and under
   * the canonical cut it is applied at the next landing). Throws for an input of any other kind: no rule here judges one ahead.
   */
  private refusedAtTheHelm(input: IslandInput): boolean {
    if (input.kind !== 'controls' && input.kind !== 'reference') throw new Error(`island: an input of kind "${input.kind}" is not judged ahead (INPUT_REPLICATION states it steps ${INPUT_REPLICATION[input.kind].steps})`);
    // (Addressed as `applyNow` addresses it, `addressOf`: the member her seat is in - a rails advance moves no seat.)
    const seat = this.seats.get(input.accountId);
    const rec = this.addressOf(input);
    if (!seat || rec === null || seat.vesselId !== rec.vessel.id || rec.pilot !== input.accountId) return true;
    return input.kind === 'controls' && rec.controllable === false;
  }

  /**
   * WHERE AN INPUT IS APPLIED: ITS ADDRESS, RESOLVED WHEN IT IS APPLIED (the lead's design on ruling
   * 3(b) of netcode-client-17; `IslandInput` has the law). A PILOT's INPUT IS HERS, NOT A VESSEL ID's - the same code on the
   * server's island and in every replica, so both apply it to one member and neither translates an id:
   *  - `command`, `controls`, `reference` OF AN ACCOUNT WITH A SEAT IN THIS ISLAND: the member her seat is in. Her seat is moved
   *    with her craft by everything that changes its id - a hard dock (`dockAccess.absorbed`), a member renamed (`renamed`),
   *    every division (`reseat`) - so the queue is never rewritten. The id the input states is the sender's belief at her press
   *    and decides nothing. OF AN ACCOUNT WITHOUT A SEAT (none of the three is ever accepted from one: each needs her seat - a
   *    pilot who left between the take and the stamp, a LocalSession following a piece nobody can sit in): the member it names,
   *    as before, so it is refused for the reason it always was.
   *  - `seat`, ABOARD, NAMING A CRAFT: the member that holds that craft (the named one first, then in slot order: a craft id is
   *    one craft's); null - 'No vessel' - when no member holds it. Naming no craft, and a leave: the member named.
   *  - EVERY OTHER INPUT that names a vessel (the universe's own: the timers, a removal, a reservation, a protection, a destruct,
   *    a helm, a settle): the member it names. Null for a kind that names none or names two (`add`, `rate`, `mergeAt`, `jump`,
   *    `clearing`) and for an id that is no member.
   * A read: it changes nothing (what it counts is counted where the input is applied, `applyNow`).
   */
  private addressOf(input: IslandInput): Rec | null {
    switch (input.kind) {
      case 'command':
      case 'controls':
      case 'reference': {
        const seat = this.seats.get(input.accountId);
        return this.rec(seat ? seat.vesselId : input.vesselId);
      }
      case 'seat': {
        const craftId = input.aboard ? (input.craftId ?? null) : null;
        const named = this.rec(input.vesselId);
        if (craftId === null) return named;
        const holds = (r: Rec): boolean => r.vessel.crafts.some((c) => c.craftId === craftId);
        if (named !== null && holds(named)) return named;
        for (const r of this.recs) if (holds(r)) return r;
        return null;
      }
      case 'helm':
      case 'remove':
      case 'reservation':
      case 'protect':
      case 'destruct':
      case 'timer':
      case 'settle':
        return this.rec(input.vesselId);
      case 'add':
      case 'rate':
      case 'mergeAt':
      case 'clearing':
      case 'jump':
        return null;
    }
  }

  /** Why this island refuses `input` for being a replica's (the predict mode) and of a kind only the authoritative island applies (`INPUT_REPLICATION`); null = it does not. */
  private replicaRefuses(input: IslandInput): string | null {
    const row = INPUT_REPLICATION[input.kind];
    return this.mode === 'predict' && row.replica === 'authoritative' ? `Authoritative only (a replica does not apply a ${input.kind}): ${row.what}` : null;
  }

  /**
   * The tick of the earliest input queued for a later tick; null = none. Under THE CANONICAL CUT an input that will be
   * refused (the levers or the reference of an account not at the helm: `refusedAtTheHelm`, decided from what a rails
   * advance does not change, and an input of another kind before it is a landing of its own) is no landing: it is
   * applied, and refused, at the next landing.
   */
  private nextInputTick(): number | null {
    let t: number | null = null;
    for (const i of this.queue) {
      if (i.tick <= this.tick || (t !== null && i.tick >= t)) continue;
      if (this.canonicalCut && INPUT_REPLICATION[i.kind].steps === 'accepted' && this.refusedAtTheHelm(i)) continue;
      t = i.tick;
    }
    return t;
  }
  /** Outcomes of queued inputs that were applied between two advances (with an input that arrived at their tick): the next advance reports them. */
  private carried: AdvanceReport = emptyReport();

  private applyNow(input: IslandInput): InputReceipt {
    // (A replica that holds a queued input of a kind it does not apply - it came in the island's bytes - refuses it here, changing nothing.)
    const replicaRefusal = this.replicaRefuses(input);
    if (replicaRefusal !== null) return { appliedTick: this.tick, accepted: false, reason: replicaRefusal };
    // THE INPUT's ADDRESS, RESOLVED NOW (`addressOf`): a pilot's command, levers and reference go to
    // the member her seat is in, a seat naming a craft to the member that holds it. Where that is not the vessel the input names
    // (the sender's belief at her press), it is counted - not state: how often the law mattered.
    const target = this.addressOf(input);
    if (target !== null && 'vesselId' in input && target.vessel.id !== input.vesselId) this.counters.inputs.rebound++;
    // (Whatever changes a member otherwise than its step under its controls does voids what is known of a replica's copy:
    // of every member; where the island follows the break-ups, of the member the input is about, `inputVoids`. A `settle`
    // and a `clearing` change no vessel - a member's mode and conic, a pair of the list - and void nothing, as the host's
    // calls they were did not; nor does a `jump`, which changes where the island lands next and no member.)
    if (input.kind !== 'controls' && input.kind !== 'settle' && input.kind !== 'clearing' && input.kind !== 'jump') {
      if (this.following()) this.inputVoids(input, target);
      else this.voidShadows();
    }
    const appliedTick = this.tick;
    const refuse = (reason: string): InputReceipt => ({ appliedTick, accepted: false, reason });
    const ok: InputReceipt = { appliedTick, accepted: true };
    switch (input.kind) {
      case 'controls': {
        // (Her seat is the address: with a seat, `target` is the member it is in; without one she is aboard nothing.)
        const seat = this.seats.get(input.accountId);
        const rec = target;
        if (!seat || !rec || seat.vesselId !== rec.vessel.id) return refuse('Not aboard this vessel');
        // A SEAT'S LEVERS ARE HERS AND ARE WHAT SHE LAST SAID, AT THE HELM OR NOT (the lead's
        // decision on review 3's finding 5): never refused for not being at the helm - recorded for her seat. Several
        // accounts may sit in one vessel and the helm alone steers it ("one helm or none": `controlsOf`
        // reads the seat at the helm), so a lever of a seat off the helm changes nothing the step reads (it forces no step:
        // `refusedAtTheHelm`); when her craft is her own again (an undock, the helm passed to her by rule) the vessel takes
        // the levers her seat holds then - a neutral said while docked is neutral at the undock.
        // At the helm without command authority (no living crew in a command part, no remote avionics) the levers stay where they are.
        if (rec.pilot === input.accountId && rec.controllable === false) return refuse(NO_AUTHORITY);
        seat.controls = clampControls(input.controls);
        seat.sasHold = input.sasHold ? v3.clone(input.sasHold) : null;
        return ok;
      }
      case 'reference': {
        const seat = this.seats.get(input.accountId);
        if (!seat || !target || seat.vesselId !== target.vessel.id || target.pilot !== input.accountId) return refuse('Not at the helm');
        seat.reference = input.reference;
        return ok;
      }
      case 'command': {
        // (Addressed to the member her seat is in, `target`; of an account without a seat, the member named - and refused below.)
        const rec = target;
        const seat = this.seats.get(input.accountId);
        if (!rec) return refuse('No vessel');
        // WHO COMMANDS WHAT (`COMMAND_AUTHORITY`, the one table): a command of her own craft from her seat, at the helm or
        // not; what moves the whole vessel from the helm alone.
        const helmOnly = COMMAND_AUTHORITY[input.command.kind] === 'helm';
        if (!seat || seat.vesselId !== rec.vessel.id) return refuse(helmOnly ? 'Not at the helm' : 'Not aboard this vessel');
        if (helmOnly && rec.pilot !== input.accountId) return refuse('Not at the helm');
        if (!rec.controllable) return refuse(NO_AUTHORITY);
        const saved = this.report;
        this.report = emptyReport();
        // What a replica holds of the commanded member (`following`): a replica executes the same command at this tick
        // on its own copy. Where that copy is the member to the bit, so it is after the command, and the twin is made
        // again of the member; where it is not (a member in contact, within the tolerances), the twin takes a command
        // that sets a switch, and any other leaves the replica's copy unknown.
        const s = this.following() ? this.shadows.get(rec) : undefined;
        const exact = s !== undefined && s.ok && this.shadowIs(rec, s);
        // (The craft she commanded from, as it was before the command: a stage may seat her elsewhere. And the member it is
        // applied to, as it was named then: an undock may name it anew.)
        const craftBefore = seat.craftId;
        const appliedTo = rec.vessel.id;
        const result = this.command(rec, input.command, seat);
        if (s !== undefined && result === null && this.shadows.get(rec) === s) {
          if (exact && !rec.removed && rec.vessel.hold === null) this.shadowFrom(rec, encodeMember(this, rec)).touch = s.touch;
          else if (!s.ok || !this.commandOnTwin(rec, s, input.command, craftBefore)) this.voidShadow(rec);
        }
        const report = this.report;
        this.report = saved;
        // (The outcome names the member the command was applied to - its address - not the id it was given with.)
        const outcome: CommandOutcome = { accountId: input.accountId, seq: input.seq, vesselId: appliedTo, tick: appliedTick, ok: result === null };
        if (result !== null) outcome.reason = result;
        return { appliedTick, accepted: true, outcome, report };
      }
      case 'seat': {
        // (Aboard with a craft named: the member that holds that craft at this tick, `addressOf` - whatever id the input states;
        // none holds it: 'No vessel'. Naming no craft, and a leave: the member named.)
        const rec = target;
        if (!rec) return refuse('No vessel');
        if (input.aboard) {
          // The craft she sits in: the one the input names (a craft of this member, by its address), else the craft of the vessel's helm.
          const craftId = input.craftId ?? null;
          // THE ISLAND'S OWN RULE FOR A CRAFT NAMED (O6): A CRAFT ANOTHER ACCOUNT SITS IN IS HERS -
          // a seat in it for this account is refused. The directory seats an account in her own craft (by ownership, the
          // universe's to choose) and never two accounts in one craft, so this refuses nothing the directory would ask.
          if (craftId !== null) for (const other of this.seats.values()) if (other.accountId !== input.accountId && other.craftId === craftId) return refuse("Another pilot's craft");
          const old = this.seats.get(input.accountId);
          if (old) {
            const prev = this.rec(old.vesselId);
            if (prev && prev !== rec) {
              old.vesselId = rec.vessel.id;
              old.craftId = craftId ?? this.helmCraftId(rec);
              old.controlPart = null;
              prev.attended = this.seated(prev);
              // The helm she left passes by rule (`passHelm`).
              if (prev.pilot === input.accountId) {
                prev.pilot = null;
                this.passHelm(prev);
              }
            } else if (craftId !== null && craftId !== old.craftId) {
              old.craftId = craftId;
              old.controlPart = null;
            }
          } else this.seats.set(input.accountId, this.newSeat(input.accountId, rec, craftId));
          // A vacant helm is taken at once, at her craft and her control point; an occupied one stays with its pilot
          // until she hands it over (`helm`) or leaves (`passHelm`).
          if (rec.pilot === null) this.giveHelm(rec, this.seats.get(input.accountId)!, false);
          rec.attended = true;
          this.wake(rec);
        } else {
          if (this.seats.get(input.accountId)?.vesselId === rec.vessel.id) this.seats.delete(input.accountId);
          rec.attended = this.seated(rec);
          // The helm she left passes by rule (`passHelm`).
          if (rec.pilot === input.accountId) {
            rec.pilot = null;
            this.passHelm(rec);
          }
        }
        return ok;
      }
      case 'helm': {
        // A DELIBERATE HAND-OVER (the lead's decision of 2026-12-08 on review 2's finding 2): sent BY THE PILOT AT THE HELM,
        // to a pilot seated aboard (herself: another craft or control part). Nothing else is needed for the helm to move:
        // it passes by rule when its holder leaves (`passHelm`), and a vacant helm is taken by the first pilot seated.
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        const v = rec.vessel;
        if (rec.pilot === null || rec.pilot !== input.accountId) return refuse('Not at the helm');
        const seat = input.pilot === null ? undefined : this.seats.get(input.pilot);
        if (!seat || seat.vesselId !== v.id) return refuse('The helm is handed to a pilot aboard');
        // THE HELM IS TAKEN AT A SEAT'S OWN CONTROL PART (the lead's decision on review 3's
        // finding 6, O5): HER craft (the one her seat sits in; the craft named must be it) and a part of it she may fly
        // from - her control point, or the part named, which must be a command part or a docking port of her craft (as
        // the `controlPoint` command's). A seat whose craft is destroyed takes no helm. Who may ask and when is the host's
        // (ARCHITECTURE 7.5's grants): the island's side is this.
        if (seat.craftId !== null && input.craftId !== null && input.craftId !== seat.craftId) return refuse('Not her craft');
        const craft = v.crafts.findIndex((c) => c.craftId === (input.craftId ?? seat.craftId));
        if (craft < 0) return refuse('No such craft');
        if (!craftCommandsIn(v, v.crafts[craft]!.craftId)) return refuse('Her craft is gone');
        let part = this.controlIndex(rec, seat, craft);
        if (input.controlPartKey !== null) {
          part = v.parts.findIndex((p) => `${v.crafts[p.craft]!.craftId}/${p.instanceId}` === input.controlPartKey);
          if (part < 0) return refuse('No such part');
          if (v.parts[part]!.craft !== craft) return refuse('Not a part of her craft');
          if (v.parts[part]!.command === null && dockFace(v.parts[part]!) === null) return refuse('Not a part to control from');
        }
        // (Who holds it is the member's `pilot`, below: the vessel keeps where it is flown from.)
        v.helm = { craft, controlPart: part };
        rec.pilot = seat.accountId;
        this.wake(rec);
        this.report.events.push({ type: 'helmChanged', ut: this.ut, vesselId: v.id, accountId: input.pilot, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
        return ok;
      }
      case 'add': {
        const saved = this.report;
        this.report = emptyReport();
        const vessel = decodeBlob(this, input.vessel, 'raw');
        if (this.rec(vessel.id)) {
          this.report = saved;
          return refuse('Already a member');
        }
        this.add(vessel, { bornTick: input.bornTick, admittedFromHead: input.admittedFromHead });
        vessel.age = (this.tick - input.bornTick) / TICKS_PER_SECOND;
        this.report.arrivals.push({ vesselId: vessel.id, fromVesselId: vessel.id });
        const report = this.report;
        this.report = saved;
        return { appliedTick, accepted: true, report };
      }
      case 'remove': {
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        const saved = this.report;
        this.report = emptyReport();
        this.depart(rec, input.reason, this.ut);
        const report = this.report;
        this.report = saved;
        return { appliedTick, accepted: true, report };
      }
      case 'reservation': {
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        rec.reservation = input.state;
        return ok;
      }
      case 'protect': {
        // (`Island.weldable` has the rule. An id that is no member is refused: nothing is kept for an id nobody bears.)
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        if (rec.protected === input.on) return ok;
        // THE CAP (the lead's decision of 2026-12-08 on review 2's finding 4): a protected piece of debris keeps every
        // pair it is in out of the weld backstop, so A PROTECTED PIECE MUST NOT UN-BOUND A PILE. Protection is of the piece
        // a pilot targets or sits in - the host protects few: the island protects AT MOST `contactPairBudget` PIECES OF
        // DEBRIS AT ONCE (the backstop's own number: as many protected pieces as the pairs it lets stand) and refuses a
        // protection beyond it, in words. A vessel that is no piece of debris (a craft) is never counted nor refused: the
        // weld rule never takes one.
        if (input.on && this.pieceOfDebris(rec)) {
          const cap = this.deps.rules.contact.contactPairBudget;
          let protectedPieces = 0;
          for (const r of this.recs) if (!r.removed && r.protected && this.pieceOfDebris(r)) protectedPieces++;
          if (protectedPieces >= cap) return refuse(`Protection cap: ${protectedPieces} pieces of debris protected already, the most the island protects (the contact pair budget, ${cap})`);
        }
        rec.protected = input.on;
        // The flag is the member's state and a replica is not given the host's inputs: it is told the member at the next
        // control tick, in whichever form the island tells it (the flag is among the member's items in both).
        if (this.recordOps && this.mode === 'authoritative' && !this.outcomes.has(rec)) this.outcomes.set(rec, []);
        return ok;
      }
      case 'destruct': {
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        const saved = this.report;
        this.report = emptyReport();
        const parts = rec.vessel.parts.map((_, i) => i);
        this.applyOp({ op: 'destroy', slot: rec.slot, parts, cause: 'explosion' });
        const report = this.report;
        this.report = saved;
        return { appliedTick, accepted: true, report };
      }
      case 'timer': {
        const rec = this.rec(input.vesselId);
        const seat = this.seats.get(input.accountId);
        if (!rec) return refuse('No vessel');
        if (!seat) return refuse('No such pilot');
        if (input.timer === 'enginesOff') {
          seat.controls.throttle = 0;
          return ok;
        }
        seat.controls = { ...cloneControls(NEUTRAL_CONTROLS), throttle: seat.controls.throttle };
        // (The way a SAS that is off was last set to point is nothing the pilot asks for now: it would turn the vessel round.)
        if (rec.pilot === input.accountId && structureOf(rec.vessel).sasAvailable && !rec.vessel.sas.enabled)
          for (const vessel of [rec.vessel, this.shadows.get(rec)?.rec.vessel]) {
            if (!vessel) continue;
            setSasMode(vessel, 'stability');
            setSasEnabled(vessel, true);
          }
        return ok;
      }
      case 'rate':
        if (!(input.rate >= 0)) return refuse('Invalid rate');
        this.rate = input.rate;
        return ok;
      case 'mergeAt':
        this.mergeTick = input.mergeTick;
        return ok;
      case 'settle': {
        const rec = this.rec(input.vesselId);
        if (!rec) return refuse('No vessel');
        this.settleMember(rec);
        return ok;
      }
      case 'clearing': {
        // (A pair taken away that is not there changes nothing; one made of an id that is no member is refused.)
        if (input.on && (!this.rec(input.a) || !this.rec(input.b))) return refuse('No vessel');
        this.clearPair(input.a, input.b, input.on, input.sinceTick);
        return ok;
      }
      case 'jump':
        // (The island stands at or past the tick it names: nothing to land - refused, changing nothing. Never so for a
        // queued one when it comes due: it was given before its `toTick`, and the island lands at its stamp.)
        if (!jumpAccepted(input.toTick, this.tick)) return refuse('Invalid jump');
        this.jumpTo = input.toTick;
        return ok;
    }
  }

  /** What an input other than the levers leaves of what is known of the replicas' copies, where the island follows the break-ups (`following`); `target`: its address (`addressOf`). */
  private inputVoids(input: IslandInput, target: Rec | null): void {
    switch (input.kind) {
      case 'controls':
      case 'reference':
      case 'rate':
      case 'mergeAt':
      case 'reservation':
      case 'protect':
      case 'add':
      case 'command':
      case 'settle':
      case 'clearing':
      case 'jump':
        // Nothing of another member's vessel, and of its own nothing a replica is not given the same way (a command is seen to where it is executed).
        return;
      case 'seat':
      case 'helm':
      case 'timer':
      case 'remove': {
        // Who steers the member, or that it is here: how a replica learns it is the host's. (A seat's member is its address.)
        if (target) this.voidShadow(target);
        return;
      }
      default:
        this.voidShadows();
    }
  }

  /** The twin is the member to the bit: the same shape, every leaf the same bits (`vesselLeaves`). */
  private shadowIs(rec: Rec, s: Shadow): boolean {
    const a: number[] = [];
    const b: number[] = [];
    if (vesselLeaves(rec.vessel, a) !== vesselLeaves(s.rec.vessel, b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }

  /**
   * A command executed on a member's twin as a replica executes it on its copy (`command`): a switch of the vessel;
   * a stage or an abort, whose pieces are what the replica holds of the member's pieces of the same ids. False:
   * the twin did not take it as the member did (or it is another command): the replica's copy is not known.
   */
  private commandOnTwin(rec: Rec, s: Shadow, c: IslandCommand, craftId: string | null): boolean {
    const twin = s.rec.vessel;
    switch (c.kind) {
      case 'stage':
      case 'abort': {
        const env = this.envAt(s.rec, this.ut);
        // (Her craft's stack, as on the member: `command`.)
        const craft = craftId === null ? twin.helm.craft : twin.crafts.findIndex((x) => x.craftId === craftId);
        if (craft < 0) return false;
        const res = c.kind === 'stage' ? fireNextStage(twin, env, craft) : abortVessel(twin, env, craft);
        if (!res.ok || twin.id !== rec.vessel.id) return false;
        for (const piece of res.spawned) {
          const child = this.byVesselId.get(piece.id);
          if (!child || this.shadows.has(child)) return false;
          this.shadowOf(child, piece, this.tick, rec);
        }
        structureOf(twin);
        s.parts = twin.parts.length;
        return twin.parts.length === rec.vessel.parts.length;
      }
      case 'sas':
        setSasEnabled(twin, c.on);
        return true;
      case 'sasMode':
        setSasMode(twin, c.mode);
        return true;
      case 'rcs':
        setRcsEnabled(twin, c.on);
        return true;
      case 'lights': {
        const craft = craftId === null ? twin.helm.craft : twin.crafts.findIndex((x) => x.craftId === craftId);
        if (craft < 0) return false;
        toggleLights(twin, craft);
        return true;
      }
      case 'fineControl':
        setFineControl(twin, c.on);
        return true;
      default:
        return false;
    }
  }

  /**
   * Execute a seat's command on its vessel now. Returns null when it was done, else why not (the words of v1's commands).
   * `craftId` is the craft the seat sits in (`Seat.craftId`; a seat that states none, the helm's craft).
   *
   * CRAFT SOVEREIGNTY (the brief; review 1, "against the brief"): a pilot arms or disarms ONLY A PORT OF THE CRAFT HER SEAT
   * SITS IN ('Not a port of your craft'), and undocks ONLY A LINK ONE SIDE OF WHICH IS HER CRAFT ('Neither side of this
   * link is your craft') - at the helm of an assembly too: the ferry's pilot who took a station's vacant helm at the dock
   * cannot release another owner's craft docked to it, nor arm the station's ports. A CRAFT WITH NOBODY ABOARD (a station
   * its owner left): its ports keep the state its owner left them in, and nobody else arms or disarms them; a link between
   * it and a visitor is the visitor's to undock (one side of it is hers). Who may sit in an empty craft is the directory's
   * lend policy, not the island's.
   *
   * THE SEAT'S CRAFT, ALWAYS (the lead's decision of 2026-12-08 on review 2's finding 3): `stage` and `abort` fire HER
   * CRAFT'S stack and its abort sequence, and `controlPoint` chooses a part of HER CRAFT - never the stack or the parts
   * of whichever craft the helm is of (the helm's craft says who steers, never whose stack is staged). Her control point
   * is her seat's (`Seat.controlPart`); at the helm it is the helm's control part, and the helm is on her craft.
   */
  private command(rec: Rec, c: IslandCommand, seat: Seat): string | null {
    const v = rec.vessel;
    const ut = this.ut;
    const craftId = seat.craftId ?? this.helmCraftId(rec);
    // (The craft she sits in, by its index in the vessel; a seat that states none sits in the helm's.)
    const craft = seat.craftId === null ? v.helm.craft : v.crafts.findIndex((x) => x.craftId === seat.craftId);
    switch (c.kind) {
      case 'stage':
      case 'abort': {
        if (craft < 0) return 'No such craft';
        const env = this.envAt(rec, ut);
        const idBefore = v.id;
        // (The part the helm is flown from, should the stage undock: `reseat`.)
        const controlKey = v.links.length > 0 && this.seats.size > 0 && v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
        const res = c.kind === 'stage' ? fireNextStage(v, env, craft) : abortVessel(v, env, craft);
        if (!res.ok) return res.reason ?? (c.kind === 'stage' ? 'Staging refused' : 'Abort refused');
        // The ids of what the command brought into being are the island's to issue (and the member's own, when it is one craft now).
        this.issue(rec, idBefore, res.spawned, res.events, undefined);
        for (const ev of res.events) this.report.events.push(ev);
        const pieces = res.spawned.map((s) => this.adopt(s, rec, originOf(s, res.events)));
        // Whatever the stage divided (a decoupler, an undock): a seat goes with its craft (`reseat`).
        if (pieces.length > 0 && this.seats.size > 0) this.reseat(rec, pieces, controlKey);
        this.afterStructureChange(rec);
        // A stage action that undocks: the two ports cool down against each other like any undock's.
        for (const ev of res.events) if (ev.type === 'undocked') afterUndocked(this, ev.partId, ev.otherPartId);
        return null;
      }
      case 'armPort': {
        const i = findPartByKey(v, c.portId);
        if (i < 0 || dockFace(v.parts[i]!) === null) return 'No such docking port';
        if (v.crafts[v.parts[i]!.craft]?.craftId !== craftId) return 'Not a port of your craft';
        if (!armPort(v, i, c.armed)) return 'No such docking port';
        return null;
      }
      case 'undock': {
        const i = findPartByKey(v, c.portId);
        if (i < 0) return 'No such docking port';
        const link = v.links.find((l) => l.a === i || l.b === i);
        if (link && v.crafts[v.parts[link.a]!.craft]?.craftId !== craftId && v.crafts[v.parts[link.b]!.craft]?.craftId !== craftId) return 'Neither side of this link is your craft';
        return undockPort(this, rec, i);
      }
      case 'controlPoint': {
        // "Control from here": a command part or a docking port OF HER CRAFT; null = her craft's own command part.
        if (craft < 0) return 'No such craft';
        const i = c.partKey === null ? defaultControlPart(v, craft) : findPartByKey(v, c.partKey);
        const part = v.parts[i];
        if (!part || part.craft !== craft) return 'No such part on this craft';
        if (part.command === null && dockFace(part) === null) return 'Not a part to control from';
        seat.controlPart = c.partKey === null ? null : partKeyOf(v, i);
        // At the helm, the helm is flown from it (and so is on her craft).
        if (rec.pilot === seat.accountId) v.helm = { craft, controlPart: i };
        return null;
      }
      case 'sas':
        if (c.on && !structureOf(v).sasAvailable) return 'No SAS on this vessel';
        setSasEnabled(v, c.on);
        return null;
      case 'sasMode':
        setSasMode(v, c.mode);
        return null;
      case 'rcs':
        setRcsEnabled(v, c.on);
        return null;
      case 'legs': {
        // Her craft's legs (`toggleLegs` of a craft; a vessel of one craft: all of them, as ever).
        if (craft < 0) return 'No such craft';
        const evs = toggleLegs(v, ut, craft);
        if (evs.length === 0) return 'No landing legs';
        for (const ev of evs) this.report.events.push(ev);
        return null;
      }
      case 'lights':
        // Her craft's lights (`toggleLights`; a vessel of one craft: the vessel's switch, as ever).
        if (craft < 0) return 'No such craft';
        toggleLights(v, craft);
        return null;
      case 'fineControl':
        setFineControl(v, c.on);
        return null;
    }
  }

  private afterStructureChange(rec: Rec): void {
    this.wake(rec);
    // The structure of the new part set, made now (a cache). It changes no byte: what the part set says of itself was made
    // true by the operation (`settleStored`), and the state ordered like it (`Vessel.carried`) is the member's from its next
    // step - on every holder of the island alike.
    structureOf(rec.vessel);
    rec.controllable = isControllable(rec.vessel);
    this.helmFollowsLife(rec);
    // What stands between its ports and another vessel's names parts by their place in the part list (./docking.ts).
    if (this.captures.length > 0) dockingStructureChanged(this, rec.vessel.id);
    // The conic was that of the centre of mass before the change: a member on one (on rails, or Armed) is integrated from here.
    if (rec.vessel.hold === null && rec.mode === 'rails') {
      rec.mode = 'integrated';
      rec.orbit = null;
      rec.railsEvent = null;
    }
    rec.coastTime = 0;
  }

  // -------------------------------------------------------------------------------------- operations

  applyOp(op: IslandOp): IslandOpChecksum | null {
    this.voidShadows();
    return applyIslandOp(this, op);
  }

  applyReported(op: AppliedOp): IslandOpChecksum | null {
    if (op.tick !== this.tick) throw new IslandOpError('tick', `the operation "${op.body.op}" on "${op.vesselId}" is stamped ${op.tick}, the island stands at ${this.tick}`, op.tick);
    // Its own copy: the operation this island made itself in the step that brought it here.
    const mine = this.own.findIndex((x) => sameOperation(x, op));
    if (mine >= 0) return this.own.splice(mine, 1)[0]!.checksum;
    // An island restored from its bytes does not remember its last step: when the vessels a split states it makes
    // are members already, the separation has been made here.
    const b = op.body;
    if (b.op === 'split' && b.newVesselIds.length > 0 && b.newVesselIds.every((id) => this.byVesselId.has(id))) return this.checksumOf(op.vesselId);
    this.applyingReported = true;
    try {
      return applyIslandOp(this, b, op.vesselId);
    } finally {
      this.applyingReported = false;
    }
  }

  checksumOf(vesselId: string): IslandOpChecksum | null {
    const rec = this.member(vesselId) as Rec | null;
    return rec ? checksumOfVessel(rec.vessel) : null;
  }

  /** The docking module's way in (./docking.ts): what a capture, a hard dock and an undock touch of the island's own lists. */
  readonly dockAccess = {
    fresh: (rec: Rec): void => this.fresh(rec),
    exempt: (a: string, b: string): boolean => this.exempt(a, b),
    pushEvents: (events: readonly SimEvent[]): void => {
      for (const e of events) this.report.events.push(e);
    },
    pushOp: (op: AppliedOp): void => this.pushOp(op),
    envOf: (rec: Rec): IslandEnv => this.envAt(rec, this.ut),
    /**
     * A hard dock made `base`'s vessel of the two: the absorbed member is gone (no departure: nothing left the
     * island), every seat that was in it is a seat in the merged vessel, a vacant helm of the base goes to the
     * absorbed vessel's pilot (a vacant helm is granted at once to a pilot aboard; whom the
     * helm policy admits is the host's to say with a `helm` input), and the merged vessel is sent whole at the
     * control tick (a replica made it of two vessels it held within the tolerances).
     */
    absorbed: (base: Rec, other: Rec, idBefore: string, absorbedId: string): void => {
      this.wake(base);
      const wasAnchor = this.reference !== null && this.anchor() === other;
      for (const seat of this.seats.values()) if (seat.vesselId === absorbedId) seat.vesselId = idBefore;
      if (base.pilot === null && other.pilot !== null) base.pilot = other.pilot;
      base.attended = base.attended || other.attended;
      this.detach(other);
      if (base.vessel.id !== idBefore) this.renamed(base, idBefore);
      this.afterStructureChange(base);
      this.report.replan.push(base.vessel.id);
      if (wasAnchor && this.reference !== null && this.recs.length > 0) this.rebase(this.ut, 'anchor');
      if (this.recordOps && this.mode === 'authoritative' && !this.outcomes.has(base)) this.outcomes.set(base, []);
    },
    /**
     * An undock divided a member: the pieces are members born at this tick and nascent pairs of it and of each other.
     * A PILOT STAYS WITH HER CRAFT (the lead's rule of 2026-12-03): the member's vessel
     * object goes with the piece that holds the assembly's first part, the HELM with the piece that holds the part
     * it is flown from (`controlKey`: the control part before the division; `separateVessel`), and EVERY SEAT with
     * the piece that holds the craft she sits in (`reseat`): the pilot at the helm flies on in the craft she sat
     * in, a pilot who was aboard another's vessel leaves at the helm of her own craft, and the piece they left (a
     * station a ferry was docked to) is attended only by whoever else is seated in it.
     */
    divided: (rec: Rec, idBefore: string, spawned: readonly Vessel[], events: readonly SimEvent[], controlKey: string | null): void => {
      // (The ids first: the member's own, when it is one craft now, and the pieces'; `issue`.)
      this.issue(rec, idBefore, spawned, events, undefined);
      const pieces = spawned.map((s) => this.adopt(s, rec, originOf(s, events)));
      if (pieces.length > 0 && this.seats.size > 0) this.reseat(rec, pieces, controlKey);
      this.afterStructureChange(rec);
      this.report.replan.push(rec.vessel.id);
    },
  };

  /**
   * A SEAT GOES WITH ITS CRAFT (the lead's rule of 2026-12-08, review 2's finding 1; it widens the rule of 2026-12-03,
   * "every pilot leaves an undock in her own craft", request contact-docking-2, to EVERY DIVISION). The member `rec` was
   * divided into itself and `pieces` - by an undock, a staging or an abort (a decoupler, a stage action on its timer),
   * a joint that broke (a load, a collision, a blast) or parts destroyed: every seat that was in it is recorded in THE
   * PIECE THAT HOLDS HER CRAFT'S COMMAND PART (`seatPart`), in the craft that part is of now (a piece that took the
   * command part away from her craft's root is a new craft, and her seat is in it), seats in the order of their
   * accounts. A craft with no command part left: the piece that holds the craft (its root); none: the vessel object. A
   * seat that states no craft (a version-1 body): the pilot at the helm goes with the piece that holds the part the helm
   * is flown from (`controlKey`, taken before the division; null where the caller has none), anyone else stays with
   * the vessel object.
   * THE HELMS: the pilot who was at the helm is at the helm of the piece she is in now (the helm itself went with its
   * control part, `separateVessel`; where that is another piece, she is at the helm of hers at her craft and its
   * command part). A piece whose helm the division left vacant - a new piece, or the one the helm's pilot left - is
   * taken by the first pilot seated in it whose craft it holds, at that craft's helm and its default control part.
   * THE LEVERS: a seat's levers steer only the vessel she is at the helm of (`controlsOf`): A VESSEL WHOSE HELM HAS GONE
   * HAS ITS LEVERS CLOSED - nobody's controls reach it (neutral: no throttle, no attitude, no translation) until a pilot
   * is at its helm again, and a piece of an assembly the helm did not go with has its throttle closed at the division
   * (`separateVessel`); her own levers go with her seat. Attendance follows the seats.
   */
  private reseat(rec: Rec, pieces: readonly Rec[], controlKey: string | null): void {
    const id = rec.vessel.id;
    const all = [rec, ...pieces];
    const helmPilot = rec.pilot;
    const aboard: Seat[] = [];
    for (const seat of this.seats.values()) if (seat.vesselId === id) aboard.push(seat);
    if (aboard.length === 0) return;
    aboard.sort((a, b) => byId(a.accountId, b.accountId));
    const holds = (p: Rec, craftId: string): boolean => p.vessel.crafts.some((c) => c.craftId === craftId);
    for (const seat of aboard) {
      const craftId = seat.craftId;
      const at = craftId === null ? null : seatPart(all, craftId);
      let to = at?.rec ?? (craftId === null ? undefined : all.find((p) => holds(p, craftId)));
      if (to === undefined) to = seat.accountId === helmPilot && controlKey !== null ? (all.find((p) => findPartByKey(p.vessel, controlKey) >= 0) ?? rec) : rec;
      seat.vesselId = to.vessel.id;
      if (at !== null) seat.craftId = at.craftId;
      // Her control point is a part of her craft by its key: named again where it is now, or her command part if it left her.
      if (seat.controlPart !== null) seat.controlPart = this.controlPointIn(to, seat);
    }
    /** The pilot of a seat takes the helm of the piece she is in: at the craft she sits in and her control point, where the piece's helm is not of it. */
    const takes = (p: Rec, seat: Seat): void => {
      p.pilot = seat.accountId;
      const craft = seat.craftId === null ? -1 : p.vessel.crafts.findIndex((c) => c.craftId === seat.craftId);
      if (craft >= 0 && p.vessel.helm.craft !== craft) p.vessel.helm = { craft, controlPart: this.controlIndex(p, seat, craft) };
    };
    const helmSeat = helmPilot !== null ? this.seats.get(helmPilot) : undefined;
    let left = false;
    if (helmPilot !== null && helmSeat !== undefined && aboard.includes(helmSeat)) {
      const hers = all.find((p) => p.vessel.id === helmSeat.vesselId) ?? rec;
      left = hers !== rec;
      if (left) rec.pilot = null;
      // The helm she flew went with its control part: where that is the piece she is in, it is hers as it was.
      if (controlKey !== null && findPartByKey(hers.vessel, controlKey) >= 0) hers.pilot = helmPilot;
      else takes(hers, helmSeat);
    }
    const moved = aboard.some((s) => s.vesselId !== id);
    for (const p of all) {
      // A helm the division left vacant passes by rule (`passHelm`), told; one whose pilot's craft the division destroyed
      // passes too (`helmFollowsLife`).
      if (p.pilot === null && (p !== rec || left)) this.passHelm(p);
      else this.helmFollowsLife(p);
      if (p !== rec || moved) p.attended = this.seated(p);
    }
  }

  /**
   * THE HELM PASSES BY RULE (the lead's decision of 2026-12-08 on review 2's finding 2): when the pilot at a vessel's helm
   * leaves it - a division that takes her away (`reseat`), her seat vacated (`seat` with `aboard` false, the reconnect
   * grace ended), her seat taken into another vessel - the helm goes AT ONCE, the island's own decision at that tick, to
   * THE PILOT ABOARD WHOSE CRAFT HOLDS THE VESSEL'S ROOT PART; when nobody's does, to the first pilot aboard in the order of
   * accounts (a vacant helm is granted at once to a pilot aboard); nobody aboard: it stays vacant, and the
   * first pilot seated takes it. She takes it at her craft and her control point, and it is told (`helmChanged`). No
   * request and no host input: the `helm` input stays for a deliberate hand-over, by the holder to a pilot aboard.
   */
  private passHelm(rec: Rec): void {
    if (rec.pilot !== null || rec.removed) return;
    const v = rec.vessel;
    const root = v.parts.length > 0 ? (v.crafts[v.parts[0]!.craft]?.craftId ?? null) : null;
    let first: Seat | null = null;
    let owner: Seat | null = null;
    for (const s of this.seats.values()) {
      if (s.vesselId !== v.id) continue;
      // (A seat whose craft is destroyed - no command part of it aboard - is passed no helm: `helmFollowsLife`.)
      if (s.craftId !== null && !craftCommandsIn(v, s.craftId)) continue;
      if (first === null || byId(s.accountId, first.accountId) < 0) first = s;
      if (s.craftId !== null && s.craftId === root && (owner === null || byId(s.accountId, owner.accountId) < 0)) owner = s;
    }
    const seat = owner ?? first;
    if (seat !== null) this.giveHelm(rec, seat, true);
  }

  /**
   * A pilot aboard takes a vessel's helm: at the craft her seat sits in and her control point. `told`: the island's own
   * decision (`passHelm`), told by `helmChanged`; a vacant helm taken by the host's `seat` input is the host's to know.
   */
  private giveHelm(rec: Rec, seat: Seat, told: boolean): void {
    const v = rec.vessel;
    rec.pilot = seat.accountId;
    const craft = seat.craftId === null ? -1 : v.crafts.findIndex((c) => c.craftId === seat.craftId);
    if (craft >= 0) v.helm = { craft, controlPart: this.controlIndex(rec, seat, craft) };
    this.wake(rec);
    if (told) this.report.events.push({ type: 'helmChanged', ut: this.ut, vesselId: v.id, accountId: seat.accountId, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
  }

  // (THE ACCOUNT AT A HELM IS THE ISLAND's SEAT AT IT, `Island.member(..).pilot` - one record. Until review 4's finding N4 the
  // vessel kept a second, `helm.accountId`, which only a `helm` input stated and `helmRecord` kept from going stale: it left
  // the vessel's state, src/sim/vessel/types.ts.)

  /**
   * THE HELM FOLLOWS LIFE (the lead's decision on review 3's finding 6, O3): when the parts of a
   * member change, a pilot at its helm whose craft is destroyed - no command part of her craft is aboard any more (a
   * collision's destroy, an impact, a blast) - leaves the helm IN THAT TICK, by the rule that passes a helm (`passHelm`), to
   * the next seat the rule names or to none (told by `helmChanged` either way). Her seat stays where it is; her levers are
   * still recorded for it, and steer nothing. Every holder of the island derives it from the same parts.
   */
  private helmFollowsLife(rec: Rec): void {
    if (rec.pilot === null || rec.removed) return;
    const seat = this.seats.get(rec.pilot);
    if (seat === undefined || seat.vesselId !== rec.vessel.id || seat.craftId === null || craftCommandsIn(rec.vessel, seat.craftId)) return;
    const v = rec.vessel;
    rec.pilot = null;
    this.passHelm(rec);
    if (rec.pilot === null && v.parts.length > 0) this.report.events.push({ type: 'helmChanged', ut: this.ut, vesselId: v.id, accountId: null, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
  }

  /** The operations module's way in: the pieces of `applyOp` that touch the island's own lists. */
  readonly opAccess = {
    adopt: (vessel: Vessel, parent: Rec): Rec => this.adopt(vessel, parent),
    /** An operation divided a member: a seat goes with its craft (`reseat`), as at every division the island makes itself. */
    reseat: (rec: Rec, pieces: readonly Rec[]): void => {
      if (pieces.length > 0 && this.seats.size > 0) this.reseat(rec, pieces, null);
    },
    /** The ids of what an operation's division brought into being are final; the island's guard looks at them before they are held against the operation's (`issue`). */
    issue: (rec: Rec, idBefore: string, created: readonly Vessel[], events: readonly SimEvent[]): void => this.issue(rec, idBefore, created, events, undefined),
    depart: (rec: Rec, reason: Departure['reason']): void => this.depart(rec, reason, this.ut),
    afterStructureChange: (rec: Rec): void => this.afterStructureChange(rec),
    pushEvents: (events: readonly SimEvent[]): void => {
      for (const e of events) this.report.events.push(e);
    },
    pushOp: (op: AppliedOp): void => this.pushOp(op),
    arrive: (vesselId: string): void => {
      this.report.arrivals.push({ vesselId, fromVesselId: vesselId });
    },
    envOf: (rec: Rec): IslandEnv => this.envAt(rec, this.ut),
    blast: (rec: Rec, events: readonly SimEvent[], pieces: readonly Vessel[]): void => this.blast(rec, events, pieces, false),
    /** An operation changes the member: an Armed one is first brought to the tick and taken out of its tier. */
    wake: (rec: Rec): void => this.wake(rec),
    /** The member's whole state is sent another way in this control tick (a `replace`): its `outcome` operation is not written. */
    dropOutcome: (rec: Rec): void => {
      this.outcomes.delete(rec);
    },
    fresh: (rec: Rec): void => this.fresh(rec),
    relist: (): void => this.relist(),
    /** A pose correction took the member off whatever conic it was on. */
    posed: (rec: Rec, moved: boolean): void => {
      rec.previous = null;
      // A member on a conic whose position or velocity was corrected is off that conic: it is integrated from here.
      if (moved && rec.vessel.hold === null && rec.orbit !== null) {
        rec.mode = 'integrated';
        rec.orbit = null;
        rec.railsEvent = null;
        rec.coastTime = 0;
      }
      this.report.replan.push(rec.vessel.id);
    },
    /** After the operations of a step that ended on a control tick: what the island's upkeep derives from the members' states, derived again from the states the operations left. */
    settled: (): void => {
      if (this.tick % CONTROL_TICKS !== 0) return;
      this.refreshMargins();
      this.settleNascent();
      this.clearNascent();
      this.watchThresholds();
    },
    /** The island's reference orbit is the one through `r`, `v` at `tick`, to the bit (a replica that rebased by the same rule: nothing is to move). */
    holdsReference: (r: Vec3, v: Vec3, tick: number): boolean => {
      const have = this.reference;
      return have !== null && have.tick === tick && v3.dist(have.r0, r) === 0 && v3.dist(have.v0, v) === 0;
    },
    /** Take the stated reference orbit, whose epoch is the island's tick (the caller has seen to that). */
    rebaseTo: (state: { r: Vec3; v: Vec3 }, anchor: Rec): void => {
      // It does what the sender did at this tick: the new reference point is the anchor's centre of mass, so every
      // state moves by that anchor's own state (its offset from the old reference, or its BCI state), with the
      // same expression; the orbit is the stated one. Equal states give equal states, to the bit.
      this.fresh(anchor);
      const com = comStateOf(anchor.vessel);
      const delta = { r: v3.neg(com.r), v: v3.neg(com.v) };
      for (const rec of this.active) {
        rec.vessel.r = v3.add(rec.vessel.r, delta.r);
        rec.vessel.v = v3.add(rec.vessel.v, delta.v);
        rec.previous = null;
      }
      this.setReference({ r0: v3.clone(state.r), v0: v3.clone(state.v), tick: this.tick });
    },
  };

  // ------------------------------------------------------------------------------------------- reach

  reach(point: { r: Vec3; v: Vec3; radius: number }, exceptId?: string): Reach {
    const claim = this.deps.rules.claim;
    let best: Reach = { distance: Infinity, closingSpeed: 0, joinDistance: claim.joinDistanceBase, joins: false, parted: true, tau: Infinity, vesselId: null };
    const ut = this.ut;
    for (const rec of this.recs) {
      if (rec.vessel.id === exceptId) continue;
      const r: Reach = { ...pairReach(claim, point, { r: this.posOf(rec, ut), v: this.velOf(rec, ut), radius: structureOf(rec.vessel).boundingRadius }), vesselId: rec.vessel.id };
      if (r.tau < best.tau || (r.tau === best.tau && r.distance < best.distance)) best = { ...r, parted: best.parted && r.parted };
      else best.parted = best.parted && r.parted;
    }
    return best;
  }

  linkedTo(vesselId: string): ReadonlySet<string> {
    const linked = new Set<string>();
    const start = this.rec(vesselId);
    if (!start) return linked;
    const claim = this.deps.rules.claim;
    const ut = this.ut;
    const recs = this.recs;
    const n = recs.length;
    const spheres = recs.map((rec) => ({ r: this.posOf(rec, ut), v: this.velOf(rec, ut), radius: structureOf(rec.vessel).boundingRadius }));
    const taken = new Uint8Array(n);
    const open: number[] = [start.slot];
    taken[start.slot] = 1;
    linked.add(vesselId);
    // The rule itself, on one pair: `y` hangs together with `x` unless the two have parted.
    const visit = (x: number, y: number): void => {
      if (taken[y] === 1 || pairReach(claim, spheres[x]!, spheres[y]!).parted) return;
      taken[y] = 1;
      linked.add(recs[y]!.vessel.id);
      open.push(y);
    };
    if (n <= LINK_GRID_FROM) {
      while (open.length > 0) {
        const x = open.pop()!;
        for (let y = 0; y < n; y++) visit(x, y);
      }
      return linked;
    }
    // A large island: the same rule on the pairs that can meet it, found in a grid. Two members are linked at a
    // range of at most their radii + factor x (base + closing time x closing speed), and the closing speed is at
    // most the sum of their speeds relative to any one velocity (the start member's): each member has a REACH,
    // radius + factor x (base / 2 + closing time x that speed), and a linked pair is no farther apart than the sum
    // of its two reaches. Members within `LINK_REACH_SPREAD` of the smallest reach are in cells of twice that
    // size (a linked pair of them is in neighbouring cells); the few beyond it (they cross the island at
    // kilometres a second) are tried against every member.
    const v0 = spheres[start.slot]!.v;
    const half = 0.5 * claim.islandPartFactor * claim.joinDistanceBase;
    const perSpeed = claim.islandPartFactor * claim.joinClosingTime;
    const reachOf = new Float64Array(n);
    let least = Infinity;
    for (let i = 0; i < n; i++) {
      const s = spheres[i]!;
      const reach = (s.radius + half + perSpeed * v3.dist(s.v, v0)) * (1 + 1e-9) + 1e-6;
      reachOf[i] = reach;
      if (reach < least) least = reach;
    }
    const cap = LINK_REACH_SPREAD * least;
    const size = 2 * cap;
    const cellOf = new Int32Array(3 * n);
    const cells = new Map<number, number[]>();
    const wide: number[] = [];
    const key = (ix: number, iy: number, iz: number): number => Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    for (let i = 0; i < n; i++) {
      if (!(reachOf[i]! <= cap)) {
        wide.push(i);
        continue;
      }
      const r = spheres[i]!.r;
      const ix = (cellOf[3 * i] = Math.floor(r.x / size));
      const iy = (cellOf[3 * i + 1] = Math.floor(r.y / size));
      const iz = (cellOf[3 * i + 2] = Math.floor(r.z / size));
      const k = key(ix, iy, iz);
      const list = cells.get(k);
      if (list) list.push(i);
      else cells.set(k, [i]);
    }
    while (open.length > 0) {
      const x = open.pop()!;
      if (!(reachOf[x]! <= cap)) {
        for (let y = 0; y < n; y++) visit(x, y);
        continue;
      }
      for (const y of wide) visit(x, y);
      // (Two cells that share a key are looked at as one: a pair is still judged by the rule, and once.)
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const list = cells.get(key(cellOf[3 * x]! + dx, cellOf[3 * x + 1]! + dy, cellOf[3 * x + 2]! + dz));
            if (list) for (const y of list) visit(x, y);
          }
        }
      }
    }
    return linked;
  }

  // -------------------------------------------------------------------------------------------- codec

  // (Both write the island as it stands and change nothing: an Armed member's vessel is evaluated at the tick, as by any read.)
  encode(options?: { names?: boolean }): Uint8Array {
    for (const rec of this.armedTier.armed) this.fresh(rec);
    return encodeIsland(this, options?.names ?? true);
  }

  hash(): string {
    for (const rec of this.armedTier.armed) this.fresh(rec);
    return islandHash(encodeIsland(this, false));
  }

  replicatedHash(): string {
    for (const rec of this.armedTier.armed) this.fresh(rec);
    return islandHash(encodeIsland(this, false, 'replicated'));
  }

  replicatedMember(vesselId: string): Uint8Array | null {
    const rec = this.rec(vesselId);
    return rec ? encodeMember(this, rec, 'replicated') : null;
  }

  // --------------------------------------------------------------------------------------- state copy

  /** The shape of the island at its last `saveState` (./state.ts: kept while it still is the island's). Not state. */
  stateShape: IslandShape | null = null;
  /** What `stateShape` was last held against, two per slot: the member's vessel object and its structure cache. Not state. */
  readonly stateSeen: unknown[] = [];
  /** How many numbers the last `saveState` wrote: the size a new state begins with. Not state. */
  stateSize = 0;
  private readonly stateKept: boolean[] = [];

  saveState(into?: IslandState): IslandState {
    if (this.midStep) throw new IslandStateError('midStep', `island ${this.id}: a state is saved between two steps, not inside one`);
    if (into !== undefined && !(into instanceof SavedState)) throw new IslandStateError('foreign', `island ${this.id}: the state to write into is not one of saveState`);
    // (As `encode`: an Armed member's vessel is evaluated at the tick, as by any read.)
    for (const rec of this.armedTier.armed) this.fresh(rec);
    return saveIslandState(this, into);
  }

  /**
   * WHAT A RESTORE LEAVES IS WHAT A DECODE LEAVES (./state.ts): the state's numbers in the island's own objects, and
   * of everything the island keeps besides its state exactly what an island made by `decodeIsland` has: no
   * report under way and none brought forward, no outcome due, no twin, no memory of its own operations, the
   * lists that follow the members' modes and the Armed tier's schedule made again, no previous pose. The
   * host's settings, the counters, the terrain's requests and holds, the environments stay.
   */
  restoreState(state: IslandState): void {
    if (this.midStep) throw new IslandStateError('midStep', `island ${this.id}: a state is put back between two steps, not inside one`);
    if (!(state instanceof SavedState)) throw new IslandStateError('foreign', `island ${this.id}: the state is not one of saveState`);
    const kept = this.stateKept;
    restoreIslandState(this, state, kept);
    for (let slot = 0; slot < this.recs.length; slot++) {
      const rec = this.recs[slot]!;
      const v = rec.vessel;
      // Command authority goes with the parts and the crew, and both replace the structure cache when they change.
      if (!kept[slot]) rec.controllable = isControllable(v);
      rec.previous = null;
      v3.copyTo(rec.prevR, v.r);
      v3.copyTo(rec.prevV, v.v);
      rec.prevQ.x = v.q.x;
      rec.prevQ.y = v.q.y;
      rec.prevQ.z = v.q.z;
      rec.prevQ.w = v.q.w;
      v3.copyTo(rec.prevW, v.w);
      rec.stateTick = -1;
      rec.sunTick = -1;
      rec.gateUt = null;
      rec.groundPath = false;
      this.sunToEnv(rec);
    }
    this.relist();
    this.refCacheUt = NaN;
    this.report = emptyReport();
    this.carried = emptyReport();
    this.outcomes.clear();
    this.late.clear();
    this.nascentBefore = null;
    this.contactGroups.length = 0;
    this.shadows.clear();
    this.bornSince.length = 0;
    this.blasts.length = 0;
    this.opSource.clear();
    this.opBorn.clear();
    this.pushedBy.clear();
    this.own.length = 0;
    this.anchorLeft = false;
    this.pendingHandOver = null;
    // (The pass knows a tick by its number: what it holds of the tick it last saw is of another state.)
    this.pass.forget();
  }
}

/** The threshold outcomes of one member's step (authoritative mode): from its events, and from what the step changed without an event. */
function thresholdOutcomes(events: readonly SimEvent[], pre: PreStep, v: Vessel): ThresholdOutcome[] {
  const seen = new Set<ThresholdOutcome>();
  for (const e of events) {
    if (e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'crewLost' || e.type === 'chuteFailed' || e.type === 'touchdown' || e.type === 'splash') seen.add(e.type);
  }
  if (v.surface === 'splashed' && pre.surface !== 'splashed') seen.add('splashed');
  if (v.hold === 'asleep' && pre.hold !== 'asleep') seen.add('asleep');
  if (pre.hold === 'asleep' && v.hold !== 'asleep') seen.add('awake');
  return OUTCOME_ORDER.filter((o) => seen.has(o));
}

/** Fold the report of an input that was applied at once into the report of the advance it happened in. */
function mergeReports(into: AdvanceReport, from: AdvanceReport): void {
  for (const e of from.events) into.events.push(e);
  for (const o of from.ops) into.ops.push(o);
  for (const c of from.commands) into.commands.push(c);
  for (const d of from.departures) into.departures.push(d);
  for (const a of from.arrivals) into.arrivals.push(a);
  for (const id of from.replan) into.replan.push(id);
  if (from.frameChange) into.frameChange = from.frameChange;
  if (from.merged) for (const m of from.merged) (into.merged ??= []).push(m);
}

function clampControls(inputs: ControlInputs): ControlInputs {
  const c = cloneControls(inputs);
  const clampUnit = (x: number): number => (Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0);
  c.pitch = clampUnit(c.pitch);
  c.yaw = clampUnit(c.yaw);
  c.roll = clampUnit(c.roll);
  c.translate.x = clampUnit(c.translate.x);
  c.translate.y = clampUnit(c.translate.y);
  c.translate.z = clampUnit(c.translate.z);
  c.throttle = Number.isFinite(c.throttle) ? Math.max(0, Math.min(1, c.throttle)) : 0;
  return c;
}

/** Fractions of the threshold watch: within 10 % of a temperature limit, above 80 % of a joint limit, a probe within 2 s of the ground. */
export const WATCH_TEMPERATURE_FRACTION = 0.9;
export const WATCH_JOINT_FRACTION = 0.8;
export const WATCH_GROUND_TIME = 2;

/** True when a vessel is close to a threshold outcome ("threshold watch"). */
export function underThresholdWatch(v: Vessel): boolean {
  const st = structureOf(v);
  if (v.gLoad > WATCH_JOINT_FRACTION * st.minJointG) return true;
  for (const p of v.parts) {
    if (p.stress > 0) return true;
    const surfaces = p.def.thermal?.surfaces;
    if (surfaces) for (let k = 0; k < surfaces.length; k++) if (p.temps[k]! > WATCH_TEMPERATURE_FRACTION * surfaces[k]!.maxTemp) return true;
    for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full') && m.envelope !== null && m.envelope !== 'safe') return true;
  }
  if (Number.isFinite(v.groundClearance)) {
    // Descent rate from the last step's clearance is not kept: the vessel's speed bounds it.
    const speed = v3.len(v.aero.airVelocity);
    if (v.groundClearance < WATCH_GROUND_TIME * Math.max(speed, 1)) return true;
  }
  return false;
}

/**
 * Reach between two spheres about one body (ARCHITECTURE 6.2 `tau`, 7.3): the distance between them, the
 * closing speed along the line, the join distance of the pair, and whether they join or have parted.
 */
export function pairReach(claim: IslandDeps['rules']['claim'], a: { r: Vec3; v: Vec3; radius: number }, b: { r: Vec3; v: Vec3; radius: number }): Omit<Reach, 'vesselId'> {
  const d = v3.sub(b.r, a.r);
  const range = v3.len(d);
  const distance = range - a.radius - b.radius;
  const closingSpeed = range > 0 ? -v3.dot(d, v3.sub(b.v, a.v)) / range : 0;
  const joinDistance = claim.joinDistanceBase + claim.joinClosingTime * Math.max(0, closingSpeed);
  return { distance, closingSpeed, joinDistance, joins: distance < joinDistance, parted: distance > claim.islandPartFactor * joinDistance, tau: reachTime(distance - joinDistance, closingSpeed, claim.reachAcceleration) };
}

/** Time to close `gap` metres at `closingSpeed` with the worst-case mutual acceleration, s. */
export function reachTime(gap: number, closingSpeed: number, acceleration: number): number {
  if (gap <= 0) return 0;
  // gap = u t + a t^2 / 2 with u the closing speed (negative = opening): the positive root.
  const u = closingSpeed;
  return (-u + Math.sqrt(u * u + 2 * acceleration * gap)) / acceleration;
}
