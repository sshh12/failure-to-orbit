/**
 * THE OBJECTIVES OF ONE CRAFT (brief scope F): a milestone
 * observer attached to a CRAFT ID, standing on its own. It is fed by its host with
 *   - the events of the islands and of the objects outside them (`HostListener.events`): `heard`;
 *   - the island's member that holds the craft, after an advance (`observe`: at the control-tick cadence at
 *     least; a session that wants the flight record's peaks of every tick calls it after every step);
 *   - the changes of sphere of influence of that member and the vessels it sheds.
 * It reads the craft's vessel through its island and never changes anything. It follows the craft through
 * lineage: the vessel that holds the craft now is asked for by craft id (`ObjectiveSource.vesselOf`: the
 * craft's own id while it flies alone, the assembly's once it is docked).
 *
 * ANOTHER CRAFT'S LOSS DOES NOT FAIL IT. The crew, the stages, the canopies and the lift-off it keeps are
 * those of its own craft's vessel; an event of any other vessel is not its business (lead decision of
 * 2026-11-30: a pilot's second ship that burns up does not fail the objectives of the craft the pilot flies).
 *
 * The rules and the flight record are the modules the single-clock host's `MissionWatch` used until
 * session-switch (milestones.ts, flightRecord.ts: `MilestoneEvaluator`, `FlightRecord`), and what is read of the
 * vessel is read as the view reads a member (`viewOfMember`, `comOf`), so a flight observed here has the same
 * milestones with the same numbers, to the bit, as the flight observed there.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { MilestoneRecord, Patch, SimEvent, SimSnapshot, SurfaceTarget } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyFrames, Island } from '@/sim/island';
import { buildSurfaceTargets } from '@/sim/nav/surfaceTargets';
import { makeOrbit } from '@/sim/orbit';
import { nextRadiusCrossing } from '@/sim/orbit/events';
import { helmCraft, landed, radarAltitude, structureOf } from '@/sim/vessel';
import { anyEngineBurning } from '@/sim/modules/engine';
import type { Vessel } from '@/sim/vessel';
import { comOf, type ViewVessel } from '@/sim/view/snapshot';
import { FlightRecord } from './flightRecord';
import { MilestoneEvaluator, type MilestoneFrame, type MilestoneHost, type OrbitSummary } from './milestones';

/** Other vessels held on a surface count as "left on the surface" within this distance of the craft, m. */
const LEFT_ON_SURFACE_RANGE = 5000;

/** What an objectives observer asks of the host it is attached to. */
export interface ObjectiveSource {
  readonly frames: BodyFrames;
  readonly terrain: TerrainProvider;
  /** The time of the host's clock, s. */
  ut(): number;
  /** Id of the vessel that holds the craft `craftId` now (lineage); null when the craft is gone. */
  vesselOf(craftId: string): string | null;
  /** The island that holds `vesselId` as a member; null while it is outside every island (passive, on rails: nothing is observed of it there). */
  islandOf(vesselId: string): Island | null;
  /** The predicted patches of the craft's trajectory, brought up to date (the rules that read the path ahead). */
  patches(): readonly Patch[];
  /** Facts of the flight a milestone's standard data records beside the craft's own. */
  facts(): { incompleteQueries: number; terrainWarpClamps: number; vesselCount: number };
  /** Where every OTHER vessel that is held on the surface of `bodyId` stands, BCI of that body, m. */
  resting(bodyId: string, exceptVesselId: string): Iterable<Vec3>;
  /** A milestone was reached, or the objectives failed: for whoever presents it or sends it on. */
  emit(event: SimEvent): void;
}

export class ObjectivesObserver implements MilestoneHost {
  readonly surfaceTargets: SurfaceTarget[];
  readonly milestones: MilestoneEvaluator;
  readonly record: FlightRecord;
  failed = false;
  failureReason: string | null = null;
  crewAlive = true;
  liftoffUt: number | null = null;
  /** The vessel that last held the craft (asked for again when it no longer does). */
  private held: string | null = null;
  /** The craft's vessel as it is being observed (the rules' questions are answered from it). */
  private seen: Subject | null = null;

