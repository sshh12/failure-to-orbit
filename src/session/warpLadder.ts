/**
 * The warp ladder of a session's clock (`WARP_LEVELS`; v1's warp rules): the
 * highest level the pilot's situation admits, why, and the next event that bounds it. Levels 0-3 are
 * physics warp (more steps), the rest rails warp. The host asks before it advances; the rules are v1's.
 */
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS } from '@/core/contracts/defs';
import type { TimeLimitKind, TimeView } from '@/core/contracts/net';
import type { Patch, SimSnapshot } from '@/core/contracts/sim';
import { TERRAIN_LOADING } from '@/core/contracts/terrain';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyDef, ModuleType } from '@/core/contracts/defs';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { lookAheadWarpIndex, maxWarpIndexForAltitude, nextWarpEvent, warpFactor, type WarpEvent } from '@/sim/orbit/warp';
import type { ManeuverNode } from '@/core/contracts/sim';
import type { BodyFrames, FarSet, IntegrationCause, Island } from '@/sim/island';
import { WARP_CLAMP_RADAR_ALTITUDE } from '@/sim/island/terrainPolicy';
import { landed } from '@/sim/support/hold';
import { drivingWords, radarAltitude, structureOf } from '@/sim/vessel';
import type { Planning, PlanSubject } from '@/sim/view/planning';
import type { Presenter } from '@/sim/view/presenter';
import { privateClockView, type ViewVessel } from '@/sim/view/snapshot';

/** What the ladder reads of its session when it is asked about the pilot's vessel (`refreshFor`). */
export interface LadderHost {
  readonly frames: BodyFrames;
  readonly view: Pick<Presenter, 'focus' | 'subject' | 'present' | 'empty' | 'envOf'>;
  /** The pilot's island. */
  readonly island: Pick<Island, 'terrainFinalUnder' | 'integrationCause' | 'members'>;
  readonly plan: Pick<Planning, 'patches' | 'nodes' | 'burnLeadFor' | 'nodeEvent'>;
  /** The objectives' altitude alarms on the pilot's conic; null when the pilot's craft has no objectives. */
  readonly mission: { altitudeAlarms(a: ViewVessel, com: PlanSubject['com']): number[] } | null;
  readonly ut: number;
  readonly railsWarpActive: boolean;
  /**
   * What the clock is held for, as a sentence: the terrain authority's refusal when it has refused ground the
   * clock needs, the craft whose seat was taken before it could enter its island, else `TERRAIN_LOADING`.
   * Null = the clock is not held. (The question itself asks the terrain authority for what is needed.)
   */
  heldFor(): string | null;
  mustIntegrate(): boolean;
}

/** What the ladder reads of its host when an event is due at the very tick of a rails advance (`dueReason`). */
export interface LadderClock {
  readonly far: Pick<FarSet, 'nextRun'>;
  readonly tick: number;
}

/** Inertial body rate above which rails warp is refused, rad/s. */
export const ROTATION_WARP_LIMIT = 0.5 * DEG;

const RAILS_REFUSED = 'Cannot warp on rails while under acceleration, in an atmosphere or near terrain';
const ROTATING_REFUSED = 'Cannot warp while rotating';
/** What a clock says that waits for ground on its way from the tiles (the terrain rule below 300 m; a held clock without a refusal). */
export { TERRAIN_LOADING };
const HOLDS_THE_CLOCK: Record<Exclude<IntegrationCause, ModuleType>, string> = {
  staging: 'is in a stage sequence',
  contact: 'is on the ground or in the water',
  atmosphere: 'is in an atmosphere',
  terrain: 'is close to the ground',
  margin: 'is close to another vessel',
  entry: 'is about to enter an atmosphere or to meet the ground',
};

/** What a vessel is doing that holds the pilot's clock, in the words of the refusal that names it. */
export const holdsTheClock = (cause: IntegrationCause): string => (cause in HOLDS_THE_CLOCK ? HOLDS_THE_CLOCK[cause as keyof typeof HOLDS_THE_CLOCK] : drivingWords(cause as ModuleType));

