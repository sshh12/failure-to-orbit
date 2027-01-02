/**
 * The presentation side of a host (ARCHITECTURE 7.1 "View"): how each vessel of the clock is read for the
 * snapshot (a member of the island, an object outside it, the pilot's vessel after it is gone), the event
 * queue in the render frame, the render root, and the snapshot with its peek cache. It reads the host and
 * never changes the simulation; the host tells it what happened to the pilot's vessel.
 */
import type { SasMode } from '@/core/contracts/controls';
import type { TimeView } from '@/core/contracts/net';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Vec3 } from '@/core/math/vec3';
import { utOfTick } from '../clock';
import { IslandEnv, type Departure, type FarSet, type Island, type IslandMember } from '../island';
import type { BodyFrames } from '../island/frames';
import { vesselClearance, type Vessel } from '../vessel';
import { RenderRoot } from './frame';
import { planSubject, viewOfDeparted, viewOfFar, viewOfMember } from './host';
import type { Planning, PlanSubject } from './planning';
import { buildSnapshot, comOf, StageFigures, wreckSnapshot, type SnapshotSource, type ViewVessel } from './snapshot';
import { craftTargetHold } from './target';

/** Pending events kept for consumers that never drain the queue. */
export const MAX_PENDING_EVENTS = 1024;

/** The blocks of a snapshot that are the host's to state: its clock, its scenario, its terrain protocol, its objectives. */
export interface HostBlocks extends Pick<SnapshotSource, 'warp' | 'scenario' | 'surfaceTargets' | 'terrain' | 'milestones' | 'missionScenarioId' | 'mission' | 'cheatCounter' | 'liftoffUt'> {
  time: TimeView;
}

/** What the presenter reads of its host. */
export interface PresentedHost {
  readonly frames: BodyFrames;
  readonly plan: Planning;
  /** The pilot's island. */
  readonly island: Island;
  /**
   * False while the host has NO island of the pilot's and never had one (a universe nobody has entered; the
   * first seat taken there, while its craft waits outside for its ground): `island` is then not read. Absent =
   * it always has one.
   */
  readonly hasIsland?: boolean;
  /**
   * Every OTHER island the session sees (the islands of its clock: a ship of the pilot's that flies unattended
   * in an island of its own, whatever body it is about). A vessel of the roster that is a member of one of
   * them is in the snapshot as a member there: tier 'full', solid at the clock's tick, and said to be behind
   * (`presence`, `timeOffset`) while its island stands at an earlier tick. Absent or empty: a host of one island.
   */
  readonly islands?: readonly Island[];
  readonly far: FarSet;
  /** Every vessel of the clock in the order the snapshot lists them, and those that are gone since the last control tick. */
  readonly roster: readonly Vessel[];
  readonly gone: ReadonlySet<Vessel>;
  /**
   * The pilot's vessel. NULL: THE HOST HAS NO VESSEL AND NEVER HAD ONE (a universe nobody has entered: a scenario
   * whose start is of kind 'none', until the first craft is taken). Nothing is then in view (`Presenter.empty`):
   * the snapshot names neither an active nor a followed vessel.
   */
  readonly active: Vessel | null;
  /**
   * False while the viewer sits in no vessel (it left its seat and has taken no other; what it follows is a
   * piece nobody can be seated in): the snapshot names no active vessel and states the neutral singleton blocks
   * (`SimSnapshot.activeVesselId`); `active` is then the vessel the frame still follows, which the snapshot
   * names as `followedVesselId`. Absent = always seated. (A vessel that is gone is sat in by nobody: the
   * snapshot does not ask this while `present` is false.)
   */
  readonly seated?: boolean;
  readonly tick: number;
  readonly stepCount: number;
  readonly revision: number;
  /** Changes whenever the state a snapshot shows may have changed (the peek cache's key). */
  readonly stateSerial: number;
  /** The callsign of an account, as far as the host knows it (`CraftSnapshot.ownerCallsign`). */
  callsignOf(accountId: string): string | null;
  /** Who flies a vessel outside the pilot's island, as the host was told; null: nobody, or not known. Absent: nobody else flies. */
  pilotOf?(vesselId: string): string | null;
  /** Bring the plan and the clock's limits up to date (called before a snapshot is built). */
  refresh(): void;
  blocks(): HostBlocks;
}