  /** The craft the objectives are attached to. */
  craftId: string;
  /** The scenario whose rules these are (`SimSnapshot.missionScenarioId`: the HUD finds a milestone's title there). */
  readonly scenarioId: string;

  constructor(
    defs: DefLibrary,
    scenario: ScenarioDef,
    craftId: string,
    private readonly source: ObjectiveSource,
  ) {
    this.craftId = craftId;
    this.scenarioId = scenario.id;
    this.surfaceTargets = buildSurfaceTargets(defs, scenario);
    this.milestones = new MilestoneEvaluator(scenario.milestones);
    this.record = new FlightRecord(source.frames, source.terrain, this.surfaceTargets);
  }

  /**
   * Attach the objectives to another craft: what was reached and recorded stands, and what follows is observed
   * of that craft (a session whose pilot takes another craft carries the objectives with the pilot, as the
   * single-clock host did).
   */
  attach(craftId: string): void {
    this.craftId = craftId;
    this.held = null;
  }

  /** The mission block of a snapshot. */
  get state(): SimSnapshot['mission'] {
    return { failed: this.failed, failureReason: this.failureReason, crewAlive: this.crewAlive };
  }

  /** The vessel that holds the craft now; null when the craft is gone. */
  vesselId(): string | null {
    this.held = this.source.vesselOf(this.craftId);
    return this.held;
  }

  /** The craft's vessel as a member of the island that holds it, read as the view reads it; null while no island does. */
  private locate(): Subject | null {
    const id = this.vesselId();
    const island = id !== null ? this.source.islandOf(id) : null;
    const m = island ? island.member(id!) : null;
    return island && m ? new Subject(island, m.vessel, m.orbit) : null;
  }

  fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.failureReason = reason;
    this.source.emit({ type: 'missionFailed', ut: this.source.ut(), vesselId: this.held ?? this.craftId, reason });
  }

  /** Events of the host (an island's advance, the objects outside the islands): what the objectives keep of those of the craft's own vessel. */
  heard(events: readonly SimEvent[]): void {
    if (events.length === 0) return;
    const id = this.vesselId();
    for (const ev of events) if (ev.vesselId === id) this.note(ev);
  }

  /** An event of the craft's own vessel. */
  private note(ev: SimEvent): void {
    switch (ev.type) {
      case 'stageFired':
        this.milestones.noteStageFired(ev.stageIndex);
        this.record.stageFiredUt.set(ev.stageIndex, ev.ut);
        break;
      case 'clampsReleased':
        if (this.liftoffUt === null) this.liftoffUt = ev.ut;
        break;
      case 'chuteDeployed': {
        const a = this.locate();
        if (a) this.milestones.noteChuteDeployed(ev.mode, this.record.chuteDeployData(a.vessel, a.bodyId, ev.mode));
        break;
      }
      case 'crewLost':
        this.crewAlive = false;
        this.fail(`Crew lost: ${ev.cause}`);
        break;
      default:
        break;
    }
  }

  /** The craft's vessel shed a vessel at `ut` (a stage, a fairing: the rules count what separated since a stage fired). */
  noteSeparation(ut: number): void {
    this.record.separations.push(ut);
  }

  /** The craft's vessel changed its sphere of influence at `ut`; `predictedUt` is what its plan had said. */
  noteSoiChange(fromBodyId: string, toBodyId: string, ut: number, predictedUt: number | null): void {
    if (fromBodyId !== toBodyId) this.milestones.noteSoiChange(fromBodyId, toBodyId, this.source.frames.info(toBodyId).parentId === fromBodyId, ut, predictedUt);
  }

  /**
   * After a physics step (dt > 0) or a rails advance (dt = 0) of the island that holds the craft: the record's
   * peaks, the milestone rules (`full`: also those that read orbit elements and patches), the crew. Nothing is
   * observed while no island holds the craft's vessel, nor once the objectives have failed: a piece of a lost craft that
   * falls through the air reaches nothing.
   */
  observe(dt: number, full: boolean): void {
    if (this.failed) return;
    const a = this.locate();
    if (!a) return;
    this.seen = a;
    const v = a.vessel;
    const com = a.com();
    const comRadius = v3.len(com.r);
    const touching = this.record.observe(v, a.bodyId, dt, a.r, a.v);
    const frame: MilestoneFrame = {
      ut: this.source.ut(),
      vesselId: v.id,
      bodyId: a.bodyId,
      // Altitude and vertical speed of the centre of mass (what the read-outs and the records show).
      altitude: comRadius - this.source.frames.info(a.bodyId).radius,
      verticalSpeed: v3.dot(com.v, com.r) / comRadius,
      dynamicPressure: v.aero.q,
      engineBurning: anyEngineBurning(v),
      prelaunch: v.hold?.kind === 'clamps',
      // (What stands or sleeps on a deck under way is not on land.)
      restingOnLand:
        (landed(v) && (v.hold!.kind === 'asleep' || v.hold!.kind === 'fixed')) ||
        (v.surface === 'landed' && v.contact.anyContact && v.contact.waterSubmersion === 0 && !(this.source.islandOf(v.id)?.ridesOn(v.id) ?? null)),
      restingOnWater: v.surface === 'splashed',
      touching,
      nextStage: helmCraft(v).nextStage,
      stagePending: (idx: number) => helmCraft(v).pending.some((p) => p.stageIndex === idx),
    };
    if (full) this.source.patches();
    this.milestones.observe(frame, this, full);
    if (!v.crewAlive && structureOf(v).crew > 0) {
      this.crewAlive = false;
      this.fail('Crew lost');
    }
    this.seen = null;
  }

  /** Times at which an armed altitude-crossing rule would be passed on the conic of the craft's vessel `a` (a warp ladder stops for them). */
  altitudeAlarms(a: Pick<ViewVessel, 'bodyId' | 'orbit'>, com: { r: Vec3; v: Vec3 }): number[] {
    const armed = this.milestones.armedAltitudes(a.bodyId);
    if (armed.length === 0) return [];
    const body = this.source.frames.info(a.bodyId);
    const ut = this.source.ut();
    const o = a.orbit ?? makeOrbit(a.bodyId, body.mu, com.r, com.v, ut);
    const out: number[] = [];
    for (const x of armed) {
      const t = nextRadiusCrossing(o, body.radius + x.altitude, x.direction === 'ascending' ? 1 : -1, ut);
      if (t !== null && Number.isFinite(t)) out.push(t);
    }
    return out;
  }

  // ---------------------------------------------------------------------------- milestone host

  /** The craft's vessel while the rules ask about it: the one being observed, else where it is now. */
  private subject(): Subject {
    const a = this.seen ?? this.locate();
    if (!a) throw new Error(`objectives of ${this.craftId}: asked about a craft no island holds`);
    return a;
  }

  standardData(): Record<string, number> {
    const a = this.subject();
    return this.record.standardData(a.vessel, a.bodyId, a.env, a.com(), this.source.ut(), { liftoffUt: this.liftoffUt, ...this.source.facts() });
  }

  radarAltitude(): number {
    const a = this.subject();
    return radarAltitude(a.vessel, a.env);
  }

  orbit(): OrbitSummary {
    const a = this.subject();
    const s = a.com();
    const body = this.source.frames.info(a.bodyId);
    const o = a.orbit ?? makeOrbit(a.bodyId, body.mu, s.r, s.v, this.source.ut());
    const c = o.conic;
    const rp = c.p / (1 + c.e);
    const closed = o.period !== null;
    return { closed, periapsisAltitude: rp - body.radius, apoapsisAltitude: closed ? 2 / o.alpha - rp - body.radius : Infinity, eccentricity: c.e, inclination: c.inc, period: o.period };
  }

  currentPatches(): readonly Patch[] {
    return this.source.patches();
  }

  bodyRadius(bodyId: string): number {
    return this.source.frames.info(bodyId).radius;
  }

  touchdownData(): Record<string, number> {
    const a = this.subject();
    return this.record.touchdownData(a.vessel, a.bodyId, a.env);
  }

  separatedSince(stageIndex: number): number {
    return this.record.separatedSince(stageIndex);
  }

  vesselsLeftOnSurface(bodyId: string): number {
    const a = this.subject();
    let n = 0;
    for (const r of this.source.resting(bodyId, a.vessel.id)) if (v3.dist(r, a.vessel.r) < LEFT_ON_SURFACE_RANGE) n++;
    return n;
  }

  emit(record: MilestoneRecord): void {
    this.source.emit({ type: 'milestone', ut: record.ut, vesselId: this.held ?? this.craftId, milestone: record });
  }
}