/** What the ladder is told about the pilot's vessel when it is asked. */
export interface LadderSubject {
  /** The vessel is gone. */
  gone: boolean;
  /** Something in the island must be integrated. */
  mustIntegrate: boolean;
  /** ANOTHER vessel is what must be integrated (the pilot's own need not be): which, and why. Null = the pilot's own, or nothing. */
  blocker: { vesselId: string; name: string; cause: IntegrationCause } | null;
  held: boolean;
  /** Body rate, rad/s, and whether a rails advance is already under way (a turning vessel then keeps its rate). */
  rate: number;
  railsWarpActive: boolean;
  ut: number;
  bodyId: string;
  bodyDef: BodyDef;
  /** Altitude of the centre of mass above the body's surface of reference (its spheroid; the sphere of its radius without a shape): what the altitude limits of the levels are stated above. */
  altitude: number;
  /** Centre-of-mass state about the body. */
  com: { r: Vec3; v: Vec3 };
  patches: readonly Patch[];
  /** The nodes with how long before each its burn begins; asked only when the ladder looks ahead along the trajectory. */
  nodes(): { node: ManeuverNode; burnLead: number }[];
  /** Times at which an armed altitude rule would be passed on the current conic. */
  alarms(): number[];
  /** The earliest lead time of a node ahead (what a held vessel's warp looks out for). */
  nodeEvent(): WarpEvent | null;
  /** Below the terrain rule's radar altitude with terrain data that is not final yet. */
  terrainLoading: boolean;
  /**
   * The clock is HELD for ground that is not in memory (`LadderHost.heldFor`: the body of an away world a
   * vessel is within reach of, the disc under one, a craft that waits for its ground outside the island its
   * seat was taken in): the sentence that says so, the terrain authority's refusal when it has refused the
   * load for its budget. Null = it is not held.
   */
  terrainHold: string | null;
}

export class WarpLadder {
  index = 0;
  max = MAX_PHYSICS_WARP_INDEX;
  limitedBy: string | null = null;
  /** What kind of limit `limitedBy` is (TimeView.limitedBy.kind): set where the sentence is chosen. */
  limitKind: TimeLimitKind | null = null;
  /** The vessels the limit is about, when it is another vessel's doing (`TimeLimit.vesselIds`). */
  limitVessels: string[] = [];
  event: WarpEvent | null = null;
  terrainClampActive = false;

  constructor(private readonly system: BodySystem) {}

  /** The clock blocks of a snapshot for a pilot alone on this ladder's private clock, at `tick`; `onRails`: the last advance was a rails advance. */
  blocks(tick: number, onRails: boolean): { time: TimeView; warp: SimSnapshot['warp'] } {
    const rate = warpFactor(this.index);
    return {
      // One private clock nobody else is on: the pilot's tick is the live tick.
      time: privateClockView(tick, rate, warpFactor(this.max), this.limitedBy === null ? null : { kind: this.limitKind ?? 'event', text: this.limitedBy, vesselIds: this.limitVessels }),
      warp: { index: this.index, factor: rate, maxIndex: this.max, limitedBy: this.limitedBy, onRails },
    };
  }

  /**
   * Why the clock can only move on by integrating when a rails advance has an event due at this very tick: the
   * atmosphere entry of a vessel outside the island (it needs a run there) names that vessel.
   */
  dueReason(w: LadderClock): string {
    const run = w.far.nextRun();
    return run !== null && run.tick <= w.tick ? `${run.object.vessel.name} is entering an atmosphere` : 'event due';
  }

  /** `refresh` with what the host's state says of the pilot's vessel, its plan and its terrain. */
  refreshFor(w: LadderHost): void {
    if (w.view.empty) {
      // NOBODY IS IN THE UNIVERSE: there is no vessel whose situation could admit a level; the clock runs, at the
      // physics levels, as it does for a pilot whose craft is gone ('No vessel'), and a hold for ground is still said.
      const hold = w.heldFor();
      this.terrainClampActive = false;
      this.max = hold !== null ? 0 : MAX_PHYSICS_WARP_INDEX;
      this.limitedBy = hold ?? 'No vessel';
      this.limitKind = hold !== null ? 'held' : 'physics';
      this.limitVessels = [];
      this.event = null;
      return;
    }
    const a = w.view.focus();
    const v = a.vessel;
    const base = w.frames.base(a.bodyId);
    const subject = w.view.subject();
    const com = subject.com;
    const present = w.view.present;
    // Terrain rule: 1x below 300 m radar altitude until final data is resident.
    const terrainLoading =
      present && v.hold === null && base.hasTerrain && v.groundClearance < WARP_CLAMP_RADAR_ALTITUDE + structureOf(v).boundingRadius && radarAltitude(v, w.view.envOf(a)) < WARP_CLAMP_RADAR_ALTITUDE && !w.island.terrainFinalUnder(v.id);
    // Rails warp refused for ANOTHER vessel of the island (a ship flying its entry unattended): the refusal names it.
    const must = present && w.mustIntegrate();
    let blocker: LadderSubject['blocker'] = null;
    if (must && w.island.integrationCause(v.id) === null) {
      for (const m of w.island.members) {
        const cause = w.island.integrationCause(m.vessel.id);
        if (cause === null) continue;
        blocker = { vesselId: m.vessel.id, name: m.vessel.name, cause };
        break;
      }
    }
    this.refresh({
      gone: !present,
      mustIntegrate: must,
      blocker,
      held: landed(v),
      rate: v3.len(v.w),
      railsWarpActive: w.railsWarpActive,
      ut: w.ut,
      bodyId: a.bodyId,
      bodyDef: base.def,
      altitude: w.frames.altitudeAt(a.bodyId, com.r, w.ut),
      com,
      patches: w.plan.patches.current,
      nodes: () => w.plan.nodes.map((node) => ({ node, burnLead: w.plan.burnLeadFor(subject, node) })),
      alarms: () => (w.mission !== null ? w.mission.altitudeAlarms(a, com) : []),
      nodeEvent: () => w.plan.nodeEvent(subject),
      terrainLoading,
      terrainHold: w.heldFor(),
    });
  }