export class Presenter {
  readonly root: RenderRoot;
  private readonly figures: StageFigures;
  /** The pilot's vessel was removed with nothing to take over yet: what it last was, and what is kept in view of it. */
  private lost: ViewVessel | null = null;
  /** The state it came to its end in, and when: what is kept in view goes on from there. */
  private end: { r: Vec3; v: Vec3; ut: number } | null = null;
  private keeps = false;
  /** The mission time last shown of the pilot's vessel: where the clock stands once it is lost. */
  private met = 0;
  private readonly lostEnv: IslandEnv;
  private events: SimEvent[] = [];
  private eventsView: SimEvent[] | null = null;
  private peekCache: SimSnapshot | null = null;
  private peekSerial = -1;

  constructor(
    private readonly h: PresentedHost,
    renderRoot: 'soiBody' | 'rootBody',
  ) {
    this.root = new RenderRoot(h.frames, renderRoot);
    this.figures = new StageFigures(h.frames);
    this.lostEnv = new IslandEnv(h.frames.terrain, null);
    h.plan.resolveTarget = (vesselId) => {
      const e = this.vesselById(vesselId);
      // (A held ship stands where it is: there is no trajectory of it to forecast approaches on.)
      return e && e.heldOffset === null ? { bodyId: e.bodyId, ...comOf(e), revision: e.revision } : null;
    };
  }

  private vesselById(vesselId: string): ViewVessel | null {
    const v = this.h.roster.find((x) => x.id === vesselId);
    return v ? this.entry(v) : null;
  }

  /** The targeted vessel as the view reads it; null without a vessel or port target, or once it is gone. */
  target(): ViewVessel | null {
    const craft = this.h.plan.targetCraft;
    return craft && this.present ? this.vesselById(craft.vesselId) : null;
  }

  /** The direction (ROOT axes, unit) a SAS target mode holds now; null when there is nothing to hold. */
  targetHold(mode: SasMode): Vec3 | null {
    const t = this.target();
    return t ? craftTargetHold(this.h.frames.system, mode, this.focus(), t, this.h.plan.targetCraft!, utOfTick(this.h.tick)) : null;
  }

  /** The pilot's vessel exists (false once it is gone and nothing has taken over, and while the host has none at all: `empty`). */
  get present(): boolean {
    return this.lost === null && this.h.active !== null;
  }

  /**
   * NOTHING IS IN VIEW: the host has no vessel and never lost one (a universe nobody has entered). There is then
   * no focus and no subject (`focus()` and `subject()` are not asked), and the snapshot names no vessel.
   */
  get empty(): boolean {
    return this.lost === null && this.h.active === null;
  }

  /** The pilot's island; null while the host has none (`PresentedHost.hasIsland`). */
  private island(): Island | null {
    return this.h.hasIsland === false ? null : this.h.island;
  }

  /** The island of the session that holds `v` as a member, with the member: the pilot's, or another the session sees. Null when none does. */
  private memberOf(v: Vessel): { island: Island; member: IslandMember } | null {
    const h = this.h;
    const mine = this.island();
    const m = mine !== null ? mine.member(v.id) : undefined;
    if (mine !== null && m && m.vessel === v) return { island: mine, member: m };
    if (h.islands) {
      for (const island of h.islands) {
        const other = island.member(v.id);
        if (other && other.vessel === v) return { island, member: other };
      }
    }
    return null;
  }

  /** A vessel of the roster as the view reads it, brought to the clock's tick; null when it is gone. */
  entry(v: Vessel): ViewVessel | null {
    const h = this.h;
    if (h.gone.has(v)) return null;
    const at = this.memberOf(v);
    if (at) return viewOfMember(at.island, at.member, at.island === this.island() ? at.island.tick : h.tick);
    const o = h.far.find(v.id);
    const e = o && o.vessel === v ? viewOfFar(h.far, o, h.tick) : null;
    if (e) e.pilot = h.pilotOf?.(v.id) ?? null;
    return e;
  }