/**
 * THE CRAFT'S VESSEL AS THE VIEW READS A MEMBER OF AN ISLAND (`viewOfMember` of src/sim/view: the same members, by
 * the same rule), WITH WHAT COSTS ASKED FOR ONLY WHEN IT IS READ. An observer looks at
 * its craft after every step of its session; of the view's entry it reads the vessel, the body and the state
 * about it at every step, and the environment (the island's `environmentOf`: gravity, air, ground) only when a
 * milestone is reached and its data are taken. Building the whole entry at every step cost 0.6 microseconds of a
 * step of 6.
 */
class Subject {
  readonly bodyId: string;
  /** Position and velocity of the vessel's origin about the body: the vessel's own, or, in an island that integrates offsets from a reference orbit, the island's. */
  readonly r: Vec3;
  readonly v: Vec3;
  private environment: ViewVessel['env'] | null = null;

  constructor(
    private readonly island: Island,
    readonly vessel: Vessel,
    readonly orbit: ViewVessel['orbit'],
  ) {
    this.bodyId = island.bodyId;
    const s = island.reference !== null ? island.stateOf(vessel.id)! : null;
    this.r = s ? s.r : vessel.r;
    this.v = s ? s.v : vessel.v;
  }

  /** The environment of the vessel at the island's tick: asked of the island once, when first read. */
  get env(): ViewVessel['env'] {
    return (this.environment ??= this.island.environmentOf(this.vessel.id)!);
  }

  /** The state of the centre of mass, by the view's own function (it reads the vessel and the state about the body). */
  com(): { r: Vec3; v: Vec3 } {
    return comOf(this as unknown as ViewVessel);
  }
}

/**
 * The vessel that holds the craft `craftId` now, by the directory's rows (lineage: a craft keeps its id through
 * docking and undocking, and the row that lists it is the vessel it is part of); `hint`: the vessel that held
 * it when last asked, looked at first. Null when no live row lists it.
 */
export function vesselOfCraft(rows: ReadonlyMap<string, { readonly id: string; readonly status: string; readonly crafts: readonly { readonly craftId: string }[] }>, craftId: string, hint: string | null): string | null {
  // (THE HINT FIRST, WITH NOTHING ALLOCATED: an observer asks after every step of its session, and the craft is
  // nearly always where it was: request session-switch-2.)
  if (hint !== null) {
    const rec = rows.get(hint);
    if (rec !== undefined && rec.status !== 'tombstone') {
      const crafts = rec.crafts;
      for (let i = 0; i < crafts.length; i++) if (crafts[i]!.craftId === craftId) return hint;
    }
  }
  const lists = (id: string): boolean => {
    const rec = rows.get(id);
    return rec !== undefined && rec.status !== 'tombstone' && rec.crafts.some((c) => c.craftId === craftId);
  };
  if (lists(craftId)) return craftId;
  for (const rec of rows.values()) if (rec.status !== 'tombstone' && rec.crafts.some((c) => c.craftId === craftId)) return rec.id;
  return null;
}