  /** Recompute the highest allowed level, why, and the next warp-limiting event. */
  refresh(s: LadderSubject): void {
    let max = WARP_LEVELS.length - 1;
    let limitedBy: string | null = null;
    let kind: TimeLimitKind | null = null;
    let event: WarpEvent | null = null;
    if (s.gone) {
      max = MAX_PHYSICS_WARP_INDEX;
      limitedBy = 'No vessel';
      kind = 'physics';
    } else if (s.mustIntegrate) {
      max = MAX_PHYSICS_WARP_INDEX;
      limitedBy = s.blocker ? `Cannot warp on rails: ${s.blocker.name} ${holdsTheClock(s.blocker.cause)}` : RAILS_REFUSED;
      kind = 'physics';
    } else if (!s.held && s.rate > ROTATION_WARP_LIMIT && !s.railsWarpActive) {
      max = MAX_PHYSICS_WARP_INDEX;
      limitedBy = ROTATING_REFUSED;
      kind = 'physics';
    } else if (s.held) {
      // Landed: any level; the only events are node lead times.
      event = s.nodeEvent();
      const la = lookAheadWarpIndex(s.ut, event);
      if (la < max) {
        max = Math.max(la, MAX_PHYSICS_WARP_INDEX);
        limitedBy = 'Maneuver node ahead';
        kind = 'event';
      }
    } else {
      let idx = maxWarpIndexForAltitude(s.bodyDef, s.altitude);
      if (idx < max) {
        limitedBy = 'Altitude too low for a higher warp level';
        kind = 'altitude';
      }
      const nodes = s.nodes();
      const alarms = s.alarms();
      const eventFor = (level: number): WarpEvent | null =>
        nextWarpEvent({ system: this.system, ut: s.ut, bodyId: s.bodyId, r: s.com.r, v: s.com.v, patches: s.patches as Patch[], nodes, warpIndex: level, alarms });
      // The look-ahead depends on the level: step down until a level is admissible. The crossing of a
      // level's own altitude-limit shell is an event for that level alone - the next level down has its
      // own, lower shell - so it costs one level; every other event bounds all levels alike.
      for (let guard = 0; guard < WARP_LEVELS.length && idx > MAX_PHYSICS_WARP_INDEX; guard++) {
        const ev = eventFor(idx);
        const la = lookAheadWarpIndex(s.ut, ev);
        if (la >= idx) break;
        idx = ev !== null && ev.kind === 'altitudeLimit' ? idx - 1 : Math.max(la, MAX_PHYSICS_WARP_INDEX);
        limitedBy = describeEvent(ev);
        kind = ev !== null && ev.kind === 'altitudeLimit' ? 'altitude' : 'event';
      }
      max = idx;
      event = eventFor(Math.min(this.index, max));
    }
    // Terrain rule: 1x below the clamp's radar altitude until final data is resident.
    this.terrainClampActive = false;
    if (s.terrainLoading) {
      max = 0;
      limitedBy = TERRAIN_LOADING;
      kind = 'physics';
      this.terrainClampActive = true;
    }
    // The clock is held for ground that is not in memory: no time passes until it is (or until the craft that needs it is gone).
    if (s.terrainHold !== null) {
      max = 0;
      limitedBy = s.terrainHold;
      kind = 'held';
    }
    this.max = max;
    this.limitVessels = !s.gone && s.mustIntegrate && s.blocker && !s.terrainLoading && s.terrainHold === null ? [s.blocker.vesselId] : [];
    this.limitedBy = limitedBy;
    this.limitKind = limitedBy === null ? null : (kind ?? 'event');
    this.event = event;
  }
}

function describeEvent(ev: WarpEvent | null): string {
  if (!ev) return 'Event ahead';
  switch (ev.kind) {
    case 'soiChange':
      return 'Sphere of influence change ahead';
    case 'atmosphere':
      return 'Atmosphere entry ahead';
    case 'terrainProximity':
      return 'Terrain ahead';
    case 'impact':
      return 'Impact ahead';
    case 'node':
      return 'Maneuver node ahead';
    case 'altitudeLimit':
      return 'Altitude too low for this warp level';
    default:
      return 'Event ahead';
  }
}