  /** The pilot's vessel as the view reads it (what it last was once it is gone). Not asked while nothing is in view (`empty`). */
  focus(): ViewVessel {
    if (this.lost) return this.lost;
    const active = this.h.active;
    if (active === null) throw new Error('the view has no focus: nothing is in view');
    return this.entry(active)!;
  }

  subject(): PlanSubject {
    const a = this.focus();
    const h = this.h;
    // (The plan looks for the ground ahead on the surface the craft has: the stable one of an away body only while its island holds that body for it.)
    const ground = this.present && h.frames.awayGround(a.bodyId) && (this.island()?.hasGround(a.vessel.id) ?? false) ? a.bodyId : null;
    return planSubject(a, this.present, h.tick, h.stepCount, () => this.envOf(a), ground);
  }

  /** The environment of the read-outs of a vessel in view, at the clock's tick. */
  envOf(e: ViewVessel): VesselEnvironment {
    const h = this.h;
    const ut = utOfTick(h.tick);
    if (e === this.lost) return h.frames.aim(this.lostEnv, e.bodyId, e.r, ut);
    const at = this.memberOf(e.vessel);
    if (at) return at.island.environmentOf(e.vessel.id)!;
    const o = h.far.find(e.vessel.id);
    return o ? h.far.envOf(o, ut) : e.env;
  }

  /** Clearance between the part envelopes of two vessels on the same body, m (null when unknown ids or different bodies). */
  clearance(vesselIdA: string, vesselIdB: string): number | null {
    const find = (id: string): ViewVessel | null => {
      const v = this.h.roster.find((x) => x.id === id);
      return v ? this.entry(v) : null;
    };
    const p = find(vesselIdA);
    const q = find(vesselIdB);
    if (!p || !q || p.bodyId !== q.bodyId) return null;
    return vesselClearance(p.vessel, q.vessel);
  }

  // -------------------------------------------------------------------------------- what the host tells

  /**
   * An event into the queue. `bodyId`: the SOI body its positions were produced about (an event of a vessel's
   * step); `island`: the island whose step produced it (default: the pilot's), whose reference orbit they are
   * offsets from while it is about that body.
   */
  push(e: SimEvent, bodyId?: string, island?: Island): void {
    if (bodyId !== undefined) {
      const from = island ?? this.island();
      this.root.noteEvent(e, bodyId, from !== null && from.bodyId === bodyId ? from.reference : null);
    }
    this.events.push(e);
    if (this.events.length > MAX_PENDING_EVENTS) this.events.splice(0, this.events.length - MAX_PENDING_EVENTS);
    this.eventsView = null;
  }

  /** The events of one advance of an island (default: the pilot's), each with the body its positions were produced about (`eventBodies`). */
  pushAll(events: readonly SimEvent[], bodyNow: string, island?: Island): void {
    const bodies = eventBodies(events, bodyNow);
    for (let i = 0; i < events.length; i++) this.push(events[i]!, bodies[i], island);
  }

  clearEvents(): void {
    this.events.length = 0;
    this.eventsView = null;
  }

  /**
   * A session starts (again) with the pilot's vessel about `bodyId`: the first frame has its origin there, no epoch
   * before it. A session that starts with nobody in it names the body its frame is at (the body of its site).
   */
  reset(bodyId: string): void {
    this.lost = null;
    const mine = this.island();
    this.root.reset(bodyId, mine !== null && mine.bodyId === bodyId ? mine.reference : null);
  }

  /** The pilot's vessel left the island for good. */
  lose(d: Departure): void {
    this.lost = viewOfDeparted(this.h.frames, this.lostEnv, d, this.h.tick);
    this.end = { r: this.lost.r, v: this.lost.v, ut: d.ut };
  }

  /** Nothing takes the lost vessel's place: its wreck stays in view. */
  keepWreck(): void {
    this.keeps = true;
  }

  /** The lost vessel where it would be by now: the world it was lost in goes on. */
  private lostAt(ut: number): ViewVessel {
    return { ...this.lost!, ...this.h.frames.afterEnd(this.lost!.bodyId, this.end!, this.end!.ut, ut) };
  }

  /** The pilot has a vessel again. */
  regain(): void {
    this.lost = null;
    this.keeps = false;
  }

  /** The render root follows the pilot's vessel: to its SOI body, or to its island's reference orbit (a new one after every rebase). True when it moved. With nothing in view it stays where it is. */
  follow(): boolean {
    if (this.empty) return false;
    const a = this.focus();
    return this.root.follow(a.bodyId, a.frame ? a.frame.reference : null);
  }

  // ------------------------------------------------------------------------------------------ snapshot

  private build(lag: number): SimSnapshot {
    const h = this.h;
    if (this.lost !== null) this.lost = this.lostAt(utOfTick(h.tick));
    h.plan.noteTargetRevision(utOfTick(h.tick));
    h.refresh();
    // The render root is at the pilot's vessel whatever replaced its island's reference orbit since the host last said so (a member that was the anchor left).
    if (this.present) this.follow();
    const vessels: ViewVessel[] = [];
    for (const v of h.roster) {
      const e = this.entry(v);
      if (e) vessels.push(e);
    }
    if (!this.eventsView) this.eventsView = this.events.map((ev) => this.root.eventInFrame(ev));
    const s = buildSnapshot({
      ...h.blocks(),
      frames: h.frames,
      planning: h.plan,
      root: this.root,
      callsignOf: (accountId) => h.callsignOf(accountId),
      figures: this.figures,
      tick: h.tick,
      lag,
      revision: h.revision,
      vessels,
      focus: this.present ? vessels.find((e) => e.vessel === h.active)! : this.lost,
      focusPresent: this.present,
      seated: h.seated !== false,
      wreck: this.lost !== null && this.keeps ? wreckSnapshot(h.frames, this.lostAt(utOfTick(h.tick) - lag), utOfTick(h.tick) - lag) : null,
      subject: this.empty ? null : this.subject(),
      envOf: (e) => this.envOf(e),
      target: h.plan.targetCraft ? (vessels.find((e) => e.vessel.id === h.plan.targetCraft!.vesselId) ?? null) : null,
      events: this.eventsView,
    });
    if (s.activeVesselId !== null) this.met = s.readouts.met;
    else if (this.lost !== null) s.readouts.met = this.met;
    return s;
  }

  /** The snapshot at the presentation time, `lag` seconds behind the state; the event queue and the rebase are drained. */
  snapshot(lag: number): SimSnapshot {
    const s = this.build(lag);
    // The rebase is drained like the events: the next snapshot starts from this frame.
    this.root.drain();
    this.events = [];
    this.eventsView = null;
    this.peekCache = null;
    return s;
  }

  /** The snapshot of the state itself; nothing is drained. */
  peek(): SimSnapshot {
    const h = this.h;
    if (this.peekCache && this.peekSerial === h.stateSerial && !h.plan.patchesDirty) return this.peekCache;
    const s = this.build(0);
    this.peekCache = s;
    this.peekSerial = h.stateSerial;
    return s;
  }
}

/**
 * The body each event of one advance of an island is about, the island being about `bodyNow` after it. The
 * events come in the order they happened, and a hand-over states itself (`soiChange`, one per member): what
 * precedes it happened about the body the island left (an explosion in the very tick of a hand-over), what
 * follows about the body it entered.
 */
export function eventBodies(events: readonly SimEvent[], bodyNow: string): string[] {
  let body = bodyNow;
  for (const e of events) {
    if (e.type !== 'soiChange') continue;
    body = e.fromBodyId;
    break;
  }
  return events.map((e) => {
    if (e.type === 'soiChange') body = e.toBodyId;
    return body;
  });
}
